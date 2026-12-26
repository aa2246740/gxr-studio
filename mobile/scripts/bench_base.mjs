// 在仓库根目录运行 node mobile/scripts/bench_base.mjs runtime.mjs 旧版dist 新版dist [轮数] [gradient|noise|small]
// 只生成合成 JPG。计时止于 Worker 回包或导出条就绪，之后才做模拟分享和文件校验。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preview } from 'vite';

const [runtime, before, after, count = '4', sample = 'gradient'] = process.argv.slice(2);
const rounds = Number(count);
assert(before && after && Number.isSafeInteger(rounds) && rounds > 0);
assert(['gradient', 'noise', 'small'].includes(sample));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();
const [width, height] = sample === 'small' ? [640, 480] : [4288, 2848];
const jpg = execFileSync('uv', ['run', '--frozen', 'python', '-I', '-c', `
import sys
import numpy as np
from PIL import Image
w, h = map(int, sys.argv[1:3])
if sys.argv[3] == 'noise':
    a = np.random.default_rng(17).integers(0, 256, (h, w, 3), dtype=np.uint8)
else:
    a = np.empty((h, w, 3), dtype=np.uint8)
    a[:, :, 0] = np.arange(w, dtype='uint32')[None, :] * 255 // w
    a[:, :, 1] = np.arange(h, dtype='uint32')[:, None] * 255 // h
    a[:, :, 2] = a[:, :, 0] // 2 + a[:, :, 1] // 2
exif = Image.Exif()
exif[306], exif[274] = '2026:05:06 13:00:00', 1
Image.fromarray(a).save(sys.stdout.buffer, format='JPEG', quality=85, exif=exif)
`, String(width), String(height), sample], { maxBuffer: 32 << 20 });
const edits = { original: {}, exposure: { exposure_ev: 0.3 }, tone: { contrast: 20, highlight: 11, shadow: -12 } };
const browser = await launchPinnedChromium({
  args: ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'],
});
console.log(JSON.stringify({ sample, width, height, browser: browser.version(), inputSha256: createHash('sha256').update(jpg).digest('hex') }));

// 记录生产 Worker 自带的内存阶段和回包。文件、EXIF 和照片内容不写入日志。
function instrument() {
  Object.defineProperty(navigator, 'canShare', { value: data => !!data?.files?.length });
  Object.defineProperty(navigator, 'share', { value: async data => { window.shared = data.files; } });
  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      if (!String(args[0]).includes('export_worker')) return;
      this.addEventListener('message', ({ data }) => {
        if (data.op === 'mem') window.mem.push({ ...data.mem, ms: performance.now() - window.sent });
        if (data.op === 'done') {
          window.elapsed = performance.now() - window.sent;
          window.done = data;
        }
      });
    }
    postMessage(msg, ...rest) {
      if (msg.op === 'run' && msg.job?.req) {
        window.side = msg.job.req.side;
        window.mem = [];
        window.sent = performance.now();
      }
      super.postMessage(msg, ...rest);
    }
  };
}

async function workerRun(page, edit) {
  return page.evaluate(async ({ edit, width, height }) => {
    const adjust = { exposure_ev: 0, wb: { warm: 0, tint: 0 }, contrast: 0, highlight: 0, shadow: 0, ...edit };
    const side = Object.keys(edit).length ? { adjust, frame: { orientation: 1, width, height } } : {};
    const req = {
      shot: { name: 'R1000001', files: { jpg: { relpath: image.name } }, lens: null, iso: null },
      side, defaults: {}, layout: {}, base: 'auto', binding: 'gxr-core benchmark', quality: 95, hdr: false,
      mtimeMs: image.lastModified, tzOffsetMin: 480, resolve: null, needsJpg: true,
    };
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(Error('worker timeout')), 60000);
      worker.onmessage = ({ data }) => {
        if (data.op === 'done') { clearTimeout(timer); ok(); }
      };
      worker.onerror = e => fail(Error(e.message));
      worker.postMessage({ op: 'run', job: { id: 42, jpg: image, dng: null, req } });
    });
    return window.elapsed;
  }, { edit, width, height });
}

async function uiRun(page, edit) {
  await page.locator('input.filepick:not(.calibpick)').setInputFiles({ name: 'R1000001.JPG', mimeType: 'image/jpeg', buffer: jpg });
  await page.waitForSelector('.app[data-gpu="1"][data-frame="1"] .editor');
  if (Object.keys(edit).length) {
    await page.locator('.toolbar [data-tool="adjust"]').click();
    for (const [key, value] of Object.entries(edit)) {
      await page.locator(`.adjust .chip[data-key="${key}"]`).click();
      await page.locator(`.adjust input[type="range"][data-key="${key}"]`).evaluate((input, value) => {
        input.value = String(value);
        for (const name of ['input', 'change']) input.dispatchEvent(new Event(name, { bubbles: true }));
      }, value);
    }
    await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
  }
  const elapsed = await page.evaluate(() => new Promise((ok, fail) => {
    const button = document.querySelector('.editor .toolbar [data-act="export"]');
    if (!button || button.disabled) throw Error('export unavailable');
    const timer = setTimeout(() => fail(Error('UI timeout')), 60000);
    const observer = new MutationObserver(() => {
      const phase = document.querySelector('.pdock')?.dataset.phase;
      if (phase !== 'ready' && phase !== 'failed') return;
      const ms = performance.now() - start;
      clearTimeout(timer);
      observer.disconnect();
      if (phase === 'ready') ok(ms);
      else fail(Error('export failed'));
    });
    observer.observe(document.body, { attributes: true, childList: true, subtree: true });
    const start = performance.now();
    button.click();
  }));
  // 计时已经结束。等过滑块 change 后的 250 ms 误触保护再点分享。
  if (Object.keys(edit).length && elapsed < 300) await page.waitForTimeout(300 - elapsed);
  await page.locator('.pdock [data-act="share"]').click();
  await page.waitForFunction(() => window.shared?.length === 1);
  return elapsed;
}

const expected = new Map();
async function record(page, info, ms) {
  const row = await page.evaluate(async () => {
    const { ok, exact, result, shot, file } = window.done;
    if (!ok || !exact || result.bytes !== file.byteLength) throw Error('bad export');
    const hash = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
    const sha256 = await hash(file);
    const shared = window.shared?.[0];
    if (shared && await hash(await shared.arrayBuffer()) !== sha256) throw Error('share mismatch');
    return {
      mem: window.mem, workerMs: window.elapsed,
      output: { sha256, result, shot, exact, side: window.side, name: shared?.name, mime: shared?.type },
    };
  });
  console.log(JSON.stringify({ ...info, ms, ...row }));
  const key = info.scope + info.mode;
  if (!expected.has(key)) expected.set(key, row.output);
  assert.deepEqual(row.output, expected.get(key));
  assert.equal(row.output.result.width, width);
  assert.equal(row.output.result.height, height);
  for (const [key, value] of Object.entries(edits[info.mode])) assert.equal(row.output.side.adjust[key], value);
  if (info.scope === 'ui') assert.equal(row.output.sha256, expected.get('worker' + info.mode).sha256);
}

async function run(dist, version, round) {
  const files = readdirSync(resolve(dist, 'assets')).filter(name => /^export_worker-.*\.js$/.test(name));
  assert.equal(files.length, 1);
  const server = await preview({ configFile: false, build: { outDir: resolve(dist) }, preview: { host: '127.0.0.1', port: 0 } });
  const errors = [];
  async function open() {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'Asia/Taipei',
    });
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(instrument);
    await page.goto(server.resolvedUrls.local[0]);
    await page.waitForSelector('.app[data-core="1"]');
    return page;
  }
  try {
    const page = await open();
    await page.evaluate(({ data, script }) => {
      window.image = new File([Uint8Array.fromBase64(data)], 'R1000001.JPG', { type: 'image/jpeg', lastModified: 1786014000000 });
      window.worker = new Worker(script, { type: 'module' });
    }, { data: jpg.toString('base64'), script: '/assets/' + files[0] });
    await workerRun(page, {}); // 单独预热，只对同一 Worker 后续任务计时。
    assert.equal(await page.evaluate(() => window.done.ok), true);
    for (const [mode, edit] of Object.entries(edits)) {
      await record(page, { round, version, scope: 'worker', mode }, await workerRun(page, edit));
    }
    await page.close();
    for (const [mode, edit] of Object.entries(edits)) {
      const ui = await open();
      await record(ui, { round, version, scope: 'ui', mode }, await uiRun(ui, edit));
      await ui.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await server.close();
  }
}

try {
  for (let round = 1; round <= rounds; round++) {
    const versions = [['A', before], ['B', after]];
    for (const [version, dist] of round % 2 ? versions : versions.reverse()) await run(dist, version, round);
  }
  assert.equal(new Set(Object.keys(edits).map(mode => expected.get('worker' + mode).sha256)).size, 3);
} finally {
  await browser.close();
}
