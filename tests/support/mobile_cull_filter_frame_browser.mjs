// 挑片闭环、单张直进大图、胶片条与网格联动筛选、工具栏一级「边框」入口、
// 390px 手机竖屏零溢出与触屏长按提前拦截/iPad 到点反馈的端到端浏览器回归驱动。
// 隐私：仅使用临时合成 JPG，stdout 仅输出一行脱敏状态。

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, baseUrl, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const GPU_ARGS = [
  '--enable-unsafe-webgpu',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--use-webgpu-adapter=swiftshader',
];

async function waitBoot(page) {
  for (let i = 0; i < 5; i += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
    const nav = await page.waitForEvent('framenavigated', { timeout: 1_500 }).then(() => true).catch(() => false);
    if (!nav) return;
  }
}

async function importGrid(page, files) {
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(files);
  await page.waitForFunction(
    (n) => {
      const sub = document.querySelector('.nav small');
      return document.querySelector('.app')?.dataset.screen === 'grid' && sub && !sub.textContent.includes('正在读取') && document.querySelectorAll('.gscroll .cell canvas').length >= n;
    },
    files.length,
    { timeout: 60_000 },
  );
}

const out = { ok: false, error: null, pageErrors: [], facts: {} };
const browser = await launchPinnedChromium({ headless: true, args: GPU_ARGS });

try {
  // 1) 桌面 1280×800：单张直进大图 + 返回不循环
  const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await deskCtx.newPage();
  page.on('pageerror', (e) => out.pageErrors.push(`desk: ${e.message}`));
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await waitBoot(page);
  await page.evaluate(() => localStorage.clear());

  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles([manifest.photos[0]]);
  await page.waitForSelector('.app[data-screen="editor"]', { timeout: 30_000 });
  const soloStem = await page.locator('.editor').getAttribute('data-photo');
  await page.getByRole('button', { name: '照片', exact: true }).click();
  await page.waitForSelector('.app[data-screen="grid"]', { timeout: 15_000 });
  await page.waitForTimeout(300);
  const stayedGrid = await page.evaluate(() => document.querySelector('.app')?.dataset.screen === 'grid');
  out.facts.singleAutoOpen = { entered: Boolean(soloStem), stayedGrid };

  // 清空后导入 3 张：落网格、显示「选片」；并验证默认暗房 + 切换浅灰画廊
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitBoot(page);
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitBoot(page);
  const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
  await page.locator('[data-act="theme-toggle"]').click();
  const toggledTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
  await importGrid(page, manifest.photos);
  const gridThemeAfterToggle = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
  await page.locator('[data-act="theme-toggle"]').click();
  const gridThemeRestored = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
  const hasStartCull = await page.locator('[data-act="start-cull"]').isVisible();
  const hasExportKeepBefore = await page.locator('[data-act="export-keep"]').isVisible();

  // iPad/桌面网格触屏提前 contextmenu 拦截 + 450ms 到点 data-press-ready 反馈
  const touchCheck = await page.evaluate(async () => {
    const cell = document.querySelector('.gscroll .cell');
    if (!cell) return { missing: true };
    const r = cell.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    cell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 11, isPrimary: true, clientX: x, clientY: y }));
    await new Promise((res) => setTimeout(res, 150));
    const earlyCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y });
    cell.dispatchEvent(earlyCtx);
    const earlyPrevented = earlyCtx.defaultPrevented;
    await new Promise((res) => setTimeout(res, 380));
    const readyWhileHeld = cell.dataset.pressReady === '1';
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 11, isPrimary: true, clientX: x, clientY: y }));
    const clearedOnUp = cell.dataset.pressReady === undefined;
    await new Promise((res) => setTimeout(res, 40));
    const menuOpen = Boolean(document.querySelector('[data-grid-menu]:popover-open, [data-grid-menu]'));
    return { earlyPrevented, readyWhileHeld, clearedOnUp, menuOpen };
  });
  await page.keyboard.press('Escape');
  out.facts.touchCheck = touchCheck;

  // 网格右键首次「标记淘汰」应弹出不删卡 toast，且与编辑器共用同一会话去重状态
  await page.locator('.gscroll .cell').nth(2).click({ button: 'right' });
  await page.waitForSelector('[data-grid-menu] [data-act="grid-menu-pick-reject"]', { timeout: 10_000 });
  await page.locator('[data-grid-menu] [data-act="grid-menu-pick-reject"]').click();
  await page.waitForSelector('.ftoast', { timeout: 10_000 });
  const gridRejectToast = (await page.locator('.ftoast').first().textContent().catch(() => '')) ?? '';
  // 取消该张淘汰并清掉 toast DOM，进入编辑器再次按 X 验证不重复弹不删卡提示
  await page.locator('.gscroll .cell').nth(2).click({ button: 'right' });
  await page.waitForSelector('[data-grid-menu] [data-act="grid-menu-pick-reject"]', { timeout: 10_000 });
  await page.locator('[data-grid-menu] [data-act="grid-menu-pick-reject"]').click();
  await page.evaluate(() => document.querySelectorAll('.ftoast').forEach((n) => n.remove()));

  // 点顶栏分段胶囊「选片」进大图：无顶栏 .nav-cull / 无 .cull-banner，.stage-dock 位于 .pv 下方零遮挡；
  // P 保留第 1 张自动跳第 2 张并显示原地「撤销」按钮，点撤销恢复第 1 张未选并切回；再 P 留第 1 张、X 排第 2 张跳第 3 张且不重复弹不删卡提示
  await page.locator('[data-act="start-cull"]').click();
  await page.waitForSelector('.app[data-screen="editor"]', { timeout: 30_000 });
  const navCullCount = await page.locator('.editor > .nav .nav-cull').count();
  const bannerCount = await page.locator('[data-cull-banner="1"]').count();
  const cullModeEntered = await page.locator('.editor').getAttribute('data-cull-mode');
  const dockZeroOverlap = await page.evaluate(() => {
    const pv = document.querySelector('.editor .stage .pv')?.getBoundingClientRect();
    const dock = document.querySelector('.editor .stage .stage-dock')?.getBoundingClientRect();
    return Boolean(pv && dock && dock.height >= 40 && pv.bottom <= dock.top + 0.5);
  });
  const stem0 = await page.locator('.editor').getAttribute('data-photo');
  await page.keyboard.press('p');
  await page.waitForFunction((prev) => document.querySelector('.editor')?.getAttribute('data-photo') !== prev, stem0, { timeout: 15_000 });
  const undoVisibleAfterPick = await page.locator('.stage-dock [data-act="cull-undo"]').isVisible();
  await page.locator('.stage-dock [data-act="cull-undo"]').click();
  await page.waitForFunction((want) => document.querySelector('.editor')?.getAttribute('data-photo') === want, stem0, { timeout: 15_000 });
  const undoRestoredPick = await page.locator('.stage-dock [data-act="pick-keep"]').getAttribute('aria-pressed');
  await page.keyboard.press('p');
  await page.waitForFunction((prev) => document.querySelector('.editor')?.getAttribute('data-photo') !== prev, stem0, { timeout: 15_000 });
  const stem1 = await page.locator('.editor').getAttribute('data-photo');
  await page.keyboard.press('x');
  await page.waitForFunction((prev) => document.querySelector('.editor')?.getAttribute('data-photo') !== prev, stem1, { timeout: 15_000 });
  const stem2 = await page.locator('.editor').getAttribute('data-photo');
  const toastText = await page.evaluate(() => [...document.querySelectorAll('.ftoast')].map((n) => n.textContent ?? '').join(' '));

  // 底轨 1:1 查焦与 Z 键快捷键联动
  await page.locator('.stage-dock [data-act="zoom-1x"]').click();
  const zoomedByBtn = await page.evaluate(() => Number(document.querySelector('.editor .stage')?.dataset.zoom ?? '1') > 1.05);
  await page.keyboard.press('z');
  const resetByKey = await page.evaluate(() => Number(document.querySelector('.editor .stage')?.dataset.zoom ?? '1') <= 1.01);

  // 舞台右键菜单在「看原图」之前提供 保留 / 排除 / 未选
  await page.locator('.editor .stage .pv').click({ button: 'right' });
  await page.waitForSelector('[data-stage-menu]', { timeout: 10_000 });
  const stageMenuActs = await page.evaluate(() =>
    [...document.querySelectorAll('[data-stage-menu] [data-act]')].map((n) => n.dataset.act ?? ''),
  );
  await page.keyboard.press('Escape');

  // 胶片条左侧筛选胶囊联动
  const filmFilterVisible = await page.locator('[data-editor-filter="filmstrip"]').isVisible();
  await page.locator('[data-editor-filter="filmstrip"] [data-editor-pick="keep"]').click();
  await page.waitForFunction((want) => document.querySelector('.editor')?.getAttribute('data-photo') === want, stem0, { timeout: 15_000 });
  const keepFilmCells = await page.locator('.ipad-filmstrip .cell').count();
  const keepPosText = (await page.locator('.editor .nav .t small').textContent())?.trim() ?? '';

  await page.locator('[data-editor-filter="filmstrip"] [data-editor-pick="reject"]').click();
  await page.waitForFunction((want) => document.querySelector('.editor')?.getAttribute('data-photo') === want, stem1, { timeout: 15_000 });
  const rejectAttr = await page.locator('.ipad-filmstrip .cell').first().getAttribute('data-pick');

  await page.locator('[data-editor-filter="filmstrip"] [data-editor-pick="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.ipad-filmstrip .cell').length === 3, null, { timeout: 15_000 });

  // 挑片不污染 rev
  const revsAfterCull = await page.evaluate(() => (window.__gxrEdits?.() ?? []).map((e) => e.rev ?? 0));

  // 切到顶栏「调色」：有部分保留时自动收窄到「保留」（跳回保留张 + 带「看全部」按钮轻提示），点「看全部」切回全部；
  // 右侧检查器与 5 键工具栏（调整/配方/裁剪/边框/更多）展开，含渐隐刻度拨轮与「对比 / 还原」文案
  await page.locator('.editor > .nav [data-mode-seg] [data-view="edit"]').click();
  await page.waitForFunction(() => document.querySelector('.editor')?.getAttribute('data-cull-mode') === '0', null, { timeout: 10_000 });
  await page.waitForFunction((want) => document.querySelector('.editor')?.getAttribute('data-photo') === want, stem0, { timeout: 15_000 });
  const editAutoKeepPos = (await page.locator('.stage-dock [data-act="dock-filter"] .ai-pos-tx').textContent())?.trim() ?? '';
  const showAllBtnVisible = await page.locator('.ftoast [data-act="toast-show-all"]').isVisible();
  await page.locator('.ftoast [data-act="toast-show-all"]').click();
  await page.waitForFunction(() => (document.querySelector('.stage-dock [data-act="dock-filter"] .ai-pos-tx')?.textContent ?? '').includes('/ 3'), null, { timeout: 10_000 });
  const editResetAllPos = (await page.locator('.stage-dock [data-act="dock-filter"] .ai-pos-tx').textContent())?.trim() ?? '';
  const dialVisible = await page.locator('.panel.adjust [data-dial-box="1"]').isVisible();
  const contrastLabel = (await page.locator('.panel.adjust .arow[data-key="contrast"] .lab').textContent())?.trim() ?? '';
  const resetLabel = (await page.locator('.panel.adjust [data-act="adjust-reset-all"]').textContent())?.trim() ?? '';
  const deskTools = await page.evaluate(() =>
    [...document.querySelectorAll('.editor .toolbar .tbtn')].map((b) => ({
      tool: b.dataset.tool,
      label: b.querySelector('.tlab')?.textContent?.trim() ?? '',
    })),
  );
  const deskToolbarOverflow = await page.evaluate(() => {
    const tb = document.querySelector('.editor .toolbar');
    return tb ? tb.scrollWidth > tb.clientWidth + 1 : null;
  });
  await page.locator('.editor .toolbar .tbtn[data-tool="frame"]').click();
  await page.waitForSelector('.panel.frame .rc[data-style="leica"]', { state: 'visible', timeout: 15_000 });
  await page.locator('.panel.frame .rc[data-style="leica"]').click();
  await page.waitForFunction(() => document.querySelector('.editor .toolbar .tbtn[data-tool="frame"]')?.classList.contains('edited'), null, { timeout: 15_000 });
  await page.waitForSelector('.editor .stage .pv.framed[data-decor="1"] .pv-deco', { state: 'visible', timeout: 15_000 });
  // 加边框后按住 ◐ 对比原图：相框与画布像素几何必须零跳动
  const measureFramed = () =>
    page.evaluate(() => {
      const pv = document.querySelector('.editor .stage .pv');
      const media = pv?.querySelector('canvas.gpu:not([hidden]), canvas.still:not([hidden])');
      const deco = pv?.querySelector('.pv-deco');
      const r = media?.getBoundingClientRect();
      return {
        framed: Boolean(pv?.classList.contains('framed')),
        decor: pv?.getAttribute('data-decor') ?? null,
        hasDeco: Boolean(deco),
        rect: r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null,
      };
    });
  const framedBeforeHold = await measureFramed();
  const cmpBox = await page.locator('.stage-dock [data-act="compare-hold"]').boundingBox();
  let framedDuringHold = null;
  if (cmpBox) {
    await page.mouse.move(cmpBox.x + cmpBox.width / 2, cmpBox.y + cmpBox.height / 2);
    await page.mouse.down();
    await page.waitForFunction(() => Boolean(document.querySelector('.editor .holding')) || [...document.querySelectorAll('.editor .tag')].some((n) => n.textContent === '原图'), null, { timeout: 5_000 });
    framedDuringHold = await measureFramed();
    await page.mouse.up();
  }
  const framedHoldShift =
    framedBeforeHold.rect && framedDuringHold?.rect
      ? Math.max(
          Math.abs(framedBeforeHold.rect.x - framedDuringHold.rect.x),
          Math.abs(framedBeforeHold.rect.y - framedDuringHold.rect.y),
          Math.abs(framedBeforeHold.rect.w - framedDuringHold.rect.w),
          Math.abs(framedBeforeHold.rect.h - framedDuringHold.rect.h),
        )
      : 999;
  const framedKeptOnHold = Boolean(framedDuringHold?.framed && framedDuringHold?.decor === '1' && framedDuringHold?.hasDeco && framedHoldShift <= 0.5);
  const moreEdited = await page.evaluate(() => document.querySelector('.editor .toolbar .tbtn[data-tool="more"]')?.classList.contains('edited') ?? false);

  // 返回网格：挑片模式自动关闭，显示「导出保留 1」与挑片角标
  await page.getByRole('button', { name: '照片', exact: true }).click();
  await page.waitForSelector('.app[data-screen="grid"]', { timeout: 15_000 });
  const exportKeepText = (await page.locator('[data-act="export-keep"]').textContent())?.trim() ?? '';
  const pickFilterLabels = await page.evaluate(() =>
    [...document.querySelectorAll('.grid-cull-bar .chip[data-pick-filter]')].map((b) => b.textContent?.trim() ?? ''),
  );
  const gridKeepBadge = await page.locator('.gscroll .cell[data-pick="keep"] .pick-bdg.pick-keep').count();
  const gridRejectBadge = await page.locator('.gscroll .cell[data-pick="reject"] .pick-bdg.pick-reject').count();

  // 等草稿防抖落盘后刷新：验证非阻塞恢复条可恢复 pick 且未改像素的图 rev 仍为 0
  await page.waitForTimeout(600);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitBoot(page);
  await importGrid(page, manifest.photos);
  await page.waitForSelector('.draftbar[data-state="draft-restore"]', { timeout: 15_000 });
  await page.locator('.draftbar [data-act="restore-drafts"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell[data-pick="keep"]').length === 1 && document.querySelectorAll('.gscroll .cell[data-pick="reject"]').length === 1, null, { timeout: 15_000 });
  const restoredKeep = await page.locator('.gscroll .cell[data-pick="keep"]').count();
  const restoredReject = await page.locator('.gscroll .cell[data-pick="reject"]').count();

  out.facts.desk = {
    hasStartCull,
    hasExportKeepBefore,
    themeFlow: [initialTheme, toggledTheme, gridThemeAfterToggle, gridThemeRestored],
    pickFilterLabels,
    navCullCount,
    bannerCount,
    cullModeEntered,
    dockZeroOverlap,
    undoVisibleAfterPick,
    undoRestoredPick,
    zoomedByBtn,
    resetByKey,
    stageMenuActs,
    dialVisible,
    contrastLabel,
    resetLabel,
    editAutoKeepPos,
    showAllBtnVisible,
    editResetAllPos,
    framedKeptOnHold,
    framedHoldShift,
    advancedDistinct: stem0 !== stem1 && stem1 !== stem2 && stem0 !== stem2,
    rejectToastHasCardNote: Boolean(gridRejectToast.includes('存储卡')),
    editorRejectToastRepeated: Boolean(toastText && toastText.includes('不会删除存储卡文件')),
    filmFilterVisible,
    keepFilmCells,
    keepPosText,
    rejectAttr,
    revsAfterCull,
    deskTools,
    deskToolbarOverflow,
    moreEdited,
    exportKeepText,
    gridKeepBadge,
    gridRejectBadge,
    restoredKeep,
    restoredReject,
  };
  await deskCtx.close();

  // 2) 手机竖屏 390×844：顶栏零溢出 + 5 键工具栏零溢出零换行 + 手机紧凑筛选条
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN' });
  const pPage = await phoneCtx.newPage();
  pPage.on('pageerror', (e) => out.pageErrors.push(`phone: ${e.message}`));
  await pPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await waitBoot(pPage);
  await pPage.evaluate(() => localStorage.clear());
  await importGrid(pPage, manifest.photos);
  await pPage.locator('.gscroll .cell').first().click();
  await pPage.waitForSelector('.app[data-screen="editor"]', { timeout: 30_000 });
  const phoneGeo = await pPage.evaluate(() => {
    const nav = document.querySelector('.editor > .nav');
    const tb = document.querySelector('.editor > .toolbar');
    const btns = [...document.querySelectorAll('.editor > .toolbar .tbtn')].map((b) => {
      const r = b.getBoundingClientRect();
      const lab = b.querySelector('.tlab')?.getBoundingClientRect();
      return { tool: b.dataset.tool, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, right: Math.round(r.right * 10) / 10, labH: lab ? Math.round(lab.height * 10) / 10 : 0 };
    });
    const save = document.querySelector('.editor > .toolbar .save-btn')?.getBoundingClientRect();
    return {
      layout: document.querySelector('.app')?.dataset.layout ?? null,
      navOverflow: nav ? nav.scrollWidth > nav.clientWidth + 1 : null,
      navH: nav ? Math.round(nav.getBoundingClientRect().height) : null,
      tbOverflow: tb ? tb.scrollWidth > tb.clientWidth + 1 : null,
      saveRight: save ? Math.round(save.right * 10) / 10 : null,
      btns,
    };
  });
  // 点照片正下方底岛保留键 -> 无 .phone-strip 布局行，舞台高度 0px 跳动
  const stageHBeforePick = await pPage.evaluate(() => Math.round(document.querySelector('.editor .stage')?.getBoundingClientRect().height ?? 0));
  const phoneDockHitOk = await pPage.evaluate(() => {
    const btns = [...document.querySelectorAll('.stage-dock [data-act="pick-reject"], .stage-dock [data-act="pick-keep"], .stage-dock [data-act="zoom-1x"]')];
    const dock = document.querySelector('.stage-dock');
    const pv = document.querySelector('.editor .stage .pv')?.getBoundingClientRect();
    const dr = dock?.getBoundingClientRect();
    return Boolean(dock && pv && dr && pv.bottom <= dr.top + 0.5 && dock.scrollWidth <= dock.clientWidth + 1 && btns.every((b) => b.getBoundingClientRect().height >= 43.5));
  });
  await pPage.locator('.stage-dock [data-act="pick-keep"]').click();
  await pPage.waitForTimeout(100);
  const phoneFilterCount = await pPage.locator('[data-editor-filter="phone"]').count();
  const stageHAfterPick = await pPage.evaluate(() => Math.round(document.querySelector('.editor .stage')?.getBoundingClientRect().height ?? 0));
  const phoneKeepOn = await pPage.locator('.stage-dock [data-act="pick-keep"]').getAttribute('aria-pressed');
  // 手机竖屏点击底轨计数弹出毛玻璃筛选菜单，切「保留」后只剩 1/1，再切回「全部」
  await pPage.locator('.stage-dock [data-act="dock-filter"]').click();
  await pPage.waitForSelector('[data-dock-filter-pop="1"]', { state: 'visible', timeout: 5_000 });
  await pPage.locator('[data-dock-filter-pop="1"] [data-dock-pick="keep"]').click();
  await pPage.waitForFunction(() => (document.querySelector('.stage-dock [data-act="dock-filter"] .ai-pos-tx')?.textContent ?? '') === '留 1/1', null, { timeout: 5_000 });
  const phoneKeepOnlyPos = (await pPage.locator('.stage-dock [data-act="dock-filter"] .ai-pos-tx').textContent())?.trim() ?? '';
  const phoneNextDisabledInKeep = await pPage.locator('.stage-dock [data-act="dock-step-next"]').isDisabled();
  await pPage.locator('.stage-dock [data-act="dock-filter"]').click();
  await pPage.waitForSelector('[data-dock-filter-pop="1"]', { state: 'visible', timeout: 5_000 });
  await pPage.locator('[data-dock-filter-pop="1"] [data-dock-pick="all"]').click();
  await pPage.waitForFunction(() => (document.querySelector('.stage-dock [data-act="dock-filter"] .ai-pos-tx')?.textContent ?? '') === '1 / 3', null, { timeout: 5_000 });
  // 点一级边框键直开边框带
  await pPage.locator('.editor .toolbar .tbtn[data-tool="frame"]').click();
  await pPage.waitForSelector('.panel.frame .rc[data-style="leica"]', { state: 'visible', timeout: 15_000 });
  const phoneFrameOpened = await pPage.locator('.editor .toolbar .tbtn[data-tool="frame"]').evaluate((b) => b.classList.contains('on'));
  // 手机横屏 844×390：右栏 197px 内 .toolbar 零溢出，5 键保持 >= 44pt 最小热区且「更多」可滚入点击
  await pPage.setViewportSize({ width: 844, height: 390 });
  await pPage.waitForFunction(() => document.querySelector('.app')?.dataset.layout === 'phone-landscape', null, { timeout: 10_000 });
  const phoneLandGeo = await pPage.evaluate(() => {
    const tb = document.querySelector('.editor > .toolbar');
    const wrap = document.querySelector('.editor > .toolbar .toolbar-tools');
    const btns = [...document.querySelectorAll('.editor > .toolbar .tbtn')].map((b) => {
      const r = b.getBoundingClientRect();
      const lab = b.querySelector('.tlab')?.getBoundingClientRect();
      return { tool: b.dataset.tool, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, labH: lab ? Math.round(lab.height * 10) / 10 : 0 };
    });
    return {
      tbOverflow: tb ? tb.scrollWidth > tb.clientWidth + 1 : null,
      wrapScrollable: wrap ? wrap.scrollWidth > wrap.clientWidth + 1 : null,
      btns,
    };
  });
  await pPage.locator('.editor .toolbar .tbtn[data-tool="more"]').click();
  await pPage.waitForSelector('.more-sheet', { state: 'visible', timeout: 10_000 });
  const phoneLandMoreOpened = await pPage.locator('.more-sheet').isVisible();
  out.facts.phone = { phoneGeo, phoneDockHitOk, phoneFilterCount, stageJumpPx: Math.abs(stageHAfterPick - stageHBeforePick), phoneKeepOn, phoneKeepOnlyPos, phoneNextDisabledInKeep, phoneFrameOpened, phoneLandGeo, phoneLandMoreOpened };
  await phoneCtx.close();

  out.ok = true;
} catch (err) {
  out.error = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
} finally {
  writeFileSync(manifest.out, JSON.stringify(out, null, 2));
  await browser.close();
}
console.log(out.ok ? 'ok' : 'fail');
