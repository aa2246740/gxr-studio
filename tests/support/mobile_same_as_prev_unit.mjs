// UX #5 纯单元测试（Node --experimental-strip-types，不碰 DOM / WASM）：
// 覆盖同组与跨组边界、rev === 0 未编辑门禁、裁剪/几何排除、JPG-only / 镜头不匹配跳过配方并保留其余组、
// 剪贴板深拷贝隔离、EditorHistory 单步撤销往返、中文摘要与菜单视口夹紧。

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
const { groupByGap } = await import('../../mobile/src/lib/group.ts');
const { pasteOne } = await import('../../mobile/src/lib/paste.ts');
const { EditorHistory } = await import('../../mobile/src/lib/editor_history.ts');
const {
  NON_CROP_GROUPS,
  appliedItemsText,
  clampMenuPosition,
  evaluateSameAsPrev,
  nonCropGroupsPresent,
  prevIdInSameGroup,
} = await import('../../mobile/src/lib/same_as_prev.ts');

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

function makePhoto(id, overrides = {}) {
  return {
    id,
    rev: 0,
    version: 1,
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
    ...overrides,
  };
}

function makeEnv(overrides = {}) {
  return {
    listed: () => true,
    recipeWithoutRaw: false,
    lutNeedsRaw: () => false,
    ...overrides,
  };
}

test('prevIdInSameGroup honors same-group order and never crosses time-group boundaries', () => {
  const base = Date.UTC(2026, 10, 20, 10, 0, 0);
  const items = [
    { id: 'p1', ms: base },
    { id: 'p2', ms: base + 40_000 },
    { id: 'p3', ms: base + 90_000 },
    { id: 'p4', ms: base + 30 * 60_000 },
    { id: 'p5', ms: base + 30 * 60_000 + 30_000 },
  ];
  const oldest = groupByGap(items, 3, 'oldest');
  assert.equal(oldest.length, 2);
  assert.equal(prevIdInSameGroup(oldest, 'p1'), null);
  assert.equal(prevIdInSameGroup(oldest, 'p2'), 'p1');
  assert.equal(prevIdInSameGroup(oldest, 'p3'), 'p2');
  assert.equal(prevIdInSameGroup(oldest, 'p4'), null); // 跨组首张不回看上一组末尾
  assert.equal(prevIdInSameGroup(oldest, 'p5'), 'p4');
  assert.equal(prevIdInSameGroup(oldest, 'missing'), null);

  const newest = groupByGap(items, 3, 'newest');
  assert.equal(prevIdInSameGroup(newest, 'p5'), null);
  assert.equal(prevIdInSameGroup(newest, 'p4'), 'p5');
  assert.equal(prevIdInSameGroup(newest, 'p3'), null);
  assert.equal(prevIdInSameGroup(newest, 'p2'), 'p3');
});

test('nonCropGroupsPresent excludes crop and geometry while preserving recipe/adjust/frame/stamp/creative order', () => {
  assert.deepEqual([...NON_CROP_GROUPS], ['recipe', 'adjust', 'frame', 'stamp', 'creative']);

  const untouched = makePhoto('p0');
  assert.deepEqual(nonCropGroupsPresent(untouched), []);

  const cropOnly = makePhoto('p1', {
    rev: 2,
    geometry: { straighten: 2.5 },
    crop: { preset: '3:2', rect: [0.1, 0.1, 0.8, 0.8], angle_deg: 2.5 },
  });
  assert.deepEqual(nonCropGroupsPresent(cropOnly), []);

  const full = makePhoto('p2', {
    rev: 5,
    choice: { id: 'builtin:2', unit: 'jlaunch' },
    curve: { master: [[0, 0], [128, 150], [255, 255]] },
    geometry: { straighten: -1.5 },
    crop: { preset: '1:1', rect: [0.1, 0.0, 0.8, 1.0], angle_deg: -1.5 },
    border: { ...DEFAULT_FRAME, style: 'leica' },
    stamp: { ...DEFAULT_STAMP, enabled: true, text: 'TOKYO' },
  });
  assert.deepEqual(nonCropGroupsPresent(full), ['recipe', 'adjust', 'frame', 'stamp']);
});

test('evaluateSameAsPrev rejects edited current photos, cross-group first photos, and crop-only prev photos', () => {
  const groups = [{ ids: ['p1', 'p2'] }, { ids: ['p3'] }];
  const p1 = makePhoto('p1', {
    rev: 2,
    choice: { id: 'builtin:2', unit: 'jlaunch' },
    knobs: makeKnobs({ exposure_ev: 0.7 }),
  });
  const p2Edited = makePhoto('p2', { rev: 1 });
  const p2Undone = makePhoto('p2', { rev: 2 }); // 撤销后 rev 单调递增，不再视为未编辑
  const p3 = makePhoto('p3', { rev: 0 });
  const byId = new Map([
    ['p1', { photo: p1, stem: 'R0001' }],
    ['p2', { photo: p2Edited, stem: 'R0002' }],
  ]);

  assert.equal(
    evaluateSameAsPrev({
      groups,
      current: { photo: p2Edited, raw: true, unit: 'jlaunch' },
      prevById: (id) => byId.get(id),
      env: makeEnv(),
    }),
    null,
  );
  assert.equal(
    evaluateSameAsPrev({
      groups,
      current: { photo: p2Undone, raw: true, unit: 'jlaunch' },
      prevById: (id) => byId.get(id),
      env: makeEnv(),
    }),
    null,
  );
  assert.equal(
    evaluateSameAsPrev({
      groups,
      current: { photo: p3, raw: true, unit: 'jlaunch' },
      prevById: (id) => byId.get(id),
      env: makeEnv(),
    }),
    null,
  );

  // 上一张仅做了裁剪 / 拉直：不应出现「同上一张」
  const cropOnlyPrev = makePhoto('p1', {
    rev: 1,
    geometry: { straighten: 3.0 },
    crop: { preset: '4:5', rect: [0.1, 0.1, 0.8, 0.8], angle_deg: 3.0 },
  });
  const p2Clean = makePhoto('p2', { rev: 0 });
  assert.equal(
    evaluateSameAsPrev({
      groups,
      current: { photo: p2Clean, raw: true, unit: 'jlaunch' },
      prevById: (id) => (id === 'p1' ? { photo: cropOnlyPrev, stem: 'R0001' } : null),
      env: makeEnv(),
    }),
    null,
  );
});

test('evaluateSameAsPrev strips crop/geometry and supports single-step undo round-trip with monotonic rev', () => {
  const groups = [{ ids: ['p1', 'p2'] }];
  const p1 = makePhoto('p1', {
    rev: 4,
    choice: { id: 'builtin:2', unit: 'jlaunch' },
    levels: new Map([['builtin:2', { amount: 80 }]]),
    memory: new Map([['builtin:4', {}]]),
    knobs: makeKnobs({ exposure_ev: 0.9, contrast: 18 }),
    geometry: { straighten: 2.2 },
    crop: { preset: '3:2', rect: [0.05, 0.05, 0.9, 0.9], angle_deg: 2.2 },
    border: { ...DEFAULT_FRAME, style: 'leica' },
  });
  const p2 = makePhoto('p2', { rev: 0 });

  const plan = evaluateSameAsPrev({
    groups,
    current: { photo: p2, raw: true, unit: 'jlaunch' },
    prevById: (id) => (id === 'p1' ? { photo: p1, stem: 'R0001' } : null),
    env: makeEnv(),
  });
  assert.ok(plan);
  assert.equal(plan.prevId, 'p1');
  assert.deepEqual(plan.applicableGroups, ['recipe', 'adjust', 'frame']);
  assert.deepEqual(plan.skippedGroups, []);
  assert.equal(plan.clip.crop, null);
  assert.equal(plan.clip.geometry, null);

  // 修改源照片不得污染已生成的计划剪贴板
  p1.knobs.exposure_ev = -2.0;
  p1.border.style = 'none';

  const history = new EditorHistory();
  history.ensureBase(1, p2);
  const { outcome } = pasteOne({ photo: p2, raw: true, unit: 'jlaunch' }, plan.clip, plan.applicableGroups, makeEnv());
  assert.equal(outcome.status, 'applied');
  assert.equal(p2.rev, 1);
  assert.equal(p2.choice?.id, 'builtin:2');
  assert.equal(p2.knobs.exposure_ev, 0.9);
  assert.equal(p2.knobs.contrast, 18);
  assert.equal(p2.border.style, 'leica');
  assert.equal(p2.crop, null);
  assert.equal(p2.geometry.straighten, 0);

  assert.equal(history.record(1, p2), true);
  assert.deepEqual(history.counts(1, p2), { undo: 1, redo: 0 });

  const undone = history.undo(1, p2);
  assert.equal(undone.changed, true);
  assert.equal(p2.rev, 2); // 单调递增，避免导出缓存复用旧文件
  assert.equal(p2.choice, null);
  assert.equal(p2.knobs.exposure_ev, 0);
  assert.equal(p2.knobs.contrast, 0);
  assert.equal(p2.border.style, 'none');
  assert.deepEqual(history.counts(1, p2), { undo: 0, redo: 1 });
});

test('evaluateSameAsPrev skips incompatible recipe on JPG-only and unit mismatch while preserving adjust/frame/stamp', () => {
  const groups = [{ ids: ['p1', 'p2'] }];

  // 仅配方 + JPG-only：没有可套用项 -> null
  const recipeOnlyPrev = makePhoto('p1', {
    rev: 1,
    choice: { id: 'builtin:2', unit: 'jlaunch' },
  });
  const jpgTarget = makePhoto('p2', { rev: 0 });
  assert.equal(
    evaluateSameAsPrev({
      groups,
      current: { photo: jpgTarget, raw: false, unit: 'jlaunch' },
      prevById: () => ({ photo: recipeOnlyPrev, stem: 'R0001' }),
      env: makeEnv(),
    }),
    null,
  );

  // 配方 + 调整 + 边框，目标只有 JPG：跳过配方，保留调整和边框
  const mixedPrev = makePhoto('p1', {
    rev: 3,
    choice: { id: 'builtin:2', unit: 'jlaunch' },
    knobs: makeKnobs({ warm: 14 }),
    border: { ...DEFAULT_FRAME, style: 'gallery' },
  });
  const jpgPlan = evaluateSameAsPrev({
    groups,
    current: { photo: jpgTarget, raw: false, unit: 'jlaunch' },
    prevById: () => ({ photo: mixedPrev, stem: 'R0001' }),
    env: makeEnv(),
  });
  assert.ok(jpgPlan);
  assert.deepEqual(jpgPlan.applicableGroups, ['adjust', 'frame']);
  assert.deepEqual(jpgPlan.skippedGroups, ['recipe']);
  assert.equal(jpgPlan.clip.recipe, null);

  // 镜头单元不匹配（jlaunch vs qlaunch）：仅配方 -> null；带时间戳 -> 保留时间戳
  assert.equal(
    evaluateSameAsPrev({
      groups,
      current: { photo: makePhoto('p2'), raw: true, unit: 'qlaunch' },
      prevById: () => ({ photo: recipeOnlyPrev, stem: 'R0001' }),
      env: makeEnv(),
    }),
    null,
  );
  const stampPrev = makePhoto('p1', {
    rev: 2,
    choice: { id: 'builtin:2', unit: 'jlaunch' },
    stamp: { ...DEFAULT_STAMP, enabled: true, text: 'GXR' },
  });
  const mismatchPlan = evaluateSameAsPrev({
    groups,
    current: { photo: makePhoto('p2'), raw: true, unit: 'qlaunch' },
    prevById: () => ({ photo: stampPrev, stem: 'R0001' }),
    env: makeEnv(),
  });
  assert.ok(mismatchPlan);
  assert.deepEqual(mismatchPlan.applicableGroups, ['stamp']);
  assert.deepEqual(mismatchPlan.skippedGroups, ['recipe']);

  // RAW-only LUT 在 JPG 上跳过；显示空间 LUT 在 JPG 上可套用
  const lutPrev = makePhoto('p1', { rev: 1, lut: 'cube-log' });
  assert.equal(
    evaluateSameAsPrev({
      groups,
      current: { photo: jpgTarget, raw: false, unit: 'jlaunch' },
      prevById: () => ({ photo: lutPrev, stem: 'R0001' }),
      env: makeEnv({ lutNeedsRaw: () => true }),
    }),
    null,
  );
  const displayLutPlan = evaluateSameAsPrev({
    groups,
    current: { photo: jpgTarget, raw: false, unit: 'jlaunch' },
    prevById: () => ({ photo: lutPrev, stem: 'R0001' }),
    env: makeEnv({ lutNeedsRaw: () => false }),
  });
  assert.ok(displayLutPlan);
  assert.deepEqual(displayLutPlan.applicableGroups, ['recipe']);
  assert.equal(appliedItemsText(displayLutPlan.clip, displayLutPlan.applicableGroups), 'LUT');
});

test('appliedItemsText formats concise Chinese summaries and clampMenuPosition clamps inside viewport', () => {
  const recipeClip = { recipe: { choice: { id: 'builtin:2', unit: 'jlaunch' }, levels: {}, memory: new Map() }, lut: null };
  const bothClip = { ...recipeClip, lut: 'cube-1' };
  const lutOnlyClip = { recipe: null, lut: 'cube-1' };

  assert.equal(appliedItemsText(recipeClip, ['recipe']), '配方');
  assert.equal(appliedItemsText(recipeClip, ['recipe', 'adjust']), '配方和调整');
  assert.equal(appliedItemsText(recipeClip, ['recipe', 'adjust', 'frame']), '配方、调整和边框');
  assert.equal(appliedItemsText(bothClip, ['recipe']), '配方和 LUT');
  assert.equal(appliedItemsText(bothClip, ['recipe', 'adjust']), '配方、LUT 和调整');
  assert.equal(appliedItemsText(lutOnlyClip, ['recipe', 'stamp']), 'LUT 和时间戳');

  // 正常坐标不变
  assert.deepEqual(clampMenuPosition(300, 200, 200, 240, 1407, 882, 8), { left: 300, top: 200 });
  // 右下角翻转并夹紧在视口内
  const corner = clampMenuPosition(1400, 875, 200, 240, 1407, 882, 8);
  assert.equal(corner.left, 1199); // maxLeft = 1407 - 200 - 8
  assert.equal(corner.top, 634); // maxTop = 882 - 240 - 8
  // 右边缘但左侧空间足够时优先向左翻
  assert.deepEqual(clampMenuPosition(1320, 120, 200, 240, 1407, 882, 8), { left: 1120, top: 120 });
  // 极小视口不出现负坐标
  assert.deepEqual(clampMenuPosition(2, 2, 300, 400, 200, 200, 8), { left: 8, top: 8 });
});
