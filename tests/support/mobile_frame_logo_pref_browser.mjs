// 边框标志偏好记忆端到端回归测试（Playwright，Vite 开发服务器）：
// 1. 照片 1 上传白底品红 PNG 标志并设为「原色 + 大」，确认写入 localStorage。
// 2. 切到未改过的照片 2：预览条卡片在点击前已画出该标志；先点无标志的 gallery 不污染标志字段；
//    再点 hasselblad 自动继承标志/尺寸/颜色且舞台画出该标志；撤销回到 gallery + 默认标志，重做恢复继承。
// 3. 切到「不显示」时保留已记住的尺寸与颜色；刷新后新图继承「不显示」，再选回该自定义标志自动带回「大 + 原色」。
// 4. 再次刷新后新图预览卡和点击均保持记住的自定义标志；删除该标志后回退为 ricoh + auto 且保留「大」。
// 5. localStorage 残留不存在的自定义标志 ID 时，刷新后静默回退到 ricoh + auto（保留尺寸），不弹缺失提示。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { waitForPage } from './browser_wait.mjs';

const [runtime, baseUrl, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const PREF_KEY = 'gxr.mobile.frame_logo';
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

async function importAndOpen(page, files, cellIndex = 0) {
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(files);
  await page.waitForFunction((n) => document.querySelectorAll('.cell canvas').length >= n, files.length, { timeout: 60_000 });
  await page.locator('.cell').nth(cellIndex).click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
}

async function openFrameTool(page) {
  await page.locator('.editor .toolbar [data-tool="more"]').filter({ visible: true }).first().click();
  await page.locator('[data-more="frame"]').filter({ visible: true }).first().click();
  await page.waitForSelector('.panel.frame .rc[data-style="leica"]', { state: 'visible', timeout: 15_000 });
}

async function openFrameOpts(page) {
  const ipadBtn = page.locator('[data-act="frame-opts-ipad"]');
  if (await ipadBtn.isVisible()) await ipadBtn.click();
  else await page.locator('.editor .band-frame-hd [data-act="frame-opts"]').filter({ visible: true }).first().click();
  await page.waitForSelector('.panel.frame [data-act="frame-logo"]', { state: 'visible', timeout: 15_000 });
}

async function clickCard(page, style) {
  const card = page.locator(`.panel.frame .rc[data-style="${style}"]`).filter({ visible: true }).first();
  await card.scrollIntoViewIfNeeded();
  await card.click();
  await page.waitForFunction(
    (s) => document.querySelector(`.panel.frame .rc[data-style="${s}"]`)?.classList.contains('on'),
    style,
    { timeout: 15_000 },
  );
}

const currentBorder = (page, index = 0) =>
  page.evaluate((idx) => {
    const list = window.__gxrEdits?.() ?? [];
    const entry = list[idx];
    const b = entry?.border ?? {};
    return {
      style: b.style ?? null,
      logo: b.logo ?? null,
      show_logo: b.show_logo ?? null,
      logo_mode: b.logo_mode ?? null,
      logo_size: b.logo_size ?? null,
    };
  }, index);

const readPref = (page) =>
  page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, PREF_KEY);

const countMagenta = (page, selector) =>
  page.evaluate((sel) => {
    const cv = document.querySelector(sel);
    if (!cv || !cv.width || !cv.height) return -1;
    const c = document.createElement('canvas');
    c.width = cv.width;
    c.height = cv.height;
    const g = c.getContext('2d');
    if (!g) return -1;
    g.drawImage(cv, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 128 && d[i] > 160 && d[i + 1] < 100 && d[i + 2] > 160) n += 1;
    }
    return n;
  }, selector);

async function waitMagenta(page, selector, minPx) {
  let n = -1;
  for (let i = 0; i < 40 && n < minPx; i += 1) {
    n = await countMagenta(page, selector);
    if (n >= minPx) return n;
    await page.waitForTimeout(250);
  }
  return n;
}

const ctx = await browser.newContext({ viewport: { width: 1512, height: 982 } });
const page = await ctx.newPage();
page.on('pageerror', (err) => out.pageErrors.push(String(err.message).split('\n')[0].slice(0, 200)));

// 捕获整个过程里出现过的 toast 文本（验证残留失效标志时不弹缺失提示）。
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
  // 1. 照片 1 上传自定义标志并设为原色 + 大
  await page.goto(baseUrl);
  await waitBoot(page);
  await importAndOpen(page, manifest.photos, 0);
  await openFrameTool(page);
  await clickCard(page, 'leica');
  await openFrameOpts(page);
  await page.locator('.panel.frame [data-act="frame-logo"]').click();
  await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
  await page.locator('.ms.logo-sheet [data-logo-action="upload"]').click();
  await page.waitForSelector('.ms.logo-sheet[data-state="logo-upload"]', { timeout: 15_000 });
  await page.locator('.ms.logo-sheet input.filepick').setInputFiles(manifest.logoPng);
  await page.waitForFunction(() => {
    const b = document.querySelector('.ms.logo-sheet button[data-logo-action="save"]');
    return Boolean(b && !b.disabled);
  }, null, { timeout: 20_000 });
  await page.locator('.ms.logo-sheet button[data-logo-action="save"]').click();
  await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 20_000 });
  const afterUpload = await currentBorder(page);
  const logoId = afterUpload.logo;
  out.facts.logoId = logoId;

  await page.locator('.panel.frame [data-act="frame-logo"]').click();
  await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
  await page.locator('.ms.logo-sheet .seg[aria-label="标志颜色"] button:has-text("原色")').click();
  await page.locator('.ms.logo-sheet .seg[aria-label="大小"] button:has-text("大")').click();
  await page.waitForFunction(
    (key) => {
      const p = JSON.parse(localStorage.getItem(key) || 'null');
      return p?.logo_mode === 'orig' && p?.logo_size === 'large';
    },
    PREF_KEY,
    { timeout: 15_000 },
  );
  out.facts.prefAfterPick = await readPref(page);
  await page.locator('.ms.logo-sheet .hd button:has-text("完成")').click();
  await page.waitForFunction(() => !document.querySelector('.ms.logo-sheet'), null, { timeout: 15_000 });

  // 2. 回到列表打开照片 2：预览卡带自定义标志，gallery 不继承，hasselblad 继承，撤销/重做正常
  await page.locator('.screen.editor .nav .nav-back').click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });
  await page.locator('.cell').nth(1).click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  await openFrameTool(page);
  out.facts.photo2CardMagenta = await waitMagenta(page, '.panel.frame .rc[data-style="hasselblad"] canvas', 1);

  await clickCard(page, 'gallery');
  out.facts.photo2Gallery = await currentBorder(page, 1);

  await clickCard(page, 'hasselblad');
  out.facts.photo2Hasselblad = await currentBorder(page, 1);
  await page.waitForFunction(() => Boolean(document.querySelector('.stage .pv.framed[data-decor="1"] .pv-deco')), null, { timeout: 30_000 });
  out.facts.photo2StageMagenta = await waitMagenta(page, '.stage .pv .pv-deco', 30);

  await page.locator('.screen.editor .nav [data-act="undo"]').click();
  await page.waitForFunction(() => document.querySelector('.panel.frame .rc[data-style="gallery"]')?.classList.contains('on'), null, { timeout: 15_000 });
  out.facts.photo2AfterUndo = await currentBorder(page, 1);

  await page.locator('.screen.editor .nav [data-act="redo"]').click();
  await page.waitForFunction(() => document.querySelector('.panel.frame .rc[data-style="hasselblad"]')?.classList.contains('on'), null, { timeout: 15_000 });
  out.facts.photo2AfterRedo = await currentBorder(page, 1);

  // 3. 切到「不显示」，保留尺寸与颜色；刷新后继承「不显示」，再点回自定义标志自动恢复「大 + 原色」
  await openFrameOpts(page);
  await page.locator('.panel.frame [data-act="frame-logo"]').click();
  await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
  await page.locator('.ms.logo-sheet .logo-opt[data-logo="none"]').click();
  out.facts.prefAfterNone = await readPref(page);
  await page.locator('.ms.logo-sheet .hd button:has-text("完成")').click();

  await page.reload();
  await waitBoot(page);
  await importAndOpen(page, [manifest.photos[0]], 0);
  await openFrameTool(page);
  await clickCard(page, 'leica');
  out.facts.afterReloadNone = await currentBorder(page);

  await openFrameOpts(page);
  await page.locator('.panel.frame [data-act="frame-logo"]').click();
  await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
  await page.locator(`.ms.logo-sheet .logo-opt[data-logo="${logoId}"]`).click();
  out.facts.afterRepickCustom = await currentBorder(page);
  out.facts.prefAfterRepick = await readPref(page);
  await page.locator('.ms.logo-sheet .hd button:has-text("完成")').click();

  // 4. 再次刷新，预览卡和点击均带回自定义标志；删除标志后清理 logo 并保留尺寸
  await page.reload();
  await waitBoot(page);
  await importAndOpen(page, [manifest.photos[0]], 0);
  await openFrameTool(page);
  out.facts.reloadCardMagenta = await waitMagenta(page, '.panel.frame .rc[data-style="hasselblad"] canvas', 1);
  await clickCard(page, 'hasselblad');
  out.facts.afterReloadCustom = await currentBorder(page);

  await openFrameOpts(page);
  await page.locator('.panel.frame [data-act="frame-logo"]').click();
  await page.waitForSelector('.ms.logo-sheet[data-state="logo"]', { timeout: 15_000 });
  await page.locator('.ms.logo-sheet .logo-row button[aria-label*="更多操作"]').click();
  await page.locator('.ms.logo-sheet .logo-row-acts button:has-text("删除")').click();
  await page.locator('.ms.logo-sheet .logo-row-acts button.danger:has-text("删除")').click();
  await page.waitForFunction(() => document.querySelector('.ms.logo-sheet .logo-opt[data-logo="ricoh"]')?.classList.contains('on'), null, { timeout: 15_000 });
  out.facts.prefAfterDelete = await readPref(page);

  // 5. 残留失效标志 ID（logoStore 已加载完成）：确定性等待加载后点击，静默回退且不弹缺失提示
  await page.evaluate((key) => {
    localStorage.setItem(key, JSON.stringify({ logo: 'logo_ghost_999', logo_size: 'small', logo_mode: 'mono' }));
  }, PREF_KEY);
  await page.reload();
  await waitBoot(page);
  await page.evaluate(() => { window.__seenToasts = []; });
  await importAndOpen(page, [manifest.photos[0]], 0);
  await openFrameTool(page);
  await page.evaluate(async () => {
    const { logoStore } = await import('/src/app/logo_store.ts');
    await logoStore.ensureLoaded();
  });
  await waitForPage(
    page,
    async () => {
      const { logoStore } = await import('/src/app/logo_store.ts');
      return logoStore.loadedOk();
    },
    null,
    { timeout: 15_000 },
  );
  await clickCard(page, 'leica');
  await page.waitForFunction(
    (key) => JSON.parse(localStorage.getItem(key) || 'null')?.logo === 'ricoh',
    PREF_KEY,
    { timeout: 15_000 },
  );
  out.facts.afterGhostBorder = await currentBorder(page);
  out.facts.prefAfterGhost = await readPref(page);
  out.facts.ghostToasts = await page.evaluate(() => window.__seenToasts ?? []);

  // 6. 竞态回归：logoStore 尚未加载完成时点选样式（继承失效标志），随后改色、加载完成触发静默回退，
  //    再撤销/重做不应弹出缺失提示，也不应带回失效标志/旧尺寸/旧颜色模式。
  await page.addInitScript(() => {
    if (sessionStorage.getItem('__hold_logo_idb') !== '1') return;
    sessionStorage.removeItem('__hold_logo_idb');
    const waiters = [];
    window.__releaseLogoIdb = () => {
      while (waiters.length) waiters.shift()();
    };
    const origTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
      const tx = options !== undefined ? origTx.call(this, storeNames, mode, options) : origTx.call(this, storeNames, mode);
      const isLogos = storeNames === 'logos' || (Array.isArray(storeNames) && storeNames.includes('logos'));
      if (isLogos && mode === 'readonly') {
        let held = true;
        let origComplete = null;
        let savedEv = null;
        Object.defineProperty(tx, 'oncomplete', {
          configurable: true,
          get() { return origComplete; },
          set(fn) {
            origComplete = fn;
            if (!held && savedEv && typeof fn === 'function') fn.call(tx, savedEv);
          },
        });
        tx.addEventListener('complete', (ev) => {
          savedEv = ev;
          if (!held) return;
          waiters.push(() => {
            held = false;
            if (typeof origComplete === 'function') origComplete.call(tx, savedEv);
          });
        });
      }
      return tx;
    };
  });
  await page.evaluate((key) => {
    localStorage.setItem(key, JSON.stringify({ logo: 'logo_ghost_race', logo_size: 'large', logo_mode: 'orig' }));
    sessionStorage.setItem('__hold_logo_idb', '1');
  }, PREF_KEY);
  await page.reload();
  await waitBoot(page);
  await page.evaluate(() => { window.__seenToasts = []; });
  await importAndOpen(page, [manifest.photos[0]], 0);
  await openFrameTool(page);
  out.facts.raceLoadedBeforeClick = await page.evaluate(async () => {
    const { logoStore } = await import('/src/app/logo_store.ts');
    return logoStore.loaded();
  });
  await clickCard(page, 'leica');
  out.facts.raceBorderBeforeLoad = await currentBorder(page);
  await openFrameOpts(page);
  await page.locator('.panel.frame .swc[data-color="black"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[0]?.border?.color === 'black', null, { timeout: 15_000 });
  await page.evaluate(() => window.__releaseLogoIdb?.());
  await page.waitForFunction(
    (key) =>
      window.__gxrEdits?.()[0]?.border?.logo === 'ricoh' &&
      JSON.parse(localStorage.getItem(key) || 'null')?.logo === 'ricoh',
    PREF_KEY,
    { timeout: 15_000 },
  );
  out.facts.raceBorderAfterLoad = await currentBorder(page);
  out.facts.raceHistoryCounts = await page.evaluate(() => {
    const id = document.querySelector('.screen.editor .nav')?.dataset.photoId ?? '';
    return window.__gxrHistory?.counts(id) ?? null;
  });
  await page.locator('.screen.editor .nav [data-act="undo"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[0]?.border?.color === 'white', null, { timeout: 15_000 });
  out.facts.raceBorderAfterUndo = await currentBorder(page);
  await page.locator('.screen.editor .nav [data-act="redo"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[0]?.border?.color === 'black', null, { timeout: 15_000 });
  out.facts.raceBorderAfterRedo = await currentBorder(page);
  out.facts.racePrefAfter = await readPref(page);
  out.facts.raceToasts = await page.evaluate(() => window.__seenToasts ?? []);

  // 7. IndexedDB 读取失败时不误清已保存的自定义标志偏好
  await page.addInitScript(() => {
    if (sessionStorage.getItem('__fail_logo_idb') !== '1') return;
    sessionStorage.removeItem('__fail_logo_idb');
    const origTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
      const isLogos = storeNames === 'logos' || (Array.isArray(storeNames) && storeNames.includes('logos'));
      if (isLogos && mode === 'readonly') {
        throw new DOMException('Simulated IDB outage', 'AbortError');
      }
      return options !== undefined ? origTx.call(this, storeNames, mode, options) : origTx.call(this, storeNames, mode);
    };
  });
  await page.evaluate((key) => {
    localStorage.setItem(key, JSON.stringify({ logo: 'logo_keep_on_err', logo_size: 'large', logo_mode: 'orig' }));
    sessionStorage.setItem('__fail_logo_idb', '1');
  }, PREF_KEY);
  await page.reload();
  await waitBoot(page);
  await importAndOpen(page, [manifest.photos[0]], 0);
  await openFrameTool(page);
  await page.evaluate(async () => {
    const { logoStore } = await import('/src/app/logo_store.ts');
    await logoStore.ensureLoaded();
  });
  out.facts.idbErrState = await page.evaluate(async () => {
    const { logoStore } = await import('/src/app/logo_store.ts');
    return { loaded: logoStore.loaded(), loadedOk: logoStore.loadedOk() };
  });
  await clickCard(page, 'leica');
  out.facts.prefAfterIdbErr = await readPref(page);
  out.ok = true;
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
} finally {
  await ctx.close();
  await browser.close();
}

process.stdout.write(`${JSON.stringify(out)}\n`);
