// ux-final-editor（2026-11-30）：电脑和 iPad 打开照片先在「调整」、工具顺序和「配方参数 / LUT 设置」、「?」卡片自己弹一次、
// 「相机配方表」三种配方的行、「还原」一次落定、双击回到打开时的档位、松手才换的旋钮的「松手生效 / 套用中…」、手机「参数」胶囊。
// 开发服务器（读得到 __gxrEdits）、SwiftShader、上传合成校准包。stdout 只打一行 JSON，没有照片名、拍摄时间或 EXIF。

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const browser = await launchPinnedChromium({
  args: ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'],
});
const IPAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const redact = (text) => String(text).replace(/\/(?:Volumes|Users|private|var|tmp)\/\S+/g, '[path]').slice(0, 600);
const frames = (page, ms = 120) => page.evaluate((wait) => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, wait)))), ms);

async function newPage(opts) {
  const ctx = await browser.newContext({ locale: 'zh-CN', deviceScaleFactor: 1, ...opts });
  await ctx.addInitScript(() => {
    // 复制文字：记下写进剪贴板的那一句（无头浏览器没有剪贴板权限）。
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied.push(t); } } });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(redact(err.message)));
  return { ctx, page, errors };
}

async function load(page) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
  await page.locator('input.calibpick').setInputFiles(manifest.pack);
  await page.waitForFunction(() => window.__gxrBook?.pack?.kind === 'user' && !window.__gxrBook.packBusy, null, { timeout: 60_000 });
  await page.locator('input.filepick:not(.calibpick)').setInputFiles(manifest.files);
  await page.waitForFunction(() => !document.querySelector('.nav small')?.textContent?.includes('正在读取') && document.querySelectorAll('.cell').length >= 2, null, { timeout: 120_000 });
}

async function openNth(page, n) {
  await page.locator('.cell').nth(n).evaluate((node) => node.click());
  await page.waitForSelector('.screen.editor', { timeout: 30_000 });
  await page.waitForFunction(() => document.querySelector('.editor .strip[data-recipes]')?.dataset.state === 'calibrated', null, { timeout: 120_000 });
  await page.waitForFunction(() => {
    const s = document.querySelector('.app')?.dataset.settled;
    return Boolean(s && s !== '0');
  }, null, { timeout: 120_000 });
  await frames(page, 300);
}

async function backToGrid(page) {
  await page.locator('.editor .nav .nav-back').click();
  await page.waitForSelector('.app[data-screen="grid"]', { timeout: 30_000 });
}

/** 工具栏：顺序、各键的字、哪个选中；带子显示的工具；调整页选中的参数。 */
function tabs(page) {
  return page.evaluate(() => {
    const btns = [...document.querySelectorAll('.editor .toolbar .tbtn')];
    return {
      layout: document.querySelector('.app')?.dataset.layout ?? '',
      order: btns.map((b) => b.dataset.tool),
      labels: btns.map((b) => b.querySelector('.tlab')?.textContent ?? ''),
      selected: btns.filter((b) => b.getAttribute('aria-selected') === 'true').map((b) => b.dataset.tool),
      band: document.querySelector('.editor .band')?.dataset.tool ?? '',
      adjustKey: document.querySelector('.editor .panel.adjust .chip.on, .editor .panel.adjust .arow')?.dataset.key ?? null,
      lutPanel: Boolean(document.querySelector('.editor .panel.lut') && !document.querySelector('.editor .panel.lut').closest('[hidden]') && !document.querySelector('.editor .panel.lut').hidden),
    };
  });
}

const tool = async (page, id) => {
  await page.locator(`.editor .toolbar .tbtn[data-tool="${id}"]`).click();
  await frames(page, 200);
};

/** 面板顶上那一行的配方状态（复审 P2）：看得见、在面板里、整页只有一个、那一行不溢出。 */
function topStatus(page) {
  return page.evaluate(() => {
    const vis = (n) => Boolean(n) && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
    const all = [...document.querySelectorAll('.editor [data-act="recipe-status"]')];
    const btn = document.querySelector('.editor .band > .ipad-hist-area > .phead [data-act="recipe-status"]');
    const head = btn?.closest('.phead');
    const band = document.querySelector('.editor > .band')?.getBoundingClientRect();
    const r = btn?.getBoundingClientRect();
    return {
      count: all.length,
      visible: vis(btn),
      text: btn?.textContent ?? '',
      state: btn?.dataset.state ?? null,
      inBand: Boolean(r && band && r.left >= band.left - 0.5 && r.right <= band.right + 0.5 && r.top >= band.top - 0.5),
      rowFits: head ? head.scrollWidth <= head.clientWidth + 1 : null,
      textFits: btn ? (btn.querySelector('.status-text')?.scrollWidth ?? 0) <= (btn.querySelector('.status-text')?.clientWidth ?? 0) + 1 : null,
      tool: document.querySelector('.editor .band')?.dataset.tool ?? '',
    };
  });
}

/** 「?」卡片：开着没有、多宽、写了什么。 */
function help(page) {
  return page.evaluate(() => {
    const card = document.querySelector('.help-card');
    let open = false;
    try {
      open = Boolean(card?.matches(':popover-open'));
    } catch {
      open = Boolean(card);
    }
    const r = card?.getBoundingClientRect();
    return { open, width: r ? Math.round(r.width) : 0, text: open ? card.innerText.replace(/\s+/g, ' ').trim() : '', inView: r ? r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight : false };
  });
}

const edits = (page) => page.evaluate(() => {
  const stem = document.querySelector('.screen.editor')?.dataset.photo;
  const row = window.__gxrEdits?.().find((item) => item.stem === stem) ?? null;
  return row ? { rev: row.rev, choice: row.choice, levels: row.levels } : null;
});

/** 配方卡：按 data-card 点下面那条里的卡，等配方参数页的旋钮换成这张的。 */
async function pickCard(page, id, rows) {
  await page.locator(`.editor .ipad-strip-host .rc[data-card="${id}"]`).click();
  await page.waitForFunction(([want, n]) => document.querySelector('.editor .panel.recipe .knobs')?.dataset.card === want && document.querySelectorAll('.editor .panel.recipe .krow').length === n, [id, rows], { timeout: 20_000 });
  await frames(page, 200);
}

async function readSheet(page) {
  await page.locator('.editor [data-act="recipe-sheet"]:visible').first().click();
  await page.waitForSelector('.recipe-sheet', { timeout: 5_000 });
  const got = await page.evaluate(() => {
    const sheet = document.querySelector('.recipe-sheet');
    const r = sheet.getBoundingClientRect();
    return {
      title: sheet.querySelector('h2')?.textContent ?? '',
      aria: sheet.getAttribute('aria-label') ?? '',
      entry: [...document.querySelectorAll('.editor [data-act="recipe-sheet"]')].filter((n) => n.getClientRects().length > 0).map((n) => n.textContent),
      header: sheet.querySelector('.sheet-sub')?.textContent ?? '',
      rows: [...sheet.querySelectorAll('.sheet-row')].map((row) => ({
        cam: row.querySelector('.cam')?.textContent ?? '',
        cn: row.querySelector('.cn')?.textContent ?? '',
        level: row.querySelector('.lv')?.textContent ?? '',
        changed: row.dataset.changed === '1',
        dot: Boolean(row.querySelector('.was .dot')),
        was: row.querySelector('.was')?.textContent ?? '',
        digits: parseFloat(getComputedStyle(row.querySelector('.lv')).fontSize),
        tabular: getComputedStyle(row.querySelector('.lv')).fontVariantNumeric,
      })),
      foot: sheet.querySelector('.sheet-foot p')?.textContent ?? '',
      copyBtn: sheet.querySelector('[data-act="recipe-sheet-copy"]')?.textContent ?? '',
      box: { left: Math.round(r.left), right: Math.round(innerWidth - r.right), top: Math.round(r.top), bottom: Math.round(innerHeight - r.bottom), width: Math.round(r.width) },
    };
  });
  await page.locator('.recipe-sheet [data-act="recipe-sheet-copy"]').click();
  await page.waitForFunction(() => window.__copied.length > 0, null, { timeout: 5_000 });
  got.copied = await page.evaluate(() => window.__copied.pop());
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.recipe-sheet'), null, { timeout: 5_000 });
  return got;
}

/** 键盘把一个旋钮往右挪一格（input + change，等于松手）。 */
async function nudge(page, knob, key = 'ArrowRight') {
  await page.locator(`.editor .krow[data-knob="${knob}"] input`).focus();
  await page.keyboard.press(key);
  await frames(page, 200);
}

const knobVal = (page, knob) => page.locator(`.editor .krow[data-knob="${knob}"] .val`).evaluate((n) => ({ text: n.textContent, changed: n.classList.contains('changed'), color: getComputedStyle(n).color }));
const restoreState = (page) => page.locator('.editor [data-act="recipe-restore"]:visible').first().evaluate((n) => ({ text: n.textContent, disabled: n.disabled }));

async function computer(out) {
  const { ctx, page, errors } = await newPage({ viewport: { width: 1512, height: 982 }, hasTouch: false });
  try {
    await load(page);
    await openNth(page, 0);
    const c = (out.computer = {});
    c.opened = await tabs(page);
    // 这张样本照片不在校准过的 ISO 上：停在「调整」时面板顶上就写「校准范围外（推算）」，点它是原来那张「配方状态」表。
    await page.waitForFunction(() => document.querySelector('.editor .phead [data-act="recipe-status"]'), null, { timeout: 30_000 }).catch(() => null);
    c.status = await topStatus(page);
    if (c.status.visible) {
      await page.locator('.editor .phead [data-act="recipe-status"]').click();
      await page.waitForSelector('.recipe-info-sheet', { timeout: 10_000 });
      c.statusSheet = await page.evaluate(() => ({ title: document.querySelector('.recipe-info-sheet h2')?.textContent ?? '', text: document.querySelector('.recipe-info-sheet')?.innerText.replace(/\s+/g, ' ') ?? '' }));
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.recipe-info-sheet'), null, { timeout: 5_000 });
      c.statusAfterSheet = await tabs(page);
    }
    // 「?」还没弹：配方参数页还没打开过。
    c.beforeKnobs = await help(page);
    // 下面那条切到 LUT：同一个键叫「LUT 设置」，里面是 LUT 面板。
    await page.locator('.editor .ipad-recipe-strip .vseg-btn[data-mode="lut"]').click();
    await frames(page, 200);
    await tool(page, 'recipe');
    c.lut = await tabs(page);
    await page.locator('.editor .ipad-recipe-strip .vseg-btn[data-mode="recipe"]').click();
    await frames(page, 300);
    c.back = await tabs(page);
    c.autoOpen = await help(page);
    await page.keyboard.press('Escape');
    await frames(page);
    c.afterEsc = await help(page);
    await tool(page, 'adjust');
    await tool(page, 'recipe');
    c.again = await help(page);
    await page.locator('.editor [data-act="recipe-help"]').click();
    await frames(page);
    c.clicked = await help(page);
    await page.locator('.help-card [data-act="help-done"]').click();
    await frames(page);
    c.done = await help(page);
    await page.locator('.editor [data-act="recipe-help"]').click();
    await frames(page);
    await page.mouse.click(300, 300); // 照片上，卡片外面
    await frames(page);
    c.outside = await help(page);

    // 相机配方表：彩色（9 行）、原厂标准（8 行，没有 Amt）、黑白（Cont High Shad Fade Filt）。
    await pickCard(page, 'builtin:1', 9);
    const color = await readSheet(page);
    await pickCard(page, 'builtin:4', 8);
    const stock = await readSheet(page);
    await pickCard(page, 'builtin:3', 5);
    const mono = await readSheet(page);
    out.sheets = { color, stock, mono };

    // 改两格 → 相机配方表标出来、「还原」能点、数值是强调色；「还原」只加一次 rev，档位回去。
    await pickCard(page, 'builtin:1', 9);
    const r0 = await restoreState(page);
    const plain = await knobVal(page, 'contrast');
    await nudge(page, 'contrast');
    await nudge(page, 'contrast');
    await nudge(page, 'fade');
    const changedVal = await knobVal(page, 'contrast');
    const changedSheet = await readSheet(page);
    const r1 = await restoreState(page);
    const e1 = await edits(page);
    await page.locator('.editor [data-act="recipe-restore"]:visible').first().click();
    await frames(page, 300);
    const e2 = await edits(page);
    const r2 = await restoreState(page);
    const restoredVal = await knobVal(page, 'contrast');
    // 双击一根旋钮：这一根回到打开时的档位。
    await nudge(page, 'highlight');
    const hiMoved = await knobVal(page, 'highlight');
    await page.locator('.editor .krow[data-knob="highlight"] input').dblclick();
    await frames(page, 300);
    const hiBack = await knobVal(page, 'highlight');
    out.restore = { r0, plain, changedVal, changedSheet: changedSheet.rows.filter((r) => r.changed).map((r) => [r.cam, r.level, r.was]), copied: changedSheet.copied, r1, e1, e2, r2, restoredVal, hiMoved, hiBack };

    // 松手才换的旋钮（饱和度）：拖动时胶囊写「松手生效」，松手以后「套用中…」直到新表换上。
    const sat = page.locator('.editor .krow[data-knob="saturation"] input');
    const box = await sat.boundingBox();
    // 数值胶囊平时只在导出条占住顶槽时出来（scrub_pill.ts）：这里假装有导出条，好读到拖动时那一句。
    await page.evaluate(() => { document.querySelector('.app').dataset.export = 'test'; });
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2, { steps: 6 });
    await frames(page, 100);
    const pill = await page.evaluate(() => document.querySelector('.scrub-pill')?.textContent ?? '');
    const cueTag = await page.evaluate(() => { const t = document.querySelector('.editor .krow[data-knob="saturation"] .applying'); return t && !t.hidden ? t.textContent : ''; });
    await page.evaluate(() => { delete document.querySelector('.app').dataset.export; });
    const keyBefore = await page.locator('.app').getAttribute('data-recipe-key');
    await page.mouse.up();
    const applying = await page.evaluate(() => {
      const row = document.querySelector('.editor .krow[data-knob="saturation"]');
      const tag = row?.querySelector('.applying');
      return { flag: row?.dataset.applying, text: tag && !tag.hidden ? tag.textContent : '', opacity: getComputedStyle(row.querySelector('.val')).opacity };
    });
    await page.waitForFunction((was) => document.querySelector('.app')?.getAttribute('data-recipe-key') !== was && document.querySelector('.editor .krow[data-knob="saturation"]')?.dataset.applying === '0', keyBefore, { timeout: 60_000 }).catch(() => null);
    const landed = await page.evaluate(() => {
      const row = document.querySelector('.editor .krow[data-knob="saturation"]');
      return { flag: row?.dataset.applying, hidden: row?.querySelector('.applying')?.hidden ?? null, key: document.querySelector('.app')?.getAttribute('data-recipe-key') };
    });
    // 拖「对比度」（跟手的旋钮）：没有「松手生效」。
    const con = await page.locator('.editor .krow[data-knob="contrast"] input').boundingBox();
    await page.mouse.move(con.x + con.width / 2, con.y + con.height / 2);
    await page.mouse.down();
    await page.mouse.move(con.x + con.width * 0.6, con.y + con.height / 2, { steps: 4 });
    const liveTag = await page.evaluate(() => { const t = document.querySelector('.editor .krow[data-knob="contrast"] .applying'); return t && !t.hidden ? t.textContent : ''; });
    await page.mouse.up();
    await frames(page, 300);
    out.release = { pill, cueTag, liveTag, applying, landed, keyChanged: landed.key !== keyBefore };

    // 换工具时面板回到顶上。
    await tool(page, 'adjust');
    await page.evaluate(() => { const b = document.querySelector('.editor .band-body'); b.style.minHeight = '0'; b.scrollTop = 40; });
    await tool(page, 'crop');
    out.scrollReset = await page.evaluate(() => document.querySelector('.editor .band-body')?.scrollTop ?? -1);

    // 下一张照片：还是先在「调整」，「?」不再自己弹。
    await backToGrid(page);
    await openNth(page, 1);
    const second = await tabs(page);
    await tool(page, 'recipe');
    out.secondPhoto = { tabs: second, help: await help(page) };
    // 配方卡说明的字和筛选表。
    await page.waitForFunction(() => document.querySelector('.editor .rc .th[data-source]:not([data-source=""])'), null, { timeout: 90_000 }).catch(() => null);
    out.cardSource = await page.evaluate(() => [...new Set([...document.querySelectorAll('.editor .rc .th')].map((n) => n.dataset.source).filter(Boolean))]);
    await page.locator('.editor .ipad-recipe-strip [data-act="recipe-filter"]').click();
    await page.waitForSelector('.filter-sheet', { timeout: 5_000 });
    out.filter = await page.evaluate(() => [...document.querySelectorAll('.filter-sheet .filter-item b')].map((n) => n.textContent.replace(/\s*\d+$/, '')));
    await page.keyboard.press('Escape');
    if (manifest.shotsDir) {
      await page.locator('.editor .ipad-strip-host .rc[data-card="builtin:1"]').click();
      await frames(page, 800);
      await page.screenshot({ path: path.join(manifest.shotsDir, 'after-computer-1512x982-recipe.png'), mask: [page.locator('.ipad-filmstrip .fgh'), page.locator('.editor .nav small')] });
      await tool(page, 'adjust');
      await frames(page, 400);
      await page.screenshot({ path: path.join(manifest.shotsDir, 'after-computer-1512x982-open.png'), mask: [page.locator('.ipad-filmstrip .fgh'), page.locator('.editor .nav small')] });
    }
    out.computerErrors = errors;
  } finally {
    await ctx.close();
  }
}

async function ipad(out) {
  const { ctx, page, errors } = await newPage({ viewport: { width: 1366, height: 1024 }, hasTouch: true, isMobile: true, userAgent: IPAD_UA });
  try {
    await load(page);
    await openNth(page, 0);
    const opened = await tabs(page);
    await page.waitForFunction(() => document.querySelector('.editor .phead [data-act="recipe-status"]'), null, { timeout: 30_000 }).catch(() => null);
    const panelW = await page.evaluate(() => Math.round(document.querySelector('.editor > .band').getBoundingClientRect().width));
    const statusOnAdjust = await topStatus(page);
    await tool(page, 'recipe');
    out.ipad = { opened, panelW, statusOnAdjust, help: await help(page), qInTop: await page.locator('.editor .ipad-hist-area .phead [data-act="recipe-help"]').count() };
    out.ipadErrors = errors;
  } finally {
    await ctx.close();
  }
}

async function phone(out) {
  const { ctx, page, errors } = await newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  try {
    await load(page);
    await openNth(page, 0);
    const opened = await tabs(page);
    const head = () => page.evaluate(() => ({
      name: document.querySelector('.editor .band-recipe-hd .rname')?.textContent ?? '',
      pill: document.querySelector('.editor .band-recipe-hd [data-act="recipe-knobs"]')?.textContent ?? null,
      sheetBtn: document.querySelector('.editor .band-recipe-hd [data-act="recipe-sheet"]')?.textContent ?? null,
      // 带头放得下：「相机配方表」不折行、不被截，配方参数页标题至少露出 60 px。
      fits: (() => {
        const b = document.querySelector('.editor .band-recipe-hd [data-act="recipe-sheet"]');
        const n = document.querySelector('.editor .band-recipe-hd .rname');
        const hd = document.querySelector('.editor .band-hd')?.getBoundingClientRect();
        if (!b || !n || !hd) return null;
        const r = b.getBoundingClientRect();
        return { btn: b.scrollWidth <= b.clientWidth + 1 && r.height <= 44 && r.right <= hd.right + 1, nameW: Math.round(n.getBoundingClientRect().width) };
      })(),
      q: Boolean(document.querySelector('.editor .band-recipe-hd [data-act="recipe-help"]')),
      qRightOfSheet: (() => {
        const q = document.querySelector('.editor .band-recipe-hd [data-act="recipe-help"]')?.getBoundingClientRect();
        const s = document.querySelector('.editor .band-recipe-hd [data-act="recipe-sheet"]')?.getBoundingClientRect();
        return Boolean(q && s && q.left >= s.right - 1);
      })(),
      lbl: document.querySelector('.editor .band-hd .lbl')?.textContent ?? '',
      chips: [...document.querySelectorAll('.editor .recipe-fine .knob-chips .chip')].map((n) => n.textContent),
      fine: !document.querySelector('.editor .recipe-fine')?.hidden,
    }));
    const cards = await head();
    if (manifest.shotsDir) await page.screenshot({ path: path.join(manifest.shotsDir, 'after-phone-390x844-open.png'), mask: [page.locator('.editor .nav small')] });
    await page.locator('.editor .band-recipe-hd [data-act="recipe-knobs"]').click();
    await frames(page, 300);
    const knobs = await head();
    const autoOpen = await help(page);
    if (manifest.shotsDir) await page.screenshot({ path: path.join(manifest.shotsDir, 'after-phone-390x844-knobs.png'), mask: [page.locator('.editor .nav small')] });
    await page.locator('.help-card [data-act="help-done"]').click();
    await frames(page);
    const sheet = await readSheet(page);
    // 退出再点一下选中的卡：照样进配方参数页，「?」不再自己弹。
    await page.locator('.editor .recipe-fine .fine-back').click();
    await frames(page, 200);
    // 先点一张卡选上，再点一次进配方参数页。
    const card = page.locator('.editor .panel.recipe .strip .rc[data-card="builtin:1"]');
    await card.evaluate((n) => n.click());
    await page.waitForSelector('.editor .panel.recipe .strip .rc.on[data-card="builtin:1"]', { timeout: 10_000 });
    await card.evaluate((n) => n.click());
    await frames(page, 300);
    out.phone = { opened, cards, knobs, autoOpen, sheetBox: sheet.box, sheetRows: sheet.rows.length, viaCard: await head(), helpAgain: await help(page) };
    out.phoneErrors = errors;
  } finally {
    await ctx.close();
  }
}

const out = { error: null };
try {
  for (const [name, fn] of [['computer', computer], ['ipad', ipad], ['phone', phone]]) {
    if (manifest.only && !manifest.only.includes(name)) continue;
    try {
      await fn(out);
    } catch (err) {
      out.error = `${name}: ${redact(err?.stack ?? err)}`;
      break;
    }
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify(out));
