// 网格照片格右键菜单（电脑 + iPad 外接鼠标）、触屏长按菜单（450ms）与网格快捷键执行器。
// 只在 .gscroll .cell 上拦截 contextmenu，绝不全局屏蔽页面其余区域的浏览器原生右键菜单。

import { REJECT_HINT_TOAST } from '../lib/cull';
import type { TimeGroup } from '../lib/group';
import { resolveGridActionTargets } from '../lib/selective_paste';
import {
  allowMouseContextMenu,
  ContextMenuHost,
  isMacPlatform,
  RightClickDefer,
  type ContextMenuRow,
} from './context_menu';
import { consumeRejectHint, setPhotosPick } from './cull_state';
import { bindGridQuickCull } from './grid_quick_cull';
import { inTextField, sheetOpen } from './keys';
import { openable, photoName, type AppApi, type Photo } from './model';
import { pasteState, rangeOf } from './paste_state';
import {
  canCopyGridPhoto,
  copyAllFromGrid,
  openGridActionSheet,
  openSelectivePasteSheet,
  runQuickPaste,
} from './selective_paste_ui';
import { showToast } from './toast';

const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP_PX = 10;

export interface GridContextHooks {
  shell: HTMLElement;
  host: HTMLElement;
  scroller: HTMLElement;
  api: AppApi;
  isSelecting(): boolean;
  selectedIds(): ReadonlySet<string>;
  visibleOrder(): string[];
  focusedId(): string | null;
  groupOf(photoId: string): TimeGroup | undefined;
  openPhoto(id: string): void;
  enterSelectWith(id: string): void;
  toggleSpaceSelect(id: string): void;
  leaveSelect(): void;
  applyGroup(group: TimeGroup): void;
  afterChange(): void;
  repaintCells(): void;
}

interface PendingOpen {
  id: string;
  x: number;
  y: number;
}

export class GridContextMenu {
  private readonly hooks: GridContextHooks;
  private readonly menu: ContextMenuHost;
  private readonly defer: RightClickDefer<PendingOpen>;
  private readonly unbindQuickCull: () => void;
  private lastPointerType: string | null = null;
  private pressTimer = 0;
  private pressId: string | null = null;
  private pressPointerId: number | null = null;
  private pressStart = { x: 0, y: 0 };
  /** iPad 触屏长按到点时暂存，等本次手势 pointerup 后的下一个宏任务再 showPopover，避免被 light-dismiss 立即关闭。 */
  private pendingTouchPopover: { id: string; pointerId: number; x: number; y: number } | null = null;
  private pressReadyCell: HTMLElement | null = null;
  private touchOpenTimer = 0;
  private suppressClickId: string | null = null;
  private suppressTimer = 0;
  private destroyed = false;

  constructor(hooks: GridContextHooks) {
    this.hooks = hooks;
    this.menu = new ContextMenuHost(hooks.shell);
    this.defer = new RightClickDefer((payload) => {
      if (this.destroyed || sheetOpen()) return;
      this.openPopover(payload.id, payload.x, payload.y);
    });
    const s = hooks.scroller;
    s.addEventListener('pointerdown', this.onPointerDown);
    s.addEventListener('pointermove', this.onPointerMove, { passive: true });
    s.addEventListener('pointerup', this.onPointerEnd);
    s.addEventListener('pointercancel', this.onPointerEnd);
    s.addEventListener('contextmenu', this.onContextMenu);
    s.addEventListener('scroll', this.onScroll, { passive: true });
    s.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('pointerup', this.onTouchWindowUp, true);
    window.addEventListener('pointercancel', this.onTouchWindowCancel, true);
    window.addEventListener('blur', this.onBlur);
    this.unbindQuickCull = bindGridQuickCull(hooks);
  }

  /** 若刚触发过触屏长按菜单，吞掉紧跟着松手产生的 click，避免误打开照片。 */
  consumeSuppressedClick(id: string): boolean {
    if (this.suppressClickId !== id) return false;
    this.clearSuppress();
    return true;
  }

  close(restoreFocus = false): void {
    this.menu.close(restoreFocus);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelLongPress();
    this.clearPendingTouchPopover();
    this.clearSuppress();
    this.defer.destroy();
    const s = this.hooks.scroller;
    s.removeEventListener('pointerdown', this.onPointerDown);
    s.removeEventListener('pointermove', this.onPointerMove);
    s.removeEventListener('pointerup', this.onPointerEnd);
    s.removeEventListener('pointercancel', this.onPointerEnd);
    s.removeEventListener('contextmenu', this.onContextMenu);
    s.removeEventListener('scroll', this.onScroll);
    s.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('pointerup', this.onTouchWindowUp, true);
    window.removeEventListener('pointercancel', this.onTouchWindowCancel, true);
    window.removeEventListener('blur', this.onBlur);
    this.unbindQuickCull();
    this.menu.close(false);
  }

  /** 网格快捷键 Cmd/Ctrl+C：复制当前唯一选中或聚焦的照片。 */
  copyShortcut(): void {
    const sel = this.hooks.selectedIds();
    if (this.hooks.isSelecting() && sel.size > 1) {
      showToast(this.hooks.shell, '请只选 1 张照片来复制调整');
      return;
    }
    const id = this.hooks.isSelecting() && sel.size === 1 ? [...sel][0] : this.hooks.focusedId();
    const photo = id ? this.hooks.api.photo(id) : undefined;
    if (!photo) {
      showToast(this.hooks.shell, '先选中或聚焦一张照片');
      return;
    }
    void copyAllFromGrid(this.hooks.shell, this.hooks.api, photo);
  }

  /** 网格快捷键 Cmd/Ctrl+V 或 Shift+Cmd/Ctrl+V。 */
  pasteShortcut(selective: boolean): void {
    const clip = pasteState.clip;
    if (!clip) {
      showToast(this.hooks.shell, '还没有复制调整');
      return;
    }
    if (pasteState.busy) return;
    const selecting = this.hooks.isSelecting();
    const sel = this.hooks.selectedIds();
    let rawIds: string[];
    let usedSelection = false;
    if (selecting && sel.size > 0) {
      rawIds = this.hooks.visibleOrder().filter((id) => sel.has(id));
      usedSelection = true;
    } else {
      const fid = this.hooks.focusedId();
      if (!fid) {
        showToast(this.hooks.shell, '先选中或聚焦要粘贴的照片');
        return;
      }
      rawIds = [fid];
    }
    const targets = pasteState.targets(this.hooks.api, rawIds);
    if (!targets.length) {
      showToast(this.hooks.shell, rawIds.length === 1 && rawIds[0] === clip.from.id ? '这就是复制来源照片' : '没有可粘贴的照片');
      return;
    }
    const opts = this.pasteOpts(targets, usedSelection);
    if (selective) openSelectivePasteSheet(this.hooks.host, this.hooks.api, opts);
    else runQuickPaste(this.hooks.host, this.hooks.api, opts);
  }

  /** 网格快捷键 Cmd/Ctrl+Z：忙碌时吃掉按键防止插入正在执行的批次；否则在底栏为 applied 时直接撤销。 */
  undoShortcut(): boolean {
    if (pasteState.busy) return true;
    if (pasteState.bar?.kind !== 'applied') return false;
    if (pasteState.revert(this.hooks.api) !== null) this.hooks.afterChange();
    return true;
  }

  private pasteOpts(targets: Photo[], leaveAfter: boolean) {
    return {
      targets,
      range: rangeOf(targets),
      ...(leaveAfter ? { onGo: () => this.hooks.leaveSelect() } : {}),
      afterApply: () => this.hooks.afterChange(),
      onFlashExpire: () => this.hooks.repaintCells(),
    };
  }

  private cellIdOf(target: EventTarget | null): { cell: HTMLButtonElement; id: string } | null {
    if (!(target instanceof Element)) return null;
    const cell = target.closest<HTMLButtonElement>('.cell');
    const id = cell?.dataset.id;
    return cell && id ? { cell, id } : null;
  }

  private readonly onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.defaultPrevented || ev.repeat || ev.key !== ' ') return;
    if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    if (sheetOpen() || this.menu.isOpen() || inTextField(ev.target)) return;
    const hit = this.cellIdOf(ev.target);
    if (!hit) return;
    ev.preventDefault();
    this.hooks.toggleSpaceSelect(hit.id);
  };

  private readonly onScroll = (): void => {
    this.cancelLongPress();
    this.clearPendingTouchPopover();
    if (this.menu.isOpen()) this.menu.close(false);
  };

  private readonly onBlur = (): void => {
    this.cancelLongPress();
    this.clearPendingTouchPopover();
  };

  private readonly onPointerDown = (ev: PointerEvent): void => {
    if (this.destroyed) return;
    this.lastPointerType = ev.pointerType || null;
    if (ev.pointerType === 'touch' && !ev.isPrimary) {
      this.cancelLongPress();
      this.clearPendingTouchPopover();
      return;
    }
    const hit = this.cellIdOf(ev.target);
    if (!hit) return;
    if (ev.pointerType === 'touch') {
      if (sheetOpen()) {
        this.cancelLongPress();
        this.clearPendingTouchPopover();
        return;
      }
      this.startLongPress(hit.id, ev.pointerId, ev.clientX, ev.clientY);
      return;
    }
    if (allowMouseContextMenu(this.hooks.shell, this.lastPointerType)) {
      this.defer.notePointerDown(ev);
    }
  };

  private readonly onPointerMove = (ev: PointerEvent): void => {
    if (this.pendingTouchPopover && ev.pointerId === this.pendingTouchPopover.pointerId) {
      const dx = ev.clientX - this.pendingTouchPopover.x;
      const dy = ev.clientY - this.pendingTouchPopover.y;
      if (dx * dx + dy * dy > LONG_PRESS_SLOP_PX * LONG_PRESS_SLOP_PX * 4) this.clearPendingTouchPopover();
      return;
    }
    if (this.pressPointerId === null || ev.pointerId !== this.pressPointerId) return;
    const dx = ev.clientX - this.pressStart.x;
    const dy = ev.clientY - this.pressStart.y;
    if (dx * dx + dy * dy > LONG_PRESS_SLOP_PX * LONG_PRESS_SLOP_PX) this.cancelLongPress();
  };

  private readonly onPointerEnd = (ev: PointerEvent): void => {
    if (this.pressPointerId === null || ev.pointerId !== this.pressPointerId) return;
    this.cancelLongPress();
  };

  private startLongPress(id: string, pointerId: number, x: number, y: number): void {
    this.cancelLongPress();
    this.clearPendingTouchPopover();
    this.pressId = id;
    this.pressPointerId = pointerId;
    this.pressStart = { x, y };
    this.pressTimer = window.setTimeout(() => {
      const targetId = this.pressId;
      const pid = this.pressPointerId;
      this.cancelLongPress();
      if (!targetId || pid === null || this.destroyed || sheetOpen()) return;
      this.armSuppress(targetId);
      const layout = this.hooks.shell.dataset.layout ?? '';
      if (layout.startsWith('ipad')) {
        // popover="auto" 若在手指松开前 showPopover，随后的 pointerup 会触发 light-dismiss 立即关闭；延迟到松手后打开，先给格子缩放反馈。
        this.pendingTouchPopover = { id: targetId, pointerId: pid, x, y };
        this.setPressReady(targetId);
      } else {
        this.openPhoneSheet(targetId);
      }
    }, LONG_PRESS_MS);
  }

  private readonly onTouchWindowUp = (ev: PointerEvent): void => {
    const pending = this.pendingTouchPopover;
    if (!pending || ev.pointerId !== pending.pointerId) return;
    this.pendingTouchPopover = null;
    this.setPressReady(null);
    if (this.destroyed) return;
    // 长按超过 450ms 后才松手时续期防误触，确保松手补发的 click 仍被吞掉。
    this.armSuppress(pending.id);
    if (this.touchOpenTimer) window.clearTimeout(this.touchOpenTimer);
    this.touchOpenTimer = window.setTimeout(() => {
      this.touchOpenTimer = 0;
      if (this.destroyed || sheetOpen()) return;
      this.openPopover(pending.id, pending.x, pending.y, true);
    }, 0);
  };

  private readonly onTouchWindowCancel = (ev: PointerEvent): void => {
    if (this.pendingTouchPopover && ev.pointerId === this.pendingTouchPopover.pointerId) {
      this.clearPendingTouchPopover();
    }
  };

  private setPressReady(id: string | null): void {
    if (this.pressReadyCell) {
      delete this.pressReadyCell.dataset.pressReady;
      this.pressReadyCell = null;
    }
    if (!id) return;
    for (const cell of this.hooks.scroller.querySelectorAll<HTMLElement>('.cell')) {
      if (cell.dataset.id === id) {
        cell.dataset.pressReady = '1';
        this.pressReadyCell = cell;
        break;
      }
    }
  }

  private clearPendingTouchPopover(): void {
    this.pendingTouchPopover = null;
    this.setPressReady(null);
    if (this.touchOpenTimer) {
      window.clearTimeout(this.touchOpenTimer);
      this.touchOpenTimer = 0;
    }
  }

  private cancelLongPress(): void {
    if (this.pressTimer) {
      window.clearTimeout(this.pressTimer);
      this.pressTimer = 0;
    }
    this.pressId = null;
    this.pressPointerId = null;
  }

  private armSuppress(id: string): void {
    this.clearSuppress();
    this.suppressClickId = id;
    this.suppressTimer = window.setTimeout(() => this.clearSuppress(), 600);
  }

  private clearSuppress(): void {
    this.suppressClickId = null;
    if (this.suppressTimer) {
      window.clearTimeout(this.suppressTimer);
      this.suppressTimer = 0;
    }
  }

  private readonly onContextMenu = (ev: MouseEvent): void => {
    if (this.destroyed || sheetOpen() || inTextField(ev.target)) return;
    // 只拦照片格子本身；空白处、组标题、页头等保持浏览器原生右键菜单。
    const hit = this.cellIdOf(ev.target);
    if (!hit) return;
    if (this.lastPointerType === 'touch') {
      // 触屏落在照片格上的 contextmenu 一律拦截，避免部分浏览器在 450ms 定时器前提前弹出存图/下载菜单。
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (!allowMouseContextMenu(this.hooks.shell, this.lastPointerType)) return;
    ev.preventDefault();
    ev.stopPropagation();
    let x = ev.clientX;
    let y = ev.clientY;
    if (x === 0 && y === 0) {
      const r = hit.cell.getBoundingClientRect();
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    }
    if (this.defer.deferIfHeld({ id: hit.id, x, y })) return;
    this.openPopover(hit.id, x, y);
  };

  private buildRows(clickedId: string, isTouch: boolean): { title: string; rows: ContextMenuRow[] } | null {
    const api = this.hooks.api;
    const photo = api.photo(clickedId);
    if (!photo) return null;
    const selecting = this.hooks.isSelecting();
    const targetIds = resolveGridActionTargets(
      clickedId,
      selecting,
      this.hooks.selectedIds(),
      this.hooks.visibleOrder(),
    );
    const multi = targetIds.length > 1;
    const clip = pasteState.clip;
    const pasteTargets = clip ? pasteState.targets(api, targetIds) : [];
    const canPaste = Boolean(clip && pasteTargets.length > 0 && !pasteState.busy);
    const group = this.hooks.groupOf(clickedId);
    const groupTargets = clip && group ? pasteState.targets(api, group.ids) : [];
    const exportIds = targetIds.filter((id) => {
      const p = api.photo(id);
      return Boolean(p && openable(p));
    });
    const mac = isMacPlatform();
    const mod = mac ? '⌘' : 'Ctrl+';
    const shiftMod = mac ? '⇧⌘' : 'Ctrl+Shift+';
    const showKbd = !isTouch;
    const leaveAfter = multi && selecting;

    const rows: ContextMenuRow[] = [];
    if (!multi) {
      rows.push({
        kind: 'item',
        act: 'grid-menu-open',
        label: '打开',
        disabled: !openable(photo),
        run: () => this.hooks.openPhoto(clickedId),
      });
      rows.push({
        kind: 'item',
        act: 'grid-menu-copy',
        label: '复制调整',
        ...(showKbd ? { kbd: `${mod}C` } : {}),
        disabled: !canCopyGridPhoto(api, photo),
        run: () => void copyAllFromGrid(this.hooks.shell, api, photo),
      });
    }
    rows.push({
      kind: 'item',
      act: 'grid-menu-paste',
      label: multi && pasteTargets.length > 0 ? `粘贴到选中的 ${pasteTargets.length} 张` : '粘贴调整',
      ...(showKbd ? { kbd: `${mod}V` } : {}),
      disabled: !canPaste,
      run: () => runQuickPaste(this.hooks.host, api, this.pasteOpts(pasteTargets, leaveAfter)),
    });
    rows.push({
      kind: 'item',
      act: 'grid-menu-paste-select',
      label: multi && pasteTargets.length > 0 ? `选择性粘贴到 ${pasteTargets.length} 张…` : '选择性粘贴…',
      ...(showKbd ? { kbd: `${shiftMod}V` } : {}),
      disabled: !canPaste,
      run: () => openSelectivePasteSheet(this.hooks.host, api, this.pasteOpts(pasteTargets, leaveAfter)),
    });
    if (!multi && group) {
      rows.push({
        kind: 'item',
        act: 'grid-menu-apply-group',
        label: '套用到这一组…',
        disabled: !clip || groupTargets.length === 0 || pasteState.busy,
        run: () => this.hooks.applyGroup(group),
      });
    }
    rows.push({ kind: 'sep' });
    const targetPhotos = targetIds.map((id) => api.photo(id)).filter((p): p is Photo => Boolean(p));
    const allKeep = targetPhotos.length > 0 && targetPhotos.every((p) => p.pick === 'keep');
    const allReject = targetPhotos.length > 0 && targetPhotos.every((p) => p.pick === 'reject');
    rows.push({
      kind: 'item',
      act: 'grid-menu-pick-keep',
      label: allKeep ? (multi ? `取消保留这 ${targetPhotos.length} 张` : '取消保留') : multi ? `保留这 ${targetPhotos.length} 张` : '标记保留',
      disabled: targetPhotos.length === 0,
      run: () => {
        setPhotosPick(targetPhotos, allKeep ? null : 'keep');
        this.hooks.afterChange();
      },
    });
    rows.push({
      kind: 'item',
      act: 'grid-menu-pick-reject',
      label: allReject ? (multi ? `取消排除这 ${targetPhotos.length} 张` : '取消排除') : multi ? `排除这 ${targetPhotos.length} 张` : '标记排除',
      disabled: targetPhotos.length === 0,
      run: () => {
        const next = allReject ? null : 'reject';
        const changed = setPhotosPick(targetPhotos, next);
        if (changed > 0 && next === 'reject' && consumeRejectHint(api.session())) {
          showToast(this.hooks.shell, REJECT_HINT_TOAST, 3200);
        }
        this.hooks.afterChange();
      },
    });
    rows.push({ kind: 'sep' });
    if (isTouch && !selecting) {
      rows.push({
        kind: 'item',
        act: 'grid-menu-select',
        label: '选择',
        disabled: false,
        run: () => this.hooks.enterSelectWith(clickedId),
      });
    }
    rows.push({
      kind: 'item',
      act: 'grid-menu-export',
      label: multi ? `导出选中的 ${exportIds.length} 张…` : '导出这张…',
      disabled: exportIds.length === 0,
      run: () => api.exportPhotos(exportIds, leaveAfter ? () => this.hooks.leaveSelect() : undefined),
    });
    if (!multi) {
      rows.push({
        kind: 'item',
        act: 'grid-menu-info',
        label: '照片信息',
        disabled: false,
        run: () => this.openInfo(photo),
      });
    }
    return {
      title: multi ? `已选 ${targetIds.length} 张` : photoName(photo),
      rows,
    };
  }

  private openPopover(id: string, x: number, y: number, isTouch = false): void {
    const built = this.buildRows(id, isTouch);
    if (!built) return;
    this.hooks.api.dropPending();
    this.menu.open({
      rows: built.rows,
      clientX: x,
      clientY: y,
      ariaLabel: '照片操作',
      datasetAttr: 'gridMenu',
    });
  }

  private openPhoneSheet(id: string): void {
    const built = this.buildRows(id, true);
    if (!built) return;
    this.hooks.api.dropPending();
    openGridActionSheet(this.hooks.host, built.title, built.rows);
  }

  private openInfo(photo: Photo): void {
    const api = this.hooks.api;
    const session = api.session();
    void import('./editor_chunk')
      .then(({ openPhotoInfoSheet }) => {
        if (this.destroyed || api.session() !== session || api.photo(photo.id) !== photo) return;
        if (this.hooks.shell.dataset.screen !== 'grid') return;
        openPhotoInfoSheet(this.hooks.host, api, photo);
      })
      .catch(() => {
        if (!this.destroyed) showToast(this.hooks.shell, '加载照片信息失败');
      });
  }
}
