import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { waitForPage } from './browser_wait.mjs';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath ?? 0, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();
const browser = await launchPinnedChromium({
  args: ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'],
});
const wide = url === 'desktop' || manifest.mode === 'ipad';
const page = await browser.newPage({ viewport: { width: wide ? 1280 : 375, height: 812 }, locale: 'zh-CN' });
const errors = [];
page.setDefaultTimeout(15000);
page.on('pageerror', err => errors.push(err.message));
page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
const click = name => page.getByRole('button', { name, exact: true }).click();
const tab = n => page.locator('[data-dual-tab="' + n + '"]').click();
const mode = id => page.locator('button[data-mode="' + id + '"]').click();
async function range(field, v) {
  await page.locator('[data-field="' + field + '"]').evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, String(v));
}
async function composition(swap) {
  for (const m of ['dblx_avg', 'dblx_bright', 'dblx_dark', 'dblx_screen', 'wide_diptych']) await mode(m);
  await click(swap);
  await range('offset_a', -43);
  await range('offset_b', 36);
  await mode('clone_shot');
  await range('split', 63);
  await range('feather', 11);
}
async function layout(host) {
  const failures = await page.locator(host).evaluate(root => {
    const bad = [];
    if (document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1) bad.push('root');
    for (const control of root.querySelectorAll('button, input, select, a')) {
      const rect = control.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const clip = control.closest('.dual-controls')?.getBoundingClientRect();
      if (clip && (rect.top < clip.top - 1 || rect.bottom > clip.bottom + 1)) {
        bad.push([control.outerHTML.slice(0, 130), rect.top, rect.bottom, clip.top, clip.bottom]);
      }
      if (rect.left < -1 || rect.right > innerWidth + 1 || (control.tagName === 'BUTTON' &&
          (control.scrollWidth > control.clientWidth + 1 || control.scrollHeight > control.clientHeight + 1))) {
        bad.push([control.outerHTML.slice(0, 130), rect.left, rect.right, innerWidth]);
      }
    }
    return bad;
  });
  assert.deepEqual(failures, []);
}

async function desktop() {
  const origin = 'http://127.0.0.1:' + manifest.port;
  await page.goto(origin + '/?token=' + manifest.token);
  await page.evaluate(() => localStorage.setItem('gxr-studio.gpu-preview', 'on'));
  const photo = n => page.locator('#grid-wrap [aria-label^="R000010' + n + '，"]');
  const create = page.locator('[data-act="dual-create"]');
  const selected = n => photo(n).click({ modifiers: ['Meta'] });
  await selected(7);
  assert.equal(await create.count(), 0);
  await selected(8);
  await create.waitFor();
  await selected(5);
  assert.equal(await create.count(), 0);
  await selected(5);
  await create.click();
  await page.waitForURL(/#\/composite\/[a-f0-9]{16}$/);
  const id = new URL(page.url()).hash.split('/').pop();
  const path = '/api/composites/' + id;
  await page.locator('.dual-stage[data-preview="gpu"]').waitFor();
  const renders = [];
  page.on('request', request => { if (new URL(request.url()).pathname.endsWith('/render')) renders.push(request.url()); });
  await composition('交换顺序');
  if (process.env.GXR_DUAL_SHOTS) await page.screenshot({ path: process.env.GXR_DUAL_SHOTS + '/desktop.png' });
  await tab(3);
  await click('HDF 柔光');
  await range('strength', 78);
  await click('电影红晕');
  await click('漏光');
  await click('换一次漏光');
  await page.locator('.dual-work[data-saved="1"]').waitFor();
  assert.deepEqual(renders, []);
  await tab(1);
  await range('exposure_ev', 0.75);
  await layout('.dual-work');
  await tab(2);
  await range('contrast', 28);
  await click('水平翻转');
  await tab(3);
  const border = page.getByLabel('共享边框');
  await border.selectOption('camera_film');
  await page.locator('.dual-stage[data-preview="server"] img').first().waitFor();
  await page.keyboard.press('Tab');
  await page.locator('[data-dual-tab="3"]').focus();
  await page.keyboard.press('Meta+z');
  assert.equal(await border.inputValue(), 'none');
  await page.keyboard.press('Meta+Shift+z');
  assert.equal(await border.inputValue(), 'camera_film');
  await waitForPage(page, async path => {
    const c = await (await fetch(path)).json();
    return c.border?.style === 'camera_film' && c.creative?.kind === 'light_leak' && c.sources[0].edit.adjust.exposure_ev === 0.75 &&
      c.sources[1].edit.adjust.contrast === 28 && c.sources[1].edit.geometry.flip && c.dual.swap && c.dual.offset_a === -0.43 &&
      c.dual.offset_b === 0.36 && c.dual.split === 0.63 && c.dual.feather === 0.11 && document.querySelector('.dual-work')?.dataset.saved === '1';
  }, path);
  await page.reload();
  await page.locator('.dual-stage[data-preview="server"]').waitFor();
  await click('← 图库');
  await page.locator('[data-filter="composites"]').click();
  const card = page.locator('[data-composite="' + id + '"]');
  assert.match(await card.locator('img').getAttribute('src'), /&rev=\d+/);
  assert.equal(await card.locator('[data-mode]').innerText(), '羽化分身');
  await card.locator('a').click();
  assert.equal(await page.locator('[data-field="split"]').inputValue(), '63');
  await click('导出…');
  const exported = page.waitForResponse(res => res.url().endsWith(path + '/export') && res.ok());
  await page.locator('[data-act="export-start"]').click();
  const file = await (await exported).json();
  await page.getByText('在访达中显示').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await photo(7).click();
  await page.evaluate(() => localStorage.setItem('gxr-studio.gpu-preview', 'off'));
  await page.locator('[data-act="viewer-dual"]').click();
  await page.locator('[data-pick]').filter({ hasText: 'R0000108' }).first().click();
  await page.locator('.dual-work').waitFor();
  assert.notEqual(new URL(page.url()).hash.split('/').pop(), id);
  await page.locator('.dual-stage[data-preview="server"] img').first().waitFor();
  await page.keyboard.press('Meta+e');
  await page.locator('[data-act="export-start"]').waitFor();
  await page.keyboard.press('Escape');
  await click('删除作品');
  await page.getByRole('dialog').getByRole('button', { name: '删除作品' }).click();
  await page.locator('[data-filter="composites"]').click();
  await card.waitFor();
  assert.equal(await page.locator('[data-composite]').count(), 1);
  await card.getByRole('button').click();
  await page.getByRole('dialog').getByRole('button', { name: '删除作品' }).click();
  await card.waitFor({ state: 'detached' });
  await page.getByText('返回照片', { exact: true }).click();
  await photo(7).waitFor();
  await photo(8).waitFor();
  console.log(JSON.stringify(file));
}

try {
  if (url === 'desktop') await desktop();
  else await mobile();
  assert.deepEqual(errors, []);
} catch (e) {
  console.error(errors, await page.locator('body').innerText().then(text => text.slice(-700)));
  throw e;
} finally { await browser.close(); }

async function mobile() {
  const wasm = manifest.mode === 'wasm';
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.slotRequests = 0;
    Worker.prototype.postMessage = function(message, ...rest) {
      if (message?.op === 'dual-preview') window.slotRequests++;
      return post.call(this, message, ...rest);
    };
  });
  if (wasm) await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }));
  await page.goto(url);
  await page.locator('.app[data-core="1"]').waitFor();
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.photos);
  await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell canvas').length === 2);
  const cells = page.locator('.gscroll .cell');
  const toggle = page.locator('.nav .nb.bold');
  const entry = page.locator('[data-act="grid-dual"]');
  const preview = page.locator('.dual-mobile .dual-stage[data-paint-busy="0"][data-preview="' + (wasm ? 'wasm' : 'gpu') + '"]');
  await toggle.click();
  await cells.first().click();
  assert.equal(await entry.count(), 0);
  await cells.last().click();
  await entry.click();
  await preview.waitFor();
  if (manifest.preview) {
    const rb = await page.evaluate(() => window.__gxrDualReadback());
    writeFileSync(manifest.preview, Buffer.from(rb.png, 'base64'));
  }
  await composition('交换');
  await tab(3);
  await click('电影红晕');
  await preview.waitFor();
  assert.equal(await page.evaluate(() => window.slotRequests), 2);
  await tab(1);
  await range('exposure_ev', 0.5);
  await tab(2);
  await range('warm', 14);
  await click('水平翻转');
  await tab(3);
  await click('HDF 柔光');
  await range('strength', 68);
  await tab(4);
  await click('机内胶片');
  await click('撤销');
  assert.equal(await page.locator('.dual-mobile [data-style="none"]').getAttribute('aria-pressed'), 'true');
  await click('重做');
  assert.equal(await page.locator('.dual-mobile [data-style="camera_film"]').getAttribute('aria-pressed'), 'true');
  await preview.waitFor();
  await page.locator('.dual-mobile .pv-deco').waitFor();
  const draft = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('gxr.mobile.dual_drafts_v1')))[0]);
  assert.equal(draft.dual.mode, 'clone_shot');
  assert.equal(draft.dual.split, 0.63);
  assert.equal(draft.dual.swap, true);
  assert.equal(draft.dual.offset_a, -0.43);
  assert.equal(draft.dual.feather, 0.11);
  assert.equal(draft.slots[0].exposure_ev, 0.5);
  assert.equal(draft.slots[1].warm, 14);
  assert.equal(draft.creative.kind, 'hdf');
  assert.equal(draft.border, 'camera_film');
  for (const [width, height] of [[320,670], [375,812], [844,390], [1280,812]]) {
    await page.setViewportSize({ width, height });
    for (const i of [0,1,2,3,4]) {
      await tab(i);
      await layout('.dual-mobile');
      if (process.env.GXR_DUAL_SHOTS && manifest.mode === 'gpu' && !i) {
        await page.screenshot({ path: process.env.GXR_DUAL_SHOTS + '/mobile-' + width + '.png' });
      }
    }
  }
  const download = page.waitForEvent('download', { timeout: 60000 });
  await page.locator('.dual-mobile header button').last().click();
  await page.locator('.dual-mobile[data-export="ready"],.dual-mobile[data-export="error"]').waitFor({ timeout: 55000 });
  assert.equal(await page.locator('.dual-mobile').getAttribute('data-export'), 'ready');
  await (await download).saveAs(manifest.output);
  const stats = await page.evaluate(() => {
    const { bytes, peak, marks } = window.__gxrLastDualExport;
    return { bytes, peak, marks };
  });
  await click('返回');
  await entry.click();
  await preview.waitFor();
  assert.equal(await page.locator('[data-field="split"]').inputValue(), '63');
  await tab(4);
  assert.equal(await page.locator('.dual-mobile [data-style="camera_film"]').getAttribute('aria-pressed'), 'true');
  await click('返回');
  await page.setViewportSize({ width: wide ? 1280 : 375, height: 812 });
  await toggle.click();
  await cells.first().click();
  await page.waitForFunction(() => document.querySelector('.app')?.dataset.settled?.startsWith('R00024'));
  await page.locator('.editor .toolbar [data-tool="more"]').click();
  await page.locator('[data-more="dual"]:visible').click();
  await page.locator('.dual-picker [data-pick]').click();
  await preview.waitFor();
  await click('返回');
  await page.locator('.editor .toolbar').waitFor();
  console.log(JSON.stringify(stats));
}
