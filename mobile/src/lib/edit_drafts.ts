// 每张照片的有界本地编辑草稿（localStorage LRU，不改动 IndexedDB v4 结构）。
// 仅存纯编辑参数，键为 stem + size + lastModified 的不可逆 64 位哈希（不存明文文件名、照片字节或 EXIF）。
// 恢复一律经网格非阻塞提示条由用户确认触发，绝不在重选文件时静默覆写原图。
// 纯逻辑模块，不碰 DOM 或 WASM，Node 单元测试可直接导入。

import { cloneCrop, type CropState, type GeometryState } from './crop.ts';
import { normalizePick, type PickStatus } from './cull.ts';
import { normalizeCreative, type CreativeSpec } from './creative_spec.ts';
import { curveJson, type CurveMap } from './export_request.ts';
import {
  DEFAULT_FRAME,
  DEFAULT_STAMP,
  normalizeFrame,
  normalizeStamp,
  type FrameSpec,
  type StampSpec,
} from './frame_spec.ts';
import type { Choice } from './recipes.ts';

export const EDIT_DRAFTS_KEY = 'gxr.mobile.edit_drafts_v1';
export const MAX_DRAFTS = 150;
export const MAX_DRAFT_BYTES = 200 * 1024;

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

export interface DraftFileMeta {
  size: number;
  lastModified: number;
}

export interface DraftPhotoLike {
  stem: string;
  jpg: DraftFileMeta | null;
  dng: DraftFileMeta | null;
  diptych?: boolean;
  status?: string;
  rev: number;
  choice: Choice | null;
  recipeOff?: boolean;
  levels: Map<string, Record<string, number>>;
  memory: Map<string, Record<string, number>>;
  lut: string | null;
  knobs: Record<KnobKey, number>;
  curve: CurveMap | null;
  creative?: CreativeSpec | null;
  geometry: GeometryState;
  crop: CropState | null;
  border: FrameSpec;
  stamp: StampSpec;
  pick?: PickStatus;
}

const VALID_UNITS = new Set<string>(['jlaunch', 'l08firm', 'qlaunch']);

function isValidUnit(u: unknown): u is Choice['unit'] {
  return typeof u === 'string' && VALID_UNITS.has(u);
}

export interface EditDraftEntry {
  v: 1;
  at: number;
  choice?: Choice | null;
  recipeOff?: boolean;
  levels?: Record<string, Record<string, number>>;
  memory?: Record<string, Record<string, number>>;
  lut?: string | null;
  knobs?: Partial<Record<KnobKey, number>>;
  curve?: CurveMap | null;
  creative?: CreativeSpec | null;
  straighten?: number;
  crop?: CropState | null;
  border?: FrameSpec;
  stamp?: StampSpec;
  pick?: 'keep' | 'reject';
}

type DraftMap = Record<string, EditDraftEntry>;

function getStorage(override?: Storage | null): Storage | null {
  if (override !== undefined) return override;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 同步 64 位非明文散列（cyrb53），避免在 HTTP 局域网依赖 WebCrypto，也避免向 localStorage 写明文文件名。 */
function hashString(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 2654435761);
    h2 = Math.imul(h2 ^ b, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(36).padStart(7, '0')}${(h1 >>> 0).toString(36).padStart(7, '0')}`;
}

/** 由 stem + JPG/DNG 的 size 与 lastModified 构造不可逆草稿键；无任何文件句柄时返回 null。 */
export function draftKeyOf(photo: Pick<DraftPhotoLike, 'stem' | 'jpg' | 'dng'>): string | null {
  if (!photo.jpg && !photo.dng) return null;
  const stem = photo.stem.trim().toLowerCase();
  const j = photo.jpg ? `${photo.jpg.size}:${photo.jpg.lastModified}` : '-';
  const d = photo.dng ? `${photo.dng.size}:${photo.dng.lastModified}` : '-';
  return hashString(`${stem}|j:${j}|d:${d}`);
}

function isCropModified(crop: CropState | null | undefined): crop is CropState {
  if (!crop) return false;
  const [x, y, w, h] = crop.rect;
  return (
    crop.preset !== 'original' ||
    w < 0.999 ||
    h < 0.999 ||
    x > 0.001 ||
    y > 0.001 ||
    Math.abs(crop.angle_deg || 0) > 1e-4
  );
}

function cleanLevelsMap(map: ReadonlyMap<string, Readonly<Record<string, number>>>): Record<string, Record<string, number>> | undefined {
  const out: Record<string, Record<string, number>> = {};
  for (const [cardId, vals] of map) {
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(vals)) {
      if (typeof v === 'number' && Number.isFinite(v)) clean[k] = v;
    }
    if (Object.keys(clean).length) out[cardId] = clean;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseLevelsObj(raw: unknown): Map<string, Record<string, number>> {
  const out = new Map<string, Record<string, number>>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [cardId, vals] of Object.entries(raw as Record<string, unknown>)) {
    if (!vals || typeof vals !== 'object' || Array.isArray(vals)) continue;
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(vals as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) clean[k] = v;
    }
    if (Object.keys(clean).length) out.set(cardId, clean);
  }
  return out;
}

/** 抽取照片的非默认编辑参数；完全未改动（或已重置回默认）时返回 null。 */
export function buildDraftEntry(photo: DraftPhotoLike, now = Date.now()): EditDraftEntry | null {
  const entry: EditDraftEntry = { v: 1, at: now };
  let hasAny = false;
  if (photo.choice && photo.dng && !photo.diptych) {
    entry.choice = { unit: photo.choice.unit, id: photo.choice.id };
    hasAny = true;
  }
  if (photo.recipeOff && photo.dng && !photo.diptych) {
    entry.recipeOff = true;
    hasAny = true;
  }
  const levels = cleanLevelsMap(photo.levels);
  if (levels && entry.choice) entry.levels = levels;
  const memory = cleanLevelsMap(photo.memory);
  if (memory && photo.dng && !photo.diptych) entry.memory = memory;
  if (photo.lut) {
    entry.lut = photo.lut;
    hasAny = true;
  }
  const knobs: Partial<Record<KnobKey, number>> = {};
  for (const k of KNOB_KEYS) {
    const v = Number(photo.knobs[k] ?? 0) || 0;
    if (Math.abs(v) > 1e-6) {
      knobs[k] = v;
      hasAny = true;
    }
  }
  if (Object.keys(knobs).length) entry.knobs = knobs;
  const curve = curveJson(photo.curve);
  if (curve) {
    entry.curve = curve;
    hasAny = true;
  }
  const creative = normalizeCreative(photo.creative);
  if (creative) {
    entry.creative = creative;
    hasAny = true;
  }
  const straighten = Number(photo.geometry?.straighten ?? 0) || 0;
  if (Math.abs(straighten) > 1e-4) {
    entry.straighten = straighten;
    hasAny = true;
  }
  if (isCropModified(photo.crop)) {
    entry.crop = cloneCrop(photo.crop);
    hasAny = true;
  }
  if (photo.border && photo.border.style !== 'none') {
    entry.border = { ...photo.border };
    hasAny = true;
  }
  if (photo.stamp && photo.stamp.enabled) {
    entry.stamp = { ...photo.stamp };
    hasAny = true;
  }
  const pick = normalizePick(photo.pick);
  if (pick) {
    entry.pick = pick;
    hasAny = true;
  }
  return hasAny ? entry : null;
}

function validCrop(raw: unknown): CropState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.preset !== 'string' || !Array.isArray(o.rect) || o.rect.length !== 4) return null;
  const nums = o.rect.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [x, y, w, h] = nums;
  if (w <= 0 || h <= 0 || x < -0.01 || y < -0.01 || w > 1.01 || h > 1.01) return null;
  const angle = typeof o.angle_deg === 'number' && Number.isFinite(o.angle_deg) ? o.angle_deg : 0;
  const candidate: CropState = { preset: o.preset, rect: [x, y, w, h], angle_deg: angle };
  return isCropModified(candidate) ? candidate : null;
}

function sanitizeEntry(raw: unknown): EditDraftEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.v !== 1 || typeof o.at !== 'number' || !Number.isFinite(o.at)) return null;
  const out: EditDraftEntry = { v: 1, at: o.at };
  let hasAny = false;
  if (o.choice && typeof o.choice === 'object' && !Array.isArray(o.choice)) {
    const c = o.choice as Record<string, unknown>;
    if (isValidUnit(c.unit) && typeof c.id === 'string' && c.id) {
      out.choice = { unit: c.unit, id: c.id };
      hasAny = true;
    }
  }
  if (o.recipeOff === true) {
    out.recipeOff = true;
    hasAny = true;
  }
  const levels = parseLevelsObj(o.levels);
  if (levels.size) out.levels = Object.fromEntries(levels);
  const memory = parseLevelsObj(o.memory);
  if (memory.size) out.memory = Object.fromEntries(memory);
  if (typeof o.lut === 'string' && o.lut.length > 0 && o.lut.length <= 128) {
    out.lut = o.lut;
    hasAny = true;
  }
  if (o.knobs && typeof o.knobs === 'object' && !Array.isArray(o.knobs)) {
    const src = o.knobs as Record<string, unknown>;
    const clean: Partial<Record<KnobKey, number>> = {};
    for (const k of KNOB_KEYS) {
      const rawValue = src[k];
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) continue;
      let value = rawValue;
      if (k === 'denoise_luma' || k === 'denoise_chroma') {
        value = Math.max(0, Math.min(100, value));
      } else if (k === 'whites' || k === 'texture' || k === 'clarity' || k === 'dehaze') {
        value = Math.max(-100, Math.min(100, value));
      }
      if (Math.abs(value) <= 1e-6) continue;
      clean[k] = value;
      hasAny = true;
    }
    if (Object.keys(clean).length) out.knobs = clean;
  }
  if (o.curve && typeof o.curve === 'object' && !Array.isArray(o.curve)) {
    const rawCurve = o.curve as Record<string, unknown>;
    const cleanCurve: CurveMap = {};
    for (const ch of ['master', 'r', 'g', 'b'] as const) {
      const pts = rawCurve[ch];
      if (!Array.isArray(pts) || pts.length < 2) continue;
      const valid = pts.every(
        (p) =>
          Array.isArray(p) &&
          p.length === 2 &&
          typeof p[0] === 'number' &&
          typeof p[1] === 'number' &&
          Number.isFinite(p[0]) &&
          Number.isFinite(p[1]),
      );
      if (valid) cleanCurve[ch] = pts as [number, number][];
    }
    const c = curveJson(cleanCurve);
    if (c) {
      out.curve = c;
      hasAny = true;
    }
  }
  const creative = normalizeCreative(o.creative);
  if (creative) {
    out.creative = creative;
    hasAny = true;
  }
  if (typeof o.straighten === 'number' && Number.isFinite(o.straighten) && Math.abs(o.straighten) > 1e-4) {
    out.straighten = Math.max(-45, Math.min(45, o.straighten));
    hasAny = true;
  }
  const crop = validCrop(o.crop);
  if (crop) {
    out.crop = crop;
    hasAny = true;
  }
  if (o.border && typeof o.border === 'object' && !Array.isArray(o.border)) {
    const b = normalizeFrame(o.border as Record<string, unknown>);
    if (b.style !== 'none') {
      out.border = b;
      hasAny = true;
    }
  }
  if (o.stamp && typeof o.stamp === 'object' && !Array.isArray(o.stamp)) {
    const s = normalizeStamp(o.stamp as Record<string, unknown>);
    if (s.enabled) {
      out.stamp = s;
      hasAny = true;
    }
  }
  const pick = normalizePick(o.pick);
  if (pick) {
    out.pick = pick;
    hasAny = true;
  }
  return hasAny ? out : null;
}

function readMap(storage?: Storage | null): DraftMap {
  const s = getStorage(storage);
  if (!s) return {};
  try {
    const raw = s.getItem(EDIT_DRAFTS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: DraftMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      try {
        const clean = sanitizeEntry(v);
        if (clean) out[k] = clean;
      } catch {
        /* 单条损坏草稿跳过，不连坐其余有效草稿 */
      }
    }
    return out;
  } catch {
    return {};
  }
}

function byteLen(text: string): number {
  return new TextEncoder().encode(text).length;
}

function pruneMap(map: DraftMap, maxEntries = MAX_DRAFTS, maxBytes = MAX_DRAFT_BYTES): string {
  const pairs = Object.entries(map).sort((a, b) => b[1].at - a[1].at);
  const kept = pairs.slice(0, Math.max(0, maxEntries));
  while (kept.length > 0) {
    const json = JSON.stringify(Object.fromEntries(kept));
    if (byteLen(json) <= maxBytes) return json;
    kept.pop();
  }
  return '{}';
}

function writeMap(map: DraftMap, storage?: Storage | null): void {
  const s = getStorage(storage);
  if (!s) return;
  const keys = Object.keys(map);
  if (!keys.length) {
    try {
      s.removeItem(EDIT_DRAFTS_KEY);
    } catch {
      /* 隐私模式或存储受限时静默忽略 */
    }
    return;
  }
  const serialized = pruneMap(map);
  try {
    s.setItem(EDIT_DRAFTS_KEY, serialized);
  } catch {
    // 遇 QuotaExceededError：丢掉较旧的一半条目后重试一次，绝不中断编辑。
    const pairs = Object.entries(map).sort((a, b) => b[1].at - a[1].at);
    const half = pairs.slice(0, Math.floor(pairs.length / 2));
    try {
      if (half.length) s.setItem(EDIT_DRAFTS_KEY, pruneMap(Object.fromEntries(half)));
      else s.removeItem(EDIT_DRAFTS_KEY);
    } catch {
      /* 静默放弃 */
    }
  }
}

/** 将一条已校验的草稿应用到尚未编辑（rev === 0）的照片上；若无有效字段可应用则返回 false。 */
export function applyDraftToPhoto(
  photo: DraftPhotoLike,
  raw: EditDraftEntry,
  opts?: { applyPick?: boolean },
): boolean {
  if (photo.rev !== 0) return false;
  const entry = sanitizeEntry(raw);
  if (!entry) return false;
  const allowRaw = photo.dng !== null && !photo.diptych;
  let applied = false;
  if (allowRaw && entry.choice) {
    photo.choice = { ...entry.choice };
    applied = true;
  }
  if (allowRaw && entry.recipeOff) {
    photo.recipeOff = true;
    applied = true;
  }
  if (allowRaw && entry.choice && entry.levels) {
    photo.levels = parseLevelsObj(entry.levels);
  }
  if (allowRaw && entry.memory) {
    photo.memory = parseLevelsObj(entry.memory);
  }
  if (entry.lut) {
    photo.lut = entry.lut;
    applied = true;
  }
  if (entry.knobs) {
    for (const k of KNOB_KEYS) {
      const v = entry.knobs[k];
      if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) > 1e-6) {
        photo.knobs[k] = v;
        applied = true;
      }
    }
  }
  if (entry.curve) {
    photo.curve = curveJson(entry.curve);
    if (photo.curve) applied = true;
  }
  if (entry.creative) {
    photo.creative = normalizeCreative(entry.creative);
    if (photo.creative) applied = true;
  }
  if (entry.straighten !== undefined && Math.abs(entry.straighten) > 1e-4) {
    photo.geometry = { straighten: entry.straighten };
    applied = true;
  }
  if (entry.crop) {
    photo.crop = cloneCrop(entry.crop);
    applied = true;
  }
  if (entry.border && entry.border.style !== 'none') {
    photo.border = normalizeFrame(entry.border);
    if (photo.border.style !== 'none') applied = true;
  }
  if (entry.stamp && entry.stamp.enabled) {
    photo.stamp = normalizeStamp(entry.stamp);
    if (photo.stamp.enabled) applied = true;
  }
  let pickApplied = false;
  const pick = normalizePick(entry.pick);
  if ((opts?.applyPick ?? true) && pick && normalizePick(photo.pick) === null) {
    photo.pick = pick;
    pickApplied = true;
  }
  if (!applied && !pickApplied) return false;
  if (applied) photo.rev += 1;
  return true;
}

/**
 * 批量同步当前会话里改动过的照片草稿（单次读-改-写）。
 * 关键不变量：
 * 1. 未改动过（rev === 0、无 pick 且不在 touchedKeys 中）的照片既不写也不删；
 * 2. 仅改动挑片标记（maxRev === 0）时只把 pick 合并进已有草稿，绝不覆写或误删尚未恢复的像素编辑。
 */
export function syncPhotoDrafts(
  photos: Iterable<DraftPhotoLike>,
  touchedKeys: Set<string>,
  now = Date.now(),
  storage?: Storage | null,
): void {
  const merged = new Map<string, { entry: EditDraftEntry | null; rev: number; maxRev: number }>();
  for (const photo of photos) {
    const key = draftKeyOf(photo);
    if (!key) continue;
    if (photo.rev === 0 && !normalizePick(photo.pick) && !touchedKeys.has(key)) continue;
    const entry = buildDraftEntry(photo, now);
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, { entry, rev: photo.rev, maxRev: photo.rev });
    } else if (entry !== null && (prev.entry === null || photo.rev >= prev.rev)) {
      merged.set(key, { entry, rev: photo.rev, maxRev: Math.max(prev.maxRev, photo.rev) });
    } else if (photo.rev > prev.maxRev) {
      prev.maxRev = photo.rev;
    }
  }
  if (!merged.size) return;
  const map = readMap(storage);
  let dirty = false;
  for (const [key, { entry, maxRev }] of merged) {
    if (maxRev === 0 && key in map) {
      const existing = map[key];
      const nextPick = normalizePick(entry?.pick);
      const { pick: _oldPick, ...rest } = existing;
      const candidate: EditDraftEntry = nextPick ? { ...rest, v: 1, at: now, pick: nextPick } : { ...rest, v: 1, at: now };
      const cleaned = sanitizeEntry(candidate);
      if (cleaned) {
        if (normalizePick(existing.pick) !== nextPick) {
          map[key] = cleaned;
          dirty = true;
        }
        if (nextPick) touchedKeys.add(key);
      } else {
        delete map[key];
        dirty = true;
      }
      continue;
    }
    if (entry) {
      map[key] = entry;
      touchedKeys.add(key);
      dirty = true;
    } else if (key in map) {
      delete map[key];
      dirty = true;
    }
  }
  if (dirty) writeMap(map, storage);
}

/** 从本地删除指定照片的草稿（用于「清空照片，重新选」与提示条「忽略」）。 */
export function removePhotoDrafts(
  photos: Iterable<Pick<DraftPhotoLike, 'stem' | 'jpg' | 'dng'>>,
  storage?: Storage | null,
): void {
  const keys = new Set<string>();
  for (const p of photos) {
    const k = draftKeyOf(p);
    if (k) keys.add(k);
  }
  if (!keys.size) return;
  const map = readMap(storage);
  let dirty = false;
  for (const k of keys) {
    if (k in map) {
      delete map[k];
      dirty = true;
    }
  }
  if (dirty) writeMap(map, storage);
}

function editFieldsApplicableTo(photo: DraftPhotoLike, entry: EditDraftEntry): boolean {
  const allowRaw = photo.dng !== null && !photo.diptych;
  if (allowRaw && (entry.choice || entry.recipeOff)) return true;
  if (entry.lut) return true;
  if (entry.knobs && Object.keys(entry.knobs).length > 0) return true;
  if (entry.curve) return true;
  if (entry.creative) return true;
  if (entry.straighten !== undefined && Math.abs(entry.straighten) > 1e-4) return true;
  if (entry.crop) return true;
  if (entry.border && entry.border.style !== 'none') return true;
  if (entry.stamp && entry.stamp.enabled) return true;
  return false;
}

/** 找出当前会话中可恢复草稿的未编辑就绪照片；若草稿仍含未恢复的像素编辑，仅标过挑片也不跳过。 */
export function findRestorablePhotos<T extends DraftPhotoLike>(
  photos: Iterable<T>,
  touchedKeys: ReadonlySet<string>,
  storage?: Storage | null,
): T[] {
  const map = readMap(storage);
  if (!Object.keys(map).length) return [];
  const out: T[] = [];
  for (const p of photos) {
    if (p.rev !== 0 || (p.status !== undefined && p.status !== 'ready')) continue;
    const key = draftKeyOf(p);
    if (!key) continue;
    const entry = map[key];
    if (!entry) continue;
    if (editFieldsApplicableTo(p, entry)) {
      out.push(p);
    } else if (normalizePick(p.pick) === null && !touchedKeys.has(key) && normalizePick(entry.pick) !== null) {
      out.push(p);
    }
  }
  return out;
}

/** 按用户确认批量恢复草稿，返回实际恢复的张数；已在本会话手动改过挑片的照片保留当前 pick。 */
export function restorePhotoDrafts(
  photos: Iterable<DraftPhotoLike>,
  touchedKeys: Set<string>,
  storage?: Storage | null,
): number {
  const map = readMap(storage);
  const alreadyTouched = new Set(touchedKeys);
  let count = 0;
  for (const p of photos) {
    if (p.rev !== 0) continue;
    const key = draftKeyOf(p);
    if (!key) continue;
    const entry = map[key];
    if (entry && applyDraftToPhoto(p, entry, { applyPick: !alreadyTouched.has(key) })) {
      touchedKeys.add(key);
      count += 1;
    }
  }
  return count;
}

export { DEFAULT_FRAME, DEFAULT_STAMP };
