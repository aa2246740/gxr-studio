// UX #7（可滚动懒加载配方预览墙第一期）真实浏览器验收驱动。
// 覆盖电脑 1407×882、手机竖屏 390×844 与手机横屏 844×390。
// 隐私：输出仅包含脱敏计数、列数、几何矩形与固定界面标签，不记录照片路径或 EXIF。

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

const out = { error: null, pageErrors: [], consoleErrors: [], surfaces: {} };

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

async function newSurface(browser, label, { width, height, touch, ua, pack = manifest.pack, files = manifest.files, count = manifest.count }) {
  const opts = { viewport: { width, height }, deviceScaleFactor: 2, hasTouch: touch > 0, isMobile: touch > 0, locale: 'zh-CN' };
  if (ua) opts.userAgent = ua;
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript({ content: touchInit(touch) });
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${label}: ${redact(err.message)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') out.consoleErrors.push(`${label}: ${redact(msg.text())}`);
  });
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
  await page.locator('input.calibpick').setInputFiles(pack);
  await page.waitForFunction(() => window.__gxrBook?.pack?.kind === 'user' && !window.__gxrBook.packBusy, null, { timeout: 60_000 });
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(files);
  await page.waitForFunction(
    (n) => {
      const sub = document.querySelector('.nav small');
      return sub && !sub.textContent.includes('正在读取') && document.querySelectorAll('.cell').length >= n;
    },
    count,
    { timeout: 120_000 },
  );
  await page.waitForFunction(() => Boolean(window.__gxrBook?.dat && !window.__gxrBook.datBusy), null, { timeout: 60_000 });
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

async function openPhoto(page, stem, expectCalibrated = true) {
  if (await page.locator('.screen.editor').count()) {
    await page.getByRole('button', { name: '照片', exact: true }).first().click().catch(() => {});
    await page.waitForSelector('[data-screen="grid"]', { timeout: 30_000 }).catch(() => {});
  }
  await page.locator(`.cell[data-id="${stem.toLowerCase()}"]`).first().evaluate((node) => node.click());
  await page.waitForFunction((want) => document.querySelector('.editor')?.dataset.photo === want, stem, { timeout: 120_000 });
  await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem, { timeout: 120_000 });
  if (expectCalibrated) {
    await page.waitForFunction(
      () => document.querySelector('.editor [data-recipes="1"]')?.dataset.state === 'calibrated' && document.querySelectorAll('[data-act="recipe-wall"]').length === 1,
      null,
      { timeout: 60_000 },
    );
  }
  await frames(page, 4);
  await dismissPopovers(page);
  await frames(page, 2);
}

async function switchViaFilmstrip(page, stem, expectCalibrated = true) {
  await page.locator(`.ipad-dock .ipad-filmstrip .cell[data-photo-id="${stem.toLowerCase()}"]`).first().click();
  await page.waitForFunction((want) => document.querySelector('.screen.editor')?.dataset.photo === want, stem, { timeout: 30_000 });
  await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem, { timeout: 60_000 });
  if (expectCalibrated) {
    await page.waitForFunction(() => document.querySelector('.editor [data-recipes="1"]')?.dataset.state === 'calibrated', null, { timeout: 60_000 });
  }
  await frames(page, 4);
  await dismissPopovers(page);
  await frames(page, 2);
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
      choiceId: edit?.choice?.id ?? null,
      recipeKey: document.querySelector('.app')?.getAttribute('data-recipe-key') ?? '',
      topTitle: document.querySelector('.editor .nav .t b')?.textContent?.trim() ?? '',
      stripActiveId: document.querySelector('.editor [data-recipes="1"] .rc.on')?.dataset.card ?? null,
      histCounts,
    };
  }, stem);
}

async function waitWallPainted(page, minPainted) {
  await page.waitForFunction(
    (need) => {
      const wall = document.querySelector('[data-recipe-wall="1"]');
      if (!wall) return false;
      const body = wall.querySelector('.recipe-wall-body');
      const br = body?.getBoundingClientRect();
      if (!br) return false;
      const painted = [...wall.querySelectorAll('.wall-card')].filter((card) => {
        const r = card.getBoundingClientRect();
        if (r.bottom < br.top || r.top > br.bottom) return false;
        const cv = card.querySelector('.wall-th canvas');
        return Boolean(cv && cv.width > 0 && cv.height > 0 && card.querySelector('.wall-th')?.dataset.painted === '1');
      });
      return painted.length >= need;
    },
    minPainted,
    { timeout: 60_000 },
  );
}

async function measureWall(page) {
  return page.evaluate(() => {
    const wall = document.querySelector('[data-recipe-wall="1"]');
    if (!wall) return null;
    const grid = wall.querySelector('[data-wall-grid="1"]');
    const cards = [...wall.querySelectorAll('.wall-card')];
    const firstTop = cards[0]?.getBoundingClientRect().top ?? 0;
    const firstRowCols = cards.filter((c) => Math.abs(c.getBoundingClientRect().top - firstTop) <= 2).length;
    const shelves = [...wall.querySelectorAll('[data-wall-shelf]')].map((b) => b.dataset.wallShelf);
    const note = wall.querySelector('[data-wall-base-note="1"]');
    const noteVis = Boolean(note && !note.hidden && getComputedStyle(note).display !== 'none' && note.getBoundingClientRect().width > 0);
    const body = wall.querySelector('.recipe-wall-body');
    const br = body?.getBoundingClientRect();
    const paintedVisible = cards.filter((card) => {
      const r = card.getBoundingClientRect();
      if (!br || r.bottom < br.top || r.top > br.bottom) return false;
      const cv = card.querySelector('.wall-th canvas');
      return Boolean(cv && cv.width > 0 && cv.height > 0);
    }).length;
    const paintedTotal = cards.filter((card) => {
      const cv = card.querySelector('.wall-th canvas');
      return Boolean(cv && cv.width > 0 && cv.height > 0);
    }).length;
    return {
      role: wall.getAttribute('role'),
      ariaModal: wall.getAttribute('aria-modal'),
      ariaLabel: wall.getAttribute('aria-label'),
      cols: firstRowCols,
      totalCards: cards.length,
      activeCount: cards.filter((c) => c.classList.contains('on') && c.dataset.active === '1').length,
      activeId: cards.find((c) => c.classList.contains('on'))?.dataset.wallCard ?? null,
      shotBadgeCount: wall.querySelectorAll('[data-wall-shot="1"]').length,
      shelves,
      baseNoteVisibleWithAdjust: noteVis,
      baseNoteText: note?.textContent?.trim() ?? '',
      paintedVisibleCount: paintedVisible,
      paintedTotalCount: paintedTotal,
    };
  });
}

async function captureWallCanvases(page) {
  return page.evaluate(() => {
    const list = [...document.querySelectorAll('[data-recipe-wall="1"] canvas')];
    window.__wallCanvases = list;
    return list.length;
  });
}

function checkCanvasesReleased(page) {
  return page.evaluate(() => {
    const list = window.__wallCanvases ?? [];
    window.__wallCanvases = [];
    return list.length > 0 && list.every((cv) => cv.width === 0 && cv.height === 0 && !cv.isConnected);
  });
}

async function runComputer(browser) {
  const { ctx, page } = await newSurface(browser, 'computer', { width: 1407, height: 882, touch: 0, ua: null });
  try {
    await openPhoto(page, manifest.raw1, true);
    const layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);

    // 1. Trigger checks + LUT sub-mode toggle
    const entryInfo = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('[data-act="recipe-wall"]')];
      const btn = btns[0] ?? null;
      const strip = document.querySelector('.ipad-recipe-strip');
      if (!btn || !strip) return { count: btns.length, visible: false, insideStrip: false };
      const br = btn.getBoundingClientRect();
      const sr = strip.getBoundingClientRect();
      return {
        count: btns.length,
        visible: br.width >= 44 && br.height >= 44 && getComputedStyle(btn).display !== 'none',
        insideStrip: br.left >= sr.left - 1 && br.right <= sr.right + 1 && br.top >= sr.top - 1 && br.bottom <= sr.bottom + 1,
      };
    });

    await page.locator('.ipad-recipe-strip [data-mode="lut"]').click();
    await frames(page, 3);
    const lutSubEntryCount = await page.locator('[data-act="recipe-wall"]').count();
    await page.locator('.ipad-recipe-strip [data-mode="recipe"]').click();
    await frames(page, 3);
    const backToRecipeEntryCount = await page.locator('[data-act="recipe-wall"]').count();

    // Edit exposure so base-color note shows honestly on raw1 AND raw2 gets UX #5 same-as-prev chip
    await setSlider(page, '.editor .panel.adjust input[data-key="exposure_ev"]', 0.6);

    // 2. Open wall, inspect structure, filter Looks, wait for visible cards to render
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"]', { timeout: 10_000 });
    await waitWallPainted(page, 4);
    await frames(page, 2);
    const wall = await measureWall(page);

    // P2 regression: stage shortcuts (\ compare and + zoom) must NOT leak through while wall is open
    const stageBeforeKeys = await page.evaluate(() => ({
      zoom: document.querySelector('.editor .stage')?.dataset.zoom ?? '1',
      title: document.querySelector('.editor .nav .t b')?.textContent?.trim() ?? '',
    }));
    await page.keyboard.press('+');
    await page.keyboard.down('\\');
    await frames(page, 2);
    const stageDuringWallKeys = await page.evaluate(() => ({
      zoom: document.querySelector('.editor .stage')?.dataset.zoom ?? '1',
      title: document.querySelector('.editor .nav .t b')?.textContent?.trim() ?? '',
    }));
    await page.keyboard.up('\\');
    await frames(page, 2);

    await page.locator('[data-recipe-wall="1"] [data-wall-shelf="looks"]').click();
    await frames(page, 3);
    const looksFilteredCount = await page.locator('[data-recipe-wall="1"] .wall-card').count();
    await page.locator('[data-recipe-wall="1"] [data-wall-shelf="all"]').click();
    await waitWallPainted(page, 4);
    await frames(page, 2);

    // 3. Esc close: stays in editor, restores focus, keeps rev/recipe unchanged, zeroes canvases
    const beforeEsc = await readEdit(page, manifest.raw1);
    const canvasCountBefore = await captureWallCanvases(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await frames(page, 3);
    const afterEsc = await readEdit(page, manifest.raw1);
    const escCanvasesReleased = await checkCanvasesReleased(page);
    const escMeta = await page.evaluate(() => ({
      screen: document.querySelector('.app')?.dataset.screen ?? null,
      focusRestoredToTrigger: document.activeElement?.getAttribute('data-act') === 'recipe-wall',
    }));

    // 3b. P1 #1 regression: when no recipe is selected/adopted, wall has NO checked fallback card
    // and clicking builtin:4 (原厂标准) genuinely applies it (rev +1, undo +1, choice === builtin:4)
    const beforePickDefault = await readEdit(page, manifest.raw1);
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"] [data-wall-card="builtin:4"]', { timeout: 10_000 });
    const unsetActiveBeforeDefault = await page.evaluate(() => ({
      activeCount: document.querySelectorAll('[data-recipe-wall="1"] .wall-card[data-active="1"]').length,
      defaultActiveAttr: document.querySelector('[data-recipe-wall="1"] [data-wall-card="builtin:4"]')?.getAttribute('data-active') ?? null,
    }));
    await page.locator('[data-recipe-wall="1"] [data-wall-card="builtin:4"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await frames(page, 4);
    const afterPickDefault = await readEdit(page, manifest.raw1);

    // 4. Reopen wall and click genuinely active card (builtin:4) -> closes cleanly with no rev/undo bump
    const beforeSame = await readEdit(page, manifest.raw1);
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"] .wall-card.on[data-wall-card="builtin:4"]', { timeout: 10_000 });
    const activeCountWhenSelected = await page.locator('[data-recipe-wall="1"] .wall-card[data-active="1"]').count();
    await page.locator('[data-recipe-wall="1"] .wall-card.on').first().click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await frames(page, 3);
    const afterSame = await readEdit(page, manifest.raw1);

    // 5. Reopen wall, pick a different card -> updates stage/top/strip, scrolls strip,
    // resumes horizontal strip auto-bake (P1 #2 regression), and Cmd+Z reverts
    const beforePick = await readEdit(page, manifest.raw1);
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"] .wall-card:not(.on)', { timeout: 10_000 });
    await waitWallPainted(page, 4);
    await captureWallCanvases(page);
    const targetCard = await page.evaluate(() => {
      const card = document.querySelector('[data-recipe-wall="1"] .wall-card[data-wall-card="builtin:1"]:not(.on)')
        ?? document.querySelector('[data-recipe-wall="1"] .wall-card:not(.on):not(:disabled)');
      return card ? { id: card.dataset.wallCard, name: card.querySelector('.wall-nm')?.textContent?.trim() ?? '' } : null;
    });
    await page.locator(`[data-recipe-wall="1"] [data-wall-card="${targetCard.id}"]`).click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await page.waitForFunction(
      (wantName) => document.querySelector('.editor .nav .t b')?.textContent?.includes(wantName),
      targetCard.name,
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      (prevKey) => document.querySelector('.app')?.getAttribute('data-recipe-key') !== prevKey,
      beforePick.recipeKey,
      { timeout: 25_000 },
    );
    await frames(page, 4);
    const pickCanvasesReleased = await checkCanvasesReleased(page);
    const afterPick = await readEdit(page, manifest.raw1);
    const stripActiveInView = await page.evaluate((id) => {
      const strip = document.querySelector('.editor [data-recipes="1"]');
      const card = strip?.querySelector(`.rc.on[data-card="${id}"]`);
      if (!strip || !card) return false;
      const sr = strip.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      return cr.left >= sr.left - 2 && cr.right <= sr.right + 2;
    }, targetCard.id);

    // P1 #2 regression: scroll an unpainted far-end card in the horizontal strip into view and verify it bakes & draws
    const stripBakeCandidate = await page.evaluate(() => {
      const strip = document.querySelector('.editor [data-recipes="1"]');
      const cards = [...(strip?.querySelectorAll('.rc') ?? [])];
      const unpainted = [...cards].reverse().find((c) => !(c.querySelector('.th')?.dataset.drawn));
      if (!unpainted || !strip) return null;
      unpainted.scrollIntoView({ inline: 'center', block: 'nearest' });
      strip.dispatchEvent(new Event('scroll'));
      return unpainted.dataset.card ?? null;
    });
    let stripResumedBake = false;
    if (stripBakeCandidate) {
      stripResumedBake = await page
        .waitForFunction(
          (id) => Boolean(document.querySelector(`.editor [data-recipes="1"] .rc[data-card="${id}"] .th`)?.dataset.drawn),
          stripBakeCandidate,
          { timeout: 20_000 },
        )
        .then(() => true)
        .catch(() => false);
    }

    await page.keyboard.press(`${MOD_KEY}+z`);
    await page.waitForFunction(
      (wantTitle) => document.querySelector('.editor .nav .t b')?.textContent?.trim() === wantTitle,
      beforePick.topTitle,
      { timeout: 15_000 },
    );
    await frames(page, 4);
    const afterCmdZ = await readEdit(page, manifest.raw1);

    // 6. Switch to raw2 (same group, untouched) -> verify coexistence with UX #5 same-as-prev and clean base note hidden
    await switchViaFilmstrip(page, manifest.raw2, true);
    const coexist = await page.evaluate(() => {
      const w = document.querySelector('[data-act="recipe-wall"]');
      const s = document.querySelector('[data-act="same-as-prev"]');
      if (!w || !s) return { wallVisible: Boolean(w), samePrevVisible: Boolean(s), noOverlap: false, insideViewport: false };
      const wr = w.getBoundingClientRect();
      const sr = s.getBoundingClientRect();
      const wallVisible = wr.width > 0 && wr.height > 0 && !w.hidden && getComputedStyle(w).display !== 'none';
      const samePrevVisible = sr.width > 0 && sr.height > 0 && !s.hidden && getComputedStyle(s).display !== 'none';
      const insideViewport =
        wr.left >= -0.5 && wr.right <= innerWidth + 0.5 && sr.left >= -0.5 && sr.right <= innerWidth + 0.5;
      return {
        wallVisible,
        samePrevVisible,
        noOverlap: wr.right <= sr.left + 1 || sr.right <= wr.left + 1 || wr.bottom <= sr.top + 1 || sr.bottom <= wr.top + 1,
        insideViewport,
      };
    });
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"]', { timeout: 10_000 });
    const baseNoteHiddenWhenClean = await page.evaluate(() => {
      const note = document.querySelector('[data-recipe-wall="1"] [data-wall-base-note="1"]');
      return !note || note.hidden || getComputedStyle(note).display === 'none';
    });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });

    // 7. Switch to JPG-only -> trigger must be absent
    await switchViaFilmstrip(page, manifest.jpgOnly, false);
    const jpgOnlyEntryCount = await page.locator('[data-act="recipe-wall"]').count();

    return {
      layout,
      entryCount: entryInfo.count,
      entryVisible: entryInfo.visible,
      entryInsideStrip: entryInfo.insideStrip,
      lutSubEntryCount,
      backToRecipeEntryCount,
      wall: {
        ...wall,
        looksFilteredCount,
        stageZoomBlockedWhileOpen: stageDuringWallKeys.zoom === stageBeforeKeys.zoom,
        compareBlockedWhileOpen: stageDuringWallKeys.title === stageBeforeKeys.title && stageDuringWallKeys.title !== '原图',
      },
      pickUnsetDefault: {
        activeCountBefore: unsetActiveBeforeDefault.activeCount,
        defaultActiveAttrBefore: unsetActiveBeforeDefault.defaultActiveAttr,
        choiceAfter: afterPickDefault.choiceId,
        revDelta: (afterPickDefault.rev ?? 0) - (beforePickDefault.rev ?? 0),
        undoDelta: (afterPickDefault.histCounts?.undo ?? 0) - (beforePickDefault.histCounts?.undo ?? 0),
        stripActiveAfter: afterPickDefault.stripActiveId,
      },
      escClose: {
        wallGone: (await page.locator('[data-recipe-wall="1"]').count()) === 0,
        screen: escMeta.screen,
        focusRestoredToTrigger: escMeta.focusRestoredToTrigger,
        revUnchanged: afterEsc.rev === beforeEsc.rev,
        recipeUnchanged: afterEsc.choiceId === beforeEsc.choiceId && afterEsc.topTitle === beforeEsc.topTitle,
        canvasesReleased: escCanvasesReleased,
        canvasCountBefore,
      },
      pickActive: {
        activeCountWhenSelected,
        wallGone: (await page.locator('[data-recipe-wall="1"]').count()) === 0,
        revUnchanged: afterSame.rev === beforeSame.rev,
        undoCountUnchanged: afterSame.histCounts?.undo === beforeSame.histCounts?.undo,
      },
      pickDifferent: {
        wallGone: (await page.locator('[data-recipe-wall="1"]').count()) === 0,
        canvasesReleased: pickCanvasesReleased,
        recipeKeyChanged: afterPick.recipeKey !== beforePick.recipeKey,
        topTitleMatches: afterPick.topTitle.includes(targetCard.name),
        stripActiveMatches: afterPick.stripActiveId === targetCard.id,
        stripActiveInView,
        stripBakeCandidate,
        stripResumedBake,
        undoDelta: (afterPick.histCounts?.undo ?? 0) - (beforePick.histCounts?.undo ?? 0),
        afterCmdZRestored: afterCmdZ.choiceId === beforePick.choiceId && afterCmdZ.topTitle === beforePick.topTitle,
      },
      sameAsPrevCoexist: { ...coexist, baseNoteHiddenWhenClean },
      jpgOnlyEntryCount,
    };
  } finally {
    await ctx.close();
  }
}

async function runPhonePortrait(browser) {
  const { ctx, page } = await newSurface(browser, 'phonePortrait', { width: 390, height: 844, touch: 1, ua: IPHONE_UA });
  try {
    await openPhoto(page, manifest.raw1, true);
    const layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);

    const headerCheck = await page.evaluate(() => {
      const band = document.querySelector('.editor .band');
      const hd = document.querySelector('.editor .band-hd');
      const btns = [...document.querySelectorAll('[data-act="recipe-wall"]')];
      const btn = btns[0] ?? null;
      if (!band || !hd || !btn) {
        return { bandHeight: 0, entryCount: btns.length, entryVisible: false, entryInsideHeader: false, entryNoWrap: false, entryHitH: 0, pageOverflowX: true };
      }
      const br = btn.getBoundingClientRect();
      const hr = hd.getBoundingClientRect();
      const lab = btn.querySelector('.recipe-wall-lab');
      const lr = lab?.getBoundingClientRect();
      return {
        bandHeight: Math.round(band.getBoundingClientRect().height),
        entryCount: btns.length,
        entryVisible: br.width >= 44 && br.height >= 43.5 && getComputedStyle(btn).display !== 'none',
        entryInsideHeader: br.left >= hr.left - 1 && br.right <= hr.right + 1 && br.top >= hr.top - 1 && br.bottom <= hr.bottom + 1,
        entryNoWrap: Boolean(lr && lr.height <= 18 && btn.scrollWidth <= btn.clientWidth + 1),
        entryHitH: Math.round(br.height * 10) / 10,
        pageOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });

    // Switch to LUT sub-mode -> trigger removed
    await page.locator('.editor .panel.recipe .mode-switch [data-mode="lut"]').click();
    await frames(page, 3);
    const lutSubEntryCount = await page.locator('[data-act="recipe-wall"]').count();
    await page.locator('.editor .panel.lut .mode-switch [data-mode="recipe"]').click();
    await frames(page, 3);
    const backToRecipeEntryCount = await page.locator('[data-act="recipe-wall"]').count();

    // Open wall on phone portrait -> 2 columns + Looks filter + visible cards render
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"]', { timeout: 10_000 });
    await waitWallPainted(page, 2);
    await frames(page, 2);
    const wall = await measureWall(page);

    await page.locator('[data-recipe-wall="1"] [data-wall-shelf="looks"]').click();
    await frames(page, 3);
    const looksFilteredCount = await page.locator('[data-recipe-wall="1"] .wall-card').count();
    await page.locator('[data-recipe-wall="1"] [data-wall-shelf="all"]').click();
    await waitWallPainted(page, 2);
    await frames(page, 2);

    // Close via back button
    const beforeBack = await readEdit(page, manifest.raw1);
    await captureWallCanvases(page);
    await page.locator('[data-recipe-wall="1"] [data-act="wall-close"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await frames(page, 3);
    const afterBack = await readEdit(page, manifest.raw1);
    const backCanvasesReleased = await checkCanvasesReleased(page);
    const backScreen = await page.evaluate(() => document.querySelector('.app')?.dataset.screen ?? null);

    // Pick builtin:4 from unset state first -> genuinely selects builtin:4
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"] [data-wall-card="builtin:4"]', { timeout: 10_000 });
    await page.locator('[data-recipe-wall="1"] [data-wall-card="builtin:4"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await frames(page, 4);

    // Reopen and pick genuinely active card (builtin:4) -> closes wall, does NOT enter fine-tune, no rev/undo bump
    const beforeSame = await readEdit(page, manifest.raw1);
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"] .wall-card.on[data-wall-card="builtin:4"]', { timeout: 10_000 });
    const activeCountWhenSelectedPh = await page.locator('[data-recipe-wall="1"] .wall-card[data-active="1"]').count();
    await page.locator('[data-recipe-wall="1"] .wall-card.on').first().click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await frames(page, 3);
    const afterSame = await readEdit(page, manifest.raw1);
    const fineTuneStillHidden = await page.evaluate(() => Boolean(document.querySelector('.editor .panel.recipe .recipe-fine')?.hidden));

    // Reopen and pick different card -> updates stage/top/strip + undo via top nav reverts
    const beforePick = await readEdit(page, manifest.raw1);
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"] .wall-card:not(.on)', { timeout: 10_000 });
    const targetCard = await page.evaluate(() => {
      const card = document.querySelector('[data-recipe-wall="1"] .wall-card[data-wall-card="builtin:1"]:not(.on)')
        ?? document.querySelector('[data-recipe-wall="1"] .wall-card:not(.on):not(:disabled)');
      return card ? { id: card.dataset.wallCard, name: card.querySelector('.wall-nm')?.textContent?.trim() ?? '' } : null;
    });
    await page.locator(`[data-recipe-wall="1"] [data-wall-card="${targetCard.id}"]`).click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    await page.waitForFunction(
      (wantName) => document.querySelector('.editor .nav .t b')?.textContent?.includes(wantName),
      targetCard.name,
      { timeout: 15_000 },
    );
    await frames(page, 4);
    const afterPick = await readEdit(page, manifest.raw1);
    const stripActiveInView = await page.evaluate((id) => {
      const strip = document.querySelector('.editor [data-recipes="1"]');
      const card = strip?.querySelector(`.rc.on[data-card="${id}"]`);
      if (!strip || !card) return false;
      const sr = strip.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      return cr.left >= sr.left - 2 && cr.right <= sr.right + 2;
    }, targetCard.id);

    await page.locator('.editor .nav [data-act="undo"]').click();
    await page.waitForFunction(
      (wantTitle) => document.querySelector('.editor .nav .t b')?.textContent?.trim() === wantTitle,
      beforePick.topTitle,
      { timeout: 15_000 },
    );
    await frames(page, 4);
    const afterUndo = await readEdit(page, manifest.raw1);

    // Apply an edit on raw1 so raw2 shows UX #5 same-as-prev chip, then verify coexistence on 390x844
    await page.locator('.editor .toolbar [data-tool="adjust"]').click();
    await frames(page, 3);
    await setSlider(page, '.editor .panel.adjust input[type="range"]', 0.5);
    await openPhoto(page, manifest.raw2, true);
    const coexist = await page.evaluate(() => {
      const band = document.querySelector('.editor .band');
      const w = document.querySelector('[data-act="recipe-wall"]');
      const s = document.querySelector('[data-act="same-as-prev"]');
      if (!band || !w || !s) return { wallVisible: Boolean(w), samePrevVisible: Boolean(s), noOverlap: false, bandHeight: 0, pageOverflowX: true };
      const wr = w.getBoundingClientRect();
      const sr = s.getBoundingClientRect();
      return {
        wallVisible: wr.width > 0 && wr.height > 0 && !w.hidden,
        samePrevVisible: sr.width > 0 && sr.height > 0 && !s.hidden,
        noOverlap: wr.right <= sr.left + 1 || sr.right <= wr.left + 1 || wr.bottom <= sr.top + 1 || sr.bottom <= wr.top + 1,
        bandHeight: Math.round(band.getBoundingClientRect().height),
        pageOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });

    // JPG-only photo hides trigger
    await openPhoto(page, manifest.jpgOnly, false);
    const jpgOnlyEntryCount = await page.locator('[data-act="recipe-wall"]').count();

    return {
      layout,
      ...headerCheck,
      lutSubEntryCount,
      backToRecipeEntryCount,
      wallCols: wall.cols,
      totalCards: wall.totalCards,
      shelves: wall.shelves,
      looksFilteredCount,
      paintedVisibleCount: wall.paintedVisibleCount,
      paintedTotalCount: wall.paintedTotalCount,
      activeCount: wall.activeCount,
      backClose: {
        wallGone: (await page.locator('[data-recipe-wall="1"]').count()) === 0,
        screen: backScreen,
        revUnchanged: afterBack.rev === beforeBack.rev,
        canvasesReleased: backCanvasesReleased,
      },
      pickActive: {
        activeCountWhenSelected: activeCountWhenSelectedPh,
        wallGone: (await page.locator('[data-recipe-wall="1"]').count()) === 0,
        revUnchanged: afterSame.rev === beforeSame.rev,
        undoCountUnchanged: afterSame.histCounts?.undo === beforeSame.histCounts?.undo,
        fineTuneStillHidden,
      },
      pickDifferent: {
        wallGone: (await page.locator('[data-recipe-wall="1"]').count()) === 0,
        topTitleMatches: afterPick.topTitle.includes(targetCard.name),
        stripActiveMatches: afterPick.stripActiveId === targetCard.id,
        stripActiveInView,
        undoDelta: (afterPick.histCounts?.undo ?? 0) - (beforePick.histCounts?.undo ?? 0),
        afterUndoRestored: afterUndo.choiceId === beforePick.choiceId && afterUndo.topTitle === beforePick.topTitle,
      },
      sameAsPrevCoexist: coexist,
      jpgOnlyEntryCount,
    };
  } finally {
    await ctx.close();
  }
}

async function runPhoneLandscape(browser) {
  const { ctx, page } = await newSurface(browser, 'phoneLandscape', { width: 844, height: 390, touch: 1, ua: IPHONE_UA });
  try {
    await openPhoto(page, manifest.raw1, true);
    const layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);
    const entry = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('[data-act="recipe-wall"]')];
      const btn = btns[0] ?? null;
      const knob = document.querySelector('[data-act="recipe-knobs"]');
      if (!btn) return { count: btns.length, visible: false, noOverlapWithKnobs: false, insideViewport: false };
      const br = btn.getBoundingClientRect();
      const kr = knob?.getBoundingClientRect() ?? null;
      const noOverlapWithKnobs = !kr || br.right <= kr.left + 1 || kr.right <= br.left + 1 || br.bottom <= kr.top + 1 || kr.bottom <= br.top + 1;
      return {
        count: btns.length,
        visible: br.width > 0 && br.height > 0 && getComputedStyle(btn).display !== 'none',
        noOverlapWithKnobs,
        insideViewport: br.left >= -0.5 && br.right <= innerWidth + 0.5 && br.top >= -0.5 && br.bottom <= innerHeight + 0.5,
      };
    });

    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"]', { timeout: 10_000 });
    await waitWallPainted(page, 4);
    await frames(page, 2);
    const wall = await measureWall(page);
    await captureWallCanvases(page);
    await page.locator('[data-recipe-wall="1"] [data-act="wall-close"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    const released = await checkCanvasesReleased(page);

    return {
      layout,
      entryCount: entry.count,
      entryVisible: entry.visible,
      entryNoOverlapWithKnobs: entry.noOverlapWithKnobs,
      entryInsideViewport: entry.insideViewport,
      wallCols: wall.cols,
      paintedVisibleCount: wall.paintedVisibleCount,
      closedClean: released && (await page.locator('[data-recipe-wall="1"]').count()) === 0,
    };
  } finally {
    await ctx.close();
  }
}

async function runShotBadge(browser) {
  const { ctx, page } = await newSurface(browser, 'shotBadge', {
    width: 1407,
    height: 882,
    touch: 0,
    ua: null,
    pack: manifest.shotPack,
    files: manifest.shotFiles,
    count: 1,
  });
  try {
    await openPhoto(page, manifest.shotStem, true);
    await page.locator('[data-act="recipe-wall"]').first().click();
    await page.waitForSelector('[data-recipe-wall="1"] [data-wall-shot="1"]', { timeout: 15_000 });
    await frames(page, 2);
    const info = await page.evaluate(() => {
      const shotBadges = [...document.querySelectorAll('[data-recipe-wall="1"] [data-wall-shot="1"]')];
      const shotCard = shotBadges[0]?.closest('.wall-card');
      return {
        shotBadgeCount: shotBadges.length,
        activeMatchesShot: Boolean(shotCard && shotCard.classList.contains('on') && shotCard.dataset.active === '1'),
      };
    });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-recipe-wall="1"]'), null, { timeout: 5_000 });
    return { ...info, closedClean: (await page.locator('[data-recipe-wall="1"]').count()) === 0 };
  } finally {
    await ctx.close();
  }
}

const browser = await launchPinnedChromium({ args: GPU_ARGS });
try {
  out.surfaces.computer = await runComputer(browser);
  out.surfaces.phonePortrait = await runPhonePortrait(browser);
  out.surfaces.phoneLandscape = await runPhoneLandscape(browser);
  out.surfaces.shotBadge = await runShotBadge(browser);
} catch (err) {
  out.error = redact(err?.stack || err?.message || String(err));
} finally {
  await browser.close();
}

writeFileSync(manifest.out, JSON.stringify(out, null, 2));
process.stdout.write(`${JSON.stringify({ ok: out.error === null && out.pageErrors.length === 0 && out.consoleErrors.length === 0 })}\n`);
if (out.error !== null) process.exit(1);
