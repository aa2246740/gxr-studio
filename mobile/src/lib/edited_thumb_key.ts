// 成片缩略图视觉签名与带字节上限的通用 LRU 缓存（纯逻辑，不碰 DOM/WASM，Node 测试可直接导入）。

import { normalizeCreative, type CreativeSpec } from './creative_spec.ts';

const KNOB_KEYS = [
  'exposure_ev',
  'contrast',
  'highlight',
  'shadow',
  'whites',
  'black_point',
  'warm',
  'tint',
  'saturation',
  'vibrance',
  'texture',
  'clarity',
  'dehaze',
  'denoise_luma',
  'denoise_chroma',
  'vignette',
] as const;

type KnobKey = (typeof KNOB_KEYS)[number];
type CurvePts = ReadonlyArray<readonly [number, number]> | null | undefined;

export interface VisualThumbPhoto {
  id: string;
  version: number;
  choice: { unit: string; id: string } | null;
  recipeOff?: boolean;
  levels: ReadonlyMap<string, Readonly<Record<string, number>>>;
  lut: string | null;
  knobs: Readonly<Partial<Record<KnobKey, number>>>;
  curve?: { master?: CurvePts; r?: CurvePts; g?: CurvePts; b?: CurvePts } | null;
  creative?: CreativeSpec | null;
  geometry?: { straighten: number } | null;
  crop?: { preset: string; rect: readonly [number, number, number, number]; angle_deg: number } | null;
}

const CURVE_KEYS = ['master', 'r', 'g', 'b'] as const;

function isIdentityCurve(pts: ReadonlyArray<readonly [number, number]> | null | undefined): boolean {
  if (!pts || pts.length < 2) return true;
  if (pts.length === 2) {
    const [a, b] = pts;
    return Math.abs(a[0]) < 1e-6 && Math.abs(a[1]) < 1e-6 && Math.abs(b[0] - 1) < 1e-6 && Math.abs(b[1] - 1) < 1e-6;
  }
  return pts.every(([x, y]) => Math.abs(x - y) < 1e-6);
}

function normalizedCurve(
  curve: VisualThumbPhoto['curve'],
): Array<[string, Array<[number, number]>]> | null {
  if (!curve) return null;
  const out: Array<[string, Array<[number, number]>]> = [];
  for (const ch of CURVE_KEYS) {
    const pts = curve[ch];
    if (!pts || isIdentityCurve(pts)) continue;
    out.push([ch, pts.map(([x, y]) => [Number(x) || 0, Number(y) || 0])]);
  }
  return out.length ? out : null;
}

function isCropModified(crop: VisualThumbPhoto['crop']): boolean {
  if (!crop) return false;
  const [x, y, w, h] = crop.rect;
  return crop.preset !== 'original' || w < 0.999 || h < 0.999 || x > 0.001 || y > 0.001 || Math.abs(crop.angle_deg || 0) > 1e-4;
}

function resolveActiveLut(photo: VisualThumbPhoto, lutToken?: string | null): string | null {
  if (!photo.lut) return null;
  return lutToken === undefined ? photo.lut : (lutToken || null);
}

/** 是否存在会影响 3:2 缩略图画面的调色或几何编辑（刻意忽略边框、标志与时间戳；已删除 LUT 传 null 不计入）。 */
export function hasVisualEdits(photo: VisualThumbPhoto, lutToken?: string | null): boolean {
  const activeLut = resolveActiveLut(photo, lutToken);
  if (photo.choice !== null || Boolean(photo.recipeOff) || activeLut !== null) return true;
  for (const k of KNOB_KEYS) {
    if (Math.abs(Number(photo.knobs[k] ?? 0) || 0) > 1e-6) return true;
  }
  if (normalizedCurve(photo.curve) !== null) return true;
  if (normalizeCreative(photo.creative) !== null) return true;
  if (Math.abs(photo.geometry?.straighten ?? 0) > 1e-4) return true;
  return isCropModified(photo.crop);
}

/**
 * 仅覆盖视觉像素的失效键：不含 photo.rev、border、stamp、memory、exportedRev，
 * 避免改边框/时间戳或导出打勾时重复 GPU 读回，且撤销回原值时自动命中。
 * 传入 lutBook.renderToken（含输入/输出色彩空间、色域与范围）使任意色彩规格变更即时失效；
 * 已删除 LUT 传 null 按无 LUT 归一，防止继续命中旧成片小图。
 */
export function visualEditSignature(photo: VisualThumbPhoto, bookGen: number, lutToken?: string | null): string {
  const levels = photo.choice ? photo.levels.get(photo.choice.id) : undefined;
  const sortedLevels = levels
    ? Object.keys(levels)
        .sort()
        .map((k) => [k, Number(levels[k]) || 0])
    : null;
  const knobs = KNOB_KEYS.map((k) => Number(photo.knobs[k] ?? 0) || 0);
  const crop = isCropModified(photo.crop) && photo.crop
    ? [
        photo.crop.preset,
        Number(photo.crop.rect[0]) || 0,
        Number(photo.crop.rect[1]) || 0,
        Number(photo.crop.rect[2]) || 1,
        Number(photo.crop.rect[3]) || 1,
        Number(photo.crop.angle_deg) || 0,
      ]
    : null;
  const activeLut = resolveActiveLut(photo, lutToken);
  const creative = normalizeCreative(photo.creative);
  return JSON.stringify([
    bookGen,
    photo.choice ? [photo.choice.unit, photo.choice.id] : null,
    Boolean(photo.recipeOff),
    sortedLevels,
    activeLut,
    knobs,
    normalizedCurve(photo.curve),
    creative ? [creative.kind, creative.level ?? 2, creative.strength ?? null, creative.seed ?? null] : null,
    Number(photo.geometry?.straighten ?? 0) || 0,
    crop,
  ]);
}

export type EvictReason = 'evict' | 'replace' | 'delete' | 'clear';

/** 带字节上限的 LRU 缓存：淘汰或覆盖时自动回调 onEvict（用于关闭 ImageBitmap 并通知重画）。 */
export class BitmapByteLru<TKey, TVal> {
  private readonly map = new Map<TKey, { val: TVal; bytes: number }>();
  private total = 0;
  private pinned: TKey | null = null;
  private readonly limit: number;
  private readonly onEvict: (val: TVal, key: TKey, reason: EvictReason) => void;

  constructor(limitBytes: number, onEvict: (val: TVal, key: TKey, reason: EvictReason) => void) {
    this.limit = Math.max(0, limitBytes);
    this.onEvict = onEvict;
  }

  bytes(): number {
    return this.total;
  }

  size(): number {
    return this.map.size;
  }

  keys(): TKey[] {
    return [...this.map.keys()];
  }

  setPinned(key: TKey | null): void {
    this.pinned = key;
    this.trim();
  }

  get(key: TKey): TVal | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.val;
  }

  peek(key: TKey): TVal | null {
    return this.map.get(key)?.val ?? null;
  }

  put(key: TKey, val: TVal, bytes: number): void {
    const safeBytes = Math.max(1, Math.floor(bytes));
    const prev = this.map.get(key);
    if (prev) {
      this.map.delete(key);
      this.total -= prev.bytes;
      this.onEvict(prev.val, key, 'replace');
    }
    if (safeBytes > this.limit && key !== this.pinned) {
      this.onEvict(val, key, 'evict');
      return;
    }
    this.map.set(key, { val, bytes: safeBytes });
    this.total += safeBytes;
    this.trim();
  }

  delete(key: TKey): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    this.map.delete(key);
    this.total -= entry.bytes;
    this.onEvict(entry.val, key, 'delete');
    return true;
  }

  clear(): void {
    for (const [key, entry] of this.map.entries()) this.onEvict(entry.val, key, 'clear');
    this.map.clear();
    this.total = 0;
  }

  private trim(): void {
    if (this.total <= this.limit) return;
    for (const [key, entry] of [...this.map.entries()]) {
      if (this.total <= this.limit) break;
      if (key === this.pinned) continue;
      this.map.delete(key);
      this.total -= entry.bytes;
      this.onEvict(entry.val, key, 'evict');
    }
  }
}
