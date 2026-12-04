// 电脑端舞台右键上下文菜单（popover="auto" + 视口坐标夹紧 + 完整方向键导航 + 原图预览安全自动释放）。
// 仅在电脑精细指针（isComputer()）下启用；触屏设备零干扰，保留现有顶栏 ⋯ 可见按钮作为对称入口。

import { clampMenuPosition } from '../lib/same_as_prev';
import { isComputer } from '../lib/save_mode';
import { button, el } from './dom';
import { inTextField, sheetOpen } from './keys';
import { registerSheet } from './sheet_lifecycle';

export interface StageContextMenuHooks {
  shell: HTMLElement;
  stage: HTMLElement;
  isCropActive(): boolean;
  isDragging(): boolean;
  canCopy(): boolean;
  canPaste(): boolean;
  canApplyGroup(): boolean;
  onCopy(): void;
  onPaste(): void;
  onApplyGroup(): void;
  isCompareHolding(): boolean;
  setCompareLatched(on: boolean): void;
  onExport(): void;
  onPhotoInfo(): void;
}

interface MenuEntry {
  kind: 'item';
  act: string;
  label: string;
  kbd?: string;
  disabled: boolean;
  active?: boolean;
  run(): void;
}

type MenuRow = MenuEntry | { kind: 'sep' };

function isMacPlatform(): boolean {
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
}

function isPopoverOpen(node: HTMLElement): boolean {
  try {
    return node.matches(':popover-open') || node.dataset.open === '1';
  } catch {
    return node.dataset.open === '1';
  }
}

export class StageContextMenu {
  private readonly hooks: StageContextMenuHooks;
  private menu: HTMLElement | null = null;
  private items: HTMLButtonElement[] = [];
  private priorFocus: HTMLElement | null = null;
  private unregisterSheet: (() => void) | null = null;
  private fallbackOutsideBound = false;
  private compareArmed = false;
  private rightDown = false;
  private rightPointerId: number | null = null;
  private pendingCoords: { x: number; y: number } | null = null;
  private pendingTimer = 0;
  private destroyed = false;

  constructor(hooks: StageContextMenuHooks) {
    this.hooks = hooks;
    hooks.stage.addEventListener('pointerdown', this.onStagePointerDown);
    hooks.stage.addEventListener('contextmenu', this.onContextMenu);
    window.addEventListener('pointerup', this.onWindowPointerUp, true);
    window.addEventListener('pointercancel', this.onWindowPointerCancel, true);
    window.addEventListener('blur', this.onWindowPointerCancel);
  }

  /** 切工具、失焦、点击或销毁时立刻释放菜单触发的原图锁定态，绝不卡住。 */
  releaseCompare(): void {
    this.disarmCompareAutoRelease();
    this.hooks.setCompareLatched(false);
  }

  close(restoreFocus = false): void {
    const node = this.menu;
    if (!node) return;
    const activeNow = document.activeElement;
    const shouldRestore =
      restoreFocus &&
      (!activeNow || activeNow === document.body || node.contains(activeNow));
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

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearPendingOpen();
    this.hooks.stage.removeEventListener('pointerdown', this.onStagePointerDown);
    this.hooks.stage.removeEventListener('contextmenu', this.onContextMenu);
    window.removeEventListener('pointerup', this.onWindowPointerUp, true);
    window.removeEventListener('pointercancel', this.onWindowPointerCancel, true);
    window.removeEventListener('blur', this.onWindowPointerCancel);
    this.close(false);
    this.releaseCompare();
  }

  private clearPendingOpen(): void {
    this.rightDown = false;
    this.rightPointerId = null;
    this.pendingCoords = null;
    if (this.pendingTimer) {
      window.clearTimeout(this.pendingTimer);
      this.pendingTimer = 0;
    }
  }

  private readonly onStagePointerDown = (ev: PointerEvent): void => {
    if (this.destroyed || !isComputer()) return;
    if (ev.button === 2 || (ev.button === 0 && ev.ctrlKey && isMacPlatform())) {
      this.rightDown = true;
      this.rightPointerId = ev.pointerId;
      this.pendingCoords = null;
    }
  };

  private readonly onWindowPointerUp = (ev: PointerEvent): void => {
    if (!this.rightDown && !this.pendingCoords) return;
    if (this.rightPointerId !== null && ev.pointerId !== this.rightPointerId && ev.button !== 2) return;
    const coords = this.pendingCoords;
    this.rightDown = false;
    this.rightPointerId = null;
    this.pendingCoords = null;
    if (!coords || this.destroyed) return;
    // 延后到下一个宏任务打开：确保当前 pointerup 触发的 popover="auto" light-dismiss 默认动作已全部结束。
    if (this.pendingTimer) window.clearTimeout(this.pendingTimer);
    this.pendingTimer = window.setTimeout(() => {
      this.pendingTimer = 0;
      if (this.destroyed || sheetOpen() || this.hooks.isDragging()) return;
      this.openAt(coords.x, coords.y);
    }, 0);
  };

  private readonly onWindowPointerCancel = (): void => {
    this.clearPendingOpen();
  };

  private readonly onContextMenu = (ev: MouseEvent): void => {
    if (this.destroyed || !isComputer()) return;
    if (sheetOpen() || this.hooks.isDragging() || inTextField(ev.target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    let x = ev.clientX;
    let y = ev.clientY;
    if (x === 0 && y === 0) {
      const r = this.hooks.stage.getBoundingClientRect();
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    }
    if (this.rightDown) {
      // macOS 上 contextmenu 先于 pointerup 触发：先记下坐标，等松手后打开，避免被本次 pointerup 立刻 light-dismiss。
      this.pendingCoords = { x, y };
      return;
    }
    this.openAt(x, y);
  };

  private openAt(clientX: number, clientY: number): void {
    this.close(false);
    const active = document.activeElement;
    this.priorFocus = active instanceof HTMLElement && active !== document.body && active.isConnected ? active : null;

    const mod = isMacPlatform() ? '⌘' : 'Ctrl+';
    const comparing = this.hooks.isCompareHolding();
    const rows: MenuRow[] = [
      {
        kind: 'item',
        act: 'stage-menu-copy',
        label: '复制调整',
        kbd: `${mod}C`,
        disabled: !this.hooks.canCopy(),
        run: () => {
          this.releaseCompare();
          this.hooks.onCopy();
        },
      },
      {
        kind: 'item',
        act: 'stage-menu-paste',
        label: '粘贴调整',
        kbd: `${mod}V`,
        disabled: !this.hooks.canPaste(),
        run: () => {
          this.releaseCompare();
          this.hooks.onPaste();
        },
      },
      {
        kind: 'item',
        act: 'stage-menu-apply-group',
        label: '套用到这一组…',
        disabled: !this.hooks.canApplyGroup(),
        run: () => {
          this.releaseCompare();
          this.hooks.onApplyGroup();
        },
      },
      { kind: 'sep' },
      {
        kind: 'item',
        act: 'stage-menu-compare',
        label: '看原图',
        kbd: '\\',
        disabled: this.hooks.isCropActive(),
        active: comparing,
        run: () => this.toggleCompare(),
      },
      {
        kind: 'item',
        act: 'stage-menu-export',
        label: '导出这张',
        disabled: false,
        run: () => {
          this.releaseCompare();
          this.hooks.onExport();
        },
      },
      {
        kind: 'item',
        act: 'stage-menu-info',
        label: '照片信息',
        disabled: false,
        run: () => {
          this.releaseCompare();
          this.hooks.onPhotoInfo();
        },
      },
    ];

    const menu = el('div', 'stage-ctx-menu');
    menu.dataset.stageMenu = '1';
    menu.setAttribute('popover', 'auto');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '照片操作');
    menu.tabIndex = -1;

    const itemNodes: HTMLButtonElement[] = [];
    for (const row of rows) {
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
    // 切照片、退回网格时自动关闭；Esc 由原生 popover 独自收起，不退出编辑器。
    this.unregisterSheet = registerSheet(this.hooks.shell, () => this.close(false), { escCancels: false });
    this.hooks.shell.append(menu);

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

    this.placeAt(menu, clientX, clientY);
    window.addEventListener('resize', this.onWindowResize);

    const firstEnabled = this.enabledItems()[0];
    if (firstEnabled) firstEnabled.focus({ preventScroll: true });
    else menu.focus({ preventScroll: true });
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

  private toggleCompare(): void {
    if (this.hooks.isCropActive()) return;
    if (this.hooks.isCompareHolding()) {
      this.releaseCompare();
      return;
    }
    this.hooks.setCompareLatched(true);
    queueMicrotask(() => {
      if (!this.destroyed && this.hooks.isCompareHolding()) this.armCompareAutoRelease();
    });
  }

  private armCompareAutoRelease(): void {
    if (this.compareArmed) return;
    this.compareArmed = true;
    window.addEventListener('pointerdown', this.onComparePointerRelease, true);
    window.addEventListener('keydown', this.onCompareKeyRelease, true);
    window.addEventListener('blur', this.onCompareBlurRelease);
    document.addEventListener('visibilitychange', this.onCompareVisibilityRelease);
  }

  private disarmCompareAutoRelease(): void {
    if (!this.compareArmed) return;
    this.compareArmed = false;
    window.removeEventListener('pointerdown', this.onComparePointerRelease, true);
    window.removeEventListener('keydown', this.onCompareKeyRelease, true);
    window.removeEventListener('blur', this.onCompareBlurRelease);
    document.removeEventListener('visibilitychange', this.onCompareVisibilityRelease);
  }

  private readonly onComparePointerRelease = (ev: PointerEvent): void => {
    // 右键再次打开菜单时交由菜单里的「看原图」或其它动作处理；左键/中键点任何位置立即退出原图预览。
    if (ev.button === 2) return;
    this.releaseCompare();
  };

  private readonly onCompareKeyRelease = (ev: KeyboardEvent): void => {
    if (this.menu && isPopoverOpen(this.menu)) return;
    if (ev.key === 'Escape') ev.preventDefault();
    this.releaseCompare();
  };

  private readonly onCompareBlurRelease = (): void => {
    this.releaseCompare();
  };

  private readonly onCompareVisibilityRelease = (): void => {
    if (document.hidden) this.releaseCompare();
  };
}
