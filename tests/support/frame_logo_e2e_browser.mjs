// 自定义标志端到端（电脑 / iPad / 手机）：边框 → 设置 → 标志 → 添加标志 → 选 PNG → 预览和去白底 → 保存 → 出现在「我的标志」、
// 被选中 → 更多选项里的「标志颜色 / 大小」→ 舞台边框画出这枚标志 → 导出（电脑收浏览器下载，有触摸的设备收假共享面板的文件）
// → 重命名、删除回到 GXR 标志（tests/test_frame_logo_e2e_browser.py 起 Vite 和这个脚本，导出的 JPG 由 Python 检查）。
// 起因（机主 2026-12-01「怎么手机可以自定义logo，电脑不可以？」）。
// 隐私：stdout 只有一行 JSON（尺寸、计数和状态），导出文件只写进 manifest.outDir；不打印照片名、拍摄时间或 EXIF。

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const [runtime, baseUrl, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const browser = await launchPinnedChromium({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
const out = { runs: {}, pageErrors: [], error: null };

function touchPoints({ n, ipad }) {
  Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => n });
  if (ipad && !/Mac|iPad/i.test(navigator.platform || '')) {
    Object.defineProperty(Navigator.prototype, 'platform', { configurable: true, get: () => 'MacIntel' });
  }
}

/** 假共享面板：有触摸的设备上「存」走共享，记下文件，让脚本取回字节。 */
function fakeShare() {
  window.__shared = [];
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: (d) => Array.isArray(d?.files) && d.files.length > 0 });
  Object.defineProperty(navigator, 'share', {
    configurable: true,
    value: (d) => {
      window.__shared.push(...d.files);
      return Promise.resolve();
    },
  });
}

const border = (page) => page.evaluate(() => {
  const b = window.__gxrEdits?.()[0]?.border ?? {};
  return { style: b.style ?? null, logo: b.logo ?? null, show_logo: b.show_logo ?? null, logo_mode: b.logo_mode ?? null, logo_size: b.logo_size ?? null };
});

/** 舞台边框叠加层里接近品红的像素数（测试标志是白底品红块）。 */
const stageMagenta = (page) => page.evaluate(() => {
  const cv = document.querySelector('.stage .pv .pv-deco');
  if (!cv || !cv.width || !cv.height) return -1;
  const c = document.createElement('canvas');
  c.width = cv.width;
  c.height = cv.height;
  const g = c.getContext('2d');
  g.drawImage(cv, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 128 && d[i] > 180 && d[i + 1] < 90 && d[i + 2] > 180) n += 1;
  return n;
});

/** 点之前先量：滚进视野后中心点打到它自己。 */
async function clickReachable(page, sel, label, steps) {
  const loc = page.locator(sel).filter({ visible: true }).first();
  if (!(await loc.count())) throw new Error(`${label}: missing`);
  const at = await loc.evaluate((e) => {
    e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = e.getBoundingClientRect();
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return 'off-screen';
    const hit = document.elementFromPoint(x, y);
    return hit && (hit === e || e.contains(hit)) ? 'ok' : `covered-by:${hit ? String(hit.className || hit.tagName).slice(0, 30) : 'nothing'}`;
  });
  if (at !== 'ok') throw new Error(`${label}: ${at}`);
  await loc.click();
  steps.push(label);
}

async function walk(run) {
  const steps = [];
  const facts = { steps };
  const ctx = await browser.newContext({ ...run.context, acceptDownloads: true });
  if (run.touch) await ctx.addInitScript(touchPoints, { n: run.touch, ipad: run.name.startsWith('ipad') });
  await ctx.addInitScript(fakeShare);
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${run.name}: ${String(err.message).split('\n')[0].slice(0, 200)}`));
  const downloads = [];
  page.on('download', (dl) => downloads.push(dl));
  const shot = async (name) => {
    if (manifest.shotDir) await page.screenshot({ path: `${manifest.shotDir}/e2e-${run.name}-${name}.png` });
  };
  try {
    await page.goto(baseUrl);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // 生产包没有 data-core（只在开发服务器里标），等页面和选图框出来（manifest.prod，手动对照线上包时用）
      await page.waitForSelector(manifest.prod ? '.app input.filepick' : '.app[data-core="1"]', { state: 'attached', timeout: 60_000 });
      const reloaded = await page.waitForEvent('framenavigated', { timeout: 3_500 }).then(() => true).catch(() => false);
      if (!reloaded) break;
    }
    await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.pairs);
    await page.waitForSelector('.cell canvas', { timeout: 60_000 });
    await page.locator('.cell').first().click();
    await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
    facts.layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);
    await page.locator('.editor .toolbar [data-tool="more"]').filter({ visible: true }).first().click();
    await page.locator('[data-more="frame"]').filter({ visible: true }).first().click();
    await clickReachable(page, '.panel.frame .rc[data-style="hasselblad"]', 'card', steps);
    await page.waitForFunction(() => document.querySelector('.panel.frame .rc[data-style="hasselblad"]')?.classList.contains('on'), null, { timeout: 15_000 });
    if (await page.locator('[data-act="frame-opts-ipad"]').isVisible()) await clickReachable(page, '[data-act="frame-opts-ipad"]', '设置', steps);
    else await clickReachable(page, '.editor .band-frame-hd [data-act="frame-opts"]', '设置', steps);

    // 1. 机主的路：更多 →「标志」那一行（当前 GXR 标志）→「更换或添加 ›」打开标志面板 → 添加标志 → 选 PNG
    await clickReachable(page, '.panel.frame [data-act="frame-more"]', '更多 first', steps);
    await page.waitForSelector('.ms.frame-more-sheet', { timeout: 15_000 });
    facts.moreLogoBefore = ((await page.locator('.ms.frame-more-sheet .logo-cur').first().textContent().catch(() => null)) ?? '').trim();
    await clickReachable(page, '.ms.frame-more-sheet [data-act="frame-more-logo"]', '更换或添加', steps);
    await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
    facts.moreClosedOnSwitch = (await page.locator('.ms.frame-more-sheet').count()) === 0;
    facts.deviceNote = ((await page.locator('.ms.logo-sheet .logo-device-note').first().textContent().catch(() => null)) ?? '').trim();
    await clickReachable(page, '.ms.logo-sheet [data-logo-action="upload"]', '添加标志', steps);
    await page.waitForSelector('.ms.logo-sheet[data-state="logo-upload"]', { timeout: 15_000 });
    await page.locator('.ms.logo-sheet input.filepick').setInputFiles(manifest.logoPng);
    await page.waitForFunction(() => {
      const b = document.querySelector('.ms.logo-sheet button[data-logo-action="save"]');
      return b && !b.disabled;
    }, null, { timeout: 20_000 });

    // 2. 预览和去白底：两张预览画布有内容；关掉去白底，右边预览跟着变
    const pv = () => page.evaluate(() => [...document.querySelectorAll('.ms.logo-sheet canvas.logo-pv-canvas')].map((cv) => {
      if (!cv.width || !cv.height) return -1;
      const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
      let s = 0;
      for (let i = 0; i < d.length; i += 97) s = (s * 31 + d[i]) % 1_000_003;
      return s;
    }));
    facts.previewBefore = await pv();
    const keySel = '.ms.logo-sheet input.switch';
    facts.keyOn = await page.locator(keySel).isChecked();
    await clickReachable(page, keySel, '去白底 off', steps);
    await page.waitForTimeout(400);
    facts.previewKeyOff = await pv();
    facts.keyOff = await page.locator(keySel).isChecked();
    await clickReachable(page, keySel, '去白底 on', steps);
    await page.waitForFunction(() => {
      const b = document.querySelector('.ms.logo-sheet button[data-logo-action="save"]');
      return b && !b.disabled;
    }, null, { timeout: 20_000 });
    await page.waitForTimeout(300);
    facts.previewKeyOn = await pv();
    await shot('upload');

    // 3. 保存：出现在「我的标志」，并且选中
    await clickReachable(page, '.ms.logo-sheet button[data-logo-action="save"]', '保存并使用', steps);
    await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 20_000 });
    facts.afterSave = await border(page);
    await clickReachable(page, '.panel.frame [data-act="frame-logo"]', '标志 again', steps);
    await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
    facts.count = ((await page.locator('.ms.logo-sheet .fsline .num').first().textContent()) ?? '').trim();
    facts.customName = await page.evaluate((id) => document.querySelector(`.ms.logo-sheet .logo-opt[data-logo="${id}"] .ltx b`)?.textContent?.trim() ?? '', facts.afterSave.logo);
    facts.customSelected = await page.evaluate((id) => Boolean(document.querySelector(`.ms.logo-sheet .logo-opt[data-logo="${id}"]`)?.classList.contains('on')), facts.afterSave.logo);
    // 4. 选别的再选回来：真的能「选中」
    await clickReachable(page, '.ms.logo-sheet .logo-opt[data-logo="ricoh"]', '选 GXR 标志', steps);
    await page.waitForFunction(() => window.__gxrEdits?.()[0]?.border?.logo === 'ricoh', null, { timeout: 15_000 });
    await clickReachable(page, `.ms.logo-sheet .logo-opt[data-logo="${facts.afterSave.logo}"]`, '选我的标志', steps);
    await page.waitForFunction((id) => window.__gxrEdits?.()[0]?.border?.logo === id, facts.afterSave.logo, { timeout: 15_000 });
    await shot('logo-list');
    await clickReachable(page, '.ms.logo-sheet .hd button:has-text("完成")', '完成', steps);
    await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 15_000 });

    // 5. 更多选项里的标志颜色 / 大小（自定义标志才有）
    await clickReachable(page, '.panel.frame [data-act="frame-more"]', '更多', steps);
    await page.waitForSelector('.ms.frame-more-sheet', { timeout: 15_000 });
    facts.moreLogoAfter = ((await page.locator('.ms.frame-more-sheet .logo-cur').first().textContent()) ?? '').trim();
    facts.moreHasLogoRows = await page.locator('.ms.frame-more-sheet .seg[aria-label="标志颜色"]').count();
    await clickReachable(page, '.ms.frame-more-sheet .seg[aria-label="标志颜色"] button:has-text("原色")', '原色', steps);
    await clickReachable(page, '.ms.frame-more-sheet .seg[aria-label="大小"] button:has-text("大")', '大', steps);
    await page.waitForFunction(() => {
      const b = window.__gxrEdits?.()[0]?.border;
      return b?.logo_mode === 'orig' && b?.logo_size === 'large';
    }, null, { timeout: 15_000 });
    await shot('more');
    await clickReachable(page, '.ms.frame-more-sheet .hd button:has-text("完成")', '更多 完成', steps);
    await page.waitForFunction(() => !document.querySelector('.ms.frame-more-sheet'), null, { timeout: 15_000 });
    facts.afterMore = await border(page);

    // 6. 舞台边框画出这枚标志
    await page.waitForFunction(() => Boolean(document.querySelector('.stage .pv.framed[data-decor="1"] .pv-deco')), null, { timeout: 30_000 });
    let magenta = -1;
    for (let i = 0; i < 40 && magenta < 50; i += 1) {
      await page.waitForTimeout(250);
      magenta = await stageMagenta(page);
    }
    facts.stageMagenta = magenta;
    await shot('stage');

    // 7. 导出
    if (run.export) {
      await clickReachable(page, '.editor .toolbar [data-act="export"]', '导出', steps);
      await page.waitForFunction(() => document.querySelector('.pdock')?.dataset.phase === 'ready', null, { timeout: 600_000 });
      const before = downloads.length;
      await clickReachable(page, '.pdock [data-act="share"]', '存', steps);
      const deadline = Date.now() + 60_000;
      let file = null;
      while (!file && Date.now() < deadline) {
        if (downloads.length > before) {
          file = path.join(manifest.outDir, `${run.name}-export.jpg`);
          await downloads[before].saveAs(file);
          facts.exportVia = 'download';
          break;
        }
        const b64 = await page.evaluate(async () => {
          const f = window.__shared?.[0];
          if (!f) return null;
          const bytes = new Uint8Array(await f.arrayBuffer());
          let s = '';
          for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(s);
        });
        if (b64) {
          file = path.join(manifest.outDir, `${run.name}-export.jpg`);
          writeFileSync(file, Buffer.from(b64, 'base64'));
          facts.exportVia = 'share';
          break;
        }
        await page.waitForTimeout(200);
      }
      facts.exported = file;
      await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 10_000 }).catch(() => {});
    }

    // 8. 重命名、删除
    await clickReachable(page, '.panel.frame [data-act="frame-logo"]', '标志 manage', steps);
    await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
    await clickReachable(page, '.ms.logo-sheet .logo-row button[aria-label*="更多操作"]', '…', steps);
    await clickReachable(page, '.ms.logo-sheet .logo-row-acts button:has-text("重命名")', '重命名', steps);
    await page.locator('.ms.logo-sheet .logo-row-acts input.txtbox').fill('StudioMark');
    await clickReachable(page, '.ms.logo-sheet .logo-row-acts button:has-text("保存")', '保存名字', steps);
    await page.waitForFunction(() => document.querySelector('.ms.logo-sheet')?.textContent?.includes('StudioMark'), null, { timeout: 15_000 });
    facts.renamed = true;
    await clickReachable(page, '.ms.logo-sheet .logo-row button[aria-label*="StudioMark"]', '… again', steps);
    await clickReachable(page, '.ms.logo-sheet .logo-row-acts button:has-text("删除")', '删除', steps);
    await clickReachable(page, '.ms.logo-sheet .logo-row-acts button.danger:has-text("删除")', '确认删除', steps);
    await page.waitForFunction(() => document.querySelector('.ms.logo-sheet .logo-opt[data-logo="ricoh"]')?.classList.contains('on'), null, { timeout: 15_000 });
    facts.countAfterDelete = ((await page.locator('.ms.logo-sheet .fsline .num').first().textContent()) ?? '').trim();
    facts.afterDelete = await border(page);
    await clickReachable(page, '.ms.logo-sheet .hd button:has-text("完成")', '完成 last', steps);
    facts.failed = null;
  } catch (err) {
    facts.failed = String(err?.message ?? err).split('\n')[0].slice(0, 300);
    await shot('failed').catch(() => {});
  } finally {
    await ctx.close();
  }
  return facts;
}

try {
  for (const run of manifest.runs) {
    const t0 = Date.now();
    out.runs[run.name] = { ...(await walk(run)), ms: Date.now() - t0 };
  }
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
}
await browser.close();
process.stdout.write(`${JSON.stringify(out)}\n`);
