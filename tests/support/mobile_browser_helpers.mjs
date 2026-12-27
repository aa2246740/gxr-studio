// 移动端浏览器验收驱动的可单测纯逻辑辅助：
// - createAnonReplacer (S2a-152): JSON 脱敏替换器，R+4位以上数字主名映射为稳定占位 p1/p2...
// - captureRedactedErrorShot (S2a-161): 异常截图前先做隐私遮盖，遮盖失败绝不落盘截图
// - evaluateControlClip (S2a-163): 仅真实可滚动的 auto/scroll 祖先免除越界，内层不可滚裁切不被外层滚动抹掉
// - cropToolRect / computeCropDelta (S2a-188): 裁剪页照片矩形取实测值并算相对打开态的真实位移
// - makeRunPrefix / tagReportPrefix / collectCanvasBins / cleanResidualReports (S2b-81): 按进程运行前缀隔离报告清理与回收集

import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { moveReportFile } from './move_report_file.mjs';

export function createAnonReplacer() {
  const anonIds = new Map();
  return (_key, value) => {
    if (typeof value !== 'string' || !/^r\d{4,}$/i.test(value)) return value;
    const k = value.toLowerCase();
    if (!anonIds.has(k)) anonIds.set(k, `p${anonIds.size + 1}`);
    return anonIds.get(k);
  };
}

export async function captureRedactedErrorShot(page, outPath, redactFn) {
  if (!page || !outPath) return false;
  const masked = await Promise.resolve()
    .then(() => redactFn(page))
    .then(() => true, () => false);
  if (!masked) return false;
  await page.screenshot({ path: outPath }).catch(() => {});
  return true;
}

export function evaluateControlClip(r, ancestors, vw, vh) {
  let box = { l: 0, t: 0, r: vw, b: vh };
  let scrollX = false;
  let scrollY = false;
  let clippedX = false;
  let clippedY = false;
  for (const a of ancestors) {
    const pr = a.rect;
    if (/(auto|scroll)/.test(a.overflowX)) {
      if (a.scrollWidth > a.clientWidth + 1) scrollX = true;
    } else if (a.overflowX !== 'visible' && !scrollX) {
      if (r.left < pr.left - 1 || r.right > pr.right + 1) clippedX = true;
      box = { ...box, l: Math.max(box.l, pr.left), r: Math.min(box.r, pr.right) };
    }
    if (/(auto|scroll)/.test(a.overflowY)) {
      if (a.scrollHeight > a.clientHeight + 1) scrollY = true;
    } else if (a.overflowY !== 'visible' && !scrollY) {
      if (r.top < pr.top - 1 || r.bottom > pr.bottom + 1) clippedY = true;
      box = { ...box, t: Math.max(box.t, pr.top), b: Math.min(box.b, pr.bottom) };
    }
  }
  const outX = clippedX || (!scrollX && (r.left < box.l - 1 || r.right > box.r + 1));
  const outY = clippedY || (!scrollY && (r.top < box.t - 1 || r.bottom > box.b + 1));
  return outX || outY;
}

export function cropToolRect(fill) {
  return fill?.photo ?? null;
}

export function computeCropDelta(openRect, cropRect, rectDiffFn, roundFn = (x) => Math.round(x * 10) / 10) {
  return cropRect ? roundFn(rectDiffFn(openRect, cropRect)) : null;
}

export function makeRunPrefix(pid = process.pid, rand = Math.random().toString(36).slice(2, 8)) {
  return `m4_${pid}_${rand}_`;
}

export function tagReportPrefix(runPrefix, targetPrefix) {
  return `${runPrefix}${targetPrefix.replace(/^m4_/, '')}`;
}

export function collectCanvasBins(runTag, targetPrefix, destDir, reportsDir) {
  const moved = [];
  if (!existsSync(reportsDir)) return moved;
  const fromHead = `${runTag}-`;
  const toHead = `${targetPrefix}-`;
  for (const name of readdirSync(reportsDir)) {
    if (name.startsWith(fromHead) && name.endsWith('.bin')) {
      const outName = `${toHead}${name.slice(fromHead.length)}`;
      moveReportFile(path.join(reportsDir, name), path.join(destDir, outName));
      moved.push(outName);
    }
  }
  return moved;
}

export function cleanResidualReports(runPrefix, reportsDir) {
  if (!runPrefix || !existsSync(reportsDir)) return;
  for (const name of readdirSync(reportsDir)) {
    if (name.startsWith(runPrefix) && name.endsWith('.bin')) {
      rmSync(path.join(reportsDir, name), { force: true });
    }
  }
}
