// iPad 面板内联「更多」列表：不弹工作表，边框排第一项，其余与手机「更多」完全一致。

import { getActiveExportPreset } from '../lib/export_presets';
import { curveJson } from '../lib/export_request';
import { FRAME_NAMES, stampSummary } from '../lib/frame_spec';
import { ADJUST_NO_GPU_REASON } from './adjust_view';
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
    const curveText = curveJson(photo.curve) ? '已调' : '';
    const presetText = getActiveExportPreset()?.name ?? '';

    const rows: Array<{ key: string; title: string; sub: string; run: () => void }> = [
      { key: 'frame', title: '边框', sub: frameName, run: this.hooks.onFrame },
      { key: 'stamp', title: '时间戳', sub: stampText, run: this.hooks.onStamp },
      { key: 'curves', title: '曲线', sub: curveText, run: this.hooks.onCurves },
      { key: 'export', title: '导出选项', sub: presetText ? `样式：${presetText}` : '', run: this.hooks.onExport },
      { key: 'calib', title: '校准与配方文件', sub: '', run: this.hooks.onCalib },
    ];

    // 没有显卡预览（壳上 data-gpu=0）：曲线和「调整」一样停用，说同一句话（desktop-layout L7）。
    const shell = this.root.closest<HTMLElement>('.app') ?? document.querySelector<HTMLElement>('.app');
    const curvesLocked = shell?.dataset.gpu === '0';
    for (const item of rows) {
      const row = button('lrow more-row', '');
      row.dataset.more = item.key;
      const locked = curvesLocked && item.key === 'curves';
      row.disabled = locked;
      const tx = el('div', 'grow');
      tx.append(el('b', '', item.title));
      const sub = locked ? ADJUST_NO_GPU_REASON : item.sub;
      if (sub) tx.append(el('small', '', sub));
      const chev = el('span', 'more-chev');
      chev.append(icon(CHEVRON));
      row.append(tx, chev);
      row.addEventListener('click', () => item.run());
      this.list.append(row);
    }
  }
}
