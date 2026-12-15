// 列表与胶片条成片缩略图端到端回归测试：
// 1. 编辑器调曝光 +2.0：胶片条当前格原地更新变亮（data-edited-thumb="1"）。
// 2. 按住 `\` 看原图不会把成片缩略图覆写成未调原图。
// 3. 加 gallery 边框后返回网格：第 1 张显示变亮后的成片缩略图 + .frm + .edt 角标，第 2 张保持原图。
// 4. 在编辑器复制调整并套用到这一组：返回网格后第 2 张在后台自动补图变亮。
// 5. 第 1 张撤销曝光回 0 后回到原图亮度；第 2 张改暗 -1.8 后立刻点返回（flush），网格仍更新变暗。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { canPresentWebGpuCanvas } from './webgpu_canvas_probe.mjs';

const [runtime, baseUrl, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const browser = await launchPinnedChromium({
  args: ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'],
});
const out = { ok: false, pageErrors: [], facts: {}, error: null };

async function waitBoot(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector('.app[data-core="1"]', { state: 'attached', timeout: 60_000 });
    const reloaded = await page
      .waitForEvent('framenavigated', { timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!reloaded) break;
  }
}

const avgLum = (page, selector, index = 0) =>
  page.evaluate(
    ({ sel, idx }) => {
      const cv = document.querySelectorAll(sel)[idx];
      if (!cv || !cv.width || !cv.height) return -1;
      const c = document.createElement('canvas');
      c.width = cv.width;
      c.height = cv.height;
      const g = c.getContext('2d');
      if (!g) return -1;
      g.drawImage(cv, 0, 0);
      const x0 = Math.floor(c.width * 0.25);
      const y0 = Math.floor(c.height * 0.25);
      const w = Math.max(1, Math.floor(c.width * 0.5));
      const h = Math.max(1, Math.floor(c.height * 0.5));
      const d = g.getImageData(x0, y0, w, h).data;
      let sum = 0;
      let cnt = 0;
      for (let i = 0; i < d.length; i += 4) {
        sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        cnt += 1;
      }
      return cnt ? Math.round((sum / cnt) * 10) / 10 : -1;
    },
    { sel: selector, idx: index },
  );

async function setExposure(page, val) {
  await page.locator('.editor .toolbar [data-tool="adjust"]').filter({ visible: true }).first().click();
  const slider = page.locator('.panel.adjust input[type="range"]').first();
  await slider.waitFor({ state: 'visible', timeout: 15_000 });
  await slider.evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, val);
}

const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
page.on('pageerror', (err) => out.pageErrors.push(String(err.message).split('\n')[0].slice(0, 200)));

try {
  await page.goto(baseUrl);
  await waitBoot(page);
  if (!(await canPresentWebGpuCanvas(page))) {
    out.skipped = 'Linux headless Chromium cannot present WebGPU canvas swapchain';
    out.ok = true;
  } else {
    out.facts.gpu = await page.evaluate(() => document.querySelector('.app')?.dataset.gpu ?? '0');

  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.photos);
  await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell canvas[data-drawn]').length === 2, null, { timeout: 60_000 });
  out.facts.baseLum0 = await avgLum(page, '.gscroll .cell canvas', 0);
  out.facts.baseLum1 = await avgLum(page, '.gscroll .cell canvas', 1);

  if (out.facts.gpu === '1') {
    // 1. 照片 0 调曝光 +2.0，验证胶片条原地变亮
    await page.locator('.gscroll .cell').nth(0).click();
    await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.settled !== '0', null, { timeout: 30_000 });
    await setExposure(page, 2.0);
    await page.waitForFunction(() => document.querySelector('.ipad-filmstrip .cell.cur')?.dataset.editedThumb === '1', null, { timeout: 15_000 });
    out.facts.filmLumAfterBright = await avgLum(page, '.ipad-filmstrip .cell.cur canvas', 0);

    // 2. 按住 `\` 看原图不覆写成片缩略图
    await page.keyboard.down('\\');
    await page.waitForTimeout(400);
    out.facts.filmLumDuringHold = await avgLum(page, '.ipad-filmstrip .cell.cur canvas', 0);
    await page.keyboard.up('\\');

    // 3. 加 gallery 边框
    await page.locator('.editor .toolbar [data-tool="more"]').filter({ visible: true }).first().click();
    await page.locator('[data-more="frame"]').filter({ visible: true }).first().click();
    await page.locator('.panel.frame .rc[data-style="gallery"]').click();
    await page.waitForFunction(() => document.querySelector('.panel.frame .rc[data-style="gallery"]')?.classList.contains('on'), null, { timeout: 15_000 });

    // 4. 返回网格：照片 0 变亮且带 .frm + .edt；照片 1 仍是原图
    await page.locator('.screen.editor .nav .nav-back').click();
    await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
    await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell canvas[data-drawn]').length === 2, null, { timeout: 15_000 });
    out.facts.gridCell0 = await page.evaluate(() => {
      const c = document.querySelectorAll('.gscroll .cell')[0];
      return {
        editedThumb: c?.dataset.editedThumb,
        edt: Boolean(c?.querySelector('.edt')),
        frm: Boolean(c?.querySelector('.frm')),
      };
    });
    out.facts.gridLum0Bright = await avgLum(page, '.gscroll .cell canvas', 0);
    out.facts.gridCell1Before = await page.evaluate(() => document.querySelectorAll('.gscroll .cell')[1]?.dataset.editedThumb);
    out.facts.gridLum1Before = await avgLum(page, '.gscroll .cell canvas', 1);

    // 5. 复制照片 0 调整并套用到这一组（照片 1 后台低优先级补图变亮）
    await page.locator('.gscroll .cell').nth(0).click();
    await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+c' : 'Control+c');
    await page.locator('.screen.editor .nav .nav-back').click();
    await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
    await page.locator('.gh [data-act="apply-group"]').first().click();
    await page.locator('.dlg .btn.primary').click();
    await page.waitForFunction(
      () => document.querySelectorAll('.gscroll .cell')[1]?.dataset.editedThumb === '1',
      null,
      { timeout: 20_000 },
    );
    out.facts.gridLum1AfterPaste = await avgLum(page, '.gscroll .cell canvas', 1);

    // 6. 照片 0 曝光改回 0：退回原图亮度，保留 .frm 边框角标
    await page.locator('.gscroll .cell').nth(0).click();
    await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.settled !== '0', null, { timeout: 30_000 });
    await setExposure(page, 0);
    await page.waitForFunction(() => document.querySelector('.ipad-filmstrip .cell.cur')?.dataset.editedThumb === '0', null, { timeout: 15_000 });
    await page.locator('.screen.editor .nav .nav-back').click();
    await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
    out.facts.gridLum0Reset = await avgLum(page, '.gscroll .cell canvas', 0);
    out.facts.gridCell0Reset = await page.evaluate(() => {
      const c = document.querySelectorAll('.gscroll .cell')[0];
      return { editedThumb: c?.dataset.editedThumb, frm: Boolean(c?.querySelector('.frm')) };
    });

    // 7. 照片 1 改暗 -1.8 后按住 `\` 看原图且不等待防抖立刻点返回，验证 flush 忽略 holding 并异步更新网格变暗，且不覆盖全分辨率 jpg 源
    await page.locator('.gscroll .cell').nth(1).click();
    await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.settled !== '0', null, { timeout: 30_000 });
    await page.evaluate(() => {
      const eng = window.__gxrEngine;
      window.__addJpgDowngrades = 0;
      if (eng && !eng.__wrappedAddJpg) {
        const orig = eng.addJpg.bind(eng);
        eng.addJpg = (key, bmp) => {
          if (key === 'jpg:r0009202' && bmp && bmp.width < 900) window.__addJpgDowngrades += 1;
          return orig(key, bmp);
        };
        eng.__wrappedAddJpg = true;
      }
    });
    await setExposure(page, -1.8);
    await page.keyboard.down('\\');
    await page.locator('.screen.editor .nav .nav-back').click();
    await page.keyboard.up('\\');
    await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
    await page.waitForFunction(
      (base) => {
        const cv = document.querySelectorAll('.gscroll .cell canvas')[1];
        if (!cv || !cv.width || !cv.height) return false;
        const c = document.createElement('canvas');
        c.width = cv.width; c.height = cv.height;
        const g = c.getContext('2d');
        if (!g) return false;
        g.drawImage(cv, 0, 0);
        const d = g.getImageData(Math.floor(c.width * 0.4), Math.floor(c.height * 0.4), 16, 16).data;
        let s = 0;
        for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        return s / (d.length / 4) < base - 25;
      },
      out.facts.baseLum1,
      { timeout: 20_000 },
    );
    out.facts.gridLum1DarkFlush = await avgLum(page, '.gscroll .cell canvas', 1);
    out.facts.addJpgDowngrades = await page.evaluate(() => window.__addJpgDowngrades ?? 0);
  }
  out.ok = true;
  }
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
} finally {
  await ctx.close();
  await browser.close();
}

process.stdout.write(`${JSON.stringify(out)}\n`);
