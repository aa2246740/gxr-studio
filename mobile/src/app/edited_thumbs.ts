// 成片缩略图内存缓存与统一取图入口（轻量模块，不拉入 WebGPU / 导出代码，保持首屏 main.js 精简）。
// 绝不替换原始 photo.bitmap（它还要作为无配方 JPG 源、裁剪底图与装饰底图）。

import { BitmapByteLru, hasVisualEdits, visualEditSignature } from '../lib/edited_thumb_key';
import { isComputer } from '../lib/save_mode';
import type { Photo } from './model';

interface CachedThumb {
  version: number;
  sig: string;
  bitmap: ImageBitmap;
}

const MOBILE_LIMIT_BYTES = 48 * 1024 * 1024;
const DESKTOP_LIMIT_BYTES = 96 * 1024 * 1024;

function thumbBytes(bmp: ImageBitmap): number {
  return Math.max(1, bmp.width) * Math.max(1, bmp.height) * 4;
}

const cache = new BitmapByteLru<string, CachedThumb>(
  isComputer() ? DESKTOP_LIMIT_BYTES : MOBILE_LIMIT_BYTES,
  (entry, key, reason) => {
    try {
      entry.bitmap.close();
    } catch {
      /* 已关闭则忽略 */
    }
    if (reason === 'evict') queueMicrotask(() => emit(key, 'clear'));
  },
);

export type ThumbChangeReason = 'store' | 'clear';

const listeners = new Set<(photoId: string, reason: ThumbChangeReason) => void>();

export function onEditedThumbChange(fn: (photoId: string, reason: ThumbChangeReason) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(photoId: string, reason: ThumbChangeReason): void {
  for (const fn of [...listeners]) fn(photoId, reason);
}

export function pinEditedThumb(photoId: string | null): void {
  cache.setPinned(photoId);
}

export function storeEditedThumb(photoId: string, version: number, sig: string, bitmap: ImageBitmap): void {
  if (bitmap.width <= 0 || bitmap.height <= 0) {
    bitmap.close();
    return;
  }
  cache.put(photoId, { version, sig, bitmap }, thumbBytes(bitmap));
  emit(photoId, 'store');
}

export interface LutTokenLookup {
  get(cubeId: string): unknown;
  renderToken(cubeId: string): string;
}

/** 返回照片当前有效 LUT 的完整渲染令牌（覆盖全部输入/输出色彩规格）；无 LUT 或已删除返回 null。 */
export function activeLutToken(
  photo: { lut: string | null } | null | undefined,
  lutBook: LutTokenLookup | null | undefined,
): string | null {
  if (!photo?.lut) return null;
  if (!lutBook) return photo.lut;
  return lutBook.get(photo.lut) ? lutBook.renderToken(photo.lut) : null;
}

export function hasMatchingEditedThumb(photo: Photo, bookGen: number, lutToken?: string | null): boolean {
  const entry = cache.peek(photo.id);
  if (!entry || entry.version !== photo.version || entry.bitmap.width <= 0) return false;
  return entry.sig === visualEditSignature(photo, bookGen, lutToken);
}

export function forgetEditedThumb(photoId: string, notify = false): void {
  if (cache.delete(photoId) && notify) emit(photoId, 'clear');
}

export function clearEditedThumbs(notify = false): void {
  const ids = notify ? cache.keys() : [];
  cache.clear();
  for (const id of ids) emit(id, 'clear');
}

/** 仅淘汰并通知受影响的成片小图（例如某个 LUT 被删除、重导或更改色彩空间规格；无关导入与改名不受影响）。 */
export function pruneEditedThumbs(shouldDrop: (photoId: string) => boolean, notify = true): void {
  const dropped: string[] = [];
  for (const id of cache.keys()) {
    if (shouldDrop(id) && cache.delete(id)) dropped.push(id);
  }
  if (notify) for (const id of dropped) emit(id, 'clear');
}

/** 网格、胶片条、套用确认小图与导出缩略图共用的取图入口。 */
export function displayThumbOf(
  photo: Photo,
  bookGen: number,
  lutToken?: string | null,
): { bitmap: ImageBitmap | null; edited: boolean } {
  const visual = hasVisualEdits(photo, lutToken);
  const rawFallback = !photo.bitmap && photo.dng !== null;
  if (visual || rawFallback) {
    const entry = cache.get(photo.id);
    if (
      entry &&
      entry.version === photo.version &&
      entry.bitmap.width > 0 &&
      entry.sig === visualEditSignature(photo, bookGen, lutToken)
    ) {
      return { bitmap: entry.bitmap, edited: visual };
    }
  }
  return { bitmap: photo.bitmap, edited: false };
}

export function displayBitmapOf(photo: Photo, bookGen: number, lutToken?: string | null): ImageBitmap | null {
  return displayThumbOf(photo, bookGen, lutToken).bitmap;
}
