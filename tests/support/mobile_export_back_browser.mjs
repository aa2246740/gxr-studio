// 导出回执、网格/胶片条已导出角标、再编辑清除角标、浏览器返回回列表、以及异常重载提示的端到端测试。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, baseUrl, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const browser = await launchPinnedChromium({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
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

const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
page.on('pageerror', (err) => out.pageErrors.push(String(err.message).split('\n')[0].slice(0, 200)));
const downloads = [];
page.on('download', (dl) => downloads.push(dl));

await page.addInitScript(() => {
  window.__seenToasts = [];
  const collect = () => {
    for (const node of document.querySelectorAll('.ftoast')) {
      const txt = (node.textContent || '').trim();
      if (txt && !window.__seenToasts.includes(txt)) window.__seenToasts.push(txt);
    }
  };
  const mo = new MutationObserver(collect);
  const attach = () => {
    if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    collect();
  };
  if (document.documentElement) attach();
  else window.addEventListener('DOMContentLoaded', attach, { once: true });
});

try {
  await page.goto(baseUrl);
  await waitBoot(page);
  out.facts.freshReloadNote = await page.locator('[data-state="reload-note"]').count();

  // 1. 导入 2 张合成 JPG，打开第 1 张并导出下载
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.photos);
  await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell canvas[data-drawn]').length === 2, null, { timeout: 60_000 });
  await page.locator('.gscroll .cell').first().click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });

  out.facts.filmstripExportedBefore = await page.locator('.ipad-filmstrip .cell.cur .exp').count();
  await page.evaluate(() => { window.__seenToasts = []; });
  await page.locator('button.save-btn[data-act="export"]').click();
  await page.waitForFunction(() => document.querySelector('.pdock')?.dataset.phase === 'ready', null, { timeout: 120_000 });
  await page.locator('.pdock [data-act="share"]').click();
  await page.waitForFunction(() => !document.querySelector('.pdock'), null, { timeout: 15_000 });
  await page.waitForFunction(() => (window.__seenToasts ?? []).some((t) => t.includes('已开始下载')), null, { timeout: 10_000 });
  out.facts.downloadCount = downloads.length;
  out.facts.receiptToasts = await page.evaluate(() => window.__seenToasts ?? []);
  // 仍停在编辑器内（不离开、不重建）：胶片条当前格应立刻出现「已导出」对勾
  out.facts.filmstripExportedInPlace = await page.locator('.ipad-filmstrip .cell.cur .exp').count();

  // 2. 点应用内返回：网格所有可见格子都画出来了，且第 1 张挂「已导出」角标、第 2 张没有
  await page.locator('.screen.editor .nav .nav-back').click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell canvas[data-drawn]').length === 2, null, { timeout: 15_000 });
  out.facts.afterBack = await page.evaluate(() => {
    const cells = [...document.querySelectorAll('.gscroll .cell')];
    return cells.map((c) => ({
      drawn: Boolean(c.querySelector('canvas[data-drawn]')),
      exported: Boolean(c.querySelector('.exp')),
      edited: Boolean(c.querySelector('.edt')),
      w: c.querySelector('canvas')?.width ?? 0,
      h: c.querySelector('canvas')?.height ?? 0,
    }));
  });

  // 3. 重新打开第 1 张：胶片条第 1 张也有 .exp；用浏览器返回（history.back）能回到网格且照片不丢
  await page.locator('.gscroll .cell').first().click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  out.facts.filmstripExported = await page.locator('.ipad-filmstrip .cell.cur .exp').count();
  await page.goBack();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  out.facts.afterGoBackCells = await page.locator('.gscroll .cell canvas[data-drawn]').count();

  // 4. 再次打开第 1 张做一次编辑（调曝光），返回后 .exp 消失、.edt 出现
  await page.locator('.gscroll .cell').first().click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  await page.locator('.editor .toolbar [data-tool="adjust"]').filter({ visible: true }).first().click();
  const slider = page.locator('.panel.adjust input[type="range"]').first();
  await slider.waitFor({ state: 'visible', timeout: 15_000 });
  await slider.evaluate((el) => {
    el.value = '0.8';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForFunction(() => Math.abs((window.__gxrEdits?.()[0]?.knobs?.exposure_ev ?? 0) - 0.8) < 0.05, null, { timeout: 10_000 });
  // 仍停在编辑器内：修改曝光后胶片条当前格的「已导出」对勾应立刻消失
  out.facts.filmstripExportedAfterEditInPlace = await page.locator('.ipad-filmstrip .cell.cur .exp').count();
  await page.goBack();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  out.facts.afterReedit = await page.evaluate(() => {
    const first = document.querySelector('.gscroll .cell');
    return {
      exported: Boolean(first?.querySelector('.exp')),
      edited: Boolean(first?.querySelector('.edt')),
    };
  });

  // 5. 未主动清空直接刷新页面：开始页应显示异常重载提示；再刷新一次不再重复提示
  await page.evaluate(() => { window.onbeforeunload = null; });
  page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.reload();
  await waitBoot(page);
  out.facts.reloadNoteText = ((await page.locator('[data-state="reload-note"]').textContent().catch(() => '')) ?? '').trim();
  await page.reload();
  await waitBoot(page);
  out.facts.reloadNoteSecond = await page.locator('[data-state="reload-note"]').count();

  // 6. 主动清空照片后刷新：不显示异常重载提示
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.photos);
  await page.waitForFunction(() => document.querySelectorAll('.gscroll .cell canvas[data-drawn]').length === 2, null, { timeout: 60_000 });
  await page.locator('.nav .nb.plain[aria-label="更多"]').click();
  await page.locator('.ms .lrow', { hasText: '清空照片，重新选' }).click();
  await page.locator('.dlg[data-state="confirm-clear"] [data-act="clear-confirm"]').click();
  await page.waitForSelector('[data-screen="start"]', { timeout: 15_000 });
  await page.reload();
  await waitBoot(page);
  out.facts.reloadNoteAfterClear = await page.locator('[data-state="reload-note"]').count();

  out.ok = true;
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
} finally {
  await ctx.close();
  await browser.close();
}

process.stdout.write(`${JSON.stringify(out)}\n`);
