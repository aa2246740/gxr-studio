// 边框与时间戳的状态、Worker 版面缓存、EXIF 元数据读取与防过期版本校验。

import type { Engine } from '../../../frontend/src/index';
import { computeCardLayouts, computeFrameLayout, geomFinalBox, readFrameMeta } from '../core/api';
import {
  centeredMaxRect,
  croppedPixelSize,
  geometrySidecar,
  rectFromArray,
  type CropState,
} from '../lib/crop';
import { fontsNeeded, GXR_MARK, type FontKey } from '../lib/fonts';
import {
  DEFAULT_FRAME,
  FRAME_ORDER,
  isDateString,
  LOGO_STYLES,
  momentFromIso,
  normalizeFrame,
  normalizeStamp,
  pickLogoMode,
  sameFrameSpec,
  sameStampSpec,
  selectFrame,
  styleBgLum,
  type Deco,
  type FrameLayoutData,
  type FrameMetaResult,
  type FrameSpec,
  type FrameStyle,
  type LogoInfo,
  type StampSpec,
} from '../lib/frame_spec';
import {
  loadFramePref,
  loadStampPref,
  resolveInheritedFramePref,
  resolveInheritedStampPref,
  saveFramePrefPatch,
  saveStampPrefPatch,
} from '../lib/decor_pref';
import {
  clearDeletedFrameLogoPref,
  effectiveCardLogoFields,
  loadFrameLogoPref,
  resolveInheritedFrameLogo,
} from '../lib/frame_logo_pref';
import { scheduleDraftSave } from './draft_bar';
import { ensureFontsLoaded, fontReady } from './font_loader';
import { logoStore, MISSING_LOGO_TOAST } from './logo_store';
import { photoMs, type Photo } from './model';

export type FinalBoxResolver = (
  w: number,
  h: number,
  geometry: Record<string, unknown> | null,
  crop: CropState | null,
) => Promise<{ box: [number, number, number, number] }>;

let finalBoxImpl: FinalBoxResolver = geomFinalBox;

export function setFinalBoxResolverForTest(fn: FinalBoxResolver | null): void {
  finalBoxImpl = fn ?? geomFinalBox;
}

const MAX_DECO_CACHE = 48;
const decoCache = new Map<string, Deco>();
const croppedSizeCache = new WeakMap<Photo, { key: string; size: [number, number] }>();
const inFlightCropSize = new WeakMap<Photo, { key: string; promise: Promise<[number, number] | null> }>();
const inFlightMeta = new WeakMap<
  Photo,
  { version: number; dng: File | null; jpg: File | null; promise: Promise<FrameMetaResult | null> }
>();
/** 记录在 logoStore 尚未加载完成时自动继承的自定义标志，若加载后缺失则静默回退并同步改写历史栈，不弹误导提示。 */
const inheritedPendingLogo = new WeakMap<Photo, { version: number; logos: Set<string> }>();

export type BorderHistoryAmender = (
  photo: Photo,
  staleLogoId: string,
  replacement: Pick<FrameSpec, 'logo' | 'show_logo' | 'logo_size' | 'logo_mode'>,
) => void;

let borderHistoryAmender: BorderHistoryAmender | null = null;

/** 由 editor_history_wire 注册，用于在静默回退失效继承标志时就地清理撤销/重做栈。 */
export function registerBorderHistoryAmender(fn: BorderHistoryAmender | null): void {
  borderHistoryAmender = fn;
}

function recordPendingInheritedLogo(photo: Photo, logoId: string): void {
  const existing = inheritedPendingLogo.get(photo);
  if (existing && existing.version === photo.version) {
    existing.logos.add(logoId);
  } else {
    inheritedPendingLogo.set(photo, { version: photo.version, logos: new Set([logoId]) });
  }
}

function deletePendingInheritedLogo(photo: Photo, logoId: string): void {
  const existing = inheritedPendingLogo.get(photo);
  if (!existing) return;
  if (existing.version !== photo.version) {
    inheritedPendingLogo.delete(photo);
    return;
  }
  existing.logos.delete(logoId);
  if (existing.logos.size === 0) inheritedPendingLogo.delete(photo);
}

function hasPendingInheritedLogo(photo: Photo, logoId: string): boolean {
  const existing = inheritedPendingLogo.get(photo);
  return Boolean(existing && existing.version === photo.version && existing.logos.has(logoId));
}

const logoLookup = {
  loaded: () => logoStore.loadedOk(),
  has: (id: string) => Boolean(logoStore.info(id)),
};

function rememberDeco(key: string, deco: Deco): void {
  if (decoCache.size >= MAX_DECO_CACHE) {
    const first = decoCache.keys().next().value;
    if (first !== undefined) decoCache.delete(first);
  }
  decoCache.set(key, deco);
}

export function formatLocalIsoDate(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function photoIsoDate(photo: Photo): string {
  const taken = photo.frameMeta?.taken;
  if (typeof taken === 'string' && isDateString(taken.slice(0, 10))) return taken.slice(0, 10);
  const fileTime = photo.frameMeta?.file_time;
  if (typeof fileTime === 'string' && isDateString(fileTime.slice(0, 10))) return fileTime.slice(0, 10);
  return formatLocalIsoDate(photoMs(photo));
}

export function photoIsoTime(photo: Photo): string {
  const taken = photo.frameMeta?.taken;
  if (typeof taken === 'string' && taken.length >= 16) return taken.slice(11, 16);
  const fileTime = photo.frameMeta?.file_time;
  if (typeof fileTime === 'string' && fileTime.length >= 16) return fileTime.slice(11, 16);
  const dt = new Date(photoMs(photo));
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

export function isMtimeDate(photo: Photo): boolean {
  return Boolean(photo.frameMeta && !photo.frameMeta.taken && photo.frameMeta.file_time);
}

export function isPhotoCropped(photo: Photo): boolean {
  return photo.crop !== null || (photo.geometry?.straighten ?? 0) !== 0;
}

export function photoSourceSize(photo: Photo): [number, number] | null {
  const mw = photo.frameMeta?.width;
  const mh = photo.frameMeta?.height;
  if (mw && mh && mw > 0 && mh > 0) return [mw, mh];
  const fw = photo.frame?.width;
  const fh = photo.frame?.height;
  if (fw && fh && fw > 0 && fh > 0) return [fw, fh];
  return null;
}

function cropCacheKey(photo: Photo, srcW: number, srcH: number): string {
  return JSON.stringify([photo.version, srcW, srcH, photo.geometry?.straighten ?? 0, photo.crop]);
}

function approxCroppedSize(photo: Photo, baseW: number, baseH: number): [number, number] {
  const straighten = photo.geometry?.straighten ?? 0;
  const rect = photo.crop
    ? rectFromArray(photo.crop.rect)
    : centeredMaxRect({ w: baseW, h: baseH }, null, straighten);
  const px = croppedPixelSize(rect, { w: baseW, h: baseH });
  return [px.w, px.h];
}

export function ensureCroppedPhotoSize(photo: Photo): Promise<[number, number] | null> {
  if (!isPhotoCropped(photo)) return Promise.resolve(photoSourceSize(photo));
  const src = photoSourceSize(photo);
  if (!src) return Promise.resolve(null);
  const [srcW, srcH] = src;
  const version = photo.version;
  const straighten = photo.geometry?.straighten ?? 0;
  const crop: CropState | null = photo.crop
    ? {
        preset: photo.crop.preset,
        rect: [photo.crop.rect[0], photo.crop.rect[1], photo.crop.rect[2], photo.crop.rect[3]],
        angle_deg: photo.crop.angle_deg,
      }
    : null;
  const key = cropCacheKey(photo, srcW, srcH);
  const hit = croppedSizeCache.get(photo);
  if (hit && hit.key === key) return Promise.resolve(hit.size);
  const pending = inFlightCropSize.get(photo);
  if (pending && pending.key === key) return pending.promise;

  const promise = finalBoxImpl(srcW, srcH, geometrySidecar(straighten), crop)
    .then((reply): [number, number] | null => {
      const bw = reply.box?.[2];
      const bh = reply.box?.[3];
      if (!bw || !bh || bw <= 0 || bh <= 0) return null;
      const size: [number, number] = [bw, bh];
      if (photo.version === version && cropCacheKey(photo, srcW, srcH) === key) {
        croppedSizeCache.set(photo, { key, size });
      }
      return size;
    })
    .catch(() => null)
    .finally(() => {
      const cur = inFlightCropSize.get(photo);
      if (cur && cur.promise === promise) inFlightCropSize.delete(photo);
    });
  inFlightCropSize.set(photo, { key, promise });
  return promise;
}

export function photoExportSize(photo: Photo, engine: Engine | null): [number, number] {
  const src = photoSourceSize(photo);
  const gpuSize = engine?.finalSize() ?? null;
  if (!isPhotoCropped(photo)) {
    if (src) return src;
    if (gpuSize && gpuSize.w > 0 && gpuSize.h > 0) return [gpuSize.w, gpuSize.h];
    if (photo.bitmap && photo.bitmap.width > 0 && photo.bitmap.height > 0) {
      return [photo.bitmap.width, photo.bitmap.height];
    }
    return [4000, 3000];
  }

  if (src) {
    const key = cropCacheKey(photo, src[0], src[1]);
    const hit = croppedSizeCache.get(photo);
    if (hit && hit.key === key) return hit.size;
  }

  if (gpuSize && gpuSize.w > 0 && gpuSize.h > 0) {
    const layer = typeof engine?.layerSize === 'function' ? engine.layerSize() : null;
    if (!src) {
      if (layer && layer.w > 0 && layer.h > 0 && gpuSize.w === layer.w && gpuSize.h === layer.h) {
        return approxCroppedSize(photo, layer.w, layer.h);
      }
      return [gpuSize.w, gpuSize.h];
    }
    if (!layer || (layer.w === src[0] && layer.h === src[1])) {
      if (gpuSize.w !== src[0] || gpuSize.h !== src[1]) {
        return [gpuSize.w, gpuSize.h];
      }
    }
  }

  if (src) return approxCroppedSize(photo, src[0], src[1]);
  if (photo.bitmap && photo.bitmap.width > 0 && photo.bitmap.height > 0) {
    return approxCroppedSize(photo, photo.bitmap.width, photo.bitmap.height);
  }
  return approxCroppedSize(photo, 4000, 3000);
}

export function ensureFrameMeta(photo: Photo): Promise<FrameMetaResult | null> {
  if (photo.frameMeta) return Promise.resolve(photo.frameMeta);
  const pending = inFlightMeta.get(photo);
  if (pending && pending.version === photo.version && pending.dng === photo.dng && pending.jpg === photo.jpg) {
    return pending.promise;
  }
  const version = photo.version;
  const dng = photo.dng;
  const jpg = photo.jpg;
  const source = jpg ?? dng;
  const mtimeMs = source?.lastModified ?? photo.lastModified;
  const tzOffsetMin = Number.isFinite(mtimeMs) ? -new Date(mtimeMs).getTimezoneOffset() : 0;
  const name = photo.stem;
  const promise = readFrameMeta({
    jpg,
    dng,
    name,
    mtimeMs,
    tzOffsetMin,
  })
    .then((res) => {
      if (photo.version !== version || photo.dng !== dng || photo.jpg !== jpg) return null;
      photo.frameMeta = res;
      return res;
    })
    .catch(() => null)
    .finally(() => {
      const cur = inFlightMeta.get(photo);
      if (cur && cur.promise === promise) inFlightMeta.delete(photo);
    });
  inFlightMeta.set(photo, { version, dng, jpg, promise });
  return promise;
}

export function checkMissingLogo(photo: Photo, onToast?: (msg: string) => void): boolean {
  if (!logoStore.loadedOk()) return false;
  const id = photo.border.logo;
  if (!id || id === 'ricoh' || id === 'none') return false;
  if (logoStore.info(id)) {
    deletePendingInheritedLogo(photo, id);
    return false;
  }
  clearDeletedFrameLogoPref(id);
  const silent = hasPendingInheritedLogo(photo, id);
  photo.border = normalizeFrame(
    silent
      ? { ...photo.border, logo: 'ricoh', show_logo: true, logo_size: 'medium', logo_mode: 'auto' }
      : { ...photo.border, logo: 'ricoh', show_logo: true },
  );
  if (silent) {
    borderHistoryAmender?.(photo, id, {
      logo: photo.border.logo,
      show_logo: photo.border.show_logo,
      logo_size: photo.border.logo_size,
      logo_mode: photo.border.logo_mode,
    });
    if (borderHistoryAmender) deletePendingInheritedLogo(photo, id);
  } else {
    onToast?.(MISSING_LOGO_TOAST);
  }
  return true;
}

export function autoMonoMessage(frame: FrameSpec, explicitInfo?: LogoInfo | null): string | null {
  if (!LOGO_STYLES.includes(frame.style) || frame.style === 'blur_fill') return null;
  const id = frame.logo || (frame.show_logo === false ? 'none' : 'ricoh');
  if (id === 'ricoh' || id === 'none' || frame.show_logo === false) return null;
  if (frame.logo_mode !== 'auto') return null;
  const info = explicitInfo ?? logoStore.info(id);
  if (!info || info.opaque) return null;
  const bgLum = styleBgLum(frame);
  if (pickLogoMode(info, 'auto', bgLum) !== 'mono') return null;
  const tone = bgLum < 128 ? '白色' : '深色';
  return `标志和这个边框的颜色太接近，已自动改成${tone}。要用原色，把「颜色」改成「原色」。`;
}

export function buildFrameRequestJson(
  ew: number,
  eh: number,
  photo: Photo,
  logoId: string | undefined,
): string {
  const logos: LogoInfo[] = [];
  if (logoId && logoId !== 'ricoh' && logoId !== 'none') {
    const info = logoStore.info(logoId);
    if (info) logos.push(info);
  }
  return JSON.stringify({
    w: ew,
    h: eh,
    meta: photo.frameMeta?.frame ?? {},
    logos,
    mark: GXR_MARK,
  });
}

export function buildStampRequestJson(
  ew: number,
  eh: number,
  photo: Photo,
  borderFrame: FrameSpec | null,
): string {
  const logos: LogoInfo[] = [];
  if (borderFrame && borderFrame.logo && borderFrame.logo !== 'ricoh' && borderFrame.logo !== 'none') {
    const info = logoStore.info(borderFrame.logo);
    if (info) logos.push(info);
  }
  return JSON.stringify({
    w: ew,
    h: eh,
    meta: photo.frameMeta?.frame ?? {},
    logos,
    mark: GXR_MARK,
    taken: momentFromIso(photo.frameMeta?.taken),
    file_time: momentFromIso(photo.frameMeta?.file_time),
    frame: borderFrame,
  });
}

export function commitFrame(
  photo: Photo,
  patch: Partial<FrameSpec>,
  onChanged?: () => void,
): boolean {
  if (typeof patch.logo === 'string' && patch.logo !== 'ricoh' && patch.logo !== 'none') {
    deletePendingInheritedLogo(photo, patch.logo);
  }
  const next = normalizeFrame({ ...photo.border, ...patch });
  if (sameFrameSpec(next, photo.border)) return false;
  photo.border = next;
  saveFramePrefPatch(next.style, patch);
  photo.rev += 1;
  scheduleDraftSave();
  onChanged?.();
  return true;
}

export function commitSelectStyle(
  photo: Photo,
  style: FrameStyle,
  onChanged?: () => void,
): boolean {
  const framePatch = resolveInheritedFramePref(photo.border, style, loadFramePref());
  const inherited = resolveInheritedFrameLogo(photo.border, style, loadFrameLogoPref(), logoLookup);
  if (inherited.missingCustomId && logoStore.loadedOk()) clearDeletedFrameLogoPref(inherited.missingCustomId);
  const selected = selectFrame(photo.border, style);
  const next =
    framePatch || inherited.patch
      ? normalizeFrame({ ...selected, ...(framePatch ?? {}), ...(inherited.patch ?? {}) })
      : selected;
  if (sameFrameSpec(next, photo.border)) return false;
  photo.border = next;
  if (inherited.pendingCustomId) {
    recordPendingInheritedLogo(photo, inherited.pendingCustomId);
  }
  photo.rev += 1;
  scheduleDraftSave();
  onChanged?.();
  return true;
}

export function commitStamp(
  photo: Photo,
  patch: Partial<StampSpec>,
  onChanged?: () => void,
): boolean {
  const stampPatch = resolveInheritedStampPref(photo.stamp, patch, loadStampPref(), photo.border.style);
  const next = normalizeStamp({ ...photo.stamp, ...(stampPatch ?? {}), ...patch });
  if (sameStampSpec(next, photo.stamp)) return false;
  photo.stamp = next;
  saveStampPrefPatch(patch);
  photo.rev += 1;
  scheduleDraftSave();
  onChanged?.();
  return true;
}

export function effectiveCardLogo(
  current: FrameSpec,
): Pick<FrameSpec, 'logo' | 'show_logo' | 'logo_size' | 'logo_mode'> {
  return effectiveCardLogoFields(current, loadFrameLogoPref(), logoLookup);
}

export function cardSpecFor(style: FrameStyle, current: FrameSpec): FrameSpec | null {
  if (style === 'none') return null;
  const base = { ...DEFAULT_FRAME, ...current };
  if (style === current.style) return base;
  const next = selectFrame(base, style);
  const framePatch = resolveInheritedFramePref(base, style, loadFramePref());
  const { patch } = resolveInheritedFrameLogo(base, style, loadFrameLogoPref(), logoLookup);
  return framePatch || patch ? normalizeFrame({ ...next, ...(framePatch ?? {}), ...(patch ?? {}) }) : next;
}

export function decoFontsReady(frame: FrameSpec | null, stamp: StampSpec | null): boolean {
  const needed = fontsNeeded(frame, stamp);
  return needed.every((k) => fontReady(k));
}

export async function resolveStageDeco(
  photo: Photo,
  engine: Engine | null,
  onAsyncUpdate: () => void,
  onToast?: (msg: string) => void,
  isAlive: () => boolean = () => true,
): Promise<Deco | null> {
  const version = photo.version;
  const dng = photo.dng;
  const jpg = photo.jpg;
  const stillAlive = (): boolean =>
    photo.version === version && photo.dng === dng && photo.jpg === jpg && isAlive();

  const hasFrame = photo.border.style !== 'none';
  const hasStamp = photo.stamp.enabled;
  if (!hasFrame && !hasStamp) return null;

  if (!logoStore.loaded()) {
    void logoStore.ensureLoaded().then(
      () => {
        if (stillAlive()) onAsyncUpdate();
      },
      () => undefined,
    );
  } else if (checkMissingLogo(photo, onToast)) {
    photo.rev += 1;
  }

  if (!photo.frameMeta) {
    void ensureFrameMeta(photo).then((res) => {
      if (res && stillAlive()) onAsyncUpdate();
    });
  }

  if (isPhotoCropped(photo) && photoSourceSize(photo)) {
    await ensureCroppedPhotoSize(photo);
    if (!stillAlive()) return null;
  }

  const [ew, eh] = photoExportSize(photo, engine);
  const frameSpec = hasFrame ? photo.border : null;
  const stampSpec = hasStamp ? photo.stamp : null;
  const needed = fontsNeeded(frameSpec, stampSpec);
  ensureFontsLoaded(needed, onAsyncUpdate, stillAlive);

  const logoId = frameSpec?.logo;
  const logoInfo = logoId && logoId !== 'ricoh' && logoId !== 'none' ? logoStore.info(logoId) : null;
  const key = JSON.stringify([
    photo.id,
    version,
    ew,
    eh,
    photo.crop ?? null,
    photo.geometry?.straighten ?? 0,
    frameSpec,
    stampSpec,
    photo.frameMeta ?? null,
    logoInfo,
  ]);
  const cached = decoCache.get(key);
  if (cached) return cached;

  const borderStamp = Boolean(stampSpec && stampSpec.placement === 'border' && frameSpec?.style === 'instant');
  const metaJson = buildFrameRequestJson(ew, eh, photo, frameSpec?.logo);
  const stampMetaJson = stampSpec ? buildStampRequestJson(ew, eh, photo, borderStamp ? frameSpec : null) : null;

  const result = await computeFrameLayout({
    metaJson,
    frameSpecJson: frameSpec ? JSON.stringify(frameSpec) : null,
    stampMetaJson,
    stampSpecJson: stampSpec ? JSON.stringify(stampSpec) : null,
    fontKeys: needed,
  });

  if (!stillAlive() || (!result.frame && !result.stamp)) return null;
  const deco: Deco = {
    key,
    frame: result.frame,
    stamp: result.stamp,
    stampOrigin: borderStamp ? [0, 0] : null,
    ew,
    eh,
    width: result.frame ? result.frame.width : ew,
    height: result.frame ? result.frame.height : eh,
  };
  rememberDeco(key, deco);
  return deco;
}

export async function resolveCardLayouts(
  photo: Photo,
  ew: number,
  eh: number,
  onFontsReady: () => void,
  isAlive: () => boolean = () => true,
): Promise<Record<string, FrameLayoutData | null>> {
  const version = photo.version;
  const stillAlive = (): boolean => photo.version === version && isAlive();
  const needed = new Set<FontKey>();
  const cards: Array<{ id: string; specJson: string }> = [];
  for (const style of FRAME_ORDER) {
    if (style === 'none') continue;
    const spec = cardSpecFor(style, photo.border);
    if (!spec) continue;
    for (const k of fontsNeeded(spec, null)) needed.add(k);
    cards.push({ id: style, specJson: JSON.stringify(spec) });
  }
  const fontKeys = [...needed];
  ensureFontsLoaded(fontKeys, onFontsReady, stillAlive);
  const cardLogo = effectiveCardLogo(photo.border);
  const metaJson = buildFrameRequestJson(ew, eh, photo, cardLogo.logo);
  return computeCardLayouts(metaJson, fontKeys, cards);
}
