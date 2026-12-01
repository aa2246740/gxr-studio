// 「选文件夹」走 showDirectoryPicker({ mode: 'read' })（folder-pick-view，机主 2026-12-01）：Chromium 不再弹「将 N 个文件上传到此网站？」。
// 页面里的 showDirectoryPicker 换成假的：给一棵假的目录句柄树，文件内容由 page.route 从 a12-50 样本里发。
// 同一组文件夹再用 <input webkitdirectory> 那条路（去掉 showDirectoryPicker）选一遍，两条路进来的照片和配对要一样。
// 取消不说话、不允许查看说一句、SecurityError 退回选择框。
// 隐私：报告里只有计数、布尔、格子的 id 和界面上的固定文案，没有照片名、拍摄时间或 EXIF。

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [runtime, url, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { launchPinnedChromium, verifyPinnedRuntime } = await import(pathToFileURL(runtime).href);
verifyPinnedRuntime();

const out = { pageErrors: [], steps: {}, flowErrors: {}, error: null };
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'];

async function settle(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector('.app[data-core="1"]', { timeout: 60_000 });
    const reloaded = await page.waitForEvent('framenavigated', { timeout: 4_000 }).then(() => true).catch(() => false);
    if (!reloaded) return;
  }
  throw new Error('page kept reloading');
}

/** 假的 showDirectoryPicker：照 window.__pickMode 取消、不允许、SecurityError，或者交出 window.__fakeTree；每次调用的参数记在 __pickCalls。 */
function fakeDirectoryPicker() {
  window.__pickCalls = [];
  window.__pickMode = 'tree';
  const handle = (node) =>
    node.children
      ? {
          kind: 'directory',
          name: node.name,
          async *values() {
            for (const child of node.children) yield handle(child);
          },
        }
      : {
          kind: 'file',
          name: node.name,
          async getFile() {
            const blob = await (await fetch(`/__fakefs/${node.idx}`)).blob();
            return new File([blob], node.name, { lastModified: node.mtime });
          },
        };
  window.showDirectoryPicker = async (options) => {
    window.__pickCalls.push(JSON.stringify(options ?? null));
    const mode = window.__pickMode;
    if (mode === 'cancel') throw new DOMException('The user aborted a request.', 'AbortError');
    if (mode === 'deny') throw new DOMException('Permission denied.', 'NotAllowedError');
    if (mode === 'security') throw new DOMException('Not allowed here.', 'SecurityError');
    return handle(window.__fakeTree);
  };
}

function noDirectoryPicker() {
  delete Window.prototype.showDirectoryPicker;
  delete window.showDirectoryPicker;
}

async function openPage(browser, label, init) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(init);
  await ctx.route('**/__fakefs/*', (route) => {
    const idx = Number(route.request().url().split('/').pop());
    route.fulfill({ status: 200, path: manifest.files[idx], contentType: 'application/octet-stream' });
  });
  const page = await ctx.newPage();
  page.on('pageerror', (err) => out.pageErrors.push(`${label}: ${err.message.slice(0, 200)}`));
  await page.goto(url);
  await settle(page);
  await page.evaluate(() => localStorage.clear());
  return { ctx, page };
}

const cellFacts = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.gscroll .cell')]
      .map((cell) => ({ id: cell.dataset.id, fmt: cell.querySelector('.fmt')?.textContent ?? null }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  );

async function waitCells(page, n) {
  await page.waitForFunction(
    (want) => {
      const sub = document.querySelector('.nav small');
      const cells = [...document.querySelectorAll('.gscroll .cell')];
      return sub && !sub.textContent.includes('正在读取') && cells.length >= want && cells.every((c) => !c.classList.contains('skel') && c.querySelector('.fmt')?.textContent);
    },
    n,
    { timeout: 120_000 },
  );
}

async function waitToast(page, timeout) {
  await page.waitForFunction(() => Boolean(document.querySelector('.ftoast')), null, { timeout }).catch(() => {});
  return page.evaluate(() => document.querySelector('.ftoast')?.textContent ?? null);
}
const clearToasts = (page) => page.evaluate(() => document.querySelectorAll('.ftoast').forEach((node) => node.remove()));

async function openMore(page) {
  await page.locator('.nav [aria-label="更多"]').click();
  await page.locator('.ms .lrow').first().waitFor({ timeout: 5_000 });
  return page.evaluate(() => [...document.querySelectorAll('.ms .lrow')].map((row) => ({ title: row.querySelector('b')?.textContent ?? '', detail: row.querySelector('small')?.textContent ?? '' })));
}
const folderRow = (page) => page.locator('.ms .lrow', { has: page.locator('b', { hasText: /^选文件夹$/ }) });

const startNote = (page) =>
  page.evaluate(() => {
    const note = document.querySelector('.start [data-state="folder-note"]');
    if (!note) return null;
    return { text: note.textContent, lines: Math.round(note.getBoundingClientRect().height / parseFloat(getComputedStyle(note).lineHeight)) };
  });

/** 点了以后有没有弹出选择框（<input webkitdirectory> 那条路才会有）。 */
async function clickAndWatchChooser(page, click, setDir) {
  let chooser = null;
  const onChooser = (c) => {
    chooser = c;
  };
  page.on('filechooser', onChooser);
  await click();
  await page.waitForTimeout(700);
  page.off('filechooser', onChooser);
  if (chooser && setDir) await chooser.setFiles(setDir);
  return chooser !== null;
}

/** 句柄那条路：开始页选第一个文件夹，网格「更多」里选第二个；再试取消、不允许和 SecurityError。 */
async function viewFlow(browser) {
  const { ctx, page } = await openPage(browser, 'view', fakeDirectoryPicker);
  const step = {};
  out.steps.view = step;
  step.note = await startNote(page);
  await page.evaluate((tree) => {
    window.__fakeTree = tree;
  }, manifest.trees[0]);
  step.firstChooser = await clickAndWatchChooser(page, () => page.locator('[data-act="pick-folder"]').click({ timeout: 5_000 }));
  await waitCells(page, manifest.firstCells);
  await page.waitForTimeout(800); // 万一多读了 .Trashes 或 ._ 里的
  step.first = await cellFacts(page);
  step.firstToast = await page.evaluate(() => document.querySelector('.ftoast')?.textContent ?? null);

  step.gridRows = await openMore(page);
  await page.evaluate((tree) => {
    window.__fakeTree = tree;
  }, manifest.trees[1]);
  await clearToasts(page);
  step.secondChooser = await clickAndWatchChooser(page, () => folderRow(page).click({ timeout: 5_000 }));
  await page.waitForTimeout(1500);
  await waitCells(page, manifest.firstCells).catch(() => {});
  step.second = await cellFacts(page);

  // 取消：什么都不说，照片不变，也不退回选择框。
  await clearToasts(page);
  await page.evaluate(() => {
    window.__pickMode = 'cancel';
  });
  await openMore(page);
  step.cancelChooser = await clickAndWatchChooser(page, () => folderRow(page).click({ timeout: 5_000 }));
  step.cancelToast = await waitToast(page, 1_000);
  step.cancelCells = (await cellFacts(page)).length;

  // 不允许查看：说一句，不退回选择框。
  await page.evaluate(() => {
    window.__pickMode = 'deny';
  });
  await openMore(page);
  step.denyChooser = await clickAndWatchChooser(page, () => folderRow(page).click({ timeout: 5_000 }));
  step.denyToast = await waitToast(page, 3_000);
  await clearToasts(page);

  // SecurityError：退回 <input webkitdirectory>，以后都走它，小字换回「上传」那句。
  await page.evaluate(() => {
    window.__pickMode = 'security';
  });
  await openMore(page);
  step.securityChooser = await clickAndWatchChooser(page, () => folderRow(page).click({ timeout: 5_000 }));
  step.securityRows = await openMore(page);
  await page.keyboard.press('Escape');

  step.calls = await page.evaluate(() => window.__pickCalls);
  step.dirInputs = await page.evaluate(() => [...document.querySelectorAll('input')].filter((input) => input.webkitdirectory).length);

  // SecurityError on the start page: the start-page note must switch to the 「上传」 line right away (review r1 P2).
  {
    const { ctx: startCtx, page: startPage } = await openPage(browser, 'view-security-start', fakeDirectoryPicker);
    await startPage.evaluate(() => {
      window.__pickMode = 'security';
    });
    step.startSecurityChooser = await clickAndWatchChooser(startPage, () => startPage.locator('[data-act="pick-folder"]').click({ timeout: 5_000 }));
    step.startSecurityNote = await startNote(startPage);
    await startCtx.close();
  }
  if (manifest.shotsDir) {
    const shot = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await shot.addInitScript(fakeDirectoryPicker);
    const p = await shot.newPage();
    await p.goto(url);
    await settle(p);
    await p.screenshot({ path: path.join(manifest.shotsDir, 'folder-view-start-1280x800.png') });
    await shot.close();
  }
  await ctx.close();
}

/** <input webkitdirectory> 那条路（Safari、Firefox）：同样两个文件夹，用真的目录（Playwright 带 webkitRelativePath）。 */
async function inputFlow(browser) {
  const { ctx, page } = await openPage(browser, 'input', noDirectoryPicker);
  const step = {};
  out.steps.input = step;
  step.note = await startNote(page);
  step.firstChooser = await clickAndWatchChooser(page, () => page.locator('[data-act="pick-folder"]').click({ timeout: 5_000 }), manifest.dirs[0]);
  await waitCells(page, manifest.firstCells);
  await page.waitForTimeout(800);
  step.first = await cellFacts(page);
  step.gridRows = await openMore(page);
  step.secondChooser = await clickAndWatchChooser(page, () => folderRow(page).click({ timeout: 5_000 }), manifest.dirs[1]);
  await page.waitForTimeout(1500);
  await waitCells(page, manifest.firstCells).catch(() => {});
  step.second = await cellFacts(page);
  await ctx.close();
}

try {
  const chromium = await launchPinnedChromium({ args: GPU_ARGS });
  try {
    for (const [label, flow] of [
      ['view', viewFlow],
      ['input', inputFlow],
    ]) {
      try {
        await flow(chromium);
      } catch (err) {
        out.flowErrors[label] = String(err?.message ?? err).split('\n')[0].slice(0, 200);
      }
    }
  } finally {
    await chromium.close();
  }
} catch (err) {
  out.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
}
writeFileSync(manifest.reportPath, JSON.stringify(out));
process.stdout.write(`${JSON.stringify({ done: true, error: out.error !== null })}\n`);
