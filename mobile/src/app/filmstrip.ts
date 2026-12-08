// iPad 底部单行胶片条（方案 A）：沿用网格分组规则（单张自成一组不显示组标题，紧跟上组时留细分隔），点选切照片。
// 每张右上角挂和网格一样的 DNG / JPG 角标（grid_cell.ts 的 paintFormatBadge）。

import { groupByGap, type TimeGroup } from '../lib/group';
import { combinedView, onCullChange } from './cull_state';
import { paintPickBadge } from './cull_ui';
import { button, el } from './dom';
import { displayThumbOf } from './edited_thumbs';
import { paintExportedBadge, paintFormatBadge } from './grid_cell';
import { photoMs, type AppApi, type Photo } from './model';

export interface FilmstripGroupEntry {
  kind: 'header' | 'cell';
  group: TimeGroup;
  photoId?: string;
  soloSep?: boolean;
}

/** 把照片列表按网格相同规则展开为胶片条项：多张组前放组头，单张组不放组头，紧跟上组时标 soloSep。 */
export function buildFilmstripEntries(groups: readonly TimeGroup[]): FilmstripGroupEntry[] {
  const out: FilmstripGroupEntry[] = [];
  let hadPrevCell = false;
  for (const group of groups) {
    if (group.ids.length > 1) {
      out.push({ kind: 'header', group });
      for (const id of group.ids) {
        out.push({ kind: 'cell', group, photoId: id });
        hadPrevCell = true;
      }
    } else if (group.ids.length === 1) {
      out.push({ kind: 'cell', group, photoId: group.ids[0], soloSep: hadPrevCell });
      hadPrevCell = true;
    }
  }
  return out;
}

export class FilmstripView {
  private readonly api: AppApi;
  private readonly root: HTMLElement;
  private currentId: string;
  private cells = new Map<string, { btn: HTMLButtonElement; canvas: HTMLCanvasElement | null }>();
  private scrollRaf = 0;
  private built = false;
  private offCull: (() => void) | null = null;
  private lastSig = '';

  /** 先不画：只有 iPad 版式才 setActive(true)，手机竖屏和横屏不为它建任何缩略图。 */
  constructor(api: AppApi, currentId: string) {
    this.api = api;
    this.currentId = currentId;
    this.root = el('div', 'film ipad-filmstrip');
    this.root.dataset.filmstrip = '1';
    this.root.setAttribute('role', 'region');
    this.root.setAttribute('aria-label', '照片胶片条');
  }

  /** 进入 iPad 版式时画一次；离开时放掉画布。 */
  setActive(on: boolean): void {
    if (on === this.built) {
      if (on) this.scheduleCenter();
      return;
    }
    if (on) {
      this.built = true;
      this.render();
      this.offCull ??= onCullChange(() => {
        if (this.built) this.refresh();
      });
    } else {
      this.built = false;
      this.offCull?.();
      this.offCull = null;
      this.clear();
    }
  }

  el(): HTMLElement {
    return this.root;
  }

  /** 浮层展开时把当前张重新滚到胶片条中间。 */
  centerActive(): void {
    if (this.built) this.scheduleCenter();
  }

  /** 仅原地刷新已建成胶片条格子的「已导出」角标，不重绘缩略图画布。 */
  syncExported(ids?: readonly string[]): void {
    if (!this.built) return;
    if (ids) {
      for (const id of ids) {
        const entry = this.cells.get(id);
        const photo = entry ? this.api.photo(id) : undefined;
        if (entry && photo) paintExportedBadge(entry.btn, photo);
      }
      return;
    }
    for (const [id, entry] of this.cells) {
      const photo = this.api.photo(id);
      if (photo) paintExportedBadge(entry.btn, photo);
    }
  }

  /** 原地更新单张胶片条格子的成片缩略图，不重建整条。 */
  syncThumb(id: string): void {
    if (!this.built) return;
    const entry = this.cells.get(id);
    const photo = entry ? this.api.photo(id) : undefined;
    if (!entry || !photo) return;
    const lb = this.api.lutBook();
    const { bitmap: bmp, edited } = displayThumbOf(photo, this.api.book().generationId(), photo.lut && lb.get(photo.lut) ? lb.renderToken(photo.lut) : null);
    entry.btn.dataset.editedThumb = edited ? '1' : '0';
    if (!bmp || bmp.width <= 0 || bmp.height <= 0) return;
    let cv = entry.canvas;
    if (!cv) {
      cv = document.createElement('canvas');
      entry.btn.querySelector('.raw')?.remove();
      entry.btn.prepend(cv);
      entry.canvas = cv;
    }
    cv.width = bmp.width;
    cv.height = bmp.height;
    const ctx = cv.getContext('2d');
    if (!ctx) {
      cv.width = 0;
      cv.height = 0;
      return;
    }
    ctx.drawImage(bmp, 0, 0);
  }

  /** 筛选或挑片状态变化时原地刷新：列表变了才重绘缩略图，否则只刷角标。 */
  refresh(): void {
    if (!this.built) return;
    const view = combinedView(this.api.photos(), this.api.session());
    const idSig = view.visible.map((p) => p.id).join(',');
    if (idSig !== this.lastSig) {
      this.render();
      return;
    }
    for (const [id, entry] of this.cells) {
      const photo = this.api.photo(id);
      if (photo) paintPickBadge(entry.btn, photo);
    }
  }

  destroy(): void {
    this.built = false;
    this.offCull?.();
    this.offCull = null;
    this.clear();
  }

  private clear(): void {
    if (this.scrollRaf) {
      cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = 0;
    }
    for (const entry of this.cells.values()) {
      if (entry.canvas) entry.canvas.width = entry.canvas.height = 0;
    }
    this.cells.clear();
    this.root.replaceChildren();
  }

  private render(): void {
    const photos = combinedView(this.api.photos(), this.api.session()).visible; // 和网格一样只排格式+挑片筛选留下的照片
    this.lastSig = photos.map((p) => p.id).join(',');
    const groups = groupByGap(
      photos.map((photo) => ({ id: photo.id, ms: photoMs(photo) })),
      this.api.gap(),
      this.api.order(),
    );
    const entries = buildFilmstripEntries(groups);
    const indexById = new Map<string, number>();
    photos.forEach((p, idx) => indexById.set(p.id, idx + 1));

    this.clear();

    const cellOrder = entries.filter((item) => item.kind === 'cell' && item.photoId);
    // 这张掉出了筛选（不在胶片条里）：没有高亮，也不滚到第一张（scheduleCenter 只在找得到这张时滚）。屏外懒画仍从头算。
    const curAt = cellOrder.findIndex((item) => item.photoId === this.currentId);
    const curCellIdx = Math.max(0, curAt);
    let cellIdx = 0;
    let firstHeader = true;
    for (const item of entries) {
      if (item.kind === 'header') {
        const hd = el('div', firstHeader ? 'fgh first' : 'fgh');
        firstHeader = false;
        hd.dataset.groupCount = String(item.group.ids.length);
        hd.append(
          el('span', 'faint lbl1 num', item.group.rangeLabel),
          el('span', 'small dim num', `${item.group.ids.length} 张`),
        );
        this.root.append(hd);
        continue;
      }
      firstHeader = false;
      const id = item.photoId;
      if (!id) continue;
      const photo = this.api.photo(id);
      if (!photo) continue;
      const active = id === this.currentId;
      const offscreen = Math.abs(cellIdx - curCellIdx) > 8;
      cellIdx += 1;
      const cls = `cell${active ? ' cur' : ''}${item.soloSep ? ' solo-sep' : ''}${offscreen ? ' cv-auto' : ''}`;
      const btn = button(cls, '');
      btn.dataset.photoId = id;
      const pos = indexById.get(id);
      btn.setAttribute('aria-label', pos ? `第 ${pos} 张` : '照片');
      if (active) btn.setAttribute('aria-current', 'true');
      const canvas = this.drawThumb(btn, photo);
      paintFormatBadge(btn, photo); // 和网格同一个右上角 DNG / JPG 角标
      paintPickBadge(btn, photo);
      paintExportedBadge(btn, photo);
      btn.addEventListener('click', () => {
        if (id !== this.currentId) this.api.open(id);
      });
      this.cells.set(id, { btn, canvas });
      this.root.append(btn);
    }
    if (curAt >= 0) this.scheduleCenter();
  }

  private drawThumb(btn: HTMLElement, photo: Photo): HTMLCanvasElement | null {
    const lb = this.api.lutBook();
    const { bitmap: bmp, edited } = displayThumbOf(photo, this.api.book().generationId(), photo.lut && lb.get(photo.lut) ? lb.renderToken(photo.lut) : null);
    btn.dataset.editedThumb = edited ? '1' : '0';
    if (!bmp || bmp.width <= 0 || bmp.height <= 0) {
      btn.append(el('span', 'raw', photo.dng ? 'RAW' : 'JPG'));
      return null;
    }
    const cv = document.createElement('canvas');
    cv.width = bmp.width;
    cv.height = bmp.height;
    const ctx = cv.getContext('2d');
    if (!ctx) {
      cv.width = 0;
      cv.height = 0;
      btn.append(el('span', 'raw', photo.dng ? 'RAW' : 'JPG'));
      return null;
    }
    ctx.drawImage(bmp, 0, 0);
    btn.append(cv);
    return cv;
  }

  private scheduleCenter(): void {
    if (this.scrollRaf) cancelAnimationFrame(this.scrollRaf);
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = 0;
      const active = this.cells.get(this.currentId)?.btn;
      if (!active || !this.root.isConnected || this.root.clientWidth <= 0) return;
      const sr = this.root.getBoundingClientRect();
      const cr = active.getBoundingClientRect();
      const target = this.root.scrollLeft + (cr.left - sr.left) + cr.width / 2 - sr.width / 2;
      const max = Math.max(0, this.root.scrollWidth - this.root.clientWidth);
      this.root.scrollLeft = Math.max(0, Math.min(max, target));
    });
  }
}
