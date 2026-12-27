import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canOpenRecipeWall,
  hasNonRecipeVisualEdits,
  initialWallShelf,
  isWallCardActive,
  wallCardAspect,
  wallShelves,
} from '../../mobile/src/lib/recipe_wall_state.ts';

function fakeCard(id, kind, withControls = true) {
  return {
    id,
    kind,
    name: id,
    desc: null,
    slot: 1,
    recipeId: kind === 'builtin' ? null : id,
    controls: withControls
      ? [{ name: 'amount', label: 'Amt', min: 0, max: 100, default: 100, cap_lower: false, cap_upper: false, amount_step: 10, levels: [0, 100] }]
      : [],
    number: '01',
  };
}

test('canOpenRecipeWall enforces honest RAW + DAT + GPU + calibrated + recipeSub gates', () => {
  const list = {
    builtin: [fakeCard('builtin:1', 'builtin')],
    looks: [fakeCard('look:1', 'look')],
    users: [],
  };
  const base = {
    raw: true,
    diptych: false,
    dat: true,
    gpu: true,
    calibrated: true,
    list,
    recipeSub: 'recipe',
  };
  assert.equal(canOpenRecipeWall(base), true);
  assert.equal(canOpenRecipeWall({ ...base, raw: false }), false);
  assert.equal(canOpenRecipeWall({ ...base, diptych: true }), false);
  assert.equal(canOpenRecipeWall({ ...base, dat: false }), false);
  assert.equal(canOpenRecipeWall({ ...base, gpu: false }), false);
  assert.equal(canOpenRecipeWall({ ...base, calibrated: false }), false);
  assert.equal(canOpenRecipeWall({ ...base, recipeSub: 'lut' }), false);
  assert.equal(canOpenRecipeWall({ ...base, list: null }), false);
  assert.equal(
    canOpenRecipeWall({
      ...base,
      list: { builtin: [fakeCard('builtin:1', 'builtin', false)], looks: [], users: [] },
    }),
    false,
  );
});

test('wallShelves preserves all 4 shelves including Looks and omits empty shelves', () => {
  const full = {
    builtin: [fakeCard('builtin:1', 'builtin'), fakeCard('builtin:2', 'builtin')],
    looks: [fakeCard('look:a', 'look')],
    users: [fakeCard('camera_user:u1', 'camera_user')],
  };
  assert.deepEqual(wallShelves(full), [
    { id: 'all', label: '全部', count: 4 },
    { id: 'builtin', label: '内置', count: 2 },
    { id: 'looks', label: 'Looks', count: 1 },
    { id: 'mine', label: '自定义', count: 1 },
  ]);

  const noMine = { ...full, users: [] };
  assert.deepEqual(wallShelves(noMine), [
    { id: 'all', label: '全部', count: 3 },
    { id: 'builtin', label: '内置', count: 2 },
    { id: 'looks', label: 'Looks', count: 1 },
  ]);
  assert.equal(initialWallShelf(noMine, 'looks'), 'looks');
  assert.equal(initialWallShelf(noMine, 'mine'), 'all');
  assert.deepEqual(wallShelves({ builtin: [], looks: [], users: [] }), []);
});

test('hasNonRecipeVisualEdits detects LUT, creative, curve, and adjust edits accurately', () => {
  const zero = { exposure_ev: 0, contrast: 0, saturation: 0 };
  assert.equal(hasNonRecipeVisualEdits({ lut: null, hasCurve: false, knobs: zero }), false);
  assert.equal(hasNonRecipeVisualEdits({ lut: null, hasCurve: false, knobs: zero, hasCreative: false }), false);
  assert.equal(hasNonRecipeVisualEdits({ lut: null, hasCurve: false, knobs: zero, hasCreative: true }), true);
  assert.equal(hasNonRecipeVisualEdits({ lut: 'cube-sha', hasCurve: false, knobs: zero }), true);
  assert.equal(hasNonRecipeVisualEdits({ lut: null, hasCurve: true, knobs: zero }), true);
  assert.equal(hasNonRecipeVisualEdits({ lut: null, hasCurve: false, knobs: { ...zero, exposure_ev: 0.4 } }), true);
});

test('wallCardAspect clamps extreme ratios and falls back to 3:2', () => {
  assert.equal(wallCardAspect({ width: 4288, height: 2848 }, null), 1.5);
  assert.ok(Math.abs(wallCardAspect({ width: 2848, height: 4288 }, null) - 2 / 3) < 1e-6);
  assert.equal(wallCardAspect({ width: 4000, height: 1000 }, null), 1.5);
  assert.equal(wallCardAspect({ width: 500, height: 2000 }, null), 2 / 3);
  assert.equal(wallCardAspect(null, { width: 300, height: 300 }), 1);
  assert.equal(wallCardAspect(null, null), 1.5);
});

test('isWallCardActive distinguishes active recipe from inactive or unset', () => {
  assert.equal(isWallCardActive(null, 'builtin:4'), false);
  assert.equal(isWallCardActive('record:6', 'record:6'), true);
  assert.equal(isWallCardActive('record:6', 'builtin:1'), false);
});
