// UX #5（「同上一张」一键沿用 + 电脑 ⌘C/⌘V + 舞台右键上下文菜单）真实浏览器验收驱动。
// 覆盖手机竖屏 390×844 与电脑 1407×882。
// 隐私：输出仅包含脱敏计数、几何矩形与固定界面标签，不记录照片路径或 EXIF。

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, base, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const URL0 = base.endsWith('/') ? base : `${base}/`;
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';
const IS_MAC = process.platform === 'darwin';
const MOD_KEY = IS_MAC ? 'Meta' : 'Control';
const MOD_GLYPH = IS_MAC ? '⌘' : 'Ctrl+';

const out = { error: null, pageErrors: [], surfaces: {} };

function redact(text) {
  return String(text).replace(/\/(?:Volumes|Users|private|var|tmp)\/\S+/g, '[path]').slice(0, 400);
}

function touchInit(n) {
  return `Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => ${n} });`;
}

const frames = (page, n = 3) =>
  page.evaluate(
    (k) =>
      new Promise((done) => {
        let left = k;
        const tick = () => (--left <= 0 ? done(null) : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
    n,
  );

async function newSurface(browser, label, { width, height, touch, ua }) {
  const opts = { viewport: { width, height }, deviceScaleFactor: 2, hasTouch: touch > 0, isMobile: touch > 0, locale: 'zh-CN' };
  if (ua) opts.userAgent = ua;
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript({ content: touchInit(touch) });
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${label}: ${redact(err.message)}`));
  await page.goto(URL0, { waitUntil: 'domcontentloaded' });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 90_000 });
    const again = await page
      .waitForEvent('framenavigated', { timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!again) break;
  }
  await page.evaluate(() => localStorage.clear());
  if (manifest.pack) {
    await page.locator('input.calibpick').setInputFiles(manifest.pack);
    await page.waitForFunction(() => window.__gxrBook?.pack?.kind === 'user' && !window.__gxrBook.packBusy, null, { timeout: 60_000 });
  }
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.files);
  await page.waitForFunction(
    (n) => {
      const sub = document.querySelector('.nav small');
      return sub && !sub.textContent.includes('正在读取') && document.querySelectorAll('.cell').length >= n;
    },
    manifest.count,
    { timeout: 120_000 },
  );
  if (manifest.hasDat) {
    await page.waitForFunction(() => Boolean(window.__gxrBook?.dat && !window.__gxrBook.datBusy), null, { timeout: 60_000 });
  }
  return { ctx, page };
}

async function dismissPopovers(page) {
  const hdrDone = page.locator('[data-act="hdr-note-done"]');
  if (await hdrDone.isVisible().catch(() => false)) {
    await hdrDone.click().catch(() => {});
    await frames(page, 2);
  }
  const later = page.locator('.ask-sheet button', { hasText: '先不用' });
  if (await later.count()) await later.first().click().catch(() => {});
}

async function openPhoto(page, stem) {
  if (await page.locator('.screen.editor').count()) {
    await page.getByRole('button', { name: '照片', exact: true }).first().click().catch(() => {});
    await page.waitForSelector('[data-screen="grid"]', { timeout: 30_000 }).catch(() => {});
  }
  await page.locator(`.cell[data-id="${stem.toLowerCase()}"]`).first().evaluate((node) => node.click());
  await page.waitForFunction((want) => document.querySelector('.editor')?.dataset.photo === want, stem, { timeout: 120_000 });
  await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem, { timeout: 120_000 });
  await frames(page, 4);
  await dismissPopovers(page);
  await frames(page, 2);
}

async function switchViaFilmstrip(page, stem) {
  await page.locator(`.ipad-dock .ipad-filmstrip .cell[data-photo-id="${stem.toLowerCase()}"]`).first().click();
  await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem, { timeout: 30_000 });
  await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem, { timeout: 60_000 });
  await frames(page, 4);
  await dismissPopovers(page);
  await frames(page, 2);
}

async function clickTool(page, toolId) {
  await page.locator(`.editor .toolbar .tbtn[data-tool="${toolId}"]`).first().click();
  await frames(page, 4);
}

async function setSlider(page, selector, value) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible', timeout: 10_000 });
  await loc.evaluate((input, val) => {
    input.value = String(val);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await frames(page, 3);
}

async function readEdit(page, stem) {
  return page.evaluate((s) => {
    const edit = window.__gxrEdits?.().find((r) => r.stem === s) ?? null;
    const histCounts = window.__gxrHistory?.counts(s) ?? null;
    return {
      rev: edit?.rev ?? null,
      exposure: edit?.knobs?.exposure_ev ?? null,
      contrast: edit?.knobs?.contrast ?? null,
      choiceId: edit?.choice?.id ?? null,
      crop: edit?.crop ?? null,
      histCounts,
    };
  }, stem);
}

async function readChip(page) {
  return page.evaluate(() => {
    const chips = [...document.querySelectorAll('[data-act="same-as-prev"]')];
    const chip = chips[0] ?? null;
    if (!chip) return { count: 0, visible: false, hidden: true, notRc: true, hit: null, insideViewport: false, insideDock: false };
    const cs = getComputedStyle(chip);
    const b = chip.getBoundingClientRect();
    const visible = !chip.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0;
    const dock = document.querySelector('.ipad-dock')?.getBoundingClientRect() ?? null;
    const insideViewport = visible && b.left >= -0.5 && b.top >= -0.5 && b.right <= window.innerWidth + 0.5 && b.bottom <= window.innerHeight + 0.5;
    const insideDock = Boolean(
      visible && dock && b.left >= dock.left - 1 && b.top >= dock.top - 1 && b.right <= dock.right + 1 && b.bottom <= dock.bottom + 1,
    );
    return {
      count: chips.length,
      visible,
      hidden: chip.hidden || cs.display === 'none',
      notRc: !chip.classList.contains('rc'),
      hit: { w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 },
      insideViewport,
      insideDock,
    };
  });
}

async function readActionToast(page) {
  return page.evaluate(() => {
    const node = document.querySelector('[data-same-prev-toast="1"]');
    if (!node) return { visible: false, text: '', undoVisible: false };
    const cs = getComputedStyle(node);
    const b = node.getBoundingClientRect();
    const undo = node.querySelector('[data-act="same-as-prev-undo"]');
    const ub = undo?.getBoundingClientRect() ?? null;
    return {
      visible: cs.display !== 'none' && b.width > 0 && b.height > 0,
      text: node.textContent?.trim() ?? '',
      undoVisible: Boolean(ub && ub.width > 0 && ub.height > 0),
    };
  });
}

async function runPhone(browser) {
  const { ctx, page } = await newSurface(browser, 'phone', { width: 390, height: 844, touch: 1, ua: IPHONE_UA });
  const [stem1, stem2, stem3] = manifest.stems;
  try {
    await openPhoto(page, stem1);
    const layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);
    const p1Chip = await readChip(page);

    // Edit P1: pick recipe (if DAT), adjust exposure = 0.8, and apply 3:2 crop (must be excluded by 同上一张)
    let prevChoiceId = null;
    if (manifest.hasDat) {
      const other = page.locator('.panel.recipe [data-recipes="1"] .rc[data-card]:not(.on)').first();
      await other.click();
      await frames(page, 4);
      prevChoiceId = (await readEdit(page, stem1)).choiceId;
    }
    await clickTool(page, 'adjust');
    await setSlider(page, '.editor .panel.adjust input[type="range"]', 0.8);
    await clickTool(page, 'crop');
    await page.locator('.editor .crop-panel .chips button[data-preset="3:2"]').first().click();
    await page.waitForFunction((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.crop?.preset === '3:2', stem1, { timeout: 15_000 });
    await frames(page, 4);

    // Advance to P2 (same time group, untouched)
    await openPhoto(page, stem2);
    const p2Chip = await readChip(page);

    // Tap 同上一张
    await page.locator('[data-act="same-as-prev"]').first().click();
    await frames(page, 4);
    const p2After = await readEdit(page, stem2);
    const p2ChipAfter = await readChip(page);
    const toastAfter = await readActionToast(page);

    // Tap 撤销 on action toast
    await page.locator('[data-act="same-as-prev-undo"]').first().click();
    await frames(page, 4);
    const p2Undone = await readEdit(page, stem2);
    const toastAfterUndo = await readActionToast(page);
    const p2ChipAfterUndo = await readChip(page);

    // Open P3 (different time group, untouched) -> chip must stay hidden
    await openPhoto(page, stem3);
    const p3Chip = await readChip(page);

    // Touch phone must not open desktop context menu on contextmenu event
    const stageBox = await page.locator('.editor .stage').boundingBox();
    await page.mouse.click(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2, { button: 'right' });
    await frames(page, 2);
    const touchContextMenuBlocked = (await page.locator('[data-stage-menu="1"]').count()) === 0;

    return {
      layout,
      p1ChipHidden: p1Chip.hidden,
      p1ChipDomCount: p1Chip.count,
      p2ChipVisible: p2Chip.visible,
      p2ChipNotRc: p2Chip.notRc,
      p2ChipHit: p2Chip.hit,
      p2ChipInsideViewport: p2Chip.insideViewport,
      afterApply: {
        exposure: p2After.exposure,
        crop: p2After.crop,
        rev: p2After.rev,
        histCounts: p2After.histCounts,
        choiceMatchesPrev: prevChoiceId === null || p2After.choiceId === prevChoiceId,
        chipHidden: p2ChipAfter.hidden,
        toastVisible: toastAfter.visible,
        toastText: toastAfter.text,
        undoBtnVisible: toastAfter.undoVisible,
      },
      afterUndo: {
        exposure: p2Undone.exposure,
        choiceId: p2Undone.choiceId,
        rev: p2Undone.rev,
        histCounts: p2Undone.histCounts,
        toastGone: !toastAfterUndo.visible,
        chipHidden: p2ChipAfterUndo.hidden,
      },
      p3CrossGroupChipHidden: p3Chip.hidden,
      touchContextMenuBlocked,
    };
  } finally {
    await ctx.close();
  }
}

async function runComputer(browser) {
  const { ctx, page } = await newSurface(browser, 'computer', { width: 1407, height: 882, touch: 0, ua: null });
  const [stem1, stem2, stem3] = manifest.stems;
  try {
    await openPhoto(page, stem1);
    const layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);

    // Untouched Cmd+C and Cmd+V polite toasts
    await page.keyboard.press(`${MOD_KEY}+c`);
    await frames(page, 2);
    const untouchedCopyToast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? '');
    await page.keyboard.press(`${MOD_KEY}+v`);
    await frames(page, 2);
    const emptyPasteToast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? '');

    // Edit P1: recipe (if DAT) + exposure 1.1 + contrast 20 + crop 1:1
    let prevChoiceId = null;
    if (manifest.hasDat) {
      const other = page.locator('.ipad-dock [data-recipes="1"] .rc[data-card]:not(.on)').first();
      await other.click();
      await frames(page, 4);
      prevChoiceId = (await readEdit(page, stem1)).choiceId;
    }
    await setSlider(page, '.editor .panel.adjust input[data-key="exposure_ev"]', 1.1);
    await setSlider(page, '.editor .panel.adjust input[data-key="contrast"]', 20);
    await clickTool(page, 'crop');
    await page.locator('.editor .crop-panel .chips button[data-preset="1:1"]').first().click();
    await page.waitForFunction((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.crop?.preset === '1:1', stem1, { timeout: 15_000 });
    await clickTool(page, 'adjust');
    await frames(page, 3);

    // Check P2 same-as-prev chip in computer dock
    await switchViaFilmstrip(page, stem2);
    const p2Chip = await readChip(page);

    // Return to P1 and press Cmd+C -> brief toast, no modal; same-source Cmd+V is a polite no-op
    await switchViaFilmstrip(page, stem1);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    const revP1Before = (await readEdit(page, stem1)).rev;
    await page.keyboard.press(`${MOD_KEY}+c`);
    await frames(page, 3);
    const copyToast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? '');
    const copyOpenedSheet = (await page.locator('.paste-sheet, .paste-dlg').count()) > 0;

    await page.keyboard.press(`${MOD_KEY}+v`);
    await frames(page, 3);
    const sameSourceToast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? '');
    const sameSourceRevUnchanged = (await readEdit(page, stem1)).rev === revP1Before;

    // Move to P2 and press Cmd+V -> in-place apply + 1 Undo step + action toast, then Cmd+Z immediately while toast open
    await switchViaFilmstrip(page, stem2);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press(`${MOD_KEY}+v`);
    await frames(page, 4);
    const p2AfterPaste = await readEdit(page, stem2);
    const sliderVal = await page.locator('.editor .panel.adjust input[data-key="exposure_ev"]').first().inputValue();
    const p2ChipAfterPaste = await readChip(page);
    const pasteToast = await readActionToast(page);

    await page.keyboard.press(`${MOD_KEY}+z`);
    await frames(page, 4);
    const p2AfterCmdZ = await readEdit(page, stem2);
    const toastAfterCmdZ = await readActionToast(page);

    // P1 regression: pasting identical values onto an already-matching photo does NOT push a new history step and must NOT show an Undo action toast
    await page.keyboard.press(`${MOD_KEY}+v`);
    await frames(page, 4);
    const beforeRepeatUndo = (await readEdit(page, stem2)).histCounts.undo;
    await page.keyboard.press(`${MOD_KEY}+v`);
    await frames(page, 4);
    const afterRepeatPaste = await readEdit(page, stem2);
    const repeatActionToast = await readActionToast(page);
    const repeatPlainToast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? '');
    await page.keyboard.press(`${MOD_KEY}+z`);
    await frames(page, 4);
    const afterRepeatUndo = await readEdit(page, stem2);

    // Context menu tests on P1
    await switchViaFilmstrip(page, stem1);
    const stageRect = await page.locator('.editor .stage').boundingBox();
    const dockTop = await page.evaluate(() => {
      const dock = document.querySelector('.editor .stage .stage-dock');
      if (!dock) return null;
      const r = dock.getBoundingClientRect();
      return r.height > 0 ? r.top : null;
    });
    // Right-click near bottom-right corner of stage (above stage-dock) to test viewport clamping
    const cornerX = Math.round(stageRect.x + stageRect.width - 12);
    const cornerY = Math.round(Math.min(stageRect.y + stageRect.height, dockTop ?? stageRect.y + stageRect.height) - 12);
    await page.mouse.click(cornerX, cornerY, { button: 'right' });
    await page.waitForSelector('[data-stage-menu="1"]', { timeout: 5_000 });
    await frames(page, 2);

    const menuInfo = await page.evaluate(() => {
      const m = document.querySelector('[data-stage-menu="1"]');
      if (!m) return null;
      const b = m.getBoundingClientRect();
      const items = [...m.querySelectorAll('[role="menuitem"]')];
      const kbds = [...m.querySelectorAll('kbd')].map((k) => k.textContent?.trim() ?? '');
      return {
        opened: m.matches(':popover-open') || m.dataset.open === '1',
        role: m.getAttribute('role'),
        itemCount: items.length,
        kbds,
        rect: { x: b.left, y: b.top, r: b.right, b: b.bottom },
        vw: window.innerWidth,
        vh: window.innerHeight,
        activeAct: document.activeElement?.getAttribute('data-act') ?? null,
      };
    });
    const insideViewport = Boolean(
      menuInfo &&
        menuInfo.rect.x >= 0 &&
        menuInfo.rect.y >= 0 &&
        menuInfo.rect.r <= menuInfo.vw + 0.5 &&
        menuInfo.rect.b <= menuInfo.vh + 0.5,
    );
    // Clamped: bottom-right click should flip left/up so menu doesn't stick past cornerX/cornerY overflow
    const clampedCorner = Boolean(insideViewport && menuInfo.rect.r <= menuInfo.vw - 7 && menuInfo.rect.b <= menuInfo.vh - 7);

    // Keyboard navigation inside menu: paste is disabled on P1 (same source), so ArrowDown must skip it!
    const initialAct = menuInfo.activeAct;
    await page.keyboard.press('ArrowDown');
    const afterDownSkippedDisabledPaste = await page.evaluate(() => document.activeElement?.getAttribute('data-act') ?? null);
    await page.keyboard.press('End');
    const afterEnd = await page.evaluate(() => document.activeElement?.getAttribute('data-act') ?? null);
    await page.keyboard.press('Home');
    const afterHome = await page.evaluate(() => document.activeElement?.getAttribute('data-act') ?? null);
    await page.keyboard.press('ArrowUp');
    const afterUpWrap = await page.evaluate(() => document.activeElement?.getAttribute('data-act') ?? null);

    // Esc closes ONLY the menu and keeps editor open
    await page.keyboard.press('Escape');
    await frames(page, 3);
    const escClosedOnlyMenu = (await page.locator('[data-stage-menu="1"]').count()) === 0;
    const escKeptEditor = (await page.evaluate(() => document.querySelector('.app')?.dataset.screen)) === 'editor';

    const openMenuCenter = async () => {
      const box = await page.locator('.editor .stage').boundingBox();
      await page.mouse.click(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), { button: 'right' });
      await page.waitForSelector('[data-stage-menu="1"]', { timeout: 5_000 });
      await frames(page, 2);
    };

    // Item 1: Copy via menu on P1
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-copy"]').click();
    await frames(page, 3);
    const menuCopyWorked = (await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? '')).startsWith('已复制 ');

    // Item 2: Paste via menu on P3 (different photo) + Undo cleanly
    await switchViaFilmstrip(page, stem3);
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-paste"]').click();
    await frames(page, 4);
    const p3Pasted = await readEdit(page, stem3);
    const menuPasteWorked = p3Pasted.exposure === 1.1 && p3Pasted.contrast === 20;
    const menuPasteUndoCount = p3Pasted.histCounts?.undo ?? 0;
    await page.keyboard.press(`${MOD_KEY}+z`);
    await frames(page, 4);
    const p3Undone = await readEdit(page, stem3);
    const menuPasteUndoneClean = p3Undone.exposure === 0 && p3Undone.contrast === 0;

    // Back to P1 for items 3, 4, 6, 5
    await switchViaFilmstrip(page, stem1);

    // Item 3: Apply to group -> opens confirm dialog
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-apply-group"]').click();
    await page.waitForSelector('.dlg.paste-dlg[data-state="confirm"]', { timeout: 5_000 });
    const confirmTitle = await page.locator('.dlg.paste-dlg h2').textContent();
    const menuApplyGroupOpenedConfirm = Boolean(confirmTitle && confirmTitle.includes('套用到这一组的 1 张'));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.dlg.paste-dlg'), null, { timeout: 5_000 });
    await frames(page, 2);

    // Item 4: Compare original preview toggle + auto-releases (click, Esc without leaving editor, window blur)
    const restSub = await page.evaluate(() => document.querySelector('.editor .nav .t small')?.textContent?.trim() ?? '');
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-compare"]').click();
    await frames(page, 3);
    const heldSub = await page.evaluate(() => document.querySelector('.editor .nav .t small')?.textContent?.trim() ?? '');
    const heldPressed = await page.evaluate(() => document.querySelector('[data-act="compare-hold"]')?.getAttribute('aria-pressed') ?? '');
    // Release by primary click on stage
    const sbox = await page.locator('.editor .stage').boundingBox();
    await page.mouse.click(Math.round(sbox.x + sbox.width / 2), Math.round(sbox.y + sbox.height / 2));
    await frames(page, 3);
    const releasedByClick = (await page.evaluate(() => document.querySelector('.editor .nav .t small')?.textContent?.trim() ?? '')) === restSub;

    // Release by Esc without leaving editor
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-compare"]').click();
    await frames(page, 3);
    await page.keyboard.press('Escape');
    await frames(page, 3);
    const releasedByEscKeptEditor = await page.evaluate(
      (wantSub) =>
        document.querySelector('.editor .nav .t small')?.textContent?.trim() === wantSub &&
        document.querySelector('.app')?.dataset.screen === 'editor',
      restSub,
    );

    // Release by window blur
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-compare"]').click();
    await frames(page, 3);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await frames(page, 3);
    const releasedByBlur = (await page.evaluate(() => document.querySelector('.editor .nav .t small')?.textContent?.trim() ?? '')) === restSub;

    // Item 6: Photo info sheet
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-info"]').click();
    await page.waitForSelector('.ms[data-state="photo-info"]', { timeout: 5_000 });
    const menuPhotoInfoOpened = await page.locator('.ms[data-state="photo-info"]').isVisible();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.ms[data-state="photo-info"]'), null, { timeout: 5_000 });
    await frames(page, 2);

    // Item 5: Quick export
    await openMenuCenter();
    await page.locator('[data-stage-menu="1"] [data-act="stage-menu-export"]').click();
    await page.waitForFunction(() => Boolean(document.querySelector('.pdock')), null, { timeout: 60_000 });
    const menuExportStartedQuick = (await page.locator('.ms.export').count()) === 0;
    const moreBtnStillVisible = await page.locator('.editor .nav [data-act="editor-more"]').isVisible();

    return {
      layout,
      untouchedCopyToast,
      emptyPasteToast,
      p2ChipVisible: p2Chip.visible,
      p2ChipInsideDock: p2Chip.insideDock,
      shortcuts: {
        copyToast,
        copyOpenedSheet,
        sameSourceToast,
        sameSourceRevUnchanged,
        afterPaste: {
          exposure: p2AfterPaste.exposure,
          contrast: p2AfterPaste.contrast,
          crop: p2AfterPaste.crop,
          rev: p2AfterPaste.rev,
          histCounts: p2AfterPaste.histCounts,
          choiceMatchesPrev: prevChoiceId === null || p2AfterPaste.choiceId === prevChoiceId,
          sliderVal,
          chipHidden: p2ChipAfterPaste.hidden,
          toastVisible: pasteToast.visible,
          toastText: pasteToast.text,
        },
        afterCmdZ: {
          exposure: p2AfterCmdZ.exposure,
          contrast: p2AfterCmdZ.contrast,
          choiceId: p2AfterCmdZ.choiceId,
          rev: p2AfterCmdZ.rev,
          histCounts: p2AfterCmdZ.histCounts,
          toastGone: !toastAfterCmdZ.visible,
        },
        identicalPaste: {
          noExtraHistoryStep: afterRepeatPaste.histCounts.undo === beforeRepeatUndo,
          actionToastVisible: repeatActionToast.visible,
          plainToast: repeatPlainToast,
          cmdZRestoredClean: afterRepeatUndo.exposure === 0 && afterRepeatUndo.contrast === 0,
        },
      },
      contextMenu: {
        mod: MOD_GLYPH,
        opened: menuInfo?.opened ?? false,
        role: menuInfo?.role ?? null,
        itemCount: menuInfo?.itemCount ?? 0,
        kbds: menuInfo?.kbds ?? [],
        insideViewport,
        clampedCorner,
        kbNav: {
          initialAct,
          afterDownSkippedDisabledPaste,
          afterEnd,
          afterHome,
          afterUpWrap,
        },
        escClosedOnlyMenu,
        escKeptEditor,
        menuCopyWorked,
        menuPasteWorked,
        menuPasteUndoCount,
        menuPasteUndoneClean,
        menuApplyGroupOpenedConfirm,
        compare: {
          heldSub,
          heldPressed,
          releasedByClick,
          releasedByEscKeptEditor,
          releasedByBlur,
        },
        menuPhotoInfoOpened,
        menuExportStartedQuick,
        moreBtnStillVisible,
      },
    };
  } finally {
    await ctx.close();
  }
}

const browser = await launchPinnedChromium({ args: GPU_ARGS });
try {
  out.surfaces.phone = await runPhone(browser);
  out.surfaces.computer = await runComputer(browser);
} catch (err) {
  out.error = redact(err?.stack || err?.message || String(err));
} finally {
  await browser.close();
}

writeFileSync(manifest.out, JSON.stringify(out, null, 2));
process.stdout.write(`${JSON.stringify({ ok: out.error === null && out.pageErrors.length === 0 })}\n`);
if (out.error !== null) process.exit(1);
