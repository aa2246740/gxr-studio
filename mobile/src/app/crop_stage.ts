// 舞台上的裁剪框叠加层、手势与几何提交。
// 2026-12-03 起像 iPhone 照片：框永远居中、在边距里尽量大，构图靠移动照片——单指拖照片、双指 / Ctrl⌘+滚轮缩放照片，
// 拖手柄时框跟手，松手后照片和框一起平滑回到居中最大。裁剪状态和提交路径不变，视图只从裁剪框推出来（lib/crop_view.ts）。

import { type Engine, type Geometry } from '../../../frontend/src/index';
import { geomCropWrite, geomFinalBox, geomGeometryWrite } from '../core/api';
import { CoreError } from '../core/protocol';
import {
  cropIsPortrait,
  croppedPixelSize,
  fitStraightened,
  geometrySidecar,
  guideShapes,
  loadGuidePrefs,
  ORIENTABLE,
  presetLabel,
  rectFromArray,
  rectToArray,
  sameCropState,
  sideSubset,
  type CanvasDims,
  type CropState,
  type Handle,
  type Orientation,
  type Rect,
} from '../lib/crop';
import {
  boxRect,
  coverOvershoot,
  coverScale,
  maxViewScale,
  recentre,
  viewBox,
  type Box,
  type Size,
  type View,
} from '../lib/crop_view';
import { CropInteraction } from './crop_interaction';
import { CropPanel } from './crop_panel';
import { el } from './dom';
import { releaseLooks, type AppApi, type Photo } from './model';

export const DEFAULT_GEOMETRY: Geometry = {
  straighten: 0,
  rotate90: 0,
  flip: false,
  vertical: 0,
  horizontal: 0,
  distortion: 0,
  box: null,
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const HANDLES: Handle[] = ['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br'];
export interface CropStageHost {
  photo(): Photo | null;
  mode(): 'raw' | 'jpg' | 'still';
  active(): boolean;
  sharp(): ImageBitmap | null;
  stillCanvas(): HTMLCanvasElement | null;
  gpuCanvas?(): HTMLCanvasElement | null;
  /** 显卡画布按当前成片尺寸重新摆（进裁剪时成片从裁好的框变回整张）。 */
  fitCanvas?(): void;
  placeholderEl(): HTMLElement | null;
  pvEl(): HTMLElement | null;
  caption(): string;
  holding(): boolean;
  setHolding(on: boolean, label?: string): void;
  setLabel(text: string): void;
  enterDrag(): void;
  leaveDrag(): void;
  dragging(): boolean;
  requestHist(): void;
  swipe(id: string, dir: -1 | 1): void;
  onCommitted(photo: Photo, changed: boolean): void;
  restLabelText(): string;
  resetZoom?(): void;
  onScrub?(text: string | null): void;
}

export class CropStage {
  private cropPanel: CropPanel | null = null;
  private cropTabBtn: HTMLButtonElement | null = null;
  private cropOverlay: HTMLElement | null = null;
  private cropBox: HTMLElement | null = null;
  private cropSizeEl: HTMLElement | null = null;
  private cropGuidesSvg: SVGSVGElement | null = null;
  private draftRect: Rect | null = null;
  private draftAngle: number | null = null;
  private straightenBaseRect: Rect | null = null;
  /** 拉直尺正被按着：这期间回来的提交结果不能清掉正在拉的角度和框。 */
  private straightening = false;
  /** 拉直尺按着期间有提交结果回来过（它留下了草稿）。按着没拖就松手时，靠它判断要不要自己把草稿清掉。 */
  private replyDuringHold = false;
  private geoSeq = 0;
  private destroyed = false;
  private exportSize: { photo: Photo; version: number; rev: number; w: number; h: number } | null = null;
  private commitChain: Promise<void> = Promise.resolve();
  // 视图和手势（照片怎么摆、拖 / 捏 / 滚轮）在 crop_interaction.ts；这里只画框、提交裁剪。
  private readonly ix: CropInteraction;
  private guideKey = '';

  constructor(
    private readonly shell: HTMLElement,
    private readonly api: AppApi,
    private readonly engine: Engine | null,
    private readonly host: CropStageHost,
  ) {
    this.ix = new CropInteraction({
      active: () => !this.destroyed && this.host.active(),
      photo: () => this.host.photo(),
      mode: () => this.host.mode(),
      pvEl: () => this.host.pvEl(),
      overlay: () => this.cropOverlay,
      media: () => [this.host.gpuCanvas?.() ?? null, this.host.stillCanvas()],
      canvas: () => this.photoCanvas(),
      angle: () => this.liveStraighten(),
      liveCrop: () => this.liveCrop(),
      draft: () => this.draftRect,
      setDraft: (rect) => {
        this.draftRect = rect;
      },
      maxScale: (canvas, pv) => this.maxScale(canvas, pv),
      render: () => this.renderOverlay(),
      commit: (rect) => void this.commitCrop(rect),
      setHolding: (on, label) => this.host.setHolding(on, label),
      caption: () => this.host.caption(),
      clearError: () => this.cropPanel?.showError(null),
      setBoost: (k) => {
        const engine = this.engine as (Engine & { setPresentBoost?: (k: number) => void }) | null;
        if (typeof engine?.setPresentBoost === 'function') engine.setPresentBoost(k);
        if (import.meta.env?.DEV) (window as unknown as { __gxrPresentBoost?: number }).__gxrPresentBoost = k;
      },
    });
  }

  reset(): void {
    this.ix.cancel(false);
    this.draftRect = null;
    this.draftAngle = null;
    this.straightenBaseRect = null;
    this.straightening = false;
    this.replyDuringHold = false;
    this.cropPanel?.destroy();
    this.cropPanel = null;
    this.cropTabBtn = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.geoSeq += 1;
    this.exportSize = null;
    this.reset();
    this.ix.destroy();
    this.cropOverlay = null;
    this.cropBox = null;
    this.cropSizeEl = null;
    this.cropGuidesSvg = null;
  }

  mountOverlay(pv: HTMLElement): void {
    this.cropOverlay = el('div', 'crop-overlay');
    this.cropOverlay.hidden = true;
    this.cropBox = el('div', 'cbox');
    this.cropGuidesSvg = document.createElementNS(SVG_NS, 'svg');
    this.cropGuidesSvg.setAttribute('class', 'guides');
    this.cropGuidesSvg.setAttribute('preserveAspectRatio', 'none');
    this.cropGuidesSvg.setAttribute('aria-hidden', 'true');
    this.cropBox.append(this.cropGuidesSvg);
    for (const h of HANDLES) {
      const node = el('i', h.length === 2 ? `ch corner ${h}` : `ch edge ${h}`);
      node.dataset.h = h;
      this.cropBox.append(node);
    }
    this.cropSizeEl = el('span', 'csize num bdg', '');
    this.cropBox.append(this.cropSizeEl);
    this.cropOverlay.append(this.cropBox);
    pv.append(this.cropOverlay);
  }

  createPanel(): HTMLElement {
    this.cropPanel = new CropPanel(this.shell, {
      photo: () => this.host.photo(),
      canvas: () => this.photoCanvas(),
      liveStraighten: () => this.liveStraighten(),
      liveCrop: () => this.liveCrop(),
      pickPreset: (preset, orient) => void this.commitPreset(preset, orient),
      pickOrientation: (orient) => void this.commitOrientation(orient),
      guidesChanged: () => this.renderOverlay(),
      beginStraighten: () => {
        if (this.destroyed) return;
        if (this.ix.busy()) this.ix.flushWheel();
        this.ix.settleRefit();
        this.straightening = true;
        this.replyDuringHold = false;
        this.straightenBaseRect = rectFromArray(this.liveCrop()?.rect);
        this.host.enterDrag();
      },
      previewStraighten: (angle) => this.onPreviewStraighten(angle),
      endStraighten: () => this.onEndStraighten(),
      cancelStraighten: () => this.onCancelStraighten(),
      resetStraighten: () => void this.commitStraighten(0),
      onScrub: (text) => this.host.onScrub?.(text),
      onExportSize: (target, w, h) => {
        if (this.destroyed || this.host.photo() !== target) return;
        this.exportSize = { photo: target, version: target.version, rev: target.rev, w, h };
        if (this.draftRect === null && this.draftAngle === null && this.cropSizeEl && this.host.active()) {
          this.cropSizeEl.textContent = `${w} × ${h}`;
        }
      },
    });
    return this.cropPanel.panelEl();
  }

  panelHeadEl(): HTMLElement | null {
    return this.cropPanel?.headEl() ?? null;
  }

  attachTabButton(btn: HTMLButtonElement): void {
    this.cropTabBtn = btn;
    this.paintTabDot();
  }

  syncLoaded(): void {
    if (this.destroyed || !this.host.active()) return;
    this.renderOverlay();
    this.cropPanel?.sync();
  }

  /** 撤销 / 重做还原照片状态后同步裁剪框、面板和预览几何；`light` 为真时仅刷新状态点与面板。 */
  syncFromPhoto(light = false): void {
    if (this.destroyed) return;
    this.paintTabDot();
    if (light) {
      if (this.host.active()) this.cropPanel?.sync();
      return;
    }
    this.ix.cancel(false);
    this.draftRect = null;
    this.draftAngle = null;
    this.straightenBaseRect = null;
    this.straightening = false;
    this.replyDuringHold = false;
    this.exportSize = null;
    this.ix.resetView();
    this.cropPanel?.showError(null);
    this.cropPanel?.sync();
    if (this.host.active()) this.renderOverlay();
    void this.applyPreviewGeometry();
  }

  syncTabMode(): void {
    if (this.destroyed) return;
    // 离开裁剪页时还没提交的滚轮缩放照样提交（看到的就是要的）；拖到一半的手势作废、不提交。
    this.ix.cancel(!this.host.active());
    this.draftRect = null;
    this.draftAngle = null;
    this.straightenBaseRect = null;
    this.ix.resetView();
    if (this.host.active()) {
      this.host.resetZoom?.();
      if (this.cropOverlay) this.cropOverlay.hidden = false;
      this.cropPanel?.sync();
      this.renderOverlay();
    } else {
      if (this.cropOverlay) this.cropOverlay.hidden = true;
      this.ix.clearMedia();
      if (!this.host.holding()) this.host.setLabel(this.host.restLabelText());
    }
    void this.applyPreviewGeometry();
  }

  /** 舞台大小变了（转屏、改窗口、分屏）：拖到一半的手势作废，动画直接到终点，按新大小重新摆。 */
  onStageResize(): void {
    if (this.destroyed || !this.host.active()) return;
    const pv = this.host.pvEl();
    if (pv && this.ix.resized(pv)) this.draftRect = null;
    this.renderOverlay();
  }

  /** 测试和调试用：裁剪页现在的视图、框和照片（CSS 像素，相对 .pv）。 */
  viewFacts(): { view: View; box: Box; rect: Rect; angle: number; canvas: CanvasDims; pv: Size; covered: boolean; overshootCss: number; refit: boolean; gesture: string; mode: string } | null {
    const photo = this.host.photo();
    const view = this.ix.current();
    if (!photo || !view || !this.host.active()) return null;
    const canvas = this.photoCanvas();
    const rect = rectFromArray(this.liveCrop()?.rect);
    const box = viewBox(view, rect, canvas);
    const angle = this.liveStraighten();
    // 框伸出拉直后照片的最大距离（CSS 像素）。核心存的框是 6 位小数，可能伸出零点几个画布像素；四分之一个 CSS 像素以内看不见。
    const overshootCss = Math.max(0, coverOvershoot(boxRect(view, box, canvas), canvas, angle)) * view.s;
    return {
      view: { ...view },
      box,
      rect,
      angle,
      canvas,
      pv: this.ix.size(),
      covered: overshootCss <= 0.25,
      overshootCss,
      refit: this.ix.refitting(),
      gesture: this.ix.kind(),
      mode: this.host.mode(),
    };
  }

  paintStill(bitmap: ImageBitmap | null): void {
    const still = this.host.stillCanvas();
    const placeholder = this.host.placeholderEl();
    if (!still) return;
    if (!bitmap) {
      still.hidden = true;
      return;
    }
    if (placeholder) placeholder.hidden = true;
    still.hidden = false;
    const angle = this.liveStraighten();
    const photo = this.host.photo();
    const crop = !this.host.active() ? photo?.crop : null;
    const rect = crop ? rectFromArray(crop.rect) : null;
    const srcW = bitmap.width;
    const srcH = bitmap.height;
    const frame = photo?.frame;
    const useFrame =
      Boolean(frame && frame.width > 0 && frame.height > 0 && srcW > 0 && srcH > 0) &&
      (frame!.width >= frame!.height) === (srcW >= srcH) &&
      Math.abs((frame!.width / frame!.height) / (srcW / srcH) - 1) <= 0.02;
    const refW = useFrame ? frame!.width : srcW;
    const refH = useFrame ? frame!.height : srcH;
    // 无 GPU 时先画 360px 缩略图再换清图：WebKit 对 resizeWidth 向上取整高度会导致两帧宽高比差约 0.3%（iPad 上跳 2 px）。
    // 按文件头真实尺寸锁住虚拟画布比例，提锐、导出与旋转前后位移均 <= 1 px。
    const targetLong = useFrame ? Math.max(srcW, srcH, Math.min(1024, Math.max(refW, refH))) : Math.max(srcW, srcH);
    const scale = targetLong / Math.max(1, refW, refH);
    const baseW = refW * scale;
    const baseH = refH * scale;
    const bx = rect ? rect.x * baseW : 0;
    const by = rect ? rect.y * baseH : 0;
    const bw = rect ? Math.max(1, Math.round(rect.w * baseW)) : Math.max(1, Math.round(baseW));
    const bh = rect ? Math.max(1, Math.round(rect.h * baseH)) : Math.max(1, Math.round(baseH));
    still.width = bw;
    still.height = bh;
    const ctx = still.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, bw, bh);
    if (Math.abs(angle) < 1e-6 && !rect) {
      ctx.drawImage(bitmap, 0, 0, bw, bh);
      return;
    }
    ctx.save();
    ctx.translate(baseW / 2 - bx, baseH / 2 - by);
    if (Math.abs(angle) >= 1e-6) ctx.rotate((angle * Math.PI) / 180);
    ctx.drawImage(bitmap, -baseW / 2, -baseH / 2, baseW, baseH);
    ctx.restore();
  }

  paintTabDot(): void {
    const photo = this.host.photo();
    if (!this.cropTabBtn || !photo) return;
    const c = photo.crop;
    const hasCrop = c !== null && (c.preset !== 'original' || c.rect[2] < 0.999 || c.rect[3] < 0.999 || c.rect[0] > 0.001 || c.rect[1] > 0.001);
    this.cropTabBtn.classList.toggle('edited', hasCrop || photo.geometry.straighten !== 0);
  }

  renderOverlay(): void {
    if (this.destroyed) return;
    const pv = this.host.pvEl();
    const photo = this.host.photo();
    if (!pv || !this.cropOverlay || !this.cropBox || !this.cropSizeEl || !this.cropGuidesSvg) return;
    if (!this.host.active() || !photo) {
      this.cropOverlay.hidden = true;
      return;
    }
    const canvas = this.photoCanvas();
    const crop = this.liveCrop();
    const rect = rectFromArray(crop?.rect);
    const placed = this.ix.frame(pv, rect, canvas);
    if (!placed) return;
    this.cropOverlay.hidden = false;
    pv.dataset.crop = '1';
    const box = viewBox(placed.view, rect, canvas);
    this.cropBox.style.left = `${box.x}px`;
    this.cropBox.style.top = `${box.y}px`;
    this.cropBox.style.width = `${Math.max(2, box.w)}px`;
    this.cropBox.style.height = `${Math.max(2, box.h)}px`;

    const exact =
      this.draftRect === null &&
      this.draftAngle === null &&
      this.exportSize &&
      this.exportSize.photo === photo &&
      this.exportSize.version === photo.version &&
      this.exportSize.rev === photo.rev
        ? this.exportSize
        : null;
    const px = exact ? { w: exact.w, h: exact.h } : croppedPixelSize(rect, this.badgeCanvas(photo));
    this.cropSizeEl.textContent = `${px.w} × ${px.h}`;

    const prefs = loadGuidePrefs();
    const ar = (rect.w * canvas.w) / Math.max(1e-6, rect.h * canvas.h);
    const key = `${prefs.guide}|${prefs.spiral}|${ar.toFixed(4)}`;
    if (key !== this.guideKey) {
      // 参考线只跟框的长宽比走：平移和缩放照片时不重建。
      this.guideKey = key;
      this.cropGuidesSvg.setAttribute('viewBox', `0 0 ${ar.toFixed(4)} 1`);
      const { lines, path } = guideShapes(prefs.guide, prefs.spiral, ar);
      const frag = document.createDocumentFragment();
      for (const [x1, y1, x2, y2] of lines) {
        const line = document.createElementNS(SVG_NS, 'line');
        line.setAttribute('x1', String(x1));
        line.setAttribute('y1', String(y1));
        line.setAttribute('x2', String(x2));
        line.setAttribute('y2', String(y2));
        frag.append(line);
      }
      if (path) {
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', path);
        frag.append(p);
      }
      this.cropGuidesSvg.replaceChildren(frag);
    }
    if (!this.host.holding()) {
      this.host.setLabel(presetLabel(crop?.preset ?? 'original', rect, canvas));
    }
  }

  /** 照片在屏幕上能放多大（每画布像素多少 CSS 像素）：照片一个像素最多铺 NATIVE_CAP 个设备像素。 */
  private maxScale(canvas: CanvasDims, pv: Size): number {
    const photo = this.host.photo();
    const native = photo ? this.badgeCanvas(photo).w : canvas.w;
    const dpr = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    return maxViewScale(canvas, pv, native, dpr);
  }

  async resolveBoxGeometry(photo: Photo): Promise<{ geometry: Geometry; cropped: boolean }> {
    const straighten = photo.geometry.straighten;
    const crop = photo.crop;
    const cropped = crop !== null || straighten !== 0;
    if (!crop && straighten === 0) {
      return { geometry: { ...DEFAULT_GEOMETRY }, cropped: false };
    }
    const layer = this.engine?.layerSize() ?? (photo.frame ? { w: photo.frame.width, h: photo.frame.height } : null);
    if (!layer || layer.w <= 0 || layer.h <= 0) {
      return { geometry: { ...DEFAULT_GEOMETRY, straighten }, cropped };
    }
    try {
      const reply = await geomFinalBox(layer.w, layer.h, geometrySidecar(straighten), crop);
      return { geometry: { ...DEFAULT_GEOMETRY, straighten, box: reply.box }, cropped };
    } catch {
      return { geometry: { ...DEFAULT_GEOMETRY, straighten }, cropped };
    }
  }

  async applyPreviewGeometry(): Promise<void> {
    if (this.destroyed) return;
    const photo = this.host.photo();
    if (!photo) return;
    if (this.host.mode() === 'still') {
      this.paintStill(this.host.sharp() ?? photo.bitmap);
      return;
    }
    if (!this.engine) return;
    const seq = ++this.geoSeq;
    const version = photo.version;
    const session = this.api.session();
    if (this.host.active()) {
      this.engine.setGeometry({ ...DEFAULT_GEOMETRY, straighten: this.liveStraighten(), box: null });
      this.engine.setDisplayAspect(null);
      // 裁剪页显示整张照片：显卡画布按整张的比例重新摆，照片的 CSS 变换才对得上。
      this.host.fitCanvas?.();
      this.renderOverlay();
      this.shell.dataset.geoSeq = String(seq);
      return;
    }
    await this.commitChain.catch(() => undefined);
    if (
      this.destroyed ||
      seq !== this.geoSeq ||
      this.api.session() !== session ||
      this.host.photo() !== photo ||
      photo.version !== version ||
      this.host.active()
    ) {
      return;
    }
    const { geometry } = await this.resolveBoxGeometry(photo);
    if (
      this.destroyed ||
      seq !== this.geoSeq ||
      this.api.session() !== session ||
      this.host.photo() !== photo ||
      photo.version !== version ||
      this.host.active()
    ) {
      return;
    }
    this.engine.setGeometry(geometry);
    this.engine.setDisplayAspect(null);
    this.host.requestHist();
    this.shell.dataset.geoSeq = String(seq);
  }

  bindGesture(stage: HTMLElement): void {
    this.ix.bind(stage);
    if (import.meta.env?.DEV) (window as unknown as { __gxrCropView?: () => unknown }).__gxrCropView = () => this.viewFacts();
  }

  private photoCanvas(): CanvasDims {
    const layer = this.engine?.layerSize();
    if (layer && layer.w > 0 && layer.h > 0) return layer;
    const photo = this.host.photo();
    const frame = photo?.frame;
    if (frame && frame.width > 0 && frame.height > 0) return { w: frame.width, h: frame.height };
    const bmp = this.host.sharp() ?? photo?.bitmap;
    if (bmp && bmp.width > 0 && bmp.height > 0) return { w: bmp.width, h: bmp.height };
    return { w: 1, h: 1 };
  }

  private badgeCanvas(photo: Photo): CanvasDims {
    const frame = photo.frame;
    if (frame && frame.width > 0 && frame.height > 0) return { w: frame.width, h: frame.height };
    return this.photoCanvas();
  }

  private liveStraighten(): number {
    return this.draftAngle ?? this.host.photo()?.geometry.straighten ?? 0;
  }

  private liveCrop(): CropState | null {
    const photo = this.host.photo();
    if (!photo) return null;
    if (this.draftRect) {
      return {
        preset: photo.crop?.preset ?? 'original',
        rect: rectToArray(this.draftRect),
        angle_deg: this.liveStraighten(),
      };
    }
    return photo.crop;
  }

  private onPreviewStraighten(angle: number): void {
    if (this.destroyed) return;
    const photo = this.host.photo();
    if (!photo) return;
    const clean = Math.min(45, Math.max(-45, Math.round(angle * 10) / 10));
    this.draftAngle = clean;
    const baseRect = this.straightenBaseRect ?? rectFromArray(photo.crop?.rect);
    this.draftRect = fitStraightened(baseRect, this.photoCanvas(), clean).rect;
    if (this.engine && this.host.mode() !== 'still') {
      this.engine.setGeometry({ ...DEFAULT_GEOMETRY, straighten: clean, box: null });
      this.engine.setDisplayAspect(null);
    } else if (this.host.mode() === 'still') {
      this.paintStill(this.host.sharp() ?? photo.bitmap);
    }
    this.cropPanel?.syncAngleOnly();
    this.renderOverlay();
  }

  private onEndStraighten(): void {
    if (this.destroyed) return;
    const angle = this.draftAngle;
    this.straightenBaseRect = null;
    this.straightening = false;
    const staleDraft = angle === null && this.replyDuringHold;
    this.replyDuringHold = false;
    if (this.host.dragging()) this.host.leaveDrag();
    // 按着没拖就松手：没有拉直要提交，按着时回来的那次结果留下的草稿也就没人清了（核心可能已经把框收过），这里换回存好的框。
    if (staleDraft && !this.ix.busy()) {
      this.draftRect = null;
      this.renderOverlay();
      void this.applyPreviewGeometry();
    }
    if (angle !== null) void this.commitStraighten(angle);
  }

  private onCancelStraighten(): void {
    if (this.destroyed) return;
    this.draftAngle = null;
    this.draftRect = null;
    this.straightenBaseRect = null;
    this.straightening = false;
    if (this.host.dragging()) this.host.leaveDrag();
    this.cropPanel?.syncAngleOnly();
    this.renderOverlay();
    void this.applyPreviewGeometry();
  }

  private isModelCurrent(photo: Photo, version: number, session: number, rev?: number): boolean {
    return (
      this.api.session() === session &&
      this.api.photo(photo.id) === photo &&
      photo.version === version &&
      (rev === undefined || photo.rev === rev)
    );
  }

  private enqueueCommit(photo: Photo, fn: (version: number, session: number, sentRev: number) => Promise<void>): Promise<void> {
    const version = photo.version;
    const session = this.api.session();
    const run = this.commitChain.then(async () => {
      if (!this.isModelCurrent(photo, version, session)) return;
      // 只在开发构建：浏览器测试用它把提交结果拖后，才抢得到「结果在拉直尺按着时回来」这种时序。
      const delay = import.meta.env?.DEV ? ((window as unknown as { __gxrCropCommitDelayMs?: number }).__gxrCropCommitDelayMs ?? 0) : 0;
      if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
      await fn(version, session, photo.rev);
    });
    this.commitChain = run.catch(() => undefined);
    return run;
  }

  private async commitPreset(preset: string, orient?: Orientation): Promise<void> {
    const photo = this.host.photo();
    if (!photo || this.destroyed) return;
    await this.enqueueCommit(photo, async (version, session, sentRev) => {
      if (preset === 'original' && photo.crop === null && photo.geometry.straighten === 0) {
        if (!this.destroyed && this.host.photo() === photo) {
          this.draftRect = null;
          this.cropPanel?.sync();
          this.renderOverlay();
        }
        return;
      }
      const orientation = ORIENTABLE.has(preset) ? (orient ?? 'landscape') : undefined;
      const req: Record<string, unknown> = { preset, rect: null };
      if (orientation) req.orientation = orientation;
      let reply: Awaited<ReturnType<typeof geomCropWrite>>;
      try {
        reply = await geomCropWrite(sideSubset(photo), req);
      } catch (err) {
        this.handleCommitError(photo, version, session, sentRev, err);
        return;
      }
      if (preset !== 'original') reply = await this.recentredReply(photo, reply, { preset, orientation });
      this.applyCommitReply(photo, version, session, sentRev, reply);
    });
  }

  private async commitOrientation(orient: Orientation): Promise<void> {
    const photo = this.host.photo();
    if (!photo || this.destroyed) return;
    const preset = photo.crop?.preset ?? 'original';
    if (!ORIENTABLE.has(preset)) return;
    await this.enqueueCommit(photo, async (version, session, sentRev) => {
      let reply: Awaited<ReturnType<typeof geomCropWrite>>;
      try {
        reply = await geomCropWrite(sideSubset(photo), { preset, rect: null, orientation: orient });
      } catch (err) {
        this.handleCommitError(photo, version, session, sentRev, err);
        return;
      }
      reply = await this.recentredReply(photo, reply, { preset, orientation: orient });
      this.applyCommitReply(photo, version, session, sentRev, reply);
    });
  }

  /**
   * 换比例或横竖对调：核心按画面中心给出这个比例的最大框；放大后再换比例时，把它挪到原来裁剪的中心（放得下的话），
   * 不要一下跳回照片中间。挪过的框再交给核心核一次；核心不收就用它原来那个居中框。
   */
  private async recentredReply(
    photo: Photo,
    reply: Awaited<ReturnType<typeof geomCropWrite>>,
    req: { preset: string; orientation?: Orientation },
  ): Promise<Awaited<ReturnType<typeof geomCropWrite>>> {
    const prev = photo.crop;
    const next = reply.crop;
    if (!prev || !next) return reply;
    const before = rectFromArray(prev.rect);
    const base = rectFromArray(next.rect);
    const centre = { x: before.x + before.w / 2, y: before.y + before.h / 2 };
    const canvas = this.photoCanvas();
    // 用户真的放大过（框还能再放大 2% 以上）或者把裁剪挪开过（中心离照片中心超过 1%）才挪；
    // 拉直后核心收进来的框本身会偏零点几个百分点，那种情况照旧居中，和桌面一致。
    const zoomed = coverScale(before.w, before.h, canvas, prev.angle_deg ?? 0) >= 1.02;
    const offCentre = Math.abs(centre.x - 0.5) > 0.01 || Math.abs(centre.y - 0.5) > 0.01;
    if (!zoomed && !offCentre) return reply;
    const moved = recentre(base, centre, canvas, next.angle_deg ?? 0);
    if (Math.abs(moved.x - base.x) < 1e-6 && Math.abs(moved.y - base.y) < 1e-6) return reply;
    const body: Record<string, unknown> = { preset: req.preset, rect: rectToArray(moved) };
    if (req.orientation) body.orientation = req.orientation;
    try {
      const second = await geomCropWrite(sideSubset(photo), body);
      const got = second.crop ? rectFromArray(second.crop.rect) : null;
      if (got && second.crop?.preset === next.preset && Math.abs(got.w - base.w) < 1e-4 && Math.abs(got.h - base.h) < 1e-4) return second;
    } catch {
      /* 用居中框 */
    }
    return reply;
  }

  private async commitStraighten(angle: number): Promise<void> {
    const photo = this.host.photo();
    if (!photo || this.destroyed) return;
    const clean = Math.round(angle * 10) / 10;
    await this.enqueueCommit(photo, async (version, session, sentRev) => {
      if (clean === photo.geometry.straighten) {
        if (!this.destroyed && this.host.photo() === photo) {
          this.draftAngle = null;
          this.draftRect = null;
          this.cropPanel?.sync();
          this.renderOverlay();
          void this.applyPreviewGeometry();
        }
        return;
      }
      let reply: Awaited<ReturnType<typeof geomGeometryWrite>>;
      try {
        reply = await geomGeometryWrite(sideSubset(photo), geometrySidecar(clean));
      } catch (err) {
        this.handleCommitError(photo, version, session, sentRev, err);
        return;
      }
      this.applyCommitReply(photo, version, session, sentRev, reply);
    });
  }

  private async commitCrop(rect: [number, number, number, number]): Promise<void> {
    const photo = this.host.photo();
    if (!photo || this.destroyed) return;
    const canvas = this.photoCanvas();
    await this.enqueueCommit(photo, async (version, session, sentRev) => {
      const preset = photo.crop?.preset ?? 'original';
      const orientation = ORIENTABLE.has(preset) ? (cropIsPortrait(rectFromArray(rect), canvas) ? 'portrait' : 'landscape') : undefined;
      const req: Record<string, unknown> = { preset, rect };
      if (orientation) req.orientation = orientation;
      let reply: Awaited<ReturnType<typeof geomCropWrite>>;
      try {
        reply = await geomCropWrite(sideSubset(photo), req);
      } catch (err) {
        this.handleCommitError(photo, version, session, sentRev, err);
        return;
      }
      this.applyCommitReply(photo, version, session, sentRev, reply);
    });
  }

  private applyCommitReply(
    photo: Photo,
    version: number,
    session: number,
    sentRev: number,
    reply: Awaited<ReturnType<typeof geomCropWrite>>,
  ): void {
    if (!this.isModelCurrent(photo, version, session, sentRev)) {
      if (this.straightening) this.replyDuringHold = true;
      if (!this.destroyed && this.host.photo() === photo && !this.ix.busy() && !this.straightening) {
        this.draftRect = null;
        this.draftAngle = null;
        this.renderOverlay();
      }
      return;
    }
    const nextAngle = reply.geometry?.straighten ?? 0;
    const nextCrop = reply.crop;
    const changed = nextAngle !== photo.geometry.straighten || !sameCropState(photo.crop, nextCrop);
    if (changed) {
      photo.geometry = { straighten: nextAngle };
      photo.crop = nextCrop;
      photo.rev += 1;
      photo.neutral?.bitmap.close();
      photo.neutral = null;
      releaseLooks(photo);
    }
    if (this.destroyed || this.host.photo() !== photo) return;
    // 新的手势、滚轮或拉直已经开始了：它的草稿留着，等它自己提交（拉直尺按着时角度和框都不能清，否则画面跳回旧角度、松手也不提交）。
    if (this.straightening) this.replyDuringHold = true;
    if (!this.ix.busy() && !this.straightening) this.draftRect = null;
    if (!this.straightening) this.draftAngle = null;
    this.cropPanel?.showError(null);
    this.paintTabDot();
    this.cropPanel?.sync();
    this.renderOverlay();
    void this.applyPreviewGeometry();
    this.host.onCommitted(photo, changed);
  }

  private handleCommitError(photo: Photo, version: number, session: number, sentRev: number, err: unknown): void {
    if (!this.isModelCurrent(photo, version, session, sentRev)) return;
    if (this.destroyed || this.host.photo() !== photo) return;
    if (this.straightening) this.replyDuringHold = true;
    if (!this.ix.busy() && !this.straightening) this.draftRect = null;
    if (!this.straightening) this.draftAngle = null;
    const message = err instanceof CoreError ? err.message : err instanceof Error ? err.message : '裁剪无效';
    this.cropPanel?.showError(message);
    this.cropPanel?.sync();
    this.renderOverlay();
    void this.applyPreviewGeometry();
  }
}
