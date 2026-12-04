// UX #6（单张照片撤销/重做 + 顶栏渐进披露 + ⌘Z/⇧⌘Z + 舞台右下角对比按钮 ◐）真实浏览器验收驱动。
// 覆盖电脑 1407×882、手机竖屏 390×844 与手机横屏 844×390。
// 隐私：输出仅包含脱敏计数、几何矩形与固定界面标签，不记录照片名、路径或 EXIF。

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, base, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const URL0 = base.endsWith('/') ? base : `${base}/`;
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';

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
  await page.waitForFunction(() => {
    const s = document.querySelector('.app')?.dataset.settled;
    return Boolean(s && s !== '0');
  }, null, { timeout: 120_000 });
  await frames(page, 4);
  await dismissPopovers(page);
  await frames(page, 2);
}

async function clickTool(page, toolId) {
  await page.locator(`.editor .toolbar .tbtn[data-tool="${toolId}"]`).first().click();
  await frames(page, 4);
}

async function readState(page, stem) {
  return page.evaluate((photoStem) => {
    const rect = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return null;
      const b = el.getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) return null;
      return {
        x: Math.round(b.left * 10) / 10,
        y: Math.round(b.top * 10) / 10,
        w: Math.round(b.width * 10) / 10,
        h: Math.round(b.height * 10) / 10,
      };
    };
    const inside = (a, b) => Boolean(a && b && a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.w <= b.x + b.w + 1 && a.y + a.h <= b.y + b.h + 1);
    const app = document.querySelector('.app');
    const screen = document.querySelector('.screen.editor');
    const nav = screen?.querySelector(':scope > .nav') ?? null;
    const stage = screen?.querySelector(':scope > .stage') ?? null;
    const pv = stage?.querySelector('.pv') ?? null;
    const histGroup = nav?.querySelector('.nav-history') ?? null;
    const undoBtn = nav?.querySelector('[data-act="undo"]') ?? null;
    const redoBtn = nav?.querySelector('[data-act="redo"]') ?? null;
    const fullBtn = nav?.querySelector('[data-act="full-view"]') ?? null;
    const hdrBtn = nav?.querySelector('[data-act="hdr-toggle"]') ?? null;
    const moreBtn = nav?.querySelector('[data-act="editor-more"]') ?? null;
    const compareBtn = stage?.querySelector('[data-act="compare-hold"]') ?? null;
    const histFloat = stage?.querySelector('.hist-float') ?? null;
    const navRect = rect(nav);
    const stageRect = rect(stage);
    const undoRect = rect(undoBtn);
    const redoRect = rect(redoBtn);
    const fullRect = rect(fullBtn);
    const hdrRect = rect(hdrBtn);
    const moreRect = rect(moreBtn);
    const compareRect = rect(compareBtn);
    const histRect = rect(histFloat);
    const edit = window.__gxrEdits?.().find((r) => r.stem === photoStem) ?? null;
    const histCounts = window.__gxrHistory?.counts(photoStem) ?? null;
    const overlaps = Boolean(
      compareRect &&
        histRect &&
        compareRect.x < histRect.x + histRect.w &&
        compareRect.x + compareRect.w > histRect.x &&
        compareRect.y < histRect.y + histRect.h &&
        compareRect.y + compareRect.h > histRect.y,
    );
    return {
      layout: app?.dataset.layout ?? null,
      drag: app?.dataset.drag ?? null,
      collapsed: screen?.dataset.collapsed ?? null,
      decor: pv?.dataset.decor ?? null,
      sub: nav?.querySelector('.t small')?.textContent?.trim() ?? '',
      title: nav?.querySelector('.t b')?.textContent?.trim() ?? '',
      navOverflow: nav ? nav.scrollWidth > nav.clientWidth + 1 : false,
      domCounts: {
        undo: document.querySelectorAll('[data-act="undo"]').length,
        redo: document.querySelectorAll('[data-act="redo"]').length,
        compare: document.querySelectorAll('[data-act="compare-hold"]').length,
      },
      histGroupHidden: Boolean(!histGroup || histGroup.hidden || getComputedStyle(histGroup).display === 'none'),
      undoVisible: Boolean(undoRect),
      redoVisible: Boolean(redoRect),
      undoDisabled: undoBtn ? undoBtn.disabled : null,
      redoDisabled: redoBtn ? redoBtn.disabled : null,
      undoHit: undoRect ? { w: undoRect.w, h: undoRect.h } : null,
      redoHit: redoRect ? { w: redoRect.w, h: redoRect.h } : null,
      leftOfFullView: Boolean(redoRect && fullRect && redoRect.x + redoRect.w <= fullRect.x + 1),
      hdrInsideNav: inside(hdrRect, navRect),
      moreInsideNav: inside(moreRect, navRect),
      compareVisible: Boolean(compareRect),
      comparePressed: compareBtn?.getAttribute('aria-pressed') ?? null,
      compareTitle: compareBtn?.getAttribute('title') ?? null,
      compareInsideStage: inside(compareRect, stageRect),
      compareHit: compareRect ? { w: compareRect.w, h: compareRect.h } : null,
      histFloatVisible: Boolean(histRect),
      histOverlapsCompare: overlaps,
      edit: edit
        ? {
            rev: edit.rev,
            exposure: edit.knobs.exposure_ev,
            contrast: edit.knobs.contrast,
            choiceId: edit.choice?.id ?? null,
            borderStyle: edit.border?.style ?? 'none',
            crop: edit.crop ?? null,
          }
        : null,
      histCounts,
    };
  }, stem);
}

async function setSliderValue(page, selector, value) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible', timeout: 10_000 });
  await loc.evaluate((input, val) => {
    input.value = String(val);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await frames(page, 3);
}

async function runComputer(browser) {
  const { ctx, page } = await newSurface(browser, 'computer', { width: 1407, height: 882, touch: 0, ua: null });
  const stem1 = manifest.stems[0];
  const stem2 = manifest.stems[1];
  const res = {};
  try {
    await openPhoto(page, stem1);
    res.untouched = await readState(page, stem1);

    // Step 1: Adjust exposure_ev = 1.2
    await setSliderValue(page, '.editor .panel.adjust input[data-key="exposure_ev"]', 1.2);
    const afterAdjust = await readState(page, stem1);

    // Step 2: Recipe switch (when DAT available)
    const choiceBefore = afterAdjust.edit.choiceId;
    let choiceAfter = choiceBefore;
    if (manifest.hasDat) {
      const otherCard = page.locator('.ipad-dock [data-recipes="1"] .rc[data-card]:not(.on)').first();
      await otherCard.click();
      await frames(page, 4);
      choiceAfter = (await readState(page, stem1)).edit.choiceId;
    }

    // Step 3: Add Leica frame
    await clickTool(page, 'more');
    await page.locator('.more-panel [data-more="frame"]').first().click();
    await frames(page, 4);
    await page.locator('.panel.frame .rc[data-style="leica"]').first().click();
    await page.waitForSelector('.editor .stage .pv[data-decor="1"]', { timeout: 30_000 });
    await frames(page, 4);

    // Step 4: Enter crop (compare button hidden), apply 3:2, then verify repeat/refit adds 0 steps
    await clickTool(page, 'crop');
    await page.waitForSelector('.editor .crop-overlay:not([hidden]) .cbox', { timeout: 10_000 });
    await frames(page, 3);
    const cropHiddenCompare = !(await page.locator('.editor [data-act="compare-hold"]').isVisible());
    await page.locator('.editor .crop-panel .chips button[data-preset="3:2"]').first().click();
    await page.waitForFunction((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.crop?.preset === '3:2', stem1, { timeout: 15_000 });
    await frames(page, 4);
    const afterCrop = await readState(page, stem1);

    // Repeat same 3:2 preset and re-enter crop (refit) -> 0 extra steps
    await page.locator('.editor .crop-panel .chips button[data-preset="3:2"]').first().click();
    await frames(page, 5);
    await clickTool(page, 'adjust');
    await clickTool(page, 'crop');
    await frames(page, 4);
    const afterRefit = await readState(page, stem1);

    res.edits = {
      afterAdjust,
      cropHiddenCompare,
      totalSteps: afterCrop.histCounts.undo,
      refitZeroSteps: afterRefit.histCounts.undo === afterCrop.histCounts.undo,
    };

    // Undo step by step (mix of top-bar button click and Cmd+Z)
    await clickTool(page, 'adjust');
    await frames(page, 3);
    const revBeforeUndo = (await readState(page, stem1)).edit.rev;
    await page.locator('.editor .nav [data-act="undo"]').click();
    await frames(page, 5);
    const sUndoCrop = await readState(page, stem1);

    // Blur button and use Cmd+Z for Frame
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press('Meta+z');
    await frames(page, 5);
    const sUndoFrame = await readState(page, stem1);

    let sUndoRecipe = null;
    if (manifest.hasDat) {
      await page.keyboard.press('Meta+z');
      await frames(page, 5);
      const st = await readState(page, stem1);
      sUndoRecipe = { choiceId: st.edit.choiceId, choiceRestored: st.edit.choiceId === choiceBefore };
    }

    await page.locator('.editor .nav [data-act="undo"]').click();
    await frames(page, 4);
    const sUndoAll = await readState(page, stem1);
    const sliderVal = await page.locator('.editor .panel.adjust input[data-key="exposure_ev"]').first().inputValue();

    // Redo all forward (mix of top-bar click and Shift+Cmd+Z)
    await page.locator('.editor .nav [data-act="redo"]').click();
    await frames(page, 4);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    for (let i = 1; i < res.edits.totalSteps; i += 1) {
      await page.keyboard.press('Shift+Meta+z');
      await frames(page, 5);
    }
    const sRedoAll = await readState(page, stem1);

    res.undoRedo = {
      afterUndoCrop: {
        crop: sUndoCrop.edit.crop,
        borderStyle: sUndoCrop.edit.borderStyle,
        revDelta: sUndoCrop.edit.rev - revBeforeUndo,
      },
      afterUndoFrame: {
        borderStyle: sUndoFrame.edit.borderStyle,
        decor: sUndoFrame.decor,
      },
      afterUndoRecipe: sUndoRecipe,
      afterUndoAll: {
        exposure: sUndoAll.edit.exposure,
        sliderVal,
        undoDisabled: sUndoAll.undoDisabled,
        redoDisabled: sUndoAll.redoDisabled,
        histGroupHidden: sUndoAll.histGroupHidden,
      },
      afterRedoAll: {
        exposure: sRedoAll.edit.exposure,
        borderStyle: sRedoAll.edit.borderStyle,
        cropPreset: sRedoAll.edit.crop?.preset ?? null,
        recipeRestored: sRedoAll.edit.choiceId === choiceAfter,
        redoDisabled: sRedoAll.redoDisabled,
      },
    };

    // Guards: sheet open blocks Cmd+Z; active slider drag hides compare and blocks Cmd+Z
    const stepsBeforeGuard = (await readState(page, stem1)).histCounts.undo;
    await page.locator('.editor .nav [data-act="editor-more"]').click();
    await page.waitForSelector('.ms[data-state="editor-more"]', { timeout: 5_000 });
    await page.keyboard.press('Meta+z');
    await frames(page, 2);
    const sheetBlocksCmdZ = (await readState(page, stem1)).histCounts.undo === stepsBeforeGuard;
    await page.keyboard.press('Escape');
    await frames(page, 3);

    const slider = page.locator('.editor .panel.adjust input[data-key="contrast"]').first();
    const sbox = await slider.boundingBox();
    await page.mouse.move(sbox.x + sbox.width * 0.5, sbox.y + sbox.height / 2);
    await page.mouse.down();
    await frames(page, 2);
    const dragHidesCompare = !(await page.locator('.editor [data-act="compare-hold"]').isVisible());
    await page.keyboard.press('Meta+z');
    await frames(page, 2);
    const dragBlocksCmdZ = (await readState(page, stem1)).histCounts.undo === stepsBeforeGuard;
    await page.mouse.up();
    await frames(page, 3);
    const afterDragCompareVisible = await page.locator('.editor [data-act="compare-hold"]').isVisible();
    res.guards = { sheetBlocksCmdZ, dragHidesCompare, dragBlocksCmdZ, afterDragCompareVisible };

    // Photo switch isolation: photo 2 starts untouched, edits independently, returning to photo 1 preserves stack
    await page.locator('.ipad-dock .ipad-filmstrip .cell:not(.cur)').first().click();
    await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem2, { timeout: 30_000 });
    await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem2, { timeout: 60_000 });
    await frames(page, 4);
    await dismissPopovers(page);
    const p2Start = await readState(page, stem2);
    await setSliderValue(page, '.editor .panel.adjust input[data-key="contrast"]', 25);
    const p2After = await readState(page, stem2);
    await page.locator('.ipad-dock .ipad-filmstrip .cell:not(.cur)').first().click();
    await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem1, { timeout: 30_000 });
    await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem1, { timeout: 60_000 });
    await frames(page, 4);
    const p1Back = await readState(page, stem1);
    res.photoSwitch = {
      p2UntouchedHidden: p2Start.histGroupHidden,
      p2UndoCount: p2After.histCounts.undo,
      p1PreservedUndoCount: p1Back.histCounts.undo,
    };

    // Compare button pointer hold/release, Space key, blur safety, and existing \ key
    const preCmp = await readState(page, stem1);
    const cmpLoc = page.locator('.editor [data-act="compare-hold"]');
    const cbox = await cmpLoc.boundingBox();
    await page.mouse.move(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2);
    await page.mouse.down();
    await frames(page, 3);
    const heldState = await readState(page, stem1);
    await page.mouse.up();
    await page.waitForTimeout(400);
    await frames(page, 3);
    const relState = await readState(page, stem1);

    await cmpLoc.focus();
    await page.keyboard.down('Space');
    await frames(page, 2);
    const spaceHeld = await readState(page, stem1);
    await page.keyboard.up('Space');
    await frames(page, 2);
    const spaceRel = await readState(page, stem1);

    // Blur while holding must release cleanly
    await page.mouse.move(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2);
    await page.mouse.down();
    await frames(page, 2);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await frames(page, 2);
    const blurReleased = (await readState(page, stem1)).sub === preCmp.sub;
    await page.mouse.up();
    await frames(page, 2);

    // Existing backslash shortcut still works
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.down('Backslash');
    await frames(page, 2);
    const bsHeld = (await readState(page, stem1)).sub === '原图';
    await page.keyboard.up('Backslash');
    await frames(page, 2);
    const bsRel = (await readState(page, stem1)).sub === preCmp.sub;

    res.compare = {
      restSub: preCmp.sub,
      pointerHoldSub: heldState.sub,
      pointerHoldPressed: heldState.comparePressed,
      pointerHoldDecor: heldState.decor,
      pointerReleaseSub: relState.sub,
      pointerReleasePressed: relState.comparePressed,
      collapsedAfterRelease: relState.collapsed,
      spaceHoldSub: spaceHeld.sub,
      spaceReleaseSub: spaceRel.sub,
      blurReleased,
      backslashStillWorks: bsHeld && bsRel,
    };

    // P1 regression: stamp live-preview typing must NOT push per-keystroke history entries, and cancel must not leave draft on stack
    await clickTool(page, 'more');
    await page.locator('.more-panel [data-more="stamp"]').first().click();
    await frames(page, 3);
    // Peek in stamp mode hides compare button cleanly so it is not covered by the overlay strip
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 3);
    const peekHidesCompare = !(await page.locator('.editor [data-act="compare-hold"]').isVisible());
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 3);

    await page.locator('.stamp-band [data-act="stamp-sheet"]').first().click();
    await page.waitForSelector('.stamp-sheet', { timeout: 5_000 });
    const stampSwitch = page.locator('.stamp-sheet input.switch').first();
    if (!(await stampSwitch.isChecked())) {
      await stampSwitch.click();
      await frames(page, 3);
    }
    await page.locator('.stamp-sheet [aria-label="内容"] button', { hasText: /^文字$/ }).click();
    await frames(page, 3);
    const beforeTypingUndo = (await readState(page, stem1)).histCounts.undo;
    const textInput = page.locator('.stamp-sheet input.txtbox').first();
    await textInput.focus();
    await textInput.fill('T');
    await page.waitForTimeout(220);
    await textInput.fill('TOKYO');
    await page.waitForTimeout(220);
    const midTypingUndo = (await readState(page, stem1)).histCounts.undo;
    await page.locator('.stamp-sheet .nb.bold').first().click();
    await page.waitForFunction(() => !document.querySelector('.stamp-sheet'), null, { timeout: 5_000 });
    await frames(page, 4);
    const afterCommitUndo = (await readState(page, stem1)).histCounts.undo;
    const committedText = await page.evaluate((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.stamp?.text ?? '', stem1);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press('Meta+z');
    await frames(page, 4);
    const afterOneUndoText = await page.evaluate((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.stamp?.text ?? '', stem1);

    // Draft cancel on photo switch: typing draft + pausing >120ms + switching photo must NOT leave draft on Undo stack
    const beforeCancelUndo = (await readState(page, stem1)).histCounts.undo;
    await page.locator('.stamp-band [data-act="stamp-sheet"]').first().click();
    await page.waitForSelector('.stamp-sheet', { timeout: 5_000 });
    const cancelInput = page.locator('.stamp-sheet input.txtbox').first();
    await cancelInput.fill('DRAFT');
    await page.waitForTimeout(220);
    // 直接触发切照片（走 cancelHostSheets -> cancel -> restoreText，绕开 scrim 的「完成」关闭）
    await page.locator('[data-act="dock-next"]').first().evaluate((btn) => btn.click());
    await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem2, { timeout: 30_000 });
    await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem2, { timeout: 60_000 });
    await frames(page, 4);
    await page.locator('.ipad-dock .ipad-filmstrip .cell:not(.cur)').first().click();
    await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem1, { timeout: 30_000 });
    await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem1, { timeout: 60_000 });
    await frames(page, 4);
    const afterCancelUndoCount = (await readState(page, stem1)).histCounts.undo;
    const afterCancelText = await page.evaluate((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.stamp?.text ?? '', stem1);

    // Frame more-sheet text: typing draft + pausing >140ms adds 0 steps; changing a non-text option flushes text cleanly and advances initialText
    await clickTool(page, 'more');
    await page.locator('.more-panel [data-more="frame"]').first().click();
    await frames(page, 3);
    await page.locator('.panel.frame .rc[data-style="instant"]').first().click();
    await frames(page, 4);
    await page.locator('.panel.frame .ipad-sub-act, .panel.frame [data-act="frame-settings"]').first().click();
    await frames(page, 3);
    await page.locator('.panel.frame [data-act="frame-more"]').first().click();
    await page.waitForSelector('.frame-more-sheet', { timeout: 5_000 });
    const frameBeforeUndo = (await readState(page, stem1)).histCounts.undo;
    const frameInput = page.locator('.frame-more-sheet input.txtbox').first();
    await frameInput.focus();
    await frameInput.fill('KYOTO');
    await page.waitForTimeout(240);
    const frameMidTypingUndo = (await readState(page, stem1)).histCounts.undo;
    await page.locator('.frame-more-sheet select[aria-label="成品比例"]').selectOption('4:5');
    await frames(page, 3);
    // Cancel sheet by switching photo right after changing ratio: KYOTO was already flushed on ratio change, NOT reverted!
    await page.locator('[data-act="dock-next"]').first().evaluate((btn) => btn.click());
    await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem2, { timeout: 30_000 });
    await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem2, { timeout: 60_000 });
    await frames(page, 4);
    await page.locator('.ipad-dock .ipad-filmstrip .cell:not(.cur)').first().click();
    await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem1, { timeout: 30_000 });
    await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem1, { timeout: 60_000 });
    await frames(page, 4);
    const frameAfterSwitch = await page.evaluate((s) => {
      const b = window.__gxrEdits?.().find((r) => r.stem === s)?.border;
      return b ? { text: b.text, ratio: b.output_ratio } : null;
    }, stem1);

    res.stampTextHistory = {
      peekHidesCompare,
      midTypingNoStep: midTypingUndo === beforeTypingUndo,
      commitSingleStep: afterCommitUndo === beforeTypingUndo + 1,
      committedText,
      oneUndoClearedAll: afterOneUndoText === '',
      cancelNoGhostStep: afterCancelUndoCount === beforeCancelUndo && afterCancelText === '',
      frameMidTypingNoStep: frameMidTypingUndo === frameBeforeUndo,
      frameFlushBeforeNonText: frameAfterSwitch?.text === 'KYOTO' && frameAfterSwitch?.ratio === '4:5',
    };
  } finally {
    await ctx.close();
  }
  return res;
}

async function runPhone(browser) {
  const { ctx, page } = await newSurface(browser, 'phone', { width: 390, height: 844, touch: 1, ua: IPHONE_UA });
  const stem = manifest.stems[0];
  try {
    await openPhoto(page, stem);
    const untouched = await readState(page, stem);

    // Edit exposure in adjust tab -> undo/redo visible, 390px top bar zero overflow
    await clickTool(page, 'adjust');
    await setSliderValue(page, '.editor .panel.adjust input[type="range"]', 1.0);
    const afterEdit = await readState(page, stem);

    await page.locator('.editor .nav [data-act="undo"]').click();
    await frames(page, 4);
    const afterUndoExposure = (await readState(page, stem)).edit.exposure;
    await page.locator('.editor .nav [data-act="redo"]').click();
    await frames(page, 4);
    const afterRedoExposure = (await readState(page, stem)).edit.exposure;

    // Compare button hold/release on touch device must NOT trigger StageZoom tap-to-collapse
    const preCmp = await readState(page, stem);
    const cbox = await page.locator('.editor [data-act="compare-hold"]').boundingBox();
    await page.mouse.move(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2);
    await page.mouse.down();
    await frames(page, 2);
    const holdSub = (await readState(page, stem)).sub;
    await page.mouse.up();
    await page.waitForTimeout(450);
    await frames(page, 2);
    const rel = await readState(page, stem);

    // Floating histogram open on phone -> compare button clears it with zero overlap
    await page.locator('.editor .panel.adjust [data-act="hist-toggle"]').click();
    await frames(page, 4);
    const withHist = await readState(page, stem);

    // Slider drag hides compare button
    const sbox = await page.locator('.editor .panel.adjust input[type="range"]').first().boundingBox();
    await page.mouse.move(sbox.x + sbox.width * 0.5, sbox.y + sbox.height / 2);
    await page.mouse.down();
    await frames(page, 2);
    const dragHidden = !(await page.locator('.editor [data-act="compare-hold"]').isVisible());
    await page.mouse.up();
    await frames(page, 2);

    // Crop hides compare button
    await clickTool(page, 'crop');
    const cropHidden = !(await page.locator('.editor [data-act="compare-hold"]').isVisible());

    // Phone landscape 844x390 with undo/redo visible: top bar zero overflow
    await clickTool(page, 'adjust');
    await page.setViewportSize({ width: 844, height: 390 });
    await frames(page, 5);
    const landscape = await readState(page, stem);

    return {
      untouched,
      afterEdit,
      undoRedo: { afterUndoExposure, afterRedoExposure },
      compare: {
        restSub: preCmp.sub,
        holdSub,
        releaseSub: rel.sub,
        collapsedAfterRelease: rel.collapsed,
      },
      histFloat: {
        histVisible: withHist.histFloatVisible,
        compareVisible: withHist.compareVisible,
        overlaps: withHist.histOverlapsCompare,
        compareInsideStage: withHist.compareInsideStage,
      },
      dragHidden,
      cropHidden,
      landscape: {
        layout: landscape.layout,
        navOverflow: landscape.navOverflow,
        histGroupHidden: landscape.histGroupHidden,
        undoHit: landscape.undoHit,
        redoHit: landscape.redoHit,
        hdrInsideNav: landscape.hdrInsideNav,
        moreInsideNav: landscape.moreInsideNav,
      },
    };
  } finally {
    await ctx.close();
  }
}

const browser = await launchPinnedChromium({ args: GPU_ARGS });
try {
  out.surfaces.computer = await runComputer(browser);
  out.surfaces.phone = await runPhone(browser);
} catch (err) {
  out.error = redact(err?.stack || err?.message || String(err));
} finally {
  await browser.close();
}

writeFileSync(manifest.out, JSON.stringify(out, null, 2));
process.stdout.write(`${JSON.stringify({ ok: out.error === null && out.pageErrors.length === 0 })}\n`);
if (out.error !== null) process.exit(1);
