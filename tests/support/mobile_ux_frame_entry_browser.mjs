// UX #3（相框入口重构方案 A）真实浏览器验收驱动。
// 覆盖手机竖屏 390×844、手机横屏 844×390 与电脑 1407×882：
// 1. 底栏第 4 项保持 data-tool="more" 与文案「更多」，手机竖屏单带高度锁定 128px（相对 adjust Δ=0px），390px 顶栏零溢出零换行；
// 2. 底部「更多」精简为 3 项（边框、时间戳、导出选项），顶栏「⋯」可打开「校准与配方文件」，「调整」仍可打开「曲线 ›」；
// 3. 选 leica 时直出「比例」与「标志」（单 DOM 控件，一键改比例/改标志并可撤销重做）；
//    选 gallery/film/instant/darkroom 立即隐藏「标志」；选 none 同时隐藏「比例」「标志」「设置」；
// 4. 快捷比例选择器首次展示一次性说明、二次不重复，Esc 仅关选择器不退编辑器；相框选项内部按钮更名为「边框细节」。
// 隐私：输出仅含脱敏计数、几何矩形与固定界面标签，不记录照片名、路径或 EXIF。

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

async function readBorder(page, stem) {
  return page.evaluate((s) => {
    const row = (window.__gxrEdits?.() ?? []).find((item) => item.stem === s) ?? null;
    const b = row?.border ?? null;
    return b
      ? {
          style: b.style,
          output_ratio: b.output_ratio,
          logo: b.logo,
          show_logo: b.show_logo,
        }
      : null;
  }, stem);
}

async function quickMetrics(page, containerSel) {
  return page.evaluate((cSel) => {
    const rect = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return null;
      const b = el.getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) return null;
      return {
        x: Math.round(b.left * 10) / 10,
        y: Math.round(b.top * 10) / 10,
        r: Math.round(b.right * 10) / 10,
        b: Math.round(b.bottom * 10) / 10,
        w: Math.round(b.width * 10) / 10,
        h: Math.round(b.height * 10) / 10,
      };
    };
    const hitSelf = (el) => {
      const box = rect(el);
      if (!box) return false;
      const cx = box.x + box.w / 2;
      const cy = box.y + box.h / 2;
      const hit = document.elementFromPoint(cx, cy);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    const inside = (a, b) => Boolean(a && b && a.x >= b.x - 1 && a.y >= b.y - 1 && a.r <= b.r + 1 && a.b <= b.b + 1);
    const band = document.querySelector('.editor .band');
    const container = document.querySelector(cSel);
    const cRect = rect(container);
    const ratioEl = document.querySelector('[data-act="frame-quick-ratio"]');
    const logoEl = document.querySelector('[data-act="frame-quick-logo"]');
    const stampEl = document.querySelector('[data-act="frame-quick-stamp"]');
    const optsPhone = document.querySelector('[data-act="frame-opts"]');
    const optsIpad = document.querySelector('[data-act="frame-opts-ipad"]');
    const ratioRect = rect(ratioEl);
    const logoRect = rect(logoEl);
    const stampRect = rect(stampEl);
    const optsPhoneRect = rect(optsPhone);
    const optsIpadRect = rect(optsIpad);
    const optsVisible = Boolean(optsPhoneRect || optsIpadRect);
    const activeOptsRect = optsPhoneRect ?? optsIpadRect;
    const moreTab = document.querySelector('.editor .toolbar .tbtn[data-tool="more"]');
    const allButtons = [...document.querySelectorAll('.editor .toolbar .tbtn')].map((b) => ({
      tool: b.dataset.tool,
      label: b.querySelector('.tlab')?.textContent?.trim() ?? '',
    }));
    const dock = document.querySelector('.editor .ipad-dock');
    return {
      layout: document.querySelector('.app')?.dataset.layout ?? null,
      screen: document.querySelector('.app')?.dataset.screen ?? null,
      bandH: rect(band)?.h ?? null,
      moreTabLabel: moreTab?.querySelector('.tlab')?.textContent?.trim() ?? null,
      frameTool: allButtons.find((b) => b.tool === 'frame') ?? null,
      lastTool: allButtons[allButtons.length - 1] ?? null,
      toolCount: allButtons.length,
      fourthTool: allButtons[3] ?? null,
      dockCompact: dock?.dataset.dockCompact ?? null,
      containerOverflow: container ? container.scrollWidth > container.clientWidth + 1 : null,
      counts: {
        ratio: document.querySelectorAll('[data-act="frame-quick-ratio"]').length,
        logo: document.querySelectorAll('[data-act="frame-quick-logo"]').length,
        stamp: document.querySelectorAll('[data-act="frame-quick-stamp"]').length,
      },
      ratio: ratioRect
        ? {
            text: ratioEl.textContent?.trim() ?? '',
            w: ratioRect.w,
            h: ratioRect.h,
            insideContainer: inside(ratioRect, cRect),
            insideViewport: ratioRect.x >= 0 && ratioRect.r <= window.innerWidth + 0.5,
            hitSelf: hitSelf(ratioEl),
            singleLine: ratioRect.h <= 45,
          }
        : null,
      logo: logoRect
        ? {
            text: logoEl.textContent?.trim() ?? '',
            w: logoRect.w,
            h: logoRect.h,
            insideContainer: inside(logoRect, cRect),
            insideViewport: logoRect.x >= 0 && logoRect.r <= window.innerWidth + 0.5,
            hitSelf: hitSelf(logoEl),
            singleLine: logoRect.h <= 45,
          }
        : null,
      stamp: stampRect
        ? {
            text: stampEl.textContent?.trim() ?? '',
            w: stampRect.w,
            h: stampRect.h,
            insideContainer: inside(stampRect, cRect),
            hitSelf: hitSelf(stampEl),
          }
        : null,
      optsVisible,
      opts: activeOptsRect
        ? {
            w: activeOptsRect.w,
            h: activeOptsRect.h,
            insideContainer: inside(activeOptsRect, cRect),
            insideViewport: activeOptsRect.x >= 0 && activeOptsRect.r <= window.innerWidth + 0.5,
            singleLine: activeOptsRect.h <= 45,
          }
        : null,
    };
  }, containerSel);
}

async function verifyMenus(page, ipad) {
  // Bottom 更多 strictly 3 items
  await page.locator('.editor .toolbar [data-tool="more"]').click();
  await frames(page, 3);
  const moreSel = ipad ? '.more-panel .more-row' : '.more-sheet .more-row';
  const moreEntries = await page.locator(moreSel).evaluateAll((nodes) =>
    nodes.map((n) => ({ key: n.dataset.more ?? '', title: n.querySelector('b')?.textContent?.trim() ?? '' })),
  );
  if (!ipad) {
    await page.locator('.more-sheet [data-act="close"]').click();
    await frames(page, 2);
  }

  // Top-bar ⋯ includes 校准与配方文件 and opens calib sheet
  await page.locator('.editor .nav [data-act="editor-more"]').click();
  await page.waitForSelector('.ms[data-state="editor-more"]', { timeout: 10_000 });
  const topMoreCalibLabel = (await page.locator('.ms[data-state="editor-more"] [data-act="more-calib"] b').textContent())?.trim() ?? '';
  await page.locator('.ms[data-state="editor-more"] [data-act="more-calib"]').click();
  await page.waitForSelector('.ms.calib-sheet[data-state="calibration"]', { timeout: 10_000 });
  const calibTitle = (await page.locator('.ms.calib-sheet h2').textContent())?.trim() ?? '';
  await page.locator('.ms.calib-sheet .hd button').click();
  await page.waitForFunction(() => !document.querySelector('.ms.calib-sheet'), null, { timeout: 10_000 });

  // 调整 -> 曲线 › still works
  await page.locator('.editor .toolbar [data-tool="adjust"]').click();
  await frames(page, 3);
  const adjustBandH = await page.evaluate(() => {
    const b = document.querySelector('.editor .band')?.getBoundingClientRect();
    return b ? Math.round(b.height * 10) / 10 : null;
  });
  const curvesBtnText = (await page.locator('.editor .panel.adjust [data-act="open-curves"]').textContent())?.trim() ?? '';
  await page.locator('.editor .panel.adjust [data-act="open-curves"]').click();
  await page.waitForSelector('.curves-sheet svg.curve', { timeout: 10_000 });
  const curvesOpened = await page.locator('.curves-sheet').isVisible();
  await page.locator('.curves-sheet [data-act="close"]').click();
  await page.waitForFunction(() => !document.querySelector('.curves-sheet'), null, { timeout: 10_000 });

  return { moreEntries, topMoreCalibLabel, calibTitle, adjustBandH, curvesBtnText, curvesOpened };
}

async function openFrameFromMore(page, ipad) {
  await page.locator('.editor .toolbar [data-tool="more"]').click();
  await frames(page, 2);
  const sel = ipad ? '.more-panel [data-more="frame"]' : '.more-sheet [data-more="frame"]';
  await page.locator(sel).click();
  await page.waitForSelector('.panel.frame .rc[data-style="leica"]', { state: 'visible', timeout: 15_000 });
  await frames(page, 3);
}

async function runPhoneSurfaces(browser) {
  const { ctx, page } = await newSurface(browser, 'phone', { width: 390, height: 844, touch: 5, ua: IPHONE_UA });
  try {
    const stem = manifest.stems[0];
    await openPhoto(page, stem);
    const menus = await verifyMenus(page, false);
    await openFrameFromMore(page, false);

    // none state
    const noneState = await quickMetrics(page, '.editor .band-hd');

    // Select leica
    await page.locator('.panel.frame .rc[data-style="leica"]').click();
    await frames(page, 4);
    const leicaState = await quickMetrics(page, '.editor .band-hd');

    // 1st click 比例 -> one-time hint visible, Esc closes ONLY ratio sheet (stays in editor)
    await page.locator('[data-act="frame-quick-ratio"]').click();
    await page.waitForSelector('.ms.frame-ratio-sheet', { timeout: 10_000 });
    const firstRatioSheet = await page.evaluate(() => ({
      hintCount: document.querySelectorAll('.ms.frame-ratio-sheet [data-role="ratio-hint"]').length,
      hintText: document.querySelector('.ms.frame-ratio-sheet [data-role="ratio-hint"]')?.textContent?.trim() ?? null,
      optionCount: document.querySelectorAll('.ms.frame-ratio-sheet .frame-ratio-opt').length,
      stored: localStorage.getItem('gxr.mobile.frame_ratio_hint_seen'),
    }));
    await page.keyboard.press('Escape');
    await frames(page, 3);
    const afterEsc = {
      sheetClosed: (await page.locator('.ms.frame-ratio-sheet').count()) === 0,
      screen: await page.evaluate(() => document.querySelector('.app')?.dataset.screen ?? null),
    };

    // 2nd click 比例 -> hint NOT repeated; pick 16:9 (widest label) -> check 390px no overflow; undo reverts to 3:4
    await page.locator('[data-act="frame-quick-ratio"]').click();
    await page.waitForSelector('.ms.frame-ratio-sheet', { timeout: 10_000 });
    const secondHintCount = await page.locator('.ms.frame-ratio-sheet [data-role="ratio-hint"]').count();
    await page.locator('.ms.frame-ratio-sheet .frame-ratio-opt[data-ratio="16:9"]').click();
    await page.waitForFunction(() => !document.querySelector('.ms.frame-ratio-sheet'), null, { timeout: 10_000 });
    await frames(page, 3);
    const afterWideRatio = {
      border: await readBorder(page, stem),
      metrics: await quickMetrics(page, '.editor .band-hd'),
    };
    await page.locator('.editor .nav [data-act="undo"]').click();
    await frames(page, 3);
    const afterUndoRatio = {
      border: await readBorder(page, stem),
      ratioText: (await page.locator('[data-act="frame-quick-ratio"]').textContent())?.trim() ?? '',
    };

    // Pick original -> label simplifies to '比例'
    await page.locator('[data-act="frame-quick-ratio"]').click();
    await page.waitForSelector('.ms.frame-ratio-sheet', { timeout: 10_000 });
    await page.locator('.ms.frame-ratio-sheet .frame-ratio-opt[data-ratio="original"]').click();
    await page.waitForFunction(() => !document.querySelector('.ms.frame-ratio-sheet'), null, { timeout: 10_000 });
    await frames(page, 3);
    const originalRatioText = (await page.locator('[data-act="frame-quick-ratio"]').textContent())?.trim() ?? '';
    await page.locator('.editor .nav [data-act="undo"]').click();
    await frames(page, 3);

    // 1-tap 标志 direct from frame page (no 设置 hop), pick none, undo restores ricoh
    await page.locator('[data-act="frame-quick-logo"]').click();
    await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 10_000 });
    await page.locator('.ms.logo-sheet .logo-opt[data-logo="none"]').click();
    await frames(page, 2);
    await page.locator('.ms.logo-sheet .hd button:has-text("完成")').click();
    await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 10_000 });
    await frames(page, 3);
    const afterQuickLogo = await readBorder(page, stem);
    await page.locator('.editor .nav [data-act="undo"]').click();
    await frames(page, 3);
    const afterUndoLogo = await readBorder(page, stem);

    // Open 设置 -> inner button named 边框细节 (not 更多) and opens sheet titled 边框细节; quick buttons hidden
    await page.locator('.editor .band-frame-hd [data-act="frame-opts"]').click();
    await page.waitForSelector('.panel.frame [data-act="frame-more"]', { timeout: 10_000 });
    const optsView = {
      quickRatioCount: await page.locator('[data-act="frame-quick-ratio"]').count(),
      quickLogoCount: await page.locator('[data-act="frame-quick-logo"]').count(),
      detailBtnText: (await page.locator('.panel.frame [data-act="frame-more"]').textContent())?.trim() ?? '',
    };
    await page.locator('.panel.frame [data-act="frame-more"]').click();
    await page.waitForSelector('.ms.frame-more-sheet', { timeout: 10_000 });
    const detailSheetTitle = (await page.locator('.ms.frame-more-sheet h2').textContent())?.trim() ?? '';
    await page.locator('.ms.frame-more-sheet .hd button:has-text("完成")').click();
    await page.waitForFunction(() => !document.querySelector('.ms.frame-more-sheet'), null, { timeout: 10_000 });
    await page.locator('.panel.frame [data-act="frame-back"]').click();
    await frames(page, 2);

    // Switch to gallery / film / instant / darkroom -> 标志 completely hidden, 比例 stays visible
    const nonLogoChecks = {};
    for (const st of ['gallery', 'film', 'instant', 'darkroom']) {
      await page.locator(`.panel.frame .rc[data-style="${st}"]`).click();
      await frames(page, 2);
      const m = await quickMetrics(page, '.editor .band-hd');
      nonLogoChecks[st] = { ratioCount: m.counts.ratio, logoCount: m.counts.logo, optsVisible: m.optsVisible, bandH: m.bandH };
    }

    // Switch back to none -> 比例, 标志, 设置 all hidden
    await page.locator('.panel.frame .rc[data-style="none"]').click();
    await frames(page, 2);
    const backNone = await quickMetrics(page, '.editor .band-hd');

    // Phone landscape (844x390): select leica, verify quick bar without clipping/overflow, and gallery hides 标志
    await page.setViewportSize({ width: 844, height: 390 });
    await frames(page, 4);
    await page.locator('.panel.frame .rc[data-style="leica"]').click();
    await frames(page, 4);
    const landscapeLeica = await quickMetrics(page, '.editor .panel.frame .frame-quick-bar');
    await page.locator('[data-act="frame-quick-ratio"]').click();
    await page.waitForSelector('.ms.frame-ratio-sheet', { timeout: 10_000 });
    await page.locator('.ms.frame-ratio-sheet .frame-ratio-opt[data-ratio="4:5"]').click();
    await page.waitForFunction(() => !document.querySelector('.ms.frame-ratio-sheet'), null, { timeout: 10_000 });
    await frames(page, 3);
    const landscapeAfterRatio = {
      border: await readBorder(page, stem),
      metrics: await quickMetrics(page, '.editor .panel.frame .frame-quick-bar'),
    };
    await page.locator('.panel.frame .rc[data-style="gallery"]').click();
    await frames(page, 3);
    const landscapeGallery = await quickMetrics(page, '.editor .panel.frame .frame-quick-bar');
    await page.locator('.panel.frame .rc[data-style="none"]').click();
    await frames(page, 3);
    const landscapeNone = await quickMetrics(page, '.editor .panel.frame');

    return {
      portrait: {
        menus,
        noneState,
        leicaState,
        firstRatioSheet,
        afterEsc,
        secondHintCount,
        afterWideRatio,
        afterUndoRatio,
        originalRatioText,
        afterQuickLogo,
        afterUndoLogo,
        optsView,
        detailSheetTitle,
        nonLogoChecks,
        backNone,
      },
      landscape: {
        leica: landscapeLeica,
        afterRatio: landscapeAfterRatio,
        gallery: landscapeGallery,
        none: landscapeNone,
      },
    };
  } finally {
    await ctx.close();
  }
}

async function runComputerSurface(browser) {
  const { ctx, page } = await newSurface(browser, 'computer', { width: 1407, height: 882, touch: 0, ua: null });
  try {
    const stem = manifest.stems[0];
    const stem2 = manifest.stems[1];
    await openPhoto(page, stem);
    const menus = await verifyMenus(page, true);
    await openFrameFromMore(page, true);

    const noneState = await quickMetrics(page, '.editor .panel.frame .frame-quick-bar');

    await page.locator('.panel.frame .rc[data-style="leica"]').click();
    await frames(page, 4);
    const leicaState = await quickMetrics(page, '.editor .panel.frame .frame-quick-bar');

    // Quick ratio + 1st-open hint + pick 4:5 + Cmd+Z undo + Shift+Cmd+Z redo
    await page.locator('[data-act="frame-quick-ratio"]').click();
    await page.waitForSelector('.ms.frame-ratio-sheet', { timeout: 10_000 });
    const firstHintCount = await page.locator('.ms.frame-ratio-sheet [data-role="ratio-hint"]').count();
    await page.locator('.ms.frame-ratio-sheet .frame-ratio-opt[data-ratio="4:5"]').click();
    await page.waitForFunction(() => !document.querySelector('.ms.frame-ratio-sheet'), null, { timeout: 10_000 });
    await frames(page, 3);
    const afterRatioPick = await readBorder(page, stem);
    await page.keyboard.press('Meta+z');
    await frames(page, 3);
    const afterCmdZRatio = await readBorder(page, stem);
    await page.keyboard.press('Shift+Meta+z');
    await frames(page, 3);
    const afterRedoRatio = await readBorder(page, stem);

    // Quick logo + pick none + Cmd+Z undo
    await page.locator('[data-act="frame-quick-logo"]').click();
    await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 10_000 });
    await page.locator('.ms.logo-sheet .logo-opt[data-logo="none"]').click();
    await frames(page, 2);
    await page.locator('.ms.logo-sheet .hd button:has-text("完成")').click();
    await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 10_000 });
    await frames(page, 3);
    const afterLogoPick = await readBorder(page, stem);
    await page.keyboard.press('Meta+z');
    await frames(page, 3);
    const afterCmdZLogo = await readBorder(page, stem);

    // Quick gallery hides logo
    await page.locator('.panel.frame .rc[data-style="gallery"]').click();
    await frames(page, 3);
    const galleryState = await quickMetrics(page, '.editor .panel.frame .frame-quick-bar');

    // Inner 设置 -> 边框细节
    await page.locator('[data-act="frame-opts-ipad"]').click();
    await page.waitForSelector('.panel.frame [data-act="frame-more"]', { timeout: 10_000 });
    const detailBtnText = (await page.locator('.panel.frame [data-act="frame-more"]').textContent())?.trim() ?? '';
    await page.locator('.panel.frame [data-act="frame-back"]').click();
    await frames(page, 2);

    // Quick 时间戳 shortcut jumps straight to stamp band with dock staying collapsed
    await page.locator('[data-act="frame-quick-stamp"]').click();
    await page.waitForSelector('.stamp-band:not([hidden])', { timeout: 10_000 });
    await frames(page, 3);
    const stampJump = await page.evaluate(() => ({
      stampVisible: Boolean(document.querySelector('.stamp-band') && !document.querySelector('.stamp-band').hidden),
      dockCompact: document.querySelector('.editor .ipad-dock')?.dataset.dockCompact ?? null,
    }));

    // Sheet lifecycle: open ratio sheet, then switch photo (via dock step) and exit to grid -> sheet auto-closes via cancelHostSheets
    await openFrameFromMore(page, true);
    await page.locator('.panel.frame .rc[data-style="leica"]').click();
    await frames(page, 3);
    await page.locator('[data-act="frame-quick-ratio"]').click();
    await page.waitForSelector('.ms.frame-ratio-sheet', { timeout: 10_000 });
    await page.locator('.editor [data-act="dock-next"]').evaluate((node) => node.click());
    await page.waitForFunction((want) => document.querySelector('.editor')?.dataset.photo === want, stem2, { timeout: 60_000 });
    await frames(page, 3);
    const closedOnSwitch =
      (await page.locator('.ms.frame-ratio-sheet').count()) === 0 && (await page.locator('.scrim.frame-ratio-scrim').count()) === 0;
    await openFrameFromMore(page, true);
    await page.locator('.panel.frame .rc[data-style="leica"]').click();
    await frames(page, 3);
    await page.locator('[data-act="frame-quick-ratio"]').click();
    await page.waitForSelector('.ms.frame-ratio-sheet', { timeout: 10_000 });
    await page.locator('.editor .nav .nav-back').evaluate((node) => node.click());
    await page.waitForSelector('[data-screen="grid"]', { timeout: 30_000 });
    await frames(page, 3);
    const closedOnExit =
      (await page.locator('.ms.frame-ratio-sheet').count()) === 0 && (await page.locator('.scrim.frame-ratio-scrim').count()) === 0;
    const sheetClosedOnPhotoSwitch = closedOnSwitch && closedOnExit;

    return {
      menus,
      noneState,
      leicaState,
      firstHintCount,
      afterRatioPick,
      afterCmdZRatio,
      afterRedoRatio,
      afterLogoPick,
      afterCmdZLogo,
      galleryState,
      detailBtnText,
      stampJump,
      sheetClosedOnPhotoSwitch,
    };
  } finally {
    await ctx.close();
  }
}

const browser = await launchPinnedChromium({ args: GPU_ARGS });
try {
  out.surfaces.phone = await runPhoneSurfaces(browser);
  out.surfaces.computer = await runComputerSurface(browser);
} catch (err) {
  out.error = redact(err?.stack ?? err);
} finally {
  await browser.close();
  writeFileSync(manifest.out, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
}
if (out.error) process.exit(1);
