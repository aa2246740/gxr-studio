// 生产包手动对照：node ...mjs <runtime.mjs> <合成 JPG 目录> <基线 dist> <候选 dist>。
// 每一对轮换先后顺序，每轮单独的浏览器上下文。只记录耗时，不用墙钟速度做断言。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startServer } from './mobile_dist_server.mjs';

const [runtime, fixtures, before, after] = process.argv.slice(2);
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

function prepare({ jpeg, index, count, mode }) {
  const bytes = Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0));
  const files = new DataTransfer();
  const base = new Date(2026, 4, 6, 13).getTime();
  const pad = (x) => String(x).padStart(2, '0');
  for (let i = 0; i < count; i++) {
    const t = i * 3;
    const date = `2026:05:06 13:${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
    bytes.set(new TextEncoder().encode(date), index);
    const offset = mode === 'shuffled' ? ((i * 139) % count) * 10 : mode === 'aligned' ? 0 : 1;
    const lastModified = base + (t + offset) * 1000;
    files.items.add(new File([bytes], `R${1000000 + i}.JPG`, { type: 'image/jpeg', lastModified }));
  }
  document.querySelector('input.filepick:not(.calibpick)').files = files.files;
}

function measure(count) {
  const input = document.querySelector('input.filepick:not(.calibpick)');
  return new Promise((resolve, reject) => {
    let progress = 0, first = null;
    const timer = setTimeout(() => reject(new Error('import timeout')), 120_000);
    const tick = () => {
      if (document.querySelector('.cell canvas[data-drawn]')) first = performance.now() - start;
      else requestAnimationFrame(tick);
    };
    const observer = new MutationObserver(() => {
      const sub = document.querySelector('.nav small')?.textContent;
      if (sub?.includes('正在读取')) progress++;
      if (sub !== `5月6日 · ${count} 张 · 1 组`) return;
      const elapsed = performance.now() - start;
      observer.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const paint = performance.now() - start;
        clearTimeout(timer);
        const cells = [...document.querySelectorAll('.gscroll .cell')];
        const complete = cells.length > 0 && cells.every((cell, i) =>
          cell.dataset.id === `r${1000000 + i}` && !cell.matches('.skel,.err') && cell.querySelector('canvas[data-drawn]'));
        resolve({ first, elapsed, paint, progress, sub, complete, visible: cells.length, gpu: document.querySelector('.app').dataset.gpu });
      }));
    });
    observer.observe(document.querySelector('.app'), { childList: true, subtree: true });
    requestAnimationFrame(tick);
    const start = performance.now();
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function run(browser, url, width, count, mode) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'Asia/Taipei' });
  try {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: () => undefined }));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.app[data-core="1"][data-screen="start"] .start button.btn.primary'));
    const jpg = readFileSync(path.join(fixtures, `${width}.jpg`));
    const index = jpg.indexOf('2026:05:06 13:00:00');
    assert.ok(index >= 0, 'missing synthetic EXIF date');
    await page.evaluate(prepare, { jpeg: jpg.toString('base64'), index, count, mode });
    const result = await page.evaluate(measure, count);
    assert.deepEqual(errors, []);
    assert.equal(result.gpu, '0');
    assert.ok(result.complete && result.first !== null, JSON.stringify(result));
    return result;
  } finally {
    await ctx.close();
  }
}

const servers = {};
const browser = await launchPinnedChromium({ args: ['--disable-webgpu'] });
try {
  servers.base = await startServer(before);
  servers.candidate = await startServer(after);
  for (const [width, count, mode, pairs] of [[640, 1000, 'later', 6], [640, 1000, 'aligned', 4], [640, 1000, 'shuffled', 4], [4288, 100, 'later', 4]]) {
    for (let pair = 1; pair <= pairs; pair++) {
      for (const build of pair % 2 ? ['base', 'candidate'] : ['candidate', 'base']) {
        const result = await run(browser, servers[build].url, width, count, mode);
        console.log(JSON.stringify({ width, count, mode, pair, build, ...result }));
      }
    }
  }
} finally {
  await browser.close();
  await Promise.all(Object.values(servers).map((server) => server.close()));
}
