// 出片样式（Export Presets，安全导出层覆盖版）：纯数据模型、本地持久化、隐私模式内存降级与请求解析。
// 纯 TypeScript，不碰 DOM、WASM 或 app/model.ts，Node 单元测试直接 import。
//
// 安全护栏：
// 1. 仅在导出请求构建阶段覆盖 border（含 output_ratio）、stamp 格式字段与 size/quality，绝不改动照片本体（crop/geometry/recipe/lut/knobs/curve/border/stamp）。
// 2. ExportPresetStamp 仅保留日期/时间格式字段，永不冻结任何照片的字面 customDate / date_override 或自定义文字，确保每张照片沿用自身 EXIF 拍摄时间。
// 3. 默认 active 为 null（「按照片当前设置」）；隐私模式或禁用 localStorage 时安全降级到内存存储，不抛错。

import {
  QUALITY_TIERS,
  SIZE_TIERS,
  resolveLongEdge,
  resolveQuality,
  usedLogoId,
  type ExportQuality,
  type ExportSize,
  type QualityTier,
  type RequestPhoto,
  type SizeTier,
} from './export_request';
import {
  DEFAULT_FRAME,
  DEFAULT_STAMP,
  FRAME_NAMES,
  STAMP_FORMATS,
  normalizeFrame,
  type FrameSpec,
  type LogoInfo,
  type StampColor,
  type StampCorner,
  type StampDateFormat,
  type StampFont,
  type StampPlacement,
  type StampSize,
  type StampSpec,
} from './frame_spec';

export const EXPORT_PRESETS_KEY = 'gxr.mobile.export_presets_v1';
export const EXPORT_PRESET_ACTIVE_KEY = 'gxr.mobile.export_preset_active';
export const MAX_USER_EXPORT_PRESETS = 12;
export const EXPORT_PRESET_NAME_MAX = 20;

export const PRESET_MISSING_LOGO_WARNING = '当前出片样式使用的自定义标志已删除，已改回内置标志。';

export type ExportPresetStampContent = 'date';

export interface ExportPresetStamp {
  enabled: boolean;
  content: ExportPresetStampContent;
  dateFormat: StampDateFormat;
  showTime: boolean;
  font: StampFont;
  color: StampColor;
  size: StampSize;
  position: StampCorner;
  glow: boolean;
  placement: StampPlacement;
}

export interface ExportPreset {
  id: string;
  name: string;
  builtin?: boolean;
  border: FrameSpec;
  stamp: ExportPresetStamp;
  size: ExportSize;
  quality: ExportQuality;
}

export interface LogoLookup {
  info(id: string): LogoInfo | null;
  loaded?: () => boolean;
}

export interface ResolvedPresetResult<TOpts extends { size: ExportSize; quality: ExportQuality; hdr?: boolean }> {
  photo: RequestPhoto;
  options: TOpts;
  missingLogoId: string | null;
  warning: string | null;
}

export const DEFAULT_PRESET_STAMP: ExportPresetStamp = {
  enabled: false,
  content: 'date',
  dateFormat: DEFAULT_STAMP.date_format,
  showTime: false,
  font: DEFAULT_STAMP.font,
  color: DEFAULT_STAMP.color,
  size: DEFAULT_STAMP.size,
  position: DEFAULT_STAMP.corner,
  glow: DEFAULT_STAMP.glow,
  placement: DEFAULT_STAMP.placement,
};

export const BUILTIN_EXPORT_PRESETS: readonly ExportPreset[] = Object.freeze([
  Object.freeze({
    id: 'builtin:xhs-3x4-gallery',
    name: '小红书 · 3:4 · 白边',
    builtin: true,
    border: normalizeFrame({
      style: 'gallery',
      color: 'white',
      weight: 'medium',
      output_ratio: '3:4',
    }),
    stamp: { ...DEFAULT_PRESET_STAMP, enabled: false },
    size: 2048,
    quality: 92,
  }),
  Object.freeze({
    id: 'builtin:moments-orig-none',
    name: '朋友圈 · 原比例 · 无边框',
    builtin: true,
    border: normalizeFrame({
      style: 'none',
      output_ratio: 'original',
    }),
    stamp: { ...DEFAULT_PRESET_STAMP, enabled: false },
    size: 2048,
    quality: 90,
  }),
  Object.freeze({
    id: 'builtin:archive-orig-max',
    name: '存档 · 原尺寸 · 最高品质',
    builtin: true,
    border: normalizeFrame({
      style: 'none',
      output_ratio: 'original',
    }),
    stamp: { ...DEFAULT_PRESET_STAMP, enabled: false },
    size: 'original',
    quality: 98,
  }),
]);

const BUILTIN_IDS = new Set(BUILTIN_EXPORT_PRESETS.map((p) => p.id));
const VALID_SIZE_TIERS = new Set<string>(Object.keys(SIZE_TIERS));
const VALID_QUALITY_TIERS = new Set<string>(Object.keys(QUALITY_TIERS));
const VALID_STAMP_FORMATS = new Set<string>(STAMP_FORMATS);
const VALID_STAMP_FONTS = new Set<string>(['seg7', 'typewriter', 'sans']);
const VALID_STAMP_COLORS = new Set<string>(['orange', 'red', 'yellow', 'white']);
const VALID_STAMP_SIZES = new Set<string>(['small', 'medium', 'large']);
const VALID_STAMP_CORNERS = new Set<string>(['tl', 'tr', 'bl', 'br']);
const VALID_STAMP_PLACEMENTS = new Set<string>(['photo', 'border']);

/** 隐私模式或 localStorage 不可读写时的内存回退（绑定当前存储引用，换了 mock 存储不会串状态）。 */
let memoryRef: unknown = null;
const memoryValues = new Map<string, string>();
const memoryFallbackKeys = new Set<string>();

function syncMemoryScope(storage: Storage | null): void {
  const ref = storage ?? null;
  if (ref !== memoryRef) {
    memoryRef = ref;
    memoryValues.clear();
    memoryFallbackKeys.clear();
  }
}

function getStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readRaw(key: string): string | null {
  const s = getStorage();
  syncMemoryScope(s);
  if (!s) return memoryValues.get(key) ?? null;
  try {
    const val = s.getItem(key);
    if (val !== null) return val;
    return memoryFallbackKeys.has(key) ? (memoryValues.get(key) ?? null) : null;
  } catch {
    return memoryValues.get(key) ?? null;
  }
}

function writeRaw(key: string, value: string | null): void {
  const s = getStorage();
  syncMemoryScope(s);
  if (!s) {
    if (value === null) memoryValues.delete(key);
    else memoryValues.set(key, value);
    memoryFallbackKeys.add(key);
    return;
  }
  try {
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
    memoryFallbackKeys.delete(key);
    memoryValues.delete(key);
  } catch {
    if (value === null) memoryValues.delete(key);
    else memoryValues.set(key, value);
    memoryFallbackKeys.add(key);
  }
}

/** 仅用于测试在无 localStorage 环境下重置内存回退。 */
export function resetPresetMemoryStorage(): void {
  memoryRef = null;
  memoryValues.clear();
  memoryFallbackKeys.clear();
}

const watchers = new Set<() => void>();

export function watchExportPreset(fn: () => void): () => void {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

function notifyPresetWatchers(): void {
  for (const fn of [...watchers]) fn();
}

export function validatePresetName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  const clean = Array.from(raw == null ? '' : String(raw))
    .filter((ch) => (ch.codePointAt(0) ?? 0) >= 0x20)
    .join('')
    .trim();
  const len = Array.from(clean).length;
  if (len === 0) return { ok: false, error: '请输入样式名称（1–20 个字）。' };
  if (len > EXPORT_PRESET_NAME_MAX) return { ok: false, error: `样式名称最多 ${EXPORT_PRESET_NAME_MAX} 个字。` };
  return { ok: true, name: clean };
}

export function normalizePresetSize(raw: unknown): ExportSize {
  if (typeof raw === 'string' && VALID_SIZE_TIERS.has(raw)) return raw as SizeTier;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.round(raw);
    if (n >= 64 && n <= 30000) return n;
  }
  return 'original';
}

export function normalizePresetQuality(raw: unknown): ExportQuality {
  if (typeof raw === 'string' && VALID_QUALITY_TIERS.has(raw)) return raw as QualityTier;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.round(raw);
    if (n >= 1 && n <= 100) return n;
  }
  return 'high';
}

/** 从照片 StampSpec 或持久化 JSON 归一化预设时间戳格式：永远丢弃 date_override / customDate / text，仅保留日期格式。 */
export function normalizePresetStamp(raw: unknown): ExportPresetStamp {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_PRESET_STAMP };
  const s = raw as Record<string, unknown>;
  const rawContent = typeof s.content === 'string' ? s.content : 'date';
  // 若源照片仅开了纯文字时间戳（无日期），保存为样式时不把该照片的字面文字带给其他照片，自动关闭时间戳。
  const enabled = typeof s.enabled === 'boolean' && rawContent !== 'text' ? s.enabled : false;
  const dateFormatRaw = s.dateFormat ?? s.date_format;
  const showTimeRaw = s.showTime ?? s.show_time;
  const positionRaw = s.position ?? s.corner;
  return {
    enabled,
    content: 'date',
    dateFormat: VALID_STAMP_FORMATS.has(String(dateFormatRaw))
      ? (dateFormatRaw as StampDateFormat)
      : DEFAULT_PRESET_STAMP.dateFormat,
    showTime: typeof showTimeRaw === 'boolean' ? showTimeRaw : DEFAULT_PRESET_STAMP.showTime,
    font: VALID_STAMP_FONTS.has(String(s.font)) ? (s.font as StampFont) : DEFAULT_PRESET_STAMP.font,
    color: VALID_STAMP_COLORS.has(String(s.color)) ? (s.color as StampColor) : DEFAULT_PRESET_STAMP.color,
    size: VALID_STAMP_SIZES.has(String(s.size)) ? (s.size as StampSize) : DEFAULT_PRESET_STAMP.size,
    position: VALID_STAMP_CORNERS.has(String(positionRaw)) ? (positionRaw as StampCorner) : DEFAULT_PRESET_STAMP.position,
    glow: typeof s.glow === 'boolean' ? s.glow : DEFAULT_PRESET_STAMP.glow,
    placement: VALID_STAMP_PLACEMENTS.has(String(s.placement))
      ? (s.placement as StampPlacement)
      : DEFAULT_PRESET_STAMP.placement,
  };
}

/** 采集当前照片的时间戳格式（绝对不采集 customDate / date_override 或自定义文字）。 */
export function presetStampFromPhoto(stamp: StampSpec | null | undefined): ExportPresetStamp {
  return normalizePresetStamp(stamp);
}

export function cloneExportPreset(preset: ExportPreset | null | undefined): ExportPreset | null {
  if (!preset) return null;
  return {
    id: preset.id,
    name: preset.name,
    ...(preset.builtin ? { builtin: true } : {}),
    border: { ...preset.border },
    stamp: { ...preset.stamp },
    size: preset.size,
    quality: preset.quality,
  };
}

function parseUserPreset(raw: unknown): ExportPreset | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id.trim() || BUILTIN_IDS.has(row.id)) return null;
  const checked = validatePresetName(row.name);
  if (!checked.ok) return null;
  const border = normalizeFrame(row.border as Partial<FrameSpec> | null | undefined);
  const stamp = normalizePresetStamp(row.stamp);
  return {
    id: row.id.trim(),
    name: checked.name,
    border,
    stamp,
    size: normalizePresetSize(row.size),
    quality: normalizePresetQuality(row.quality),
  };
}

export function loadUserExportPresets(): ExportPreset[] {
  const raw = readRaw(EXPORT_PRESETS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: ExportPreset[] = [];
    for (const item of parsed) {
      const preset = parseUserPreset(item);
      if (!preset || seen.has(preset.id)) continue;
      seen.add(preset.id);
      out.push(preset);
      if (out.length >= MAX_USER_EXPORT_PRESETS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function saveUserExportPresets(presets: readonly ExportPreset[]): void {
  const serialized = presets.slice(0, MAX_USER_EXPORT_PRESETS).map((p) => ({
    id: p.id,
    name: p.name,
    border: normalizeFrame(p.border),
    stamp: normalizePresetStamp(p.stamp),
    size: normalizePresetSize(p.size),
    quality: normalizePresetQuality(p.quality),
  }));
  writeRaw(EXPORT_PRESETS_KEY, JSON.stringify(serialized));
}

export function listExportPresets(): ExportPreset[] {
  return [...BUILTIN_EXPORT_PRESETS, ...loadUserExportPresets()].map((p) => cloneExportPreset(p)!);
}

export function findExportPreset(id: string | null | undefined): ExportPreset | null {
  if (!id) return null;
  const hit = listExportPresets().find((p) => p.id === id) ?? null;
  return cloneExportPreset(hit);
}

export function getActiveExportPresetId(): string | null {
  const id = readRaw(EXPORT_PRESET_ACTIVE_KEY);
  if (!id) return null;
  return findExportPreset(id) ? id : null;
}

export function getActiveExportPreset(): ExportPreset | null {
  return findExportPreset(getActiveExportPresetId());
}

export function setActiveExportPresetId(id: string | null): ExportPreset | null {
  if (id === null) {
    writeRaw(EXPORT_PRESET_ACTIVE_KEY, null);
    notifyPresetWatchers();
    return null;
  }
  const found = findExportPreset(id);
  if (!found) {
    writeRaw(EXPORT_PRESET_ACTIVE_KEY, null);
    notifyPresetWatchers();
    return null;
  }
  writeRaw(EXPORT_PRESET_ACTIVE_KEY, found.id);
  notifyPresetWatchers();
  return found;
}

function makePresetId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `user_${Date.now().toString(36)}_${rand}`;
}

export function createUserExportPreset(input: {
  name: string;
  border: FrameSpec | null | undefined;
  stamp: StampSpec | ExportPresetStamp | null | undefined;
  size: ExportSize;
  quality: ExportQuality;
}): { ok: true; preset: ExportPreset } | { ok: false; error: string } {
  const checked = validatePresetName(input.name);
  if (!checked.ok) return checked;
  const existing = loadUserExportPresets();
  if (existing.length >= MAX_USER_EXPORT_PRESETS) {
    return { ok: false, error: `最多保存 ${MAX_USER_EXPORT_PRESETS} 个自定义样式，请先删除一个。` };
  }
  const preset: ExportPreset = {
    id: makePresetId(),
    name: checked.name,
    border: normalizeFrame(input.border ?? DEFAULT_FRAME),
    stamp: normalizePresetStamp(input.stamp),
    size: normalizePresetSize(input.size),
    quality: normalizePresetQuality(input.quality),
  };
  saveUserExportPresets([...existing, preset]);
  writeRaw(EXPORT_PRESET_ACTIVE_KEY, preset.id);
  notifyPresetWatchers();
  return { ok: true, preset: cloneExportPreset(preset)! };
}

export function renameUserExportPreset(
  id: string,
  rawName: string,
): { ok: true; preset: ExportPreset } | { ok: false; error: string } {
  if (BUILTIN_IDS.has(id)) return { ok: false, error: '内置示例样式不能重命名。' };
  const checked = validatePresetName(rawName);
  if (!checked.ok) return checked;
  const existing = loadUserExportPresets();
  const idx = existing.findIndex((p) => p.id === id);
  if (idx < 0) return { ok: false, error: '找不到这个出片样式。' };
  const updated: ExportPreset = { ...existing[idx], name: checked.name };
  const next = existing.slice();
  next[idx] = updated;
  saveUserExportPresets(next);
  notifyPresetWatchers();
  return { ok: true, preset: cloneExportPreset(updated)! };
}

export function deleteUserExportPreset(id: string): { ok: true; wasActive: boolean } | { ok: false; error: string } {
  if (BUILTIN_IDS.has(id)) return { ok: false, error: '内置示例样式不能删除。' };
  const existing = loadUserExportPresets();
  const next = existing.filter((p) => p.id !== id);
  if (next.length === existing.length) return { ok: false, error: '找不到这个出片样式。' };
  const wasActive = readRaw(EXPORT_PRESET_ACTIVE_KEY) === id;
  saveUserExportPresets(next);
  if (wasActive) writeRaw(EXPORT_PRESET_ACTIVE_KEY, null);
  notifyPresetWatchers();
  return { ok: true, wasActive };
}

/** 构造导出用 StampSpec：只套用格式，绝不冻结字面 customDate / date_override 或自定义文字。 */
export function stampSpecFromPreset(presetStamp: ExportPresetStamp): StampSpec {
  const s = normalizePresetStamp(presetStamp);
  return {
    enabled: s.enabled,
    content: 'date',
    date_format: s.dateFormat,
    show_time: s.showTime,
    date_override: null,
    text: '',
    font: s.font,
    color: s.color,
    size: s.size,
    corner: s.position,
    glow: s.glow,
    placement: s.placement,
  };
}

/**
 * 仅在导出请求层套用出片样式：
 * - preset === null 时原样返回；
 * - preset !== null 时仅替换 border（含缺失自定义标志安全降级）、stamp 格式（date_override: null / text: ''）及导出 size/quality；
 * - 100% 保持 reqPhoto 的 crop、geometry、choice、levels、memory、knobs、curve、lut 及其他字段不动。
 */
export function resolvePresetForPhoto<TOpts extends { size: ExportSize; quality: ExportQuality; hdr?: boolean }>(
  reqPhoto: RequestPhoto,
  preset: ExportPreset | null,
  baseOptions: TOpts,
  logoLookup?: LogoLookup | null,
): ResolvedPresetResult<TOpts> {
  if (!preset) {
    return { photo: reqPhoto, options: baseOptions, missingLogoId: null, warning: null };
  }
  let border = normalizeFrame(preset.border);
  let logoInfo: LogoInfo | null = null;
  let missingLogoId: string | null = null;
  let warning: string | null = null;

  const logoId = usedLogoId(border);
  if (logoId) {
    const info = logoLookup ? logoLookup.info(logoId) : null;
    if (info) {
      logoInfo = { ...info };
    } else if (logoLookup && logoLookup.loaded?.() !== false) {
      // 标志库已加载却找不到自定义标志：安全降级到内置标志并给出清晰提示，绝不崩溃。
      border = normalizeFrame({ ...border, logo: 'ricoh', show_logo: true });
      logoInfo = null;
      missingLogoId = logoId;
      warning = PRESET_MISSING_LOGO_WARNING;
    }
  }

  const resolvedPhoto: RequestPhoto = {
    ...reqPhoto,
    border,
    stamp: stampSpecFromPreset(preset.stamp),
    logoInfo,
  };
  const resolvedOptions: TOpts = {
    ...baseOptions,
    size: normalizePresetSize(preset.size),
    quality: normalizePresetQuality(preset.quality),
  };
  return {
    photo: resolvedPhoto,
    options: resolvedOptions,
    missingLogoId,
    warning,
  };
}

/** 确定性指纹：用于 ExportQueueState ready-to-save 复用判定与缓存失效。任何预设字段变动都会改变指纹。 */
export function presetFingerprint(preset: ExportPreset | null | undefined): string {
  if (!preset) return 'default';
  const border = normalizeFrame(preset.border);
  const stamp = normalizePresetStamp(preset.stamp);
  return JSON.stringify({
    id: preset.id,
    name: preset.name,
    border,
    stamp,
    longEdge: resolveLongEdge(normalizePresetSize(preset.size)) ?? 'original',
    quality: resolveQuality(normalizePresetQuality(preset.quality)),
  });
}

export function presetSizeLabel(size: ExportSize): string {
  const edge = resolveLongEdge(size);
  return edge === undefined ? '原尺寸' : `${edge}px`;
}

export function presetSummary(preset: ExportPreset): string {
  const border = normalizeFrame(preset.border);
  const parts: string[] = [];
  if (border.style === 'none') {
    parts.push('无边框');
    parts.push('原比例');
  } else {
    parts.push(FRAME_NAMES[border.style] || '边框');
    parts.push(border.output_ratio === 'original' ? '原比例' : border.output_ratio);
  }
  if (preset.stamp.enabled) parts.push('日期戳');
  parts.push(presetSizeLabel(preset.size));
  return parts.join(' · ');
}

export function presetDetailSummary(preset: ExportPreset): string {
  return `${presetSummary(preset)} · 品质 ${resolveQuality(preset.quality)}`;
}

export function activePresetDisplayName(preset: ExportPreset | null | undefined): string {
  return preset ? preset.name : '按照片当前设置';
}

/** 将长边像素或档位映射为最接近的尺寸档位（用于内存估算兜底）。 */
export function nearestSizeTier(size: ExportSize): SizeTier {
  if (typeof size === 'string') return size;
  if (size === SIZE_TIERS.large) return 'large';
  if (size === SIZE_TIERS.medium) return 'medium';
  if (size === SIZE_TIERS.small) return 'small';
  return 'original';
}
