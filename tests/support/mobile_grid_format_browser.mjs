// grid-format-badge（机主 2026-12-01）：网格每格右上角 DNG / JPG 角标，左下角不再有「JPG」；两种都有时网格顶上有「全部 · DNG · JPG」，
// 筛 DNG 藏起只有 JPG 的格子，编辑器的 ←/→ 只在筛选里换，全选只选看得见的，换筛选时藏起来的退出勾选；都有 DNG 时没有筛选。
// 手机（390×844，有触摸）和电脑（1512×982）各走一遍。
// 隐私：报告里只有计数、布尔、位置和界面上的固定文案，没有照片名、拍摄时间或 EXIF。截图只在 manifest.shotsDir 有值时拍。

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const out = { pageErrors: [], steps: {}, flowErrors: {}, error: null };
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];
const jpgOnly = manifest.jpgOnlyStems.map((s) => s.toLowerCase());
/** 这一格本来该是哪一种（按 manifest 里只给了 JPG 的那几张）；只在驱动里用，不写进报告。 */
/** 报错里可能带着格子的 id（里面有文件名）：换成占位。 */
const redact = (text) => text.replace(/R\d{3,}[^"'\s\]]*/gi, '<photo>');
const wantKind = (id) => (jpgOnly.some((stem) => id.toLowerCase().startsWith(stem)) ? 'JPG' : 'DNG');

async function settle(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
    const reloaded = await page.waitForEvent('framenavigated', { timeout: 4_000 }).then(() => true).catch(() => false);
    if (!reloaded) return;
  }
  throw new Error('page kept reloading');
}

async function openPage(browser, label, options) {
  const ctx = await browser.newContext(options);
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${label}: ${err.message.slice(0, 200)}`));
  await page.goto(url);
  await settle(page);
  await page.evaluate(() => localStorage.clear());
  return { ctx, page };
}

async function pick(page, files, count) {
  await page.locator('input.filepick:not(.calibpick)').setInputFiles(files);
  await page.waitForFunction(
    (want) => {
      const sub = document.querySelector('.nav small');
      const cells = [...document.querySelectorAll('.gscroll .cell')];
      return sub && !sub.textContent.includes('正在读取') && cells.length === want && cells.every((c) => !c.classList.contains('skel'));
    },
    count,
    { timeout: 120_000 },
  );
}

/** 每一格：右上角角标的字、在不在右上角、左下角里有没有「JPG」、读屏名称里的格式。 */
const gridFacts = (page) => page.evaluate(() => {
  const cells = [...document.querySelectorAll('.gscroll .cell')];
  const bar = document.querySelector('.fmt-filter');
  const barBox = bar?.getBoundingClientRect();
  return {
    cells: cells.map((c) => {
      const r = c.getBoundingClientRect();
      const fmt = c.querySelector('.fmt');
      const b = fmt?.getBoundingClientRect();
      const visible = Boolean(fmt && b.width > 0 && getComputedStyle(fmt).display !== 'none');
      return {
        id: c.dataset.id,
        badge: visible ? fmt.textContent : null,
        badges: [...c.querySelectorAll('.bdg')].filter((n) => n.getBoundingClientRect().width > 0).length,
        topRight: visible && Math.abs(r.right - b.right) <= 8 && Math.abs(b.top - r.top) <= 8 && b.left >= r.left + r.width / 2,
        small: visible && b.width * b.height <= (r.width * r.height) / 12,
        blText: c.querySelector('.bl')?.textContent ?? '',
        aria: c.getAttribute('aria-label') ?? '',
      };
    }),
    bar: bar ? {
      shown: !bar.hidden && getComputedStyle(bar).display !== 'none' && barBox.height > 0,
      height: Math.round(barBox.height),
      chips: [...bar.querySelectorAll('.chip')].map((c) => ({ text: c.textContent, pressed: c.getAttribute('aria-pressed'), tab: c.tabIndex, tag: c.tagName })),
      aboveGrid: barBox.bottom <= (document.querySelector('.gscroll')?.getBoundingClientRect().top ?? 0) + 1,
    } : null,
    sub: document.querySelector('.nav small')?.textContent ?? '',
  };
});

/** 报告里的格子不带 id（id 里有文件名）：只留对不对得上。 */
function summarize(facts, everyDng = false) {
  const cells = facts.cells.map(({ id, aria, ...rest }) => ({
    ...rest,
    want: everyDng ? 'DNG' : wantKind(id),
    ariaFormat: /，只有 JPG(，|$)/.test(aria) ? 'JPG' : /，(DNG\+JPG|只有 DNG)(，|$)/.test(aria) ? 'DNG' : '',
  }));
  return { cells, bar: facts.bar, count: cells.length };
}

const title = (page) => page.evaluate(() => document.querySelector('.nav .t b')?.textContent?.trim() ?? '');
const pos = (page) => page.evaluate(() => document.querySelector('.editor .nav .t small')?.textContent?.trim() ?? '');
const editorId = (page) => page.evaluate(() => document.querySelector('.editor .nav')?.dataset.photoId ?? '');
const shot = async (page, name) => {
  if (manifest.shotsDir) await page.screenshot({ path: path.join(manifest.shotsDir, `${manifest.phase}-${name}.png`) });
};

async function phoneFlow(browser) {
  const { ctx, page } = await openPage(browser, 'phone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const step = {};
  out.steps.phone = step;
  await pick(page, manifest.mixed, manifest.mixedCount);
  await shot(page, 'phone-390x844');
  step.mixed = summarize(await gridFacts(page));
  await page.locator('.fmt-filter .chip[data-filter="dng"]').tap();
  step.dng = summarize(await gridFacts(page));
  await page.locator('.fmt-filter .chip[data-filter="all"]').tap();
  step.all = summarize(await gridFacts(page));
  await ctx.close();
  const again = await openPage(browser, 'phone-all-dng', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  await pick(again.page, manifest.allDng, manifest.allDngCount);
  step.allDng = summarize(await gridFacts(again.page), true);
  await again.ctx.close();
}

async function computerFlow(browser) {
  const { ctx, page } = await openPage(browser, 'computer', { viewport: { width: 1512, height: 982 } });
  const step = {};
  out.steps.computer = step;
  await pick(page, manifest.mixed, manifest.mixedCount);
  await shot(page, 'computer-1512x982');
  step.mixed = summarize(await gridFacts(page));
  // 键盘：焦点放到「DNG」上按 Enter。
  await page.locator('.fmt-filter .chip[data-filter="dng"]').focus();
  await page.keyboard.press('Enter');
  const dngFacts = await gridFacts(page);
  step.dng = summarize(dngFacts);
  const dngIds = dngFacts.cells.map((c) => c.id);
  step.focusKept = await page.evaluate(() => document.activeElement?.dataset?.filter ?? null);

  // 全选只选看得见的；换到 JPG，藏起来的退出勾选。
  const mod = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? 'Meta' : 'Control'));
  await page.locator('.nav .nb.bold').click();
  await page.locator(`.gscroll .cell[data-id="${dngIds[0]}"]`).focus();
  await page.keyboard.press(`${mod}+A`);
  step.selectAll = await title(page);
  step.exportLabel = (await page.locator('.dock [data-act="export"]').innerText()).trim();
  await page.locator('.fmt-filter .chip[data-filter="all"]').click();
  step.afterAll = await title(page);
  await page.locator('.fmt-filter .chip[data-filter="jpg"]').click();
  step.afterJpg = await title(page);
  await page.locator('.nav .nb.bold').click();
  await page.locator('.fmt-filter .chip[data-filter="dng"]').click();

  // 编辑器：打开筛选里的第一张，→ 到第二张，再 → 留在原地（不跑到只有 JPG 的那几张），← 回第一张。
  await page.locator(`.gscroll .cell[data-id="${dngIds[0]}"]`).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.app')?.dataset.screen === 'editor' && document.querySelector('.editor .nav'), null, { timeout: 120_000 });
  await page.waitForSelector('.editor .toolbar [data-act="export"]', { timeout: 60_000 });
  const ask = await page.waitForSelector('.ask-sheet', { timeout: 2_500 }).then(() => true).catch(() => false);
  if (ask) await page.keyboard.press('Escape');
  const editor = { start: await pos(page), ids: [] };
  const press = async (key, wait = 8_000) => {
    const before = await editorId(page);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press(key);
    await page.waitForFunction((id) => (document.querySelector('.editor .nav')?.dataset.photoId ?? '') !== id, before, { timeout: wait }).catch(() => {});
    const id = await editorId(page);
    editor.ids.push(dngIds.indexOf(id));
    return pos(page);
  };
  editor.right1 = await press('ArrowRight');
  editor.right2 = await press('ArrowRight', 3_000); // 已经是筛选里最后一张：不该换
  editor.left = await press('ArrowLeft');
  step.editor = editor;
  await page.locator('.editor .nav .nav-back').click();
  await page.waitForFunction(() => document.querySelector('.app')?.dataset.screen === 'grid', null, { timeout: 30_000 });
  step.backFilter = await page.evaluate(() => document.querySelector('.fmt-filter .chip[aria-pressed="true"]')?.dataset.filter ?? null);
  await ctx.close();

  const again = await openPage(browser, 'computer-all-dng', { viewport: { width: 1512, height: 982 } });
  await pick(again.page, manifest.allDng, manifest.allDngCount);
  step.allDng = summarize(await gridFacts(again.page), true);
  await again.ctx.close();
}

try {
  const chromium = await launchPinnedChromium({ args: GPU_ARGS });
  try {
    for (const [name, flow] of [['phone', phoneFlow], ['computer', computerFlow]]) {
      try {
        await flow(chromium);
      } catch (err) {
        out.flowErrors[name] = redact(String(err?.message ?? err).split('\n')[0]).slice(0, 200);
      }
    }
  } finally {
    await chromium.close();
  }
} catch (err) {
  out.error = redact(String(err?.message ?? err).split('\n')[0]).slice(0, 300);
}
writeFileSync(manifest.reportPath, JSON.stringify(out));
process.stdout.write(`${JSON.stringify({ done: true, error: out.error !== null })}\n`);
