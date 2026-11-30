// 做好以后又改过（2026-11-30，ux-final-export）：编辑器主按钮导出一张、就绪条先不点，调曝光，再点主按钮。
// 应当重新导出一张、旧的那份作废（导出中和做好以后都只给一份）；做好以后没再改时再点主按钮，就和点就绪条一样当场交出
// （电脑下载，手机和 iPad 走共享面板），不再导出。电脑（无触摸点）、手机（1 个触摸点）、iPad（5 个触摸点）各走一遍。
// 隐私：报告里只有计数、尺寸、哈希和布尔，不写照片名、拍摄时间或 EXIF。

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cellOf, pickAll, waitPhase } from './mobile_ui_export_parity.mjs';
import { phoneTouch } from './phone_touch.mjs';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const out = { pageErrors: [], steps: {}, error: null };
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];

function fakeShare() {
  window.__shareLog = { calls: [] };
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: (data) => Array.isArray(data?.files) && data.files.length > 0 });
  Object.defineProperty(navigator, 'share', {
    configurable: true,
    value: (data) => {
      window.__shareLog.calls.push({ active: navigator.userActivation ? navigator.userActivation.isActive : null, files: data.files });
      return Promise.resolve();
    },
  });
}

function ipadTouch() {
  Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 5 });
  Object.defineProperty(Navigator.prototype, 'platform', { configurable: true, get: () => 'MacIntel' });
}

async function settle(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
    const reloaded = await page.waitForEvent('framenavigated', { timeout: 4_000 }).then(() => true).catch(() => false);
    if (!reloaded) return;
  }
  throw new Error('page kept reloading');
}

/** 当前批次：id、阶段、待交文件的大小和 SHA-256（在页面里算）。 */
async function batchFacts(page) {
  return page.evaluate(async () => {
    const batch = window.__devExport?.flow?.current();
    if (!batch) return null;
    const files = [];
    for (const s of batch.staged) {
      const digest = await crypto.subtle.digest('SHA-256', await s.file.arrayBuffer());
      files.push({ size: s.file.size, sha: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('') });
    }
    return { id: batch.id, phase: batch.phase, files };
  });
}

async function dockFacts(page) {
  return page.evaluate(() => {
    const dock = document.querySelector('.pdock');
    const pill = dock?.querySelector('[data-act="share"], [data-act="share-ready"]');
    return { present: Boolean(dock), state: dock?.dataset.visualState ?? null, pill: pill ? pill.textContent.trim() : null };
  });
}

/** 调曝光：可见的那根曝光滑块挪一格并松手（input + change），照片的 rev 加一。 */
async function nudgeExposure(page) {
  await page.locator('.editor .toolbar [data-tool="adjust"]').evaluate((node) => node.click());
  await page.waitForFunction(() => [...document.querySelectorAll('.editor .panel.adjust input[data-key="exposure_ev"]')].some((n) => n.offsetParent !== null), null, { timeout: 30_000 });
  return page.evaluate(() => {
    const input = [...document.querySelectorAll('.editor .panel.adjust input[data-key="exposure_ev"]')].find((n) => n.offsetParent !== null);
    const before = input.value;
    input.value = String(Math.min(Number(input.max), Number(input.value) + Number(input.step || 0.1) * 10));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { before, after: input.value };
  });
}

/** 等一会儿看批次换没换（没换就记下 false，不在这里报错，让 Python 判）。 */
async function waitNewBatch(page, oldId, ms) {
  return page
    .waitForFunction((id) => { const b = window.__devExport?.flow?.current(); return Boolean(b && b.id !== id); }, oldId, { timeout: ms })
    .then(() => true)
    .catch(() => false);
}

/** 点主按钮以后收下交出去的文件：电脑是下载，手机和 iPad 是假共享面板。 */
async function takeHandOff(page, downloads, computer, from) {
  if (computer) {
    const deadline = Date.now() + 15_000;
    while (downloads.length <= from && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    const got = downloads.slice(from);
    const files = [];
    for (const dl of got) {
      const p = await dl.path();
      const bytes = p ? readFileSync(p) : Buffer.alloc(0);
      files.push({ size: bytes.length, sha: createHash('sha256').update(bytes).digest('hex') });
    }
    return { calls: got.length, files, active: [] };
  }
  await page.waitForFunction((k) => window.__shareLog.calls.length > k, from, { timeout: 15_000 }).catch(() => {});
  return page.evaluate(async (k) => {
    const calls = window.__shareLog.calls.slice(k);
    const files = [];
    for (const call of calls) {
      for (const f of call.files) {
        const digest = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
        files.push({ size: f.size, sha: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('') });
      }
    }
    return { calls: calls.length, files, active: calls.map((c) => c.active) };
  }, from);
}

async function flow(browser, label, options, inits) {
  const ctx = await browser.newContext({ ...options, acceptDownloads: true });
  for (const init of inits) await ctx.addInitScript(init);
  await ctx.addInitScript(fakeShare);
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${label}: ${err.message.slice(0, 200)}`));
  const downloads = [];
  page.on('download', (dl) => downloads.push(dl));
  const step = {};
  out.steps[label] = step; // 中途出错时，已经量到的也在报告里
  await page.goto(url);
  await settle(page);
  await page.evaluate(() => {
    localStorage.clear();
    // 小尺寸、低品质、不带 HDR：只看交出去的是哪一份，越快越好。
    localStorage.setItem('gxr.mobile.export_size', 'small');
    localStorage.setItem('gxr.mobile.export_quality', 'low');
    localStorage.setItem('gxr.mobile.export_hdr', '0');
  });
  await pickAll(page, manifest, manifest.files);
  step.env = await page.evaluate(() => ({ touch: navigator.maxTouchPoints, layout: document.querySelector('.app')?.dataset.layout ?? '' }));
  const computer = step.env.touch === 0;
  await page.locator(cellOf(manifest.stem)).evaluate((node) => node.click());
  await page.waitForFunction((want) => document.querySelector('.editor')?.dataset.photo === want, manifest.stem, { timeout: 120_000 });
  const main = page.locator('.editor .toolbar [data-act="export"]');
  await main.waitFor({ state: 'visible', timeout: 60_000 });

  // 1) 主按钮导出一张，做好了先不点就绪条。
  await main.click();
  await waitPhase(page, ['ready'], 600_000);
  step.first = await batchFacts(page);
  step.firstDock = await dockFacts(page);

  // 2) 调曝光，再点主按钮：应当重新导出，导出中不给旧的那份。
  step.nudge = await nudgeExposure(page);
  await main.click();
  step.reExported = await waitNewBatch(page, step.first?.id ?? -1, 15_000);
  step.duringDock = await dockFacts(page);
  if (step.reExported) await waitPhase(page, ['ready'], 600_000);
  step.second = await batchFacts(page);
  step.secondDock = await dockFacts(page);
  step.secondEntries = await page.evaluate(() => document.querySelector('.pdock') ? window.__devExport.flow.allReadyEntries(window.__devExport.flow.current()).length : 0);

  // 3) 没再改，点主按钮：和点就绪条一样当场交出（只交新的那份），不再导出。
  const from = computer ? downloads.length : await page.evaluate(() => window.__shareLog.calls.length);
  const idBefore = step.second?.id ?? -1;
  await main.click();
  step.handOff = await takeHandOff(page, downloads, computer, from);
  step.noReExport = (await waitNewBatch(page, idBefore, 1_500)) === false;
  await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 10_000 }).catch(() => {});
  step.dockGoneAfter = (await page.locator('.pdock').count()) === 0;
  await ctx.close();
}

try {
  const chromium = await launchPinnedChromium({ args: GPU_ARGS });
  try {
    await flow(chromium, 'computer', { viewport: { width: 1280, height: 800 } }, []);
    await flow(chromium, 'phone', { viewport: { width: 390, height: 844 } }, [phoneTouch]);
    await flow(chromium, 'ipad', { viewport: { width: 1032, height: 1376 } }, [ipadTouch]);
  } finally {
    await chromium.close();
  }
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
}
writeFileSync(manifest.reportPath, JSON.stringify(out));
process.stdout.write(`${JSON.stringify({ done: true, error: out.error !== null })}\n`);
