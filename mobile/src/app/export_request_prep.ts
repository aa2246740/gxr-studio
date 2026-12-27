// 导出请求准备与缩略图条：拆出 ExportFlow 的纯装配逻辑，避免单文件过长。

import { unitOfLens } from '../lib/calib';
import { mergeMeta } from '../lib/exif';
import {
  PRESET_MISSING_LOGO_WARNING,
  presetFingerprint,
  resolvePresetForPhoto,
  type ExportPreset,
} from '../lib/export_presets';
import { buildRequest, usedLogoId, type RequestPhoto } from '../lib/export_request';
import { fontsNeeded, type FontKey } from '../lib/fonts';
import { normalizeFrame } from '../lib/frame_spec';
import { findFirstHalfNeighbor, normalizedHalfframeMode, type HalfframeRole } from '../lib/halfframe';
import { isDisplaySpace } from '../lib/lut';
import { adoptedSelectionOf, cameraRecipeErrorOf, photoWithAdopted, recipeUnitOf, shelf, shelves, type Card } from '../lib/recipes';
import type { Book } from './book';
import { el } from './dom';
import { displayBitmapOf } from './edited_thumbs';
import { batchPhotoId, type BatchItem, type ExportBatch } from './export_batch';
import type { ExportOptions } from './export_queue';
import { EXPORT_ICON, exportIco } from './export_ready';
import { logoStore } from './logo_store';
import type { LutBook } from './lut_book';
import type { Photo } from './model';

export function cardsFor(book: Book, photo: Photo): Card[] {
  const dat = book.dat;
  if (!dat) return [];
  const adopted = adoptedSelectionOf(photo, dat);
  const unit = recipeUnitOf(photo.choice, adopted, unitOfLens(mergeMeta(photo.jpgMeta, photo.dngMeta).lens));
  return shelf(shelves(dat.listing, unit), 'all');
}

export function requestPhoto(photo: Photo, lutBook?: LutBook, book?: Book): RequestPhoto {
  const view = book ? photoWithAdopted(photo, book.dat) : photo;
  const meta = mergeMeta(photo.jpgMeta, photo.dngMeta);
  const source = photo.jpg ?? photo.dng;
  const lutRecord = photo.lut ? lutBook?.get(photo.lut) : undefined;
  const border = photo.border ? { ...photo.border } : null;
  const stamp = photo.stamp ? { ...photo.stamp } : null;
  const logoId = usedLogoId(border);
  return {
    stem: photo.stem,
    dngName: photo.dng?.name ?? null,
    jpgName: photo.jpg?.name ?? null,
    lens: meta.lens,
    iso: meta.iso,
    choice: view.choice ? { ...view.choice } : null,
    levels: new Map([...view.levels].map(([k, v]) => [k, { ...v }])),
    memory: new Map([...photo.memory].map(([k, v]) => [k, { ...v }])),
    lut: photo.lut,
    lutInputSpace: lutRecord?.input_space ?? null,
    knobs: { ...photo.knobs },
    curve: photo.curve ?? null,
    creative: photo.creative ? { ...photo.creative } : null,
    frame: photo.frame ? { ...photo.frame } : null,
    geometry: photo.geometry ? { ...photo.geometry } : undefined,
    crop: photo.crop
      ? {
          preset: photo.crop.preset,
          rect: [photo.crop.rect[0], photo.crop.rect[1], photo.crop.rect[2], photo.crop.rect[3]],
          angle_deg: photo.crop.angle_deg,
        }
      : null,
    border,
    stamp,
    logoInfo: logoId ? logoStore.info(logoId) : null,
    sourceModified: source?.lastModified ?? photo.lastModified,
  };
}

export interface ExportSnapshot {
  id: string;
  stem: string;
  version: number;
  diptych: boolean;
  dng: File | null;
  jpg: File | null;
  reqPhoto: RequestPhoto;
  cards: Card[];
  explicitChoice: boolean;
  recipeOff: boolean;
  note?: string;
  /** 样式覆盖了边框且引用了自定义标志：等 logoStore 异步加载后若仍缺失需安全降级。 */
  presetCustomLogo?: boolean;
}

export interface PreparedLaunch {
  snapshots: ExportSnapshot[];
  items: BatchItem[];
  resolvedOptions: ExportOptions;
  presetFp: string;
  cubeIds: string[];
  fontKeys: FontKey[];
  logoIds: string[];
  warnings: string[];
}

/**
 * 统一装配一次批次启动：基于快照中的预设（绝不再读全局 activePreset）解析每张照片的导出层覆盖，
 * 并严格基于套用预设后的 RequestPhoto 收集 LUT / 字体 / 自定义标志与缺失标志降级提示。
 */
export function prepareExportLaunch(
  photos: readonly Photo[],
  options: ExportOptions,
  book: Book,
  lutBook: LutBook | undefined,
  build: string,
  binding?: string,
  onlyIds?: readonly string[],
): PreparedLaunch {
  const dat = book.dat;
  const preset: ExportPreset | null = options.preset ?? null;
  const presetFp = options.presetFp ?? presetFingerprint(preset);
  const warnings = new Set<string>();
  let resolvedOptions: ExportOptions = options;
  const snapshots: ExportSnapshot[] = photos.map((photo) => {
    const baseReq = requestPhoto(photo, lutBook, book);
    const resolved = resolvePresetForPhoto(baseReq, preset, options, logoStore);
    resolvedOptions = resolved.options;
    if (resolved.warning) warnings.add(resolved.warning);
    const presetCustomLogo = Boolean(preset && usedLogoId(resolved.photo.border) !== null);
    return {
      id: photo.id,
      stem: photo.stem,
      version: photo.version,
      diptych: Boolean(photo.diptych),
      dng: photo.dng,
      jpg: photo.jpg,
      explicitChoice: photo.choice !== null,
      recipeOff: Boolean(photo.recipeOff),
      reqPhoto: resolved.photo,
      cards: cardsFor(book, photo),
      note: cameraRecipeErrorOf(photo, dat)?.message,
      presetCustomLogo,
    };
  });
  const finalOptions: ExportOptions = { ...resolvedOptions, preset, presetFp };
  const items = buildBatchItems(snapshots, finalOptions, build, binding, onlyIds);
  const cubeIds = [...new Set(snapshots.map((s) => s.reqPhoto.lut).filter((id): id is string => Boolean(id)))];
  const fontKeys = [...new Set(snapshots.flatMap((s) => fontsNeeded(s.reqPhoto.border, s.reqPhoto.stamp)))];
  const logoIds = [...new Set(snapshots.map((s) => usedLogoId(s.reqPhoto.border)).filter((id): id is string => id !== null))];
  return { snapshots, items, resolvedOptions: finalOptions, presetFp, cubeIds, fontKeys, logoIds, warnings: [...warnings] };
}

export interface HalfframeFirstNeighbor {
  id: string;
  stem: string;
  version: number;
  jpg: File | null;
}

/**
 * 照桌面 halfframe_export.py:300-396 构造单格请求：保留调色（adjust / curve / display-space lut），
 * 关闭裁剪、拉直、边框、时间戳、配方与 HDR；文件名对齐桌面：
 * - 第 1 格：库里有第 1 张原片时用 `<photo1>_gxr_half.jpg`，缺第 1 张时用 `<photo2>_1_gxr_half.jpg`；
 * - 第 2 格：一律用 `<photo2>_gxr_half.jpg`。
 */
export function singleHalfRequestPhoto(
  reqPhoto: RequestPhoto,
  role: HalfframeRole,
  firstNeighbor?: { stem: string; jpg: File | null } | null,
): RequestPhoto {
  const stem = role === 'first' ? (firstNeighbor ? firstNeighbor.stem : `${reqPhoto.stem}_1`) : reqPhoto.stem;
  const keepLut = Boolean(reqPhoto.lut && isDisplaySpace(reqPhoto.lutInputSpace));
  return {
    ...reqPhoto,
    stem,
    dngName: null,
    jpgName: role === 'first' && firstNeighbor?.jpg ? firstNeighbor.jpg.name : reqPhoto.jpgName,
    sourceModified: role === 'first' && firstNeighbor?.jpg ? firstNeighbor.jpg.lastModified : reqPhoto.sourceModified,
    choice: null,
    lut: keepLut ? reqPhoto.lut : null,
    lutInputSpace: keepLut ? reqPhoto.lutInputSpace : null,
    levels: new Map(),
    memory: new Map(),
    frame: null,
    geometry: undefined,
    crop: null,
    border: null,
    stamp: null,
    logoInfo: null,
  };
}

/** 将一批快照按半格导出模式展开为 1（双联一张/普通）、2（两张单格）或 3（都要）条 BatchItem；传 `onlyIds` 时只保留指定失败条目。 */
export function buildBatchItems(
  snapshots: readonly ExportSnapshot[],
  options: ExportOptions,
  build: string,
  binding?: string,
  onlyIds?: readonly string[],
): BatchItem[] {
  const hfMode = normalizedHalfframeMode(options.halfframe);
  const allow = onlyIds ? new Set(onlyIds) : null;
  const presetFp = options.presetFp ?? presetFingerprint(options.preset ?? null);
  const items: BatchItem[] = [];
  for (const s of snapshots) {
    if (!s.diptych || hfMode === 'diptych') {
      if (!allow || allow.has(s.id)) {
        items.push({
          id: s.id,
          stem: s.stem,
          version: s.version,
          dng: s.dng,
          jpg: s.jpg,
          req: buildRequest(s.reqPhoto, s.cards, options, build, binding),
          presetFp,
          ...(s.note ? { cameraRecipeNote: s.note } : {}),
        });
      }
      continue;
    }
    if (hfMode === 'both' && (!allow || allow.has(s.id))) {
      items.push({
        id: s.id,
        photoId: s.id,
        stem: s.stem,
        version: s.version,
        dng: s.dng,
        jpg: s.jpg,
        req: buildRequest(s.reqPhoto, s.cards, options, build, binding),
        presetFp,
        ...(s.note ? { cameraRecipeNote: s.note } : {}),
      });
    }
    const singleOpts = { size: options.size, quality: options.quality, hdr: false };
    for (const [role, idx] of [
      ['first', '1'],
      ['second', '2'],
    ] as const) {
      const entryId = `${s.id}#half:${idx}`;
      if (allow && !allow.has(entryId)) continue;
      const halfPhoto = singleHalfRequestPhoto(s.reqPhoto, role);
      items.push({
        id: entryId,
        photoId: s.id,
        halfframeRole: role,
        halfframeSource: role === 'first' ? 'diptych-first' : 'diptych-second',
        stripCopyright: role === 'first',
        stem: halfPhoto.stem,
        version: s.version,
        dng: null,
        jpg: s.jpg,
        req: buildRequest(halfPhoto, [], singleOpts, build, binding),
        presetFp,
      });
    }
  }
  return items;
}

/** 查清本批里要导出「第 1 格」的双联各自在库里是否有配对的第 1 张原片（同桌面编号/方向/MPF 规则）。 */
export async function resolveHalfframeFirstNeighbors(
  photos: readonly Photo[],
  library: readonly Photo[],
  items: readonly BatchItem[],
): Promise<Map<string, HalfframeFirstNeighbor>> {
  const wantIds = new Set(items.filter((it) => it.halfframeRole === 'first').map((it) => batchPhotoId(it)));
  const targets = photos.filter((p) => wantIds.has(p.id));
  const found = await Promise.all(targets.map(async (p) => [p.id, await findFirstHalfNeighbor(p, library)] as const));
  const map = new Map<string, HalfframeFirstNeighbor>();
  for (const [id, neighbor] of found) {
    if (neighbor?.jpg) {
      map.set(id, { id: neighbor.id, stem: neighbor.stem, version: neighbor.version, jpg: neighbor.jpg });
    }
  }
  return map;
}

/** 库里有配对的第 1 张原片时，把「第 1 格」条目切换为切第 1 张中心条带、保留第 1 张原 EXIF 与文件名。 */
export function applyHalfframeFirstNeighbors(
  snapshots: readonly ExportSnapshot[],
  items: BatchItem[],
  neighbors: ReadonlyMap<string, HalfframeFirstNeighbor>,
  options: ExportOptions,
  build: string,
  binding?: string,
): void {
  if (!neighbors.size) return;
  const snapById = new Map(snapshots.map((s) => [s.id, s]));
  const singleOpts = { size: options.size, quality: options.quality, hdr: false };
  for (const item of items) {
    if (item.halfframeRole !== 'first') continue;
    const pid = batchPhotoId(item);
    const neighbor = neighbors.get(pid);
    const snap = snapById.get(pid);
    if (!neighbor?.jpg || !snap) continue;
    const halfPhoto = singleHalfRequestPhoto(snap.reqPhoto, 'first', neighbor);
    item.halfframeSource = 'first-strip';
    item.stripCopyright = false;
    item.sourcePhotoId = neighbor.id;
    item.sourceVersion = neighbor.version;
    item.stem = halfPhoto.stem;
    item.jpg = neighbor.jpg;
    item.req = buildRequest(halfPhoto, [], singleOpts, build, binding);
  }
}

/**
 * 没手动选配方时采用相机里选的配方，改写 reqPhoto，返回该用的卡片；没有可采用的配方时返回 null。
 * 普通导出和关机图共用这一份，保证两边渲染同一张成片。
 */
export function adoptCameraRecipe(reqPhoto: RequestPhoto, cards: Card[], photo: Photo, dat: Book['dat']): Card[] | null {
  const adopted = adoptedSelectionOf(photo, dat);
  if (!adopted) return null;
  reqPhoto.choice = { ...adopted.choice };
  reqPhoto.levels = new Map([[adopted.choice.id, { ...adopted.levels }]]);
  return dat ? shelf(shelves(dat.listing, recipeUnitOf(null, adopted, unitOfLens(reqPhoto.lens))), 'all') : cards;
}

export function applyAdoptedAndLogos(
  photos: Photo[],
  snapshots: ExportSnapshot[],
  items: BatchItem[],
  dat: Book['dat'],
  needAdopt: boolean,
  hasLogos: boolean,
  options: ExportOptions,
  build: string,
  binding?: string,
): string[] {
  const byPhoto = new Map<string, BatchItem[]>();
  const warnings = new Set<string>();
  for (const item of items) {
    const pid = batchPhotoId(item);
    const list = byPhoto.get(pid);
    if (list) list.push(item);
    else byPhoto.set(pid, [item]);
  }
  photos.forEach((photo, idx) => {
    const snap = snapshots[idx];
    let changed = false;
    const logoId = hasLogos ? usedLogoId(snap.reqPhoto.border) : null;
    if (logoId) {
      const info = logoStore.info(logoId);
      if (info) {
        snap.reqPhoto.logoInfo = info;
      } else if (snap.presetCustomLogo && snap.reqPhoto.border) {
        snap.reqPhoto.border = normalizeFrame({ ...snap.reqPhoto.border, logo: 'ricoh', show_logo: true });
        snap.reqPhoto.logoInfo = null;
        warnings.add(PRESET_MISSING_LOGO_WARNING);
      } else {
        snap.reqPhoto.logoInfo = null;
      }
      changed = true;
    }
    const targetItems = byPhoto.get(photo.id) ?? [];
    if (needAdopt && !snap.explicitChoice && !snap.recipeOff) {
      const adoptedCards = adoptCameraRecipe(snap.reqPhoto, snap.cards, photo, dat);
      if (adoptedCards) {
        snap.cards = adoptedCards;
        changed = true;
      }
      const note = cameraRecipeErrorOf(photo, dat)?.message;
      if (note) {
        for (const item of targetItems) {
          if (!item.halfframeRole) item.cameraRecipeNote = note;
        }
      }
    }
    if (changed) {
      for (const item of targetItems) {
        if (!item.halfframeRole) item.req = buildRequest(snap.reqPhoto, snap.cards, options, build, binding);
      }
    }
  });
  return [...warnings];
}

export function buildExportThumbs(
  batch: ExportBatch,
  photoById: (id: string) => Photo | undefined,
  bookGen = 0,
  lutTokenFor: (id: string) => string | null = (id) => id,
): HTMLElement {
  const row = el('div', 'pthumbs');
  const { done } = batch.progress();
  const start = Math.max(0, Math.min(done - 2, batch.items.length - 6));
  for (const item of batch.items.slice(start, start + 6)) {
    const state = batch.states.get(item.id) ?? 'wait';
    const t = el('div', `t ${state}`);
    t.dataset.id = item.id;
    const target = photoById(batchPhotoId(item));
    const lutToken = target?.lut ? lutTokenFor(target.lut) : null;
    const bitmap = target ? displayBitmapOf(target, bookGen, lutToken) : null;
    if (bitmap) {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0);
        t.append(canvas);
      } else {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    if (state === 'run') t.append(el('span', 'spin'));
    else if (state === 'ok' || state === 'saved' || state === 'fail') {
      if (state === 'saved') t.classList.add('ok');
      const st = el('span', 'st');
      st.append(exportIco(state === 'fail' ? EXPORT_ICON.x : EXPORT_ICON.check));
      t.append(st);
    }
    row.append(t);
  }
  return row;
}
