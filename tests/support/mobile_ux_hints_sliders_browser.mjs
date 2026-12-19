// UX #2 + #4 浏览器端到端回归：
// 1. SDR 屏 + RAW：首开自动弹一次性 HDR 卡片 + 顶栏黄点，无舞台常驻叠字；「知道了」后记已读，换片/重载不再自弹但黄点保留；
//    关 HDR 消黄点，重开 HDR 可再看卡片；Esc / 点外面关闭；切到 HDR 屏隐藏黄点与卡片；无 GPU 浏览器出浏览器版文案并禁 10 滑块。
// 2. 滑块复位提示：面板内无常驻「双击圆点回到 0 / 点两下圆点回到 0」文案；首次调整落定弹一次 toast，第二次不重复。
// 3. 电脑 (1407×882) 与 iPad 横屏 (1180×820)：按「光 / 色 / 效果」展开全部 10 根滑块，逐一拖动、双击归零、全部重置、曲线入口与编辑圆点、无 GPU 停用。
// 4. 手机竖屏 (390×844) 与 iPad 竖屏 (1024×1366)：保持紧凑 1 滑块 DOM，零隐藏重复控件。
// 5. 1407×882 ↔ 390×844 缩放无损保留所有已调滑块值；验证 AdjustHost.onCommit 钩子在紧凑/展开态下触发准确。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];
const IPAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';
const redact = (text) => String(text).replace(/\/(?:Volumes|Users|private|var|tmp)\/\S+/g, '[path]').slice(0, 600);
const frames = (page, ms = 120) => page.evaluate((wait) => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, wait)))), ms);

function ipadTouch() {
  Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 5 });
  Object.defineProperty(Navigator.prototype, 'platform', { configurable: true, get: () => 'MacIntel' });
}

function phoneTouch() {
  Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 1 });
  if (!/Mac|iPhone|iPad|iPod|Android/i.test(navigator.platform || '')) {
    Object.defineProperty(Navigator.prototype, 'platform', { configurable: true, get: () => 'iPhone' });
  }
}

function disableGpu() {
  try {
    Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: () => undefined });
  } catch {
    /* ignore */
  }
}

async function newPage(browser, opts, inits = []) {
  const ctx = await browser.newContext({ locale: 'zh-CN', deviceScaleFactor: 1, ...opts });
  for (const fn of inits) await ctx.addInitScript(fn);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(redact(err.message)));
  return { ctx, page, errors };
}

async function loadPhotos(page) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
  if (manifest.pack) {
    await page.locator('input.calibpick').setInputFiles(manifest.pack);
    await page.waitForFunction(() => window.__gxrBook?.pack?.kind === 'user' && !window.__gxrBook.packBusy, null, { timeout: 60_000 });
  }
  await page.locator('input.filepick:not(.calibpick)').setInputFiles(manifest.files);
  await page.waitForFunction(
    () => !document.querySelector('.nav small')?.textContent?.includes('正在读取') && document.querySelectorAll('.cell').length >= 2,
    null,
    { timeout: 120_000 },
  );
}

async function openNth(page, n, waitFrame = true) {
  await page.locator('.cell').nth(n).evaluate((node) => node.click());
  await page.waitForSelector('.screen.editor', { timeout: 30_000 });
  if (waitFrame) {
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.frame === '1', null, { timeout: 120_000 });
  } else {
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.settled !== '0', null, { timeout: 60_000 });
  }
  await frames(page, 250);
}

function hdrState(page) {
  return page.evaluate(() => {
    const btn = document.querySelector('.editor .nav [data-act="hdr-toggle"]');
    const dot = btn?.querySelector('[data-hdr-sdr-dot]');
    const card = document.querySelector('[data-hdr-sdr-card]');
    let cardOpen = false;
    try {
      cardOpen = Boolean(card?.matches(':popover-open'));
    } catch {
      cardOpen = Boolean(card && !card.hidden);
    }
    const br = btn?.getBoundingClientRect();
    const cr = cardOpen ? card?.getBoundingClientRect() : null;
    const dr = dot?.getBoundingClientRect();
    return {
      stageNoteCount: document.querySelectorAll('.editor .stage [data-hdr-screen-note], .editor .stage .hdr-screen-note').length,
      previewBadge: Boolean(document.querySelector('.editor [data-hdr-preview]')),
      checked: btn?.getAttribute('aria-checked') ?? null,
      sdrAttr: btn?.dataset.sdrNote ?? null,
      title: btn?.getAttribute('title') ?? null,
      ariaDesc: btn?.getAttribute('aria-description') ?? null,
      ariaDescribedBy: btn?.getAttribute('aria-describedby') ?? null,
      dotVisible: Boolean(dot && dr && dr.width >= 4 && dr.height >= 4),
      cardOpen,
      cardText: cardOpen ? (card?.querySelector('p')?.textContent?.trim() ?? '') : null,
      cardBelowHdr: Boolean(cr && br && cr.top >= br.bottom - 1 && cr.left >= 0 && cr.right <= innerWidth && cr.bottom <= innerHeight),
      seenFlag: localStorage.getItem('gxr.mobile.hdr_sdr_note_seen'),
    };
  });
}

const currentRev = (page) => page.evaluate(() => {
  const stem = document.querySelector('.screen.editor')?.dataset.photo;
  return window.__gxrEdits?.().find((item) => item.stem === stem)?.rev ?? null;
});

async function runDesktopFlow(browser) {
  const { ctx, page, errors } = await newPage(browser, { viewport: { width: 1407, height: 882 }, hasTouch: false, isMobile: false });
  const res = { errors };
  try {
    await loadPhotos(page);
    await openNth(page, 0, true);
    await page.waitForSelector('.editor .nav [data-hdr-sdr-dot]', { timeout: 30_000 });
    res.hdrFirstOpen = await hdrState(page);

    // 点「知道了」关闭卡片并持久化 seen 标记，黄点保留。
    await page.locator('[data-hdr-sdr-card] [data-act="hdr-note-done"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-hdr-sdr-card]'), null, { timeout: 5_000 });
    res.hdrAfterDone = await hdrState(page);

    // 换到第二张照片：不自动重弹卡片，黄点仍在。
    await page.locator('.editor .ipad-filmstrip .cell').nth(1).click();
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.frame === '1', null, { timeout: 120_000 });
    await frames(page, 250);
    res.hdrSecondPhoto = await hdrState(page);

    // 重载页面后重新加载照片并打开第一张：仍记着 seen，不自动弹窗，黄点仍在。
    await loadPhotos(page);
    await openNth(page, 0, true);
    res.hdrAfterReload = await hdrState(page);

    // 点 HDR 关掉 -> 黄点消失；再点 HDR 打开 -> 黄点回来且主动弹出卡片；Esc 关闭卡片。
    await page.locator('.editor .nav [data-act="hdr-toggle"]').click();
    await frames(page, 150);
    res.hdrOff = await hdrState(page);
    await page.locator('.editor .nav [data-act="hdr-toggle"]').click();
    await page.waitForSelector('[data-hdr-sdr-card]', { timeout: 5_000 });
    res.hdrReopenOnToggle = await hdrState(page);
    await page.keyboard.press('Escape');
    await frames(page, 150);
    res.hdrAfterEsc = await hdrState(page);

    // 切到 HDR 屏幕：黄点和卡片都消失，预览亮起；再切回 SDR 屏：黄点回来，不自弹。
    await page.evaluate(async () => (await import('/src/core/hdr_display.ts')).debugForceHdrDisplay(true));
    await page.waitForFunction(() => Boolean(document.querySelector('.editor [data-hdr-preview]')), null, { timeout: 120_000 });
    res.hdrOnHdrScreen = await hdrState(page);
    await page.evaluate(async () => (await import('/src/core/hdr_display.ts')).debugForceHdrDisplay(false));
    await page.waitForFunction(() => !document.querySelector('.editor [data-hdr-preview]'), null, { timeout: 30_000 });
    await frames(page, 150);
    res.hdrBackToSdr = await hdrState(page);

    // 展开态 10 根滑块检查（1407×882，打开照片默认就在「调整」）。
    res.expandedLayout = await page.evaluate(() => {
      const panel = document.querySelector('.editor .panel.adjust');
      const groups = [...panel.querySelectorAll('.adj-grp')].map((g) => ({
        id: g.dataset.group,
        title: g.querySelector('.adj-grp-hd')?.textContent?.trim() ?? '',
        keys: [...g.querySelectorAll('.arow')].map((r) => r.dataset.key),
      }));
      const pr = panel.getBoundingClientRect();
      return {
        mode: panel.dataset.mode,
        rangeCount: panel.querySelectorAll('input[type="range"]').length,
        groups,
        panelHeight: Math.round(pr.height),
        overflowX: panel.scrollWidth > panel.clientWidth + 1,
        hasPermanentHint: /双击圆点回到\s*0|点两下圆点回到\s*0/.test(panel.innerText),
        resetCount: panel.querySelectorAll('[data-act="adjust-reset"], [data-act="adjust-reset-all"]').length,
        curvesCount: panel.querySelectorAll('[data-act="open-curves"]').length,
      };
    });

    // 首次拖动滑块弹出一次性 toast；第二次拖动不再弹出。
    const dragSlider = async (key, target) => {
      const revBefore = await currentRev(page);
      const loc = page.locator(`.editor .panel.adjust .arow[data-key="${key}"] input[type="range"]`);
      await loc.evaluate((input, val) => {
        input.value = String(val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, target);
      await frames(page, 80);
      const row = await page.evaluate((k) => {
        const box = document.querySelector(`.editor .panel.adjust .arow[data-key="${k}"]`);
        const input = box?.querySelector('input[type="range"]');
        const val = box?.querySelector('.val');
        return {
          key: k,
          value: input?.value ?? '',
          text: val?.textContent?.trim() ?? '',
          changed: val?.classList.contains('changed') ?? false,
          ariaValueText: input?.getAttribute('aria-valuetext') ?? '',
          a: input?.style.getPropertyValue('--a') ?? '',
          b: input?.style.getPropertyValue('--b') ?? '',
        };
      }, key);
      row.revDelta = (await currentRev(page)) - revBefore;
      return row;
    };

    const firstRow = await dragSlider('exposure_ev', 0.6);
    await page.waitForSelector('.ftoast', { timeout: 5_000 }).catch(() => undefined);
    res.firstToast = await page.evaluate(() => ({
      text: document.querySelector('.ftoast')?.textContent?.trim() ?? null,
      seen: localStorage.getItem('gxr.mobile.slider_reset_hint_seen'),
    }));
    // 清掉旧 toast，拖第二根确认不会再弹。
    await page.evaluate(() => document.querySelectorAll('.ftoast').forEach((n) => n.remove()));
    const secondRow = await dragSlider('contrast', 25);
    res.secondToast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? null);

    // 其余 14 根滑块全部实时可调。
    const otherTargets = [
      ['highlight', -20],
      ['shadow', 30],
      ['whites', -25],
      ['black_point', -15],
      ['warm', 18],
      ['tint', -12],
      ['saturation', 22],
      ['vibrance', 16],
      ['texture', 24],
      ['clarity', -18],
      ['dehaze', 28],
      ['denoise_luma', 35],
      ['denoise_chroma', 40],
      ['vignette', -35],
    ];
    const allRows = [firstRow, secondRow];
    for (const [k, v] of otherTargets) allRows.push(await dragSlider(k, v));
    res.allTenDragged = allRows;

    // 双击单根滑块归零。
    const revBeforeDbl = await currentRev(page);
    await page.locator('.editor .panel.adjust .arow[data-key="contrast"] input[type="range"]').dispatchEvent('dblclick');
    await frames(page, 80);
    res.afterDblClick = await page.evaluate((rev0) => {
      const box = document.querySelector('.editor .panel.adjust .arow[data-key="contrast"]');
      const stem = document.querySelector('.screen.editor')?.dataset.photo;
      const rev1 = window.__gxrEdits?.().find((item) => item.stem === stem)?.rev ?? 0;
      return {
        value: box?.querySelector('input')?.value ?? '',
        text: box?.querySelector('.val')?.textContent?.trim() ?? '',
        changed: box?.querySelector('.val')?.classList.contains('changed') ?? false,
        revDelta: rev1 - rev0,
      };
    }, revBeforeDbl);

    // 曲线 › 打开曲线面板，点曲线后亮圆点。
    await page.locator('.editor .panel.adjust [data-act="open-curves"]').click();
    await page.locator('.curves-sheet svg.curve').waitFor({ state: 'visible', timeout: 5_000 });
    const curveOpen = await page.locator('.curves-sheet svg.curve').isVisible();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.curves-sheet'), null, { timeout: 5_000 });
    res.curvesOpened = curveOpen;

    // 全部重置把全部 10 根归零。
    const revBeforeReset = await currentRev(page);
    await page.locator('.editor .panel.adjust [data-act="adjust-reset-all"]').click();
    await frames(page, 100);
    res.afterResetAll = await page.evaluate((rev0) => {
      const inputs = [...document.querySelectorAll('.editor .panel.adjust .arow input[type="range"]')];
      const stem = document.querySelector('.screen.editor')?.dataset.photo;
      const rev1 = window.__gxrEdits?.().find((item) => item.stem === stem)?.rev ?? 0;
      return {
        allZero: inputs.every((n) => Number(n.value) === 0),
        anyChanged: document.querySelectorAll('.editor .panel.adjust .arow .val.changed').length,
        revDelta: rev1 - rev0,
      };
    }, revBeforeReset);

    // 1407×882 ↔ 390×844 缩放保持所有已调参数无损，且窄屏零重复滑块 DOM。
    await dragSlider('exposure_ev', 1.2);
    await dragSlider('warm', -24);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.layout === 'phone-portrait', null, { timeout: 10_000 });
    await frames(page, 200);
    res.resizedToPhone = await page.evaluate(() => {
      const panel = document.querySelector('.editor .panel.adjust');
      return {
        mode: panel?.dataset.mode ?? '',
        rangeCount: panel?.querySelectorAll('input[type="range"]').length ?? 0,
        curvesCount: panel?.querySelectorAll('[data-act="open-curves"]').length ?? 0,
        expEdited: panel?.querySelector('.chip[data-key="exposure_ev"]')?.classList.contains('edited') ?? false,
        warmEdited: panel?.querySelector('.chip[data-key="warm"]')?.classList.contains('edited') ?? false,
        currentKey: panel?.querySelector('input[type="range"]')?.dataset.key ?? '',
        currentVal: panel?.querySelector('input[type="range"]')?.value ?? '',
      };
    });
    // 在紧凑态再调一项 saturation，切回 1407×882 后三项都完整保留。
    await page.locator('.editor .panel.adjust .chip[data-key="saturation"]').click();
    await page.locator('.editor .panel.adjust input[type="range"]').evaluate((input) => {
      input.value = '33';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.setViewportSize({ width: 1407, height: 882 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.layout === 'ipad-landscape', null, { timeout: 10_000 });
    await frames(page, 200);
    res.resizedBackDesktop = await page.evaluate(() => {
      const valOf = (k) => document.querySelector(`.editor .panel.adjust .arow[data-key="${k}"] input`)?.value ?? null;
      return {
        mode: document.querySelector('.editor .panel.adjust')?.dataset.mode ?? '',
        rangeCount: document.querySelectorAll('.editor .panel.adjust input[type="range"]').length,
        exposure_ev: valOf('exposure_ev'),
        warm: valOf('warm'),
        saturation: valOf('saturation'),
      };
    });

    // 拖动未松手期间跨 ipad-landscape 切换版式：不能丢 photo.rev（否则导出会命中旧缓存）。
    const revBeforeMidDrag = await currentRev(page);
    const expSlider = page.locator('.editor .panel.adjust .arow[data-key="exposure_ev"] input[type="range"]');
    const expBox = await expSlider.boundingBox();
    await page.mouse.move(expBox.x + expBox.width * 0.5, expBox.y + expBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(expBox.x + expBox.width * 0.72, expBox.y + expBox.height / 2, { steps: 4 });
    await frames(page, 80);
    const midDragVal = await expSlider.inputValue();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.layout === 'phone-portrait', null, { timeout: 10_000 });
    await page.mouse.up();
    await frames(page, 150);
    const revAfterMidDrag = await currentRev(page);
    await page.setViewportSize({ width: 1407, height: 882 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForFunction(() => document.querySelector('.app')?.dataset.layout === 'ipad-landscape', null, { timeout: 10_000 });
    await frames(page, 150);
    const valAfterMidDrag = await page.locator('.editor .panel.adjust .arow[data-key="exposure_ev"] input[type="range"]').inputValue();
    res.midDragResize = {
      moved: Number(midDragVal) !== 1.2,
      keptValue: valAfterMidDrag === midDragVal,
      revDelta: revAfterMidDrag - revBeforeMidDrag,
    };

    // 验证 AdjustHost.onCommit 钩子在紧凑态和展开态下（change、dblclick、resetAll、拖动中切版式）准确触发，空操作不触发。
    res.onCommitHook = await page.evaluate(async () => {
      const { AdjustView } = await import('/src/app/adjust_view.ts');
      const { zeroKnobs } = await import('/src/app/model.ts');
      const photo = { id: 'p', version: 1, rev: 0, knobs: zeroKnobs(), curve: null };
      let commits = 0;
      const view = new AdjustView({
        photo: () => photo,
        push: () => undefined,
        enterDrag: () => undefined,
        leaveDrag: () => undefined,
        dragging: () => false,
        onCommit: () => { commits += 1; },
      });
      const host = document.createElement('div');
      host.className = 'app';
      host.append(view.panelEl());
      document.body.append(host);
      // 紧凑态：change(不变不触发) -> change(变了 +1) -> dblclick(+1) -> resetAll(全0不触发)
      const cIn = view.panelEl().querySelector('input[type="range"]');
      cIn.dispatchEvent(new Event('change', { bubbles: true }));
      const afterNoop = commits;
      cIn.value = '0.5';
      cIn.dispatchEvent(new Event('input', { bubbles: true }));
      cIn.dispatchEvent(new Event('change', { bubbles: true }));
      const afterCompactChange = commits;
      cIn.dispatchEvent(new Event('dblclick', { bubbles: true }));
      const afterCompactDbl = commits;
      view.panelEl().querySelector('[data-act="adjust-reset-all"]').click();
      const afterZeroReset = commits;
      // 紧凑态拖动未触发 change 就切展开态：补一次提交（+1）。
      cIn.value = '0.8';
      cIn.dispatchEvent(new Event('input', { bubbles: true }));
      view.setExpandedMode(true);
      const afterCompactMidDragSwitch = commits;
      // 展开态：change(+1) -> resetAll(+1) -> change(+1) -> dblclick(+1)
      const eIn = view.panelEl().querySelector('.arow[data-key="contrast"] input[type="range"]');
      eIn.value = '20';
      eIn.dispatchEvent(new Event('input', { bubbles: true }));
      eIn.dispatchEvent(new Event('change', { bubbles: true }));
      const afterExpandedChange = commits;
      view.panelEl().querySelector('[data-act="adjust-reset-all"]').click();
      const afterExpandedReset = commits;
      eIn.value = '-10';
      eIn.dispatchEvent(new Event('input', { bubbles: true }));
      eIn.dispatchEvent(new Event('change', { bubbles: true }));
      eIn.dispatchEvent(new Event('dblclick', { bubbles: true }));
      const afterExpandedDbl = commits;
      // 展开态拖动未触发 change 就切紧凑态：补一次提交（+1），不重复加。
      eIn.value = '15';
      eIn.dispatchEvent(new Event('input', { bubbles: true }));
      view.setExpandedMode(false);
      const afterExpandedMidDragSwitch = commits;
      view.destroy();
      host.remove();
      return {
        afterNoop,
        afterCompactChange,
        afterCompactDbl,
        afterZeroReset,
        afterCompactMidDragSwitch,
        afterExpandedChange,
        afterExpandedReset,
        afterExpandedDbl,
        afterExpandedMidDragSwitch,
        rev: photo.rev,
      };
    });
  } finally {
    await ctx.close();
  }
  return res;
}

async function runIpadLandscape(browser) {
  const { ctx, page, errors } = await newPage(
    browser,
    { viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: false, userAgent: IPAD_UA },
    [ipadTouch],
  );
  const res = { errors };
  try {
    await loadPhotos(page);
    await openNth(page, 0, true);
    res.state = await page.evaluate(() => {
      const panel = document.querySelector('.editor .panel.adjust');
      const rows = [...panel.querySelectorAll('.arow input[type="range"]')];
      const heights = rows.map((r) => Math.round(r.getBoundingClientRect().height));
      return {
        layout: document.querySelector('.app')?.dataset.layout ?? '',
        mode: panel?.dataset.mode ?? '',
        rangeCount: rows.length,
        minRowHeight: heights.length ? Math.min(...heights) : 0,
        groups: [...panel.querySelectorAll('.adj-grp-hd')].map((h) => h.textContent?.trim()),
        hasPermanentHint: /双击圆点回到\s*0|点两下圆点回到\s*0/.test(panel?.innerText ?? ''),
      };
    });
  } finally {
    await ctx.close();
  }
  return res;
}

async function runCompactLayouts(browser) {
  const out = {};
  // 手机竖屏 390×844
  {
    const { ctx, page, errors } = await newPage(
      browser,
      { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, userAgent: IPHONE_UA },
      [phoneTouch],
    );
    try {
      await loadPhotos(page);
      await openNth(page, 0, true);
      await page.locator('.editor .toolbar [data-tool="adjust"]').click();
      await frames(page, 200);
      const accessibleReset = await page.getByRole('button', { name: '还原', exact: true }).count();
      const dom = await page.evaluate(() => {
        const panel = document.querySelector('.editor .panel.adjust');
        return {
          layout: document.querySelector('.app')?.dataset.layout ?? '',
          mode: panel?.dataset.mode ?? '',
          rangeCount: panel?.querySelectorAll('input[type="range"]').length ?? 0,
          curvesCount: panel?.querySelectorAll('[data-act="open-curves"]').length ?? 0,
          hasPermanentHint: /双击圆点回到\s*0|点两下圆点回到\s*0/.test(panel?.textContent ?? ''),
        };
      });
      await page.locator('.editor .panel.adjust input[type="range"]').evaluate((input) => {
        input.value = '0.4';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForSelector('.ftoast', { timeout: 5_000 }).catch(() => undefined);
      const toast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? null);
      out.phonePortrait = { ...dom, accessibleReset, toast, errors };
    } finally {
      await ctx.close();
    }
  }
  // iPad 竖屏 1024×1366
  {
    const { ctx, page, errors } = await newPage(
      browser,
      { viewport: { width: 1024, height: 1366 }, hasTouch: true, isMobile: false, userAgent: IPAD_UA },
      [ipadTouch],
    );
    try {
      await loadPhotos(page);
      await openNth(page, 0, true);
      await frames(page, 200);
      const accessibleReset = await page.getByRole('button', { name: '还原', exact: true }).count();
      const dom = await page.evaluate(() => {
        const panel = document.querySelector('.editor .panel.adjust');
        return {
          layout: document.querySelector('.app')?.dataset.layout ?? '',
          mode: panel?.dataset.mode ?? '',
          rangeCount: panel?.querySelectorAll('input[type="range"]').length ?? 0,
          curvesCount: panel?.querySelectorAll('[data-act="open-curves"]').length ?? 0,
          hasPermanentHint: /双击圆点回到\s*0|点两下圆点回到\s*0/.test(panel?.textContent ?? ''),
        };
      });
      out.ipadPortrait = { ...dom, accessibleReset, errors };
    } finally {
      await ctx.close();
    }
  }
  return out;
}

async function runNoGpuFlow(browser) {
  const { ctx, page, errors } = await newPage(
    browser,
    { viewport: { width: 1407, height: 882 }, hasTouch: false, isMobile: false },
    [disableGpu],
  );
  const res = { errors };
  try {
    await loadPhotos(page);
    await openNth(page, 0, false);
    await page.waitForSelector('.editor .nav [data-hdr-sdr-dot]', { timeout: 30_000 });
    res.hdr = await hdrState(page);
    res.adjust = await page.evaluate(() => {
      const panel = document.querySelector('.editor .panel.adjust');
      const inputs = [...panel.querySelectorAll('input[type="range"]')];
      const curves = panel.querySelector('[data-act="open-curves"]');
      const note = panel.querySelector('[data-adjust-disabled-reason]');
      const described = (n) => (n?.getAttribute('aria-describedby') ? document.getElementById(n.getAttribute('aria-describedby'))?.textContent?.trim() : null);
      return {
        mode: panel?.dataset.mode ?? '',
        total: inputs.length,
        disabledCount: inputs.filter((n) => n.disabled).length,
        reasons: [...new Set(inputs.map(described))],
        curvesDisabled: Boolean(curves?.disabled),
        curvesReason: described(curves),
        noteVisible: Boolean(note && !note.hidden && note.getClientRects().length > 0),
        noteText: note?.textContent?.trim() ?? null,
      };
    });
  } finally {
    await ctx.close();
  }
  return res;
}

const out = { error: null };
const browser = await launchPinnedChromium({ args: GPU_ARGS });
try {
  out.desktop = await runDesktopFlow(browser);
  out.ipadLandscape = await runIpadLandscape(browser);
  out.compact = await runCompactLayouts(browser);
  out.noGpu = await runNoGpuFlow(browser);
} catch (err) {
  out.error = redact(err?.stack ?? err?.message ?? err);
} finally {
  await browser.close();
}
process.stdout.write(`${JSON.stringify(out)}\n`);
