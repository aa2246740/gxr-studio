// 照片舞台右下角的可见按住对比按钮（◐）：按住切换原图预览，松开/取消/失焦自动还原，绝不触发舞台单击收起或平移。

import { isComputer } from '../lib/save_mode';
import { button, el } from './dom';

const SVG_NS = 'http://www.w3.org/2000/svg';
const EDGE_GAP = 12;
const HIST_GAP = 8;

function compareGlyph(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ico compare-ico');
  svg.setAttribute('aria-hidden', 'true');
  const ring = document.createElementNS(SVG_NS, 'circle');
  ring.setAttribute('cx', '12');
  ring.setAttribute('cy', '12');
  ring.setAttribute('r', '8.5');
  ring.setAttribute('fill', 'none');
  ring.setAttribute('stroke', 'currentColor');
  ring.setAttribute('stroke-width', '1.75');
  const half = document.createElementNS(SVG_NS, 'path');
  half.setAttribute('d', 'M12 3.5a8.5 8.5 0 0 0 0 17z');
  half.setAttribute('fill', 'currentColor');
  half.setAttribute('stroke', 'none');
  svg.append(ring, half);
  return svg;
}

export interface CompareButtonHooks {
  onHold(on: boolean): void;
}

export class CompareButton {
  private readonly btn: HTMLButtonElement;
  private readonly hooks: CompareButtonHooks;
  private activePointerId: number | null = null;
  private keyHeld = false;
  private stageHeld = false;
  private latchedHold = false;
  private combinedHolding = false;
  private destroyed = false;

  constructor(hooks: CompareButtonHooks) {
    this.hooks = hooks;
    const btn = button('compare-hold', '');
    btn.dataset.act = 'compare-hold';
    btn.setAttribute('aria-label', '按住看原图');
    btn.setAttribute('aria-pressed', 'false');
    if (isComputer()) btn.title = '按住看原图（\\）';
    const dot = el('span', 'compare-dot');
    dot.setAttribute('aria-hidden', 'true');
    dot.append(compareGlyph());
    btn.append(dot);
    this.btn = btn;
    this.bind();
  }

  el(): HTMLButtonElement {
    return this.btn;
  }

  /** 裁剪模式或拖动滑块期间隐藏对比按钮，若正按住则先安全释放。 */
  setHidden(hidden: boolean): void {
    if (hidden) this.releaseAll();
    this.btn.hidden = hidden;
  }

  /** 避让手机浮窗直方图：默认贴右下角；若与可见的 `.hist-float` 区域相交则自动移至其上方或左侧。 */
  position(stage: HTMLElement | null, histFloat: HTMLElement | null): void {
    this.btn.style.removeProperty('right');
    this.btn.style.removeProperty('bottom');
    if (this.btn.closest('.stage-dock')) return;
    if (this.btn.hidden || !stage || !histFloat || histFloat.hidden || !histFloat.classList.contains('hist-float')) {
      return;
    }
    const sRect = stage.getBoundingClientRect();
    const hRect = histFloat.getBoundingClientRect();
    if (sRect.width <= 0 || sRect.height <= 0 || hRect.width <= 0 || hRect.height <= 0) return;

    const bRect = this.btn.getBoundingClientRect();
    const bw = bRect.width > 0 ? bRect.width : 44;
    const bh = bRect.height > 0 ? bRect.height : 44;
    const defRight = sRect.right - EDGE_GAP;
    const defLeft = defRight - bw;
    const defBottom = sRect.bottom - EDGE_GAP;
    const defTop = defBottom - bh;

    const overlaps =
      defLeft < hRect.right + HIST_GAP &&
      defRight > hRect.left - HIST_GAP &&
      defTop < hRect.bottom + HIST_GAP &&
      defBottom > hRect.top - HIST_GAP;
    if (!overlaps) return;

    const aboveBottom = Math.round(sRect.bottom - hRect.top + HIST_GAP);
    if (aboveBottom + bh <= sRect.height - EDGE_GAP) {
      this.btn.style.bottom = `${aboveBottom}px`;
      return;
    }
    const leftOfHistRight = Math.round(sRect.right - hRect.left + HIST_GAP);
    if (leftOfHistRight + bw <= sRect.width - EDGE_GAP) {
      this.btn.style.right = `${leftOfHistRight}px`;
      const alignBottom = Math.max(EDGE_GAP, Math.min(Math.round(sRect.height - bh - EDGE_GAP), Math.round(sRect.bottom - hRect.bottom)));
      this.btn.style.bottom = `${alignBottom}px`;
    }
  }

  /** 舞台长按或 \\ 键改变原图态时汇总到这里，和按钮自身按住互不踩踏。 */
  setStageHold(on: boolean): void {
    if (this.stageHeld === on) return;
    this.stageHeld = on;
    this.syncCombined();
  }

  /** 右键菜单「看原图」切换的锁定原图态：失焦、隐藏、销毁或自动释放监听都会安全清零。 */
  setLatchedHold(on: boolean): void {
    const next = on && !this.destroyed && !this.btn.hidden;
    if (this.latchedHold === next) return;
    this.latchedHold = next;
    this.syncCombined();
  }

  isLatchedHold(): boolean {
    return this.latchedHold;
  }

  releaseAll(): void {
    const pid = this.activePointerId;
    this.activePointerId = null;
    this.keyHeld = false;
    this.latchedHold = false;
    if (pid !== null) this.releaseCapture(pid);
    this.syncCombined();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stageHeld = false;
    this.releaseAll();
    this.btn.removeEventListener('pointerdown', this.onPointerDown);
    this.btn.removeEventListener('pointerup', this.onPointerEnd);
    this.btn.removeEventListener('pointercancel', this.onPointerEnd);
    this.btn.removeEventListener('lostpointercapture', this.onLostCapture);
    this.btn.removeEventListener('click', this.onClick);
    this.btn.removeEventListener('keydown', this.onKeyDown);
    this.btn.removeEventListener('keyup', this.onKeyUp);
    this.btn.removeEventListener('blur', this.onBtnBlur);
    window.removeEventListener('blur', this.onWindowBlur);
    document.removeEventListener('visibilitychange', this.onVisibility);
  }

  private bind(): void {
    this.btn.addEventListener('pointerdown', this.onPointerDown);
    this.btn.addEventListener('pointerup', this.onPointerEnd);
    this.btn.addEventListener('pointercancel', this.onPointerEnd);
    this.btn.addEventListener('lostpointercapture', this.onLostCapture);
    this.btn.addEventListener('click', this.onClick);
    this.btn.addEventListener('keydown', this.onKeyDown);
    this.btn.addEventListener('keyup', this.onKeyUp);
    this.btn.addEventListener('blur', this.onBtnBlur);
    window.addEventListener('blur', this.onWindowBlur);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private releaseCapture(pointerId: number): void {
    try {
      if (this.btn.hasPointerCapture?.(pointerId)) this.btn.releasePointerCapture(pointerId);
    } catch {
      /* 忽略无指针捕获的环境。 */
    }
  }

  private syncCombined(): void {
    const next = this.stageHeld || this.activePointerId !== null || this.keyHeld || this.latchedHold;
    this.btn.classList.toggle('active', next);
    this.btn.setAttribute('aria-pressed', next ? 'true' : 'false');
    if (this.combinedHolding === next) return;
    this.combinedHolding = next;
    this.hooks.onHold(next);
  }

  private readonly onPointerDown = (ev: PointerEvent): void => {
    if (this.destroyed || this.btn.hidden) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    // 阻断冒泡到 .stage，避免触发 StageZoom 单击收起、平移或换片，同时保持 window 捕获阶段的 pressed 计数平衡。
    ev.stopPropagation();
    if (ev.pointerType !== 'mouse') ev.preventDefault();
    this.activePointerId = ev.pointerId;
    try {
      this.btn.setPointerCapture(ev.pointerId);
    } catch {
      /* 忽略不支持指针捕获的测试环境。 */
    }
    this.syncCombined();
  };

  private readonly onPointerEnd = (ev: PointerEvent): void => {
    ev.stopPropagation();
    if (this.activePointerId !== ev.pointerId) return;
    this.activePointerId = null;
    this.releaseCapture(ev.pointerId);
    this.syncCombined();
  };

  private readonly onLostCapture = (): void => {
    if (this.activePointerId === null) return;
    this.activePointerId = null;
    this.syncCombined();
  };

  private readonly onClick = (ev: MouseEvent): void => {
    ev.stopPropagation();
  };

  private readonly onKeyDown = (ev: KeyboardEvent): void => {
    if (this.destroyed || this.btn.hidden) return;
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    if (ev.key !== ' ' && ev.key !== 'Enter') return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.repeat || this.keyHeld) return;
    this.keyHeld = true;
    this.syncCombined();
  };

  private readonly onKeyUp = (ev: KeyboardEvent): void => {
    if (ev.key !== ' ' && ev.key !== 'Enter') return;
    if (!this.keyHeld) return;
    ev.preventDefault();
    ev.stopPropagation();
    this.keyHeld = false;
    this.syncCombined();
  };

  private readonly onBtnBlur = (): void => {
    if (!this.keyHeld) return;
    this.keyHeld = false;
    this.syncCombined();
  };

  private readonly onWindowBlur = (): void => {
    this.releaseAll();
  };

  private readonly onVisibility = (): void => {
    if (document.hidden) this.releaseAll();
  };
}
