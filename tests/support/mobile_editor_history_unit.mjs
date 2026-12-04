// UX #6 单张照片历史引擎纯单元测试（Node --experimental-strip-types，不碰 DOM / WASM）：
// 覆盖 40 步上限裁剪、无变化去重、深拷贝隔离、分叉清重做、会话/文件版本重置、全可编辑字段无损往返、缩略图失效与多图隔离。

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.endsWith('.css')) return { shortCircuit: true, url: 'data:text/javascript,export default ""' };
    try {
      return next(spec, ctx);
    } catch (err) {
      if (spec.startsWith('.') && !/\.[a-z]+$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw err;
    }
  },
});

const { DEFAULT_FRAME, DEFAULT_STAMP } = await import('../../mobile/src/lib/frame_spec.ts');
const { EditorHistory, MAX_HISTORY_STEPS } = await import('../../mobile/src/lib/editor_history.ts');

function makeKnobs(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function makePhoto(id = 'p1', version = 1) {
  return {
    id,
    rev: 0,
    version,
    choice: null,
    recipeOff: false,
    lut: null,
    levels: new Map(),
    memory: new Map(),
    knobs: makeKnobs(),
    curve: null,
    geometry: { straighten: 0 },
    crop: null,
    border: { ...DEFAULT_FRAME },
    stamp: { ...DEFAULT_STAMP },
    neutral: null,
    looks: new Map(),
  };
}

test('no-op dedup and initial baseline keep canUndo/canRedo false', () => {
  const history = new EditorHistory();
  const p = makePhoto();
  history.ensureBase(1, p);
  assert.equal(history.canUndo(1, p), false);
  assert.equal(history.canRedo(1, p), false);
  assert.deepEqual(history.counts(1, p), { undo: 0, redo: 0 });

  // 重复 ensureBase 或无变化 record 都不新增历史步
  history.ensureBase(1, p);
  assert.equal(history.record(1, p), false);
  // 恒等曲线等价于 null，也不应产生新历史步
  p.curve = { master: [[0, 0], [255, 255]] };
  assert.equal(history.record(1, p), false);
  assert.equal(history.canUndo(1, p), false);
  assert.equal(history.undo(1, p).changed, false);
  assert.equal(history.redo(1, p).changed, false);
});

test('cap at 40 steps trims oldest entries accurately', () => {
  assert.equal(MAX_HISTORY_STEPS, 40);
  const history = new EditorHistory();
  const p = makePhoto();
  history.ensureBase(1, p);

  for (let i = 1; i <= 55; i += 1) {
    p.knobs.contrast = i;
    p.rev += 1;
    assert.equal(history.record(1, p), true);
  }
  assert.deepEqual(history.counts(1, p), { undo: 40, redo: 0 });

  let steps = 0;
  while (history.canUndo(1, p)) {
    const res = history.undo(1, p);
    assert.equal(res.changed, true);
    steps += 1;
  }
  assert.equal(steps, 40);
  // 55 往回撤 40 步恰好停在 15（最旧的 0..14 已被裁掉）
  assert.equal(p.knobs.contrast, 15);
  assert.deepEqual(history.counts(1, p), { undo: 0, redo: 40 });
});

test('deep clone isolation prevents later mutations from corrupting stored snapshots', () => {
  const history = new EditorHistory();
  const p = makePhoto();
  history.ensureBase(1, p);

  p.choice = { id: 'builtin:3', unit: 'a12-50' };
  p.levels = new Map([['builtin:3', { amount: 4 }]]);
  p.memory = new Map([['builtin:1', { contrast: 2 }]]);
  p.knobs.exposure_ev = 0.8;
  p.curve = { master: [[0, 0], [128, 160], [255, 255]] };
  p.crop = { preset: '3:2', rect: [0.1, 0.1, 0.8, 0.8], angle_deg: 0 };
  p.border.style = 'leica';
  p.stamp.enabled = true;
  assert.equal(history.record(1, p), true);

  // 原地篡改对象引用后记录下一步，不能污染上一步快照
  p.choice.id = 'builtin:9';
  p.levels.get('builtin:3').amount = 9;
  p.memory.get('builtin:1').contrast = 8;
  p.knobs.exposure_ev = 2.0;
  p.curve.master[1][1] = 220;
  p.crop.rect[0] = 0.25;
  p.border.style = 'instant';
  p.stamp.text = 'MUTATED';
  assert.equal(history.record(1, p), true);

  const res = history.undo(1, p);
  assert.equal(res.changed, true);
  assert.equal(p.choice?.id, 'builtin:3');
  assert.equal(p.levels.get('builtin:3')?.amount, 4);
  assert.equal(p.memory.get('builtin:1')?.contrast, 2);
  assert.equal(p.knobs.exposure_ev, 0.8);
  assert.deepEqual(p.curve?.master, [[0, 0], [128, 160], [255, 255]]);
  assert.deepEqual(p.crop?.rect, [0.1, 0.1, 0.8, 0.8]);
  assert.equal(p.border.style, 'leica');
  assert.equal(p.stamp.text, '');

  // 撤销后再原地改 photo，也不应污染历史里的快照
  p.curve.master[1][1] = 10;
  p.crop.rect[0] = 0.4;
  assert.equal(history.redo(1, p).changed, true);
  assert.equal(history.undo(1, p).changed, true);
  assert.deepEqual(p.curve?.master, [[0, 0], [128, 160], [255, 255]]);
  assert.deepEqual(p.crop?.rect, [0.1, 0.1, 0.8, 0.8]);
});

test('branching edit after undo clears redo stack', () => {
  const history = new EditorHistory();
  const p = makePhoto();
  history.ensureBase(1, p);

  p.knobs.warm = 10;
  history.record(1, p);
  p.knobs.warm = 20;
  history.record(1, p);
  p.knobs.warm = 30;
  history.record(1, p);

  assert.equal(history.undo(1, p).changed, true);
  assert.equal(history.undo(1, p).changed, true);
  assert.equal(p.knobs.warm, 10);
  assert.equal(history.canRedo(1, p), true);

  p.knobs.warm = -15;
  assert.equal(history.record(1, p), true);
  assert.equal(history.canRedo(1, p), false);
  assert.deepEqual(history.counts(1, p), { undo: 2, redo: 0 });

  assert.equal(history.undo(1, p).changed, true);
  assert.equal(p.knobs.warm, 10);
  assert.equal(history.redo(1, p).changed, true);
  assert.equal(p.knobs.warm, -15);
});

test('session change and photo version bump automatically drop stale stacks', () => {
  const history = new EditorHistory();
  const p1 = makePhoto('p1', 1);
  const p2 = makePhoto('p2', 1);
  history.ensureBase(1, p1);
  history.ensureBase(1, p2);

  p1.knobs.saturation = 25;
  history.record(1, p1);
  p2.knobs.vignette = -40;
  history.record(1, p2);
  assert.equal(history.canUndo(1, p1), true);
  assert.equal(history.canUndo(1, p2), true);

  // p1 重选文件（version + 1）：仅 p1 失效，p2 保持
  p1.version = 2;
  assert.equal(history.canUndo(1, p1), false);
  assert.equal(history.has(1, p1), false);
  assert.equal(history.canUndo(1, p2), true);

  // 清空照片进入新 session=2：全部栈清空
  assert.equal(history.canUndo(2, p2), false);
  assert.equal(history.has(2, p2), false);
  history.ensureBase(2, p2);
  assert.equal(history.canUndo(2, p2), false);
});

test('all editable fields round-trip, rev increments, and thumbnails invalidate only on crop/geometry changes', () => {
  const history = new EditorHistory();
  const p = makePhoto();
  history.ensureBase(1, p);

  let neutralClosed = 0;
  let lookClosed = 0;
  const attachThumbs = () => {
    p.neutral = { version: 1, bitmap: { close: () => { neutralClosed += 1; } } };
    p.looks = new Map([['k1', { version: 1, bitmap: { close: () => { lookClosed += 1; } } }]]);
  };

  // Step 1: 配方 + recipeOff + LUT + levels + memory + knobs + curve + border + stamp（非几何）
  p.choice = { id: 'builtin:7', unit: 'a12-50' };
  p.recipeOff = false;
  p.lut = 'cube-abc';
  p.levels = new Map([['builtin:7', { amount: 6, contrast: 3 }]]);
  p.memory = new Map([['builtin:2', { amount: 2 }]]);
  p.knobs = makeKnobs({ exposure_ev: 1.3, shadow: 24, tint: -12 });
  p.curve = { master: [[0, 0], [64, 90], [255, 255]], r: [[0, 0], [180, 210], [255, 255]] };
  p.border = { ...DEFAULT_FRAME, style: 'gallery', color: 'cream', weight: 'thick', show_date: true, output_ratio: '4:5' };
  p.stamp = { ...DEFAULT_STAMP, enabled: true, color: 'red', corner: 'tl', text: 'TOKYO' };
  p.rev += 1;
  assert.equal(history.record(1, p), true);

  // Step 2: 切换 recipeOff=true & 清 choice（模拟仅 LUT 粘贴）
  p.choice = null;
  p.recipeOff = true;
  p.levels = new Map();
  p.rev += 1;
  assert.equal(history.record(1, p), true);

  // Step 3: 几何拉直 + 裁剪
  p.geometry = { straighten: 3.5 };
  p.crop = { preset: '4:5', rect: [0.08, 0.05, 0.84, 0.9], angle_deg: 3.5 };
  p.rev += 1;
  assert.equal(history.record(1, p), true);

  attachThumbs();
  const revBefore = p.rev;
  const u1 = history.undo(1, p);
  assert.equal(u1.changed, true);
  assert.equal(u1.geometryChanged, true);
  assert.equal(p.rev, revBefore + 1);
  assert.equal(p.geometry.straighten, 0);
  assert.equal(p.crop, null);
  assert.equal(p.neutral, null);
  assert.equal(p.looks.size, 0);
  assert.equal(neutralClosed, 1);
  assert.equal(lookClosed, 1);

  // 非几何撤销不应清理缩略图缓存
  attachThumbs();
  const u2 = history.undo(1, p);
  assert.equal(u2.changed, true);
  assert.equal(u2.geometryChanged, false);
  assert.equal(u2.recipeChanged, true);
  assert.equal(p.recipeOff, false);
  assert.equal(p.choice?.id, 'builtin:7');
  assert.equal(p.neutral !== null, true);
  assert.equal(p.looks.size, 1);

  const u3 = history.undo(1, p);
  assert.equal(u3.changed, true);
  assert.equal(u3.decorChanged, true);
  assert.equal(u3.lutChanged, true);
  assert.equal(p.choice, null);
  assert.equal(p.lut, null);
  assert.equal(p.knobs.exposure_ev, 0);
  assert.equal(p.curve, null);
  assert.equal(p.border.style, 'none');
  assert.equal(p.stamp.enabled, false);

  // 全部重做回去，所有字段完整还原
  assert.equal(history.redo(1, p).changed, true);
  assert.equal(p.choice?.id, 'builtin:7');
  assert.equal(p.lut, 'cube-abc');
  assert.equal(p.levels.get('builtin:7')?.amount, 6);
  assert.equal(p.memory.get('builtin:2')?.amount, 2);
  assert.equal(p.knobs.exposure_ev, 1.3);
  assert.deepEqual(p.curve?.r, [[0, 0], [180, 210], [255, 255]]);
  assert.equal(p.border.style, 'gallery');
  assert.equal(p.border.output_ratio, '4:5');
  assert.equal(p.stamp.enabled, true);
  assert.equal(p.stamp.text, 'TOKYO');

  assert.equal(history.redo(1, p).changed, true);
  assert.equal(p.recipeOff, true);
  assert.equal(p.choice, null);

  const r3 = history.redo(1, p);
  assert.equal(r3.changed, true);
  assert.equal(r3.geometryChanged, true);
  assert.equal(p.geometry.straighten, 3.5);
  assert.deepEqual(p.crop?.rect, [0.08, 0.05, 0.84, 0.9]);
});
