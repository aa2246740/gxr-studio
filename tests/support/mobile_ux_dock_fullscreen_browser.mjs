// UX #1（裁剪/边框/时间戳底部双条自动收起成 36px 细栏 + 零重排浮层展开 + 顶栏「全屏 / 退出全屏」开关）真实浏览器测试。
// 覆盖电脑 1407×882、电脑矮窗 1093×614、iPad 横屏 1180×820、iPad 竖屏 1024×1366、手机竖屏 390×844。
// 用法：node mobile_ux_dock_fullscreen_browser.mjs <runtime.mjs> <base url> <manifest.json>
// 隐私：只写脱敏计数、几何矩形与固定界面标签，不记录照片名、路径或 EXIF。

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, base, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const URL0 = base.endsWith('/') ? base : `${base}/`;
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';
const IPAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const CROP_MARGIN = 20;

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
  const later = page.locator('.ask-sheet button', { hasText: '先不用' });
  if (await later.count()) await later.first().click().catch(() => {});
  await frames(page, 4);
}

async function clickTool(page, toolId) {
  await page.locator(`.editor .toolbar .tbtn[data-tool="${toolId}"]`).first().click();
  await frames(page, 4);
}

async function readState(page) {
  return page.evaluate(() => {
    const r = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return null;
      const b = el.getBoundingClientRect();
      if (b.width <= 0 && b.height <= 0) return null;
      return {
        x: Math.round(b.left * 10) / 10,
        y: Math.round(b.top * 10) / 10,
        w: Math.round(b.width * 10) / 10,
        h: Math.round(b.height * 10) / 10,
      };
    };
    const app = document.querySelector('.app');
    const screen = document.querySelector('.screen.editor');
    const stage = screen?.querySelector('.stage') ?? null;
    const pv = stage?.querySelector('.pv') ?? null;
    const cbox = screen?.querySelector('.crop-overlay:not([hidden]) .cbox') ?? null;
    const dock = screen?.querySelector('.ipad-dock') ?? null;
    const body = dock?.querySelector('.ipad-dock-body') ?? null;
    const rstrip = dock?.querySelector('.ipad-recipe-strip') ?? null;
    const film = dock?.querySelector('.ipad-filmstrip') ?? null;
    const rail = dock?.querySelector('.dock-rail') ?? null;
    const peekBtn = dock?.querySelector('[data-act="dock-peek-toggle"]') ?? null;
    const prevBtn = dock?.querySelector('[data-act="dock-prev"]') ?? null;
    const nextBtn = dock?.querySelector('[data-act="dock-next"]') ?? null;
    const fullBtn = screen?.querySelector('.nav [data-act="full-view"]') ?? null;
    const band = screen?.querySelector(':scope > .band') ?? null;
    const toolbar = screen?.querySelector(':scope > .toolbar') ?? null;
    const nav = screen?.querySelector(':scope > .nav') ?? null;
    return {
      screenName: app?.dataset.screen ?? null,
      layout: app?.dataset.layout ?? null,
      photoIndex: (() => {
        const txt = nav?.querySelector('.t small')?.textContent?.trim() ?? '';
        const m = txt.match(/(\d+)\s*\/\s*(\d+)/);
        return m ? { pos: Number(m[1]), count: Number(m[2]) } : null;
      })(),
      activeTool: band?.dataset.tool ?? null,
      collapsed: screen?.dataset.collapsed ?? null,
      screenDockCompact: screen?.dataset.dockCompact ?? null,
      screenDockPeek: screen?.dataset.dockPeek ?? null,
      dockCompact: dock?.dataset.dockCompact ?? null,
      dockPeek: dock?.dataset.dockPeek ?? null,
      dockAttached: Boolean(dock),
      stageRect: r(stage),
      pvRect: r(pv),
      cboxRect: r(cbox),
      dockRect: r(dock),
      bodyRect: r(body),
      rstripRect: r(rstrip),
      filmRect: r(film),
      railRect: r(rail),
      bandRect: r(band),
      toolbarRect: r(toolbar),
      navRect: r(nav),
      railLabel: rail?.querySelector('.dock-rail-label')?.textContent?.trim() ?? null,
      railChev: rail?.querySelector('.dock-rail-chev')?.textContent?.trim() ?? null,
      railCount: rail?.querySelector('.dock-rail-count')?.textContent?.trim() ?? null,
      peekExpanded: peekBtn?.getAttribute('aria-expanded') ?? null,
      peekTitle: peekBtn?.getAttribute('title') ?? null,
      prevDisabled: prevBtn ? prevBtn.disabled : null,
      nextDisabled: nextBtn ? nextBtn.disabled : null,
      fullBtnAttached: Boolean(fullBtn),
      fullBtnRect: r(fullBtn),
      fullBtnLabel: fullBtn?.textContent?.trim() ?? null,
      fullBtnPressed: fullBtn?.getAttribute('aria-pressed') ?? null,
      fullBtnTitle: fullBtn?.getAttribute('title') ?? null,
      hdrRect: r(screen?.querySelector('.nav [data-act="hdr-toggle"]') ?? null),
      navOverflow: nav ? nav.scrollWidth > nav.clientWidth + 1 : false,
      activeTitle: nav?.querySelector('.t b')?.textContent?.trim() ?? null,
    };
  });
}

function fit32Box(pvRect) {
  const availW = pvRect.w - 2 * CROP_MARGIN;
  const availH = pvRect.h - 2 * CROP_MARGIN;
  const w = Math.min(availW, availH * 1.5);
  const h = w / 1.5;
  return { w: Math.round(w * 10) / 10, h: Math.round(h * 10) / 10, area: Math.round(w * h) };
}

async function closeTopSheet(page) {
  for (let i = 0; i < 4; i += 1) {
    const closeBtn = page.locator('.ms [data-act="close"], .ms [data-act="done"], .ms .nb').filter({ visible: true }).first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
      await frames(page, 2);
      continue;
    }
    const scrim = page.locator('.scrim').filter({ visible: true }).last();
    if (await scrim.isVisible().catch(() => false)) {
      await scrim.click({ position: { x: 8, y: 8 }, force: true });
      await frames(page, 2);
      continue;
    }
    break;
  }
}

async function importLut(page) {
  if (!manifest.lut) return;
  await page.locator('.ipad-dock [data-mode="lut"]').first().click();
  await frames(page, 2);
  await page.locator('input.lutpick').setInputFiles([manifest.lut]);
  await page.waitForFunction(() => (window.__gxrLutBook?.list?.()?.length ?? 0) >= 1, null, { timeout: 30_000 });
  const spaceSheet = page.locator('.lut-space-sheet');
  if (await spaceSheet.waitFor({ state: 'visible', timeout: 2_500 }).then(() => true).catch(() => false)) {
    const srgb = spaceSheet.locator('[data-space="srgb"]').first();
    if (await srgb.isVisible().catch(() => false)) {
      await srgb.click();
      await frames(page, 2);
    }
  }
  await closeTopSheet(page);
  await page.waitForFunction(() => !document.querySelector('.scrim:not([hidden])'), null, { timeout: 5_000 }).catch(() => {});
  await page.locator('.ipad-dock [data-mode="recipe"]').first().click();
  await frames(page, 2);
}

async function runDesktop(browser) {
  const { ctx, page } = await newSurface(browser, 'computer', { width: 1407, height: 882, touch: 0, ua: null });
  const res = {};
  try {
    await openPhoto(page, manifest.stems[0]);
    await importLut(page);

    // 1) Normal adjust baseline vs compact crop (3:2) + frame + stamp
    const adjust = await readState(page);
    res.adjust = adjust;

    await clickTool(page, 'crop');
    await page.waitForSelector('.editor .crop-overlay:not([hidden]) .cbox', { timeout: 10_000 });
    await page.locator('.editor .crop-panel .chips button[data-preset="3:2"]').first().click();
    await frames(page, 5);
    const crop = await readState(page);
    res.crop = crop;

    const estBefore = fit32Box(adjust.pvRect);
    const actualCropArea = Math.round(crop.cboxRect.w * crop.cboxRect.h);
    res.gain1407 = {
      stageAdjustH: adjust.stageRect.h,
      stageCropH: crop.stageRect.h,
      stageGainPx: Math.round((crop.stageRect.h - adjust.stageRect.h) * 10) / 10,
      stageGainPct: Math.round(((crop.stageRect.h - adjust.stageRect.h) / adjust.stageRect.h) * 1000) / 10,
      box32Before: estBefore,
      box32After: { w: crop.cboxRect.w, h: crop.cboxRect.h, area: actualCropArea },
      box32AreaGainPct: Math.round(((actualCropArea - estBefore.area) / estBefore.area) * 1000) / 10,
    };

    // 2) Hover-intent open + zero reflow + hover-out close (plus :focus-within protection)
    const railBox = crop.railRect;
    await page.mouse.move(railBox.x + railBox.w * 0.5, railBox.y + railBox.h * 0.5);
    await page.waitForTimeout(260);
    await frames(page, 4);
    const peekHover = await readState(page);
    res.peekHover = {
      dockCompact: peekHover.dockCompact,
      dockPeek: peekHover.dockPeek,
      peekExpanded: peekHover.peekExpanded,
      railChev: peekHover.railChev,
      stageDeltaH: Math.round((peekHover.stageRect.h - crop.stageRect.h) * 10) / 10,
      cboxDelta: {
        x: Math.round((peekHover.cboxRect.x - crop.cboxRect.x) * 10) / 10,
        y: Math.round((peekHover.cboxRect.y - crop.cboxRect.y) * 10) / 10,
        w: Math.round((peekHover.cboxRect.w - crop.cboxRect.w) * 10) / 10,
        h: Math.round((peekHover.cboxRect.h - crop.cboxRect.h) * 10) / 10,
      },
      rstripVisible: Boolean(peekHover.rstripRect),
      filmVisible: Boolean(peekHover.filmRect),
    };

    // Hover out with no focus inside dock -> closes after grace delay
    await page.mouse.move(crop.stageRect.x + crop.stageRect.w * 0.5, crop.stageRect.y + 40);
    await page.waitForTimeout(420);
    await frames(page, 3);
    res.afterHoverOut = await readState(page);

    // Focus-within guard: hover open, focus inside dock, hover out -> stays open!
    await page.mouse.move(railBox.x + railBox.w * 0.5, railBox.y + railBox.h * 0.5);
    await page.waitForTimeout(260);
    await page.locator('.ipad-dock [data-mode="lut"]').first().focus();
    await page.mouse.move(crop.stageRect.x + crop.stageRect.w * 0.5, crop.stageRect.y + 40);
    await page.waitForTimeout(420);
    await frames(page, 2);
    res.focusWithinStayedOpen = (await readState(page)).dockPeek === '1';

    // Escape closes peek FIRST without leaving editor or exiting crop!
    await page.keyboard.press('Escape');
    await frames(page, 3);
    const afterEscPeek = await readState(page);
    res.afterEscPeek = {
      screenName: afterEscPeek.screenName,
      activeTool: afterEscPeek.activeTool,
      dockCompact: afterEscPeek.dockCompact,
      dockPeek: afterEscPeek.dockPeek,
      focusedAct: await page.evaluate(() => document.activeElement?.getAttribute('data-act') ?? null),
    };

    // 3) Click toggle opens peek -> pick recipe card (if DAT) + switch LUT tab -> Escape / outside click
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 4);
    const afterClickPeek = await readState(page);
    res.clickPeekOpened = {
      dockPeek: afterClickPeek.dockPeek,
      stageDeltaH: Math.round((afterClickPeek.stageRect.h - crop.stageRect.h) * 10) / 10,
      cboxDeltaW: Math.round((afterClickPeek.cboxRect.w - crop.cboxRect.w) * 10) / 10,
      cboxDeltaH: Math.round((afterClickPeek.cboxRect.h - crop.cboxRect.h) * 10) / 10,
    };

    if (manifest.hasDat) {
      const labelBefore = afterClickPeek.railLabel;
      const otherCard = page.locator('.ipad-dock [data-recipes="1"] .rc[data-card]:not(.on)').first();
      await otherCard.click();
      await frames(page, 4);
      const afterPickRecipe = await readState(page);
      res.peekRecipePick = {
        before: labelBefore,
        after: afterPickRecipe.railLabel,
        changed: afterPickRecipe.railLabel !== labelBefore,
        stillPeeking: afterPickRecipe.dockPeek === '1',
      };

      // Filter sheet opened from peek: mouse leave must NOT close peek; Esc closes filter sheet first, second Esc closes peek
      await page.locator('.ipad-dock [data-act="recipe-filter"]').first().click();
      await page.waitForSelector('.filter-sheet', { timeout: 5_000 });
      await page.mouse.move(crop.stageRect.x + 20, crop.stageRect.y + 20);
      await page.waitForTimeout(380);
      const peekWithSheet = (await readState(page)).dockPeek === '1';
      await page.keyboard.press('Escape');
      await frames(page, 3);
      const sheetGone = (await page.locator('.filter-sheet').count()) === 0;
      const peekAfterSheetEsc = (await readState(page)).dockPeek === '1';
      res.peekFilterSheetEsc = { peekWithSheet, sheetGone, peekAfterSheetEsc };
    }

    // Switch to LUT strip inside peek & pick imported LUT -> rail label updates to LUT · ...
    if (manifest.lut) {
      await page.locator('.ipad-dock [data-mode="lut"]').first().click();
      await frames(page, 3);
      const lutCard = page.locator('.ipad-dock [data-luts="1"] .rc[data-lut]:not([data-lut="none"])').first();
      if (await lutCard.isVisible().catch(() => false)) {
        await lutCard.click();
        await frames(page, 3);
        const spaceSheet = page.locator('.lut-space-sheet');
        if (await spaceSheet.isVisible().catch(() => false)) {
          await spaceSheet.locator('[data-space="srgb"]').first().click();
          await frames(page, 2);
          await closeTopSheet(page);
        }
      }
      const afterLut = await readState(page);
      res.peekLutLabel = afterLut.railLabel;
      // Restore recipe sub
      await page.locator('.ipad-dock [data-mode="recipe"]').first().click();
      await frames(page, 2);
    }

    // Dragging >4px on stage in crop while peek is open must only dismiss peek and must NOT pan/commit crop
    await page.locator('.editor .crop-panel .chips button[data-preset="4:5"]').first().click();
    await frames(page, 4);
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 3);
    const cropStem = await page.locator('.screen.editor').getAttribute('data-photo');
    const cropBefore = await page.evaluate((s) => {
      const row = window.__gxrEdits?.().find((r) => r.stem === s);
      return row ? { rev: row.rev, rect: row.crop?.rect ?? null } : null;
    }, cropStem);
    const cboxNow = await page.locator('.editor .crop-overlay .cbox').boundingBox();
    const sx = cboxNow ? cboxNow.x + cboxNow.width * 0.5 : crop.stageRect.x + crop.stageRect.w * 0.5;
    const sy = cboxNow ? cboxNow.y + cboxNow.height * 0.3 : crop.stageRect.y + 40;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 24, sy + 14, { steps: 5 });
    await page.mouse.up();
    await frames(page, 4);
    const cropAfter = await page.evaluate((s) => {
      const row = window.__gxrEdits?.().find((r) => r.stem === s);
      return row ? { rev: row.rev, rect: row.crop?.rect ?? null } : null;
    }, cropStem);
    res.outsideClickClosed = (await readState(page)).dockPeek === '0';
    res.outsideStageDragCropUnchanged = Boolean(
      cropBefore &&
      cropAfter &&
      cropAfter.rev === cropBefore.rev &&
      JSON.stringify(cropAfter.rect) === JSON.stringify(cropBefore.rect),
    );

    // Filmstrip click inside peek switches photo
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 3);
    const beforeFilmPhoto = await page.locator('.screen.editor').getAttribute('data-photo');
    await page.locator('.ipad-dock .ipad-filmstrip .cell:not(.cur)').first().click();
    await page.waitForFunction((was) => document.querySelector('.screen.editor')?.dataset.photo !== was, beforeFilmPhoto, { timeout: 30_000 });
    await frames(page, 4);
    res.filmstripSwitched = (await page.locator('.screen.editor').getAttribute('data-photo')) !== beforeFilmPhoto;

    // 4) Rail prev/next photo stepper
    await openPhoto(page, manifest.stems[0]);
    await clickTool(page, 'crop');
    await page.waitForSelector('.editor .crop-overlay:not([hidden]) .cbox', { timeout: 10_000 });
    const step0 = await readState(page);
    await page.locator('[data-act="dock-next"]').first().click();
    await page.waitForFunction((was) => document.querySelector('.screen.editor')?.dataset.photo !== was, manifest.stems[0], { timeout: 30_000 });
    await frames(page, 4);
    // Re-enter crop on photo 2 and step back with ‹
    await clickTool(page, 'crop');
    const step1 = await readState(page);
    await page.locator('[data-act="dock-prev"]').first().click();
    await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, manifest.stems[0], { timeout: 30_000 });
    await frames(page, 4);
    res.railStepper = {
      atFirst: { count: step0.railCount, prevDisabled: step0.prevDisabled, nextDisabled: step0.nextDisabled },
      atSecond: { count: step1.railCount, prevDisabled: step1.prevDisabled, nextDisabled: step1.nextDisabled },
      returnedToFirst: (await page.locator('.screen.editor').getAttribute('data-photo')) === manifest.stems[0],
    };

    // 5) Frame and Stamp also auto-collapse; More restores normal dock
    await clickTool(page, 'more');
    const inMore = await readState(page);
    await page.locator('.more-panel [data-more="frame"]').first().click();
    await frames(page, 4);
    const inFrame = await readState(page);
    await page.locator('.panel.frame [data-act="more-back"]').first().click();
    await frames(page, 3);
    await page.locator('.more-panel [data-more="stamp"]').first().click();
    await frames(page, 4);
    const inStamp = await readState(page);
    res.moreFrameStamp = {
      moreCompact: inMore.dockCompact,
      moreStageH: inMore.stageRect.h,
      frameCompact: inFrame.dockCompact,
      frameDockH: inFrame.dockRect.h,
      frameStageH: inFrame.stageRect.h,
      stampCompact: inStamp.dockCompact,
      stampDockH: inStamp.dockRect.h,
      stampStageH: inStamp.stageRect.h,
    };

    // 6) Full-view button + F + Esc sync (tested from compact crop tool!)
    await clickTool(page, 'crop');
    await frames(page, 3);
    const preFull = await readState(page);
    await page.locator('.editor .nav [data-act="full-view"]').first().click();
    await frames(page, 4);
    const inFull = await readState(page);
    // Esc exits full view back to crop + compact dock
    await page.keyboard.press('Escape');
    await frames(page, 4);
    const afterEscFull = await readState(page);
    // F enters full view, button stays synced, clicking button exits
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press('f');
    await frames(page, 4);
    const afterFIn = await readState(page);
    await page.locator('.editor .nav [data-act="full-view"]').first().click();
    await frames(page, 4);
    const afterBtnOut = await readState(page);
    res.fullView = {
      pre: { label: preFull.fullBtnLabel, pressed: preFull.fullBtnPressed, title: preFull.fullBtnTitle, leftOfHdr: preFull.fullBtnRect.x + preFull.fullBtnRect.w <= preFull.hdrRect.x + 1 },
      inFull: { collapsed: inFull.collapsed, label: inFull.fullBtnLabel, pressed: inFull.fullBtnPressed, title: inFull.fullBtnTitle, dockHidden: inFull.dockRect === null, bandHidden: inFull.bandRect === null, stageW: inFull.stageRect.w, stageH: inFull.stageRect.h },
      afterEsc: { screen: afterEscFull.screenName, collapsed: afterEscFull.collapsed, label: afterEscFull.fullBtnLabel, pressed: afterEscFull.fullBtnPressed, tool: afterEscFull.activeTool, dockCompact: afterEscFull.dockCompact },
      afterFIn: { collapsed: afterFIn.collapsed, label: afterFIn.fullBtnLabel, pressed: afterFIn.fullBtnPressed },
      afterBtnOut: { collapsed: afterBtnOut.collapsed, label: afterBtnOut.fullBtnLabel, pressed: afterBtnOut.fullBtnPressed, tool: afterBtnOut.activeTool, dockCompact: afterBtnOut.dockCompact },
    };

    // 7) Short desktop window (1093x614, <= 699px): compact stays 36px (not overridden by @media max-height: 699px)
    await page.setViewportSize({ width: 1093, height: 614 });
    await frames(page, 5);
    const shortCrop = await readState(page);
    await clickTool(page, 'adjust');
    const shortAdjust = await readState(page);
    res.shortWindow = {
      adjustDockH: shortAdjust.dockRect.h,
      cropDockH: shortCrop.dockRect.h,
      cropCompact: shortCrop.dockCompact,
      stageGainPx: Math.round((shortCrop.stageRect.h - shortAdjust.stageRect.h) * 10) / 10,
    };
  } finally {
    await ctx.close();
  }
  return res;
}

async function runIpad(browser, label, width, height) {
  const { ctx, page } = await newSurface(browser, label, { width, height, touch: 5, ua: IPAD_UA });
  const res = {};
  try {
    await openPhoto(page, manifest.stems[0]);
    const adjust = await readState(page);

    await clickTool(page, 'crop');
    await page.waitForSelector('.editor .crop-overlay:not([hidden]) .cbox', { timeout: 10_000 });
    await page.locator('.editor .crop-panel .chips button[data-preset="3:2"]').first().click();
    await frames(page, 5);
    const crop = await readState(page);

    // Tap rail toggle -> peek opens with ZERO stage/cbox reflow
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 4);
    const peek = await readState(page);

    // Check portrait overlay sits above .band without covering .toolbar
    const clearsToolbar = peek.bodyRect && peek.toolbarRect ? peek.bodyRect.y + peek.bodyRect.h <= peek.toolbarRect.y + 1 : null;
    const clearsBand = peek.bodyRect && peek.bandRect ? peek.bodyRect.y + peek.bodyRect.h <= peek.bandRect.y + 1 : null;

    // Tap toggle again closes peek
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 3);
    const afterToggleClose = await readState(page);

    // Frame collapses too; tapping stage with peek open closes peek WITHOUT entering full view!
    await clickTool(page, 'more');
    await page.locator('.more-panel [data-more="frame"]').first().click();
    await frames(page, 4);
    const frameCompact = await readState(page);
    await page.locator('[data-act="dock-peek-toggle"]').first().click();
    await frames(page, 3);
    await page.mouse.click(frameCompact.stageRect.x + frameCompact.stageRect.w * 0.5, frameCompact.stageRect.y + 40);
    await page.waitForTimeout(400);
    await frames(page, 3);
    const frameAfterStageTap = await readState(page);

    // Next immediate stage tap with the same pointerId must NOT be swallowed (enters full view normally on iPad)
    await page.mouse.click(frameCompact.stageRect.x + frameCompact.stageRect.w * 0.5, frameCompact.stageRect.y + 40);
    await page.waitForTimeout(400);
    await frames(page, 3);
    const frameAfterSecondTap = await readState(page);
    if (frameAfterSecondTap.collapsed === '1') {
      await page.locator('.editor .nav [data-act="full-view"]').first().click();
      await frames(page, 4);
    }

    // Full-view button on iPad (and tapping photo syncs button)
    await page.locator('.editor .nav [data-act="full-view"]').first().click();
    await frames(page, 4);
    const inFull = await readState(page);
    await page.locator('.editor .nav [data-act="full-view"]').first().click();
    await frames(page, 4);
    const outFull = await readState(page);

    res.layout = adjust.layout;
    res.adjustDockH = adjust.dockRect.h;
    res.adjustStageH = adjust.stageRect.h;
    res.cropDockH = crop.dockRect.h;
    res.cropStageH = crop.stageRect.h;
    res.cropCompact = crop.dockCompact;
    res.stageGainPx = Math.round((crop.stageRect.h - adjust.stageRect.h) * 10) / 10;
    res.peek = {
      opened: peek.dockPeek === '1',
      stageDeltaH: Math.round((peek.stageRect.h - crop.stageRect.h) * 10) / 10,
      cboxDeltaW: Math.round((peek.cboxRect.w - crop.cboxRect.w) * 10) / 10,
      cboxDeltaH: Math.round((peek.cboxRect.h - crop.cboxRect.h) * 10) / 10,
      clearsBand,
      clearsToolbar,
      closedByToggle: afterToggleClose.dockPeek === '0',
    };
    res.frame = {
      compact: frameCompact.dockCompact,
      dockH: frameCompact.dockRect.h,
      stageTapClosedPeek: frameAfterStageTap.dockPeek === '0',
      stageTapKeptPanels: frameAfterStageTap.collapsed === '0',
      nextStageTapWorked: frameAfterSecondTap.collapsed === '1',
    };
    res.fullView = {
      noComputerTitle: adjust.fullBtnTitle === null,
      inCollapsed: inFull.collapsed,
      inLabel: inFull.fullBtnLabel,
      inDockHidden: inFull.dockRect === null,
      outCollapsed: outFull.collapsed,
      outLabel: outFull.fullBtnLabel,
      outTool: outFull.activeTool,
      outCompact: outFull.dockCompact,
    };
  } finally {
    await ctx.close();
  }
  return res;
}

async function runPhone(browser) {
  const { ctx, page } = await newSurface(browser, 'phone', { width: 390, height: 844, touch: 1, ua: IPHONE_UA });
  try {
    await openPhoto(page, manifest.stems[0]);
    const recipe = await readState(page);
    await clickTool(page, 'crop');
    const crop = await readState(page);
    return {
      layout: recipe.layout,
      dockAttachedRecipe: recipe.dockAttached,
      dockAttachedCrop: crop.dockAttached,
      fullBtnAttachedRecipe: recipe.fullBtnAttached,
      fullBtnAttachedCrop: crop.fullBtnAttached,
      navOverflowRecipe: recipe.navOverflow,
      navOverflowCrop: crop.navOverflow,
      bandHeightRecipe: recipe.bandRect?.h ?? null,
      bandHeightCrop: crop.bandRect?.h ?? null,
    };
  } finally {
    await ctx.close();
  }
}

const browser = await launchPinnedChromium({ args: GPU_ARGS });
try {
  out.surfaces.computer = await runDesktop(browser);
  out.surfaces.ipadLandscape = await runIpad(browser, 'ipadLandscape', 1180, 820);
  out.surfaces.ipadPortrait = await runIpad(browser, 'ipadPortrait', 1024, 1366);
  out.surfaces.phone = await runPhone(browser);
} catch (err) {
  out.error = redact(err?.stack || err?.message || String(err));
} finally {
  await browser.close();
}

writeFileSync(manifest.out, JSON.stringify(out, null, 2));
process.stdout.write(`${JSON.stringify({ ok: out.error === null && out.pageErrors.length === 0 })}\n`);
if (out.error !== null) process.exit(1);
