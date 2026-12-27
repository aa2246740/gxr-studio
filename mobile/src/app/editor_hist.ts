// 编辑器悬浮直方图画布绘制与底栏已修改圆点判定。

import type { Engine } from '../../../frontend/src/index';
import { normalizeCreative } from '../lib/creative_spec';
import { curveJson } from '../lib/export_request';
import { histPoint, histShape } from '../lib/hist';
import { el } from './dom';
import type { EditedFlags } from './editor_bar';
import type { Photo } from './model';

export interface HistWidget {
  root: HTMLElement;
  canvas: HTMLCanvasElement;
  clipLow: HTMLElement;
  clipHigh: HTMLElement;
}

export function createHistWidget(): HistWidget {
  const root = el('div', 'hist hist-float');
  const canvas = document.createElement('canvas');
  canvas.width = 408;
  canvas.height = 112;
  const clipLow = el('span', 'clip l');
  const clipHigh = el('span', 'clip r');
  clipLow.setAttribute('aria-label', '暗部压死');
  clipHigh.setAttribute('aria-label', '高光溢出');
  root.append(canvas, clipLow, clipHigh);
  return { root, canvas, clipLow, clipHigh };
}

export function drawHistCanvas(
  widget: HistWidget | null,
  counts: Uint32Array,
  samples: number,
  version: number,
): void {
  if (!widget) return;
  const { canvas, clipLow, clipHigh } = widget;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const shape = histShape(counts, samples);
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const area = (values: Float64Array, color: string) => {
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < 256; i++) {
      const [x, y] = histPoint(i, values[i], w, h);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  };
  const lightEmbedded =
    document.documentElement.dataset.theme === 'light' && !widget.root.classList.contains('hist-float');
  ctx.globalCompositeOperation = lightEmbedded ? 'multiply' : 'screen';
  area(shape.r, lightEmbedded ? 'rgba(205,52,52,.42)' : 'rgba(255,70,70,.62)');
  area(shape.g, lightEmbedded ? 'rgba(26,150,74,.40)' : 'rgba(60,220,110,.62)');
  area(shape.b, lightEmbedded ? 'rgba(46,104,214,.46)' : 'rgba(70,130,255,.7)');
  ctx.globalCompositeOperation = 'source-over';
  ctx.beginPath();
  for (let i = 0; i < 256; i++) {
    const [x, y] = histPoint(i, shape.l[i], w, h);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = lightEmbedded ? 'rgba(18,18,22,.78)' : 'rgba(255,255,255,.85)';
  ctx.lineWidth = 2;
  ctx.stroke();
  canvas.dataset.version = String(version);
  clipLow.classList.toggle('lit', shape.low);
  clipHigh.classList.toggle('lit', shape.high);
}

export function editedFlagsOf(photo: Photo): EditedFlags {
  const c = photo.crop;
  const hasCrop =
    c !== null && (c.preset !== 'original' || c.rect[2] < 0.999 || c.rect[3] < 0.999 || c.rect[0] > 0.001 || c.rect[1] > 0.001);
  return {
    recipe: photo.choice !== null || photo.lut !== null,
    adjust: Object.values(photo.knobs).some((v) => v !== 0) || curveJson(photo.curve) !== null,
    crop: hasCrop || photo.geometry.straighten !== 0,
    frame: photo.border.style !== 'none',
    more: photo.stamp.enabled || normalizeCreative(photo.creative) !== null,
  };
}

export interface StageBoxCache {
  pv: { w: number; h: number } | null;
  stage: { w: number; h: number } | null;
}

export function updateStageBox(
  cache: StageBoxCache,
  entries: readonly ResizeObserverEntry[],
  pv: HTMLElement | null,
  stage: HTMLElement | null,
): void {
  for (const entry of entries) {
    const rect = entry.contentRect;
    const dims = rect.width > 0 && rect.height > 0 ? { w: rect.width, h: rect.height } : null;
    if (entry.target === pv) cache.pv = dims;
    else if (entry.target === stage) cache.stage = dims;
  }
}

export function observeStageBox(
  stage: HTMLElement,
  pv: HTMLElement,
  cache: StageBoxCache,
  onResize: () => void,
): ResizeObserver | null {
  if (typeof ResizeObserver !== 'function') return null;
  const ro = new ResizeObserver((entries) => {
    updateStageBox(cache, entries, pv, stage);
    onResize();
  });
  ro.observe(stage);
  ro.observe(pv);
  return ro;
}

/** 未套用边框/时间戳装饰时把 GPU 画布贴合照片实际宽高比，避免引擎的灰底黑边盖住舞台纯黑背景。 */
export function fitGpuCanvas(
  stage: HTMLElement | null,
  pv: HTMLElement | null,
  gpu: HTMLCanvasElement | null,
  size: { w: number; h: number } | null,
  box?: { w: number; h: number } | null,
): boolean {
  if (!stage || !pv || !gpu || pv.dataset.decor === '1') return false;
  const sw = box && box.w > 0 ? box.w : pv.clientWidth || stage.clientWidth;
  const sh = box && box.h > 0 ? box.h : pv.clientHeight || stage.clientHeight;
  if (sw <= 0 || sh <= 0 || !size || size.w <= 0 || size.h <= 0) {
    const had = Boolean(gpu.style.width || gpu.style.height);
    gpu.style.removeProperty('width');
    gpu.style.removeProperty('height');
    return had;
  }
  const scale = Math.min(sw / size.w, sh / size.h);
  const wPx = `${Math.max(1, Math.round(size.w * scale))}px`;
  const hPx = `${Math.max(1, Math.round(size.h * scale))}px`;
  if (gpu.style.width === wPx && gpu.style.height === hPx) return false;
  gpu.style.width = wPx;
  gpu.style.height = hPx;
  return true;
}

/** 手机横屏时工具栏在视觉上位于配方面板上方，同步 DOM 顺序让键盘/读屏焦点与视觉顺序一致，并移动不含焦点的节点避免焦点丢失。 */
export function syncEditorBarOrder(
  screen: HTMLElement | null,
  band: HTMLElement | null,
  bar: HTMLElement | null,
  phoneLandscape: boolean,
): void {
  if (!screen || !band || !bar || band.parentElement !== screen || bar.parentElement !== screen) return;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (phoneLandscape) {
    if (bar.nextElementSibling === band) return;
    if (active && bar.contains(active)) screen.insertBefore(band, bar.nextElementSibling);
    else screen.insertBefore(bar, band);
  } else if (band.nextElementSibling !== bar) {
    if (active && band.contains(active)) screen.insertBefore(bar, band.nextElementSibling);
    else screen.insertBefore(band, bar);
  }
}

const HIST_FAST_MISSES = 300;
const HIST_SLOW_MS = 250;

export interface HistPollerHost {
  engine(): Engine | null;
  token(): number;
  isStill(): boolean;
  isOpen(): boolean;
  isDragging(): boolean;
  widget(): HistWidget | null;
  fitStageCanvas(): void;
}

/** 直方图异步拉取与重试调度：避免在静止状态下反复读取显卡。 */
export class HistPoller {
  private busy = false;
  private again = false;
  private drawn = -1;
  private frame = 0;
  private timer = 0;
  private misses = 0;
  private readonly host: HistPollerHost;

  constructor(host: HistPollerHost) {
    this.host = host;
  }

  request(retry = false, fit = !retry): void {
    if (!this.host.engine() || this.host.isStill()) return;
    if (!retry) {
      if (fit && !this.host.isDragging()) this.host.fitStageCanvas();
      this.misses = 0;
      this.cancelRetry();
    }
    if (!this.host.isOpen()) {
      this.stop();
      return;
    }
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    this.again = false;
    const token = this.host.token();
    void this.count(token)
      .catch(() => false)
      .then((ok) => {
        this.busy = false;
        if (token !== this.host.token() || !this.host.isOpen()) return;
        this.misses = ok ? 0 : this.misses + 1;
        const engine = this.host.engine();
        if (ok && !this.again && !(engine && engine.contentVersion !== this.drawn)) return;
        this.cancelRetry();
        const next = (): void => {
          this.frame = 0;
          this.timer = 0;
          if (token === this.host.token() && this.host.isOpen()) this.request(true);
        };
        if (this.misses < HIST_FAST_MISSES) this.frame = requestAnimationFrame(next);
        else this.timer = window.setTimeout(next, HIST_SLOW_MS);
      });
  }

  stop(): void {
    this.again = false;
    this.cancelRetry();
  }

  private cancelRetry(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    if (this.timer) window.clearTimeout(this.timer);
    this.frame = 0;
    this.timer = 0;
  }

  private async count(token: number): Promise<boolean> {
    const engine = this.host.engine();
    if (!engine || token !== this.host.token() || !this.host.isOpen() || engine.pending) return false;
    const data = await engine.histogram();
    if (!data || token !== this.host.token() || !this.host.isOpen()) return false;
    this.drawn = data.version;
    drawHistCanvas(this.host.widget(), data.counts, data.samples, data.version);
    return true;
  }
}
