// UX #8（出片样式 / Export Presets，安全导出层覆盖版）真实浏览器验收驱动。
// 覆盖电脑（1407×882）与手机竖屏（390×844）：
// 1. 预设 A 就绪后不改照片切换预设 B -> 立即失效旧就绪条并按 B 真实导出（输出像素与尺寸不同）；
// 2. 手动裁剪横图 + 「小红书 · 3:4 · 白边」 -> 不修改 photo.crop，成品为 3:4 白边且保留裁剪构图；
// 3. 保存自定义样式 -> 刷新页面仍持久并保持激活 -> 重命名 -> 删除激活样式自动回退「按照片当前设置」；
// 4. 图库多选批量导出 -> 顶部展示「共 N 张 · 样式：<name>」，整批按样式导出且保留各自裁剪与各自 EXIF 拍摄时间；
// 5. 手机端主按钮绝不拆分、无隐藏重复 [data-act]、导出选项顶部选样式 + 舞台紧凑可点提示胶囊。

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { cellOf, pickAll, sharedFiles, waitPhase } from './mobile_ui_export_parity.mjs';
import { phoneTouch } from './phone_touch.mjs';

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

function fakeShare() {
  const scope = window;
  scope.__shareLog = { canShare: 0, calls: [] };
  Object.defineProperty(navigator, 'canShare', {
    configurable: true,
    value: (data) => {
      scope.__shareLog.canShare += 1;
      return Array.isArray(data?.files) && data.files.length > 0;
    },
  });
  Object.defineProperty(navigator, 'share', {
    configurable: true,
    value: (data) => {
      scope.__shareLog.calls.push({
        active: navigator.userActivation ? navigator.userActivation.isActive : null,
        files: data.files,
      });
      return Promise.resolve();
    },
  });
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

async function settleBoot(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 90_000 });
    const again = await page
      .waitForEvent('framenavigated', { timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!again) return;
  }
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
    const cur = await page.locator('.screen.editor').getAttribute('data-photo').catch(() => '');
    if (cur === stem) {
      await frames(page, 2);
      return;
    }
    await page.getByRole('button', { name: '照片', exact: true }).first().click().catch(() => {});
    await page.waitForSelector('[data-screen="grid"]', { timeout: 30_000 });
  }
  await page.locator(cellOf(stem)).first().evaluate((node) => node.click());
  await page.waitForFunction((want) => document.querySelector('.editor')?.dataset.photo === want, stem, { timeout: 120_000 });
  await page.waitForFunction((want) => document.querySelector('.app')?.dataset.settled === want, stem, { timeout: 120_000 });
  await frames(page, 4);
  await dismissPopovers(page);
  await frames(page, 2);
}

async function backToGrid(page) {
  await page.getByRole('button', { name: '照片', exact: true }).first().click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 30_000 });
  await frames(page, 2);
}

async function readEdit(page, stem) {
  return page.evaluate((s) => {
    const edit = window.__gxrEdits?.().find((r) => r.stem === s) ?? null;
    return {
      rev: edit?.rev ?? null,
      crop: edit?.crop ?? null,
      border: edit?.border ?? null,
      stamp: edit?.stamp ?? null,
    };
  }, stem);
}

async function saveDownloads(downloads, from, n, prefix) {
  const deadline = Date.now() + 90_000;
  while (downloads.length < from + n && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const names = [];
  for (const dl of downloads.slice(from, from + n)) {
    const name = dl.suggestedFilename();
    await dl.saveAs(path.join(manifest.outDir, `${prefix}${name}`));
    names.push(name);
  }
  return names;
}

async function dismissBackupLinks(page) {
  const box = page.locator('.links[data-state="download-backup"]');
  if (await box.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
    await frames(page, 2);
  }
}

async function runComputer(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1407, height: 882 }, deviceScaleFactor: 2, acceptDownloads: true, locale: 'zh-CN' });
  await ctx.addInitScript({ content: `Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 0 });` });
  await ctx.addInitScript(fakeShare);
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`computer: ${redact(err.message)}`));
  const downloads = [];
  page.on('download', (dl) => downloads.push(dl));

  const [stem1, stem2] = manifest.stems;
  const step = {};
  out.surfaces.computer = step;

  try {
    await page.goto(URL0, { waitUntil: 'domcontentloaded' });
    await settleBoot(page);
    await page.evaluate(() => localStorage.clear());
    await pickAll(page, manifest, manifest.files);
    await openPhoto(page, stem1);

    // 1. Default state & split button geometry / accessibility
    step.defaultUi = await page.evaluate(() => {
      const app = document.querySelector('.app');
      const save = document.querySelector('.editor .toolbar [data-act="export"]');
      const toggle = document.querySelector('.editor .toolbar [data-act="export-preset-toggle"]');
      const pillCount = document.querySelectorAll('[data-act="export-preset-pill"]').length;
      const tb = toggle?.getBoundingClientRect();
      const sb = save?.getBoundingClientRect();
      return {
        layout: app?.dataset.layout ?? null,
        saveText: save?.innerText?.trim() ?? '',
        saveW: sb ? Math.round(sb.width * 10) / 10 : 0,
        saveH: sb ? Math.round(sb.height * 10) / 10 : 0,
        togglePresent: Boolean(toggle),
        toggleW: tb ? Math.round(tb.width * 10) / 10 : 0,
        toggleH: tb ? Math.round(tb.height * 10) / 10 : 0,
        toggleAriaLabel: toggle?.getAttribute('aria-label') ?? null,
        toggleHasPopup: toggle?.getAttribute('aria-haspopup') ?? null,
        toggleExpanded: toggle?.getAttribute('aria-expanded') ?? null,
        stagePillCount: pillCount,
      };
    });

    // Open popover via split caret, check upward placement + clamping + Esc keeps editor + second click closes
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.waitForSelector('[data-export-preset-menu="1"]', { timeout: 10_000 });
    await frames(page, 2);
    step.popover = await page.evaluate(() => {
      const menu = document.querySelector('[data-export-preset-menu="1"]');
      const toggle = document.querySelector('[data-act="export-preset-toggle"]');
      if (!menu || !toggle) return null;
      const m = menu.getBoundingClientRect();
      const t = toggle.getBoundingClientRect();
      return {
        popoverAttr: menu.getAttribute('popover'),
        role: menu.getAttribute('role'),
        expanded: toggle.getAttribute('aria-expanded'),
        aboveTrigger: m.bottom <= t.top + 1,
        insideViewport: m.left >= -0.5 && m.top >= -0.5 && m.right <= window.innerWidth + 0.5 && m.bottom <= window.innerHeight + 0.5,
        itemCount: menu.querySelectorAll('[role="menuitemradio"]').length,
      };
    });

    await page.keyboard.press('Escape');
    await frames(page, 2);
    step.escCheck = await page.evaluate(() => ({
      menuGone: document.querySelectorAll('[data-export-preset-menu="1"]').length === 0,
      stillInEditor: document.querySelector('.app')?.dataset.screen === 'editor',
      expandedAfter: document.querySelector('[data-act="export-preset-toggle"]')?.getAttribute('aria-expanded') ?? null,
    }));

    // Open then click toggle a second time -> must close cleanly (no reopen race)
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.waitForSelector('[data-export-preset-menu="1"]', { timeout: 10_000 });
    await frames(page, 2);
    await page.locator('[data-act="export-preset-toggle"]').click();
    await frames(page, 3);
    step.secondClickClosed = (await page.locator('[data-export-preset-menu="1"]').count()) === 0;

    // 2. Test Case 1: Export with Preset A (XHS 3:4 gallery) -> ready bar appears ->
    //    switch to Preset B (Moments original borderless) WITHOUT editing photo ->
    //    stale Preset A ready entry invalidated -> export actually produces Preset B!
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.locator('[data-export-preset-menu="1"] [data-preset-id="builtin:xhs-3x4-gallery"]').click();
    await frames(page, 2);
    step.indicatorA = (await page.locator('[data-role="export-preset-indicator"]').innerText()).trim();

    await page.locator('.editor .toolbar [data-act="export"]').click();
    await waitPhase(page, ['ready'], 120_000);
    const revBeforeSwitch = (await readEdit(page, stem1)).rev;
    const dockBeforeSwitch = await page.locator('.pdock').getAttribute('data-phase');

    // Switch to Preset B without touching photo
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.locator('[data-export-preset-menu="1"] [data-preset-id="builtin:moments-orig-none"]').click();
    await frames(page, 4);
    const revAfterSwitch = (await readEdit(page, stem1)).rev;
    const dockAfterSwitch = await page.locator('.pdock').count();
    const saveAriaAfterSwitch = (await page.locator('.editor .toolbar [data-act="export"]').getAttribute('aria-label')) ?? '';

    // Export Preset B and download
    await page.locator('.editor .toolbar [data-act="export"]').click();
    await waitPhase(page, ['ready'], 120_000);
    let dlFrom = downloads.length;
    await page.locator('.pdock [data-act="share"]').click();
    const dlB = await saveDownloads(downloads, dlFrom, 1, 'pc-presetB-');
    await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 }).catch(() => {});

    // Now switch back to Preset A and download it to compare bytes & dimensions
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.locator('[data-export-preset-menu="1"] [data-preset-id="builtin:xhs-3x4-gallery"]').click();
    await frames(page, 2);
    await page.locator('.editor .toolbar [data-act="export"]').click();
    await waitPhase(page, ['ready'], 120_000);
    dlFrom = downloads.length;
    await page.locator('.pdock [data-act="share"]').click();
    const dlA = await saveDownloads(downloads, dlFrom, 1, 'pc-presetA-');
    await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 }).catch(() => {});

    step.staleSwitch = {
      revBeforeSwitch,
      revAfterSwitch,
      dockBeforeSwitch,
      dockGoneAfterSwitch: dockAfterSwitch === 0,
      saveNotReadyAfterSwitch: !saveAriaAfterSwitch.includes('已做好'),
      fileA: dlA[0] ? `pc-presetA-${dlA[0]}` : null,
      fileB: dlB[0] ? `pc-presetB-${dlB[0]}` : null,
    };

    // 3. Test Case 2: Manually cropped landscape photo (16:9) + XHS 3:4 white border
    //    -> photo.crop unchanged, exported JPEG preserves cropped framing inside 3:4 white border
    await page.locator('.editor .toolbar .tbtn[data-tool="crop"]').click();
    await frames(page, 3);
    await page.locator('.editor .crop-panel [data-preset="16:9"]').click();
    await page.waitForFunction((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.crop?.preset === '16:9', stem1, { timeout: 15_000 });
    await frames(page, 3);
    const cropBeforeExport = (await readEdit(page, stem1)).crop;

    await page.locator('.editor .toolbar [data-act="export"]').click();
    await waitPhase(page, ['ready'], 120_000);
    dlFrom = downloads.length;
    await page.locator('.pdock [data-act="share"]').click();
    const dlCropped = await saveDownloads(downloads, dlFrom, 1, 'pc-croppedA-');
    await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 }).catch(() => {});
    const cropAfterExport = (await readEdit(page, stem1)).crop;
    step.croppedExport = {
      cropBefore: cropBeforeExport,
      cropAfter: cropAfterExport,
      file: dlCropped[0] ? `pc-croppedA-${dlCropped[0]}` : null,
    };

    // 4. Test Case 3: Configure border (gallery 3:4) + date stamp ON on P1 -> save custom preset ->
    //    reload page -> verify persistence -> rename -> batch export -> delete active resets to null
    await page.locator('.editor .toolbar .tbtn[data-tool="more"]').click();
    await frames(page, 2);
    await page.locator('.more-panel [data-more="frame"]').click();
    await frames(page, 3);
    await page.locator('.panel.frame .rc[data-style="gallery"]').click();
    await frames(page, 3);
    await page.locator('.panel.frame [data-act="more-back"]').click();
    await frames(page, 2);
    await page.locator('.more-panel [data-more="stamp"]').click();
    await frames(page, 2);
    await page.locator('.stamp-band input.switch[aria-label="时间戳"]').click();
    await frames(page, 3);
    await page.locator('.stamp-band [data-act="more-back"]').click();
    await frames(page, 2);

    // Save current settings as custom preset
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.locator('[data-export-preset-menu="1"] [data-act="preset-save-current"]').click();
    await page.waitForSelector('.ms.ep-dialog[data-state="preset-create"]', { timeout: 10_000 });
    await page.locator('.ms.ep-dialog input.ep-name-input').fill('我的日期白边');
    await page.locator('.ms.ep-dialog [data-act="preset-dialog-save"]').click();
    await page.waitForFunction(() => !document.querySelector('.ms.ep-dialog'), null, { timeout: 10_000 });
    await frames(page, 2);
    const createdIndicator = (await page.locator('[data-role="export-preset-indicator"]').innerText()).trim();
    const storedAfterCreate = await page.evaluate(() => ({
      listRaw: localStorage.getItem('gxr.mobile.export_presets_v1'),
      activeId: localStorage.getItem('gxr.mobile.export_preset_active'),
    }));

    // Reload page and confirm persistence
    await page.reload({ waitUntil: 'domcontentloaded' });
    await settleBoot(page);
    await pickAll(page, manifest, manifest.files);
    await openPhoto(page, stem1);
    const indicatorAfterReload = (await page.locator('[data-role="export-preset-indicator"]').innerText()).trim();

    // Rename custom preset via popover
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.locator('[data-export-preset-menu="1"] [data-act="preset-rename"]').first().click();
    await page.waitForSelector('.ms.ep-dialog[data-state="preset-rename"]', { timeout: 10_000 });
    await page.locator('.ms.ep-dialog input.ep-name-input').fill('旅行归档');
    await page.locator('.ms.ep-dialog [data-act="preset-dialog-save"]').click();
    await page.waitForFunction(() => !document.querySelector('.ms.ep-dialog'), null, { timeout: 10_000 });
    await frames(page, 2);
    const indicatorAfterRename = (await page.locator('[data-role="export-preset-indicator"]').innerText()).trim();

    step.customLifecycle = {
      createdIndicator,
      hasStoredPresets: Boolean(storedAfterCreate.listRaw && storedAfterCreate.activeId),
      indicatorAfterReload,
      indicatorAfterRename,
    };

    // 5. Test Case 4: Grid multi-select batch export with distinct crops & distinct EXIF dates
    // Crop P1 to 16:9, P2 to 1:1
    await page.locator('.editor .toolbar .tbtn[data-tool="crop"]').click();
    await frames(page, 3);
    await page.locator('.editor .crop-panel [data-preset="16:9"]').click();
    await page.waitForFunction((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.crop?.preset === '16:9', stem1, { timeout: 15_000 });
    const p1CropBeforeBatch = (await readEdit(page, stem1)).crop;

    await openPhoto(page, stem2);
    await page.locator('.editor .toolbar .tbtn[data-tool="crop"]').click();
    await frames(page, 3);
    await page.locator('.editor .crop-panel [data-preset="1:1"]').click();
    await page.waitForFunction((s) => window.__gxrEdits?.().find((r) => r.stem === s)?.crop?.preset === '1:1', stem2, { timeout: 15_000 });
    const p2CropBeforeBatch = (await readEdit(page, stem2)).crop;

    await backToGrid(page);
    await page.locator('.nav .nb.bold').click();
    await page.locator(cellOf(stem1)).evaluate((n) => n.click());
    await page.locator(cellOf(stem2)).evaluate((n) => n.click());
    await page.locator('.dock [data-act="export"]').click();
    await page.waitForSelector('.ms.export', { timeout: 10_000 });
    await frames(page, 2);

    const batchSummary = (await page.locator('.ms.export [data-role="export-batch-preset-summary"]').innerText()).trim();
    await page.locator('.ms.export .go').click();
    await waitPhase(page, ['ready'], 180_000);
    dlFrom = downloads.length;
    await page.locator('.pdock [data-act="share"]').click();
    const dlZip = await saveDownloads(downloads, dlFrom, 1, 'pc-batch-');
    await dismissBackupLinks(page);
    await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 }).catch(() => {});

    // Verify neither photo's crop was mutated by batch preset export
    const p1CropAfterBatch = (await readEdit(page, stem1)).crop;
    const p2CropAfterBatch = (await readEdit(page, stem2)).crop;
    step.batchExport = {
      batchSummary,
      zipFile: dlZip[0] ? `pc-batch-${dlZip[0]}` : null,
      p1CropBefore: p1CropBeforeBatch,
      p1CropAfter: p1CropAfterBatch,
      p2CropBefore: p2CropBeforeBatch,
      p2CropAfter: p2CropAfterBatch,
    };

    // Delete active custom preset -> must automatically fall back to null (按照片当前设置)
    await openPhoto(page, stem1);
    await page.locator('[data-act="export-preset-toggle"]').click();
    await page.locator('[data-export-preset-menu="1"] [data-act="preset-delete"]').first().click();
    await page.waitForSelector('.dlg.ep-confirm-dlg[data-state="preset-delete"]', { timeout: 10_000 });
    await page.locator('.dlg.ep-confirm-dlg [data-act="preset-delete-confirm"]').click();
    await page.waitForFunction(() => !document.querySelector('.dlg.ep-confirm-dlg'), null, { timeout: 10_000 });
    await frames(page, 2);
    step.afterDeleteActive = await page.evaluate(() => {
      const save = document.querySelector('.editor .toolbar [data-act="export"]');
      const sub = document.querySelector('[data-role="export-preset-indicator"]');
      return {
        activeStorage: localStorage.getItem('gxr.mobile.export_preset_active'),
        saveText: save?.innerText?.trim() ?? '',
        indicatorHidden: Boolean(!sub || sub.hidden),
      };
    });
  } finally {
    await ctx.close();
  }
}

async function runPhone(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    userAgent: IPHONE_UA,
    locale: 'zh-CN',
  });
  await ctx.addInitScript(phoneTouch);
  await ctx.addInitScript(fakeShare);
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`phone: ${redact(err.message)}`));

  const [stem1] = manifest.stems;
  const step = {};
  out.surfaces.phone = step;

  try {
    await page.goto(URL0, { waitUntil: 'domcontentloaded' });
    await settleBoot(page);
    await page.evaluate(() => localStorage.clear());
    await pickAll(page, manifest, manifest.files);
    await openPhoto(page, stem1);

    // 1. Default phone state: 1-tap unsplit 存到相册 >= 44pt, zero split toggles, zero stage pill
    step.defaultUi = await page.evaluate(() => {
      const app = document.querySelector('.app');
      const save = document.querySelector('.editor .toolbar [data-act="export"]');
      const sb = save?.getBoundingClientRect();
      return {
        layout: app?.dataset.layout ?? null,
        saveText: save?.innerText?.trim() ?? '',
        saveW: sb ? Math.round(sb.width * 10) / 10 : 0,
        saveH: sb ? Math.round(sb.height * 10) / 10 : 0,
        splitToggleCount: document.querySelectorAll('[data-act="export-preset-toggle"]').length,
        stagePillCount: document.querySelectorAll('[data-act="export-preset-pill"]').length,
      };
    });

    // 2. Open ⋯ -> 导出选项, pick 小红书 · 3:4 · 白边
    await page.locator('.editor .nav [data-act="editor-more"]').click();
    await page.waitForSelector('.ms[data-state="editor-more"]', { timeout: 10_000 });
    await page.locator('.ms[data-state="editor-more"] [data-act="more-export-options"]').click();
    await page.waitForSelector('.ms.export [data-role="export-preset-section"]', { timeout: 10_000 });
    await frames(page, 2);

    await page.locator('.ms.export [data-preset-id="builtin:xhs-3x4-gallery"]').click();
    await frames(page, 2);
    const lockedTier = await page.evaluate(() => {
      const rows = document.querySelectorAll('.ms.export .frow[data-preset-locked="1"]');
      const sizeOn = rows[0]?.querySelector('.seg button.on')?.dataset.value ?? null;
      const qualOn = rows[1]?.querySelector('.seg button.on')?.dataset.value ?? null;
      return { sizeOn, qualOn };
    });
    // Close sheet without starting export to inspect stage pill + unsplit main button
    await page.locator('.ms.export .row .nb').click();
    await page.waitForFunction(() => !document.querySelector('.ms.export'), null, { timeout: 10_000 });
    await frames(page, 2);

    // Entering crop mode on phone must detach the stage pill so top crop edge handle is unobstructed, then restore on leave
    await page.locator('.editor .toolbar [data-tool="crop"]').click();
    await frames(page, 2);
    const pillDuringCrop = await page.locator('[data-act="export-preset-pill"]').count();
    await page.locator('.editor .toolbar [data-tool="recipe"]').click();
    await frames(page, 2);

    step.activePill = await page.evaluate(() => {
      const pill = document.querySelector('[data-act="export-preset-pill"]');
      const pb = pill?.getBoundingClientRect();
      const save = document.querySelector('.editor .toolbar [data-act="export"]');
      const sb = save?.getBoundingClientRect();
      return {
        present: Boolean(pill),
        text: pill?.innerText?.trim() ?? '',
        insideViewport: Boolean(pb && pb.left >= -0.5 && pb.top >= -0.5 && pb.right <= window.innerWidth + 0.5 && pb.bottom <= window.innerHeight + 0.5),
        saveStillText: save?.innerText?.trim() ?? '',
        saveStillH: sb ? Math.round(sb.height * 10) / 10 : 0,
        splitToggleCount: document.querySelectorAll('[data-act="export-preset-toggle"]').length,
      };
    });
    step.activePill.pillDuringCrop = pillDuringCrop;
    step.activePill.lockedTier = lockedTier;

    // Export Preset A on phone via 1-tap 存到相册 -> share
    await page.locator('.editor .toolbar [data-act="export"]').click();
    await waitPhase(page, ['ready'], 120_000);
    let shareCalls = await page.evaluate(() => window.__shareLog.calls.length);
    await page.locator('.pdock [data-act="share"]').click();
    await page.waitForFunction((k) => window.__shareLog.calls.length > k, shareCalls, { timeout: 30_000 });
    const sharedA = await sharedFiles(page, manifest.outDir, 'ph-presetA-');
    await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 }).catch(() => {});

    // Tap stage pill directly -> opens 导出选项 -> pick 朋友圈 · 原比例 · 无边框 -> export via sheet
    await page.locator('[data-act="export-preset-pill"]').click();
    await page.waitForSelector('.ms.export [data-role="export-preset-section"]', { timeout: 10_000 });
    await page.locator('.ms.export [data-preset-id="builtin:moments-orig-none"]').click();
    await frames(page, 2);
    await page.locator('.ms.export .go').click();
    await waitPhase(page, ['ready'], 120_000);
    shareCalls = await page.evaluate(() => window.__shareLog.calls.length);
    await page.locator('.pdock [data-act="share"]').click();
    await page.waitForFunction((k) => window.__shareLog.calls.length > k, shareCalls, { timeout: 30_000 });
    const sharedAll = await sharedFiles(page, manifest.outDir, 'ph-presetB-');
    await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 }).catch(() => {});

    step.exports = {
      fileA: sharedA[0]?.files?.[0]?.name ? `ph-presetA-${sharedA[0].files[0].name}` : null,
      fileB: sharedAll[1]?.files?.[0]?.name ? `ph-presetB-${sharedAll[1].files[0].name}` : null,
    };

    // Create custom preset inside 导出选项 -> verify stage pill updates -> delete active -> pill disappears
    await page.locator('[data-act="export-preset-pill"]').click();
    await page.waitForSelector('.ms.export [data-role="export-preset-section"]', { timeout: 10_000 });
    await page.locator('.ms.export [data-act="preset-save-current"]').click();
    await page.waitForSelector('.ms.ep-dialog[data-state="preset-create"]', { timeout: 10_000 });
    await page.locator('.ms.ep-dialog input.ep-name-input').fill('手机样式');
    await page.locator('.ms.ep-dialog [data-act="preset-dialog-save"]').click();
    await page.waitForFunction(() => !document.querySelector('.ms.ep-dialog'), null, { timeout: 10_000 });
    await frames(page, 2);

    const pillAfterCreate = (await page.locator('[data-act="export-preset-pill"]').innerText()).trim();
    await page.locator('.ms.export [data-act="preset-delete"]').click();
    await page.waitForSelector('.dlg.ep-confirm-dlg[data-state="preset-delete"]', { timeout: 10_000 });
    await page.locator('.dlg.ep-confirm-dlg [data-act="preset-delete-confirm"]').click();
    await page.waitForFunction(() => !document.querySelector('.dlg.ep-confirm-dlg'), null, { timeout: 10_000 });
    await frames(page, 2);
    await page.locator('.ms.export .row .nb').click();
    await page.waitForFunction(() => !document.querySelector('.ms.export'), null, { timeout: 10_000 });
    await frames(page, 2);

    step.customPhone = {
      pillAfterCreate,
      pillGoneAfterDelete: (await page.locator('[data-act="export-preset-pill"]').count()) === 0,
      activeStorageAfterDelete: await page.evaluate(() => localStorage.getItem('gxr.mobile.export_preset_active')),
    };
  } finally {
    await ctx.close();
  }
}

const browser = await launchPinnedChromium({ args: GPU_ARGS });
try {
  await runComputer(browser);
  await runPhone(browser);
} catch (err) {
  out.error = redact(err?.stack || err?.message || String(err));
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  writeFileSync(manifest.out, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
}
