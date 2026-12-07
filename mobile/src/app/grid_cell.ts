// 网格里的一格：右上角格式角标、左下角半格角标、读不了/卡/只有 RAW、编辑过的铅笔、读屏名称和缩略图。从 grid.ts 原样搬出来（单文件行数）。

import { groupsPresent } from '../lib/paste';
import { isComputer, saveWord } from '../lib/save_mode';
import { button, el, icon } from './dom';
import { displayThumbOf } from './edited_thumbs';
import { badgeKind } from './grid_filter';
import { DIPTYCH_BADGE, DIPTYCH_NOTE, FORMAT_BADGE, cellAriaLabel } from './layout';
import { isPhotoExported, unread, type AppApi, type Photo } from './model';
import { PASTE_ICON } from './paste_ui';

const bitmapIds = new WeakMap<ImageBitmap, number>();
let nextBitmapId = 1;

function gridBitmapId(bitmap: ImageBitmap): number {
  let id = bitmapIds.get(bitmap);
  if (!id) {
    id = nextBitmapId++;
    bitmapIds.set(bitmap, id);
  }
  return id;
}

/**
 * 电脑上网格只占一个 Tab 位（roving tabindex）：`stop`（上次有焦点的那张）这一格 tabIndex 0，它不在画出来的这几行里就是
 * 画出来的第一格；别的格子 -1，下一个 Tab 就出网格。方向键、Enter、空格照旧。手机和 iPad 不变（每格都能 Tab 到）。
 */
export function rovingTabs(cells: ReadonlyMap<string, HTMLButtonElement>, stop: string | null): void {
  if (!isComputer()) return;
  const at = stop !== null && cells.has(stop) ? stop : cells.keys().next().value;
  for (const [id, cell] of cells) cell.tabIndex = id === at ? 0 : -1;
}

/**
 * 右上角的格式角标（grid-format-badge）：有 DNG 写 DNG，只有 JPG 写 JPG，还在读（pending）时不挂。网格格子和编辑器胶片条（filmstrip.ts）
 * 都用这一个，免得两处说法走样。读屏的说法在 cellAriaLabel 里，这里不念。
 */
export function paintFormatBadge(cell: HTMLElement, photo: Photo): void {
  let fmt = cell.querySelector<HTMLElement>('.fmt');
  if (!fmt) {
    fmt = el('span', 'bdg fmt');
    fmt.setAttribute('aria-hidden', 'true');
    cell.append(fmt);
  }
  const kind = badgeKind(photo);
  fmt.dataset.kind = kind;
  fmt.textContent = FORMAT_BADGE[kind];
  fmt.hidden = photo.status === 'pending';
}

/** 右下角「已导出」小对勾（当前 rev 已成功下载或共享；再次编辑后 rev 前进即自动消失）。 */
export function paintExportedBadge(cell: HTMLElement, photo: Photo): void {
  const exported = isPhotoExported(photo);
  const mark = cell.querySelector('.exp');
  if (exported && !mark) {
    const badge = el('span', 'exp');
    badge.setAttribute('aria-hidden', 'true');
    badge.title = '已导出';
    badge.append(icon(PASTE_ICON.check));
    cell.append(badge);
  } else if (!exported) mark?.remove();
}

/** 主动清零画布尺寸以尽快归还位图内存（避免等待 GC 在移动端撞画布上限）。 */
export function zeroCellMap(
  cells: ReadonlyMap<string, HTMLButtonElement>,
  keep?: ReadonlyMap<string, HTMLButtonElement>,
): void {
  for (const [id, cell] of cells) {
    if (keep?.get(id) === cell) continue;
    const cv = cell.querySelector('canvas');
    if (cv) {
      cv.width = 0;
      cv.height = 0;
      delete cv.dataset.drawn;
    }
  }
}

/** 电脑端清空始终确认；手机/iPad 仅在存在已编辑照片时确认，保留未改照片一键清空的既有习惯。 */
export function needsClearConfirm(photos: readonly Photo[]): boolean {
  return isComputer() || photos.some((p) => groupsPresent(p).length > 0);
}

const FRAME_BADGE_ICON = 'M4 5h16v14H4zM7 8h10v7H7z';

/** 边框/时间戳角标：固定 3:2 铺满格子不画外框（避免裁切），用轻量角标标明已加装饰。 */
export function paintDecorBadge(cell: HTMLElement, photo: Photo): void {
  const hasFrame = photo.border.style !== 'none';
  const hasStamp = photo.stamp.enabled;
  const active = hasFrame || hasStamp;
  let mark = cell.querySelector<HTMLElement>('.frm');
  if (active) {
    if (!mark) {
      mark = el('span', 'frm');
      mark.setAttribute('aria-hidden', 'true');
      mark.append(icon(FRAME_BADGE_ICON));
      cell.append(mark);
    }
    mark.title = hasFrame && hasStamp ? '已加边框和时间戳' : hasFrame ? '已加边框' : '已加时间戳';
  } else {
    mark?.remove();
  }
}

export function fillCell(
  cell: HTMLButtonElement,
  photo: Photo,
  selected: boolean,
  index: number | undefined,
  bookGen = 0,
  lutToken?: string | null,
): void {
  const { bitmap: bmp, edited: usingEditedThumb } = displayThumbOf(photo, bookGen, lutToken);
  cell.classList.toggle('skel', photo.status === 'pending');
  cell.classList.toggle('err', photo.status === 'bad');
  cell.classList.toggle('gone', unread(photo));
  cell.classList.toggle('on', selected);
  cell.dataset.editedThumb = usingEditedThumb ? '1' : '0';
  const raw = cell.querySelector('.raw');
  const bl = cell.querySelector('.bl');
  if (raw) {
    raw.textContent = photo.status === 'bad' ? '读不了' : unread(photo) ? '卡' : !bmp && photo.status === 'ready' && !photo.jpg ? '只有 RAW' : '';
  }
  if (bl) {
    bl.replaceChildren();
    if (photo.diptych) {
      const badge = el('span', 'bdg', DIPTYCH_BADGE);
      badge.title = DIPTYCH_NOTE;
      badge.setAttribute('aria-label', DIPTYCH_NOTE);
      bl.append(badge);
    }
  }
  paintFormatBadge(cell, photo);
  // 04e：带着编辑（配方/LUT、调整/曲线、拉直、裁剪、边框、时间戳任一组）的照片右下角有铅笔，按现在的编辑状态挂上或拿掉。
  const edited = groupsPresent(photo).length > 0;
  const mark = cell.querySelector('.edt');
  if (edited && !mark) {
    const pencil = el('span', 'edt');
    pencil.setAttribute('aria-hidden', 'true');
    pencil.append(icon(PASTE_ICON.pencil));
    cell.append(pencil);
  } else if (!edited) mark?.remove();
  paintDecorBadge(cell, photo);
  paintExportedBadge(cell, photo);
  cell.setAttribute(
    'aria-label',
    cellAriaLabel(
      index,
      {
        dng: photo.dng !== null,
        jpg: photo.jpg !== null,
        diptych: photo.diptych,
        bad: photo.status === 'bad',
        unread: unread(photo),
      },
      edited,
      selected,
    ),
  );
  if (!bmp || bmp.width <= 0 || bmp.height <= 0) return;
  let canvas = cell.querySelector('canvas');
  if (!canvas) {
    canvas = document.createElement('canvas');
    cell.prepend(canvas);
  }
  const drawnKey = `${photo.id}:${gridBitmapId(bmp)}`;
  if (canvas.dataset.drawn === drawnKey) return;
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    delete canvas.dataset.drawn;
    return;
  }
  ctx.drawImage(bmp, 0, 0);
  canvas.dataset.drawn = drawnKey;
}

/** 拔卡提示的两行数字（从 grid.ts 原样搬出来，单文件行数）。 */
export function cardText(sheet: HTMLElement, ready: number, missing: number): void {
  const first = sheet.querySelector('p.ready');
  const second = sheet.querySelector('p.missing');
  if (first) first.textContent = `已经读进来的 ${ready} 张照片不受影响，可以接着换配方、${saveWord()}。`;
  if (second) second.textContent = `还有 ${missing} 张没读完。把卡插回去，再点「重新选照片」，选同样的照片；做过的设置会保留。`;
}

/** 清空确认框：电脑端始终询问，手机/iPad 仅在存在已编辑照片时询问（与 needsClearConfirm 一致）。Esc 和遮罩都是取消。 */
export function confirmClear(api: AppApi, close: () => void): HTMLElement {
  const dlg = el('div', 'dlg clear-dlg');
  dlg.dataset.state = 'confirm-clear';
  const acts = el('div', 'acts');
  const cancel = button('btn lg', '取消');
  cancel.dataset.act = 'clear-cancel';
  cancel.addEventListener('click', () => close());
  const go = button('btn danger lg', '清空');
  go.dataset.act = 'clear-confirm';
  go.addEventListener('click', () => {
    close();
    api.clear();
  });
  acts.append(cancel, go);
  dlg.append(el('h2', '', `清空这 ${api.photos().length} 张照片？`), el('p', '', '调整也会一起丢掉。'), acts);
  return dlg;
}
