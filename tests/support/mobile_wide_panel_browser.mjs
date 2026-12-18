// ux-final-editor 第 5 项：电脑（有悬停、指针精确）上宽 >= 1440 时右边面板约 512、旋钮两列，MacBook 那几种窗口里
// 9 个旋钮和「全部重置」都不用滚；3:2 照片比原来的面板宽度（392，矮的 11" 那一档 360）最多窄 4 px。
// 生产 mobile/dist、Chromium Metal、默认校准。只量盒子，输出脱敏 JSON（没有照片名、拍摄时间或 EXIF）。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [runtimePath, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtimePath).href);
verifyPinnedRuntime();

const FORBIDDEN_PORTS = new Set([60887, 18772, 18801, 18802, 18803, 5290]);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.zip': 'application/zip', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };
const METAL_ARGS =
  process.platform === 'darwin'
    ? ['--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=metal']
    : ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];
const redact = (text) => String(text).replace(/\/(?:Volumes|Users|private|var|tmp)\/\S+/g, '[path]').slice(0, 600);

function startServer(rootDir) {
  const root = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    const clean = decodeURIComponent((req.url || '/').split('?')[0]);
    const full = path.resolve(root, clean === '/' ? 'index.html' : clean.replace(/^\/+/, ''));
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('Content-Type', MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(fs.readFileSync(full));
  });
  return new Promise((resolve, reject) => {
    const listen = () =>
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        if (FORBIDDEN_PORTS.has(port)) return server.close(listen);
        resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((done) => server.close(done)) });
      });
    server.on('error', reject);
    listen();
  });
}

const settle = (page, ms = 150) => page.evaluate((wait) => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, wait)))), ms);

/** 照片画在舞台上的宽高（显卡画布按照片比例摆，没有显卡时是相机 JPG）。 */
const photoBox = (page) => page.evaluate(() => {
  const vis = (n) => n && !n.hidden && n.getClientRects().length > 0;
  const c = [...document.querySelectorAll('.editor .pv canvas.gpu, .editor .pv canvas.still')].find(vis);
  const r = c?.getBoundingClientRect();
  return r ? { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 } : null;
});

/** 面板里看得见的：整行都在面板滚动区里面的旋钮有几个、某个按钮整个露出来没有。 */
const panelFit = (page, sel) => page.evaluate((want) => {
  const body = document.querySelector('.editor .band-body');
  const b = body.getBoundingClientRect();
  const inside = (n) => {
    const r = n.getBoundingClientRect();
    return r.height > 0 && r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5 && r.left >= b.left - 0.5 && r.right <= b.right + 0.5;
  };
  const rows = [...document.querySelectorAll('.editor .panel.recipe .krow')].filter((n) => n.getClientRects().length > 0);
  const target = want ? document.querySelector(want) : null;
  const targetInView = target ? inside(target) : null;
  let targetAfterScroll = targetInView;
  if (target && !targetInView && body.scrollHeight > body.clientHeight + 1) {
    const prevTop = body.scrollTop;
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    targetAfterScroll = inside(target);
    body.scrollTop = prevTop;
  }
  return {
    knobs: rows.length,
    knobsVisible: rows.filter(inside).length,
    target: targetInView,
    targetAfterScroll,
    scroll: body.scrollHeight > body.clientHeight + 1,
    histH: Math.round(document.querySelector('.editor .ipad-hist-slot .hist')?.getBoundingClientRect().height ?? 0),
    columns: getComputedStyle(document.querySelector('.editor .panel.recipe .knobs') ?? document.body).gridTemplateColumns.split(' ').length,
  };
}, sel);

async function caseRow(browser, url, [width, height]) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: false, isMobile: false, locale: 'zh-CN' });
  await ctx.addInitScript(() => localStorage.setItem('gxr.mobile.recipe_help_seen', '1'));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(redact(err.message)));
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('.app[data-screen="start"][data-core="1"]').waitFor({ timeout: 60_000 });
    await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.files);
    await page.waitForFunction(
      () =>
        (document.querySelector('.app')?.dataset.screen === 'editor' && Boolean(document.querySelector('.editor')?.dataset.photo)) ||
        (document.querySelector('.app')?.dataset.screen === 'grid' &&
          !document.querySelector('.nav small')?.textContent?.includes('正在读取') &&
          document.querySelectorAll('.gscroll .cell').length >= 1),
      null,
      { timeout: 120_000 },
    );
    await page.evaluate(() => {
      if (document.querySelector('.app')?.dataset.screen !== 'editor') {
        document.querySelector('.gscroll .cell')?.click();
      }
    });
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.screen === 'editor' && Boolean(document.querySelector('.editor')?.dataset.photo), null, { timeout: 60_000 });
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.settled && document.querySelector('.app').dataset.settled !== '0', null, { timeout: 60_000 });
    await page.waitForFunction(() => document.querySelector('.editor .strip[data-recipes]')?.dataset.state === 'calibrated', null, { timeout: 120_000 });
    const panelW = await page.evaluate(() => Math.round(document.querySelector('.editor > .band').getBoundingClientRect().width));
    const size = await page.evaluate(() => document.querySelector('.app')?.dataset.ipadSize ?? '');
    // 一张彩色配方（9 个旋钮），再看「配方参数」那一页。
    await page.locator('.editor .ipad-strip-host .rc[data-card="builtin:1"]').click();
    await page.locator('.editor .toolbar .tbtn[data-tool="recipe"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.editor .panel.recipe .krow').length === 9, null, { timeout: 30_000 });
    await settle(page, 400);
    const recipe = await panelFit(page, '.editor [data-act="recipe-sheet"]');
    // 窄一点的窗口：旋钮一行多高、面板能滚时底边淡出、滚到底就不淡了。
    recipe.rowH = await page.evaluate(() => Math.round(document.querySelector('.editor .panel.recipe .krow').getBoundingClientRect().height));
    recipe.fade = await page.evaluate(() => document.querySelector('.editor .band-body')?.dataset.fade ?? '');
    recipe.mask = await page.evaluate(() => getComputedStyle(document.querySelector('.editor .band-body')).maskImage || getComputedStyle(document.querySelector('.editor .band-body')).webkitMaskImage || '');
    recipe.fadeAtEnd = await page.evaluate(async () => {
      const b = document.querySelector('.editor .band-body');
      b.scrollTop = b.scrollHeight;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const at = b.dataset.fade ?? '';
      b.scrollTop = 0;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return at;
    });
    await page.locator('.editor .toolbar .tbtn[data-tool="adjust"]').click();
    await settle(page, 300);
    const adjust = await panelFit(page, '.editor [data-act="adjust-reset-all"]');
    // 复审 P2：停在「调整」时配方状态在面板顶上那一行，和「?」、直方图键排得下（不溢出、字不被截）。
    adjust.status = await page.evaluate(() => {
      const btn = document.querySelector('.editor .band > .ipad-hist-area > .phead [data-act="recipe-status"]');
      const head = btn?.closest('.phead');
      const t = btn?.querySelector('.status-text');
      return btn ? { text: btn.textContent, visible: btn.getClientRects().length > 0, rowFits: head.scrollWidth <= head.clientWidth + 1, textFits: t.scrollWidth <= t.clientWidth + 1, w: Math.round(btn.getBoundingClientRect().width) } : null;
    });
    const after = await photoBox(page);
    if (manifest.shotsDir && width === 1512 && height === 982) {
      await page.locator('.editor .toolbar .tbtn[data-tool="recipe"]').click();
      await settle(page, 600);
      await page.screenshot({ path: path.join(manifest.shotsDir, 'after-computer-1512x982-wide-panel.png'), mask: [page.locator('.ipad-filmstrip .fgh'), page.locator('.editor .nav small')] });
      await page.locator('.editor .toolbar .tbtn[data-tool="adjust"]').click();
      await settle(page, 300);
    }
    // 原来的面板宽度（13" 392、11" 360）：同一页里把面板那一列钉回去，再量一次照片。
    const old = size === '11' ? 360 : 392;
    await page.addStyleTag({ content: `.app[data-layout="ipad-landscape"] .screen.editor { grid-template-columns: minmax(0, 1fr) ${old}px !important; }` });
    await settle(page, 600);
    const before = await photoBox(page);
    return { size: `${width}x${height}`, layout: await page.evaluate(() => document.querySelector('.app')?.dataset.layout), ipadSize: size, panelW, recipe, adjust, photo: { before, after }, oldPanel: old, errors };
  } finally {
    await ctx.close();
  }
}

const report = { rows: [] };
const server = await startServer(manifest.distDir);
const browser = await launchPinnedChromium({ args: METAL_ARGS });
try {
  for (const size of manifest.cases) {
    try {
      report.rows.push(await caseRow(browser, server.url, size));
    } catch (err) {
      report.rows.push({ size: size.join('x'), error: redact(err?.message ?? err) });
    }
  }
} finally {
  await browser.close();
  await server.close();
}
fs.writeFileSync(manifest.out, JSON.stringify(report));
