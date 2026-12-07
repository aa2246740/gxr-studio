// 舞台与网格共用的上下文菜单原语（popover="auto" + 视口夹紧 + 方向键导航 + macOS pointerup 延迟打开）。

import { clampMenuPosition } from '../lib/same_as_prev';
import { isComputer } from '../lib/save_mode';
import { button, el } from './dom';
import { sheetOpen } from './keys';
import { registerSheet } from './sheet_lifecycle';
import './context_menu.css';

export interface ContextMenuItem {
  kind: 'item';
  act: string;
  label: string;
  kbd?: string;
  disabled: boolean;
  active?: boolean;
  run(): void;
}

export type ContextMenuRow = ContextMenuItem | { kind: 'sep' };

export function isMacPlatform(): boolean {
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
}

export function isPopoverOpen(node: HTMLElement): boolean {
  try {
    return node.matches(':popover-open') || node.dataset.open === '1';
  } catch {
    return node.dataset.open === '1';
  }
}

/**
 * 电脑端始终允许右键菜单；iPad 布局在外接鼠标/触控板右键（pointerType === 'mouse'）时放行；
 * 手机触屏布局维持拦截，避免与原生行为和既有手机测试冲突（手机网格改用长按动作表）。
 */
export function allowMouseContextMenu(shell: HTMLElement, lastPointerType: string | null): boolean {
  if (isComputer()) return true;
  const layout = shell.dataset.layout ?? '';
  return layout.startsWith('ipad') && lastPointerType === 'mouse';
}

export interface ContextMenuOpenOptions {
  rows: readonly ContextMenuRow[];
  clientX: number;
  clientY: number;
  ariaLabel: string;
  datasetAttr: 'stageMenu' | 'gridMenu';
}

export class ContextMenuHost {
  private readonly shell: HTMLElement;
  private menu: HTMLElement | null = null;
  private items: HTMLButtonElement[] = [];
  private priorFocus: HTMLElement | null = null;
  private unregisterSheet: (() => void) | null = null;
  private fallbackOutsideBound = false;

  constructor(shell: HTMLElement) {
    this.shell = shell;
  }

  isOpen(): boolean {
    return Boolean(this.menu && isPopoverOpen(this.menu));
  }

  open(opts: ContextMenuOpenOptions): void {
    this.close(false);
    const active = document.activeElement;
    this.priorFocus = active instanceof HTMLElement && active !== document.body && active.isConnected ? active : null;

    const menu = el('div', 'stage-ctx-menu');
    menu.dataset[opts.datasetAttr] = '1';
    menu.setAttribute('popover', 'auto');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', opts.ariaLabel);
    menu.tabIndex = -1;

    const itemNodes: HTMLButtonElement[] = [];
    for (const row of opts.rows) {
      if (row.kind === 'sep') {
        const sep = document.createElement('hr');
        sep.className = 'stage-menu-sep';
        menu.append(sep);
        continue;
      }
      const btn = button('stage-menu-item', '');
      btn.dataset.act = row.act;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = row.disabled;
      if (row.active) btn.dataset.active = '1';
      btn.append(el('span', 'stage-menu-lab', row.label));
      if (row.kbd) {
        const kbd = document.createElement('kbd');
        kbd.className = 'stage-menu-kbd';
        kbd.setAttribute('aria-hidden', 'true');
        kbd.textContent = row.kbd;
        btn.append(kbd);
      }
      btn.addEventListener('pointermove', () => {
        if (!btn.disabled && document.activeElement !== btn) btn.focus({ preventScroll: true });
      });
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (btn.disabled) return;
        this.close(false);
        row.run();
      });
      menu.append(btn);
      itemNodes.push(btn);
    }

    menu.addEventListener('keydown', this.onMenuKeyDown);
    menu.addEventListener('toggle', (ev) => {
      if ((ev as ToggleEvent).newState === 'closed' && this.menu === menu) {
        this.close(true);
      }
    });

    this.menu = menu;
    this.items = itemNodes;
    // 切照片或切屏时自动关闭；Esc 由原生 popover 独自收起，不退出编辑器或选择模式。
    this.unregisterSheet = registerSheet(this.shell, () => this.close(false), { escCancels: false });
    this.shell.append(menu);

    const pop = menu as HTMLElement & { showPopover?: () => void };
    if (typeof pop.showPopover === 'function') {
      try {
        pop.showPopover();
      } catch {
        menu.dataset.open = '1';
        this.setFallbackListeners(true);
      }
    } else {
      menu.dataset.open = '1';
      this.setFallbackListeners(true);
    }

    this.placeAt(menu, opts.clientX, opts.clientY);
    window.addEventListener('resize', this.onWindowResize);

    const firstEnabled = this.enabledItems()[0];
    if (firstEnabled) firstEnabled.focus({ preventScroll: true });
    else menu.focus({ preventScroll: true });
  }

  close(restoreFocus = false): void {
    const node = this.menu;
    if (!node) return;
    const activeNow = document.activeElement;
    const shouldRestore =
      restoreFocus && (!activeNow || activeNow === document.body || node.contains(activeNow));
    this.menu = null;
    this.items = [];
    const unreg = this.unregisterSheet;
    this.unregisterSheet = null;
    unreg?.();
    this.setFallbackListeners(false);
    window.removeEventListener('resize', this.onWindowResize);
    delete node.dataset.open;
    const pop = node as HTMLElement & { hidePopover?: () => void };
    if (typeof pop.hidePopover === 'function') {
      try {
        if (node.matches(':popover-open')) pop.hidePopover();
      } catch {
        /* 忽略已关闭状态。 */
      }
    }
    node.remove();
    const target = this.priorFocus;
    this.priorFocus = null;
    if (shouldRestore && target && target.isConnected && !sheetOpen()) {
      target.focus({ preventScroll: true });
    }
  }

  private placeAt(menu: HTMLElement, x: number, y: number): void {
    const rect = menu.getBoundingClientRect();
    const w = rect.width || 200;
    const h = rect.height || 236;
    const pos = clampMenuPosition(x, y, w, h, window.innerWidth, window.innerHeight, 8);
    menu.style.left = `${pos.left}px`;
    menu.style.top = `${pos.top}px`;
  }

  private enabledItems(): HTMLButtonElement[] {
    return this.items.filter((btn) => !btn.disabled);
  }

  private readonly onMenuKeyDown = (ev: KeyboardEvent): void => {
    const menu = this.menu;
    if (!menu || !isPopoverOpen(menu)) return;
    const key = ev.key;
    if (key === 'Escape') {
      if (menu.dataset.open === '1') {
        ev.preventDefault();
        ev.stopPropagation();
        this.close(true);
      }
      return;
    }
    if (key === 'Tab') {
      ev.preventDefault();
      this.close(true);
      return;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      ev.preventDefault();
      return;
    }
    const enabled = this.enabledItems();
    if (!enabled.length) return;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      ev.preventDefault();
      const cur = enabled.indexOf(document.activeElement as HTMLButtonElement);
      const next =
        cur < 0
          ? key === 'ArrowUp'
            ? enabled.length - 1
            : 0
          : (cur + (key === 'ArrowUp' ? -1 : 1) + enabled.length) % enabled.length;
      enabled[next].focus({ preventScroll: true });
    } else if (key === 'Home') {
      ev.preventDefault();
      enabled[0].focus({ preventScroll: true });
    } else if (key === 'End') {
      ev.preventDefault();
      enabled[enabled.length - 1].focus({ preventScroll: true });
    } else if (key === 'Enter' || key === ' ') {
      const cur = document.activeElement;
      if (cur instanceof HTMLButtonElement && enabled.includes(cur)) {
        ev.preventDefault();
        cur.click();
      }
    }
  };

  private readonly onWindowResize = (): void => {
    this.close(false);
  };

  private setFallbackListeners(on: boolean): void {
    if (on === this.fallbackOutsideBound) return;
    this.fallbackOutsideBound = on;
    if (on) document.addEventListener('pointerdown', this.onFallbackOutside, true);
    else document.removeEventListener('pointerdown', this.onFallbackOutside, true);
  }

  private readonly onFallbackOutside = (ev: PointerEvent): void => {
    if (!this.menu) return;
    if (ev.target instanceof Node && this.menu.contains(ev.target)) return;
    this.close(false);
  };
}

/**
 * macOS 上 contextmenu 先于 pointerup 触发：若当下立刻 showPopover()，紧跟的 pointerup 会把
 * popover="auto" 立即 light-dismiss。这里统一延迟到松手后的下一个宏任务再打开。
 */
export class RightClickDefer<T> {
  private down = false;
  private pointerId: number | null = null;
  private pending: T | null = null;
  private timer = 0;
  private readonly onReady: (payload: T) => void;

  constructor(onReady: (payload: T) => void) {
    this.onReady = onReady;
    window.addEventListener('pointerup', this.onUp, true);
    window.addEventListener('pointercancel', this.onCancel, true);
    window.addEventListener('blur', this.onCancel);
  }

  notePointerDown(ev: PointerEvent): void {
    if (ev.button === 2 || (ev.button === 0 && ev.ctrlKey && isMacPlatform())) {
      this.down = true;
      this.pointerId = ev.pointerId;
      this.pending = null;
    }
  }

  /** 若右键仍在按住则返回 true（已暂存，等 pointerup 后回调）；否则返回 false（可立即打开）。 */
  deferIfHeld(payload: T): boolean {
    if (!this.down) return false;
    this.pending = payload;
    return true;
  }

  clear(): void {
    this.down = false;
    this.pointerId = null;
    this.pending = null;
    if (this.timer) {
      window.clearTimeout(this.timer);
      this.timer = 0;
    }
  }

  destroy(): void {
    this.clear();
    window.removeEventListener('pointerup', this.onUp, true);
    window.removeEventListener('pointercancel', this.onCancel, true);
    window.removeEventListener('blur', this.onCancel);
  }

  private readonly onUp = (ev: PointerEvent): void => {
    if (!this.down && this.pending === null) return;
    if (this.pointerId !== null && ev.pointerId !== this.pointerId && ev.button !== 2) return;
    const payload = this.pending;
    this.down = false;
    this.pointerId = null;
    this.pending = null;
    if (payload === null) return;
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      this.onReady(payload);
    }, 0);
  };

  private readonly onCancel = (): void => {
    this.clear();
  };
}
