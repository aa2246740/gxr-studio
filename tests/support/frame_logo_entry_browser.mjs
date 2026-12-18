// 电脑 / iPad / 手机横屏的边框面板：选了带选项的款式后「设置」看得见，点开后款式卡收起、「标志」点得到，标志页能换标志
// （tests/test_frame_logo_entry_browser.py 起 Vite 和这个脚本）。
// 起因（机主 2026-12-01「电脑端边框加不了 logo」）：iPad/电脑版式给款式卡写了 display: grid，盖过了 [hidden]，
// 点「设置」后「设置」按设计藏起来，卡片却还占着面板，「标志」那排被挤到下面、点不到。
// 每一步先量「点得到吗」（滚进视野后，中心点 elementFromPoint 是它自己或它里面的东西），点不到就记下来、这一轮不再往下走，
// 不靠 Playwright 的点击超时；报告里只有选择器、尺寸和状态，没有照片信息。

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

const RUNS = manifest.runs;
const out = { runs: {}, pageErrors: [], error: null };

async function reach(page, sel) {
  return page.evaluate((s) => {
    const e = [...document.querySelectorAll(s)].find((n) => n.getClientRects().length > 0) ?? document.querySelector(s);
    if (!e) return 'missing';
    if (e.closest('[hidden]')) return 'hidden';
    e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return 'zero-size';
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return 'off-screen';
    const hit = document.elementFromPoint(x, y);
    if (!hit) return 'nothing-at-centre';
    return hit === e || e.contains(hit) ? 'ok' : `covered-by:${hit.className || hit.tagName}`;
  }, sel);
}

async function state(page) {
  return page.evaluate(() => {
    const shown = (s) => {
      const e = document.querySelector(s);
      return !!e && e.getClientRects().length > 0 && getComputedStyle(e).display !== 'none';
    };
    const edits = window.__gxrEdits?.() ?? [];
    const b = edits[0]?.border ?? {};
    return {
      layout: document.querySelector('.app')?.dataset.layout ?? null,
      title: document.querySelector('.panel.frame .ipad-sub-title')?.textContent ?? null,
      stripShown: shown('.panel.frame .strip'),
      controlsShown: shown('.panel.frame .fcontrols'),
      logoChip: !!document.querySelector('.panel.frame .fcontrols [data-act="frame-logo"]'),
      border: { style: b.style ?? null, logo: b.logo ?? null, show_logo: b.show_logo ?? null },
    };
  });
}

async function walk(run) {
  const steps = [];
  let layout = null;
  const fail = (label, why, extra = {}) => {
    steps.push({ label, ok: false, why, ...extra });
    return { steps, failed: label, layout };
  };
  const ctx = await browser.newContext(run.context);
  if (run.touch) await ctx.addInitScript(touchPoints, run.touch);
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${run.name}: ${String(err.message).split('\n')[0].slice(0, 200)}`));
  try {
    await page.goto(baseUrl);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
      const reloaded = await page.waitForEvent('framenavigated', { timeout: 3_500 }).then(() => true).catch(() => false);
      if (!reloaded) break;
    }
    await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(manifest.pairs);
    await page.waitForFunction(
      () => {
        if (document.querySelector('.app')?.dataset.screen === 'editor') return Boolean(document.querySelector('.editor')?.dataset.photo);
        return Boolean(document.querySelector('.cell canvas'));
      },
      null,
      { timeout: 60_000 },
    );
    if (await page.evaluate(() => document.querySelector('.app')?.dataset.screen !== 'editor')) {
      await page.locator('.cell').first().click();
    }
    await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
    layout = await page.evaluate(() => document.querySelector('.app')?.dataset.layout ?? null);
    const frameTab = page.locator('.editor .toolbar [data-tool="frame"]').filter({ visible: true });
    if (await frameTab.count()) {
      await frameTab.first().click();
    } else {
      await page.locator('.editor .toolbar [data-tool="more"]').filter({ visible: true }).first().click();
      await page.locator('[data-more="frame"]').filter({ visible: true }).first().click();
    }
    await page.waitForSelector('.panel.frame .rc[data-style="hasselblad"]', { state: 'visible', timeout: 15_000 });

    for (const style of run.styles) {
      const card = `.panel.frame .rc[data-style="${style}"]`;
      const back = '.panel.frame [data-act="frame-back"]';
      if (await page.locator(back).isVisible()) await page.locator(back).click();
      const cardAt = await reach(page, card);
      if (cardAt !== 'ok') return fail(`${style}: card`, cardAt, await state(page));
      await page.locator(card).click();
      await page.waitForFunction((s) => document.querySelector(`.panel.frame .rc[data-style="${s}"]`)?.classList.contains('on'), style, { timeout: 15_000 });
      const opts = await reach(page, '[data-act="frame-opts-ipad"]');
      if (style === 'none') {
        steps.push({ label: 'none: 设置 stays away', ok: opts === 'hidden', why: opts, ...(await state(page)) });
        continue;
      }
      if (opts !== 'ok') return fail(`${style}: 设置 visible`, opts, await state(page));
      steps.push({ label: `${style}: 设置 visible`, ok: true });
      if (run.shotDir) await page.screenshot({ path: `${run.shotDir}/${run.name}-${style}-header.png` });
      await page.locator('[data-act="frame-opts-ipad"]').click();
      const opened = await state(page);
      if (opened.stripShown || !opened.controlsShown) return fail(`${style}: options replace the cards`, 'cards still shown', opened);
      const backAt = await reach(page, back);
      if (backAt !== 'ok') return fail(`${style}: ‹ 边框 reachable`, backAt, opened);
      const wantLogo = run.logoStyles.includes(style);
      if (opened.logoChip !== wantLogo) return fail(`${style}: 标志 chip present`, `got ${opened.logoChip}`, opened);
      steps.push({ label: `${style}: options open`, ok: true });
      if (run.shotDir) await page.screenshot({ path: `${run.shotDir}/${run.name}-${style}-options.png` });
      if (!wantLogo) continue;
      const chipAt = await reach(page, '.panel.frame [data-act="frame-logo"]');
      if (chipAt !== 'ok') return fail(`${style}: 标志 reachable`, chipAt, await state(page));
      if (!run.pickLogo) {
        steps.push({ label: `${style}: 标志 reachable`, ok: true });
        continue;
      }
      const before = (await state(page)).border;
      await page.locator('.panel.frame [data-act="frame-logo"]').click();
      await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
      // 换成另一个：现在是 GXR 标志就选「不显示」，反之亦然
      const target = before.show_logo && before.logo !== 'none' ? 'none' : 'ricoh';
      const optAt = await reach(page, `.ms.logo-sheet .logo-opt[data-logo="${target}"]`);
      if (optAt !== 'ok') return fail(`${style}: logo option reachable`, optAt, before);
      await page.locator(`.ms.logo-sheet .logo-opt[data-logo="${target}"]`).click();
      await page.waitForFunction(
        (want) => {
          const b = window.__gxrEdits?.()[0]?.border;
          return b && (want === 'none' ? b.show_logo === false || b.logo === 'none' : b.show_logo === true && b.logo === 'ricoh');
        },
        target,
        { timeout: 15_000 },
      );
      const after = (await state(page)).border;
      steps.push({ label: `${style}: logo changed`, ok: true, before, after, target });
      if (await page.locator('.ms.logo-sheet').count()) {
        await page.locator('.ms.logo-sheet .hd button:has-text("完成")').click();
        await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 15_000 });
      }
    }
    return { steps, failed: null, layout };
  } finally {
    await ctx.close();
  }
}

try {
  for (const run of RUNS) {
    const t0 = Date.now();
    out.runs[run.name] = { ...(await walk(run)), ms: Date.now() - t0 };
  }
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
}
await browser.close();
process.stdout.write(`${JSON.stringify(out)}\n`);
