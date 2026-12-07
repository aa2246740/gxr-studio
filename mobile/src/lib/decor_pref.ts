// 记住上次显式修改的边框样式细节与时间戳偏好（localStorage，隐私模式安全回退到内存）。
// 仅记录用户实际改动过的字段，不覆盖未触碰的样式默认，也不触碰 logo（由 frame_logo_pref.ts 单独负责）。
// 纯逻辑模块，不碰 DOM 或 WASM，Node 单元测试可直接导入。

import {
  DEFAULT_FRAME,
  DEFAULT_STAMP,
  OUTPUT_RATIOS,
  STAMP_FORMATS,
  STYLE_OPTIONS,
  type FilmFmt,
  type FrameColor,
  type FrameSpec,
  type FrameStyle,
  type FrameWeight,
  type OutputRatio,
  type StampColor,
  type StampContent,
  type StampCorner,
  type StampDateFormat,
  type StampFont,
  type StampPlacement,
  type StampSize,
  type StampSpec,
  type TableBg,
} from './frame_spec.ts';

export const FRAME_PREF_KEY = 'gxr.mobile.frame_pref';
export const STAMP_PREF_KEY = 'gxr.mobile.stamp_pref';

export type FilmOnlyFmt = '135' | '120';
export type InstantOnlyFmt = 'polaroid' | 'instax_square' | 'instax_wide' | 'instax_mini';

export interface FramePref {
  /** 常规样式（white 默认）的颜色偏好。 */
  color?: FrameColor;
  /** 奶油底默认样式（thin_keyline / slide_mount）的独立颜色偏好，避免常规样式改色破坏其默认色调。 */
  cream_color?: FrameColor;
  weight?: FrameWeight;
  output_ratio?: OutputRatio;
  show_params?: boolean;
  show_date?: boolean;
  model?: boolean;
  fmt_film?: FilmOnlyFmt;
  fmt_instant?: InstantOnlyFmt;
  table?: TableBg;
}

export interface StampPref {
  content?: StampContent;
  date_format?: StampDateFormat;
  show_time?: boolean;
  font?: StampFont;
  color?: StampColor;
  size?: StampSize;
  corner?: StampCorner;
  glow?: boolean;
  placement?: StampPlacement;
}

const VALID_COLORS = new Set<string>(['white', 'black', 'cream']);
const VALID_WEIGHTS = new Set<string>(['thin', 'medium', 'thick']);
const VALID_RATIOS = new Set<string>(Object.keys(OUTPUT_RATIOS));
const VALID_FILM_FMTS = new Set<string>(['135', '120']);
const VALID_INSTANT_FMTS = new Set<string>(['polaroid', 'instax_square', 'instax_wide', 'instax_mini']);
const VALID_TABLES = new Set<string>(['light', 'black']);

const VALID_STAMP_CONTENT = new Set<string>(['date', 'text', 'date+text']);
const VALID_STAMP_FORMATS = new Set<string>(STAMP_FORMATS);
const VALID_STAMP_FONTS = new Set<string>(['seg7', 'typewriter', 'sans']);
const VALID_STAMP_COLORS = new Set<string>(['orange', 'red', 'yellow', 'white']);
const VALID_STAMP_SIZES = new Set<string>(['small', 'medium', 'large']);
const VALID_STAMP_CORNERS = new Set<string>(['tl', 'tr', 'bl', 'br']);
const VALID_STAMP_PLACEMENTS = new Set<string>(['photo', 'border']);

function isCreamDefaultStyle(style: FrameStyle): boolean {
  return style === 'thin_keyline' || style === 'slide_mount';
}

interface ScopedMem {
  ref: unknown;
  values: Map<string, string>;
  active: Set<string>;
}

const mem: ScopedMem = { ref: null, values: new Map(), active: new Set() };

function getStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function syncScope(s: Storage | null): void {
  const ref = s ?? null;
  if (ref !== mem.ref) {
    mem.ref = ref;
    mem.values.clear();
    mem.active.clear();
  }
}

function readRaw(key: string): string | null {
  const s = getStorage();
  syncScope(s);
  if (!s || mem.active.has(key)) return mem.values.get(key) ?? null;
  try {
    return s.getItem(key);
  } catch {
    return mem.values.get(key) ?? null;
  }
}

function writeRaw(key: string, value: string): void {
  const s = getStorage();
  syncScope(s);
  if (!s) {
    mem.values.set(key, value);
    mem.active.add(key);
    return;
  }
  try {
    s.setItem(key, value);
    mem.values.delete(key);
    mem.active.delete(key);
  } catch {
    mem.values.set(key, value);
    mem.active.add(key);
  }
}

/** 仅用于单元测试重置隐私模式内存回退状态。 */
export function resetDecorPrefMemoryForTest(): void {
  mem.ref = null;
  mem.values.clear();
  mem.active.clear();
}

export function loadFramePref(): FramePref | null {
  const raw = readRaw(FRAME_PREF_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    const out: FramePref = {};
    if (typeof o.color === 'string' && VALID_COLORS.has(o.color)) out.color = o.color as FrameColor;
    if (typeof o.cream_color === 'string' && VALID_COLORS.has(o.cream_color)) {
      out.cream_color = o.cream_color as FrameColor;
    }
    if (typeof o.weight === 'string' && VALID_WEIGHTS.has(o.weight)) out.weight = o.weight as FrameWeight;
    if (typeof o.output_ratio === 'string' && VALID_RATIOS.has(o.output_ratio)) {
      out.output_ratio = o.output_ratio as OutputRatio;
    }
    if (typeof o.show_params === 'boolean') out.show_params = o.show_params;
    if (typeof o.show_date === 'boolean') out.show_date = o.show_date;
    if (typeof o.model === 'boolean') out.model = o.model;
    if (typeof o.fmt_film === 'string' && VALID_FILM_FMTS.has(o.fmt_film)) {
      out.fmt_film = o.fmt_film as FilmOnlyFmt;
    }
    if (typeof o.fmt_instant === 'string' && VALID_INSTANT_FMTS.has(o.fmt_instant)) {
      out.fmt_instant = o.fmt_instant as InstantOnlyFmt;
    }
    if (typeof o.table === 'string' && VALID_TABLES.has(o.table)) out.table = o.table as TableBg;
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/** 记录用户显式修改的边框细节字段（刻意跳过 text 与 logo 相关字段）。 */
export function saveFramePrefPatch(style: FrameStyle, patch: Partial<FrameSpec>): void {
  if (style === 'none') return;
  const next: FramePref = { ...(loadFramePref() ?? {}) };
  let touched = false;
  if (patch.color !== undefined && VALID_COLORS.has(patch.color)) {
    if (isCreamDefaultStyle(style)) next.cream_color = patch.color;
    else next.color = patch.color;
    touched = true;
  }
  if (patch.weight !== undefined && VALID_WEIGHTS.has(patch.weight)) {
    next.weight = patch.weight;
    touched = true;
  }
  if (patch.output_ratio !== undefined && VALID_RATIOS.has(patch.output_ratio)) {
    next.output_ratio = patch.output_ratio;
    touched = true;
  }
  if (typeof patch.show_params === 'boolean') {
    next.show_params = patch.show_params;
    touched = true;
  }
  if (typeof patch.show_date === 'boolean') {
    next.show_date = patch.show_date;
    touched = true;
  }
  if (typeof patch.model === 'boolean') {
    next.model = patch.model;
    touched = true;
  }
  if (patch.fmt !== undefined) {
    if (style === 'instant' && VALID_INSTANT_FMTS.has(patch.fmt)) {
      next.fmt_instant = patch.fmt as InstantOnlyFmt;
      touched = true;
    } else if (style === 'film' && VALID_FILM_FMTS.has(patch.fmt)) {
      next.fmt_film = patch.fmt as FilmOnlyFmt;
      touched = true;
    }
  }
  if (patch.table !== undefined && VALID_TABLES.has(patch.table)) {
    next.table = patch.table;
    touched = true;
  }
  if (touched) writeRaw(FRAME_PREF_KEY, JSON.stringify(next));
}

/**
 * 仅在照片从未加边框（style === 'none'）首次切入某边框样式时，将已记住的细节偏好继承到仍为默认值的字段。
 * 已选边框的照片之间切换样式或粘贴导入的照片不会被覆写。
 */
export function resolveInheritedFramePref(
  prev: FrameSpec,
  nextStyle: FrameStyle,
  pref: FramePref | null,
): Partial<FrameSpec> | null {
  if (!pref || prev.style !== 'none' || nextStyle === 'none') return null;
  const opts = STYLE_OPTIONS[nextStyle];
  const patch: Partial<FrameSpec> = {};
  if (opts.includes('color')) {
    // thin_keyline / slide_mount 会被 selectFrame 无条件改写成 cream，残留的 prev.color 本身留不住，不应挡住 cream_color 继承。
    if (isCreamDefaultStyle(nextStyle)) {
      if (pref.cream_color !== undefined) patch.color = pref.cream_color;
    } else if (prev.color === DEFAULT_FRAME.color && pref.color !== undefined) {
      patch.color = pref.color;
    }
  }
  if (opts.includes('weight') && prev.weight === DEFAULT_FRAME.weight && pref.weight !== undefined) {
    patch.weight = pref.weight;
  }
  if (opts.includes('output_ratio') && prev.output_ratio === DEFAULT_FRAME.output_ratio && pref.output_ratio !== undefined) {
    patch.output_ratio = pref.output_ratio;
  }
  if (opts.includes('show_params') && prev.show_params === DEFAULT_FRAME.show_params && pref.show_params !== undefined) {
    patch.show_params = pref.show_params;
  }
  if (opts.includes('show_date') && prev.show_date === DEFAULT_FRAME.show_date && pref.show_date !== undefined) {
    patch.show_date = pref.show_date;
  }
  if (nextStyle === 'leica' && prev.model === DEFAULT_FRAME.model && pref.model !== undefined) {
    patch.model = pref.model;
  }
  if (opts.includes('fmt')) {
    const fmt: FilmFmt | undefined = nextStyle === 'instant' ? pref.fmt_instant : nextStyle === 'film' ? pref.fmt_film : undefined;
    if (fmt !== undefined) patch.fmt = fmt;
  }
  if (opts.includes('table') && prev.table === DEFAULT_FRAME.table && pref.table !== undefined) {
    patch.table = pref.table;
  }
  return Object.keys(patch).length ? patch : null;
}

export function loadStampPref(): StampPref | null {
  const raw = readRaw(STAMP_PREF_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    const out: StampPref = {};
    if (typeof o.content === 'string' && VALID_STAMP_CONTENT.has(o.content)) {
      out.content = o.content as StampContent;
    }
    if (typeof o.date_format === 'string' && VALID_STAMP_FORMATS.has(o.date_format)) {
      out.date_format = o.date_format as StampDateFormat;
    }
    if (typeof o.show_time === 'boolean') out.show_time = o.show_time;
    if (typeof o.font === 'string' && VALID_STAMP_FONTS.has(o.font)) out.font = o.font as StampFont;
    if (typeof o.color === 'string' && VALID_STAMP_COLORS.has(o.color)) out.color = o.color as StampColor;
    if (typeof o.size === 'string' && VALID_STAMP_SIZES.has(o.size)) out.size = o.size as StampSize;
    if (typeof o.corner === 'string' && VALID_STAMP_CORNERS.has(o.corner)) out.corner = o.corner as StampCorner;
    if (typeof o.glow === 'boolean') out.glow = o.glow;
    if (typeof o.placement === 'string' && VALID_STAMP_PLACEMENTS.has(o.placement)) {
      out.placement = o.placement as StampPlacement;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/** 记录用户显式修改的时间戳偏好（刻意跳过 enabled、text 与 date_override）。 */
export function saveStampPrefPatch(patch: Partial<StampSpec>): void {
  const next: StampPref = { ...(loadStampPref() ?? {}) };
  let touched = false;
  if (patch.content !== undefined && VALID_STAMP_CONTENT.has(patch.content)) {
    next.content = patch.content;
    touched = true;
  }
  if (patch.date_format !== undefined && VALID_STAMP_FORMATS.has(patch.date_format)) {
    next.date_format = patch.date_format;
    touched = true;
  }
  if (typeof patch.show_time === 'boolean') {
    next.show_time = patch.show_time;
    touched = true;
  }
  if (patch.font !== undefined && VALID_STAMP_FONTS.has(patch.font)) {
    next.font = patch.font;
    touched = true;
  }
  if (patch.color !== undefined && VALID_STAMP_COLORS.has(patch.color)) {
    next.color = patch.color;
    touched = true;
  }
  if (patch.size !== undefined && VALID_STAMP_SIZES.has(patch.size)) {
    next.size = patch.size;
    touched = true;
  }
  if (patch.corner !== undefined && VALID_STAMP_CORNERS.has(patch.corner)) {
    next.corner = patch.corner;
    touched = true;
  }
  if (typeof patch.glow === 'boolean') {
    next.glow = patch.glow;
    touched = true;
  }
  if (patch.placement !== undefined && VALID_STAMP_PLACEMENTS.has(patch.placement)) {
    next.placement = patch.placement;
    touched = true;
  }
  if (touched) writeRaw(STAMP_PREF_KEY, JSON.stringify(next));
}

/**
 * 仅在照片从未开启时间戳（enabled === false）切为开启（patch.enabled === true）时继承偏好：
 * 本次 patch 显式指定的字段优先，照片自身已经改过的非默认字段也不被覆盖。
 * 非拍立得边框不自动继承 placement: 'border'。
 */
export function resolveInheritedStampPref(
  prev: StampSpec,
  patch: Partial<StampSpec>,
  pref: StampPref | null,
  borderStyle: FrameStyle,
): Partial<StampSpec> | null {
  if (!pref || prev.enabled || patch.enabled !== true) return null;
  const out: Partial<StampSpec> = {};
  if (patch.content === undefined && prev.content === DEFAULT_STAMP.content && pref.content !== undefined) {
    out.content = pref.content;
  }
  if (patch.date_format === undefined && prev.date_format === DEFAULT_STAMP.date_format && pref.date_format !== undefined) {
    out.date_format = pref.date_format;
  }
  if (patch.show_time === undefined && prev.show_time === DEFAULT_STAMP.show_time && pref.show_time !== undefined) {
    out.show_time = pref.show_time;
  }
  if (patch.font === undefined && prev.font === DEFAULT_STAMP.font && pref.font !== undefined) {
    out.font = pref.font;
  }
  if (patch.color === undefined && prev.color === DEFAULT_STAMP.color && pref.color !== undefined) {
    out.color = pref.color;
  }
  if (patch.size === undefined && prev.size === DEFAULT_STAMP.size && pref.size !== undefined) {
    out.size = pref.size;
  }
  if (patch.corner === undefined && prev.corner === DEFAULT_STAMP.corner && pref.corner !== undefined) {
    out.corner = pref.corner;
  }
  if (patch.glow === undefined && prev.glow === DEFAULT_STAMP.glow && pref.glow !== undefined) {
    out.glow = pref.glow;
  }
  if (
    patch.placement === undefined &&
    prev.placement === DEFAULT_STAMP.placement &&
    pref.placement !== undefined &&
    (pref.placement === 'photo' || borderStyle === 'instant')
  ) {
    out.placement = pref.placement;
  }
  return Object.keys(out).length ? out : null;
}
