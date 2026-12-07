// 记住上次在边框里选择的标志、尺寸与颜色模式（localStorage，隐私模式安全回退到内存）。
// 纯逻辑模块，不碰 DOM 或 WASM，Node 单元测试可直接导入。

import {
  LOGO_ID_RE,
  LOGO_STYLES,
  type FrameSpec,
  type FrameStyle,
  type LogoMode,
  type LogoSize,
} from './frame_spec.ts';

export const FRAME_LOGO_PREF_KEY = 'gxr.mobile.frame_logo';

export interface FrameLogoPref {
  logo: string;
  logo_size: LogoSize;
  logo_mode: LogoMode;
}

export interface FrameLogoLookup {
  loaded(): boolean;
  has(id: string): boolean;
}

export type FrameLogoPatch = Pick<FrameSpec, 'logo' | 'show_logo'> &
  Partial<Pick<FrameSpec, 'logo_size' | 'logo_mode'>>;

export interface InheritedFrameLogoResult {
  patch: FrameLogoPatch | null;
  pendingCustomId: string | null;
  missingCustomId: string | null;
}

const VALID_LOGO_SIZES = new Set<string>(['small', 'medium', 'large']);
const VALID_LOGO_MODES = new Set<string>(['auto', 'orig', 'mono']);

/** 隐私模式或 localStorage 不可读写时的内存回退（绑定当前存储引用，换了 mock 存储不会串状态）。 */
let memoryRef: unknown = null;
let memoryValue: string | null = null;
let memoryActive = false;

function getStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function syncMemoryScope(storage: Storage | null): void {
  const ref = storage ?? null;
  if (ref !== memoryRef) {
    memoryRef = ref;
    memoryValue = null;
    memoryActive = false;
  }
}

function readRaw(): string | null {
  const s = getStorage();
  syncMemoryScope(s);
  if (!s || memoryActive) return memoryValue;
  try {
    return s.getItem(FRAME_LOGO_PREF_KEY);
  } catch {
    return memoryValue;
  }
}

function writeRaw(value: string): void {
  const s = getStorage();
  syncMemoryScope(s);
  if (!s) {
    memoryValue = value;
    memoryActive = true;
    return;
  }
  try {
    s.setItem(FRAME_LOGO_PREF_KEY, value);
    memoryValue = null;
    memoryActive = false;
  } catch {
    memoryValue = value;
    memoryActive = true;
  }
}

/** 仅用于测试重置内存回退状态。 */
export function resetFrameLogoPrefMemoryForTest(): void {
  memoryRef = null;
  memoryValue = null;
  memoryActive = false;
}

export function isValidFrameLogoId(value: unknown): value is string {
  return value === 'ricoh' || value === 'none' || (typeof value === 'string' && LOGO_ID_RE.test(value));
}

export function isCustomLogoId(logo: string | null | undefined): logo is string {
  return typeof logo === 'string' && logo !== 'ricoh' && logo !== 'none' && LOGO_ID_RE.test(logo);
}

function normalizeSize(value: unknown, fallback: LogoSize): LogoSize {
  return typeof value === 'string' && VALID_LOGO_SIZES.has(value) ? (value as LogoSize) : fallback;
}

function normalizeMode(value: unknown, fallback: LogoMode): LogoMode {
  return typeof value === 'string' && VALID_LOGO_MODES.has(value) ? (value as LogoMode) : fallback;
}

export function loadFrameLogoPref(): FrameLogoPref | null {
  const raw = readRaw();
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (!isValidFrameLogoId(obj.logo)) return null;
    return {
      logo: obj.logo,
      logo_size: normalizeSize(obj.logo_size, 'medium'),
      logo_mode: normalizeMode(obj.logo_mode, 'auto'),
    };
  } catch {
    return null;
  }
}

function writePref(pref: FrameLogoPref): void {
  writeRaw(JSON.stringify(pref));
}

/**
 * 记住用户显式选择的标志：
 * 选自定义标志且传入当前样式时同步记住尺寸与颜色模式；选内置标志或不显示时保留已记住的尺寸与颜色模式。
 */
export function saveFrameLogoChoice(
  logo: string,
  showLogo: boolean,
  customStyle?: Pick<FrameSpec, 'logo_size' | 'logo_mode'>,
): void {
  const nextLogo = showLogo === false ? 'none' : logo;
  if (!isValidFrameLogoId(nextLogo)) return;
  const prev = loadFrameLogoPref();
  if (isCustomLogoId(nextLogo) && customStyle) {
    writePref({
      logo: nextLogo,
      logo_size: normalizeSize(customStyle.logo_size, prev?.logo_size ?? 'medium'),
      logo_mode: normalizeMode(customStyle.logo_mode, prev?.logo_mode ?? 'auto'),
    });
    return;
  }
  writePref({
    logo: nextLogo,
    logo_size: prev?.logo_size ?? 'medium',
    logo_mode: prev?.logo_mode ?? 'auto',
  });
}

export function saveFrameLogoSize(
  logoSize: LogoSize,
  fallback?: Pick<FrameSpec, 'logo' | 'logo_mode'>,
): void {
  if (!VALID_LOGO_SIZES.has(logoSize)) return;
  const prev = loadFrameLogoPref();
  writePref({
    logo: prev?.logo ?? (isValidFrameLogoId(fallback?.logo) ? fallback.logo : 'ricoh'),
    logo_size: logoSize,
    logo_mode: prev?.logo_mode ?? normalizeMode(fallback?.logo_mode, 'auto'),
  });
}

export function saveFrameLogoMode(
  logoMode: LogoMode,
  fallback?: Pick<FrameSpec, 'logo' | 'logo_size'>,
): void {
  if (!VALID_LOGO_MODES.has(logoMode)) return;
  const prev = loadFrameLogoPref();
  writePref({
    logo: prev?.logo ?? (isValidFrameLogoId(fallback?.logo) ? fallback.logo : 'ricoh'),
    logo_size: prev?.logo_size ?? normalizeSize(fallback?.logo_size, 'medium'),
    logo_mode: logoMode,
  });
}

/** 删除或发现记住的自定义标志缺失时回退到内置标志并重置颜色模式，保留已记住的尺寸。 */
export function clearDeletedFrameLogoPref(deletedId: string): boolean {
  if (!isCustomLogoId(deletedId)) return false;
  const prev = loadFrameLogoPref();
  if (!prev || prev.logo !== deletedId) return false;
  writePref({
    logo: 'ricoh',
    logo_size: prev.logo_size,
    logo_mode: 'auto',
  });
  return true;
}

export function isDefaultFrameLogo(
  frame: Pick<FrameSpec, 'logo' | 'show_logo' | 'logo_size' | 'logo_mode'>,
): boolean {
  return (
    frame.logo === 'ricoh' &&
    frame.show_logo === true &&
    frame.logo_size === 'medium' &&
    frame.logo_mode === 'auto'
  );
}

/**
 * 仅在从未带标志的边框首次切入支持标志的边框、且当前照片仍为默认标志设置时继承偏好。
 * 不污染无标志样式，也不覆盖粘贴/手动修改过的照片边框。
 */
export function resolveInheritedFrameLogo(
  prev: FrameSpec,
  nextStyle: FrameStyle,
  pref: FrameLogoPref | null,
  lookup: FrameLogoLookup,
): InheritedFrameLogoResult {
  if (!pref || LOGO_STYLES.includes(prev.style) || !LOGO_STYLES.includes(nextStyle) || !isDefaultFrameLogo(prev)) {
    return { patch: null, pendingCustomId: null, missingCustomId: null };
  }
  if (pref.logo === 'ricoh') {
    return { patch: null, pendingCustomId: null, missingCustomId: null };
  }
  if (pref.logo === 'none') {
    return { patch: { logo: 'none', show_logo: false }, pendingCustomId: null, missingCustomId: null };
  }
  if (lookup.loaded() && !lookup.has(pref.logo)) {
    return { patch: null, pendingCustomId: null, missingCustomId: pref.logo };
  }
  return {
    patch: {
      logo: pref.logo,
      show_logo: true,
      logo_size: pref.logo_size,
      logo_mode: pref.logo_mode,
    },
    pendingCustomId: lookup.loaded() ? null : pref.logo,
    missingCustomId: null,
  };
}

/** 从内置标志或不显示切到自定义标志时，若当前照片仍为默认尺寸和颜色，则带出已记住的尺寸（新上传保留自动颜色）。 */
export function resolveLogoPickPatch(
  current: Pick<FrameSpec, 'logo' | 'logo_size' | 'logo_mode'>,
  logo: string,
  showLogo: boolean,
  pref: FrameLogoPref | null,
  options?: { isNewUpload?: boolean },
): FrameLogoPatch {
  const nextLogo = showLogo === false ? 'none' : logo;
  const nextShow = nextLogo !== 'none';
  if (!isCustomLogoId(nextLogo) || !pref) {
    return { logo: nextLogo, show_logo: nextShow };
  }
  if (!isCustomLogoId(current.logo) && current.logo_size === 'medium' && current.logo_mode === 'auto') {
    return {
      logo: nextLogo,
      show_logo: true,
      logo_size: pref.logo_size,
      logo_mode: options?.isNewUpload ? 'auto' : pref.logo_mode,
    };
  }
  return { logo: nextLogo, show_logo: true };
}

/** 计算边框预览条缩略图应展示的有效标志字段。 */
export function effectiveCardLogoFields(
  current: FrameSpec,
  pref: FrameLogoPref | null,
  lookup: FrameLogoLookup,
): Pick<FrameSpec, 'logo' | 'show_logo' | 'logo_size' | 'logo_mode'> {
  const { patch } = resolveInheritedFrameLogo(current, 'leica', pref, lookup);
  if (!patch) {
    return {
      logo: current.logo,
      show_logo: current.show_logo,
      logo_size: current.logo_size,
      logo_mode: current.logo_mode,
    };
  }
  return {
    logo: patch.logo,
    show_logo: patch.show_logo,
    logo_size: patch.logo_size ?? current.logo_size,
    logo_mode: patch.logo_mode ?? current.logo_mode,
  };
}
