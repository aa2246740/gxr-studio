#!/usr/bin/env node
// 跨平台桌面浏览器原生 E2E 冒烟脚本（重点用于 Windows Chrome / Edge 实机回归，不伪造 maxTouchPoints）。
// 用法：node scripts/win_browser_smoke.mjs [--browser chrome|edge|both] [--dist mobile/dist] [--viewport 1407x882] [--out report.json]

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const FORBIDDEN_PORTS = new Set([60887, 18772, 18801, 18802, 18803, 5290]);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.png': 'image/png',
};

function parseArgs(argv) {
  const opts = { browser: 'both', dist: path.join(ROOT, 'mobile', 'dist'), viewport: '1407x882', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--browser' && argv[i + 1]) opts.browser = argv[++i];
    else if (a === '--dist' && argv[i + 1]) opts.dist = path.resolve(argv[++i]);
    else if (a === '--viewport' && argv[i + 1]) opts.viewport = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
  }
  const [w, h] = opts.viewport.split('x').map((n) => Number.parseInt(n, 10));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 320 || h < 240) {
    throw new Error(`无效 viewport：${opts.viewport}`);
  }
  return { ...opts, width: w, height: h };
}

async function loadChromium() {
  const pwCore = process.env.GXR_PW_CORE;
  if (pwCore) {
    const entry = fs.existsSync(path.join(pwCore, 'index.mjs')) ? path.join(pwCore, 'index.mjs') : path.join(pwCore, 'index.js');
    const mod = await import(pathToFileURL(entry).href);
    return mod.chromium ?? mod.default?.chromium;
  }
  const mod = await import('playwright-core');
  return mod.chromium ?? mod.default?.chromium;
}

function resolveBrowsers(mode) {
  const win = process.platform === 'win32';
  const chromeCandidates = [
    process.env.GXR_CHROME_EXE,
    process.env.GXR_CHROME,
    ...(win
      ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe']
      : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome']),
  ].filter(Boolean);
  const edgeCandidates = [
    process.env.GXR_EDGE_EXE,
    ...(win
      ? ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']
      : ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']),
  ].filter(Boolean);
  const pick = (list) => list.find((p) => fs.existsSync(p)) || null;
  const targets = [];
  if (mode === 'chrome' || mode === 'both') {
    const exe = pick(chromeCandidates);
    if (exe) targets.push({ name: 'chrome', executablePath: exe });
  }
  if (mode === 'edge' || mode === 'both') {
    const exe = pick(edgeCandidates);
    if (exe) targets.push({ name: 'edge', executablePath: exe });
  }
  if (!targets.length) throw new Error(`未找到可执行浏览器（mode=${mode}），请设置 GXR_CHROME_EXE / GXR_EDGE_EXE`);
  return targets;
}

function startStaticServer(distDir) {
  const root = fs.realpathSync(path.resolve(distDir));
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const server = http.createServer((req, res) => {
    let clean;
    try {
      clean = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      res.statusCode = 400;
      res.end('bad request');
      return;
    }
    const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
    const candidate = path.resolve(root, rel);
    let real;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    if (!real.startsWith(prefix) || !fs.statSync(real).isFile()) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('Content-Type', MIME[path.extname(real).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(fs.readFileSync(real));
  });
  return new Promise((resolve, reject) => {
    const listen = () =>
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') return reject(new Error('invalid address'));
        if (FORBIDDEN_PORTS.has(addr.port)) return server.close(listen);
        resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((done) => server.close(done)) });
      });
    server.on('error', reject);
    listen();
  });
}

/** 给基准 JPEG 注入最小 EXIF APP1 DateTimeOriginal（ASCII YYYY:MM:DD HH:MM:SS\0）。 */
function injectExifDate(jpegBytes, dateStr) {
  if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) throw new Error('not a JPEG');
  const ascii = Buffer.from(`${dateStr}\0`, 'ascii'); // 20 bytes
  const tiff = Buffer.alloc(8 + 2 + 12 + 4 + 2 + 12 + 4 + ascii.length);
  tiff.write('MM', 0, 'ascii');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  // IFD0: 1 entry (ExifIFDPointer 0x8769)
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x8769, 10);
  tiff.writeUInt16BE(4, 12);
  tiff.writeUInt32BE(1, 14);
  const exifOff = 8 + 2 + 12 + 4;
  tiff.writeUInt32BE(exifOff, 18);
  tiff.writeUInt32BE(0, 22);
  // ExifIFD: 1 entry (DateTimeOriginal 0x9003)
  tiff.writeUInt16BE(1, exifOff);
  tiff.writeUInt16BE(0x9003, exifOff + 2);
  tiff.writeUInt16BE(2, exifOff + 4);
  tiff.writeUInt32BE(ascii.length, exifOff + 6);
  const strOff = exifOff + 2 + 12 + 4;
  tiff.writeUInt32BE(strOff, exifOff + 10);
  tiff.writeUInt32BE(0, exifOff + 14);
  ascii.copy(tiff, strOff);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  payload.copy(app1, 4);
  return Buffer.concat([jpegBytes.subarray(0, 2), app1, jpegBytes.subarray(2)]);
}

async function generateFixtures(page, dir) {
  const b64List = await page.evaluate(async () => {
    const out = [];
    for (let i = 0; i < 2; i += 1) {
      const c = document.createElement('canvas');
      c.width = 1600;
      c.height = 1066;
      const ctx = c.getContext('2d');
      ctx.fillStyle = i === 0 ? '#2b4a6f' : '#6f3e2b';
      ctx.fillRect(0, 0, 1600, 1066);
      ctx.fillStyle = i === 0 ? '#e5b869' : '#69c9a8';
      ctx.fillRect(180 + i * 160, 160, 620, 520);
      ctx.fillStyle = '#182026';
      ctx.beginPath();
      ctx.arc(1120 - i * 140, 540, 240, 0, Math.PI * 2);
      ctx.fill();
      const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let k = 0; k < buf.length; k += 0x8000) bin += String.fromCharCode(...buf.subarray(k, k + 0x8000));
      out.push(btoa(bin));
    }
    return out;
  });
  const dates = ['2026:12:04 10:00:00', '2026:12:04 10:00:30'];
  const files = [];
  for (let i = 0; i < 2; i += 1) {
    const raw = Buffer.from(b64List[i], 'base64');
    const stamped = injectExifDate(raw, dates[i]);
    const file = path.join(dir, `R000900${i + 1}.JPG`);
    fs.writeFileSync(file, stamped);
    files.push(file);
  }
  return files;
}

async function inspectJpeg(page, filePath) {
  const b64 = fs.readFileSync(filePath).toString('base64');
  return page.evaluate(async (encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const corners = [
      [2, 2],
      [bmp.width - 3, 2],
      [2, bmp.height - 3],
      [bmp.width - 3, bmp.height - 3],
    ].map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3)));
    const allWhiteCorners = corners.every(([r, g, b]) => r >= 248 && g >= 248 && b >= 248);
    const res = { width: bmp.width, height: bmp.height, bytes: bytes.length, allWhiteCorners, corners };
    bmp.close();
    return res;
  }, b64);
}

async function runOne(chromium, target, baseUrl, width, height, full) {
  const args = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'];
  if (process.platform === 'darwin') args.push('--use-angle=metal');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gxr-smoke-${target.name}-`));
  const browser = await chromium.launch({ executablePath: target.executablePath, headless: true, args });
  const pageErrors = [];
  const consoleErrors = [];
  const badHttp = [];
  try {
    const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true });
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (resp) => {
      if (resp.status() >= 400) badHttp.push({ status: resp.status(), url: new URL(resp.url()).pathname });
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('.app[data-core="1"]', { timeout: 30000 });

    const envInfo = await page.evaluate(async () => {
      let gpu = null;
      if (navigator.gpu) {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) {
          const info = adapter.info || {};
          gpu = { vendor: info.vendor || '', architecture: info.architecture || '', description: info.description || '', isFallbackAdapter: Boolean(adapter.isFallbackAdapter) };
        }
      }
      const verResp = await fetch('/version.json');
      const versionJson = verResp.ok ? await verResp.json() : null;
      const favResp = await fetch('/favicon.ico', { method: 'HEAD' });
      return {
        platform: navigator.platform,
        maxTouchPoints: navigator.maxTouchPoints,
        pointerFine: matchMedia('(pointer: fine)').matches,
        gpu,
        versionJson,
        faviconStatus: favResp.status,
        bodyText: document.body.innerText,
      };
    });

    for (const needle of ['选照片，换配方，导出', '这台电脑', '选文件夹']) {
      if (!envInfo.bodyText.includes(needle)) throw new Error(`${target.name}: 首页缺少电脑端文案「${needle}」`);
    }

    const fixtures = await generateFixtures(page, tmpDir);
    await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(fixtures);
    await page.waitForSelector('.app[data-screen="grid"]', { timeout: 30000 });
    await page.locator('.gscroll .cell').first().waitFor({ timeout: 30000 });
    const tileCount = await page.locator('.gscroll .cell').count();
    if (tileCount < 2) throw new Error(`${target.name}: 预期 2 张缩略图，实际 ${tileCount}`);

    await page.locator('.gscroll .cell').first().click();
    await page.waitForSelector('.app[data-screen="editor"][data-frame="1"]', { timeout: 45000 });

    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    const redoKey = process.platform === 'darwin' ? 'Shift+Meta+KeyZ' : 'Control+KeyY';

    // 右键松键菜单稳定性（Windows 核心回归）
    const stageBox = await page.locator('.pv, .stage, canvas').first().boundingBox();
    if (!stageBox) throw new Error(`${target.name}: 找不到舞台画布`);
    const rx = Math.round(stageBox.x + stageBox.width / 2);
    const ry = Math.round(stageBox.y + stageBox.height / 2);
    await page.mouse.move(rx, ry);
    await page.mouse.click(rx, ry, { button: 'right' });
    await page.waitForSelector('[data-stage-menu="1"]', { timeout: 5000 });
    await page.waitForTimeout(350);
    const menuStillOpen = await page.locator('[data-stage-menu="1"]').isVisible();
    if (!menuStillOpen) throw new Error(`${target.name}: 右键菜单在 350ms 内自动关闭`);
    await page.keyboard.press('Escape');

    // 曝光滑块 + Undo / Redo
    const expSlider = page.locator('input[type="range"][data-key="exposure_ev"], input[type="range"]').first();
    await expSlider.evaluate((el) => {
      el.value = '1.4';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const v1 = await expSlider.inputValue();
    await page.keyboard.press(`${mod}+KeyZ`);
    const vUndo = await expSlider.inputValue();
    await page.keyboard.press(redoKey);
    const vRedo = await expSlider.inputValue();
    if (Number(vUndo) !== 0 || Math.abs(Number(vRedo) - Number(v1)) > 0.05) {
      throw new Error(`${target.name}: 撤销/重做异常 (${v1} -> ${vUndo} -> ${vRedo})`);
    }

    const extra = {};
    if (full) {
      // F 进入全屏 + 单次 Esc 退出并留在编辑器
      await page.keyboard.press('KeyF');
      await page.waitForTimeout(120);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(120);
      const screenAfterEsc = await page.locator('.app').getAttribute('data-screen');
      if (screenAfterEsc !== 'editor') throw new Error(`${target.name}: 全屏 Esc 误退回 ${screenAfterEsc}`);

      // 按住 \ 对比
      await page.keyboard.down('Backslash');
      await page.waitForTimeout(100);
      await page.keyboard.up('Backslash');

      // 复制 + 切到第 2 张 + 同上一张 + 粘贴
      await page.keyboard.press(`${mod}+KeyC`);
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(250);
      const hasSameAsPrev = await page.getByText('同上一张').isVisible().catch(() => false);
      await page.keyboard.press(`${mod}+KeyV`);
      await page.waitForTimeout(150);
      const vPasted = await expSlider.inputValue();
      if (Math.abs(Number(vPasted) - Number(v1)) > 0.05) {
        throw new Error(`${target.name}: 粘贴曝光失败（${vPasted} vs ${v1}）`);
      }

      // 配方墙打开与关闭
      const wallBtn = page.locator('[data-act="recipe-wall"]');
      if (await wallBtn.isVisible().catch(() => false)) {
        await wallBtn.click();
        await page.waitForSelector('[aria-label="配方墙"]', { timeout: 5000 });
        await page.keyboard.press('Escape');
        extra.recipeWall = 'ok';
      }

      // 宽屏 10 滑块区无横向溢出
      extra.adjustOverflow = await page.evaluate(() => {
        const panel = document.querySelector('.panel, .ed-panel, aside');
        return panel ? panel.scrollWidth - panel.clientWidth : 0;
      });
      extra.sameAsPrevVisible = hasSameAsPrev;
    }

    // 真实导出下载：小红书 3:4 白边 + 切换朋友圈无边
    const splitToggle = page.locator('button[aria-haspopup="menu"], [data-act="export-preset-menu"]').first();
    await splitToggle.click();
    await page.getByText('小红书 · 3:4 · 白边').click();
    await page.locator('button.save-btn[data-act="export"]').click();
    const dlBtn = page.locator('button', { hasText: /下载/ }).first();
    await dlBtn.waitFor({ state: 'visible', timeout: 60000 });
    const [dl1] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), dlBtn.click()]);
    const dl1Path = path.join(tmpDir, 'xhs.jpg');
    await dl1.saveAs(dl1Path);
    const xhs = await inspectJpeg(page, dl1Path);
    if (!xhs.allWhiteCorners || xhs.height <= xhs.width) {
      throw new Error(`${target.name}: 小红书 3:4 白边导出异常 ${JSON.stringify(xhs)}`);
    }

    let moments = null;
    if (full) {
      await splitToggle.click();
      await page.getByText('朋友圈 · 原比例 · 无边框').click();
      await page.waitForTimeout(150);
      await page.locator('button.save-btn[data-act="export"]').click();
      await dlBtn.waitFor({ state: 'visible', timeout: 60000 });
      const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), dlBtn.click()]);
      const dl2Path = path.join(tmpDir, 'moments.jpg');
      await dl2.saveAs(dl2Path);
      moments = await inspectJpeg(page, dl2Path);
      if (moments.allWhiteCorners || moments.width <= moments.height) {
        throw new Error(`${target.name}: 朋友圈无边框导出异常 ${JSON.stringify(moments)}`);
      }
    }

    if (pageErrors.length || consoleErrors.length || badHttp.length) {
      throw new Error(
        `${target.name}: 运行时错误 pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)} badHttp=${JSON.stringify(badHttp)}`,
      );
    }

    return {
      browser: target.name,
      version: browser.version(),
      viewport: `${width}x${height}`,
      platform: envInfo.platform,
      maxTouchPoints: envInfo.maxTouchPoints,
      pointerFine: envInfo.pointerFine,
      gpu: envInfo.gpu,
      versionJson: envInfo.versionJson,
      faviconStatus: envInfo.faviconStatus,
      rightClickStable: menuStillOpen,
      history: { v1, vUndo, vRedo },
      xhs,
      moments,
      ...extra,
      pageErrors: 0,
      consoleErrors: 0,
      badHttp: 0,
    };
  } finally {
    await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(path.join(opts.dist, 'index.html'))) {
    throw new Error(`找不到 ${path.join(opts.dist, 'index.html')}，请先运行 pnpm -C mobile run build`);
  }
  const chromium = await loadChromium();
  const targets = resolveBrowsers(opts.browser);
  const server = await startStaticServer(opts.dist);
  const results = [];
  try {
    for (let i = 0; i < targets.length; i += 1) {
      results.push(await runOne(chromium, targets[i], server.url, opts.width, opts.height, i === 0));
    }
  } finally {
    await server.close();
  }
  const payload = JSON.stringify({ ok: true, results }, null, 2);
  if (opts.out) fs.writeFileSync(opts.out, `${payload}\n`, 'utf8');
  console.log(payload);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
