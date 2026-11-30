// 做好以后又改过（2026-11-30，ux-final-export）：编辑器主按钮导出一张、就绪条先不点，调曝光，再点主按钮。
// 应当重新导出一张、旧的那份作废（导出中和做好以后都只给一份）；做好以后没再改时再点主按钮，就和点就绪条一样当场交出
// （电脑下载，手机和 iPad 走共享面板），不再导出。电脑（无触摸点）、手机（1 个触摸点）、iPad（5 个触摸点）各走一遍。
// 隐私：报告里只有计数、尺寸、哈希和布尔，不写照片名、拍摄时间或 EXIF。

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cellOf, exportFromGrid, pickAll, waitPhase } from './mobile_ui_export_parity.mjs';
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

/**
 * 不经过任何控件、不发任何事件地改一下这张照片（像晚到的修改：曝光加 0.5、rev 加一），紧接着点 `clickSel`：
 * 就绪条这时还没重画，交出那一下自己要查出旧成片。（滑块松手会挡 250ms 的点按，所以这里不走滑块。）
 */
async function editThenClick(page, clickSel) {
  return page.evaluate((sel) => {
    const flow = window.__devExport.flow;
    const id = document.querySelector('.screen.editor .nav')?.dataset.photoId;
    const photo = flow.app.photo(id);
    photo.knobs.exposure_ev = (photo.knobs.exposure_ev ?? 0) + 0.5;
    photo.rev += 1;
    const btn = document.querySelector(sel);
    if (btn) btn.click();
    return { clicked: Boolean(btn), rev: photo.rev };
  }, clickSel);
}

/** 打开调整页，等可见的那根曝光滑块出来。 */
async function adjustTab(page) {
  await page.locator('.editor .toolbar [data-tool="adjust"]').evaluate((node) => node.click());
  await page.waitForFunction(() => [...document.querySelectorAll('.editor .panel.adjust input[data-key="exposure_ev"]')].some((n) => n.offsetParent !== null), null, { timeout: 30_000 });
}

/** 调曝光：可见的那根曝光滑块挪一格并松手（input + change），照片的 rev 加一。 */
async function nudgeExposure(page) {
  await adjustTab(page);
  return page.evaluate(() => {
    const input = [...document.querySelectorAll('.editor .panel.adjust input[data-key="exposure_ev"]')].find((n) => n.offsetParent !== null);
    const before = input.value;
    const step = Number(input.step || 0.1) * 10;
    input.value = String(Number(input.value) + step <= Number(input.max) ? Number(input.value) + step : Number(input.value) - step);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { before, after: input.value };
  });
}

async function mainAria(page) {
  return page.locator('.editor .toolbar [data-act="export"]').getAttribute('aria-label');
}

/** 就绪条上现在给的那几份成片：版本是不是照片现在的版本。 */
async function readyRevs(page) {
  return page.evaluate(() => {
    const flow = window.__devExport.flow;
    const batch = flow.current();
    if (!document.querySelector('.pdock')) return [];
    return flow.allReadyEntries(batch).map((e) => ({ rev: e.rev ?? null, now: flow.app.photo(e.id.replace(/#half:[12]$/, ''))?.rev ?? null, size: e.file.size }));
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
  step.readyAria = { main: await mainAria(page), pill: await page.locator('.pdock [data-act="share"]').getAttribute('aria-label') };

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

  // 4) 做好了先不点，改一下（不点主按钮）：就绪条不再说旧的那份做好了，主按钮也不再说「已做好」。
  await main.click();
  await waitPhase(page, ['ready'], 600_000);
  const made = await batchFacts(page);
  await nudgeExposure(page);
  await page.waitForTimeout(800);
  step.afterEdit = { dock: await dockFacts(page), main: await mainAria(page), revs: await readyRevs(page) };
  // 旧代码这时还留着给旧成片的就绪条：关掉它，下一步从干净的状态开始（新代码这时已经没有就绪条了）。
  await page.evaluate(() => { const flow = window.__devExport.flow; if (document.querySelector('.pdock')) flow.dismiss(flow.current()); });

  // 5) 再做一份，改完的同一下就点交出（电脑和 iPad 点就绪条，手机点「详情」表里的按钮）：不交旧的，改成重做；
  //    做好以后点就绪条，交出的是改过以后的那份。
  await main.click();
  await waitPhase(page, ['ready'], 600_000);
  const before = await batchFacts(page);
  let sel = '.pdock [data-act="share"]';
  if (step.env.touch === 1) {
    await page.locator('.pdock [data-act="toggle-details"]').click();
    await page.waitForSelector('.export-sheet [data-act="share"]', { timeout: 10_000 });
    sel = '.export-sheet [data-act="share"]';
  }
  const from5 = computer ? downloads.length : await page.evaluate(() => window.__shareLog.calls.length);
  step.raceNudge = await editThenClick(page, sel);
  step.raceHandOff = await takeHandOff(page, downloads, computer, from5);
  step.raceReExported = await waitNewBatch(page, before?.id ?? -1, 15_000);
  if (step.raceReExported) await waitPhase(page, ['ready'], 600_000);
  step.raceAfter = await batchFacts(page);
  step.raceRevs = await readyRevs(page);
  const from6 = computer ? downloads.length : await page.evaluate(() => window.__shareLog.calls.length);
  if (await page.locator('.pdock [data-act="share"]').count()) await page.locator('.pdock [data-act="share"]').click();
  step.raceFinal = await takeHandOff(page, downloads, computer, from6);
  step.raceBefore = before;
  step.madeBeforeEdit = made;
  if (computer) {
    await running(page, step, main);
    await zip(page, step, downloads);
  }
  await ctx.close();
}

/** 电脑：导出还在跑（核心被拦住）时改一下再点主按钮：排一次重做，改之前的那份不给。 */
async function running(page, step, main) {
  await page.evaluate(() => {
    const core = window.__devExport.core;
    const orig = Object.getPrototypeOf(core).run;
    window.__gate = new Promise((r) => { window.__openGate = r; });
    core.run = (...args) => window.__gate.then(() => orig.apply(core, args));
  });
  await main.click();
  await page.waitForFunction(() => window.__devExport.flow.current()?.phase === 'running', null, { timeout: 60_000 });
  const first = await page.evaluate(() => window.__devExport.flow.current().id);
  await nudgeExposure(page);
  await main.click();
  await page.waitForTimeout(300);
  const mid = await page.evaluate(() => ({ phase: window.__devExport.flow.current()?.phase ?? null, queued: window.__devExport.flow.queue.queuedCount() }));
  await page.evaluate(() => { window.__openGate(); delete window.__devExport.core.run; });
  await page.waitForFunction((id) => { const b = window.__devExport.flow.current(); return Boolean(b && b.id !== id && b.phase === 'ready'); }, first, { timeout: 120_000 }).catch(() => {});
  const last = await page.evaluate(() => window.__devExport.flow.current()?.id ?? null);
  step.running = { first, mid, last, revs: await readyRevs(page), dock: await dockFacts(page) };
  // 收尾：交出去（不比字节），回到没有就绪条。
  if (await page.locator('.pdock [data-act="share"]').count()) await page.locator('.pdock [data-act="share"]').click();
  await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 }).catch(() => {});
}

/** 电脑：网格里两张一起导出（一个 ZIP），改了第二张，再在第一张上点主按钮：只下载第一张，第二张重做，ZIP 里不带旧的。 */
async function zip(page, step, downloads) {
  await page.getByRole('button', { name: '照片', exact: true }).click();
  await page.waitForSelector('[data-screen="grid"]');
  await exportFromGrid(page, manifest.stems, '小', '低', null, { hdr: false });
  await waitPhase(page, ['ready'], 600_000);
  const made = await batchFacts(page);
  const ready = await dockFacts(page);
  await page.locator(cellOf(manifest.stems[1])).evaluate((node) => node.click());
  await page.waitForFunction((want) => document.querySelector('.editor')?.dataset.photo === want, manifest.stems[1], { timeout: 120_000 });
  await nudgeExposure(page);
  await page.waitForTimeout(800);
  const afterEdit = await dockFacts(page);
  await page.getByRole('button', { name: '照片', exact: true }).click();
  await page.waitForSelector('[data-screen="grid"]');
  await page.locator(cellOf(manifest.stems[0])).evaluate((node) => node.click());
  await page.waitForFunction((want) => document.querySelector('.editor')?.dataset.photo === want, manifest.stems[0], { timeout: 120_000 });
  const from = downloads.length;
  await page.locator('.editor .toolbar [data-act="export"]').click();
  const hand = await takeHandOff(page, downloads, true, from);
  const names = downloads.slice(from).map((d) => d.suggestedFilename().toLowerCase().endsWith('.zip') ? 'zip' : 'jpg');
  const redone = await waitNewBatch(page, made?.id ?? -1, 15_000);
  if (redone) await waitPhase(page, ['ready'], 600_000);
  step.zip = { made, ready, afterEdit, hand, kinds: names, redone, after: await batchFacts(page), revs: await readyRevs(page) };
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
