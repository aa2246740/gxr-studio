// iPad / 电脑底部双条容器（方案 A）：上方配方/LUT 卡片横条（带左侧纵向「配方 / LUT」切换），下方单行胶片条。
// 裁剪、边框、时间戳模式下自动收起成 36px 细栏（data-dock-compact="1"），悬停或点按展开键以零重排浮层方式弹出（data-dock-peek="1"）。

import { isComputer } from '../lib/save_mode';
import { createEditorFilterBar, type EditorFilterBarHandle } from './cull_ui';
import type { DockPhotoStep } from './dock_state';
import { button, el, icon } from './dom';
import { FilmstripView } from './filmstrip';
import type { AppApi } from './model';

const CHEV_DOWN = 'M6 9l6 6 6-6';
const PEEK_OPEN_MS = 120;
const PEEK_CLOSE_MS = 240;

let dockUid = 0;
let liveDock: IpadDock | null = null;

/** Esc 用：若紧凑底条正以浮层展开，先收起浮层并返回 true，不退出全屏也不返回图库。 */
export function dismissDockPeek(): boolean {
  return liveDock?.dismissPeek({ restoreFocus: true, suppressHover: true }) ?? false;
}

function canHoverPeek(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches;
}

function hasOpenPopupOrSheet(): boolean {
  try {
    if (document.querySelector(':popover-open:not([popover="manual"])')) return true;
  } catch {
    /* 老浏览器没有 :popover-open。 */
  }
  return Boolean(document.querySelector('.scrim:not([hidden])'));
}

export interface IpadDockHooks {
  onSubChange(sub: 'recipe' | 'lut'): void;
  onRecipeFilter(): void;
  onStep(dir: -1 | 1): void;
}

export class IpadDock {
  private readonly root: HTMLElement;
  private readonly body: HTMLElement;
  private readonly rstrip: HTMLElement;
  private readonly stripHost: HTMLElement;
  private readonly recipeBtn: HTMLButtonElement;
  private readonly recipeChev: SVGSVGElement;
  private readonly lutBtn: HTMLButtonElement;
  private readonly filmstrip: FilmstripView;
  private readonly filmFilter: EditorFilterBarHandle;
  private readonly rail: HTMLElement;
  private readonly peekBtn: HTMLButtonElement;
  private readonly peekLabel: HTMLElement;
  private readonly peekChev: HTMLElement;
  private readonly railHint: HTMLElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly countEl: HTMLElement;
  private readonly nextBtn: HTMLButtonElement;
  private screen: HTMLElement | null = null;
  private sub: 'recipe' | 'lut' = 'recipe';
  private compact = false;
  private peek = false;
  private pinnedByClick = false;
  private pointerInside = false;
  private suppressHoverUntilLeave = false;
  private openTimer = 0;
  private closeTimer = 0;
  private outsideBound = false;

  constructor(api: AppApi, currentPhotoId: string, hooks: IpadDockHooks) {
    this.root = el('div', 'ipad-dock');
    this.root.dataset.ipadDock = '1';
    this.root.dataset.dockCompact = '0';
    this.root.dataset.dockPeek = '0';

    const bodyId = `gxr-dock-body-${++dockUid}`;
    this.body = el('div', 'ipad-dock-body');
    this.body.id = bodyId;

    this.rstrip = el('div', 'ipad-recipe-strip rstrip');
    this.rstrip.dataset.ipadRecipeStrip = '1';

    const vseg = el('div', 'vseg');
    vseg.setAttribute('role', 'tablist');
    vseg.setAttribute('aria-label', '配方与 LUT');

    this.recipeBtn = button('vseg-btn on', '配方');
    this.recipeBtn.dataset.mode = 'recipe';
    this.recipeBtn.dataset.act = 'recipe-filter';
    this.recipeBtn.setAttribute('role', 'tab');
    this.recipeBtn.setAttribute('aria-selected', 'true');
    this.recipeChev = icon(CHEV_DOWN);
    this.recipeBtn.append(this.recipeChev);
    this.recipeBtn.addEventListener('click', () => {
      if (this.sub === 'recipe') hooks.onRecipeFilter();
      else hooks.onSubChange('recipe');
    });

    this.lutBtn = button('vseg-btn', 'LUT');
    this.lutBtn.dataset.mode = 'lut';
    this.lutBtn.setAttribute('role', 'tab');
    this.lutBtn.setAttribute('aria-selected', 'false');
    this.lutBtn.addEventListener('click', () => {
      if (this.sub !== 'lut') hooks.onSubChange('lut');
    });

    vseg.append(this.recipeBtn, this.lutBtn);
    this.stripHost = el('div', 'ipad-strip-host');
    this.rstrip.append(vseg, this.stripHost);

    this.filmstrip = new FilmstripView(api, currentPhotoId);
    this.filmFilter = createEditorFilterBar(api, () => currentPhotoId, {
      compact: true,
      onChanged: (switchToId) => {
        if (switchToId && switchToId !== currentPhotoId) api.open(switchToId);
        else this.filmstrip.refresh();
      },
    });
    const filmWrap = el('div', 'ipad-filmstrip-wrap');
    filmWrap.append(this.filmFilter.el, this.filmstrip.el());
    this.body.append(this.rstrip, filmWrap);

    this.rail = el('div', 'dock-rail');
    this.rail.dataset.dockRail = '1';

    this.peekBtn = button('dock-rail-toggle', '');
    this.peekBtn.dataset.act = 'dock-peek-toggle';
    this.peekBtn.setAttribute('aria-expanded', 'false');
    this.peekBtn.setAttribute('aria-controls', bodyId);
    this.peekLabel = el('span', 'dock-rail-label', '配方');
    this.peekChev = el('span', 'dock-rail-chev', '▴');
    this.peekChev.setAttribute('aria-hidden', 'true');
    this.peekBtn.append(this.peekLabel, this.peekChev);
    this.peekBtn.addEventListener('click', () => this.onPeekToggleClick());

    this.railHint = el('span', 'dock-rail-hint', '悬停或点击展开');
    this.railHint.setAttribute('aria-hidden', 'true');

    const nav = el('div', 'dock-rail-nav');
    this.prevBtn = button('dock-rail-step', '‹');
    this.prevBtn.dataset.act = 'dock-prev';
    this.prevBtn.setAttribute('aria-label', '上一张');
    this.prevBtn.addEventListener('click', () => hooks.onStep(-1));

    this.countEl = el('span', 'dock-rail-count num', '1 / 1');

    this.nextBtn = button('dock-rail-step', '›');
    this.nextBtn.dataset.act = 'dock-next';
    this.nextBtn.setAttribute('aria-label', '下一张');
    this.nextBtn.addEventListener('click', () => hooks.onStep(1));

    nav.append(this.prevBtn, this.countEl, this.nextBtn);
    this.rail.append(this.peekBtn, this.railHint, nav);

    this.root.append(this.body, this.rail);
    this.bindInteractions();
    this.syncPeekUi();
    liveDock = this;
  }

  el(): HTMLElement {
    return this.root;
  }

  stripHostEl(): HTMLElement {
    return this.stripHost;
  }

  /** 将唯一的「配方墙」入口按钮挂在 .vseg 旁（不挤占 .ipad-strip-host 里的「同上一张」）；传 null 时摘除。 */
  mountWallButton(btn: HTMLButtonElement | null): void {
    const existing = this.rstrip.querySelector<HTMLButtonElement>(':scope > [data-act="recipe-wall"]');
    if (!btn) {
      existing?.remove();
      return;
    }
    if (existing && existing !== btn) existing.remove();
    if (btn.parentElement !== this.rstrip) {
      this.rstrip.insertBefore(btn, this.stripHost);
    }
  }

  setScreen(screen: HTMLElement | null): void {
    this.screen = screen;
    this.syncDataset();
  }

  isCompact(): boolean {
    return this.compact;
  }

  isPeeking(): boolean {
    return this.compact && this.peek;
  }

  /** 切换 36px 紧凑细栏态；切出紧凑态时同时关闭任何展开浮层。返回紧凑态是否发生变化。 */
  setCompact(compact: boolean, attachDataset = true): boolean {
    const changed = this.compact !== compact;
    this.compact = compact;
    if (!compact) {
      this.clearTimers();
      this.peek = false;
      this.pinnedByClick = false;
      this.suppressHoverUntilLeave = false;
      this.syncOutsideListener(false);
    }
    this.syncPeekUi();
    if (attachDataset) this.syncDataset();
    else this.clearScreenDataset();
    return changed;
  }

  /** 显式收起浮层（Esc、切工具、点外部）；返回原本是否处于展开态。 */
  dismissPeek(opts?: { restoreFocus?: boolean; suppressHover?: boolean }): boolean {
    if (!this.compact || !this.peek) return false;
    this.setPeek(false, opts);
    return true;
  }

  syncSub(sub: 'recipe' | 'lut', lutActive: boolean): void {
    this.sub = sub;
    const onRecipe = sub === 'recipe';
    this.recipeBtn.classList.toggle('on', onRecipe);
    this.recipeBtn.setAttribute('aria-selected', onRecipe ? 'true' : 'false');
    this.recipeChev.style.display = onRecipe ? '' : 'none';
    if (onRecipe) this.recipeBtn.dataset.act = 'recipe-filter';
    else delete this.recipeBtn.dataset.act;

    this.lutBtn.classList.toggle('on', !onRecipe);
    this.lutBtn.setAttribute('aria-selected', !onRecipe ? 'true' : 'false');
    this.lutBtn.classList.toggle('dot', lutActive);
  }

  syncRail(label: string, step: DockPhotoStep): void {
    if (this.peekLabel.textContent !== label) this.peekLabel.textContent = label;
    const countText = step.count > 0 ? `${step.pos} / ${step.count}` : '0 / 0';
    if (this.countEl.textContent !== countText) this.countEl.textContent = countText;
    this.prevBtn.disabled = !step.hasPrev;
    this.nextBtn.disabled = !step.hasNext;
  }

  /** iPad 版式才画胶片条；手机上这一块整个隐藏，也不建缩略图。 */
  setActive(on: boolean): void {
    this.filmstrip.setActive(on);
    if (!on) this.setCompact(false, false);
  }

  /** 原地同步胶片条上的「已导出」角标。 */
  syncExported(ids?: readonly string[]): void {
    this.filmstrip.syncExported(ids);
  }

  /** 原地更新胶片条单张格子的成片缩略图。 */
  syncThumb(id: string): void {
    this.filmstrip.syncThumb(id);
  }

  destroy(): void {
    this.clearTimers();
    this.syncOutsideListener(false);
    this.root.removeEventListener('pointerenter', this.onPointerEnter);
    this.root.removeEventListener('pointerleave', this.onPointerLeave);
    this.root.removeEventListener('focusout', this.onFocusOut);
    this.clearScreenDataset();
    this.filmFilter.destroy();
    this.filmstrip.destroy();
    if (liveDock === this) liveDock = null;
  }

  private bindInteractions(): void {
    this.root.addEventListener('pointerenter', this.onPointerEnter);
    this.root.addEventListener('pointerleave', this.onPointerLeave);
    this.root.addEventListener('focusout', this.onFocusOut);
  }

  private readonly onPointerEnter = (ev: PointerEvent): void => {
    if (ev.pointerType === 'touch') return;
    this.pointerInside = true;
    this.clearCloseTimer();
    if (!this.compact || this.peek || this.suppressHoverUntilLeave || !canHoverPeek()) return;
    this.clearOpenTimer();
    this.openTimer = window.setTimeout(() => {
      this.openTimer = 0;
      if (!this.compact || this.peek || !this.pointerInside || this.suppressHoverUntilLeave || !canHoverPeek()) return;
      this.pinnedByClick = false;
      this.setPeek(true);
    }, PEEK_OPEN_MS);
  };

  private readonly onPointerLeave = (ev: PointerEvent): void => {
    if (ev.pointerType === 'touch') return;
    this.pointerInside = false;
    this.suppressHoverUntilLeave = false;
    this.clearOpenTimer();
    if (!this.compact || !this.peek || this.pinnedByClick || !canHoverPeek()) return;
    this.scheduleHoverClose();
  };

  private readonly onFocusOut = (ev: FocusEvent): void => {
    if (!this.compact || !this.peek) return;
    const next = ev.relatedTarget;
    if (!(next instanceof Node) || this.root.contains(next)) return;
    if (this.pointerInside || hasOpenPopupOrSheet()) return;
    this.setPeek(false);
  };

  private readonly onDocumentPointerDown = (ev: PointerEvent): void => {
    if (!this.compact || !this.peek) return;
    const target = ev.target;
    if (target instanceof Node && this.root.contains(target)) return;
    if (hasOpenPopupOrSheet()) return;
    const onStage = target instanceof Element && Boolean(target.closest('.stage'));
    this.setPeek(false);
    if (onStage) {
      // 在 document 捕获阶段阻断发往舞台的 pointerdown（window 捕获已由 keys.ts 记账），避免裁剪平移/手柄拖拽与舞台缩放误触发。
      ev.stopPropagation();
    }
  };

  private onPeekToggleClick(): void {
    if (!this.compact) return;
    this.clearTimers();
    if (this.peek) {
      this.setPeek(false, { suppressHover: this.pointerInside });
    } else {
      this.pinnedByClick = true;
      this.suppressHoverUntilLeave = false;
      this.setPeek(true);
    }
  }

  private scheduleHoverClose(): void {
    this.clearCloseTimer();
    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = 0;
      if (!this.compact || !this.peek || this.pinnedByClick || this.pointerInside) return;
      if (this.hasFocusWithin() || hasOpenPopupOrSheet()) return;
      this.setPeek(false);
    }, PEEK_CLOSE_MS);
  }

  private hasFocusWithin(): boolean {
    try {
      if (this.root.matches(':focus-within')) return true;
    } catch {
      /* ignore */
    }
    const active = document.activeElement;
    return active instanceof Node && this.root.contains(active);
  }

  private setPeek(next: boolean, opts?: { restoreFocus?: boolean; suppressHover?: boolean }): void {
    const wasPeek = this.peek;
    this.clearTimers();
    this.peek = this.compact && next;
    if (!this.peek) {
      this.pinnedByClick = false;
      if (opts?.suppressHover && this.pointerInside) this.suppressHoverUntilLeave = true;
    }
    if (wasPeek && !this.peek && opts?.restoreFocus) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && this.body.contains(active)) {
        this.peekBtn.focus({ preventScroll: true });
      }
    }
    this.syncOutsideListener(this.peek);
    this.syncPeekUi();
    this.syncDataset();
    if (this.peek && !wasPeek) this.filmstrip.centerActive();
  }

  private syncPeekUi(): void {
    const expanded = this.compact && this.peek;
    this.peekBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    this.peekChev.textContent = expanded ? '▾' : '▴';
    if (isComputer()) {
      this.peekBtn.title = expanded ? '点击收起配方条与照片条' : '悬停或点击展开配方条与照片条';
    } else {
      this.peekBtn.removeAttribute('title');
    }
  }

  private syncDataset(): void {
    const compactVal = this.compact ? '1' : '0';
    const peekVal = this.compact && this.peek ? '1' : '0';
    this.root.dataset.dockCompact = compactVal;
    this.root.dataset.dockPeek = peekVal;
    if (this.screen) {
      this.screen.dataset.dockCompact = compactVal;
      this.screen.dataset.dockPeek = peekVal;
    }
  }

  private clearScreenDataset(): void {
    if (!this.screen) return;
    delete this.screen.dataset.dockCompact;
    delete this.screen.dataset.dockPeek;
  }

  private syncOutsideListener(on: boolean): void {
    if (on === this.outsideBound) return;
    this.outsideBound = on;
    if (on) document.addEventListener('pointerdown', this.onDocumentPointerDown, true);
    else document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
  }

  private clearOpenTimer(): void {
    if (this.openTimer) {
      window.clearTimeout(this.openTimer);
      this.openTimer = 0;
    }
  }

  private clearCloseTimer(): void {
    if (this.closeTimer) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = 0;
    }
  }

  private clearTimers(): void {
    this.clearOpenTimer();
    this.clearCloseTimer();
  }
}
