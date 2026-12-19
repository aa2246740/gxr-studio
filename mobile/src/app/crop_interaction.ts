// 裁剪页的视图和手势（2026-12-03 起，UNIT-crop-fill-view 变体 A）：框居中尽量大，构图靠移动照片。
// 这里管：这一帧照片怎么摆（居中最大 / 手势中 / 松手回弹）、照片画布的 CSS 变换，以及单指平移、双指捏合、拖手柄、
// Ctrl⌘+滚轮 / 触控板 / + − 键缩放。裁剪框和提交仍归 crop_stage.ts；数学在 lib/crop_view.ts。

import { clamp, rectFromArray, rectToArray, type CanvasDims, type CropState, type Handle, type Rect } from '../lib/crop';
import { CropGesture } from '../lib/crop_gesture';
import {
  containScale,
  CROP_MARGIN,
  fitView,
  gainPointer,
  handleAnchor,
  handlePoint,
  lerpView,
  panRect,
  REFIT_MS,
  resizeView,
  rubberScale,
  sameView,
  scaleViewAt,
  toPhoto,
  viewBox,
  zoomAt,
  type Box,
  type Pt,
  type Size,
  type View,
} from '../lib/crop_view';
import type { Photo } from './model';

const HOLD_MS = 450;
/** 滚轮缩放和 stage_zoom.ts 一样：倍数 = exp(-deltaY × WHEEL_K)，单次 deltaY 夹在 ±WHEEL_MAX。 */
const WHEEL_K = 0.01;
const WHEEL_MAX = 25;
const LINE_PX = 16;
const GESTURE_WHEEL_MS = 250;
/** 滚轮 / 触控板 / 键盘停下这么久才提交一次裁剪（一串滚动只算一次修改）。 */
const WHEEL_COMMIT_MS = 300;
const KEY_STEP = 1.25;

type Drag =
  | { kind: 'pan'; start: Rect; view0: View; box0: Box; x0: number; y0: number }
  | { kind: 'pinch'; view0: View; box0: Box; mid0: Pt; dist0: number }
  | { kind: 'resize'; view0: View; anchor: Pt; off: Pt };

interface GestureLike extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

function textTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [role="slider"], .ruler, svg.curve'));
}

function sameRect(a: Rect, b: Rect): boolean {
  return Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9 && Math.abs(a.w - b.w) < 1e-9 && Math.abs(a.h - b.h) < 1e-9;
}

export interface CropInteractionHost {
  active(): boolean;
  photo(): Photo | null;
  mode(): 'raw' | 'jpg' | 'still';
  pvEl(): HTMLElement | null;
  overlay(): HTMLElement | null;
  /** 显卡画布和静态画布（哪个露着都摆）。 */
  media(): Array<HTMLElement | null>;
  canvas(): CanvasDims;
  angle(): number;
  liveCrop(): CropState | null;
  draft(): Rect | null;
  setDraft(rect: Rect | null): void;
  maxScale(canvas: CanvasDims, pv: Size): number;
  render(): void;
  commit(rect: [number, number, number, number]): void;
  setHolding(on: boolean, label?: string): void;
  caption(): string;
  clearError(): void;
  setBoost(k: number): void;
}

export class CropInteraction {
  private readonly gesture = new CropGesture();
  private view: View | null = null;
  private gestureView: View | null = null;
  private anim: { from: View; t0: number } | null = null;
  private animRaf = 0;
  private boostRaf = 0;
  private refitPending = false;
  private drag: Drag | null = null;
  private readonly pointers = new Map<number, Pt>();
  private pvRect: { left: number; top: number } = { left: 0, top: 0 };
  private pvSize: Size = { w: 0, h: 0 };
  private primary = -1;
  private startX = 0;
  private startY = 0;
  private moved = false;
  private held = false;
  private holdTimer = 0;
  private wheelTimer = 0;
  private lastGestureAt = -Infinity;
  private gestureScale = 1;
  private keyHandler: ((ev: KeyboardEvent) => void) | null = null;
  private destroyed = false;

  constructor(private readonly host: CropInteractionHost) {}

  /** 现在画着的视图（测试读）。 */
  current(): View | null {
    return this.view;
  }

  size(): Size {
    return { ...this.pvSize };
  }

  refitting(): boolean {
    return this.anim !== null;
  }

  /** 进行中的是什么：pan / pinch / resize / wheel / idle。 */
  kind(): string {
    return this.drag?.kind ?? (this.wheelTimer ? 'wheel' : 'idle');
  }

  /** 下一帧从「居中最大」重新算（进裁剪、舞台大小变了）。 */
  resetView(): void {
    this.view = null;
  }

  destroy(): void {
    this.cancel(false);
    // 换照片会重建编辑器、销毁裁剪页，但显卡引擎留着：放大倍数和画布变换要在这里还原，不能等下次进裁剪。
    this.clearMedia();
    this.destroyed = true;
    if (this.keyHandler) document.removeEventListener('keydown', this.keyHandler);
    this.keyHandler = null;
  }

  /** 舞台大小变了：拖到一半的手势作废（返回 true，调用方丢掉草稿），滚轮缩放照样提交，动画到终点。 */
  resized(pv: HTMLElement): boolean {
    if (pv.clientWidth === this.pvSize.w && pv.clientHeight === this.pvSize.h) return false;
    const dropped = this.drag !== null;
    this.cancel(!dropped);
    this.view = null;
    return dropped;
  }

  /** renderOverlay 每帧调：量 .pv（手势中不量，免得逼浏览器同步重排），定下这一帧的视图，把照片画布摆上去。 */
  frame(pv: HTMLElement, rect: Rect, canvas: CanvasDims): { view: View; pv: Size } | null {
    if (!this.drag || this.pvSize.w <= 0) this.pvSize = { w: pv.clientWidth, h: pv.clientHeight };
    const size = this.pvSize;
    if (size.w <= 0 || size.h <= 0 || canvas.w <= 0 || canvas.h <= 0) return null;
    const fit = fitView(rect, canvas, size, CROP_MARGIN, this.host.maxScale(canvas, size));
    let view = fit;
    let refitEnded = false;
    if (this.gestureView) {
      view = this.gestureView;
    } else if (this.anim) {
      const t = (performance.now() - this.anim.t0) / REFIT_MS;
      if (t >= 1) {
        this.endRefit();
        refitEnded = true;
      } else view = lerpView(this.anim.from, fit, rect, canvas, t);
    }
    this.view = view;
    this.applyMedia(view, canvas, size);
    if (!this.drag && !this.anim && !this.gestureView && !this.refitPending) {
      if (refitEnded) this.scheduleBoost(view, canvas, size);
      else this.applyBoost(view, canvas, size);
    }
    return { view, pv: size };
  }

  /**
   * 照片画布用 CSS 变换摆到视图上（以 .pv 中心为变换原点；画布不变换时照片是整张装进 .pv、居中）。
   * 显卡画布和静态画布都摆，哪个露着都对。
   */
  private applyMedia(view: View, canvas: CanvasDims, pv: Size): void {
    const s0 = containScale(canvas, pv);
    if (!(s0 > 0)) return;
    const bx0 = (pv.w - canvas.w * s0) / 2;
    const by0 = (pv.h - canvas.h * s0) / 2;
    const k = view.s / s0;
    const cx = pv.w / 2;
    const cy = pv.h / 2;
    const tx = view.ox - cx + k * (cx - bx0);
    const ty = view.oy - cy + k * (cy - by0);
    const transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${k.toFixed(5)})`;
    for (const media of this.host.media()) {
      if (!media) continue;
      media.style.transformOrigin = '50% 50%';
      media.style.transform = transform;
    }
  }

  clearMedia(): void {
    this.cancelBoost();
    for (const media of this.host.media()) {
      if (!media) continue;
      media.style.removeProperty('transform');
      media.style.removeProperty('transform-origin');
    }
    const pv = this.host.pvEl();
    if (pv) delete pv.dataset.crop;
    this.host.setBoost(1);
  }

  private cancelBoost(): void {
    if (this.boostRaf) cancelAnimationFrame(this.boostRaf);
    this.boostRaf = 0;
  }

  /** 停下来以后让显卡按放大后的倍数多画一些像素（CSS 放大不糊）；手势进行中不改，免得每帧重新分配画布。 */
  private applyBoost(view: View, canvas: CanvasDims, pv: Size): void {
    this.cancelBoost();
    if (this.host.mode() === 'still') return;
    const s0 = containScale(canvas, pv);
    this.host.setBoost(s0 > 0 ? view.s / s0 : 1);
  }

  /** 回弹刚结束的那一帧先让终态落屏，下一帧再提高显卡清晰度，避免同步重分配画布把回弹卡超时。 */
  private scheduleBoost(view: View, canvas: CanvasDims, pv: Size): void {
    this.cancelBoost();
    if (this.host.mode() === 'still') return;
    this.boostRaf = requestAnimationFrame(() => {
      this.boostRaf = 0;
      if (this.destroyed || this.drag || this.anim || this.gestureView || this.refitPending || !this.host.active()) return;
      this.applyBoost(view, canvas, pv);
    });
  }

  /** 松手：从现在显示的视图平滑回到「框居中最大」。裁剪框本身不变。 */
  startRefit(from: View | null): void {
    this.endRefit();
    this.cancelBoost();
    if (from && this.host.active()) {
      const prevPending = this.refitPending;
      this.refitPending = true;
      try {
        this.host.render();
      } finally {
        this.refitPending = prevPending;
      }
      const to = this.view as View | null;
      if (to && !sameView(from, to)) {
        this.anim = { from, t0: performance.now() };
        const ov = this.host.overlay();
        if (ov) ov.dataset.refit = '1';
        this.host.render();
        const tick = () => {
          this.animRaf = 0;
          if (this.destroyed || !this.anim) return;
          this.host.render();
          if (this.anim) this.animRaf = requestAnimationFrame(tick);
        };
        this.animRaf = requestAnimationFrame(tick);
        return;
      }
    }
    this.host.render();
  }

  /** 回弹动画直接到终点（拉直开始时调：动画是按拉直前的框算的，接着播会让框偏开）。 */
  settleRefit(): void {
    if (!this.anim) return;
    this.endRefit();
    this.host.render();
  }

  private endRefit(): void {
    this.anim = null;
    if (this.animRaf) cancelAnimationFrame(this.animRaf);
    this.animRaf = 0;
    const ov = this.host.overlay();
    if (ov) ov.dataset.refit = '0';
  }

  /** 有手势或还没提交的滚轮缩放在进行。 */
  busy(): boolean {
    return this.drag !== null || this.wheelTimer !== 0;
  }

  /**
   * 收掉所有进行中的交互：手势作废（不提交）、回弹动画到终点、看原图松开。
   * `commitWheel` 时还没提交的滚轮 / 键盘缩放照样提交。
   */
  cancel(commitWheel: boolean): void {
    if (this.holdTimer) window.clearTimeout(this.holdTimer);
    this.holdTimer = 0;
    if (this.held) {
      this.held = false;
      if (!this.destroyed) this.host.setHolding(false);
    }
    if (this.wheelTimer) {
      window.clearTimeout(this.wheelTimer);
      this.wheelTimer = 0;
      const rect = this.host.draft();
      if (commitWheel && rect && !this.destroyed && !sameRect(rect, rectFromArray(this.host.photo()?.crop?.rect))) {
        this.host.commit(rectToArray(rect));
      }
    }
    if (this.drag) {
      this.drag = null;
      this.gesture.cancel();
    }
    const stage = this.host.pvEl()?.closest<HTMLElement>('.stage') ?? null;
    for (const id of this.pointers.keys()) {
      if (stage?.hasPointerCapture?.(id)) {
        try {
          stage.releasePointerCapture(id);
        } catch {
          /* ignore */
        }
      }
    }
    this.pointers.clear();
    this.primary = -1;
    this.moved = false;
    this.gestureView = null;
    this.cancelBoost();
    this.endRefit();
  }

  bind(stage: HTMLElement): void {
    stage.addEventListener('pointerdown', (event) => this.onDown(stage, event));
    stage.addEventListener('pointermove', (event) => this.onMove(event));
    stage.addEventListener('pointerup', (event) => this.onEnd(stage, event));
    stage.addEventListener('pointercancel', (event) => this.onEnd(stage, event));
    stage.addEventListener('wheel', (event) => this.onWheel(stage, event), { passive: false });
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) stage.addEventListener(type, (event) => this.onGesture(stage, event));
    if (this.keyHandler) document.removeEventListener('keydown', this.keyHandler);
    this.keyHandler = (event) => this.onKey(stage, event);
    document.addEventListener('keydown', this.keyHandler);
  }

  private local(clientX: number, clientY: number): Pt {
    return { x: clientX - this.pvRect.left, y: clientY - this.pvRect.top };
  }

  /** 一次交互开始：量好 .pv 的位置和大小；正在回弹的话从现在的样子接着来。 */
  private beginInteraction(): void {
    this.cancelBoost();
    const pv = this.host.pvEl();
    if (!pv) return;
    const r = pv.getBoundingClientRect();
    this.pvRect = { left: r.left, top: r.top };
    this.pvSize = { w: pv.clientWidth, h: pv.clientHeight };
    if (this.anim) {
      this.endRefit();
      // this.view 停在动画当前那一帧：手势从那里开始，不跳。
    } else if (!this.gestureView) {
      this.view = null;
      this.host.render();
    }
  }

  private liveRect(): Rect {
    return rectFromArray(this.host.liveCrop()?.rect);
  }

  private onDown(stage: HTMLElement, event: PointerEvent): void {
    if (event.button !== 0 || this.destroyed || !this.host.active()) return;
    const handleEl = (event.target as HTMLElement | null)?.closest<HTMLElement>('.ch') ?? null;
    if (!handleEl && event.clientX < 24) return;
    if (!this.host.photo()) return;
    this.host.clearError();
    if (this.pointers.size === 0) {
      if (this.wheelTimer) this.flushWheel();
      this.beginInteraction();
    }
    const pt = this.local(event.clientX, event.clientY);
    this.pointers.set(event.pointerId, pt);
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    const canvas = this.host.canvas();
    const view0 = this.view ?? fitView(this.liveRect(), canvas, this.pvSize, CROP_MARGIN, this.host.maxScale(canvas, this.pvSize));
    const rect = this.liveRect();
    if (this.pointers.size === 2) {
      // 第二根手指：捏合缩放照片（拖到一半的平移 / 手柄就地接着变成捏合，草稿框保留）。
      if (this.holdTimer) window.clearTimeout(this.holdTimer);
      this.holdTimer = 0;
      if (this.held) {
        this.held = false;
        this.host.setHolding(false);
      }
      this.gesture.cancel();
      const [p1, p2] = [...this.pointers.values()];
      this.drag = {
        kind: 'pinch',
        view0,
        box0: viewBox(view0, rect, canvas),
        mid0: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
        dist0: Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
      };
      this.moved = true;
      return;
    }
    if (this.pointers.size > 2) return;
    this.primary = event.pointerId;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.moved = false;
    this.held = false;
    const crop = this.host.liveCrop();
    const preset = crop?.preset ?? 'original';
    if (handleEl?.dataset.h) {
      // 拖角或拖边：框跟手；不允许长按对比原图。按位移算，不按按下点离手柄中心多远算。
      const handle = handleEl.dataset.h as Handle;
      const hp = handlePoint(rect, handle);
      const hs = { x: view0.ox + hp.x * canvas.w * view0.s, y: view0.oy + hp.y * canvas.h * view0.s };
      this.gesture.startResize(handle, hp, crop, canvas, preset);
      this.drag = { kind: 'resize', view0, anchor: handleAnchor(rect, handle), off: { x: hs.x - pt.x, y: hs.y - pt.y } };
      return;
    }
    this.drag = { kind: 'pan', start: rect, view0, box0: viewBox(view0, rect, canvas), x0: pt.x, y0: pt.y };
    this.holdTimer = window.setTimeout(() => {
      this.holdTimer = 0;
      if (this.moved || !this.host.photo() || this.pointers.size !== 1 || !this.host.active()) return;
      this.held = true;
      this.host.setHolding(true, this.host.caption());
    }, HOLD_MS);
  }

  private onMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || !this.pointers.has(event.pointerId) || !this.host.photo()) return;
    const pt = this.local(event.clientX, event.clientY);
    this.pointers.set(event.pointerId, pt);
    if (event.pointerId === this.primary && Math.hypot(event.clientX - this.startX, event.clientY - this.startY) > 4) {
      this.moved = true;
      if (this.holdTimer) {
        window.clearTimeout(this.holdTimer);
        this.holdTimer = 0;
      }
    }
    const canvas = this.host.canvas();
    const angle = this.host.angle();
    const pv = this.pvSize;
    if (drag.kind === 'pan') {
      if (event.pointerId !== this.primary || this.held || !this.moved) return;
      const res = panRect(drag.start, drag.view0, pt.x - drag.x0, pt.y - drag.y0, canvas, angle, drag.box0);
      const s = drag.view0.s;
      this.host.setDraft(res.rect);
      this.gestureView = {
        s,
        ox: drag.box0.x - res.rect.x * canvas.w * s + res.shift.x,
        oy: drag.box0.y - res.rect.y * canvas.h * s + res.shift.y,
      };
    } else if (drag.kind === 'pinch') {
      if (this.pointers.size < 2) return;
      const [p1, p2] = [...this.pointers.values()];
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const res = zoomAt(drag.view0, drag.box0, dist / drag.dist0, drag.mid0, mid, canvas, angle, this.host.maxScale(canvas, pv));
      let view = res.view;
      if (Math.abs(res.over - 1) > 1e-6) {
        // 到了上下限还在捏：照片和框一起轻轻跟一点（框里不露空），松手弹回。
        view = scaleViewAt(view, rubberScale(res.over), drag.box0.x + drag.box0.w / 2, drag.box0.y + drag.box0.h / 2);
      }
      this.host.setDraft(res.rect);
      this.gestureView = view;
    } else {
      if (event.pointerId !== this.primary) return;
      const p = gainPointer({ x: pt.x + drag.off.x, y: pt.y + drag.off.y }, pv);
      const rect = this.gesture.move(toPhoto(drag.view0, canvas, p.x, p.y), canvas, angle);
      this.host.setDraft(rect);
      this.gestureView = resizeView(drag.view0, rect, drag.anchor, canvas, pv);
    }
    this.host.render();
  }

  private onEnd(stage: HTMLElement, event: PointerEvent): void {
    if (!this.pointers.has(event.pointerId)) return;
    this.pointers.delete(event.pointerId);
    if (stage.hasPointerCapture?.(event.pointerId)) {
      try {
        stage.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
    }
    if (this.pointers.size === 0 && this.holdTimer) {
      window.clearTimeout(this.holdTimer);
      this.holdTimer = 0;
    }
    if (this.held && this.pointers.size === 0) {
      this.held = false;
      this.host.setHolding(false);
    }
    const drag = this.drag;
    if (!drag) {
      if (this.pointers.size === 0) this.primary = -1;
      return;
    }
    if ((drag.kind === 'pinch' && this.pointers.size < 2) || this.pointers.size === 0 || (drag.kind !== 'pinch' && event.pointerId === this.primary)) {
      this.finishDrag(event.type === 'pointerup');
    }
  }

  /** 手势结束：真动过才提交；不管提不提交，视图都平滑回到居中最大。 */
  private finishDrag(ok: boolean): void {
    this.drag = null;
    this.gesture.cancel();
    this.primary = -1;
    const from = this.view;
    this.gestureView = null;
    const rect = this.host.draft();
    const committed = rectFromArray(this.host.photo()?.crop?.rect);
    this.refitPending = true;
    try {
      if (ok && this.moved && rect && !sameRect(rect, committed)) this.host.commit(rectToArray(rect));
      else this.host.setDraft(null);
      this.moved = false;
    } finally {
      this.refitPending = false;
    }
    this.startRefit(from);
  }

  private onWheel(stage: HTMLElement, ev: WheelEvent): void {
    if (this.destroyed || !this.host.active() || !this.host.photo() || this.drag) return;
    ev.preventDefault();
    const unit = ev.deltaMode === 1 ? LINE_PX : ev.deltaMode === 2 ? stage.clientHeight || 400 : 1;
    const dx = ev.deltaX * unit;
    const dy = ev.deltaY * unit;
    if (ev.ctrlKey || ev.metaKey) {
      // Chrome / Edge 把触控板捏合发成带 ctrlKey 的 wheel；Safari 同一次捏合还会发 gesturechange，那时这里只拦不缩放。
      if (performance.now() - this.lastGestureAt < GESTURE_WHEEL_MS) return;
      this.wheelZoom(Math.exp(-clamp(dy, -WHEEL_MAX, WHEEL_MAX) * WHEEL_K), ev.clientX, ev.clientY);
      return;
    }
    // 不按键的滚轮 / 触控板双指滑：平移照片（和放大后的舞台一样）。
    this.wheelPan(-dx, -dy);
  }

  private onGesture(stage: HTMLElement, raw: Event): void {
    if (this.destroyed || !this.host.active() || navigator.maxTouchPoints !== 0 || this.pointers.size > 0) return;
    const ev = raw as GestureLike;
    raw.preventDefault();
    this.lastGestureAt = performance.now();
    if (raw.type === 'gesturestart') {
      this.gestureScale = 1;
      return;
    }
    if (raw.type === 'gestureend' || !(ev.scale > 0)) return;
    const k = ev.scale / this.gestureScale;
    this.gestureScale = ev.scale;
    this.wheelZoom(k, ev.clientX, ev.clientY);
    void stage;
  }

  private onKey(stage: HTMLElement, ev: KeyboardEvent): void {
    if (this.destroyed || ev.defaultPrevented || !stage.isConnected || !this.host.active() || this.drag) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey || textTarget(ev.target)) return;
    const key = ev.key;
    const k = key === '+' || key === '=' ? KEY_STEP : key === '-' || key === '_' ? 1 / KEY_STEP : 0;
    if (!k) return;
    ev.preventDefault();
    // 键盘缩放以框中心为中心，框不动。
    this.wheelBegin();
    const view = this.gestureView;
    if (!view) return;
    const box = viewBox(view, this.liveRect(), this.host.canvas());
    this.wheelZoom(k, this.pvRect.left + box.x + box.w / 2, this.pvRect.top + box.y + box.h / 2);
  }

  private wheelBegin(): void {
    if (this.gestureView) return;
    this.beginInteraction();
    const canvas = this.host.canvas();
    this.gestureView = this.view ?? fitView(this.liveRect(), canvas, this.pvSize, CROP_MARGIN, this.host.maxScale(canvas, this.pvSize));
  }

  /** 滚轮 / 触控板 / 键盘缩放照片：框不动，以指针为中心；到限就停（没有手指，不做橡皮筋）。 */
  private wheelZoom(k: number, clientX: number, clientY: number): void {
    if (!(k > 0) || !this.host.photo()) return;
    this.wheelBegin();
    const view0 = this.gestureView;
    if (!view0) return;
    const canvas = this.host.canvas();
    const rect = this.liveRect();
    const box = viewBox(view0, rect, canvas);
    const at = this.local(clientX, clientY);
    const res = zoomAt(view0, box, k, at, at, canvas, this.host.angle(), this.host.maxScale(canvas, this.pvSize));
    this.host.setDraft(res.rect);
    this.gestureView = res.view;
    this.host.render();
    this.armWheelCommit();
  }

  private wheelPan(dx: number, dy: number): void {
    if (!this.host.photo() || (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6)) return;
    this.wheelBegin();
    const view0 = this.gestureView;
    if (!view0) return;
    const canvas = this.host.canvas();
    const rect = this.liveRect();
    const box = viewBox(view0, rect, canvas);
    const res = panRect(rect, view0, dx, dy, canvas, this.host.angle(), box);
    this.host.setDraft(res.rect);
    this.gestureView = { s: view0.s, ox: box.x - res.rect.x * canvas.w * view0.s, oy: box.y - res.rect.y * canvas.h * view0.s };
    this.host.render();
    this.armWheelCommit();
  }

  private armWheelCommit(): void {
    if (this.wheelTimer) window.clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => this.flushWheel(), WHEEL_COMMIT_MS);
  }

  /** 滚轮停了：提交一次（一串滚动只算一次修改），视图回到居中最大（框没动，通常不用动画）。 */
  flushWheel(): void {
    if (this.wheelTimer) window.clearTimeout(this.wheelTimer);
    this.wheelTimer = 0;
    if (this.destroyed) return;
    const from = this.view;
    this.gestureView = null;
    const rect = this.host.draft();
    this.refitPending = true;
    try {
      if (rect && !sameRect(rect, rectFromArray(this.host.photo()?.crop?.rect))) this.host.commit(rectToArray(rect));
      else this.host.setDraft(null);
    } finally {
      this.refitPending = false;
    }
    this.startRefit(from);
  }
}
