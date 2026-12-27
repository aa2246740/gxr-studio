// 在独立的浏览器上下文里验收真实控件、编辑记录和预览，不向输出写入照片或令牌。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { waitForPage } from './browser_wait.mjs';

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
  await waitForPage(page, async (id) => {
    const edit = await (await fetch('/api/photos/' + id + '/edit')).json();
    return edit.creative?.kind === 'light_leak' && edit.creative.seed === 41293;
  }, manifest.photo);
  const after = await page.evaluate(() => window.frameCounts);
  assert.ok(after.creative > before.creative);
  assert.equal(after.geo, before.geo);
  assert.equal(after.color, before.color);
  assert.deepEqual(renders, []);
  await waitForPage(page, async () => {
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
  // 按住空格临时看原图时绕过创意滤镜，松开后恢复。
  await page.locator('.pv').click({ position: { x: 20, y: 20 } });
  await page.keyboard.down('Space');
  await page.locator('.pv[data-mode="orig"]').waitFor();
  await page.keyboard.up('Space');
  await waitForPage(page, async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    return Boolean(document.querySelector('.pv-gpu') && !document.querySelector('.pv[data-mode="orig"]') && engine?.look.creative?.seed === 41293);
  });
  await page.reload();
  await page.locator('#tab-creative').click();
  await input.waitFor();
  assert.equal(await input.inputValue(), '41293');
  await waitForPage(page, async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    return Boolean(engine?.geoTex && !engine.pending && engine.look.creative?.seed === 41293);
  });
  // 滑杆拖到 0 时拖动中保持控件可见并实时关闭效果，松手提交后规范化为关闭。
  const sBox = await slider.boundingBox();
  await page.mouse.move(sBox.x + sBox.width * 0.5, sBox.y + sBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(sBox.x, sBox.y + sBox.height / 2, { steps: 4 });
  assert.equal(await slider.inputValue(), '0');
  assert.equal(await panel.locator('output').innerText(), '0%');
  assert.equal(await panel.locator('.creative-controls').isVisible(), true);
  await waitForPage(page, async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    return Boolean(engine && !engine.pending && !engine.geoTex);
  });
  await page.mouse.up();
  await page.locator('.creative-controls').waitFor({ state: 'hidden' });
  await page.locator('#tab-creative .mod').waitFor({ state: 'hidden' });
  await waitForPage(page, async (id) => {
    const edit = await (await fetch('/api/photos/' + id + '/edit')).json();
    return edit.creative == null;
  }, manifest.photo);
  // 再次开启并验证「重置创意效果」同样清理 geoTex 与改标。
  await click('HDF 柔光');
  await page.locator('#tab-creative .mod').waitFor();
  await click('重置创意效果');
  await page.locator('#tab-creative .mod').waitFor({ state: 'hidden' });
  await waitForPage(page, async () => {
    const { gpuEngineForTests } = await import('/assets/gpu_stage.js');
    const engine = gpuEngineForTests();
    return Boolean(engine && !engine.pending && !engine.geoTex);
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
  // 按住反斜杠看原图：临时关闭创意效果，松开后恢复 HDF 3。
  await page.keyboard.down('\\');
  if (wasm) {
    await page.waitForFunction(() => {
      const canvas = document.querySelector('canvas.still');
      const pixel = canvas.getContext('2d').getImageData(258, 175, 1, 1).data;
      return pixel[0] < 40;
    });
  } else {
    await page.waitForFunction(() => window.__gxrEngine?.look.creative === null && !window.__gxrEngine.pending);
  }
  await page.keyboard.up('\\');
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
  const mSlider = band.getByRole('slider');
  const strength = await drag(page, mSlider);
  assert.equal(await band.locator('output').innerText(), strength + '%');
  // 移动端滑杆拖到 0：拖动中保留控件显示 0%，松手规范化为关闭并清掉草稿与改标。
  const mBox = await mSlider.boundingBox();
  await page.mouse.move(mBox.x + mBox.width * 0.5, mBox.y + mBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(mBox.x, mBox.y + mBox.height / 2, { steps: 4 });
  assert.equal(await mSlider.inputValue(), '0');
  assert.equal(await band.locator('output').innerText(), '0%');
  assert.equal(await band.locator('.creative-levels').isVisible(), true);
  await page.mouse.up();
  await band.locator('.creative-levels').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('.editor .toolbar [data-tool="more"]')?.classList.contains('edited'));
  await page.waitForFunction(() => {
    const drafts = JSON.parse(localStorage.getItem('gxr.mobile.edit_drafts_v1') || '{}');
    return Object.values(drafts).every(row => !row.creative);
  });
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
  if (wasm) {
    // 无 GPU 路径：叠加模糊背景边框，确认草稿恢复立即绘制底图不留白，WASM 完成后背景层同步刷新，且换片取消在途旧帧。
    await rows.nth(1).click();
    await page.locator('.panel.frame .rc[data-style="blur_fill"]').click();
    await page.waitForFunction(() => document.querySelector('.pv canvas.pv-deco')?.dataset.key?.includes('blur_fill'));
    await page.waitForFunction(() => {
      const drafts = JSON.parse(localStorage.getItem('gxr.mobile.edit_drafts_v1') || '{}');
      return Object.values(drafts).some(row => row.border?.style === 'blur_fill');
    });
  }
  await page.reload();
  await importGrid(page);
  await page.locator('[data-act="restore-drafts"]').click();
  await page.locator('.gscroll .cell[data-edited-thumb="1"]').first().click();
  if (wasm) {
    // 刚打开带创意草稿的照片时，still 画布必须立刻有真实尺寸与像素，不能停在默认 300x150 空白画布。
    const immediate = await page.waitForFunction(() => {
      const c = document.querySelector('canvas.still');
      if (!c || c.hidden) return null;
      const p = c.getContext('2d').getImageData(200, 175, 1, 1).data;
      return { w: c.width, h: c.height, r: p[0], rev: Number(c.dataset.paintRev || '0') };
    });
    const imm = await immediate.jsonValue();
    assert.ok(imm.w > 300 && imm.h > 150 && imm.r > 200 && imm.rev >= 1, JSON.stringify(imm));
    // 等待 WASM 完成与模糊背景叠层同步到同一个 paintRev。
    await page.waitForFunction(() => {
      const still = document.querySelector('canvas.still');
      const decor = document.querySelector('.pv canvas.pv-deco');
      const rev = Number(still?.dataset.paintRev || '0');
      return rev >= 2 && decor?.dataset.key?.includes('blur_fill') && decor.dataset.key.includes(':' + rev + ':');
    });
  }
  await more.click();
  assert.match(await rows.first().innerText(), new RegExp('漏光 · ' + changed));
  if (wasm) {
    // 留在带 blur_fill 边框的舞台上：切 HDF 3 后背景叠层跟随滤镜刷新，切回「关」后背景叠层同步退回原图。
    await rows.first().click();
    const beforeKey = await page.evaluate(() => document.querySelector('.pv canvas.pv-deco')?.dataset.key || '');
    await click('HDF 柔光');
    await click('3');
    await page.waitForFunction((prevKey) => {
      const still = document.querySelector('canvas.still');
      const decor = document.querySelector('.pv canvas.pv-deco');
      const px = still?.getContext('2d').getImageData(258, 175, 1, 1).data;
      const rev = Number(still?.dataset.paintRev || '0');
      return px && px[0] > 45 && decor?.dataset.key && decor.dataset.key !== prevKey && decor.dataset.key.includes(':' + rev + ':');
    }, beforeKey);
    const hdfKey = await page.evaluate(() => document.querySelector('.pv canvas.pv-deco')?.dataset.key || '');
    // 同图拖动创意滑杆时，WASM 重算期间画布必须保持上一帧滤镜画面，不能闪回无滤镜原图。
    const midDragPx = await page.evaluate(() => {
      const slider = document.querySelector('.creative-slider');
      slider.value = '80';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      const still = document.querySelector('canvas.still');
      return {
        r: still.getContext('2d').getImageData(258, 175, 1, 1).data[0],
        busy: still.dataset.paintBusy,
      };
    });
    assert.ok(midDragPx.r > 45 && midDragPx.busy === '1', 'Live WASM drag must keep previous filtered frame: ' + JSON.stringify(midDragPx));
    await page.waitForFunction(() => document.querySelector('canvas.still')?.dataset.paintBusy === '0');
    await click('关');
    await page.waitForFunction((prevKey) => {
      const still = document.querySelector('canvas.still');
      const decor = document.querySelector('.pv canvas.pv-deco');
      const px = still?.getContext('2d').getImageData(258, 175, 1, 1).data;
      const rev = Number(still?.dataset.paintRev || '0');
      return px && px[0] < 40 && decor?.dataset.key && decor.dataset.key !== prevKey && decor.dataset.key.includes(':' + rev + ':');
    }, hdfKey);
    // 触发 HDF 3 的 WASM 绘制后同一事件循环内立刻切到第二张无创意照片，待在途旧任务彻底收束后再核对旧画布未改写且新图未被污染。
    await click('HDF 柔光');
    await page.waitForFunction(() => document.querySelector('canvas.still')?.dataset.paintBusy === '0');
    const launch = await page.evaluate(() => {
      const still = document.querySelector('canvas.still');
      window.__oldStill = still;
      document.querySelector('.creative-levels [data-level="3"]')?.click();
      const rev = still.dataset.paintRev || '0';
      const busy = still.dataset.paintBusy || '0';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      return { rev, busy };
    });
    assert.equal(launch.busy, '1');
    await page.waitForFunction(() => {
      const app = document.querySelector('.app');
      const still = document.querySelector('canvas.still');
      return (
        app?.dataset.settled === 'R0002402' &&
        still &&
        still !== window.__oldStill &&
        still.dataset.paintBusy === '0' &&
        window.__oldStill?.dataset.paintBusy === '0'
      );
    });
    const afterSwitch = await page.evaluate(() => {
      const c = document.querySelector('canvas.still');
      return {
        oldRevAfter: window.__oldStill.dataset.paintRev || '0',
        px: Array.from(c.getContext('2d').getImageData(258, 175, 1, 1).data),
      };
    });
    assert.equal(afterSwitch.oldRevAfter, launch.rev);
    assert.ok(afterSwitch.px[0] < 40, 'Photo 2 must not receive stale HDF pixels: ' + JSON.stringify(afterSwitch));
  }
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
