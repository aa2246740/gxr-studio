// 在独立的浏览器上下文里验收真实控件、编辑记录和预览，不向输出写入照片或令牌。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath ?? 0, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();
const browser = await launchPinnedChromium({
  args: ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'],
});

async function layout(page, selector) {
  const overflow = await page.evaluate((query) => {
    const errors = [];
    if (document.documentElement.scrollWidth > innerWidth) errors.push('document');
    for (const node of document.querySelectorAll(query)) {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      if (rect.left < -1 || rect.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1) {
        errors.push([node.className, node.scrollWidth, node.clientWidth]);
      }
    }
    return errors;
  }, selector);
  assert.deepEqual(overflow, []);
}

async function drag(page, slider) {
  await slider.scrollIntoViewIfNeeded();
  const box = await slider.boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.4, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.76, y, { steps: 4 });
  await page.mouse.up();
  const value = Number(await slider.inputValue());
  assert.ok(value > 70 && value < 85);
  return value;
}

async function desktop(page) {
  const origin = 'http://127.0.0.1:' + manifest.port;
  await page.goto(origin + '/?token=' + manifest.token);
  await page.evaluate(() => localStorage.setItem('gxr-studio.gpu-preview', 'on'));
  await page.goto(origin + '/?open=1#/photo/' + manifest.photo);
  await page.locator('#tab-creative').click();
  const panel = page.locator('.creative-panel');
  await panel.waitFor();
  assert.match(await panel.innerText(), /原始 RAW/);
  await page.locator('#tab-adjust').click();
  await page.keyboard.press('k');
  assert.equal(await page.locator('#tab-creative').getAttribute('aria-selected'), 'true');
  await page.locator('.pv-gpu').waitFor();
  const renders = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/render')) renders.push(request.method());
  });
  await page.evaluate(async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    if (engine.geoTex !== null) throw new Error('空效果不应分配中间纹理');
    window.frameCounts = { color: 0, geo: 0, creative: 0 };
    for (const [object, method, key] of [[engine, 'encodeColor', 'color'], [engine, 'encodeGeo', 'geo'], [engine.creative, 'encode', 'creative']]) {
      const original = object[method].bind(object);
      object[method] = (...args) => {
        window.frameCounts[key]++;
        return original(...args);
      };
    }
  });
  const click = (name) => panel.getByRole('button', { name, exact: true }).click();
  await click('HDF 柔光');
  await page.waitForFunction(() => window.frameCounts.creative > 0);
  const before = await page.evaluate(() => window.frameCounts);
  assert.ok(before.geo > 0);
  await page.locator('#tab-creative .mod').waitFor();
  for (const level of ['1', '2', '3']) await click(level);
  const slider = panel.getByRole('slider');
  const strength = await drag(page, slider);
  assert.equal(await panel.locator('output').innerText(), strength + '%');
  await page.locator('#tb-edit button[title^="撤销"]').click();
  assert.equal(await slider.inputValue(), '100');
  await click('电影红晕');
  await click('漏光');
  const input = panel.getByRole('spinbutton');
  const initial = Number(await input.inputValue());
  assert.ok(initial >= 1 && initial <= 65535);
  await click('HDF 柔光');
  await click('漏光');
  assert.equal(Number(await input.inputValue()), initial);
  await input.fill('0');
  await input.press('Enter');
  assert.equal(Number(await input.inputValue()), initial);
  await input.fill('41293');
  await input.press('Enter');
  await click('换一次漏光');
  assert.notEqual(await input.inputValue(), '41293');
  await page.locator('#tb-edit button[title^="撤销"]').click();
  assert.equal(await input.inputValue(), '41293');
  await page.waitForFunction(async (id) => {
    const edit = await (await fetch('/api/photos/' + id + '/edit')).json();
    return edit.creative?.kind === 'light_leak' && edit.creative.seed === 41293;
  }, manifest.photo);
  const after = await page.evaluate(() => window.frameCounts);
  assert.ok(after.creative > before.creative);
  assert.equal(after.geo, before.geo);
  assert.equal(after.color, before.color);
  assert.deepEqual(renders, []);
  await page.waitForFunction(async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    if (engine.pending) return false;
    const histogram = await engine.histogram();
    if (!histogram || histogram.version !== engine.contentVersion) return false;
    const { data, w, h } = await engine.readback();
    const red = new Uint32Array(256);
    for (let y = 0; y < h; y += histogram.stride) {
      for (let x = 0; x < w; x += histogram.stride) red[data[(y * w + x) * 4]]++;
    }
    return red.every((count, i) => histogram.counts[i] === count);
  });
  await layout(page, '.tooltabs, .tooltabs button, .creative-panel, .creative-panel button');
  if (process.env.GXR_CREATIVE_SHOTS) {
    await page.locator('.panel').first().screenshot({ path: process.env.GXR_CREATIVE_SHOTS + '/desktop.png' });
  }
  await page.reload();
  await page.locator('#tab-creative').click();
  await input.waitFor();
  assert.equal(await input.inputValue(), '41293');
  await page.waitForFunction(async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    return engine?.geoTex && !engine.pending && engine.look.creative?.seed === 41293;
  });
  await click('重置创意效果');
  await page.locator('#tab-creative .mod').waitFor({ state: 'hidden' });
  await page.waitForFunction(async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    return engine && !engine.pending && !engine.geoTex;
  });
  await page.locator('#tab-frame').click();
  for (const [id, label] of [['camera_white', '机内白边'], ['camera_film', '机内胶片']]) {
    const card = page.locator('.fcard[data-style="' + id + '"]');
    assert.equal(await card.locator('.nm').innerText(), label);
    await card.click();
    await page.locator('.fcard[data-style="' + id + '"][aria-pressed="true"]').waitFor();
  }

  // 关闭 GPU 后 JPG 仍能通过服务器预览创意效果。
  const jpg = await page.evaluate(async () => {
    localStorage.setItem('gxr-studio.gpu-preview', 'off');
    const photos = await (await fetch('/api/photos')).json();
    return photos.find(photo => photo.has_jpg && !photo.has_raw).id;
  });
  await page.goto(origin + '/?open=jpg#/photo/' + jpg);
  await page.locator('#tab-creative').click();
  await panel.waitFor();
  assert.match(await panel.innerText(), /当前仅有 JPG/);
  const previousUrl = await page.locator('.pv[data-src^="blob:"] .pv-img').getAttribute('src');
  const rendered = page.waitForResponse(response => {
    const request = response.request();
    return request.method() === 'POST' && response.url().includes('/render?') &&
      request.postDataJSON().creative?.kind === 'halation' && response.ok();
  });
  await click('电影红晕');
  await rendered;
  await page.waitForFunction(previous => {
    const img = document.querySelector('.pv .pv-img');
    return img?.src.startsWith('blob:') && img.src !== previous && img.complete && img.naturalWidth > 0;
  }, previousUrl);
}

async function importGrid(page) {
  await page.waitForSelector('.app[data-core="1"]');
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.photos);
  await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell canvas').length === 2);
}

async function mobile(page) {
  const wasm = manifest.mode === 'wasm';
  const ipad = manifest.mode === 'ipad';
  if (wasm) await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }));
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto(url);
  await importGrid(page);
  await page.locator('.gscroll .cell').first().click();
  await page.waitForFunction(() => document.querySelector('.app')?.dataset.settled?.startsWith('R00024'));
  assert.equal(await page.locator('.app').getAttribute('data-gpu'), wasm ? '0' : '1');
  const toolbar = page.locator('.editor .toolbar');
  assert.equal(await toolbar.locator('.tbtn').count(), 5);
  const more = toolbar.locator('[data-tool="more"]');
  await more.click();
  const rows = page.locator(ipad ? '.more-panel .more-row' : '.more-sheet .more-row');
  assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => node.dataset.more)), ['creative', 'frame', 'stamp', 'export']);
  assert.match(await rows.first().innerText(), /创意外观\s*关/);
  await rows.first().click();
  const band = page.locator('.creative-band');
  const click = (name) => band.getByRole('button', { name, exact: true }).click();
  await click('HDF 柔光');
  await click('3');
  assert.match(await more.getAttribute('class'), /edited/);
  assert.match(await band.innerText(), /仅 JPG/);
  if (wasm) {
    await page.waitForFunction(() => {
      const canvas = document.querySelector('canvas.still');
      const pixel = canvas.getContext('2d').getImageData(258, 175, 1, 1).data;
      return pixel[0] > 45;
    });
  } else {
    await page.waitForFunction(() => window.__gxrEngine?.look.creative?.level === 3 && !window.__gxrEngine.pending);
  }
  if (manifest.mode === 'gpu') {
    // 离屏小图应跟随显式参数，生成另一张小图也不能改写舞台或直方图的数据源。
    const parity = await page.evaluate(async () => {
      const engine = window.__gxrEngine;
      const { w, h, data } = await engine.readback();
      const options = { source: engine.currentKey(), geometry: engine.geometry, aspect: null, maxEdge: Math.max(w, h) };
      const active = await engine.thumb({ ...options, look: { creative: { kind: 'hdf', level: 3 } } });
      const off = await engine.thumb({ ...options, look: { creative: null } });
      const present = await engine.readPresent(w, h);
      return {
        matches: data.every((value, i) => value === active.data[i]),
        filtered: data.some((value, i) => value !== off.data[i]),
        intact: data.every((value, i) => value === present.data[i]),
      };
    });
    assert.deepEqual(parity, { matches: true, filtered: true, intact: true });
  }
  const strength = await drag(page, band.getByRole('slider'));
  assert.equal(await band.locator('output').innerText(), strength + '%');
  await click('漏光');
  const readSeed = () => band.locator('.creative-seed').innerText();
  const original = await readSeed();
  await click('换一次');
  const changed = await readSeed();
  assert.notEqual(original, changed);
  await page.locator('.editor [data-act="undo"]:visible').first().click();
  assert.equal(await readSeed(), original);
  await page.locator('.editor [data-act="redo"]:visible').first().click();
  assert.equal(await readSeed(), changed);
  const controls = '.toolbar, .creative-band, .creative-header, .creative-modes, .creative-levels, .creative-band button';
  await layout(page, controls);
  if (!ipad) {
    const dims = await page.locator('.band').evaluate(node => [node.clientHeight, node.querySelector('.band-body').scrollHeight]);
    assert.deepEqual(dims, [128, 128]);
  }
  await page.waitForFunction((seed) => {
    const drafts = JSON.parse(localStorage.getItem('gxr.mobile.edit_drafts_v1') || '{}');
    return Object.values(drafts).some(row => row.creative?.kind === 'light_leak' && '#' + row.creative.seed === seed);
  }, changed);
  if (process.env.GXR_CREATIVE_SHOTS) {
    await page.locator('.band').screenshot({ path: process.env.GXR_CREATIVE_SHOTS + '/' + manifest.mode + '.png' });
  }
  if (manifest.mode === 'gpu') {
    for (const [width, height, mode] of [[844, 390, 'phone-landscape'], [320, 670, 'phone-portrait'], [375, 812, 'phone-portrait']]) {
      await page.setViewportSize({ width, height });
      await page.locator('.app[data-layout="' + mode + '"]').waitFor();
      await layout(page, controls);
      assert.equal(await readSeed(), changed);
    }
  }
  await click('‹ 更多');
  assert.match(await rows.first().innerText(), new RegExp('漏光 · ' + changed));
  await page.reload();
  await importGrid(page);
  await page.locator('[data-act="restore-drafts"]').click();
  await page.locator('.gscroll .cell[data-edited-thumb="1"]').first().click();
  await more.click();
  assert.match(await rows.first().innerText(), new RegExp('漏光 · ' + changed));
}

try {
  const wide = url === 'desktop' || manifest.mode === 'ipad';
  const page = await browser.newPage({ viewport: { width: wide ? 1280 : 375, height: 812 }, locale: 'zh-CN' });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push([msg.text(), msg.location().url.split('?')[0]]); });
  if (url === 'desktop') await desktop(page);
  else await mobile(page);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
