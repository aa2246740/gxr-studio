// 相机 JPG / 内嵌预览：先按舞台的尺寸和裁切画到底图，再把创意处理交给 WASM。
import { applyCreative } from '../core/api';
import { normalizeCreative, type CreativeSpec } from '../lib/creative_spec';
import { rectFromArray } from '../lib/crop';
import type { Photo } from './model';

function drawStill(still: HTMLCanvasElement, bitmap: ImageBitmap, photo: Photo, angle: number, uncropped: boolean) {
  const rect = !uncropped && photo.crop ? rectFromArray(photo.crop.rect) : null;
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
  if (!ctx) throw new Error('无法绘制预览');
  ctx.clearRect(0, 0, bw, bh);
  if (Math.abs(angle) < 1e-6 && !rect) {
    ctx.drawImage(bitmap, 0, 0, bw, bh);
    return ctx;
  }
  ctx.save();
  ctx.translate(baseW / 2 - bx, baseH / 2 - by);
  if (Math.abs(angle) >= 1e-6) ctx.rotate((angle * Math.PI) / 180);
  ctx.drawImage(bitmap, -baseW / 2, -baseH / 2, baseW, baseH);
  ctx.restore();
  return ctx;
}

async function filter(ctx: CanvasRenderingContext2D, spec: CreativeSpec): Promise<ImageData> {
  const { width, height } = ctx.canvas;
  return applyCreative(ctx.getImageData(0, 0, width, height), spec);
}

// 一次只转移一帧。拖动、按住看原图或换片时，已在途的旧帧不能覆盖最新画面。
export class StillPreview {
  private generation = 0;
  private paintedRev = 0;
  private busy = false;
  private next?: () => Promise<void>;
  private activeStill: HTMLCanvasElement | null = null;
  private lastStill: HTMLCanvasElement | null = null;
  private lastPhotoId = '';
  private lastVersion = -1;
  private lastBitmap: ImageBitmap | null = null;
  private lastGeomKey = '';

  cancel(): void {
    this.generation++;
    this.next = undefined;
  }

  reset(): void {
    this.cancel();
    this.lastStill = null;
    this.lastBitmap = null;
  }

  paint(
    still: HTMLCanvasElement,
    bitmap: ImageBitmap,
    photo: Photo,
    angle: number,
    uncropped: boolean,
    holding: boolean,
    onPainted?: () => void,
  ): void {
    this.cancel();
    const generation = this.generation;
    const spec = holding ? null : normalizeCreative(photo.creative);
    const geomKey = `${uncropped ? 1 : 0}:${Math.round(angle * 1000)}:${photo.crop ? photo.crop.rect.join(',') : ''}`;
    const sameBase =
      still === this.lastStill &&
      still.width > 0 &&
      still.height > 0 &&
      still.dataset.paintRev !== undefined &&
      photo.id === this.lastPhotoId &&
      photo.version === this.lastVersion &&
      bitmap === this.lastBitmap &&
      geomKey === this.lastGeomKey;
    if (!spec || !sameBase) {
      drawStill(still, bitmap, photo, angle, uncropped);
      this.lastStill = still;
      this.lastPhotoId = photo.id;
      this.lastVersion = photo.version;
      this.lastBitmap = bitmap;
      this.lastGeomKey = geomKey;
      still.dataset.paintRev = String(++this.paintedRev);
    }
    if (!spec) {
      if (!this.busy) still.dataset.paintBusy = '0';
      if (!holding) onPainted?.();
      return;
    }
    this.activeStill = still;
    still.dataset.paintBusy = '1';
    this.next = async () => {
      const base = document.createElement('canvas');
      const ctx = drawStill(base, bitmap, photo, angle, uncropped);
      const result = await filter(ctx, spec);
      if (this.generation !== generation) return;
      if (still.width !== result.width) still.width = result.width;
      if (still.height !== result.height) still.height = result.height;
      still.getContext('2d')?.putImageData(result, 0, 0);
      this.lastStill = still;
      this.lastPhotoId = photo.id;
      this.lastVersion = photo.version;
      this.lastBitmap = bitmap;
      this.lastGeomKey = geomKey;
      still.dataset.paintRev = String(++this.paintedRev);
      onPainted?.();
    };
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.next) {
        const task = this.next;
        this.next = undefined;
        try {
          await task();
        } catch {
          // 照片已关闭或 Worker 不可用时保留上一帧。
        }
      }
    } finally {
      this.busy = false;
      if (!this.next && this.activeStill) this.activeStill.dataset.paintBusy = '0';
    }
  }
}

export async function creativeThumb(photo: Photo, bitmap: ImageBitmap, edge: number): Promise<ImageBitmap> {
  const spec = normalizeCreative(photo.creative);
  if (!spec) throw new Error('未选择创意效果');
  const canvas = document.createElement('canvas');
  const ctx = drawStill(canvas, bitmap, photo, photo.geometry.straighten, false);
  const pixels = await filter(ctx, spec);
  const scale = Math.min(1, edge / Math.max(canvas.width, canvas.height));
  return createImageBitmap(pixels, {
    resizeWidth: Math.max(1, Math.round(canvas.width * scale)),
    resizeHeight: Math.max(1, Math.round(canvas.height * scale)),
    resizeQuality: 'high',
  });
}
