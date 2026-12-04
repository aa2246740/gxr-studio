// UX #1 纯单元测试（Node --experimental-strip-types，不碰 DOM）：
// 1) shouldCompactDock：仅在 iPad/电脑版式、非全屏且工具为 crop/frame/stamp 时返回 true；
// 2) dockRailLabel：配方条与 LUT 条文案同步与兜底；
// 3) dockPhotoPosition：筛选视图计数与首尾禁用边界；
// 4) fullViewButtonState：全屏/退出全屏文案、aria-pressed 与电脑/触屏 tooltip。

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

test('shouldCompactDock only activates for crop/frame/stamp on iPad layouts when not full-view', async () => {
  const { shouldCompactDock } = await import('../../mobile/src/app/dock_state.ts');
  const layouts = ['phone-portrait', 'phone-landscape', 'ipad-landscape', 'ipad-portrait'];
  const tools = ['recipe', 'adjust', 'crop', 'more', 'frame', 'stamp'];
  for (const mode of layouts) {
    for (const tool of tools) {
      const wantExpanded = (mode === 'ipad-landscape' || mode === 'ipad-portrait') && (tool === 'crop' || tool === 'frame' || tool === 'stamp');
      assert.equal(shouldCompactDock(mode, tool, false), wantExpanded, `${mode} ${tool} collapsed=false`);
      assert.equal(shouldCompactDock(mode, tool, true), false, `${mode} ${tool} collapsed=true`);
    }
  }
});

test('dockRailLabel formats recipe and LUT strip titles with clean fallbacks', async () => {
  const { dockRailLabel } = await import('../../mobile/src/app/dock_state.ts');
  assert.equal(dockRailLabel('recipe', 'Teal Orange', null), '配方 · Teal Orange');
  assert.equal(dockRailLabel('recipe', '正片', 'Kodak'), '配方 · 正片');
  assert.equal(dockRailLabel('recipe', '   ', null), '配方 · 中性转换');
  assert.equal(dockRailLabel('lut', 'Teal Orange', 'TestWarm'), 'LUT · TestWarm');
  assert.equal(dockRailLabel('lut', 'Teal Orange', null), 'LUT · 不用 LUT');
  assert.equal(dockRailLabel('lut', 'Teal Orange', '  '), 'LUT · 不用 LUT');
});

test('dockPhotoPosition mirrors filtered view bounds and fallback when filtered out', async () => {
  const { dockPhotoPosition } = await import('../../mobile/src/app/dock_state.ts');
  assert.deepEqual(dockPhotoPosition(['a', 'b', 'c'], 'a', 0, 3), { pos: 1, count: 3, hasPrev: false, hasNext: true });
  assert.deepEqual(dockPhotoPosition(['a', 'b', 'c'], 'b', 1, 3), { pos: 2, count: 3, hasPrev: true, hasNext: true });
  assert.deepEqual(dockPhotoPosition(['a', 'b', 'c'], 'c', 2, 3), { pos: 3, count: 3, hasPrev: true, hasNext: false });
  assert.deepEqual(dockPhotoPosition(['a'], 'a', 0, 1), { pos: 1, count: 1, hasPrev: false, hasNext: false });
  // 当前张不在筛选列表内：保留兜底计数但禁用步进（和 boot.ts swipe 一致）
  assert.deepEqual(dockPhotoPosition(['a', 'b'], 'z', 2, 5), { pos: 3, count: 5, hasPrev: false, hasNext: false });
});

test('fullViewButtonState syncs label, aria-pressed, and computer-only shortcut title', async () => {
  const { fullViewButtonState } = await import('../../mobile/src/app/dock_state.ts');
  assert.deepEqual(fullViewButtonState(false, true), { label: '全屏', pressed: 'false', title: '全屏看图（F）' });
  assert.deepEqual(fullViewButtonState(true, true), { label: '退出全屏', pressed: 'true', title: '退出全屏（F / Esc）' });
  assert.deepEqual(fullViewButtonState(false, false), { label: '全屏', pressed: 'false', title: '' });
  assert.deepEqual(fullViewButtonState(true, false), { label: '退出全屏', pressed: 'true', title: '' });
});
