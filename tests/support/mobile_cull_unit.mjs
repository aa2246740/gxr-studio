// 挑片纯逻辑（cull.ts）、草稿 pick 持久化（edit_drafts.ts，不污染 rev）、
// 触屏长按无条件拦截 contextmenu 与一级边框工具栏结构的 Node 单元测试。

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !specifier.endsWith('.ts') && !specifier.endsWith('.js') && context.parentURL) {
      const candidate = fileURLToPath(new URL(`${specifier}.ts`, context.parentURL));
      if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const {
  CULL_LOCAL_NOTE,
  filterByPick,
  firstCullPhotoId,
  hasAnyPick,
  keepPhotoIds,
  nextAfterPick,
  normalizePick,
  pickCounts,
  shouldAutoOpenSingle,
  togglePick,
} = await import('../../mobile/src/lib/cull.ts');
const {
  applyDraftToPhoto,
  buildDraftEntry,
  DEFAULT_FRAME,
  DEFAULT_STAMP,
  draftKeyOf,
  EDIT_DRAFTS_KEY,
  findRestorablePhotos,
  restorePhotoDrafts,
  syncPhotoDrafts,
} = await import('../../mobile/src/lib/edit_drafts.ts');

function memStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    clear: () => { data.clear(); },
  };
}

function makePhoto(id, stem, extra = {}) {
  return {
    id,
    stem,
    jpg: { size: 12000 + id.charCodeAt(0), lastModified: 1700000000000 },
    dng: null,
    status: 'ready',
    rev: 0,
    choice: null,
    levels: new Map(),
    memory: new Map(),
    lut: null,
    knobs: {
      exposure_ev: 0, contrast: 0, highlight: 0, shadow: 0, black_point: 0,
      warm: 0, tint: 0, saturation: 0, vibrance: 0, vignette: 0,
    },
    curve: null,
    geometry: { straighten: 0 },
    crop: null,
    border: { ...DEFAULT_FRAME },
    stamp: { ...DEFAULT_STAMP },
    ...extra,
  };
}

test('cull: togglePick, normalizePick, pickCounts, filterByPick, keepPhotoIds', () => {
  assert.equal(normalizePick('keep'), 'keep');
  assert.equal(normalizePick('reject'), 'reject');
  assert.equal(normalizePick('star'), null);
  assert.equal(normalizePick(undefined), null);

  assert.equal(togglePick(null, 'keep'), 'keep');
  assert.equal(togglePick('keep', 'keep'), null);
  assert.equal(togglePick('keep', 'reject'), 'reject');
  assert.equal(togglePick('reject', 'reject'), null);

  const photos = [
    { id: '1', pick: 'keep' },
    { id: '2', pick: null },
    { id: '3', pick: 'reject' },
    { id: '4' },
  ];
  const counts = pickCounts(photos);
  assert.deepEqual(counts, { all: 4, keep: 1, unpicked: 2, reject: 1 });
  assert.equal(hasAnyPick(counts), true);
  assert.equal(hasAnyPick(pickCounts([{ id: '1' }])), false);
  assert.deepEqual(filterByPick(photos, 'all').map((p) => p.id), ['1', '2', '3', '4']);
  assert.deepEqual(filterByPick(photos, 'keep').map((p) => p.id), ['1']);
  assert.deepEqual(filterByPick(photos, 'unpicked').map((p) => p.id), ['2', '4']);
  assert.deepEqual(filterByPick(photos, 'reject').map((p) => p.id), ['3']);
  assert.deepEqual(keepPhotoIds(photos), ['1']);
  assert.ok(CULL_LOCAL_NOTE.includes('存储卡'));
});

test('cull: firstCullPhotoId prefers first unpicked then falls back to first', () => {
  assert.equal(firstCullPhotoId([]), null);
  assert.equal(firstCullPhotoId([{ id: 'a', pick: 'keep' }, { id: 'b' }, { id: 'c' }]), 'b');
  assert.equal(firstCullPhotoId([{ id: 'a', pick: 'keep' }, { id: 'b', pick: 'reject' }]), 'a');
});

test('cull: nextAfterPick advances in cull mode, wraps to remaining unpicked, and handles dropped filter item', () => {
  const all = [
    { id: '1', pick: 'keep' },
    { id: '2', pick: null },
    { id: '3', pick: 'reject' },
  ];
  // 普通编辑（autoAdvance=false）且仍在筛选里 -> 留在当前张
  assert.equal(nextAfterPick(all, all, '1', false), null);
  // 挑片模式（autoAdvance=true）-> 进下一张
  assert.equal(nextAfterPick(all, all, '1', true), '2');
  // 已到末尾但前面还有未标 -> 回绕到第一张未标
  assert.equal(nextAfterPick(all, all, '3', true), '2');
  // 全部已标且在末尾 -> null
  const allDone = [
    { id: '1', pick: 'keep' },
    { id: '2', pick: 'keep' },
  ];
  assert.equal(nextAfterPick(allDone, allDone, '2', true), null);

  // 在「未标」筛选下把中间那张标掉，它从 afterVisible 消失 -> 跳到原列表紧跟其后的项
  const beforeUnpicked = [{ id: '1' }, { id: '2' }, { id: '3' }];
  const afterUnpicked = [{ id: '1' }, { id: '3' }];
  assert.equal(nextAfterPick(beforeUnpicked, afterUnpicked, '2', false), '3');
  // 把最后一张标掉 -> 往前找最近一张
  assert.equal(nextAfterPick(beforeUnpicked, [{ id: '1' }, { id: '2' }], '3', false), '2');
  // 筛空 -> null
  assert.equal(nextAfterPick([{ id: '1' }], [], '1', true), null);
});

test('cull: shouldAutoOpenSingle waits while reading/datBusy and cancels on error/multi/draft/sheet', () => {
  const base = {
    armed: true,
    sameSession: true,
    onGrid: true,
    totalPhotos: 1,
    waiting: 0,
    readyAndOpenable: true,
    datBusy: false,
    datError: false,
    restorableDrafts: 0,
    sheetOpen: false,
  };
  assert.equal(shouldAutoOpenSingle(base), 'open');
  assert.equal(shouldAutoOpenSingle({ ...base, readyAndOpenable: false }), 'wait');
  assert.equal(shouldAutoOpenSingle({ ...base, datBusy: true }), 'wait');
  assert.equal(shouldAutoOpenSingle({ ...base, waiting: 1 }), 'wait');
  assert.equal(shouldAutoOpenSingle({ ...base, datError: true }), 'cancel');
  assert.equal(shouldAutoOpenSingle({ ...base, totalPhotos: 2 }), 'cancel');
  assert.equal(shouldAutoOpenSingle({ ...base, restorableDrafts: 1 }), 'cancel');
  assert.equal(shouldAutoOpenSingle({ ...base, sheetOpen: true }), 'cancel');
  assert.equal(shouldAutoOpenSingle({ ...base, onGrid: false }), 'cancel');
  assert.equal(shouldAutoOpenSingle({ ...base, sameSession: false }), 'cancel');
  assert.equal(shouldAutoOpenSingle({ ...base, armed: false }), 'cancel');
});

test('edit_drafts: pick-only draft saves, restores without bumping rev, and deletes when cleared', () => {
  const storage = memStorage();
  const touched = new Set();
  const p1 = makePhoto('p1', 'R8052790', { pick: 'keep' });
  const key = draftKeyOf(p1);
  assert.ok(key);
  touched.add(key);

  const built = buildDraftEntry(p1, 100);
  assert.equal(built?.pick, 'keep');

  syncPhotoDrafts([p1], touched, 100, storage);
  assert.ok(storage.getItem(EDIT_DRAFTS_KEY)?.includes('"pick":"keep"'));

  // 刷新后重载同一张未编辑照片：发现可恢复，恢复后 pick=keep 但 rev 仍为 0（不误清已导出角标）
  const freshTouched = new Set();
  const reloaded = makePhoto('p1', 'R8052790');
  assert.equal(findRestorablePhotos([reloaded], freshTouched, storage).length, 1);
  assert.equal(restorePhotoDrafts([reloaded], freshTouched, storage), 1);
  assert.equal(reloaded.pick, 'keep');
  assert.equal(reloaded.rev, 0);

  // 已标记的照片不会重复出现在可恢复列表，也不会被二次覆盖
  assert.equal(findRestorablePhotos([reloaded], new Set(), storage).length, 0);
  assert.equal(applyDraftToPhoto(reloaded, { v: 1, at: 200, pick: 'reject' }), false);

  // 取消标记回待定（null）并 sync：从 localStorage 清除该条草稿
  reloaded.pick = null;
  syncPhotoDrafts([reloaded], freshTouched, 300, storage);
  assert.equal(storage.getItem(EDIT_DRAFTS_KEY), null);
});

test('edit_drafts: draft with pixel edit + pick bumps rev once and restores both', () => {
  const storage = memStorage();
  const p = makePhoto('p2', 'R8052791', { rev: 1, pick: 'reject' });
  p.knobs.exposure_ev = 0.5;
  syncPhotoDrafts([p], new Set(), 100, storage);

  const reloaded = makePhoto('p2', 'R8052791');
  assert.equal(restorePhotoDrafts([reloaded], new Set(), storage), 1);
  assert.equal(reloaded.pick, 'reject');
  assert.equal(reloaded.knobs.exposure_ev, 0.5);
  assert.equal(reloaded.rev, 1);
});

test('static guards: touch contextmenu unconditionally prevented on grid cells and frame is first-class tool', () => {
  const ctxSrc = readFileSync(new URL('../../mobile/src/app/grid_context_menu.ts', import.meta.url), 'utf8');
  assert.equal(ctxSrc.includes('blockNextTouchCtxUntil'), false, 'touch contextmenu must not wait for 450ms timer window');
  assert.ok(ctxSrc.includes('dataset.pressReady'), 'iPad long press must set visual ready attribute');

  const barSrc = readFileSync(new URL('../../mobile/src/app/editor_bar.ts', import.meta.url), 'utf8');
  assert.ok(barSrc.includes("'frame'"), 'frame must be a BarTool');
  assert.ok(barSrc.includes("{ id: 'frame', label: '边框', isTab: true }"));
});
