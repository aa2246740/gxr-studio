// 照片正下方独立预留操作轨（.stage-dock）：
// - 选片与调色共用同一组件、同一高度与同一键序，彻底移走顶栏 .nav-cull 与照片右下角悬浮 ◐；
// - 左侧真实 EXIF 简报（仅宽屏选片显示，不伪造未解析字段）；
// - 中央毛玻璃操作岛：‹ | × 排除 | 1 / 6（自动跳张后 2.5s 原地显示「已保留 撤销」/「已排除 撤销」）| ○/● 保留 | ›；
// - 右侧辅助岛：接管已有 CompareButton（◐）与 1:1 查焦钮（联动 StageZoom 与 Z 键）；
// - 导出 stageCullMenuRows() 供舞台右键菜单直接复用（editor.ts 零增行）。

import {
  CULL_LOCAL_NOTE,
  nextAfterPick,
  REJECT_HINT_TOAST,
  togglePick,
  type PickStatus,
} from '../lib/cull';
import { mergeMeta, type PhotoMeta } from '../lib/exif';
import { isComputer } from '../lib/save_mode';
import type { ContextMenuRow } from './context_menu';
import {
  combinedView,
  consumeRejectHint,
  isCullMode,
  onCullChange,
  setPhotoPick,
} from './cull_state';
import {
  createDockFilterPopover,
  dockPosDisplay,
  enterEditFromCull,
  openKeepCountInFormat,
} from './dock_filter_pop';
import { button, el, icon } from './dom';
import { inTextField, sheetOpen } from './keys';
import { openable, type AppApi, type Photo } from './model';
import { isStageZoomed, onStageZoomChange, toggleStageActualZoom } from './stage_zoom';
import { dismissToast, showToast } from './toast';

const REJECT_ICON = 'M6.5 6.5l11 11M17.5 6.5l-11 11';
const PREV_ICON = 'M14.5 6.5L9 12l5.5 5.5';
const NEXT_ICON = 'M9.5 6.5L15 12l-5.5 5.5';
const CHEV_DOWN_ICON = 'M7 10l5 5 5-5';

/** 自动跳张后屏蔽同会话指针连点（跨张会销毁重建控件，留在模块级按 session 隔离）。 */
export const AUTO_ADVANCE_GUARD_MS = 300;
/** 自动跳张或选片标记后原地撤销条停留时长。 */
export const CULL_UNDO_WINDOW_MS = 2500;

export interface CullUndoEntry {
  session: number;
  photoId: string;
  prevPick: PickStatus;
  nextPick: 'keep' | 'reject';
  expiresAt: number;
}

let lastAdvanceAt = 0;
let lastAdvanceSession = -1;
let lastCullUndo: CullUndoEntry | null = null;
let cullToastSession = -1;

interface ActiveCullTarget {
  photo: () => Photo;
  apply: (want: 'keep' | 'reject' | null, fromPointer?: boolean) => void;
}
let activeTarget: ActiveCullTarget | null = null;

/** 记录一次可撤销的选片标记（纯状态操作，供单元测试复用）。 */
export function recordCullUndo(entry: Omit<CullUndoEntry, 'expiresAt'>, now = Date.now()): void {
  lastCullUndo = { ...entry, expiresAt: now + CULL_UNDO_WINDOW_MS };
}

/** 读取当前会话内尚未过期的选片撤销记录。 */
export function peekCullUndo(session: number, now = Date.now()): CullUndoEntry | null {
  if (!lastCullUndo) return null;
  if (lastCullUndo.session !== session || now >= lastCullUndo.expiresAt) {
    lastCullUndo = null;
    return null;
  }
  return lastCullUndo;
}

/** 取出并清空当前会话内尚未过期的选片撤销记录。 */
export function takeCullUndo(session: number, now = Date.now()): CullUndoEntry | null {
  const hit = peekCullUndo(session, now);
  lastCullUndo = null;
  return hit;
}

/** 判定同会话自动跳张后的指针连点是否应被拦截（仅拦真实指针 click）。 */
export function shouldGuardAutoAdvance(session: number, fromPointer: boolean, now = Date.now()): boolean {
  return fromPointer && lastAdvanceSession === session && now - lastAdvanceAt < AUTO_ADVANCE_GUARD_MS;
}

export function noteAutoAdvance(session: number, now = Date.now()): void {
  lastAdvanceAt = now;
  lastAdvanceSession = session;
}

/** 清空当前选片原地撤销条（退出选片模式或产生新标记时调用）。 */
export function clearCullUndo(): void {
  lastCullUndo = null;
}

/** 测试辅助：清空模块级选片撤销与防连点状态。 */
export function resetStageDockState(): void {
  lastAdvanceAt = 0;
  lastAdvanceSession = -1;
  lastCullUndo = null;
  cullToastSession = -1;
}

/** 本次会话首次进入选片模式时弹一次居中轻提示，替代旧版重叠的顶部横幅。 */
export function maybeShowCullModeToast(shell: HTMLElement, session: number): void {
  if (cullToastSession === session) return;
  cullToastSession = session;
  const text = isComputer()
    ? '选片模式 · P 保留 / X 排除 / U 未选 · 自动下一张 · 不改存储卡'
    : '选片模式 · 标完自动下一张 · 不改存储卡';
  showToast(shell, text, 2400, 'cull-mode-toast');
}

/** 将真实 EXIF（镜头名、ISO 与格式）压缩为克制的 Leica 底轨简报，绝不伪造未解析字段。 */
export function formatDockExif(meta: PhotoMeta, hasDng: boolean, hasJpg: boolean): string {
  const parts: string[] = [];
  if (meta.lens) {
    const raw = meta.lens.trim();
    const gxr = /A12\s*(28|50)\s*mm/i.exec(raw);
    if (gxr) parts.push(`A12 ${gxr[1]}mm`);
    else if (/MOUNT\s*A12/i.test(raw)) parts.push('MOUNT A12');
    else parts.push(raw.length > 20 ? `${raw.slice(0, 19)}…` : raw);
  }
  if (meta.iso != null && meta.iso > 0) parts.push(`ISO ${meta.iso}`);
  if (hasDng && hasJpg) parts.push('DNG+JPG');
  else if (hasDng) parts.push('DNG');
  else if (hasJpg) parts.push('JPG');
  return parts.join('  ');
}

/** 舞台右键菜单的选片项（放在「看原图」之前）。 */
export function stageCullMenuRows(): ContextMenuRow[] {
  const cur = activeTarget;
  if (!cur) return [];
  const pick = cur.photo().pick ?? null;
  return [
    {
      kind: 'item',
      act: 'stage-menu-pick-keep',
      label: pick === 'keep' ? '取消保留' : '保留',
      kbd: 'P',
      disabled: false,
      active: pick === 'keep',
      run: () => cur.apply('keep', false),
    },
    {
      kind: 'item',
      act: 'stage-menu-pick-reject',
      label: pick === 'reject' ? '取消排除' : '排除',
      kbd: 'X',
      disabled: false,
      active: pick === 'reject',
      run: () => cur.apply('reject', false),
    },
    {
      kind: 'item',
      act: 'stage-menu-pick-clear',
      label: '未选',
      kbd: 'U',
      disabled: pick === null,
      run: () => cur.apply(null, false),
    },
    { kind: 'sep' },
  ];
}

function isolatePointer(node: HTMLElement): void {
  const stop = (ev: Event) => ev.stopPropagation();
  node.addEventListener('pointerdown', stop);
  node.addEventListener('pointerup', stop);
  node.addEventListener('pointercancel', stop);
  node.addEventListener('click', stop);
  node.addEventListener('dblclick', stop);
  node.addEventListener('contextmenu', stop);
}

export interface StageDockHandle {
  el: HTMLElement;
  attach(stage: HTMLElement): void;
  setViewSeg(node: HTMLElement | null): void;
  sync(): void;
  destroy(): void;
}

/** 创建并管理照片正下方独立底轨（.stage-dock），含 P / X / U 快捷键与 2.5s 原地撤销。 */
export function createStageDock(
  shell: HTMLElement,
  api: AppApi,
  photo: Photo,
  index: number,
  total: number,
  onSyncNav: () => void,
): StageDockHandle {
  const dock = el('div', 'stage-dock');
  dock.dataset.stageDock = '1';
  isolatePointer(dock);

  const exifEl = el('div', 'dock-exif num', '');
  exifEl.setAttribute('aria-hidden', 'true');

  const island = el('div', 'action-island');
  island.setAttribute('role', 'group');
  island.setAttribute('aria-label', '选片标记（仅本次筛选，不修改存储卡）');

  const prevBtn = button('ai-btn ai-step', '');
  prevBtn.dataset.act = 'dock-step-prev';
  prevBtn.setAttribute('aria-label', '上一张');
  if (isComputer()) prevBtn.title = '上一张（←）';
  prevBtn.append(icon(PREV_ICON));
  prevBtn.addEventListener('click', () => api.swipe(photo.id, -1));

  const rejectBtn = button('ai-btn ai-act reject', '');
  rejectBtn.dataset.act = 'pick-reject';
  rejectBtn.setAttribute('aria-label', '排除');
  rejectBtn.title = isComputer() ? `排除（X）· ${CULL_LOCAL_NOTE}` : `排除 · ${CULL_LOCAL_NOTE}`;
  rejectBtn.append(icon(REJECT_ICON), el('span', 'ai-lab', '排除'));

  const posEl = el('div', 'ai-pos num', '');
  const posBtn = button('ai-pos-btn', '');
  posBtn.dataset.act = 'dock-filter';
  const posDot = el('span', 'ai-pos-dot');
  posDot.setAttribute('aria-hidden', 'true');
  posDot.hidden = true;
  const posTextSpan = el('span', 'ai-pos-tx', '');
  const posChev = el('span', 'ai-pos-chev');
  posChev.setAttribute('aria-hidden', 'true');
  posChev.append(icon(CHEV_DOWN_ICON));
  posChev.hidden = true;
  posBtn.append(posDot, posTextSpan, posChev);
  const undoBtn = button('ai-undo', '撤销');
  undoBtn.dataset.act = 'cull-undo';
  undoBtn.hidden = true;
  posEl.append(posBtn, undoBtn);

  const filterPop = createDockFilterPopover(shell, api, photo.id);
  posBtn.addEventListener('click', () => {
    if (posBtn.disabled || posEl.dataset.undo === '1') return;
    if (filterPop.isOpen()) filterPop.close();
    else filterPop.open(posBtn);
  });

  const keepBtn = button('ai-btn ai-act keep', '');
  keepBtn.dataset.act = 'pick-keep';
  keepBtn.setAttribute('aria-label', '保留');
  keepBtn.title = isComputer() ? `保留（P）· ${CULL_LOCAL_NOTE}` : `保留 · ${CULL_LOCAL_NOTE}`;
  const keepRing = el('span', 'keep-ring');
  keepRing.setAttribute('aria-hidden', 'true');
  keepBtn.append(keepRing, el('span', 'ai-lab', '保留'));

  const nextBtn = button('ai-btn ai-step', '');
  nextBtn.dataset.act = 'dock-step-next';
  nextBtn.setAttribute('aria-label', '下一张');
  if (isComputer()) nextBtn.title = '下一张（→）';
  nextBtn.append(icon(NEXT_ICON));
  nextBtn.addEventListener('click', () => api.swipe(photo.id, 1));

  island.append(prevBtn, el('i', 'ai-sep'), rejectBtn, posEl, keepBtn, el('i', 'ai-sep'), nextBtn);

  const mini = el('div', 'mini-island');
  mini.setAttribute('role', 'group');
  mini.setAttribute('aria-label', '原图对比与 1:1 查焦');

  const compareSlot = el('span', 'mini-compare-slot');
  const zoomBtn = button('mi-btn mi-zoom num', '1:1');
  zoomBtn.dataset.act = 'zoom-1x';
  zoomBtn.setAttribute('aria-label', '1:1 查焦');
  zoomBtn.setAttribute('aria-pressed', 'false');
  if (isComputer()) zoomBtn.title = '1:1 查焦（Z）';
  zoomBtn.addEventListener('click', () => {
    toggleStageActualZoom();
    syncZoom();
  });

  mini.append(compareSlot, zoomBtn);
  dock.append(exifEl, island, mini);

  let undoTimer = 0;
  let movedCompare: HTMLElement | null = null;
  let viewportEl: HTMLElement | null = null;
  let movedPv: HTMLElement | null = null;
  let hostStage: HTMLElement | null = null;
  let destroyed = false;

  const clearUndoTimer = (): void => {
    if (undoTimer) {
      window.clearTimeout(undoTimer);
      undoTimer = 0;
    }
  };

  const syncZoom = (zoomed = isStageZoomed()): void => {
    zoomBtn.classList.toggle('on', zoomed);
    zoomBtn.setAttribute('aria-pressed', String(zoomed));
  };

  const syncPosAndUndo = (): void => {
    clearUndoTimer();
    const session = api.session();
    const cullOn = isCullMode(session);
    // 与 boot.ts api.swipe 完全一致：仅按联合筛选下可打开的照片计算位置和前后箭头可用态。
    const view = combinedView(api.photos(), session);
    const openShown = view.visible.filter((item) => openable(item));
    const at = openShown.findIndex((item) => item.id === photo.id);
    const [pos, count] = at >= 0 ? [at + 1, openShown.length] : [index + 1, Math.max(1, total)];
    prevBtn.disabled = count <= 1 || at <= 0;
    nextBtn.disabled = count <= 1 || at < 0 || at >= count - 1;

    if (!cullOn) lastCullUndo = null;
    const rawUndo = cullOn ? peekCullUndo(session) : null;
    const undoPhoto = rawUndo ? api.photo(rawUndo.photoId) : null;
    const undo = rawUndo && undoPhoto && (undoPhoto.pick ?? null) === rawUndo.nextPick ? rawUndo : null;
    if (rawUndo && !undo) lastCullUndo = null;

    if (undo) {
      filterPop.close();
      posEl.dataset.undo = '1';
      delete posEl.dataset.filtered;
      posBtn.disabled = true;
      posBtn.removeAttribute('aria-haspopup');
      posBtn.removeAttribute('aria-label');
      posBtn.removeAttribute('title');
      posDot.hidden = true;
      posChev.hidden = true;
      posTextSpan.textContent = undo.nextPick === 'keep' ? '已保留' : '已排除';
      undoBtn.hidden = false;
      const remain = Math.max(40, undo.expiresAt - Date.now());
      undoTimer = window.setTimeout(() => {
        undoTimer = 0;
        if (!destroyed) syncPosAndUndo();
      }, remain);
    } else {
      delete posEl.dataset.undo;
      const disp = dockPosDisplay(view, pos, count);
      posEl.dataset.filtered = disp.filterActive ? '1' : '0';
      posBtn.disabled = !disp.canFilter;
      posBtn.setAttribute('aria-label', disp.ariaLabel);
      if (disp.canFilter) {
        posBtn.setAttribute('aria-haspopup', 'dialog');
        posBtn.title = '切换筛选范围';
      } else {
        posBtn.removeAttribute('aria-haspopup');
        posBtn.removeAttribute('title');
      }
      posDot.hidden = !disp.keepDot;
      posChev.hidden = !disp.canFilter || disp.filterActive;
      posTextSpan.textContent = disp.text;
      undoBtn.hidden = true;
    }
  };

  const sync = (): void => {
    if (destroyed) return;
    const session = api.session();
    const cullOn = isCullMode(session);
    dock.classList.toggle('is-cull', cullOn);
    dock.classList.toggle('is-edit', !cullOn);

    const pick = photo.pick ?? null;
    keepBtn.classList.toggle('on', pick === 'keep');
    keepBtn.setAttribute('aria-pressed', String(pick === 'keep'));
    rejectBtn.classList.toggle('on', pick === 'reject');
    rejectBtn.setAttribute('aria-pressed', String(pick === 'reject'));

    const meta = mergeMeta(photo.jpgMeta, photo.dngMeta);
    exifEl.textContent = formatDockExif(meta, photo.dng !== null, photo.jpg !== null);
    exifEl.hidden = !cullOn || !exifEl.textContent;

    syncPosAndUndo();
    syncZoom();
  };

  const applyPick = (want: 'keep' | 'reject' | null, fromPointer = false): void => {
    const session = api.session();
    if (shouldGuardAutoAdvance(session, fromPointer)) return;
    const beforeOpen = combinedView(api.photos(), session).visible.filter((p) => openable(p));
    const prevPick: PickStatus = photo.pick ?? null;
    const next: PickStatus = want === null ? null : togglePick(prevPick, want);
    const changed = setPhotoPick(photo, next);
    if (!changed && want === null) return;
    if (changed) dismissToast(shell, 'cull-done-toast');
    if (changed && next === 'reject' && consumeRejectHint(session)) {
      showToast(shell, REJECT_HINT_TOAST, 3200);
    }
    const afterOpen = combinedView(api.photos(), session).visible.filter((p) => openable(p));
    const cullOn = isCullMode(session);
    const autoAdvance = cullOn && next !== null;
    if (changed && cullOn && next !== null) {
      recordCullUndo({ session, photoId: photo.id, prevPick, nextPick: next });
    } else if (changed) {
      lastCullUndo = null;
    }
    const targetId = nextAfterPick(beforeOpen, afterOpen, photo.id, autoAdvance);
    sync();
    onSyncNav();
    if (targetId && targetId !== photo.id) {
      if (autoAdvance) noteAutoAdvance(session);
      api.open(targetId);
    } else if (autoAdvance) {
      const keepCnt = openKeepCountInFormat(api.photos(), session);
      if (keepCnt > 0) {
        showToast(shell, `选片完成 · 保留 ${keepCnt} 张`, 4200, 'cull-mode-toast cull-done-toast', {
          label: '去调色',
          act: 'toast-go-edit',
          onClick: () => {
            if (api.session() !== session || shell.dataset.screen !== 'editor') return;
            enterEditFromCull(shell, api, photo.id, clearCullUndo);
          },
        });
      } else {
        showToast(shell, '已标完当前列表最后一张', 2200, 'cull-mode-toast');
      }
    } else if (afterOpen.length === 0) {
      showToast(shell, '当前筛选下没有更多照片', 2200);
    }
  };

  undoBtn.addEventListener('click', () => {
    const session = api.session();
    const undo = takeCullUndo(session);
    if (!undo || !isCullMode(session)) {
      syncPosAndUndo();
      return;
    }
    const target = api.photo(undo.photoId);
    if (target && (target.pick ?? null) === undo.nextPick) {
      setPhotoPick(target, undo.prevPick);
      dismissToast(shell, 'cull-done-toast');
      onSyncNav();
      if (target.id !== photo.id && openable(target)) {
        api.open(target.id);
        return;
      }
    }
    sync();
  });

  // ev.detail > 0 仅拦真实指针连点，不拦焦点按钮上的 Enter / Space 键盘激活（detail === 0）。
  keepBtn.addEventListener('click', (ev) => applyPick('keep', ev.detail > 0));
  rejectBtn.addEventListener('click', (ev) => applyPick('reject', ev.detail > 0));

  const targetEntry: ActiveCullTarget = { photo: () => photo, apply: applyPick };
  activeTarget = targetEntry;

  const onKey = (ev: KeyboardEvent): void => {
    if (ev.defaultPrevented || ev.repeat || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    if (!dock.isConnected || sheetOpen() || inTextField(ev.target)) return;
    const k = ev.key.toLowerCase();
    if (k === 'p') {
      ev.preventDefault();
      applyPick('keep');
    } else if (k === 'x') {
      ev.preventDefault();
      applyPick('reject');
    } else if (k === 'u') {
      ev.preventDefault();
      applyPick(null);
    }
  };
  window.addEventListener('keydown', onKey);
  const offCull = onCullChange(sync);
  const offZoom = onStageZoomChange((zoomed) => syncZoom(zoomed));

  const attach = (stage: HTMLElement): void => {
    hostStage = stage;
    const pv = stage.querySelector<HTMLElement>(':scope > .pv');
    if (pv) {
      const vp = el('div', 'stage-viewport');
      stage.insertBefore(vp, pv);
      vp.append(pv);
      viewportEl = vp;
      movedPv = pv;
    }
    if (dock.parentElement !== stage) stage.append(dock);
    const cmp = stage.querySelector<HTMLElement>(':scope > .compare-hold');
    if (cmp && cmp.parentElement !== compareSlot) {
      cmp.style.removeProperty('right');
      cmp.style.removeProperty('bottom');
      compareSlot.append(cmp);
      movedCompare = cmp;
    }
    sync();
  };

  const setViewSeg = (node: HTMLElement | null): void => {
    if (!node) return;
    if (node.parentElement !== dock) dock.insertBefore(node, island);
  };

  sync();

  return {
    el: dock,
    attach,
    setViewSeg,
    sync,
    destroy: () => {
      destroyed = true;
      filterPop.close();
      clearUndoTimer();
      window.removeEventListener('keydown', onKey);
      offCull();
      offZoom();
      if (activeTarget === targetEntry) activeTarget = null;
      if (movedPv && viewportEl && hostStage && movedPv.parentElement === viewportEl) {
        hostStage.insertBefore(movedPv, viewportEl);
      }
      viewportEl?.remove();
      viewportEl = null;
      movedPv = null;
      if (movedCompare && hostStage && movedCompare.parentElement === compareSlot) {
        hostStage.append(movedCompare);
      }
      movedCompare = null;
      hostStage = null;
      dock.remove();
    },
  };
}
