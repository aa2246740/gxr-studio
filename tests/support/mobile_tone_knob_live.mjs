// 色调旋钮跟手（tone-knob-fast）：拖「对比度」，松手之前舞台就换了好几次；松手后的表（键和字节）等于这一档重新
// resolve、不带 prior 整张烘焙出来的；拖不是色调的旋钮，松手之前舞台不动。
// stdout 只打一行 JSON，不含照片名、拍摄时间或 EXIF。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const browser = await launchPinnedChromium({
  args: ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'],
});

/** 页面里：记下发给 Worker 的 bake / resolve 请求（转移之前先拷一份），和舞台键的每一次变化、每一次松手。 */
const INIT = () => {
  const T = (window.__tone = { bakes: [], resolves: [], keys: [], ups: [] });
  const orig = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (msg, transfer) {
    if (msg && msg.op === 'bake' && msg.args) {
      const a = msg.args;
      T.bakes.push({ entry: a.entry.slice(0), stock: a.stock.slice(0), ctx: a.ctx.slice(0), ring: a.ring.slice(0), params: a.params, prior: Boolean(a.prior) });
    }
    if (msg && msg.op === 'resolve' && msg.resolve) T.resolves.push(msg.resolve.recipe);
    return orig.call(this, msg, transfer);
  };
  window.addEventListener('pointerup', () => T.ups.push(performance.now()), true);
  const watch = () => {
    const app = document.querySelector('.app');
    if (!app) return requestAnimationFrame(watch);
    new MutationObserver(() => T.keys.push({ key: app.getAttribute('data-recipe-key'), t: performance.now() })).observe(app, {
      attributes: true,
      attributeFilter: ['data-recipe-key'],
    });
  };
  watch();
};

const recipeKey = (page) => page.locator('.app').getAttribute('data-recipe-key');

/** 舞台的像素摘要（显卡读回，缩小后求和）。 */
async function stageSum(page) {
  return page.evaluate(async () => {
    const engine = window.__gxrEngine;
    for (let i = 0; i < 30 && engine.pending; i++) await new Promise((done) => requestAnimationFrame(done));
    const shot = await engine.readback();
    let sum = 0;
    for (let i = 0; i < shot.data.length; i += 4 * 97) sum += shot.data[i] * 3 + shot.data[i + 1] * 5 + shot.data[i + 2] * 7;
    return sum;
  });
}

/** 舞台键 `ms` 毫秒里不再变。 */
async function settle(page, ms = 800, timeout = 90_000) {
  const end = Date.now() + timeout;
  let last = await recipeKey(page);
  let since = Date.now();
  while (Date.now() < end) {
    await page.waitForTimeout(100);
    const now = await recipeKey(page);
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= ms && now && now.startsWith('bake:')) return now;
  }
  throw new Error('stage key did not settle');
}

/** 滑块第 `index` 格的屏幕坐标。 */
async function stopAt(page, knob, index) {
  return page.locator(`.krow[data-knob="${knob}"] input[type="range"]`).evaluate((input, at) => {
    const r = input.getBoundingClientRect();
    const max = Number(input.max);
    // 拇指 16px 左右：两端各让出半个拇指。
    const pad = 9;
    return { x: r.left + pad + ((r.width - 2 * pad) * at) / Math.max(1, max), y: r.top + r.height / 2, max, value: Number(input.value) };
  }, index);
}

const out = { error: null, pageErrors: [] };

try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  page.on('pageerror', (err) => out.pageErrors.push(String(err.message).slice(0, 200)));
  await page.addInitScript(INIT);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
  await page.locator('input.calibpick').setInputFiles(manifest.pack);
  await page.waitForFunction(() => window.__gxrBook?.pack?.kind === 'user' && !window.__gxrBook.packBusy, null, { timeout: 60_000 });
  await page.locator('input.filepick:not(.calibpick)').setInputFiles(manifest.files);
  await page.waitForFunction(
    () =>
      (document.querySelector('.app')?.dataset.screen === 'editor' && Boolean(document.querySelector('.editor')?.dataset.photo)) ||
      (!document.querySelector('.nav small')?.textContent?.includes('正在读取') && document.querySelectorAll('.cell').length >= 1),
    null,
    { timeout: 120_000 },
  );
  if (await page.evaluate(() => document.querySelector('.app')?.dataset.screen !== 'editor')) {
    await page.locator('.cell').first().evaluate((node) => node.click());
  }
  await page.waitForSelector('.editor', { timeout: 30_000 });
  await page.locator('.editor .toolbar [data-tool="recipe"]').click();
  await page.waitForFunction(() => document.querySelector('.editor .strip[data-recipes]')?.dataset.state === 'calibrated', null, {
    timeout: 120_000,
  });
  // 第一张有「对比度」和「饱和度」的卡：点两下进微调。
  const cards = await page.locator('.editor .panel.recipe .strip .rc:not(.lockd)').count();
  let entered = false;
  for (let i = 0; i < cards && !entered; i += 1) {
    const card = page.locator('.editor .panel.recipe .strip .rc:not(.lockd)').nth(i);
    await card.evaluate((node) => node.click());
    if ((await page.locator('.editor .recipe-fine:not([hidden]) .chip').count()) === 0) await card.evaluate((node) => node.click());
    await page.waitForSelector('.editor .recipe-fine:not([hidden]) .chip', { timeout: 10_000 }).catch(() => null);
    const chips = await page.locator('.editor .recipe-fine [data-knob-chip]').evaluateAll((nodes) => nodes.map((n) => n.dataset.knobChip));
    if (chips.includes('contrast') && chips.includes('saturation')) entered = true;
    else await page.locator('.editor .recipe-fine .fine-back').click().catch(() => null);
  }
  if (!entered) throw new Error('no recipe with contrast and saturation');
  out.committedBefore = await settle(page);

  // 1. 拖「对比度」：从当前格往右走三格，每格停下等舞台换（手指一直按着）。
  await page.locator('.editor .recipe-fine [data-knob-chip="contrast"]').click();
  const start = await stopAt(page, 'contrast', 0);
  const from = Math.min(start.value, Math.max(0, start.max - 3));
  const sumBefore = await stageSum(page);
  const p0 = await stopAt(page, 'contrast', from);
  await page.mouse.move(p0.x, p0.y);
  const upsAtDown = await page.evaluate(() => window.__tone.ups.length);
  await page.mouse.down();
  out.liveKeys = [];
  let sumLive = sumBefore;
  for (let step = 1; step <= 3; step += 1) {
    const p = await stopAt(page, 'contrast', from + step);
    const prev = await recipeKey(page);
    await page.mouse.move(p.x, p.y, { steps: 4 });
    await page
      .waitForFunction((was) => document.querySelector('.app')?.getAttribute('data-recipe-key') !== was, prev, { timeout: 60_000 })
      .catch(() => null);
    out.liveKeys.push(await recipeKey(page));
    sumLive = await stageSum(page);
  }
  out.upsBeforeRelease = (await page.evaluate(() => window.__tone.ups.length)) - upsAtDown;
  out.stageMovedBeforeUp = sumLive !== sumBefore;
  out.valueAtRelease = (await stopAt(page, 'contrast', 0)).value;
  await page.mouse.up();
  out.committed = await settle(page);
  out.levelText = await page.locator('.krow[data-knob="contrast"] .val').innerText();

  // 松手后的表：重新 resolve 这一档（不走缓存），不带 prior 整张烘焙，键和字节都要一样。
  out.final = await page.evaluate(async (key) => {
    const hex = async (buf) =>
      [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const api = await import('/src/core/api.ts');
    const book = window.__gxrBook;
    const T = window.__tone;
    const made = window.__gxrBakes?.get(key);
    const sha = key.split(':').pop();
    const fromBytes = (v) => [...new Uint8Array(v)].map((b) => b.toString(16).padStart(2, '0')).join('');
    let fresh = null;
    let recorded = null;
    for (const recipe of [...T.resolves].reverse()) {
      const got = await api.resolveRecipe(book.dat.read.bytes.slice(0), recipe, book.dat.library ? book.dat.library.slice(0) : null);
      if (got.entrySha256 !== sha) continue;
      // 单元的原厂 04、ctx、ring：交给这张表的那次请求里的。
      recorded = T.bakes.find((b) => fromBytes(b.entry) === fromBytes(got.entry)) ?? null;
      if (!recorded) break;
      const bake = await api.bakeIn({
        entry: got.entry.slice().buffer,
        stock: recorded.stock.slice(0),
        menu: '',
        ctx: recorded.ctx.slice(0),
        ring: recorded.ring.slice(0),
        params: '{"step":0.375}',
      });
      fresh = { recipe, sha256: await hex(bake.data), bytes: bake.data.byteLength, reused: bake.reused, meta: bake.meta };
      break;
    }
    return {
      key,
      sha,
      made: made ? { sha256: await hex(made.data), bytes: made.data.byteLength, reused: made.reused ?? null, meta: made.meta } : null,
      fresh,
      recordedPrior: recorded ? recorded.prior : null,
      bakes: T.bakes.length,
      withPrior: T.bakes.filter((b) => b.prior).length,
    };
  }, out.committed);

  // 2. 拖「饱和度」（不是色调旋钮）：按着走两格、停 1.5 秒，舞台键不变；松手以后才换。
  await page.locator('.editor .recipe-fine [data-knob-chip="saturation"]').click();
  const s0 = await stopAt(page, 'saturation', 0);
  const sFrom = Math.min(s0.value, Math.max(0, s0.max - 2));
  const sp = await stopAt(page, 'saturation', sFrom);
  const keyBefore = await recipeKey(page);
  const keysBefore = await page.evaluate(() => window.__tone.keys.length);
  await page.mouse.move(sp.x, sp.y);
  await page.mouse.down();
  for (let step = 1; step <= 2; step += 1) {
    const p = await stopAt(page, 'saturation', sFrom + step);
    await page.mouse.move(p.x, p.y, { steps: 4 });
  }
  await page.waitForTimeout(1500);
  out.saturation = {
    moved: (await stopAt(page, 'saturation', 0)).value !== sFrom,
    keyDuringDrag: await recipeKey(page),
    keyBefore,
    changesDuringDrag: await page.evaluate((n) => window.__tone.keys.slice(n).filter((k) => k.key !== null).length, keysBefore),
  };
  await page.mouse.up();
  await page
    .waitForFunction((was) => document.querySelector('.app')?.getAttribute('data-recipe-key') !== was, keyBefore, { timeout: 60_000 })
    .catch(() => null);
  out.saturation.after = await settle(page);
} catch (err) {
  out.error = String(err && err.stack ? err.stack : err).replace(/\/(?:Volumes|Users|private|var\/folders|tmp)\/\S+/g, '[path]').slice(0, 800);
} finally {
  await browser.close();
}

process.stdout.write(`${JSON.stringify(out)}\n`);
if (out.error) process.exit(1);
