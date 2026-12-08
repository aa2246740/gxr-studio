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
  cullBarSummary,
  filterByPick,
  firstCullPhotoId,
  hasAnyPick,
  keepPhotoIds,
  nextAfterPick,
  normalizePick,
  PICK_FILTER_SHORT,
  PICK_FILTER_TEXT,
  PICK_FILTERS,
  pickCounts,
  REJECT_HINT_TOAST,
  shouldAutoOpenSingle,
  togglePick,
} = await import('../../mobile/src/lib/cull.ts');
const {
  applyTheme,
  initTheme,
  loadTheme,
  normalizeTheme,
  saveTheme,
  STATUS_BAR_STYLES,
  THEME_COLORS,
  THEME_STORAGE_KEY,
  toggleTheme,
  watchTheme,
} = await import('../../mobile/src/lib/theme.ts');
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

test('edit_drafts: picking or unpicking a rev=0 photo preserves unrestored pixel edits and keeps restore available', () => {
  const storage = memStorage();
  const prev = makePhoto('p3', 'R8052792', { rev: 1 });
  prev.knobs.exposure_ev = 0.5;
  syncPhotoDrafts([prev], new Set(), 100, storage);
  const key = draftKeyOf(prev);
  assert.ok(key);

  // 重新导入后尚未点「恢复」（rev=0），先标保留并同步：exposure_ev 必须保留且仍可恢复
  const touched = new Set([key]);
  const reloaded = makePhoto('p3', 'R8052792', { pick: 'keep' });
  syncPhotoDrafts([reloaded], touched, 200, storage);
  const afterKeep = JSON.parse(storage.getItem(EDIT_DRAFTS_KEY))[key];
  assert.equal(afterKeep.knobs?.exposure_ev, 0.5);
  assert.equal(afterKeep.pick, 'keep');
  assert.equal(findRestorablePhotos([reloaded], touched, storage).length, 1);

  // 再取消标记回待定并同步：仅去掉 pick，exposure_ev 仍保留且仍可恢复
  reloaded.pick = null;
  syncPhotoDrafts([reloaded], touched, 300, storage);
  const afterClear = JSON.parse(storage.getItem(EDIT_DRAFTS_KEY))[key];
  assert.equal(afterClear.knobs?.exposure_ev, 0.5);
  assert.equal(afterClear.pick, undefined);
  assert.equal(findRestorablePhotos([reloaded], touched, storage).length, 1);

  // 旧草稿含 exposure_ev + pick='reject'，防抖尚未落盘前用户刚改标或刚取消 pick 就点「恢复」：恢复编辑但不倒退本会话 pick
  const s2 = memStorage();
  const prev2 = makePhoto('p4', 'R8052793', { rev: 1, pick: 'reject' });
  prev2.knobs.exposure_ev = -0.4;
  syncPhotoDrafts([prev2], new Set(), 100, s2);
  const k2 = draftKeyOf(prev2);

  const keepNow = makePhoto('p4', 'R8052793', { pick: 'keep' });
  assert.equal(restorePhotoDrafts([keepNow], new Set([k2]), s2), 1);
  assert.equal(keepNow.rev, 1);
  assert.equal(keepNow.knobs.exposure_ev, -0.4);
  assert.equal(keepNow.pick, 'keep');

  const clearedNow = makePhoto('p4', 'R8052793', { pick: null });
  assert.equal(restorePhotoDrafts([clearedNow], new Set([k2]), s2), 1);
  assert.equal(clearedNow.rev, 1);
  assert.equal(clearedNow.knobs.exposure_ev, -0.4);
  assert.equal(clearedNow.pick, null);

  // 同键两张纯 pick 草稿批量恢复时，两张都应一致恢复
  const s3 = memStorage();
  const pure = makePhoto('p5', 'R8052794', { pick: 'keep' });
  syncPhotoDrafts([pure], new Set([draftKeyOf(pure)]), 100, s3);
  const dupA = makePhoto('a', 'R8052794', { jpg: pure.jpg });
  const dupB = makePhoto('b', 'R8052794', { jpg: pure.jpg });
  assert.equal(restorePhotoDrafts([dupA, dupB], new Set(), s3), 2);
  assert.equal(dupA.pick, 'keep');
  assert.equal(dupB.pick, 'keep');
});

test('cull: cullBarSummary scopes keepIds and resume state to active format filter and openable photos', () => {
  const isOpen = (p) => p.ready;
  const dngKeep = { id: 'd1', fmt: 'dng', pick: 'keep', ready: true };
  const jpgKeep = { id: 'j1', fmt: 'jpg', pick: 'keep', ready: true };
  const jpgKeepUnready = { id: 'j2', fmt: 'jpg', pick: 'keep', ready: false };
  const jpgUnpicked = { id: 'j3', fmt: 'jpg', pick: null, ready: true };
  const allFmt = [dngKeep, jpgKeep, jpgKeepUnready, jpgUnpicked];
  const jpgFmt = [jpgKeep, jpgKeepUnready, jpgUnpicked];

  // JPG 格式筛选下导出保留不含 DNG，且跳过未就绪照片
  const jpgAll = cullBarSummary(jpgFmt, jpgFmt, isOpen);
  assert.deepEqual(jpgAll.keepIds, ['j1']);
  assert.equal(jpgAll.canCull, true);
  assert.equal(jpgAll.resume, true);
  assert.equal(jpgAll.usedFallback, false);

  // JPG + 仅看「保留」筛选：pool 中没有未标，按钮显示「开始挑片」而非「继续挑片」
  const jpgOnlyKeep = cullBarSummary(jpgFmt, [jpgKeep], isOpen);
  assert.deepEqual(jpgOnlyKeep.keepIds, ['j1']);
  assert.equal(jpgOnlyKeep.resume, false);
  assert.deepEqual(jpgOnlyKeep.pool.map((p) => p.id), ['j1']);

  // JPG + 仅看「淘汰」（空态）：fallback 到当前格式 JPG，绝不越界拉入 DNG
  const jpgEmptyReject = cullBarSummary(jpgFmt, [], isOpen);
  assert.equal(jpgEmptyReject.usedFallback, true);
  assert.deepEqual(jpgEmptyReject.pool.map((p) => p.id), ['j1', 'j3']);
  assert.equal(jpgEmptyReject.resume, true);

  // 全部格式才包含 DNG 和 JPG
  assert.deepEqual(cullBarSummary(allFmt, allFmt, isOpen).keepIds, ['d1', 'j1']);
  // 当前格式仅 1 张可打开时关闭挑片入口
  assert.equal(cullBarSummary([dngKeep], [dngKeep], isOpen).canCull, false);
  assert.ok(REJECT_HINT_TOAST.includes('存储卡'));
});

test('static guards: touch contextmenu unconditionally prevented on grid cells and frame is first-class tool', () => {
  const ctxSrc = readFileSync(new URL('../../mobile/src/app/grid_context_menu.ts', import.meta.url), 'utf8');
  assert.equal(ctxSrc.includes('blockNextTouchCtxUntil'), false, 'touch contextmenu must not wait for 450ms timer window');
  assert.ok(ctxSrc.includes('dataset.pressReady'), 'iPad long press must set visual ready attribute');
  assert.ok(ctxSrc.includes('consumeRejectHint'), 'grid reject menu must share first-reject card-safe hint');

  const cssSrc = readFileSync(new URL('../../mobile/src/app/cull.css', import.meta.url), 'utf8');
  assert.equal(/\.toolbar\s+\.tbtn\s*\{[^}]*min-width\s*:\s*0/.test(cssSrc), false, 'toolbar .tbtn must keep 44pt min-width');

  const barSrc = readFileSync(new URL('../../mobile/src/app/editor_bar.ts', import.meta.url), 'utf8');
  assert.ok(barSrc.includes("'frame'"), 'frame must be a BarTool');
  assert.ok(barSrc.includes("{ id: 'frame', label: '边框', isTab: true }"));

  const leicaCss = readFileSync(new URL('../../mobile/src/app/leica_theme.css', import.meta.url), 'utf8');
  assert.equal(/transition[^;]*\ball\b/.test(leicaCss), false, 'leica_theme.css must declare explicit transition properties');
  assert.ok(leicaCss.includes('prefers-reduced-motion'), 'leica_theme.css must respect prefers-reduced-motion');
  assert.ok(leicaCss.includes(':root[data-theme="light"]'), 'leica_theme.css must provide light gallery theme');
  assert.ok(leicaCss.includes('.switch:checked::after'), 'switch checked knob must override contrast');
  assert.ok(leicaCss.includes('.ftoast.nogpu-toast'), 'phone landscape nogpu-toast must reset transform/width');
  assert.ok(leicaCss.includes('.save-btn:not(.export-demoted)'), 'save-btn must preserve export-demoted state');
  const indexHtml = readFileSync(new URL('../../mobile/index.html', import.meta.url), 'utf8');
  assert.ok(indexHtml.includes('<script src="/theme-init.js"></script>'), 'index.html must load sync external theme-init.js');
});

test('cull copy: confirmed order and labels (全部 / 未选 / 保留 / 排除)', () => {
  assert.deepEqual([...PICK_FILTERS], ['all', 'unpicked', 'keep', 'reject']);
  assert.deepEqual(
    PICK_FILTERS.map((f) => PICK_FILTER_TEXT[f]),
    ['全部', '未选', '保留', '排除'],
  );
  assert.deepEqual(
    PICK_FILTERS.map((f) => PICK_FILTER_SHORT[f]),
    ['全部', '未', '留', '排'],
  );
  assert.ok(REJECT_HINT_TOAST.includes('排除') && REJECT_HINT_TOAST.includes('存储卡'));
  assert.equal(REJECT_HINT_TOAST.includes('淘汰'), false);
});

test('theme: defaults to dark, toggles/persists light, updates theme-color, and tolerates broken storage', () => {
  const prevStorage = globalThis.localStorage;
  const map = new Map();
  const fakeStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
  const fakeMeta = { content: '' };
  const fakeStatus = { content: '' };
  const fakeDoc = {
    documentElement: { dataset: {}, style: { colorScheme: '' } },
    querySelector: (sel) => {
      if (sel === 'meta[name="theme-color"]') return fakeMeta;
      if (sel === 'meta[name="apple-mobile-web-app-status-bar-style"]') return fakeStatus;
      return null;
    },
  };
  try {
    Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true });
    assert.equal(normalizeTheme('weird'), 'dark');
    assert.equal(normalizeTheme('light'), 'light');
    assert.equal(loadTheme(), 'dark');
    assert.equal(initTheme(fakeDoc), 'dark');
    assert.equal(fakeDoc.documentElement.dataset.theme, 'dark');
    assert.equal(fakeMeta.content, THEME_COLORS.dark);
    assert.equal(fakeStatus.content, STATUS_BAR_STYLES.dark);

    const seen = [];
    const off = watchTheme((m) => seen.push(m));
    assert.equal(toggleTheme(fakeDoc), 'light');
    assert.equal(map.get(THEME_STORAGE_KEY), 'light');
    assert.equal(fakeDoc.documentElement.dataset.theme, 'light');
    assert.equal(fakeDoc.documentElement.style.colorScheme, 'light');
    assert.equal(fakeMeta.content, THEME_COLORS.light);
    assert.equal(fakeStatus.content, STATUS_BAR_STYLES.light);
    assert.equal(saveTheme('dark', fakeDoc), 'dark');
    assert.equal(fakeStatus.content, STATUS_BAR_STYLES.dark);
    off();
    assert.equal(applyTheme('light', fakeDoc), 'light');
    assert.deepEqual(seen, ['light', 'dark']);

    // 模拟隐私模式 localStorage 抛错
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem() { throw new Error('blocked'); },
        setItem() { throw new Error('quota'); },
      },
      configurable: true,
      writable: true,
    });
    assert.equal(loadTheme(), 'dark');
    assert.equal(saveTheme('light', fakeDoc), 'light');
    assert.equal(fakeDoc.documentElement.dataset.theme, 'light');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true, writable: true });
  }
});
