// 电脑与 iPad 外接鼠标的舞台右键上下文菜单（复用 context_menu.ts 公共原语 + 原图预览安全自动释放）。
// 手机触屏布局维持拦截，保留现有顶栏 ⋯ 可见按钮作为对称入口。

import {
  allowMouseContextMenu,
  ContextMenuHost,
  isMacPlatform,
  RightClickDefer,
  type ContextMenuRow,
} from './context_menu';
import { inTextField, sheetOpen } from './keys';
import { stageCullMenuRows } from './stage_dock';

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

export class StageContextMenu {
  private readonly hooks: StageContextMenuHooks;
  private readonly menu: ContextMenuHost;
  private readonly defer: RightClickDefer<{ x: number; y: number }>;
  private lastPointerType: string | null = null;
  private compareArmed = false;
  private destroyed = false;

  constructor(hooks: StageContextMenuHooks) {
    this.hooks = hooks;
    this.menu = new ContextMenuHost(hooks.shell);
    this.defer = new RightClickDefer((coords) => {
      if (this.destroyed || sheetOpen() || this.hooks.isDragging()) return;
      this.openAt(coords.x, coords.y);
    });
    hooks.stage.addEventListener('pointerdown', this.onStagePointerDown);
    hooks.stage.addEventListener('contextmenu', this.onContextMenu);
  }

  /** 切工具、失焦、点击或销毁时立刻释放菜单触发的原图锁定态，绝不卡住。 */
  releaseCompare(): void {
    this.disarmCompareAutoRelease();
    this.hooks.setCompareLatched(false);
  }

  close(restoreFocus = false): void {
    this.menu.close(restoreFocus);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.defer.destroy();
    this.hooks.stage.removeEventListener('pointerdown', this.onStagePointerDown);
    this.hooks.stage.removeEventListener('contextmenu', this.onContextMenu);
    this.menu.close(false);
    this.releaseCompare();
  }

  private readonly onStagePointerDown = (ev: PointerEvent): void => {
    if (this.destroyed) return;
    this.lastPointerType = ev.pointerType || null;
    if (!allowMouseContextMenu(this.hooks.shell, this.lastPointerType)) return;
    this.defer.notePointerDown(ev);
  };

  private readonly onContextMenu = (ev: MouseEvent): void => {
    if (this.destroyed || !allowMouseContextMenu(this.hooks.shell, this.lastPointerType)) return;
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
    if (this.defer.deferIfHeld({ x, y })) return;
    this.openAt(x, y);
  };

  private openAt(clientX: number, clientY: number): void {
    const mod = isMacPlatform() ? '⌘' : 'Ctrl+';
    const comparing = this.hooks.isCompareHolding();
    const rows: ContextMenuRow[] = [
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
      ...stageCullMenuRows(),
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
    this.menu.open({
      rows,
      clientX,
      clientY,
      ariaLabel: '照片操作',
      datasetAttr: 'stageMenu',
    });
  }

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
    if (this.menu.isOpen()) return;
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
