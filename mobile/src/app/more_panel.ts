// iPad / 电脑面板内联「更多」列表：不弹工作表，聚焦五项成品整理（创意外观、边框、时间戳、导出选项、双张合成），与手机「更多」一致。

import { getActiveExportPreset } from '../lib/export_presets';
import { FRAME_NAMES, stampSummary } from '../lib/frame_spec';
import { creativeSummary } from './creative_band';
import { button, el, icon } from './dom';
import type { Photo } from './model';
import type { MoreSheetHooks } from './more_sheet';

const CHEVRON = 'M9 6l6 6-6 6';

export class MorePanel {
  private readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly hooks: MoreSheetHooks;

  constructor(photo: Photo, hooks: MoreSheetHooks) {
    this.hooks = hooks;
    this.root = el('div', 'panel more-panel');
    this.root.dataset.panel = 'more';
    this.list = el('div', 'more-list');
    this.root.append(this.list);
    this.refresh(photo);
  }

  panelEl(): HTMLElement {
    return this.root;
  }

  refresh(photo: Photo): void {
    this.list.replaceChildren();

    const frameName = FRAME_NAMES[photo.border.style] || '无';
    const stampText = photo.stamp.enabled ? stampSummary(photo.stamp, photo.border) : '关'; // 没开时间戳时第二行写「关」
    const presetText = getActiveExportPreset()?.name ?? '';

    const rows: Array<{ key: string; title: string; sub: string; run: () => void }> = [
      { key: 'creative', title: '创意外观', sub: creativeSummary(photo), run: this.hooks.onCreative },
      { key: 'frame', title: '边框', sub: frameName, run: this.hooks.onFrame },
      { key: 'stamp', title: '时间戳', sub: stampText, run: this.hooks.onStamp },
      { key: 'export', title: '导出选项', sub: presetText ? `样式：${presetText}` : '', run: this.hooks.onExport },
      { key: 'dual', title: '双张合成', sub: '选择第二张照片', run: this.hooks.onDual },
    ];

    for (const item of rows) {
      const row = button('lrow more-row', '');
      row.dataset.more = item.key;
      const tx = el('div', 'grow');
      tx.append(el('b', '', item.title));
      if (item.sub) tx.append(el('small', '', item.sub));
      const chev = el('span', 'more-chev');
      chev.append(icon(CHEVRON));
      row.append(tx, chev);
      row.addEventListener('click', () => item.run());
      this.list.append(row);
    }
  }
}
