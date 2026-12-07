// 应用生命周期辅助：单槽位浏览器历史返回、进后台内存收缩、以及开机异常重载提示状态。

import { clearSessionCrumb, consumeUnexpectedReloadNote, saveSessionCrumb } from '../lib/session_note';

let reloadNote: string | null = null;
let reloadConsumed = false;

export function initReloadNote(): void {
  if (reloadConsumed) return;
  reloadConsumed = true;
  reloadNote = consumeUnexpectedReloadNote();
}

export function getReloadNote(): string | null {
  return reloadNote;
}

export function syncSessionState(photoCount: number, exporting: boolean): void {
  if (photoCount > 0) reloadNote = null;
  saveSessionCrumb(photoCount, exporting);
}

export function markExplicitClear(): void {
  reloadNote = null;
  clearSessionCrumb();
}

/**
 * 单槽位浏览器历史栈：
 * - 从网格进编辑器时最多压 1 条记录，浏览器返回键/侧滑手势直接回到网格，不离开应用。
 * - 应用内点「‹ 照片」或 Esc 时把该槽位改成网格守卫态，下次再进编辑器原地 replaceState 复用，
 *   避免异步 history.back() 竞态，也避免历史栈随开关照片无限增长。
 */
export class ScreenHistory {
  private seq = 0;
  private activeEditorToken: number | null = null;
  private hasSpareSlot = false;
  private readonly onPop: (ev: PopStateEvent) => void;

  constructor(
    private readonly hooks: {
      screen(): 'start' | 'grid' | 'editor';
      hasPhotos(): boolean;
      backToGrid(): void;
      onGridGuardPop(): void;
    },
  ) {
    this.onPop = (ev) => this.handlePop(ev);
    window.addEventListener('popstate', this.onPop);
  }

  enterEditor(): void {
    const token = ++this.seq;
    const state = { gxrEditor: token };
    try {
      if (this.activeEditorToken !== null || this.hasSpareSlot) {
        window.history.replaceState(state, '');
      } else {
        window.history.pushState(state, '');
      }
      this.activeEditorToken = token;
      this.hasSpareSlot = false;
    } catch {
      this.activeEditorToken = null;
    }
  }

  leaveToGrid(): void {
    if (this.activeEditorToken === null) return;
    this.activeEditorToken = null;
    this.hasSpareSlot = true;
    try {
      window.history.replaceState({ gxrGridGuard: true }, '');
    } catch {
      this.hasSpareSlot = false;
    }
  }

  leaveToStart(): void {
    this.activeEditorToken = null;
    if (!this.hasSpareSlot) return;
    try {
      window.history.replaceState(null, '');
    } catch {
      /* 忽略沙箱环境限制 */
    }
  }

  private handlePop(ev: PopStateEvent): void {
    const st = ev.state as { gxrEditor?: number; gxrGridGuard?: boolean } | null;
    if (this.hooks.screen() === 'editor' && this.activeEditorToken !== null) {
      if (st?.gxrEditor !== this.activeEditorToken) {
        this.activeEditorToken = null;
        this.hasSpareSlot = false;
        this.hooks.backToGrid();
      }
      return;
    }
    if (this.hooks.screen() === 'grid') {
      if (st && (typeof st.gxrEditor === 'number' || st.gxrGridGuard)) {
        // 用户按了浏览器前进键回到旧槽位：留在网格并复用该槽位。
        this.hasSpareSlot = true;
        try {
          window.history.replaceState({ gxrGridGuard: true }, '');
        } catch {
          /* 忽略 */
        }
        return;
      }
      if (this.hasSpareSlot) {
        this.hasSpareSlot = false;
        if (this.hooks.hasPhotos()) this.hooks.onGridGuardPop();
      }
    }
  }

  destroy(): void {
    window.removeEventListener('popstate', this.onPop);
  }
}

export function installVisibilityTrim(onHidden: () => void): () => void {
  const onVis = (): void => {
    if (document.visibilityState === 'hidden') onHidden();
  };
  const onPageHide = (): void => {
    onHidden();
  };
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pagehide', onPageHide);
  return () => {
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('pagehide', onPageHide);
  };
}
