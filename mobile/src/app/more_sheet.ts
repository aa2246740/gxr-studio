// 「更多」工作表：聚焦成品整理的五项入口（创意外观、边框、时间戳、导出选项、双张合成）；曲线在「调整」内，校准与配方文件在顶栏「⋯」与图库菜单。

import { getActiveExportPreset } from '../lib/export_presets';
import { FRAME_NAMES, stampSummary } from '../lib/frame_spec';
import { creativeSummary } from './creative_band';
import { button, el, icon } from './dom';
import type { Photo } from './model';
import { registerSheet } from './sheet_lifecycle';

const CHEVRON = 'M9 6l6 6-6 6';

export interface MoreSheetHooks {
  onCreative(): void;
  onFrame(): void;
  onStamp(): void;
  onExport(): void;
  onDual(): void;
}

export function openMoreSheet(shell: HTMLElement, photo: Photo, hooks: MoreSheetHooks): () => void {
  const scrim = el('div', 'scrim');
  const sheet = el('div', 'ms more-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', '更多');

  let unregister: () => void = () => undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    unregister();
    scrim.remove();
    sheet.remove();
  };
  unregister = registerSheet(shell, close);
  scrim.addEventListener('click', close);

  const hd = el('div', 'sheet-hd');
  hd.append(el('h2', '', '更多'));
  const done = button('nb', '关闭');
  done.dataset.act = 'close';
  done.addEventListener('click', close);
  hd.append(done);

  const frameName = FRAME_NAMES[photo.border.style] || '无';
  const stampText = photo.stamp.enabled ? stampSummary(photo.stamp, photo.border) : '关'; // 没开时间戳时第二行写「关」
  const presetText = getActiveExportPreset()?.name ?? '';

  const rows: Array<{
    key: string;
    act?: string;
    title: string;
    sub: string;
    run: () => void;
  }> = [
    { key: 'creative', title: '创意外观', sub: creativeSummary(photo), run: hooks.onCreative },
    { key: 'frame', title: '边框', sub: frameName, run: hooks.onFrame },
    { key: 'stamp', title: '时间戳', sub: stampText, run: hooks.onStamp },
    { key: 'export', title: '导出选项', sub: presetText ? `样式：${presetText}` : '', run: hooks.onExport },
    { key: 'dual', title: '双张合成', sub: '选择第二张照片', run: hooks.onDual },
  ];

  const list = el('div', 'more-list');
  for (const item of rows) {
    const row = button('lrow more-row', '');
    row.dataset.more = item.key;
    if (item.act) row.dataset.act = item.act;
    const tx = el('div', 'grow');
    tx.append(el('b', '', item.title));
    if (item.sub) tx.append(el('small', '', item.sub));
    const chev = el('span', 'more-chev');
    chev.append(icon(CHEVRON));
    row.append(tx, chev);
    row.addEventListener('click', () => {
      close();
      item.run();
    });
    list.append(row);
  }

  sheet.append(hd, list);
  shell.append(scrim, sheet);
  return close;
}
