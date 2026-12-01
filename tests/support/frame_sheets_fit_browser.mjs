// 边框面板打开的每个底部工作表（标志、添加标志、更多选项、时间戳）在电脑、iPad 和手机上都整张落在窗口里，
// 里面每个控件滚进视野后点得到（tests/test_frame_sheets_fit_browser.py 起 Vite 和这个脚本）。
// 起因（机主 2026-12-01「怎么手机可以自定义logo，电脑不可以？」）：电脑版式的工作表挤成窗口底部一个矮盒子，
// 压在配方条和胶片条上、被截掉，「我的标志 / 添加标志」够不着。
// 报告里只有选择器、尺寸和状态，没有照片信息。`shotDir` 有值时存截图。

import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const [runtime, baseUrl, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const browser = await launchPinnedChromium({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });

function touchPoints(n) {
  Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => n });
}

const out = { runs: {}, pageErrors: [], error: null };

// 量一张工作表：外框对窗口、每个控件滚进视野后中心点是不是它自己。
async function measure(page, sheetSel) {
  return page.evaluate((s) => {
    const sheet = document.querySelector(s);
    if (!sheet) return { missing: true };
    const rr = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
    const sr = sheet.getBoundingClientRect();
    const vw = innerWidth;
    const vh = innerHeight;
    const inView = sr.top >= -0.5 && sr.left >= -0.5 && sr.bottom <= vh + 0.5 && sr.right <= vw + 0.5;
    const ctrls = [...sheet.querySelectorAll('button, input:not([type="file"]), select, textarea, canvas.logo-pv-canvas')].filter(
      (e) => e.getClientRects().length > 0 && !e.closest('[hidden]'),
    );
    const bad = [];
    for (const e of ctrls) {
      e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = e.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const name = `${e.tagName.toLowerCase()}${e.className ? `.${String(e.className).split(' ')[0]}` : ''}:${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 12)}`;
      if (r.width < 1 || r.height < 1) {
        bad.push(`${name} zero-size`);
        continue;
      }
      if (x < 0 || y < 0 || x > vw || y > vh) {
        bad.push(`${name} off-screen ${Math.round(x)},${Math.round(y)}`);
        continue;
      }
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(hit === e || e.contains(hit))) bad.push(`${name} covered-by:${hit ? String(hit.className || hit.tagName).slice(0, 30) : 'nothing'}`);
    }
    const body = sheet.querySelector('.ms-body');
    return {
      rect: rr(sr),
      viewport: [vw, vh],
      inView,
      controls: ctrls.length,
      unreachable: bad,
      bodyScroll: body ? { client: body.clientHeight, scroll: body.scrollHeight } : null,
      parent: sheet.parentElement?.className?.split(' ')[0] ?? null,
    };
  }, sheetSel);
}

async function openOptions(page) {
  const ipad = page.locator('[data-act="frame-opts-ipad"]');
  if (await ipad.isVisible()) await ipad.click();
  else await page.locator('.editor .band-frame-hd [data-act="frame-opts"]').click();
  await page.waitForSelector('.panel.frame [data-act="frame-logo"]', { state: 'visible', timeout: 15_000 });
}

async function closeSheet(page, sheetSel) {
  await page.locator(`${sheetSel} .hd button:has-text("完成")`).click();
  await page.waitForFunction((s) => !document.querySelector(s), sheetSel, { timeout: 15_000 });
}

async function walk(run) {
  const ctx = await browser.newContext(run.context);
  if (run.touch) await ctx.addInitScript(touchPoints, run.touch);
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${run.name}: ${String(err.message).split('\n')[0].slice(0, 200)}`));
  const sheets = {};
  const shot = async (name) => {
    if (manifest.shotDir) await page.screenshot({ path: `${manifest.shotDir}/${manifest.shotPrefix ?? ''}${run.name}-${name}.png` });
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
    const layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);
    await page.locator('.editor .toolbar [data-tool="more"]').filter({ visible: true }).first().click();
    await page.locator('[data-more="frame"]').filter({ visible: true }).first().click();
    await page.locator('.panel.frame .rc[data-style="hasselblad"]').click();
    await page.waitForFunction(() => document.querySelector('.panel.frame .rc[data-style="hasselblad"]')?.classList.contains('on'), null, { timeout: 15_000 });
    await openOptions(page);

    // 标志（列表）与「添加标志」子视图
    await page.locator('.panel.frame [data-act="frame-logo"]').click();
    await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
    await page.waitForTimeout(250);
    sheets.logo = await measure(page, '.ms.logo-sheet');
    await shot('logo');
    const add = page.locator('.ms.logo-sheet [data-logo-action="upload"]');
    await add.scrollIntoViewIfNeeded().catch(() => {});
    const addAt = await page.evaluate(() => {
      const e = document.querySelector('.ms.logo-sheet [data-logo-action="upload"]');
      if (!e) return 'missing';
      const r = e.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return hit && (hit === e || e.contains(hit)) ? 'ok' : 'unreachable';
    });
    if (addAt === 'ok') {
      await add.click();
      await page.waitForSelector('.ms.logo-sheet[data-state="logo-upload"]', { timeout: 15_000 });
      if (manifest.logoPng) {
        await page.locator('.ms.logo-sheet input.filepick').setInputFiles(manifest.logoPng);
        await page.waitForFunction(() => {
          const b = document.querySelector('.ms.logo-sheet button[data-logo-action="save"]');
          return b && !b.disabled;
        }, null, { timeout: 15_000 });
      }
      await page.waitForTimeout(250);
      sheets.logoUpload = await measure(page, '.ms.logo-sheet');
      await shot('logo-upload');
      await page.locator('.ms.logo-sheet .hd button:has-text("取消")').click();
      await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 15_000 });
    } else {
      sheets.logoUpload = { missing: true, why: `添加标志 ${addAt}` };
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 15_000 }).catch(() => {});
    }

    // 更多选项
    await page.locator('.panel.frame [data-act="frame-more"]').click();
    await page.waitForSelector('.ms.frame-more-sheet', { timeout: 15_000 });
    await page.waitForTimeout(250);
    sheets.more = await measure(page, '.ms.frame-more-sheet');
    await shot('more');
    await closeSheet(page, '.ms.frame-more-sheet');

    // 时间戳
    await page.locator('.panel.frame [data-act="open-stamp"]').click();
    await page.waitForSelector('.ms.stamp-sheet', { timeout: 15_000 });
    // 时间戳关着时下面的控件按设计变灰、点不动：先打开，量的是能用的控件
    const stampSwitch = page.locator('.ms.stamp-sheet input.switch').first();
    if (!(await stampSwitch.isChecked())) await stampSwitch.click();
    await page.waitForFunction(() => !document.querySelector('.ms.stamp-sheet .dimmed-block'), null, { timeout: 15_000 });
    await page.waitForTimeout(250);
    sheets.stamp = await measure(page, '.ms.stamp-sheet');
    await shot('stamp');
    await closeSheet(page, '.ms.stamp-sheet');

    const bands = await page.evaluate(() => {
      const rr = (s) => {
        const e = [...document.querySelectorAll(s)].find((n) => n.getClientRects().length > 0);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      };
      return { stage: rr('.editor .stage'), panel: rr('.panel.frame'), filmstrip: rr('.filmstrip'), recipe: rr('.recipe-band, .rband') };
    });
    return { layout, sheets, bands };
  } finally {
    await ctx.close();
  }
}

try {
  for (const run of manifest.runs) {
    const t0 = Date.now();
    try {
      out.runs[run.name] = { ...(await walk(run)), ms: Date.now() - t0 };
    } catch (err) {
      out.runs[run.name] = { error: String(err?.message ?? err).split('\n')[0].slice(0, 300), ms: Date.now() - t0 };
    }
  }
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
}
await browser.close();
process.stdout.write(`${JSON.stringify(out)}\n`);
