// 图库格子精细指针悬停快标：左下角磨砂双圆钮（排除 × / 保留 ○→红点）。
// 仅在 @media (hover: hover) and (pointer: fine) 展示，使用非嵌套 <span aria-hidden="true"> 保持 <button class="cell"> 合法语义；
// 键盘与读屏用户继续使用 P / X / U 快捷键与右键菜单。

import { REJECT_HINT_TOAST, togglePick } from '../lib/cull';
import { consumeRejectHint, setPhotoPick } from './cull_state';
import { el, icon } from './dom';
import { modKey } from './keys';
import type { AppApi, Photo } from './model';
import { showToast } from './toast';

const REJECT_X_ICON = 'M6.5 6.5l11 11M17.5 6.5l-11 11';

export interface GridQuickCullHooks {
  shell: HTMLElement;
  scroller: HTMLElement;
  api: AppApi;
  isSelecting(): boolean;
  afterChange(): void;
}

function makeQuickBtn(kind: 'reject' | 'keep'): HTMLElement {
  const btn = el('span', 'qc-btn');
  btn.dataset.qc = kind;
  if (kind === 'reject') {
    btn.append(icon(REJECT_X_ICON));
  } else {
    btn.append(el('i', 'qc-dot'));
  }
  return btn;
}

/** 在网格格子上原地同步悬停快标双圆钮（骨架格不挂）。 */
export function paintQuickCull(cell: HTMLElement, photo: Pick<Photo, 'pick' | 'status'>): void {
  const existing = cell.querySelector<HTMLElement>(':scope > .cell-qc');
  if (photo.status === 'pending') {
    existing?.remove();
    return;
  }
  let wrap = existing;
  if (!wrap) {
    wrap = el('span', 'cell-qc');
    wrap.setAttribute('aria-hidden', 'true');
    wrap.append(makeQuickBtn('reject'), makeQuickBtn('keep'));
    cell.append(wrap);
  }
  const rejectBtn = wrap.querySelector<HTMLElement>('[data-qc="reject"]');
  const keepBtn = wrap.querySelector<HTMLElement>('[data-qc="keep"]');
  const isReject = photo.pick === 'reject';
  const isKeep = photo.pick === 'keep';
  if (rejectBtn) {
    rejectBtn.classList.toggle('on-r', isReject);
    rejectBtn.title = isReject ? '取消排除 (X)' : '排除 (X)';
  }
  if (keepBtn) {
    keepBtn.classList.toggle('on-k', isKeep);
    keepBtn.title = isKeep ? '取消保留 (P)' : '保留 (P)';
  }
}

/** 在 .gscroll 上以捕获阶段委托拦截悬停快标点击，避免打开大图或触发触屏长按菜单。 */
export function bindGridQuickCull(hooks: GridQuickCullHooks): () => void {
  let lastPointerType: string | null = null;
  let suppressCellId: string | null = null;

  const hitBtn = (target: EventTarget | null): HTMLElement | null =>
    target instanceof Element ? target.closest<HTMLElement>('.qc-btn[data-qc]') : null;

  const onPointerDown = (ev: PointerEvent): void => {
    lastPointerType = ev.pointerType;
    suppressCellId = null;
    if (hooks.isSelecting() || ev.pointerType === 'touch' || ev.button !== 0 || modKey(ev)) return;
    const btn = hitBtn(ev.target);
    if (!btn) return;
    const cell = btn.closest<HTMLElement>('.cell[data-id]');
    if (!cell?.dataset.id) return;
    suppressCellId = cell.dataset.id;
    ev.stopPropagation();
  };

  const onClick = (ev: MouseEvent): void => {
    const cell = ev.target instanceof Element ? ev.target.closest<HTMLElement>('.cell[data-id]') : null;
    const id = cell?.dataset.id ?? '';
    const armedId = suppressCellId;
    suppressCellId = null;
    if (modKey(ev)) return;
    const btn = hitBtn(ev.target);
    if (!btn) {
      // 在快标圆钮上按下后移出到同格松手：视为取消本次快标，不顺带打开大图；键盘 Enter/Space（detail === 0）放行。
      if (armedId && armedId === id && ev.detail > 0) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      return;
    }
    if (hooks.isSelecting() || lastPointerType === 'touch' || !id) return;
    const want = btn.dataset.qc === 'keep' ? 'keep' : btn.dataset.qc === 'reject' ? 'reject' : null;
    if (!want) return;
    ev.preventDefault();
    ev.stopPropagation();
    const photo = hooks.api.photo(id);
    if (!photo || photo.status === 'pending') return;
    const next = togglePick(photo.pick, want);
    if (!setPhotoPick(photo, next)) return;
    if (next === 'reject' && consumeRejectHint(hooks.api.session())) {
      showToast(hooks.shell, REJECT_HINT_TOAST, 3200);
    }
    hooks.afterChange();
  };

  const clearSuppress = (): void => {
    suppressCellId = null;
  };
  const onWindowPointerUp = (ev: PointerEvent): void => {
    if (suppressCellId && (!(ev.target instanceof Node) || !hooks.scroller.contains(ev.target))) {
      suppressCellId = null;
    }
  };

  const s = hooks.scroller;
  s.addEventListener('pointerdown', onPointerDown, true);
  s.addEventListener('pointercancel', clearSuppress, true);
  s.addEventListener('click', onClick, true);
  window.addEventListener('pointerup', onWindowPointerUp, true);
  window.addEventListener('blur', clearSuppress);
  return () => {
    s.removeEventListener('pointerdown', onPointerDown, true);
    s.removeEventListener('pointercancel', clearSuppress, true);
    s.removeEventListener('click', onClick, true);
    window.removeEventListener('pointerup', onWindowPointerUp, true);
    window.removeEventListener('blur', clearSuppress);
  };
}
