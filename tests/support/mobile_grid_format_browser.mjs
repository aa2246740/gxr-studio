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

/** 胶片条每一格：右上角角标的字、在不在右上角且在 2px 当前张高亮框里面、够不够小、字有没有小到看不清；报告里不带 id。 */
const filmstripFacts = async (page) => {
  const cells = await page.evaluate(() => [...document.querySelectorAll('.ipad-filmstrip .cell')].map((c) => {
    const r = c.getBoundingClientRect();
    const fmt = c.querySelector('.fmt');
    const b = fmt?.getBoundingClientRect();
    const visible = Boolean(fmt && b.width > 0 && getComputedStyle(fmt).display !== 'none');
    return {
      id: c.dataset.photoId ?? '',
      cur: c.classList.contains('cur'),
      badge: visible ? fmt.textContent : null,
      badges: c.querySelectorAll('.fmt').length,
      topRight: visible && b.left >= r.left + r.width / 2 && b.top - r.top <= 8 && r.right - b.right <= 8,
      insideRing: visible && b.top >= r.top + 2 && b.right <= r.right - 2,
      small: visible && b.width * b.height <= (r.width * r.height) / 8,
      fontPx: visible ? parseFloat(getComputedStyle(fmt).fontSize) : 0,
    };
  }));
  return cells.map(({ id, ...rest }) => ({ ...rest, want: wantKind(id) }));
};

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
const shot = async (page, name, mask = []) => {
  if (manifest.shotsDir) await page.screenshot({ path: path.join(manifest.shotsDir, `${manifest.phase}-${name}.png`), mask: mask.map((q) => page.locator(q)) });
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

  // 编辑器底部胶片条（owner-polish-1201）：「全部」下打开一张，四格右上角都有和网格一样的 DNG / JPG 角标，落在当前张高亮框里面。
  await page.locator('.fmt-filter .chip[data-filter="all"]').click();
  await openCell(page, dngIds[0]);
  await page.waitForSelector('.ipad-filmstrip .cell', { timeout: 30_000 });
  await page.evaluate(() => document.querySelector('.ipad-filmstrip')?.scrollIntoView());
  step.filmstrip = await filmstripFacts(page);
  await shot(page, 'filmstrip-1512x982', ['.ipad-filmstrip .fgh', '.editor .nav small']); // 隐私：胶片条时间段盖掉
  await ctx.close();

  const again = await openPage(browser, 'computer-all-dng', { viewport: { width: 1512, height: 982 } });
  await pick(again.page, manifest.allDng, manifest.allDngCount);
  step.allDng = summarize(await gridFacts(again.page), true);
  await again.ctx.close();
}

/** 网格上照片按显示顺序分好的组：每组是格子 id 和组标题上的张数（单张组没有标题，张数是 null）。 */
const gridGroups = (page) => page.evaluate(() => {
  const groups = [];
  for (const node of document.querySelectorAll('.gscroll .inner > div > *')) {
    if (node.classList.contains('gh')) groups.push({ cnt: node.querySelector('.cnt')?.textContent ?? '', ids: [] });
    else if (node.classList.contains('day')) groups.push(null);
    else if (node.classList.contains('cells')) {
      const ids = [...node.querySelectorAll('.cell')].map((c) => c.dataset.id);
      const last = groups[groups.length - 1];
      if (last && last.cnt && !node.classList.contains('solo-sep')) last.ids.push(...ids);
      else groups.push({ cnt: null, ids });
    }
  }
  return groups.filter(Boolean);
});
const stemOf = (id) => manifest.pairs.find((pair) => id.toLowerCase().startsWith(pair.stem.toLowerCase()));
const editsOf = (page) => page.evaluate(() => window.__gxrEdits().map((row) => ({ stem: row.stem, ev: row.knobs.exposure_ev, rev: row.rev })));
const sheetText = (page, sel) => page.locator(sel).first().innerText();

/** 编辑器打开这张（按格子 id），等顶栏对上。 */
async function openCell(page, id) {
  await page.locator(`.gscroll .cell[data-id="${id}"]`).click();
  await page.waitForFunction((want) => document.querySelector('.app')?.dataset.screen === 'editor' && document.querySelector('.editor .nav')?.dataset.photoId === want, id, { timeout: 120_000 });
  const ask = await page.waitForSelector('.ask-sheet', { timeout: 2_000 }).then(() => true).catch(() => false);
  if (ask) await page.keyboard.press('Escape');
}

/**
 * 复制套用只套筛选留下的照片（review P1）：一组三张里两张 DNG+JPG、一张只有 JPG，筛到 DNG，打开一张 DNG 调曝光、复制，
 * 复制后那张表的「这一组」和网格组标题一样是 2 张，套用后只有 JPG 的那张不动；编辑器「⋯ → 套用到这一组」也一样。
 */
async function pasteFlow(browser) {
  const step = {};
  out.steps.paste = step;
  const opts = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true };
  // 先找出四对里拍摄时间分在一组的三张（不读 EXIF：看网格怎么分）。
  const probe = await openPage(browser, 'paste-probe', opts);
  await pick(probe.page, manifest.allDng, manifest.allDngCount);
  const trio = (await gridGroups(probe.page)).find((g) => g.ids.length === 3);
  await probe.ctx.close();
  if (!trio) throw new Error('no 3-photo time group in the sample set');
  const [src, target, hidden] = trio.ids.map(stemOf);
  const files = manifest.pairs.flatMap((pair) => (pair === hidden ? [pair.jpg] : [pair.dng, pair.jpg]));

  const { ctx, page } = await openPage(browser, 'paste', opts);
  await pick(page, files, manifest.pairs.length);
  await page.locator('.fmt-filter .chip[data-filter="dng"]').tap();
  const groups = await gridGroups(page);
  const mine = groups.find((g) => g.ids.some((id) => stemOf(id) === src));
  step.gridGroup = { cnt: mine?.cnt ?? null, size: mine?.ids.length ?? 0, hiddenShown: groups.some((g) => g.ids.some((id) => stemOf(id) === hidden)) };
  const before = await editsOf(page);
  const srcId = mine.ids.find((id) => stemOf(id) === src);

  await openCell(page, srcId);
  await page.locator('.editor .toolbar [data-tool="adjust"]').click();
  await page.locator('.chips .chip[data-key="exposure_ev"]').click();
  await page.locator('.panel.adjust input[type="range"]').evaluate((input) => {
    input.value = '0.7';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.locator('.editor .nav [data-act="editor-more"]').click();
  await page.locator('.ms[data-state="editor-more"] [data-act="more-copy"]').click();
  await page.waitForSelector('[data-state="copy-options"]');
  await page.locator('[data-state="copy-options"] .btn.primary').click();
  await page.waitForSelector('[data-state="copied-where"]');
  const apply = page.locator('[data-state="copied-where"] [data-act="apply-group"]');
  step.sheet = { group: await sheetText(page, '[data-state="copied-where"] .ghd .faint'), apply: await apply.innerText(), enabled: await apply.isEnabled() };
  if (step.sheet.enabled) {
    await apply.click();
    await page.waitForSelector('[data-state="confirm"]');
    step.sheetConfirm = await sheetText(page, '[data-state="confirm"] h2');
    await page.locator('[data-state="confirm"] [data-act="confirm"]').click();
    await page.waitForSelector('.pastebar[data-state="applied"]', { timeout: 30_000 });
  }
  const afterSheet = await editsOf(page);

  // 编辑器「⋯ → 套用到这一组」。
  if ((await page.locator('.app').getAttribute('data-screen')) !== 'editor') await openCell(page, srcId);
  await page.locator('.editor .nav [data-act="editor-more"]').click();
  const row = page.locator('.ms[data-state="editor-more"] [data-act="more-apply-group"]');
  step.menu = { detail: await row.locator('small').innerText() };
  await row.click();
  await page.waitForSelector('[data-state="confirm"]', { timeout: 5_000 }).catch(() => {});
  step.menu.confirm = await page.locator('[data-state="confirm"] h2').first().innerText().catch(() => null);
  if (step.menu.confirm) {
    await page.locator('[data-state="confirm"] [data-act="confirm"]').click();
    await page.waitForSelector('.pastebar[data-state="applied"]', { timeout: 30_000 });
  }
  const after = await editsOf(page);
  const pickRow = (rows, pair) => rows.find((r) => r.stem === pair.stem);
  step.edits = {
    targetAfterSheet: pickRow(afterSheet, target).ev,
    hiddenAfterSheet: pickRow(afterSheet, hidden).ev,
    hiddenRevKept: pickRow(after, hidden).rev === pickRow(before, hidden).rev,
    hiddenEv: pickRow(after, hidden).ev,
    targetEv: pickRow(after, target).ev,
  };
  await page.locator('.fmt-filter .chip[data-filter="all"]').tap().catch(() => {});
  step.pencilsAll = await page.locator('.gscroll .cell .edt').count().catch(() => -1);
  await ctx.close();
}

try {
  const chromium = await launchPinnedChromium({ args: GPU_ARGS });
  try {
    for (const [name, flow] of [['phone', phoneFlow], ['computer', computerFlow], ['paste', pasteFlow]]) {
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
