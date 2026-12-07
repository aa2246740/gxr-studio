// 成片缩略图视觉签名与带字节上限 LRU 缓存的 Node 单元测试。

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BitmapByteLru,
  hasVisualEdits,
  visualEditSignature,
} from '../../mobile/src/lib/edited_thumb_key.ts';
import { lutRenderToken } from '../../mobile/src/lib/lut.ts';

function basePhoto(overrides = {}) {
  return {
    id: 'p1',
    version: 1,
    choice: null,
    recipeOff: false,
    levels: new Map(),
    lut: null,
    knobs: {
      exposure_ev: 0,
      contrast: 0,
      highlight: 0,
      shadow: 0,
      black_point: 0,
      warm: 0,
      tint: 0,
      saturation: 0,
      vibrance: 0,
      vignette: 0,
    },
    curve: null,
    geometry: { straighten: 0 },
    crop: null,
    ...overrides,
  };
}

test('hasVisualEdits 准确区分无编辑与调色/配方/LUT/曲线/几何/裁剪', () => {
  assert.equal(hasVisualEdits(basePhoto()), false);
  assert.equal(hasVisualEdits(basePhoto({ curve: { master: [[0, 0], [1, 1]] } })), false);
  assert.equal(hasVisualEdits(basePhoto({ crop: { preset: 'original', rect: [0, 0, 1, 1], angle_deg: 0 } })), false);

  assert.equal(hasVisualEdits(basePhoto({ choice: { unit: 'a12-50', id: 'positive' } })), true);
  assert.equal(hasVisualEdits(basePhoto({ recipeOff: true })), true);
  assert.equal(hasVisualEdits(basePhoto({ lut: 'cube_1' })), true);
  assert.equal(hasVisualEdits(basePhoto({ knobs: { ...basePhoto().knobs, exposure_ev: 0.3 } })), true);
  assert.equal(hasVisualEdits(basePhoto({ curve: { master: [[0, 0], [0.5, 0.7], [1, 1]] } })), true);
  assert.equal(hasVisualEdits(basePhoto({ geometry: { straighten: 1.5 } })), true);
  assert.equal(hasVisualEdits(basePhoto({ crop: { preset: '1:1', rect: [0.1, 0, 0.8, 1], angle_deg: 0 } })), true);
});

test('visualEditSignature 忽略非当前配方档位与恒等曲线，随 bookGen 和有效参数变化', () => {
  const p1 = basePhoto({
    choice: { unit: 'a12-50', id: 'positive' },
    levels: new Map([
      ['positive', { b: 2, a: 1 }],
      ['bw', { contrast: 5 }],
    ]),
  });
  const p2 = basePhoto({
    choice: { unit: 'a12-50', id: 'positive' },
    levels: new Map([
      ['positive', { a: 1, b: 2 }],
      ['bw', { contrast: 99 }],
    ]),
    curve: { master: [[0, 0], [1, 1]] },
  });
  assert.equal(visualEditSignature(p1, 1), visualEditSignature(p2, 1));
  assert.notEqual(visualEditSignature(p1, 1), visualEditSignature(p1, 2));

  const p3 = basePhoto({
    choice: { unit: 'a12-50', id: 'positive' },
    levels: new Map([['positive', { a: 2, b: 2 }]]),
  });
  assert.notEqual(visualEditSignature(p1, 1), visualEditSignature(p3, 1));

  // 撤销回默认值后签名完全一致
  assert.equal(
    visualEditSignature(basePhoto({ knobs: { ...basePhoto().knobs, warm: 0 } }), 3),
    visualEditSignature(basePhoto(), 3),
  );

  // 已删除 LUT（lutToken=null）按无 LUT 归一；任意色彩规格变更（tokA -> tokB）使签名失效
  const withLut = basePhoto({ lut: 'cube_same' });
  assert.equal(hasVisualEdits(withLut, 'tok_in_slog3_out_srgb'), true);
  assert.equal(hasVisualEdits(withLut, null), false);
  assert.equal(visualEditSignature(withLut, 1, null), visualEditSignature(basePhoto(), 1, null));
  assert.notEqual(
    visualEditSignature(withLut, 1, 'tok_in_slog3_out_srgb'),
    visualEditSignature(withLut, 1, null),
  );
  assert.notEqual(
    visualEditSignature(withLut, 1, 'tok_in_slog3_out_srgb'),
    visualEditSignature(withLut, 1, 'tok_in_slog3_out_p3_limited'),
  );
  // 真实 lutRenderToken：改名令牌不变，改输出色彩空间/色域/输入输出范围均变化
  const baseRec = {
    cube_id: 'cube_same',
    input_space: 'slog3',
    output_space: 'srgb',
    input_gamut: null,
    output_gamut: null,
    input_range: 'full',
    output_range: 'full',
  };
  const tBase = lutRenderToken(baseRec);
  assert.equal(
    visualEditSignature(withLut, 1, tBase),
    visualEditSignature(withLut, 1, lutRenderToken({ ...baseRec, name: '新名字' })),
  );
  for (const patch of [
    { input_space: 'srgb' },
    { output_space: 'display_p3' },
    { input_gamut: 's_gamut3_cine' },
    { output_gamut: 'rec2020' },
    { input_range: 'video' },
    { output_range: 'video' },
  ]) {
    assert.notEqual(
      visualEditSignature(withLut, 1, tBase),
      visualEditSignature(withLut, 1, lutRenderToken({ ...baseRec, ...patch })),
    );
  }
});

test('BitmapByteLru 按字节上限淘汰最久未用项，跳过 pinned 并回传准确 reason', () => {
  const events = [];
  const lru = new BitmapByteLru(100, (v, k, reason) => events.push([k, v, reason]));

  lru.put('a', 'A1', 40);
  lru.put('b', 'B1', 40);
  assert.equal(lru.bytes(), 80);

  // 刷新 a 为最近使用，放 c 时应淘汰 b
  assert.equal(lru.get('a'), 'A1');
  lru.put('c', 'C1', 40);
  assert.deepEqual(events, [['b', 'B1', 'evict']]);
  assert.equal(lru.bytes(), 80);

  // 钉住 a，放入 d 后应淘汰 c 而不是 a
  lru.setPinned('a');
  lru.put('d', 'D1', 50);
  assert.deepEqual(events.at(-1), ['c', 'C1', 'evict']);
  assert.equal(lru.peek('a'), 'A1');
  assert.equal(lru.bytes(), 90);

  // 覆盖同一键释放旧值（reason='replace'）
  lru.put('a', 'A2', 45);
  assert.deepEqual(events.at(-1), ['a', 'A1', 'replace']);
  assert.equal(lru.bytes(), 95);

  // 取消钉住且超限时自动裁剪
  lru.setPinned('big');
  lru.put('big', 'BIG', 150);
  assert.equal(lru.peek('big'), 'BIG');
  lru.setPinned(null);
  assert.equal(lru.size(), 0);
  assert.equal(lru.bytes(), 0);
  assert.ok(events.some(([k, v, r]) => k === 'big' && v === 'BIG' && r === 'evict'));

  // delete 与 clear 正常释放
  lru.put('x', 'X', 20);
  lru.put('y', 'Y', 20);
  assert.deepEqual(lru.keys(), ['x', 'y']);
  assert.equal(lru.delete('x'), true);
  assert.deepEqual(events.at(-1), ['x', 'X', 'delete']);
  assert.equal(lru.delete('missing'), false);
  lru.clear();
  assert.equal(lru.bytes(), 0);
  assert.deepEqual(events.at(-1), ['y', 'Y', 'clear']);
});
