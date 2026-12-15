// 网格右键菜单、选择性粘贴、小批量跳过确认、快捷键（含 Cmd/Ctrl+A/C/V/Shift+V/Z/Space）、
// iPad 外接鼠标/键盘放行与手机长按动作表的真实 WebGPU 浏览器回归驱动。
// 隐私：只使用临时合成 JPG，stdout 仅输出一行脱敏 JSON。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { canPresentWebGpuCanvas } from './webgpu_canvas_probe.mjs';

const [runtime, baseUrl, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const GPU_ARGS = [
  '--enable-unsafe-webgpu',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--use-webgpu-adapter=swiftshader',
];

async function settle(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 5; i += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
    const nav = await page.waitForEvent('framenavigated', { timeout: 1_500 }).then(() => true).catch(() => false);
    if (!nav) return;
  }
}

async function importPhotos(page, files) {
  await page.locator('input.filepick:not(.calibpick)').first().setInputFiles(files);
  await page.waitForFunction(
    (n) => {
      const sub = document.querySelector('.nav small');
      return (
        sub &&
        !sub.textContent.includes('正在读取') &&
        document.querySelectorAll('.gscroll .cell canvas').length >= n
      );
    },
    files.length,
    { timeout: 60_000 },
  );
}

async function setExposure(page, val) {
  await page.locator('.editor .toolbar .tbtn[data-tool="adjust"]').first().click();
  const slider = page.locator('.editor .panel.adjust input[data-key="exposure_ev"]').first();
  await slider.waitFor({ state: 'visible', timeout: 15_000 });
  await slider.evaluate((input, v) => {
    input.value = String(v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, val);
}

async function avgLum(page, index) {
  return page.evaluate((idx) => {
    const cv = document.querySelectorAll('.gscroll .cell canvas')[idx];
    if (!cv || cv.width <= 0 || cv.height <= 0) return null;
    const ctx = cv.getContext('2d');
    if (!ctx) return null;
    const data = ctx.getImageData(Math.floor(cv.width / 2), Math.floor(cv.height / 2), 1, 1).data;
    return Math.round((data[0] + data[1] + data[2]) / 3);
  }, index);
}

async function rightClickCell(page, index) {
  const box = await page.locator('.gscroll .cell').nth(index).boundingBox();
  if (!box) throw new Error(`missing cell ${index}`);
  await page.mouse.click(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), { button: 'right' });
  await page.waitForSelector('[data-grid-menu="1"]', { timeout: 5_000 });
}

const out = { ok: false, error: null, pageErrors: [], facts: {} };
const browser = await launchPinnedChromium({ headless: true, args: GPU_ARGS });

try {
  // 1. 电脑端主流程
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => out.pageErrors.push(`pc: ${e.message}`));
  await settle(page, baseUrl);
  if (!(await canPresentWebGpuCanvas(page))) {
    out.skipped = 'Linux headless Chromium cannot present WebGPU canvas swapchain';
    out.ok = true;
    await ctx.close();
  } else {
    await page.evaluate(() => localStorage.clear());
  await importPhotos(page, manifest.photos);

  // 非照片区域不阻止浏览器原生右键
  out.facts.nonCellPrevented = await page.evaluate(() => {
    const nav = document.querySelector('.nav');
    if (!nav) return null;
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 });
    nav.dispatchEvent(ev);
    return ev.defaultPrevented;
  });

  // 未编辑照片右键：复制调整应禁用
  await rightClickCell(page, 0);
  out.facts.uneditedCopyDisabled = await page.locator('[data-grid-menu="1"] [data-act="grid-menu-copy"]').isDisabled();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-grid-menu="1"]'), null, { timeout: 5_000 });

  const baseLum1 = await avgLum(page, 1);

  // 编辑照片 0：曝光 +1.4 且加边框 classic_white
  await page.locator('.gscroll .cell').nth(0).click();
  await page.waitForSelector('[data-screen="editor"]', { timeout: 30_000 });
  await page.waitForFunction(() => document.querySelector('.app')?.dataset.gpu === '1', null, { timeout: 30_000 });
  out.facts.gpu = await page.evaluate(() => document.querySelector('.app')?.dataset.gpu ?? '0');
  await setExposure(page, 1.4);
  await page.locator('.editor .toolbar [data-tool="more"]').filter({ visible: true }).first().click();
  await page.locator('[data-more="frame"]').filter({ visible: true }).first().click();
  await page.locator('.panel.frame .rc[data-style="gallery"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[0]?.border?.style === 'gallery', null, { timeout: 10_000 });
  const chosenStyle = await page.evaluate(() => window.__gxrEdits()[0].border.style);
  await page.locator('.screen.editor .nav .nav-back').click();
  await page.waitForSelector('[data-screen="grid"]', { timeout: 15_000 });

  // 右键照片 0 -> 复制调整（零弹窗 + 来源角标）
  await rightClickCell(page, 0);
  await page.locator('[data-grid-menu="1"] [data-act="grid-menu-copy"]').click();
  await page.waitForFunction(() => Boolean(document.querySelector('.gscroll .cell .src-bdg')), null, { timeout: 5_000 });
  out.facts.afterCopy = await page.evaluate(() => ({
    toast: document.querySelector('.ftoast')?.textContent?.trim() ?? '',
    modalCount: document.querySelectorAll('.paste-sheet, .paste-dlg').length,
    src0: Boolean(document.querySelectorAll('.gscroll .cell')[0]?.querySelector('.src-bdg')),
    src1: Boolean(document.querySelectorAll('.gscroll .cell')[1]?.querySelector('.src-bdg')),
  }));

  // 右键照片 1 -> 选择性粘贴：取消勾选边框，仅粘贴调整，验证跳过确认框、高亮闪烁与成片缩略图更新
  await rightClickCell(page, 1);
  await page.locator('[data-grid-menu="1"] [data-act="grid-menu-paste-select"]').click();
  await page.waitForSelector('[data-state="selective-paste"]', { timeout: 5_000 });
  out.facts.sheetRows = await page.evaluate(() => ({
    recipeDisabled: document.querySelector('[data-state="selective-paste"] .optrow[data-group="recipe"]')?.disabled,
    adjustDisabled: document.querySelector('[data-state="selective-paste"] .optrow[data-group="adjust"]')?.disabled,
    frameDisabled: document.querySelector('[data-state="selective-paste"] .optrow[data-group="frame"]')?.disabled,
    cropDisabled: document.querySelector('[data-state="selective-paste"] .optrow[data-group="crop"]')?.disabled,
    frameCheckedBefore: document.querySelector('[data-state="selective-paste"] .optrow[data-group="frame"]')?.getAttribute('aria-pressed'),
  }));
  await page.locator('[data-state="selective-paste"] .optrow[data-group="frame"]').click();
  await page.locator('[data-act="selective-paste-go"]').click();
  await page.waitForFunction(() => window.__gxrEdits?.()[1]?.knobs?.exposure_ev === 1.4, null, { timeout: 10_000 });
  out.facts.selectiveConfirmOpened = (await page.locator('.paste-dlg[data-state="confirm"]').count()) > 0;
  out.facts.p1AfterSelective = await page.evaluate(() => ({
    exp: window.__gxrEdits()[1].knobs.exposure_ev,
    border: window.__gxrEdits()[1].border.style,
    frmBadge: Boolean(document.querySelectorAll('.gscroll .cell')[1]?.querySelector('.frm')),
    flashed: Boolean(document.querySelectorAll('.gscroll .cell')[1]?.classList.contains('pasted-flash')),
    barState: document.querySelector('.pastebar')?.dataset.state ?? null,
  }));
  await page.waitForFunction(
    () => document.querySelectorAll('.gscroll .cell')[1]?.dataset.editedThumb === '1',
    null,
    { timeout: 20_000 },
  );
  const pastedLum1 = await avgLum(page, 1);
  out.facts.p1LumDelta = pastedLum1 - baseLum1;

  // 正在执行下一批（pasteState.busy === true）时，Cmd/Ctrl+Z 与底栏撤销均不可插入上一批撤销
  await page.evaluate(() => { window.__gxrPaste.busy = true; });
  await page.keyboard.press(`${MOD}+z`);
  out.facts.undoBlockedWhileBusy = await page.evaluate(() => ({
    exp: window.__gxrEdits()[1].knobs.exposure_ev,
    barState: document.querySelector('.pastebar')?.dataset.state ?? null,
    revertRet: window.__gxrPaste.revert({}),
  }));
  await page.evaluate(() => { window.__gxrPaste.busy = false; });

  // 网格 Cmd/Ctrl+Z 直接撤销
  await page.keyboard.press(`${MOD}+z`);
  await page.waitForFunction(() => window.__gxrEdits?.()[1]?.knobs?.exposure_ev === 0, null, { timeout: 10_000 });
  out.facts.p1AfterUndo = await page.evaluate(() => ({
    exp: window.__gxrEdits()[1].knobs.exposure_ev,
    border: window.__gxrEdits()[1].border.style,
  }));

  // 网格 Cmd/Ctrl+A 自动进入多选并全选 3 张；在选区内右键照片 1 -> 标签排除来源写「粘贴到选中的 2 张」
  await page.keyboard.press(`${MOD}+a`);
  await page.waitForFunction(() => document.querySelector('.nav .t b')?.textContent?.trim() === '已选 3 张', null, { timeout: 5_000 });
  await rightClickCell(page, 1);
  out.facts.multiPasteLabel = await page.locator('[data-grid-menu="1"] [data-act="grid-menu-paste"] .stage-menu-lab').textContent();
  await page.locator('[data-grid-menu="1"] [data-act="grid-menu-paste"]').click();
  await page.waitForFunction(
    () => window.__gxrEdits?.()[1]?.knobs?.exposure_ev === 1.4 && window.__gxrEdits?.()[2]?.knobs?.exposure_ev === 1.4,
    null,
    { timeout: 10_000 },
  );
  out.facts.multiConfirmOpened = (await page.locator('.paste-dlg[data-state="confirm"]').count()) > 0;
  out.facts.multiBorders = await page.evaluate(() => [
    window.__gxrEdits()[0].border.style,
    window.__gxrEdits()[1].border.style,
    window.__gxrEdits()[2].border.style,
  ]);
  out.facts.chosenStyle = chosenStyle;

  // 网格右键 -> 懒加载照片信息并 Esc 关闭
  await rightClickCell(page, 0);
  await page.locator('[data-grid-menu="1"] [data-act="grid-menu-info"]').click();
  await page.waitForSelector('[data-state="photo-info"]', { timeout: 10_000 });
  out.facts.infoOpened = true;
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-state="photo-info"]'), null, { timeout: 5_000 });
  out.facts.infoClosedStayGrid = await page.evaluate(() => document.querySelector('.app')?.dataset.screen === 'grid');

  // 空格键切换聚焦格子选中且保留焦点
  await page.locator('.gscroll .cell').nth(2).focus();
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('.nav .t b')?.textContent?.trim() === '已选 1 张', null, { timeout: 5_000 });
  out.facts.spaceKeptFocus = await page.evaluate(() => {
    const id2 = document.querySelectorAll('.gscroll .cell')[2]?.dataset.id;
    return document.activeElement?.dataset?.id === id2;
  });
  await ctx.close();

  // 2. iPad 触屏布局 + 外接鼠标右键与外接键盘快捷键放行
  const ipadCtx = await browser.newContext({
    viewport: { width: 1032, height: 1376 },
    hasTouch: true,
    isMobile: false,
    locale: 'zh-CN',
  });
  await ipadCtx.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 5 });
  });
  const ipadPage = await ipadCtx.newPage();
  ipadPage.on('pageerror', (e) => out.pageErrors.push(`ipad: ${e.message}`));
  await settle(ipadPage, baseUrl);
  await importPhotos(ipadPage, manifest.photos.slice(0, 2));
  out.facts.ipadLayout = await ipadPage.evaluate(() => document.querySelector('.app')?.dataset.layout ?? '');
  await rightClickCell(ipadPage, 0);
  out.facts.ipadMouseMenuOpened = (await ipadPage.locator('[data-grid-menu="1"]').count()) === 1;
  await ipadPage.keyboard.press('Escape');
  await ipadPage.locator('.gscroll .cell').nth(0).focus();
  await ipadPage.keyboard.press(`${MOD}+c`);
  await ipadPage.waitForSelector('.ftoast', { timeout: 5_000 });
  out.facts.ipadKeyToast = await ipadPage.evaluate(() => document.querySelector('.ftoast')?.textContent?.trim() ?? '');

  // iPad 手指长按：450ms 时尚未提前 showPopover，松手（pointerup）后的宏任务打开且不被 light-dismiss 关掉，并吞掉 click
  await ipadPage.evaluate(() => {
    const cell = document.querySelector('.gscroll .cell');
    const r = cell.getBoundingClientRect();
    cell.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, pointerId: 21, pointerType: 'touch', isPrimary: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
  });
  await ipadPage.waitForTimeout(520);
  const ipadOpenBeforeUp = (await ipadPage.locator('[data-grid-menu="1"]').count()) > 0;
  await ipadPage.evaluate(() => {
    const cell = document.querySelector('.gscroll .cell');
    cell.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, cancelable: true, pointerId: 21, pointerType: 'touch', isPrimary: true,
    }));
    cell.click();
  });
  await ipadPage.waitForSelector('[data-grid-menu="1"]', { timeout: 3_000 });
  await ipadPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  out.facts.ipadLongPress = await ipadPage.evaluate((beforeUp) => {
    const m = document.querySelector('[data-grid-menu="1"]');
    return {
      beforeUp,
      openAfterUp: Boolean(m && (m.matches(':popover-open') || m.dataset.open === '1')),
      screen: document.querySelector('.app')?.dataset.screen ?? '',
    };
  }, ipadOpenBeforeUp);
  await ipadCtx.close();

  // 3. 手机触屏长按 450ms 打开底部动作表且不误入编辑器
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    locale: 'zh-CN',
  });
  await phoneCtx.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 1 });
  });
  const phonePage = await phoneCtx.newPage();
  phonePage.on('pageerror', (e) => out.pageErrors.push(`phone: ${e.message}`));
  await settle(phonePage, baseUrl);
  await importPhotos(phonePage, manifest.photos.slice(0, 2));
  await phonePage.evaluate(() => {
    const cell = document.querySelector('.gscroll .cell');
    const r = cell.getBoundingClientRect();
    cell.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, pointerId: 11, pointerType: 'touch', isPrimary: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
  });
  await phonePage.waitForSelector('[data-state="grid-actions"]', { timeout: 3_000 });
  await phonePage.evaluate(() => {
    const cell = document.querySelector('.gscroll .cell');
    cell.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, cancelable: true, pointerId: 11, pointerType: 'touch', isPrimary: true,
    }));
    // 模拟松手后浏览器补发的 click：应被吞掉而不打开编辑器
    cell.click();
  });
  out.facts.phoneLongPress = await phonePage.evaluate(() => ({
    sheetOpen: Boolean(document.querySelector('[data-state="grid-actions"]')),
    screen: document.querySelector('.app')?.dataset.screen ?? '',
  }));
  await phoneCtx.close();

  out.ok = true;
  }
} catch (err) {
  out.error = String(err?.stack || err?.message || err);
} finally {
  await browser.close();
}
console.log(JSON.stringify(out));
process.exit(out.ok ? 0 : 1);
