// 边框细节与时间戳偏好跨照片/跨刷新记忆 + 网格非阻塞编辑草稿一键恢复/忽略/清空的真实 WebGPU 浏览器回归驱动。
// 隐私：只使用临时合成 JPG，stdout 仅输出一行脱敏 JSON。

import { readFileSync } from 'node:fs';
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

async function importPhotos(page, files) {
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(files);
  await page.waitForFunction(
    (n) => {
      const sub = document.querySelector('.nav small');
      return sub && !sub.textContent.includes('正在读取') && document.querySelectorAll('.gscroll .cell canvas').length >= n;
    },
    files.length,
    { timeout: 60_000 },
  );
}

async function openMoreTool(page, key) {
  const tile = page.locator(`[data-more="${key}"]`).filter({ visible: true }).first();
  if (!(await tile.isVisible().catch(() => false))) {
    const back = page.locator('[data-act="more-back"]').filter({ visible: true }).first();
    if (await back.isVisible().catch(() => false)) await back.click();
    else await page.locator('.editor .toolbar [data-tool="more"]').filter({ visible: true }).first().click();
  }
  await tile.waitFor({ state: 'visible', timeout: 10_000 });
  await tile.click();
}

async function setExposure(page, val) {
  await page.locator('.editor .toolbar .tbtn[data-tool="adjust"]').first().click();
  const slider = page.locator('.editor .panel.adjust input[data-key="exposure_ev"]').first();
  await slider.waitFor({ state: 'visible', timeout: 15_000 });
  await slider.evaluate((input, v) => {
    input.value = String(v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, val);
}

async function avgLum(page, index) {
  return page.evaluate((idx) => {
    const cv = document.querySelectorAll('.gscroll .cell canvas')[idx];
    if (!cv || cv.width <= 0 || cv.height <= 0) return null;
    const ctx = cv.getContext('2d');
    if (!ctx) return null;
    const d = ctx.getImageData(Math.floor(cv.width / 2), Math.floor(cv.height / 2), 1, 1).data;
    return Math.round((d[0] + d[1] + d[2]) / 3);
  }, index);
}

const out = { ok: false, error: null, pageErrors: [], facts: {} };
const browser = await launchPinnedChromium({ headless: true, args: GPU_ARGS });

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.pageErrors.push(e.message));
  page.on('dialog', (d) => d.accept().catch(() => {}));

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await waitBoot(page);
  await page.evaluate(() => localStorage.clear());
  await importPhotos(page, manifest.photos);
  const baseLum0 = await avgLum(page, 0);

  // 1. 照片 0：调曝光 +1.5，加 gallery 边框并改黑色/宽边/1:1，开时间戳并改白色/左下
  await page.locator('.gscroll .cell').nth(0).click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  await page.waitForFunction(() => document.querySelector('.app')?.dataset.gpu === '1', null, { timeout: 30_000 });
  out.facts.gpu = await page.evaluate(() => document.querySelector('.app')?.dataset.gpu ?? '0');

  await setExposure(page, 1.5);
  await openMoreTool(page, 'frame');
  await page.locator('.panel.frame .rc[data-style="gallery"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[0]?.border?.style === 'gallery', null, { timeout: 10_000 });
  const ipadOpts = page.locator('[data-act="frame-opts-ipad"]');
  if (await ipadOpts.isVisible().catch(() => false)) await ipadOpts.click();
  else await page.locator('.editor .band-frame-hd [data-act="frame-opts"]').filter({ visible: true }).first().click();
  await page.locator('.panel.frame button[data-color="black"]').filter({ visible: true }).first().click();
  await page.locator('.panel.frame button[data-weight="thick"]').filter({ visible: true }).first().click();
  await page.locator('.panel.frame [data-act="frame-more"]').filter({ visible: true }).first().click();
  await page.waitForSelector('.ms.frame-more-sheet', { timeout: 10_000 });
  await page.locator('.ms.frame-more-sheet select[aria-label="成品比例"]').selectOption('1:1');
  await page.locator('.ms.frame-more-sheet .hd button:has-text("完成")').click();

  await openMoreTool(page, 'stamp');
  await page.locator('.stamp-band button[data-color="white"]').first().click();
  await page.locator('.stamp-band button[data-corner="bl"]').first().click();
  await page.waitForFunction(
    () => {
      const e = window.__gxrEdits?.()[0];
      return e?.border?.color === 'black' && e?.border?.weight === 'thick' && e?.border?.output_ratio === '1:1'
        && e?.stamp?.enabled === true && e?.stamp?.color === 'white' && e?.stamp?.corner === 'bl';
    },
    null,
    { timeout: 10_000 },
  );

  // 2. 切到照片 1（未改过）：点 gallery 应自动继承 黑色/宽边/1:1；拨开时间戳开关应自动继承 白色/左下
  await page.locator('.screen.editor .nav .nav-back').click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  await page.locator('.gscroll .cell').nth(1).click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  await openMoreTool(page, 'frame');
  await page.locator('.panel.frame .rc[data-style="gallery"]').click();
  await openMoreTool(page, 'stamp');
  await page.locator('.stamp-band input[type="checkbox"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[1]?.stamp?.enabled === true, null, { timeout: 10_000 });
  out.facts.p1Inherited = await page.evaluate(() => {
    const e = window.__gxrEdits()[1];
    return {
      color: e.border.color,
      weight: e.border.weight,
      ratio: e.border.output_ratio,
      stampColor: e.stamp.color,
      stampCorner: e.stamp.corner,
    };
  });

  // 3. 切到照片 2（未改过）：点 slide_mount 应保留默认 cream，不被常规 black 污染
  await page.locator('.screen.editor .nav .nav-back').click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  await page.locator('.gscroll .cell').nth(2).click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  await openMoreTool(page, 'frame');
  await page.locator('.panel.frame .rc[data-style="slide_mount"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[2]?.border?.style === 'slide_mount', null, { timeout: 10_000 });
  out.facts.p2SlideColor = await page.evaluate(() => window.__gxrEdits()[2].border.color);
  out.facts.p2SlideRatio = await page.evaluate(() => window.__gxrEdits()[2].border.output_ratio);

  // 返回网格后核对 localStorage 草稿不含明文文件名
  await page.locator('.screen.editor .nav .nav-back').click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  out.facts.rawContainsStem = await page.evaluate(() => {
    const raw = localStorage.getItem('gxr.mobile.edit_drafts_v1') || '';
    return raw.length > 10 ? raw.toLowerCase().includes('r0009401') : null;
  });

  // 4. 首次意外刷新并重选同一批 JPG：照片保持未编辑，底部出现非阻塞恢复条
  await page.evaluate(() => { window.onbeforeunload = null; });
  await page.reload();
  await waitBoot(page);
  await importPhotos(page, manifest.photos);
  await page.waitForSelector('[data-state="draft-restore"]', { timeout: 10_000 });
  out.facts.beforeRestore = await page.evaluate(() => ({
    barText: document.querySelector('[data-state="draft-restore"] b')?.textContent?.trim() ?? '',
    p0Rev: window.__gxrEdits()[0].rev,
    p0Exp: window.__gxrEdits()[0].knobs.exposure_ev,
  }));

  // 5. 未点恢复再次刷新并重选：旧草稿不得被误删
  await page.evaluate(() => { window.onbeforeunload = null; });
  await page.reload();
  await waitBoot(page);
  await importPhotos(page, manifest.photos);
  await page.waitForSelector('[data-state="draft-restore"]', { timeout: 10_000 });
  out.facts.secondReloadCount = await page.evaluate(() => document.querySelector('[data-state="draft-restore"]')?.dataset.count ?? '');

  // 6. 点击「恢复」：恢复 3 张照片的参数，弹出 toast，且 WebGPU 成片缩略图自动变亮
  await page.locator('[data-act="restore-drafts"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[0]?.knobs?.exposure_ev === 1.5, null, { timeout: 10_000 });
  out.facts.afterRestore = await page.evaluate(() => {
    const e0 = window.__gxrEdits()[0];
    return {
      toast: document.querySelector('.ftoast')?.textContent?.trim() ?? '',
      barGone: !document.querySelector('[data-state="draft-restore"]'),
      exp: e0.knobs.exposure_ev,
      border: { style: e0.border.style, color: e0.border.color, weight: e0.border.weight, ratio: e0.border.output_ratio },
      stamp: { enabled: e0.stamp.enabled, color: e0.stamp.color, corner: e0.stamp.corner },
      p2Style: window.__gxrEdits()[2].border.style,
    };
  });
  await page.waitForFunction(
    () => document.querySelectorAll('.gscroll .cell')[0]?.dataset.editedThumb === '1',
    null,
    { timeout: 20_000 },
  );
  out.facts.restoredLumDelta = (await avgLum(page, 0)) - baseLum0;

  // 7. 刷新后点「忽略」：清掉草稿，再刷新不再出现恢复条
  await page.evaluate(() => { window.onbeforeunload = null; });
  await page.reload();
  await waitBoot(page);
  await importPhotos(page, manifest.photos);
  await page.waitForSelector('[data-state="draft-restore"]', { timeout: 10_000 });
  await page.locator('[data-act="dismiss-drafts"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-state="draft-restore"]'), null, { timeout: 5_000 });
  await page.evaluate(() => { window.onbeforeunload = null; });
  await page.reload();
  await waitBoot(page);
  await importPhotos(page, manifest.photos);
  out.facts.barAfterDismiss = await page.locator('[data-state="draft-restore"]').count();

  // 8. 刷新后边框与时间戳偏好依然保留；再编辑后点「清空照片，重新选」应彻底删除草稿
  await page.locator('.gscroll .cell').nth(0).click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  await setExposure(page, 0.9);
  await openMoreTool(page, 'frame');
  await page.locator('.panel.frame .rc[data-style="gallery"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[0]?.border?.style === 'gallery', null, { timeout: 10_000 });
  out.facts.prefAfterReload = await page.evaluate(() => ({
    color: window.__gxrEdits()[0].border.color,
    weight: window.__gxrEdits()[0].border.weight,
    ratio: window.__gxrEdits()[0].border.output_ratio,
  }));
  await page.locator('.screen.editor .nav .nav-back').click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  await page.locator('.nav .nb.plain[aria-label="更多"]').click();
  await page.locator('.ms .lrow', { hasText: '清空照片，重新选' }).click();
  await page.locator('.dlg[data-state="confirm-clear"] [data-act="clear-confirm"]').click();
  await page.waitForSelector('[data-screen="start"]', { timeout: 15_000 });
  await page.reload();
  await waitBoot(page);
  await importPhotos(page, manifest.photos);
  out.facts.barAfterClear = await page.locator('[data-state="draft-restore"]').count();

  await ctx.close();
  out.ok = true;
} catch (err) {
  out.error = String(err?.stack || err?.message || err);
} finally {
  await browser.close();
}
console.log(JSON.stringify(out));
process.exit(out.ok ? 0 : 1);
