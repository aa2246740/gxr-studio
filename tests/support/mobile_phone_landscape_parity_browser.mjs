// phone-landscape-parity（2026-12-01）：手机横屏 844×390 上「参数」→ 配方参数页、相机配方表、「?」、LUT 输入色彩空间面板的
// 每个选项、裁剪手柄，都要摸得到。每个控件先滚进视口，再在它的中心点 elementFromPoint，打到的必须是它自己（或它里面的节点）。
// 开发服务器、SwiftShader、合成校准包、a12-50 样本照片、g250 测试包的相机配方文件、合成 .cube。stdout 只打一行 JSON，没有照片名、拍摄时间或 EXIF。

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
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';
const redact = (text) => String(text).replace(/\/(?:Volumes|Users|private|var|tmp)\/\S+/g, '[path]').slice(0, 600);
const frames = (page, ms = 120) => page.evaluate((wait) => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, wait)))), ms);

/** 滚进视口后在中心点打一下：在视口里、没被盖住。 */
function probe(locator) {
  return locator.evaluate((n) => {
    n.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = n.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    const inView = r.width > 0 && r.height > 0 && r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
    const desc = (e) => (e ? `${e.tagName.toLowerCase()}.${[...e.classList].join('.')}` : 'none');
    return { ok: inView && Boolean(top) && (top === n || n.contains(top)), inView, hit: desc(top), rect: [r.left, r.top, r.right, r.bottom].map(Math.round) };
  });
}

function help(page) {
  return page.evaluate(() => {
    const card = document.querySelector('.help-card');
    try {
      return Boolean(card?.matches(':popover-open'));
    } catch {
      return Boolean(card);
    }
  });
}

async function closeHelp(page) {
  if (await help(page)) {
    await page.keyboard.press('Escape');
    await frames(page);
  }
}

const out = { error: null };
const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, userAgent: IPHONE_UA });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (err) => errors.push(redact(err.message)));
const shot = async (name) => {
  if (manifest.shotsDir) await page.screenshot({ path: path.join(manifest.shotsDir, `${name}.png`), mask: [page.locator('.editor .nav .t')] });
};
try {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
  await page.locator('input.calibpick').setInputFiles(manifest.pack);
  await page.waitForFunction(() => window.__gxrBook?.pack?.kind === 'user' && !window.__gxrBook.packBusy, null, { timeout: 60_000 });
  await page.locator('input.filepick:not(.calibpick)').setInputFiles(manifest.files);
  await page.waitForFunction(
    () =>
      (document.querySelector('.app')?.dataset.screen === 'editor' && Boolean(document.querySelector('.editor')?.dataset.photo)) ||
      (!document.querySelector('.nav small')?.textContent?.includes('正在读取') && document.querySelectorAll('.cell').length >= 1),
    null,
    { timeout: 120_000 },
  );
  if (await page.evaluate(() => document.querySelector('.app')?.dataset.screen !== 'editor')) {
    await page.locator('.cell').first().evaluate((node) => node.click());
  }
  await page.waitForSelector('.screen.editor', { timeout: 30_000 });
  await page.waitForFunction(() => document.querySelector('.editor .strip[data-recipes]')?.dataset.state === 'calibrated', null, { timeout: 120_000 });
  await frames(page, 300);
  out.layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? '');
  out.tool = await page.evaluate(() => document.querySelector('.editor .band')?.dataset.tool ?? '');
  const photoBox = () => page.evaluate(() => {
    // 照片框是 .pv（舞台那一格从来不变，复审 P3）；左上角和大小都记下，进出裁剪都不能动（ipad_a 的规矩）。
    const r = document.querySelector('.screen.editor .stage .pv')?.getBoundingClientRect();
    return r ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null;
  });
  out.stageOnRecipe = await photoBox();
  await shot('phone-l-recipe');

  // 1. 「参数」→ 配方参数页。
  const pill = page.locator('.editor [data-act="recipe-knobs"]');
  out.pill = (await pill.count()) ? await probe(pill.first()) : { ok: false, hit: 'missing' };
  if (out.pill.ok) {
    await pill.first().click();
    await page.waitForFunction(() => {
      const fine = document.querySelector('.editor .recipe-fine');
      return fine && !fine.hidden && document.querySelectorAll('.editor .recipe-fine .krow').length > 0;
    }, null, { timeout: 10_000 });
    await frames(page, 300);
    out.fine = await page.evaluate(() => ({
      title: document.querySelector('.editor .band-recipe-hd .rname')?.textContent ?? '',
      rows: document.querySelectorAll('.editor .recipe-fine .krow:not([hidden])').length,
    }));
    await shot('phone-l-knobs');
    // 配方参数页第一次打开时「?」卡片自己弹一次：它不能盖住旋钮和「?」。
    out.autoHelp = await help(page);
    out.knobUnderHelp = await probe(page.locator('.editor .recipe-fine .krow:not([hidden]) input[type="range"]').first());
    out.qUnderHelp = await probe(page.locator('.editor [data-act="recipe-help"]').first());
    await closeHelp(page);
    // 和竖屏一样，一进配方参数页就看得见滑块那一行，不用先往下滚。
    out.fine.knobsBox = await page.evaluate(() => {
      const r = document.querySelector('.editor .recipe-fine .knobs')?.getBoundingClientRect();
      return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom), inView: r.top >= 0 && r.bottom <= innerHeight } : null;
    });
    out.fine.nameW = await page.evaluate(() => Math.round(document.querySelector('.editor .band-recipe-hd .rname')?.getBoundingClientRect().width ?? 0));
    await shot('phone-l-knobs-head');
    out.knob = await probe(page.locator('.editor .recipe-fine .krow:not([hidden]) input[type="range"]').first());
    // 旋钮一行：名字和档位在上面，滑块在下面占满整列。
    out.knobRow = await page.evaluate(() => {
      const row = document.querySelector('.editor .recipe-fine .krow:not([hidden])');
      const box = (sel) => row?.querySelector(sel)?.getBoundingClientRect();
      const t = box('input[type="range"]');
      const lab = box('.lab');
      const val = box('.val');
      return { trackW: t ? Math.round(t.width) : 0, twoLine: Boolean(t && lab && val && lab.bottom <= t.top + 1 && val.bottom <= t.top + 1) };
    });
    out.back = await probe(page.locator('.editor .recipe-fine .fine-back'));

    // 2. 「?」。
    const q = page.locator('.editor [data-act="recipe-help"]');
    out.q = (await q.count()) ? await probe(q.first()) : { ok: false, hit: 'missing' };
    if (out.q.ok) {
      await q.first().click();
      await frames(page, 200);
      out.helpOpen = await help(page);
      out.helpDone = (await page.locator('.help-card [data-act="help-done"]').count()) ? await probe(page.locator('.help-card [data-act="help-done"]')) : null;
      await shot('phone-l-help');
      await closeHelp(page);
    }

    // 3. 相机配方表：打开，每一行和「复制文字」都滚得到、没被盖住。
    const sheetBtn = page.locator('.editor [data-act="recipe-sheet"]');
    out.sheetBtn = (await sheetBtn.count()) ? await probe(sheetBtn.first()) : { ok: false, hit: 'missing' };
    if (out.sheetBtn.ok) {
      await sheetBtn.first().click();
      await page.waitForSelector('.recipe-sheet', { timeout: 5_000 });
      await frames(page, 200);
      const rows = page.locator('.recipe-sheet .sheet-row');
      out.sheetRows = [];
      for (let i = 0; i < (await rows.count()); i += 1) out.sheetRows.push(await probe(rows.nth(i)));
      out.sheetCopy = await probe(page.locator('.recipe-sheet [data-act="recipe-sheet-copy"]'));
      await shot('phone-l-recipe-sheet');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.recipe-sheet'), null, { timeout: 5_000 });
    }
    await page.locator('.editor .recipe-fine .fine-back').click();
    await frames(page, 200);
  }
  out.stageAfterKnobs = await photoBox();

  // 调整：滑块也要占满整列。
  await page.locator('.editor .toolbar .tbtn[data-tool="adjust"]').click();
  await page.waitForSelector('.editor .panel.adjust:not([hidden]) .big input[type="range"]', { timeout: 10_000 });
  await frames(page, 200);
  out.adjust = await probe(page.locator('.editor .panel.adjust .big input[type="range"]'));
  out.adjust.trackW = await page.locator('.editor .panel.adjust .big input[type="range"]').evaluate((n) => Math.round(n.getBoundingClientRect().width));
  await shot('phone-l-adjust');
  await page.locator('.editor .toolbar .tbtn[data-tool="recipe"]').click();
  await frames(page, 200);

  // 4. LUT：导入合成 .cube，选上，开「色彩空间」，每个输入色彩空间都点得到、点了变成选中。
  await page.locator('.editor .panel.recipe .mode-btn[data-mode="lut"]').click();
  await page.waitForFunction(() => {
    const p = document.querySelector('.editor .panel.lut');
    return p && !p.hidden;
  }, null, { timeout: 10_000 });
  await page.locator('input.lutpick').setInputFiles(manifest.cube);
  await page.waitForFunction(() => (window.__gxrLutBook?.list?.()?.length ?? 0) >= 1, null, { timeout: 30_000 });
  const lutCard = page.locator('.editor .panel.lut .strip .rc:not([data-lut="none"])').first();
  await lutCard.click();
  await page.waitForSelector('.editor .panel.lut .strip .rc.on:not([data-lut="none"])', { timeout: 10_000 });
  // 点一个选项就存下并关上面板；下一次打开时它是选中的那个。
  const openSpace = async () => {
    await page.locator('.editor .panel.lut .lut-space-tile').click();
    await page.waitForSelector('.lut-space-sheet', { timeout: 5_000 });
    await frames(page, 150);
  };
  const pressed = (id) => page.evaluate((want) => document.querySelector(`.lut-space-sheet .lut-space-opt[data-space="${want}"]`)?.getAttribute('aria-pressed') === 'true', id);
  await openSpace();
  await shot('phone-l-lut-space');
  const ids = await page.evaluate(() => [...document.querySelectorAll('.lut-space-sheet .lut-space-opt')].map((n) => n.dataset.space));
  out.space = [];
  for (const id of ids) {
    if (out.space.length) {
      await openSpace();
      const prev = out.space[out.space.length - 1];
      prev.selected = prev.ok && (await pressed(prev.id));
    }
    const opt = page.locator(`.lut-space-sheet .lut-space-opt[data-space="${id}"]`);
    const p = await probe(opt);
    out.space.push({ id, ...p, selected: false });
    if (p.ok) {
      const box = await opt.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForFunction(() => !document.querySelector('.lut-space-sheet'), null, { timeout: 5_000 }).catch(() => {});
    }
    if (await page.locator('.lut-space-sheet').count()) {
      await page.locator('.lut-space-sheet > .hd button').click();
      await page.waitForFunction(() => !document.querySelector('.lut-space-sheet'), null, { timeout: 5_000 });
    }
    await frames(page, 100);
  }
  await openSpace();
  const last = out.space[out.space.length - 1];
  if (last) last.selected = last.ok && (await pressed(last.id));
  const segs = page.locator('.lut-space-sheet .lut-adv-row .seg button');
  out.spaceSegs = [];
  for (let i = 0; i < (await segs.count()); i += 1) out.spaceSegs.push(await probe(segs.nth(i)));
  out.spaceDone = await probe(page.locator('.lut-space-sheet > .hd button'));
  await page.locator('.lut-space-sheet > .hd button').click();
  await page.waitForFunction(() => !document.querySelector('.lut-space-sheet'), null, { timeout: 5_000 });
  await page.locator('.editor .panel.lut .mode-btn[data-mode="recipe"]').click();
  await frames(page, 200);

  // 5. 裁剪：每个手柄整个在视口里；四个角的中心点打到角手柄自己。
  await page.locator('.editor .toolbar .tbtn[data-tool="crop"]').click();
  await page.waitForSelector('.editor .crop-overlay:not([hidden]) .ch.corner', { timeout: 10_000 });
  await frames(page, 400);
  await shot('phone-l-crop');
  out.handles = await page.evaluate(() => [...document.querySelectorAll('.editor .crop-overlay .ch')].map((n) => {
    const r = n.getBoundingClientRect();
    return { cls: [...n.classList].join('.'), rect: [r.left, r.top, r.right, r.bottom].map(Math.round), inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight };
  }));
  const corners = page.locator('.editor .crop-overlay .ch.corner');
  out.corners = [];
  for (let i = 0; i < (await corners.count()); i += 1) out.corners.push(await probe(corners.nth(i)));
  out.stageOnCrop = await photoBox();
  // 上下两条边手柄：中心点打到它自己，拖一下那条边真的跟着走。2026-12-03 起框居中尽量大、离舞台留 20 px 边距，
  // 松手后照片和框一起回到居中最大，所以「跟着走」在松手前量，松手后再核对裁剪真的变了。
  const cboxTop = () => page.evaluate(() => {
    const r = document.querySelector('.editor .crop-overlay .cbox')?.getBoundingClientRect();
    return r ? { top: r.top, bottom: r.bottom } : null;
  });
  out.edges = {};
  for (const [h, dy] of [['t', 40], ['b', -40]]) {
    const loc = page.locator(`.editor .crop-overlay .ch.edge.${h}`);
    const p = await probe(loc);
    const before = await cboxTop();
    const rectBefore = await page.evaluate(() => window.__gxrCropView?.()?.rect ?? null);
    let after = null;
    if (p.ok) {
      const box = await loc.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + dy, { steps: 6 });
      await frames(page, 2);
      after = await cboxTop();
      await page.mouse.up();
      await frames(page, 400);
    }
    const rectAfter = await page.evaluate(() => window.__gxrCropView?.()?.rect ?? null);
    const moved = before && after ? Math.round(h === 't' ? after.top - before.top : before.bottom - after.bottom) : 0;
    const committed = Boolean(rectBefore && rectAfter && Math.abs(rectAfter.h - rectBefore.h) > 1e-4);
    out.edges[h] = { ...p, moved, committed };
  }
  out.stageAfterDrag = await photoBox();
  await page.locator('.editor .toolbar .tbtn[data-tool="recipe"]').click();
  await frames(page, 300);
  out.stageBack = await photoBox();
} catch (err) {
  out.error = redact(err?.stack ?? err);
} finally {
  out.errors = errors;
  await ctx.close();
  await browser.close();
}
console.log(JSON.stringify(out));
