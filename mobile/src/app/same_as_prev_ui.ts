// 「同上一张」条首按钮、电脑 ⌘C / ⌘V 编排、整组套用快捷入口以及带「撤销」的非阻塞浮动提示条。

import { appliedItemsText, evaluateSameAsPrev, nonCropGroupsPresent, type SameAsPrevPlan } from '../lib/same_as_prev';
import { NOTHING_COPIED, ONLY_SOURCE, pasteMessage } from '../lib/paste_text';
import { button, el, icon } from './dom';
import { setEditorCopyPasteKeys, type EditorCopyPasteKeys } from './keys';
import { nameOf, type AppApi, type Photo } from './model';
import { envOf, groupsText, pasteState, rangeOf, shownOutcomes, targetOf } from './paste_state';
import { clipSummary, groupBody, groupsNow, openConfirm } from './paste_ui';
import { showToast } from './toast';

const LOOP_ICON = 'M20 12a8 8 0 1 1-2.34-5.66L20 8.5M20 4v4.5h-4.5';
const ACTION_TOAST_MS = 6000;
const FOCUS_LEAVE_MS = 1600;
const EMPTY_COPY_TOAST = '这张照片还没有可复制的调整';
const SAME_SOURCE_TOAST = '这张照片就是复制来源，无需粘贴';

export interface SameAsPrevUiHooks {
  shell: HTMLElement;
  stage: HTMLElement;
  stripWrap: HTMLElement;
  api: AppApi;
  photo: Photo;
  isAlive(): boolean;
  onAppliedInPlace(geometryChanged: boolean): boolean;
  onUndo(): boolean;
}

interface ActionToastHandle {
  rev: number;
  close(): void;
}

function showPopoverSafe(node: HTMLElement): void {
  const pop = node as HTMLElement & { showPopover?: () => void };
  if (typeof pop.showPopover === 'function') {
    try {
      pop.showPopover();
      return;
    } catch {
      /* 回退到 data-open 展示。 */
    }
  }
  node.dataset.open = '1';
}

function hidePopoverSafe(node: HTMLElement): void {
  const pop = node as HTMLElement & { hidePopover?: () => void };
  delete node.dataset.open;
  if (typeof pop.hidePopover === 'function') {
    try {
      if (node.matches(':popover-open')) pop.hidePopover();
    } catch {
      /* 忽略已关闭状态。 */
    }
  }
}

function announceActionToast(message: string): void {
  const doc = document as Document & { ariaNotify?: (text: string) => void };
  if (typeof doc.ariaNotify === 'function') {
    try {
      doc.ariaNotify(`${message}。可撤销`);
    } catch {
      /* 回退到 role="status" 实时区域。 */
    }
  }
}

export class SameAsPrevUi {
  private readonly hooks: SameAsPrevUiHooks;
  private readonly chip: HTMLButtonElement;
  private readonly keyHooks: EditorCopyPasteKeys;
  private readonly offBook: () => void;
  private readonly offLut: () => void;
  private actionToast: ActionToastHandle | null = null;
  private destroyed = false;

  constructor(hooks: SameAsPrevUiHooks) {
    this.hooks = hooks;

    const chip = button('same-prev-chip', '');
    chip.dataset.act = 'same-as-prev';
    chip.setAttribute('aria-label', '同上一张');
    chip.hidden = true;
    const badge = el('span', 'same-prev-ic');
    badge.setAttribute('aria-hidden', 'true');
    badge.append(icon(LOOP_ICON));
    chip.append(badge, el('span', 'same-prev-lab', '同上一张'));
    chip.addEventListener('click', () => {
      void this.applyFromPrev();
    });
    this.chip = chip;
    hooks.stripWrap.prepend(chip);

    this.keyHooks = {
      copy: () => this.copyCurrent(),
      paste: () => {
        void this.pasteToCurrent();
      },
    };
    setEditorCopyPasteKeys(this.keyHooks, this.keyHooks);

    this.offBook = hooks.api.book().onChange(() => this.sync());
    this.offLut = hooks.api.lutBook().onChange(() => this.sync());
    this.sync();
  }

  /** 重新评估「同上一张」可见性；若照片在提示条之后被继续修改或撤销，立刻收起过期提示条。 */
  sync(): void {
    if (this.destroyed) return;
    if (this.actionToast && this.hooks.photo.rev !== this.actionToast.rev) {
      this.closeActionToast();
    }
    const plan = this.currentPlan();
    this.chip.hidden = plan === null;
    if (plan) {
      const items = appliedItemsText(plan.clip, plan.applicableGroups);
      this.chip.title = `沿用上一张的${items}`;
    } else {
      this.chip.removeAttribute('title');
    }
  }

  canCopyCurrent(): boolean {
    return nonCropGroupsPresent(this.hooks.photo).length > 0;
  }

  canPasteToCurrent(): boolean {
    pasteState.sync(this.hooks.api);
    const clip = pasteState.clip;
    return Boolean(clip && clip.from.id !== this.hooks.photo.id);
  }

  canApplyToGroup(): boolean {
    pasteState.sync(this.hooks.api);
    const { api, photo } = this.hooks;
    const group = groupsNow(api).find((item) => item.ids.includes(photo.id));
    const ids = group?.ids ?? [photo.id];
    if (pasteState.clip) return pasteState.targets(api, ids).length > 0;
    return this.canCopyCurrent() && ids.some((id) => id !== photo.id);
  }

  /** ⌘C / 右键「复制调整」：直接复制当前照片已修改的非裁剪组，不弹面板。 */
  copyCurrent(): void {
    if (this.destroyed || !this.hooks.isAlive()) return;
    const { api, photo, shell } = this.hooks;
    pasteState.sync(api);
    const groups = nonCropGroupsPresent(photo);
    this.closeActionToast();
    if (!groups.length) {
      showToast(shell, EMPTY_COPY_TOAST);
      return;
    }
    const res = pasteState.copy(api, photo, groups);
    if (!res.ok || !pasteState.clip) {
      showToast(shell, EMPTY_COPY_TOAST);
      return;
    }
    const summary = clipSummary(api) || groupsText(pasteState.clip.groups);
    showToast(shell, `已复制 ${summary}`);
  }

  /** ⌘V / 右键「粘贴调整」：原地套用到当前照片，严格只记一条撤销栈并弹带「撤销」的浮动提示。 */
  async pasteToCurrent(): Promise<void> {
    if (this.destroyed || !this.hooks.isAlive()) return;
    const { api, photo, shell } = this.hooks;
    pasteState.sync(api);
    const clip = pasteState.clip;
    if (!clip) {
      this.closeActionToast();
      showToast(shell, NOTHING_COPIED);
      return;
    }
    if (clip.from.id === photo.id) {
      this.closeActionToast();
      showToast(shell, SAME_SOURCE_TOAST);
      return;
    }
    const sourceName = nameOf(api, clip.from);
    const res = await pasteState.applyToOne(api, photo, clip, clip.groups);
    if (!res || this.destroyed || !this.hooks.isAlive()) return;
    if (!res.outcome.applied.length) {
      this.closeActionToast();
      const diptychs = new Set(photo.diptych ? [photo.id] : []);
      showToast(shell, pasteMessage(shownOutcomes([res.outcome], diptychs)));
      return;
    }
    const recorded = this.hooks.onAppliedInPlace(res.geometryChanged);
    const items = appliedItemsText(clip, res.outcome.applied);
    if (recorded) {
      this.showActionToast(`已粘贴来自 ${sourceName} 的${items}`, photo.rev);
    } else {
      this.closeActionToast();
      showToast(shell, `当前照片已是相同的${items}`);
    }
  }

  /** 右键「套用到这一组…」：若剪贴板为空则先静默复制当前照片的非裁剪调整，随后进入既有整组确认流。 */
  openApplyToGroup(): void {
    if (this.destroyed || !this.hooks.isAlive()) return;
    const { api, photo, shell } = this.hooks;
    pasteState.sync(api);
    if (!pasteState.clip) {
      const groups = nonCropGroupsPresent(photo);
      if (!groups.length) {
        this.closeActionToast();
        showToast(shell, EMPTY_COPY_TOAST);
        return;
      }
      const copied = pasteState.copy(api, photo, groups);
      if (!copied.ok) {
        this.closeActionToast();
        showToast(shell, EMPTY_COPY_TOAST);
        return;
      }
    }
    const current = pasteState.clip;
    if (!current) {
      showToast(shell, NOTHING_COPIED);
      return;
    }
    const nowGroup = groupsNow(api).find((item) => item.ids.includes(photo.id));
    const ids = nowGroup?.ids ?? [photo.id];
    const targets = pasteState.targets(api, ids);
    if (!targets.length) {
      showToast(shell, ONLY_SOURCE);
      return;
    }
    openConfirm(shell, api, {
      title: `套用到这一组的 ${targets.length} 张？`,
      body: groupBody(nowGroup?.rangeLabel ?? '', targets.length, ids.includes(current.from.id), nameOf(api, current.from)),
      targets,
      range: nowGroup?.rangeLabel ?? rangeOf(targets),
      afterApply: () => undefined,
      leaveFirst: true,
    });
  }

  /** 点击条首「同上一张」：直接套用上一张可沿用的非裁剪组（不污染剪贴板），记单步撤销并显示浮动撤销条。 */
  async applyFromPrev(): Promise<void> {
    if (this.destroyed || !this.hooks.isAlive()) return;
    const plan = this.currentPlan();
    if (!plan) {
      this.sync();
      return;
    }
    const { api, photo } = this.hooks;
    const res = await pasteState.applyToOne(api, photo, plan.clip, plan.applicableGroups);
    if (!res || this.destroyed || !this.hooks.isAlive()) return;
    if (!res.outcome.applied.length) {
      this.sync();
      return;
    }
    const recorded = this.hooks.onAppliedInPlace(res.geometryChanged);
    const items = appliedItemsText(plan.clip, res.outcome.applied);
    if (recorded) {
      this.showActionToast(`已沿用上一张的${items}`, photo.rev);
    } else {
      this.closeActionToast();
      showToast(this.hooks.shell, `当前照片已是相同的${items}`);
    }
  }

  closeActionToast(): void {
    this.actionToast?.close();
    this.actionToast = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.closeActionToast();
    this.chip.remove();
    this.offBook();
    this.offLut();
    setEditorCopyPasteKeys(null, this.keyHooks);
  }

  private currentPlan(): SameAsPrevPlan | null {
    const { api, photo } = this.hooks;
    if (photo.rev !== 0) return null;
    return evaluateSameAsPrev({
      groups: groupsNow(api),
      current: targetOf(photo),
      prevById: (id) => {
        const prev = api.photo(id);
        return prev ? { photo: prev, stem: prev.stem } : null;
      },
      env: envOf(api),
    });
  }

  private showActionToast(message: string, appliedRev: number): void {
    const { shell, stage } = this.hooks;
    this.closeActionToast();
    shell.querySelectorAll('.ftoast').forEach((node) => node.remove());

    const node = el('div', 'same-prev-toast');
    node.dataset.samePrevToast = '1';
    node.setAttribute('popover', 'manual');
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');

    const msgEl = el('span', 'same-prev-toast-msg', message);
    const sepEl = el('span', 'same-prev-toast-sep', '·');
    sepEl.setAttribute('aria-hidden', 'true');
    const undoBtn = button('same-prev-toast-undo', '撤销');
    undoBtn.dataset.act = 'same-as-prev-undo';
    node.append(msgEl, sepEl, undoBtn);

    let closed = false;
    let timer = 0;
    let hovered = false;
    let expiredWhileHeld = false;

    const place = (): void => {
      if (closed || !node.isConnected) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const sRect = stage.isConnected ? stage.getBoundingClientRect() : null;
      const nRect = node.getBoundingClientRect();
      const nw = nRect.width || 240;
      const nh = nRect.height || 40;
      const centerX = sRect && sRect.width > 0 ? sRect.left + sRect.width / 2 : vw / 2;
      const left = Math.round(Math.max(12, Math.min(vw - nw - 12, centerX - nw / 2)));
      const anchorBottom = sRect && sRect.height > 0 ? sRect.bottom - 14 : vh - 84;
      const top = Math.round(Math.max(12, Math.min(vh - nh - 12, anchorBottom - nh)));
      node.style.left = `${left}px`;
      node.style.top = `${top}px`;
    };

    const isHeld = (): boolean => hovered || node.matches(':focus-within');

    const scheduleDismiss = (ms: number): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = 0;
        if (closed) return;
        if (isHeld()) {
          expiredWhileHeld = true;
          return;
        }
        handle.close();
      }, ms);
    };

    const onResize = (): void => place();
    const onEnter = (): void => {
      hovered = true;
    };
    const onLeave = (): void => {
      hovered = false;
      if (!closed && expiredWhileHeld && !node.matches(':focus-within')) {
        expiredWhileHeld = false;
        scheduleDismiss(FOCUS_LEAVE_MS);
      }
    };
    const onFocusOut = (ev: FocusEvent): void => {
      const next = ev.relatedTarget;
      if (next instanceof Node && node.contains(next)) return;
      if (!closed && expiredWhileHeld && !hovered) {
        expiredWhileHeld = false;
        scheduleDismiss(FOCUS_LEAVE_MS);
      }
    };

    const handle: ActionToastHandle = {
      rev: appliedRev,
      close: () => {
        if (closed) return;
        closed = true;
        window.clearTimeout(timer);
        window.removeEventListener('resize', onResize);
        node.removeEventListener('pointerenter', onEnter);
        node.removeEventListener('pointerleave', onLeave);
        node.removeEventListener('focusout', onFocusOut);
        if (this.actionToast === handle) this.actionToast = null;
        hidePopoverSafe(node);
        node.remove();
      },
    };

    undoBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      handle.close();
      this.hooks.onUndo();
    });

    node.addEventListener('pointerenter', onEnter);
    node.addEventListener('pointerleave', onLeave);
    node.addEventListener('focusout', onFocusOut);
    window.addEventListener('resize', onResize);

    this.actionToast = handle;
    shell.append(node);
    showPopoverSafe(node);
    place();
    announceActionToast(message);
    scheduleDismiss(ACTION_TOAST_MS);
  }
}
