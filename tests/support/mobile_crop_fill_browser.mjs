// 裁剪页「框居中尽量大、移动照片」（UNIT-crop-fill-view，2026-12-03 机主定变体 A）在真浏览器里走一遍：
// - fill：手机竖屏 / 手机横屏 / iPad / 电脑 1407×882，横图和竖图，每档比例和横竖，框居中、至少一边贴 20 px 边距（±2 px）；
// - 手势（手机竖屏用触摸、电脑用鼠标和滚轮）：拖角收到约 40% 松手回弹的时间、提交的框 = 松手时的框；平移到边、捏合 / 滚轮放大缩小、
//   边距上往外拖手柄放宽、「原始」一步回到整张、拉直时框不动、放大后换比例留在原中心、长按看原图视图不变、
//   拖到一半换工具 / 改窗口大小 / 换照片都不提交；每一帧框里都不露空（__gxrCropView().covered）。
// 用法：node mobile_crop_fill_browser.mjs <runtime.mjs> <base url> <manifest.json>
// 隐私：只记数字和布尔，不记照片名、拍摄时间或 EXIF。截图只在 manifest.shotDir 有值时写进那里。

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canPresentWebGpuCanvas } from './webgpu_canvas_probe.mjs';

const [runtime, base, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, pinnedRuntime, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();
const { webkit } = await import(pathToFileURL(pinnedRuntime.modulePath).href);
const BROWSER_DIRS = [process.env.PLAYWRIGHT_BROWSERS_PATH, pinnedRuntime.browsersPath].filter(Boolean);

/** 钉住的 WebKit（和 mobile_desktop_layout_browser.mjs 同一个找法）。 */
function webkitExecutable() {
  const direct = webkit.executablePath();
  if (direct && existsSync(direct)) return direct;
  const name = direct ? path.basename(direct) : 'pw_run.sh';
  for (const dir of BROWSER_DIRS) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith('webkit-')) continue;
      const candidate = path.join(dir, entry, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const URL0 = base.endsWith('/') ? base : `${base}/`;
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';
const IPAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const MARGIN = 20;
const SURFACES = {
  phone: { viewport: { width: 390, height: 844 }, touch: 1, ua: IPHONE_UA },
  phoneLand: { viewport: { width: 844, height: 390 }, touch: 1, ua: IPHONE_UA },
  ipad: { viewport: { width: 1180, height: 820 }, touch: 5, ua: IPAD_UA },
  desk: { viewport: { width: 1407, height: 882 }, touch: 0, ua: null },
};
const PRESETS = [
  ['original', null],
  ['free', null],
  ['1:1', null],
  ['4:5', 'portrait'],
  ['4:5', 'landscape'],
  ['3:2', 'landscape'],
  ['3:2', 'portrait'],
  ['16:9', 'landscape'],
  ['16:9', 'portrait'],
  ['xpan-65-24', 'landscape'],
  ['xpan-65-24', 'portrait'],
  ['4:3', 'portrait'],
  ['4:3', 'landscape'],
];

const out = { error: null, pageErrors: [], fill: [], gestures: {}, timing: {} };
const want = (step) => !manifest.steps || manifest.steps.includes(step);

function redact(text) {
  return String(text).replace(/\/(?:Volumes|Users|private|var|tmp)\/\S+/g, '[path]').slice(0, 400);
}

function touchInit(n) {
  return `Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => ${n} });`;
}

const frames = (page, n = 2) =>
  page.evaluate((k) => new Promise((done) => {
    let left = k;
    const tick = () => (--left <= 0 ? done(null) : requestAnimationFrame(tick));
    requestAnimationFrame(tick);
  }), n);

async function newPage(browser, kind, { gpu = true } = {}) {
  const s = SURFACES[kind];
  const opts = { viewport: s.viewport, deviceScaleFactor: 2, hasTouch: s.touch > 0, isMobile: s.touch > 0, locale: 'zh-CN' };
  if (s.ua) opts.userAgent = s.ua;
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript({ content: touchInit(s.touch) });
  if (!gpu) await ctx.addInitScript({ content: "try { Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: () => undefined }); } catch {}" });
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${kind}: ${redact(err.message)}`));
  await page.goto(URL0, { waitUntil: 'domcontentloaded' });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 90_000 });
    const again = await page.waitForEvent('framenavigated', { timeout: 3_000 }).then(() => true).catch(() => false);
    if (!again) break;
  }
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.files);
  await page.waitForFunction(
    (n) => {
      const sub = document.querySelector('.nav small');
      return sub && !sub.textContent.includes('正在读取') && document.querySelectorAll('.cell').length >= n;
    },
    manifest.files.length,
    { timeout: 120_000 },
  );
  return { ctx, page };
}

async function openPhoto(page, stem, gpu = true) {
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
  if (gpu) await page.waitForFunction(() => document.querySelector('.app')?.dataset.frame === '1', null, { timeout: 120_000 });
  const later = page.locator('.ask-sheet button', { hasText: '先不用' });
  if (await later.count()) await later.first().click().catch(() => {});
  await frames(page, 3);
}

async function tool(page, id) {
  await page.locator(`.editor .toolbar .tbtn[data-tool="${id}"]`).first().click();
  await frames(page, 2);
}

async function enterCrop(page) {
  await tool(page, 'crop');
  await page.waitForSelector('.editor .crop-overlay:not([hidden]) .cbox', { timeout: 10_000 });
  await idle(page);
}

async function editRow(page, stem) {
  return page.evaluate((s) => window.__gxrEdits?.().find((r) => r.stem === s) ?? null, stem);
}

/** 等裁剪页停下来：没有手势、没有回弹，画出来的框就是已经提交的框。 */
async function idle(page) {
  await page.waitForFunction(() => {
    const f = window.__gxrCropView?.();
    if (!f || f.refit || f.gesture !== 'idle') return false;
    const stem = document.querySelector('.editor')?.dataset.photo;
    const row = window.__gxrEdits?.().find((r) => r.stem === stem);
    const want = row?.crop?.rect ?? [0, 0, 1, 1];
    const got = [f.rect.x, f.rect.y, f.rect.w, f.rect.h];
    return got.every((v, i) => Math.abs(v - want[i]) < 1e-6);
  }, null, { timeout: 30_000 });
  await frames(page, 2);
}

async function facts(page) {
  return page.evaluate(() => {
    const f = window.__gxrCropView?.();
    const pv = document.querySelector('.editor .stage .pv')?.getBoundingClientRect();
    const cb = document.querySelector('.editor .crop-overlay .cbox')?.getBoundingClientRect();
    if (!f || !pv || !cb) return null;
    return {
      ...f,
      layout: document.querySelector('.app')?.dataset.layout ?? '',
      pvClient: { x: pv.left, y: pv.top, w: pv.width, h: pv.height },
      boxClient: { x: cb.left, y: cb.top, w: cb.width, h: cb.height },
      boxDom: { x: cb.left - pv.left, y: cb.top - pv.top, w: cb.width, h: cb.height },
    };
  });
}

function fillOf(f) {
  const availW = f.pv.w - 2 * MARGIN;
  const availH = f.pv.h - 2 * MARGIN;
  const b = f.boxDom;
  return {
    box: [Math.round(b.w * 10) / 10, Math.round(b.h * 10) / 10],
    avail: [availW, availH],
    touch: Math.round(Math.min(Math.abs(b.w - availW), Math.abs(b.h - availH)) * 100) / 100,
    centred: Math.abs(b.x + b.w / 2 - f.pv.w / 2) <= 1 && Math.abs(b.y + b.h / 2 - f.pv.h / 2) <= 1,
    inside: b.x >= MARGIN - 1 && b.y >= MARGIN - 1 && b.x + b.w <= f.pv.w - MARGIN + 1 && b.y + b.h <= f.pv.h - MARGIN + 1,
  };
}

async function selectPreset(page, id, orient) {
  const stem = await page.locator('.editor').getAttribute('data-photo');
  const cur = (await editRow(page, stem))?.crop?.preset ?? null;
  const need = id === 'original' ? cur !== null && cur !== 'original' : cur !== id;
  if (need) {
    const chip = page.locator(`.editor .crop-panel .chips button[data-preset="${id}"]`).first();
    await chip.scrollIntoViewIfNeeded();
    await chip.click();
    await page.waitForFunction(
      ({ s, want }) => {
        const row = window.__gxrEdits?.().find((r) => r.stem === s);
        if (!row) return false;
        return want === 'original' ? row.crop === null || row.crop.preset === 'original' : row.crop?.preset === want;
      },
      { s: stem, want: id },
      { timeout: 30_000 },
    );
  }
  if (orient) {
    const flip = page.locator('.editor .crop-panel [data-act="crop-flip"]').first();
    if ((await flip.isEnabled()) && (await flip.getAttribute('data-orient')) !== orient) {
      await flip.click();
      await page.waitForFunction((want) => document.querySelector('.editor .crop-panel [data-act="crop-flip"]')?.dataset.orient === want, orient, { timeout: 30_000 });
    }
  }
  await idle(page);
}

/** 每一帧记下框里有没有露空、框的位置；返回停止函数。 */
async function sampleStart(page) {
  await page.evaluate(() => {
    window.__samples = [];
    window.__sampling = true;
    const tick = () => {
      if (!window.__sampling) return;
      const f = window.__gxrCropView?.();
      if (f) window.__samples.push({ over: f.overshootCss, covered: f.covered, gesture: f.gesture, s: f.view.s, box: [f.box.x, f.box.y, f.box.w, f.box.h], angle: f.angle, rect: [f.rect.x, f.rect.y, f.rect.w, f.rect.h], refit: f.refit });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function sampleStop(page) {
  return page.evaluate(() => {
    window.__sampling = false;
    const s = window.__samples || [];
    return { frames: s.length, uncovered: s.filter((x) => !x.covered).length, maxOvershootCss: Math.max(0, ...s.map((x) => x.over)), samples: s };
  });
}

/** 松手那一刻起，到框回到居中最大、停住为止的毫秒数（rAF 量）。 */
async function armRefitWatch(page) {
  await page.evaluate((m) => {
    window.__refit = null;
    const start = () => {
      const t0 = performance.now();
      let anim = false;
      const tick = () => {
        const f = window.__gxrCropView?.();
        if (f?.refit) anim = true;
        const availW = f ? f.pv.w - 2 * m : 0;
        const availH = f ? f.pv.h - 2 * m : 0;
        const ok =
          f &&
          !f.refit &&
          f.gesture === 'idle' &&
          Math.abs(f.box.x + f.box.w / 2 - f.pv.w / 2) <= 1 &&
          Math.abs(f.box.y + f.box.h / 2 - f.pv.h / 2) <= 1 &&
          Math.min(Math.abs(f.box.w - availW), Math.abs(f.box.h - availH)) <= 2;
        if (ok) window.__refit = { ms: performance.now() - t0, anim };
        else if (performance.now() - t0 < 5000) requestAnimationFrame(tick);
        else window.__refit = { ms: -1, anim };
      };
      requestAnimationFrame(tick);
    };
    window.addEventListener('pointerup', start, { once: true, capture: true });
  }, MARGIN);
}

async function refitResult(page) {
  await page.waitForFunction(() => window.__refit !== null, null, { timeout: 10_000 });
  return page.evaluate(() => window.__refit);
}

/** 指针事件处理用时（window 捕获阶段到冒泡阶段，中间就是舞台的处理器）。 */
async function moveTimerStart(page) {
  await page.evaluate(() => {
    window.__mv = [];
    window.__mvT = 0;
    window.__mvA = (e) => {
      if (e.type === 'pointermove') window.__mvT = performance.now();
    };
    window.__mvB = (e) => {
      if (e.type === 'pointermove' && window.__mvT) window.__mv.push(performance.now() - window.__mvT);
    };
    window.addEventListener('pointermove', window.__mvA, true);
    window.addEventListener('pointermove', window.__mvB, false);
  });
}

async function moveTimerStop(page) {
  return page.evaluate(() => {
    window.removeEventListener('pointermove', window.__mvA, true);
    window.removeEventListener('pointermove', window.__mvB, false);
    const v = [...window.__mv].sort((a, b) => a - b);
    const q = (p) => (v.length ? Math.round(v[Math.min(v.length - 1, Math.floor(p * v.length))] * 1000) / 1000 : null);
    return { n: v.length, p50: q(0.5), p95: q(0.95), max: q(1) };
  });
}

class Touch {
  constructor(page) {
    this.page = page;
    this.cdp = null;
  }

  async send(type, points) {
    if (!this.cdp) this.cdp = await this.page.context().newCDPSession(this.page);
    await this.cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, i) => ({ x: p.x, y: p.y, id: p.id ?? i + 1 })) });
  }

  async drag(from, to, steps = 12, { beforeEnd } = {}) {
    await this.send('touchStart', [from]);
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      await this.send('touchMove', [{ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }]);
    }
    if (beforeEnd) await beforeEnd();
    await this.send('touchEnd', []);
  }

  async pinch(c, d0, d1, steps = 12, { dx = 0, dy = 0 } = {}) {
    const at = (d, t) => [
      { x: c.x - d / 2 + dx * t, y: c.y + dy * t, id: 1 },
      { x: c.x + d / 2 + dx * t, y: c.y + dy * t, id: 2 },
    ];
    await this.send('touchStart', at(d0, 0));
    for (let i = 1; i <= steps; i += 1) await this.send('touchMove', at(d0 + (d1 - d0) * (i / steps), i / steps));
    await this.send('touchEnd', []);
  }
}

async function mouseDrag(page, from, to, steps = 12, { beforeUp } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  if (beforeUp) await beforeUp();
  await page.mouse.up();
}

async function drag(page, kind, from, to, steps, opts = {}) {
  if (SURFACES[kind].touch > 0) {
    const t = new Touch(page);
    await t.drag(from, to, steps, { beforeEnd: opts.beforeUp });
  } else {
    await mouseDrag(page, from, to, steps, opts);
  }
}

function handleCentre(f, h) {
  const b = f.boxClient;
  const x = h.includes('l') ? b.x : h.includes('r') ? b.x + b.w : b.x + b.w / 2;
  const y = h.includes('t') ? b.y : h.includes('b') ? b.y + b.h : b.y + b.h / 2;
  // 角手柄的点按区在框里那 26 px 里；从框角往里 6 px 按，拖动按位移算，按哪儿都一样。
  return { x: x + (h.includes('l') ? 6 : h.includes('r') ? -6 : 0), y: y + (h.includes('t') ? 6 : h.includes('b') ? -6 : 0) };
}

async function ctrlWheel(page, x, y, dy, n) {
  await page.mouse.move(x, y);
  await page.keyboard.down('Control');
  for (let i = 0; i < n; i += 1) await page.mouse.wheel(0, dy);
  await page.keyboard.up('Control');
}

async function shot(page, name) {
  if (!manifest.shotDir) return;
  mkdirSync(manifest.shotDir, { recursive: true });
  await page.screenshot({ path: path.join(manifest.shotDir, `${name}.png`), animations: 'disabled' });
}

// ---------------------------------------------------------------- fill

async function fillSurface(browser, kind, gpu = true) {
  const { ctx, page } = await newPage(browser, kind, { gpu });
  try {
    for (const [label, stem] of [['land', manifest.land], ['port', manifest.port]]) {
      await openPhoto(page, stem, gpu);
      await enterCrop(page);
      for (const [preset, orient] of PRESETS) {
        await selectPreset(page, preset, orient);
        const f = await facts(page);
        out.fill.push({ surface: kind, layout: f.layout, photo: label, preset, orient, ...fillOf(f), covered: f.covered });
      }
      await selectPreset(page, 'original', null);
    }
  } finally {
    await ctx.close();
  }
}

// ---------------------------------------------------------------- gestures

async function gestureSurface(browser, kind, gpu = true) {
  const g = {};
  out.gestures[kind] = g;
  const touch = SURFACES[kind].touch > 0;
  const { ctx, page } = await newPage(browser, kind, { gpu });
  try {
    const stem = manifest.land;
    await openPhoto(page, stem, gpu);
    await enterCrop(page);
    await selectPreset(page, '4:5', 'portrait');
    if (kind === 'phone') await shot(page, 'phone-4x5-after');
    if (kind === 'desk') {
      await selectPreset(page, 'xpan-65-24', 'landscape');
      await shot(page, 'desk-xpan-after');
      await selectPreset(page, '4:5', 'portrait');
    }

    // 1. 拖角收到约 40% 宽，松手：回弹时间，提交的框 = 松手时的框。
    if (want('shrink')) {
      const f0 = await facts(page);
      const from = handleCentre(f0, 'br');
      const to = { x: f0.boxClient.x + f0.boxClient.w * 0.4, y: f0.boxClient.y + f0.boxClient.h * 0.4 };
      const before = await editRow(page, stem);
      let atRelease = null;
      await sampleStart(page);
      await armRefitWatch(page);
      await moveTimerStart(page);
      await drag(page, kind, from, to, 14, {
        beforeUp: async () => {
          // Chrome 把最后一个 pointermove 留到下一帧才发：等两帧再量松手时的框。
          await frames(page, 2);
          atRelease = await facts(page);
        },
      });
      const timing = await moveTimerStop(page);
      const refit = await refitResult(page);
      await idle(page);
      const samp = await sampleStop(page);
      const after = await editRow(page, stem);
      const f1 = await facts(page);
      const rel = atRelease.rect;
      g.shrink = {
        widthRatio: Math.round((atRelease.boxDom.w / f0.boxDom.w) * 1000) / 1000,
        refitMs: Math.round(refit.ms),
        animated: refit.anim,
        committedEqualsRelease: after.crop.rect.every((v, i) => Math.abs(v - [rel.x, rel.y, rel.w, rel.h][i]) < 2e-6),
        releaseRect: [rel.x, rel.y, rel.w, rel.h],
        committedRect: after.crop.rect,
        revDelta: after.rev - before.rev,
        uncovered: samp.uncovered,
        frames: samp.frames,
        fill: fillOf(f1),
        moveHandlerMs: timing,
      };
    }

    // 2. 平移到边：照片边碰到框边就停，框里不露空；松手橡皮筋弹回。
    if (want('pan')) {
      const f0 = await facts(page);
      const c = { x: f0.boxClient.x + f0.boxClient.w / 2, y: f0.boxClient.y + f0.boxClient.h / 2 };
      const before = await editRow(page, stem);
      await sampleStart(page);
      await moveTimerStart(page);
      const panX = Math.max(600, Math.ceil((f0.rect.x / f0.rect.w) * f0.boxClient.w + 180));
      const panY = Math.max(500, Math.ceil((f0.rect.y / f0.rect.h) * f0.boxClient.h + 180));
      await drag(page, kind, c, { x: c.x + panX, y: c.y + panY }, 20);
      const timing = await moveTimerStop(page);
      await idle(page);
      const samp = await sampleStop(page);
      const after = await editRow(page, stem);
      const f1 = await facts(page);
      g.panToEdge = {
        rectX: after.crop.rect[0],
        rectY: after.crop.rect[1],
        atEdge: after.crop.rect[0] < 1e-6 && after.crop.rect[1] < 1e-6,
        sameSize: Math.abs(after.crop.rect[2] - before.crop.rect[2]) < 1e-6,
        revDelta: after.rev - before.rev,
        uncovered: samp.uncovered,
        rubberShift: Math.round(Math.max(...samp.samples.map((s) => Math.abs(s.box[0] - f0.box.x)))),
        fill: fillOf(f1),
        moveHandlerMs: timing,
      };
    }

    // 3. 放大（捏合 / Ctrl+滚轮）收紧，缩小放宽到照片边为止。
    if (want('zoom')) {
      const f0 = await facts(page);
      const before = await editRow(page, stem);
      const c = { x: f0.boxClient.x + f0.boxClient.w / 2, y: f0.boxClient.y + f0.boxClient.h / 2 };
      await sampleStart(page);
      if (touch) await new Touch(page).pinch(c, 60, 180, 12);
      else await ctrlWheel(page, c.x, c.y, -25, 6);
      await idle(page);
      const zIn = await editRow(page, stem);
      if (touch) await new Touch(page).pinch(c, 220, 30, 16);
      else await ctrlWheel(page, c.x, c.y, 25, 40);
      await idle(page);
      const samp = await sampleStop(page);
      const zOut = await editRow(page, stem);
      const f1 = await facts(page);
      const pxW = zOut.crop.rect[2] * f1.canvas.w;
      const pxH = zOut.crop.rect[3] * f1.canvas.h;
      g.zoom = {
        inTighter: zIn.crop.rect[2] < before.crop.rect[2] - 0.01,
        inRevDelta: zIn.rev - before.rev,
        outLooser: zOut.crop.rect[2] > zIn.crop.rect[2] + 0.01,
        outReachesPhotoEdge: Math.abs(zOut.crop.rect[3] - 1) < 1e-4 || Math.abs(zOut.crop.rect[2] - 1) < 1e-4,
        ratioHeld: Math.abs(pxW / pxH - 4 / 5) < 2e-3,
        uncovered: samp.uncovered,
        minScaleDuringRubber: touch ? Math.round(Math.min(...samp.samples.map((s) => s.s)) * 1e5) / 1e5 : null,
        fill: fillOf(f1),
      };
    }

    // 4. 收紧以后在边距上往外拖手柄：照片实时缩小，裁剪在照片里变大，比例不变。
    if (want('handleOut')) {
      await zoomInBy(page, kind, 2.2);
      const f0 = await facts(page);
      const before = await editRow(page, stem);
      const from = handleCentre(f0, 'r');
      const edge = await page.evaluate(() => innerWidth);
      const to = { x: Math.min(edge - 2, from.x + 200), y: from.y };
      let mid = null;
      await sampleStart(page);
      await drag(page, kind, from, to, 16, {
        beforeUp: async () => {
          await frames(page, 2);
          mid = await facts(page);
        },
      });
      await idle(page);
      const samp = await sampleStop(page);
      const after = await editRow(page, stem);
      const pxW = after.crop.rect[2] * f0.canvas.w;
      const pxH = after.crop.rect[3] * f0.canvas.h;
      g.handleOutAtMargin = {
        startTouchesMargin: fillOf(f0).touch <= 2,
        looser: after.crop.rect[2] > before.crop.rect[2] + 0.005,
        growth: Math.round((after.crop.rect[2] / before.crop.rect[2]) * 1000) / 1000,
        photoShrankLive: mid.view.s < f0.view.s - 1e-6,
        // 框贴到边距的那一边钉住：手机上是右边，电脑上 4:5 框先碰到上下边距（锁比例时上下跟着长）。
        edgePinned: fillOf(mid).touch <= 2 && fillOf(mid).inside,
        ratioHeld: Math.abs(pxW / pxH - 4 / 5) < 2e-3,
        uncovered: samp.uncovered,
        revDelta: after.rev - before.rev,
      };
    }

    // 5. 框在屏幕上还有空时往外拖：先在屏幕上变大，到边距后接着缩照片，同一次拖动不跳。
    if (want('handleRoom')) {
      await selectPreset(page, 'free', null);
      await zoomInBy(page, kind, 2.5);
      // 先收小一点，框离开下边距
      const fA = await facts(page);
      await drag(page, kind, handleCentre(fA, 'b'), { x: fA.boxClient.x + fA.boxClient.w / 2, y: fA.boxClient.y + fA.boxClient.h * 0.5 }, 10);
      await idle(page);
      const f0 = await facts(page);
      const before = await editRow(page, stem);
      const from = handleCentre(f0, 'b');
      const bottom = f0.pvClient.y + f0.pvClient.h;
      await sampleStart(page);
      await drag(page, kind, from, { x: from.x, y: Math.min(bottom + 60, (await page.evaluate(() => innerHeight)) - 2) }, 30);
      await idle(page);
      const samp = await sampleStop(page);
      const after = await editRow(page, stem);
      const bottoms = samp.samples.filter((s) => s.gesture === 'resize').map((s) => s.box[1] + s.box[3]);
      let maxJump = 0;
      for (let i = 1; i < bottoms.length; i += 1) maxJump = Math.max(maxJump, Math.abs(bottoms[i] - bottoms[i - 1]));
      const scales = samp.samples.filter((s) => s.gesture === 'resize').map((s) => s.s);
      g.handleOutWithRoom = {
        roomAtStart: f0.pv.h - MARGIN - (f0.boxDom.y + f0.boxDom.h) > 20,
        grewOnScreenThenScaled: scales.length > 2 && scales[0] === scales[1] && scales[scales.length - 1] < scales[0] - 1e-9,
        bottomReachedMargin: bottoms.length > 0 && Math.abs(bottoms[bottoms.length - 1] - (f0.pv.h - MARGIN)) <= 1,
        heightGrew: after.crop.rect[3] > before.crop.rect[3] + 0.01,
        widthSame: Math.abs(after.crop.rect[2] - before.crop.rect[2]) < 1e-6,
        maxStepPx: Math.round(maxJump * 10) / 10,
        uncovered: samp.uncovered,
      };
    }

    // 6. 放大后换比例：最大框留在原来裁剪的中心（放得下的话），然后回弹。
    if (want('preset')) {
      await selectPreset(page, '1:1', null);
      await zoomInBy(page, kind, 2.5);
      const f0 = await facts(page);
      const c = { x: f0.boxClient.x + f0.boxClient.w / 2, y: f0.boxClient.y + f0.boxClient.h / 2 };
      await drag(page, kind, c, { x: c.x + 60, y: c.y }, 8);
      await idle(page);
      const before = (await editRow(page, stem)).crop.rect;
      const cx0 = before[0] + before[2] / 2;
      await selectPreset(page, '4:5', 'portrait');
      const after = (await editRow(page, stem)).crop.rect;
      const cx1 = after[0] + after[2] / 2;
      const f1 = await facts(page);
      g.presetRecentre = {
        centreBefore: Math.round(cx0 * 1e4) / 1e4,
        centreAfter: Math.round(cx1 * 1e4) / 1e4,
        keptCentreOrEdge: Math.abs(cx1 - cx0) < 1e-3 || after[0] < 1e-6 || after[0] + after[2] > 1 - 1e-6,
        notCentred: Math.abs(cx1 - 0.5) > 0.01,
        fill: fillOf(f1),
      };
      await selectPreset(page, 'xpan-65-24', 'landscape');
      await selectPreset(page, 'xpan-65-24', 'portrait');
      const f2 = await facts(page);
      g.flipFill = fillOf(f2);
    }

    // 7. 拉直：放大后拖拉直尺，框在屏幕上不动，每一帧框里不露空，松手不跳。
    if (want('straighten')) {
      await selectPreset(page, '3:2', 'landscape');
      await zoomInBy(page, kind, 1.8);
      const f0 = await facts(page);
      const ruler = await page.locator('.editor .crop-panel .ruler').first().boundingBox();
      await sampleStart(page);
      let atRelease = null;
      const rc = { x: ruler.x + ruler.width / 2, y: ruler.y + ruler.height / 2 };
      await mouseDrag(page, rc, { x: rc.x - Math.min(ruler.width / 2 - 8, 300), y: rc.y }, 16, {
        beforeUp: async () => {
          atRelease = await facts(page);
        },
      });
      await page.waitForFunction((s) => Math.abs(window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? 0) > 0.5, stem, { timeout: 30_000 });
      await idle(page);
      const samp = await sampleStop(page);
      const f1 = await facts(page);
      const boxes = samp.samples.map((s) => s.box);
      const drift = Math.max(...boxes.map((b) => Math.max(Math.abs(b[0] - f0.box.x), Math.abs(b[1] - f0.box.y), Math.abs(b[2] - f0.box.w), Math.abs(b[3] - f0.box.h))));
      g.straightenZoomed = {
        angle: f1.angle,
        boxDriftPx: Math.round(drift * 100) / 100,
        uncovered: samp.uncovered,
        releaseJumpPx: Math.round(Math.max(Math.abs(atRelease.box.x - f1.box.x), Math.abs(atRelease.box.w - f1.box.w), Math.abs(atRelease.view.ox - f1.view.ox), Math.abs(atRelease.view.oy - f1.view.oy)) * 100) / 100,
      };
      // −45°..45° 扫一遍，平移和缩放时也不露空（电脑用键盘把拉直尺推到头，不用一次次拖）。
      if (kind === 'desk') {
        let bad = 0;
        let checked = 0;
        let worst = 0;
        for (const deg of [-45, -30, -12, 12, 30, 45]) {
          for (let i = 0; i < 6; i += 1) {
            const cur = (await editRow(page, stem)).geometry.straighten;
            if (Math.abs(cur - deg) < 3) break;
            const box = await page.locator('.editor .crop-panel .ruler').first().boundingBox();
            const span = Math.min(box.width / 2 - 8, Math.abs(deg - cur) * 18);
            const dir = deg > cur ? -1 : 1;
            const c2 = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
            await sampleStart(page);
            await mouseDrag(page, c2, { x: c2.x + dir * span, y: c2.y }, 10);
            await page.waitForFunction(({ s, prev }) => (window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? prev) !== prev, { s: stem, prev: cur }, { timeout: 30_000 }).catch(() => {});
            await idle(page);
            const sm = await sampleStop(page);
            bad += sm.uncovered;
            checked += sm.frames;
            worst = Math.max(worst, sm.maxOvershootCss);
            if (sm.uncovered) (g.sweepBad ??= []).push(...sm.samples.filter((x) => !x.covered).slice(0, 3).map((x) => ({ phase: 'ruler', ...x })));
          }
          const f = await facts(page);
          const c3 = { x: f.boxClient.x + f.boxClient.w / 2, y: f.boxClient.y + f.boxClient.h / 2 };
          await sampleStart(page);
          await mouseDrag(page, c3, { x: c3.x + 500, y: c3.y - 400 }, 10);
          await idle(page);
          await ctrlWheel(page, c3.x, c3.y, 25, 20);
          await idle(page);
          const sm = await sampleStop(page);
          bad += sm.uncovered;
          checked += sm.frames;
          worst = Math.max(worst, sm.maxOvershootCss);
          if (sm.uncovered) (g.sweepBad ??= []).push(...sm.samples.filter((x) => !x.covered).slice(0, 3).map((x) => ({ phase: 'panzoom', ...x })));
        }
        g.straightenSweep = { angleReached: (await editRow(page, stem)).geometry.straighten, uncovered: bad, frames: checked, maxOvershootCss: Math.round(worst * 1000) / 1000 };
      }
      await page.locator('.editor .crop-panel .ruler').first().dblclick();
      await page.waitForFunction((s) => Math.abs(window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? 99) < 0.05, stem, { timeout: 30_000 });
      await idle(page);
    }

    // 8. 长按看原图：放大后按住不动，视图不变。
    if (want('hold')) {
      await zoomInBy(page, kind, 1.6);
      const f0 = await facts(page);
      const c = { x: f0.boxClient.x + f0.boxClient.w / 2, y: f0.boxClient.y + f0.boxClient.h / 2 };
      let holding = null;
      let during = null;
      if (touch) {
        const t = new Touch(page);
        await t.send('touchStart', [c]);
        await page.waitForTimeout(700);
        holding = await page.evaluate(() => Boolean(document.querySelector('.editor .holding')) || [...document.querySelectorAll('.editor .tag')].some((n) => n.textContent === '原图'));
        during = await facts(page);
        await t.send('touchEnd', []);
      } else {
        await page.mouse.move(c.x, c.y);
        await page.mouse.down();
        await page.waitForTimeout(700);
        holding = await page.evaluate(() => Boolean(document.querySelector('.editor .holding')) || [...document.querySelectorAll('.editor .tag')].some((n) => n.textContent === '原图'));
        during = await facts(page);
        await page.mouse.up();
      }
      await idle(page);
      g.holdZoomed = {
        holding,
        sameView: Math.abs(during.view.s - f0.view.s) < 1e-9 && Math.abs(during.view.ox - f0.view.ox) < 0.5 && Math.abs(during.view.oy - f0.view.oy) < 0.5,
        zoomed: f0.view.s > 1.2 * (Math.min(f0.pv.w / f0.canvas.w, f0.pv.h / f0.canvas.h)),
      };
    }

    // 9. 打断：拖到一半换工具、改窗口、换照片，都不提交；回来时框居中最大。
    if (want('interrupt')) {
      const f0 = await facts(page);
      const before = await editRow(page, stem);
      const c = { x: f0.boxClient.x + f0.boxClient.w / 2, y: f0.boxClient.y + f0.boxClient.h / 2 };
      // a) 拖到一半切到「调整」
      await drag(page, kind, c, { x: c.x + 80, y: c.y + 40 }, 8, {
        beforeUp: async () => {
          await page.evaluate(() => document.querySelector('.editor .toolbar .tbtn[data-tool="adjust"]')?.click());
          await frames(page, 2);
        },
      });
      await frames(page, 4);
      const afterTab = await editRow(page, stem);
      const media = await page.evaluate(() => [...document.querySelectorAll('.editor .stage .pv canvas')].map((n) => n.style.transform || ''));
      g.interruptTab = { revDelta: afterTab.rev - before.rev, sameCrop: JSON.stringify(afterTab.crop) === JSON.stringify(before.crop), mediaCleared: media.every((t) => t === '') };
      await enterCrop(page);
      g.interruptTab.fillBack = fillOf(await facts(page));

      // b) 拖到一半改窗口大小（转屏 / 分屏）
      const vp = SURFACES[kind].viewport;
      const f1 = await facts(page);
      const c1 = { x: f1.boxClient.x + f1.boxClient.w / 2, y: f1.boxClient.y + f1.boxClient.h / 2 };
      await drag(page, kind, c1, { x: c1.x + 70, y: c1.y + 30 }, 8, {
        beforeUp: async () => {
          await page.setViewportSize({ width: vp.width - 120, height: vp.height - 60 });
          await frames(page, 6);
        },
      });
      await frames(page, 6);
      await idle(page);
      const afterResize = await editRow(page, stem);
      g.interruptResize = { revDelta: afterResize.rev - before.rev, sameCrop: JSON.stringify(afterResize.crop) === JSON.stringify(before.crop), fill: fillOf(await facts(page)) };
      await page.setViewportSize(vp);
      await frames(page, 6);
      await idle(page);
      g.interruptResize.fillRestored = fillOf(await facts(page));

      // c) 松手后回弹动画进行中离开裁剪页：提交照常（手势已经结束），照片画布的变换清掉，回来时居中最大。
      const f2 = await facts(page);
      const from = handleCentre(f2, 'tl');
      await drag(page, kind, from, { x: from.x + f2.boxClient.w * 0.3, y: from.y + f2.boxClient.h * 0.3 }, 8);
      await page.evaluate(() => document.querySelector('.editor .toolbar .tbtn[data-tool="adjust"]')?.click());
      await frames(page, 30);
      const media2 = await page.evaluate(() => [...document.querySelectorAll('.editor .stage .pv canvas')].map((n) => n.style.transform || ''));
      const afterAnim = await editRow(page, stem);
      await enterCrop(page);
      g.interruptAnim = { committed: afterAnim.rev === before.rev + 1, mediaCleared: media2.every((t) => t === ''), fillBack: fillOf(await facts(page)) };

      // d) 拖到一半换照片（电脑用 →，手机没有键盘：胶片条 / 返回照片页再进另一张）
      const before2 = await editRow(page, stem);
      const f3 = await facts(page);
      const c3 = { x: f3.boxClient.x + f3.boxClient.w / 2, y: f3.boxClient.y + f3.boxClient.h / 2 };
      await drag(page, kind, c3, { x: c3.x - 60, y: c3.y }, 8, {
        beforeUp: async () => {
          await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
          await page.waitForFunction((s) => document.querySelector('.editor')?.dataset.photo !== s, stem, { timeout: 30_000 });
          await frames(page, 4);
        },
      });
      await frames(page, 6);
      const afterSwap = await editRow(page, stem);
      g.interruptPhoto = { changedPhoto: (await page.locator('.editor').getAttribute('data-photo')) !== stem, revDelta: afterSwap.rev - before2.rev, sameCrop: JSON.stringify(afterSwap.crop) === JSON.stringify(before2.crop) };
      await openPhoto(page, stem, gpu);
      await enterCrop(page);
    }

    // 11. 审查（PR #201）补的三处竞态。
    if (want('races')) {
      await selectPreset(page, '3:2', 'landscape');
      const ruler = await page.locator('.editor .crop-panel .ruler').first().boundingBox();
      const rc = { x: ruler.x + ruler.width / 2, y: ruler.y + ruler.height / 2 };
      // 按下拉直尺那一刻（window 捕获阶段，早于尺子自己的处理器）回弹是不是还在播。
      await page.evaluate(() => {
        window.__refitAtPress = null;
        window.addEventListener('pointerdown', () => {
          if (window.__refitAtPress === null) window.__refitAtPress = Boolean(window.__gxrCropView?.()?.refit);
        }, { capture: true });
      });
      // a) 拖角松手，回弹还在播时就按住拉直尺拖：一按下回弹直接到终点，之后框在屏幕上不动。回弹是 280 ms，抢不到就再来一次。
      let race = null;
      for (let attempt = 0; attempt < 3 && !race?.refitAtPress; attempt += 1) {
        await page.locator('.editor .crop-panel .ruler').first().dblclick();
        await page.waitForFunction((s) => Math.abs(window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? 99) < 0.05, stem, { timeout: 30_000 });
        await selectPreset(page, 'original', null);
        await selectPreset(page, '3:2', 'landscape');
        const f0 = await facts(page);
        const from = handleCentre(f0, 'br');
        await drag(page, kind, from, { x: f0.boxClient.x + f0.boxClient.w * 0.55, y: f0.boxClient.y + f0.boxClient.h * 0.55 }, 6);
        await page.evaluate(() => {
          window.__refitAtPress = null;
        });
        await page.mouse.move(rc.x, rc.y);
        await page.mouse.down();
        await frames(page, 1);
        const pressed = await facts(page);
        await sampleStart(page);
        for (let i = 1; i <= 10; i += 1) {
          await page.mouse.move(rc.x - i * 14, rc.y);
          await frames(page, 1);
        }
        const samp = await sampleStop(page);
        await page.mouse.up();
        await page.waitForFunction((s) => Math.abs(window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? 0) > 0.3, stem, { timeout: 30_000 });
        await idle(page);
        const drift = Math.max(0, ...samp.samples.map((x) => Math.max(...x.box.map((v, i) => Math.abs(v - [pressed.box.x, pressed.box.y, pressed.box.w, pressed.box.h][i])))));
        race = {
          attempt,
          refitAtPress: await page.evaluate(() => window.__refitAtPress === true),
          settledAtPress: !pressed.refit,
          angle: (await editRow(page, stem)).geometry.straighten,
          boxDriftPx: Math.round(drift * 100) / 100,
          uncovered: samp.uncovered,
          fill: fillOf(await facts(page)),
        };
      }
      g.raceRefitRuler = race;
      await page.locator('.editor .crop-panel .ruler').first().dblclick();
      await page.waitForFunction((s) => Math.abs(window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? 99) < 0.05, stem, { timeout: 30_000 });
      await idle(page);

      // b) 电脑：Ctrl+滚轮放大，300 ms 提交前就按住拉直尺（按下会先把滚轮提交出去）拖、停住。开发构建的钩子把提交结果拖后 2.5 s，
      //    保证结果在停住以后才回来：拉的角度不能被冲掉，松手照样提交。
      if (!touch) {
        await selectPreset(page, 'original', null);
        await selectPreset(page, '3:2', 'landscape');
        const before = await editRow(page, stem);
        const f1 = await facts(page);
        await page.evaluate(() => {
          window.__gxrCropCommitDelayMs = 2500;
        });
        await ctrlWheel(page, f1.boxClient.x + f1.boxClient.w / 2, f1.boxClient.y + f1.boxClient.h / 2, -25, 3);
        await page.mouse.move(rc.x, rc.y);
        await page.mouse.down();
        for (let i = 1; i <= 8; i += 1) {
          await page.mouse.move(rc.x - i * 12, rc.y);
          await frames(page, 1);
        }
        const atMove = await page.evaluate((s) => ({ rev: window.__gxrEdits?.().find((r) => r.stem === s)?.rev, angle: window.__gxrCropView?.()?.angle }), stem);
        await page.waitForFunction(({ s, rev }) => (window.__gxrEdits?.().find((r) => r.stem === s)?.rev ?? rev) > rev, { s: stem, rev: before.rev }, { timeout: 30_000 });
        await frames(page, 4);
        const heldAfterReply = (await facts(page)).angle;
        await page.evaluate(() => {
          window.__gxrCropCommitDelayMs = 0;
        });
        await page.mouse.up();
        await page.waitForFunction((s) => Math.abs(window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? 0) > 0.3, stem, { timeout: 10_000 }).catch(() => {});
        await idle(page);
        const after = await editRow(page, stem);
        g.raceWheelRuler = { held: atMove.angle, heldAfterReply, saved: after.geometry.straighten, replyAfterMove: atMove.rev === before.rev, wheelCommitted: after.crop.rect[2] < before.crop.rect[2] - 0.005 };
        await page.locator('.editor .crop-panel .ruler').first().dblclick();
        await page.waitForFunction((s) => Math.abs(window.__gxrEdits?.().find((r) => r.stem === s)?.geometry?.straighten ?? 99) < 0.05, stem, { timeout: 30_000 });
        await idle(page);
      }

      // c) 放大后直接换照片：显卡的放大倍数要还原成 1，不能留给下一张。
      await zoomInBy(page, kind, 2.2);
      const mode = (await facts(page)).mode;
      const boosted = await page.evaluate(() => window.__gxrPresentBoost ?? null);
      await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
      await page.waitForFunction((s) => document.querySelector('.editor')?.dataset.photo !== s, stem, { timeout: 30_000 });
      await frames(page, 4);
      g.raceBoost = { mode, boosted, afterSwap: await page.evaluate(() => window.__gxrPresentBoost ?? null) };
      await openPhoto(page, stem, gpu);
      await enterCrop(page);
    }

    // 10. 「原始」一步回到整张。
    if (want('original')) {
      await selectPreset(page, '1:1', null);
      await zoomInBy(page, kind, 2.5);
      const before = await editRow(page, stem);
      await page.locator('.editor .crop-panel .chips button[data-preset="original"]').first().click();
      await page.waitForFunction((s) => {
        const row = window.__gxrEdits?.().find((r) => r.stem === s);
        return row && (row.crop === null || row.crop.preset === 'original');
      }, stem, { timeout: 30_000 });
      await idle(page);
      const after = await editRow(page, stem);
      const rect = after.crop?.rect ?? [0, 0, 1, 1];
      g.original = { revDelta: after.rev - before.rev, whole: rect.every((v, i) => Math.abs(v - [0, 0, 1, 1][i]) < 1e-6), fill: fillOf(await facts(page)) };
    }

    // 11. 电脑：Ctrl+滚轮一串只提交一次，框不动；+ / − 键也能缩放。
    if (!touch && want('wheel')) {
      await selectPreset(page, '3:2', 'landscape');
      const f0 = await facts(page);
      const before = await editRow(page, stem);
      const c = { x: f0.boxClient.x + f0.boxClient.w * 0.7, y: f0.boxClient.y + f0.boxClient.h * 0.3 };
      await sampleStart(page);
      await ctrlWheel(page, c.x, c.y, -25, 8);
      await idle(page);
      const samp = await sampleStop(page);
      const mid = await editRow(page, stem);
      const boxes = samp.samples.map((s) => s.box);
      const drift = Math.max(...boxes.map((b) => Math.max(Math.abs(b[0] - f0.box.x), Math.abs(b[2] - f0.box.w))));
      await page.locator('.editor .stage').first().hover();
      await page.keyboard.press('-');
      await page.keyboard.press('-');
      await page.waitForTimeout(400);
      await idle(page);
      const after = await editRow(page, stem);
      g.wheel = { revDelta: mid.rev - before.rev, tighter: mid.crop.rect[2] < before.crop.rect[2] - 0.01, boxDriftPx: Math.round(drift * 100) / 100, uncovered: samp.uncovered, keyLooser: after.crop.rect[2] > mid.crop.rect[2] + 0.005, keyRevDelta: after.rev - mid.rev };
      // 不按键的滚轮平移照片。
      const f1 = await facts(page);
      await page.mouse.move(f1.boxClient.x + 10, f1.boxClient.y + 10);
      await page.mouse.wheel(300, 0);
      await page.waitForTimeout(400);
      await idle(page);
      const panned = await editRow(page, stem);
      g.wheel.plainPans = panned.crop.rect[0] > after.crop.rect[0] + 0.001 || panned.crop.rect[0] > 1 - panned.crop.rect[2] - 1e-6;
    }
  } finally {
    await ctx.close();
  }
}

async function zoomInBy(page, kind, factor) {
  const f = await facts(page);
  const c = { x: f.boxClient.x + f.boxClient.w / 2, y: f.boxClient.y + f.boxClient.h / 2 };
  if (SURFACES[kind].touch > 0) await new Touch(page).pinch(c, 80, 80 * factor, 10);
  else await ctrlWheel(page, c.x, c.y, -25, Math.ceil(Math.log(factor) / 0.25));
  await idle(page);
}

// ---------------------------------------------------------------- no GPU + 半格

async function stillSurface(browser) {
  const { ctx, page } = await newPage(browser, 'phone', { gpu: false });
  try {
    await openPhoto(page, manifest.land, false);
    await enterCrop(page);
    await selectPreset(page, '4:5', 'portrait');
    const f0 = await facts(page);
    const c = { x: f0.boxClient.x + f0.boxClient.w / 2, y: f0.boxClient.y + f0.boxClient.h / 2 };
    await sampleStart(page);
    await new Touch(page).drag(c, { x: c.x + 500, y: c.y }, 12);
    await idle(page);
    const samp = await sampleStop(page);
    const row = await editRow(page, manifest.land);
    out.gestures.still = { fill: fillOf(f0), panToEdge: row.crop.rect[0] < 1e-6, uncovered: samp.uncovered, stillShown: await page.evaluate(() => !document.querySelector('.editor .stage canvas.still')?.hidden) };
    if (manifest.diptych) {
      await openPhoto(page, manifest.diptych, false);
      await enterCrop(page);
      await selectPreset(page, '1:1', null);
      const f1 = await facts(page);
      const c1 = { x: f1.boxClient.x + f1.boxClient.w / 2, y: f1.boxClient.y + f1.boxClient.h / 2 };
      await new Touch(page).drag(c1, { x: c1.x - 300, y: c1.y }, 10);
      await idle(page);
      const r = await editRow(page, manifest.diptych);
      out.gestures.diptych = {
        title: await page.evaluate(() => document.querySelector('.editor .nav')?.textContent?.includes('半格') ?? false),
        fill: fillOf(f1),
        panned: r.crop.rect[0] > 0.2,
      };
    }
  } finally {
    await ctx.close();
  }
}

// ---------------------------------------------------------------- WebKit timing

async function webkitTiming() {
  const executablePath = webkitExecutable();
  if (!executablePath) {
    out.timing.webkit = { skipped: 'pinned WebKit missing' };
    return;
  }
  const browser = await webkit.launch({ executablePath });
  try {
    const ctx = await browser.newContext({ viewport: SURFACES.phone.viewport, deviceScaleFactor: 3, hasTouch: true, isMobile: true, userAgent: IPHONE_UA });
    await ctx.addInitScript({ content: touchInit(1) });
    const page = await ctx.newPage();
    page.on('pageerror', (err) => out.pageErrors.push(`webkit: ${redact(err.message)}`));
    await page.goto(URL0, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.app[data-core="1"]', { timeout: 90_000 });
    await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.files);
    await page.waitForFunction((n) => document.querySelectorAll('.cell').length >= n && !document.querySelector('.nav small')?.textContent?.includes('正在读取'), manifest.files.length, { timeout: 120_000 });
    const gpu = await page.evaluate(() => Boolean(navigator.gpu));
    await openPhoto(page, manifest.land, gpu);
    await enterCrop(page);
    await selectPreset(page, '4:5', 'portrait');
    const f0 = await facts(page);
    const c = { x: f0.boxClient.x + f0.boxClient.w / 2, y: f0.boxClient.y + f0.boxClient.h / 2 };
    // 每帧一个指针移动（真机上手指就是这样来的），量 rAF 间隔；同时数有多少次移动在处理器里当场改了框 / 照片（同一帧更新）。
    await page.evaluate(() => {
      window.__ft = [];
      window.__ftOn = true;
      window.__same = { moves: 0, updated: 0 };
      let last = 0;
      const tick = (t) => {
        if (!window.__ftOn) return;
        if (last) window.__ft.push(t - last);
        last = t;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      const media = () => document.querySelector('.editor .stage canvas.still:not([hidden]), .editor .stage canvas.gpu:not([hidden])');
      window.addEventListener('pointermove', () => { window.__sameBefore = media()?.style.transform ?? ''; }, true);
      window.addEventListener('pointermove', () => {
        window.__same.moves += 1;
        if ((media()?.style.transform ?? '') !== window.__sameBefore) window.__same.updated += 1;
      }, false);
    });
    await moveTimerStart(page);
    await page.mouse.move(c.x, c.y);
    await page.mouse.down();
    for (let i = 1; i <= 60; i += 1) {
      await page.mouse.move(c.x + i * 4, c.y + i * 2);
      await frames(page, 1);
    }
    await page.mouse.up();
    const handler = await moveTimerStop(page);
    const ft = await page.evaluate(() => {
      window.__ftOn = false;
      const v = window.__ft.slice(2).sort((a, b) => a - b);
      const q = (p) => (v.length ? Math.round(v[Math.min(v.length - 1, Math.floor(p * v.length))] * 10) / 10 : null);
      return { n: v.length, p50: q(0.5), p95: q(0.95), max: q(1), over33: v.filter((x) => x > 33.4).length, sameFrame: window.__same };
    });
    out.timing.webkit = { gpu, moveHandlerMs: handler, frameMs: ft };
    await ctx.close();
  } finally {
    await browser.close();
  }
}

try {
  const browser = await launchPinnedChromium({ args: GPU_ARGS });
  try {
    let canPresent = manifest.gpu ?? true;
    if (manifest.gpu === undefined && process.platform !== 'darwin' && process.env.GXR_REQUIRE_GPU_TEST !== '1') {
      const probe = await browser.newPage();
      await probe.goto(URL0, { waitUntil: 'domcontentloaded' });
      canPresent = await canPresentWebGpuCanvas(probe);
      await probe.close();
    }
    for (const kind of manifest.fill ?? Object.keys(SURFACES)) await fillSurface(browser, kind, canPresent);
    for (const kind of manifest.gestures ?? ['phone', 'desk']) await gestureSurface(browser, kind, canPresent);
    if (manifest.still !== false) await stillSurface(browser);
  } finally {
    await browser.close();
  }
  if (manifest.webkit !== false) await webkitTiming();
} catch (err) {
  out.error = redact(err?.stack ?? err);
}
writeFileSync(manifest.out, JSON.stringify(out));
console.log(JSON.stringify({ done: true, error: out.error ? out.error.split('\n')[0] : null }));
