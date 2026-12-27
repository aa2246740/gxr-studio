// 模块 Worker：WASM 只在这里加载。主线程把 DNG 的一份拷贝传进来，原件留给显卡引擎。
// 也在这里：读相机配方文件（camdata_*）、读校准数据 zip 并核对、做烘焙表（color_bake）。

import init, {
  apply_creative_rgb, camdata_camera_recipe, camdata_entries, camdata_parse,
  color_bake, color_calib_check, color_calib_pack, color_listing, color_resolve,
  dng_describe, export_meta_photo, export_output_sizes, frame_layout,
  geom_crop_write, geom_final_box, geom_geometry_write,
  hdr_gain, hdr_luma, hdrtrack_begin, hdrtrack_box, hdrtrack_frame, hdrtrack_stamp, hdrtrack_to_grid, hdrtrack_warp,
  lut_identify, lut_parse, stamp_layout,
} from '../wasm-pkg/gxr_wasm.js';
import wasmUrl from '../wasm-pkg/gxr_wasm_bg.wasm?url';
import { checkPack } from '../lib/calib';
import { photoMetaFromTiff } from '../lib/exif';
import { FONT_URLS } from '../lib/font_assets';
import { packFonts, type FontKey } from '../lib/fonts';
import {
  deleteLutRecord,
  loadLutBatchSnapshot,
  loadLutBlob,
  loadLutLibraryMeta,
  loadPack,
  patchLutRecord,
  saveLut,
  savePack,
} from '../lib/idb';
import {
  cleanLogoName,
  cropImageData,
  hasWhiteBackground,
  isOpaqueImageData,
  keyWhiteImageData,
  LOGO_ERR,
  LOGO_LIMITS,
  logoStats,
  sniffImageMagic,
  trimBounds,
  type RgbaPixels,
} from '../lib/logo_key';
import {
  LUT_ERRORS,
  MAX_CUBE_BYTES,
  buildLutRecord,
  decodeCubeUtf8,
  readLutHeader,
  sha256Hex,
  type IdentifyReport,
  type LutRecord,
  type ParsedCubeSummary,
} from '../lib/lut';
import { shotSize } from '../lib/photo_size';
import { readStoredZip, ZIP_LIMITS } from '../lib/zip';
import { runHdrChain } from './hdr_chain';
import { rgbaToRgb, PREVIEW_FACTOR } from './hdr_grid';
import type {
  BakeArgs,
  CalibCheckArgs,
  CameraRecipeArgs,
  CoreOp,
  CoreReply,
  CoreRequest,
  FrameLayoutArgs,
  FrameMetaArgs,
  LogoSaveArgs,
  LutBlobArgs,
  LutDeleteArgs,
  LutImportArgs,
  LutPatchArgs,
  LutSnapshotArgs,
  ResolveArgs,
} from './protocol';

const fontCache = new Map<FontKey, Uint8Array>();

const EMPTY = new Uint8Array(0);
let ready: Promise<unknown> | null = null;
let sharedModule: WebAssembly.Module | null = null;
let poolManaged = false;
let wasmFallback = false;
let moduleWait: { p: Promise<WebAssembly.Module | null>; ok: (m: WebAssembly.Module | null) => void; err: (e: Error) => void } | null = null;

function settleModule(mod: WebAssembly.Module | null, err?: Error): void {
  const wait = moduleWait;
  moduleWait = null;
  if (err) wait?.err(err);
  else wait?.ok(mod);
}

function requestSharedModule(): Promise<WebAssembly.Module | null> {
  if (sharedModule) return Promise.resolve(sharedModule);
  if (wasmFallback || !poolManaged) return Promise.resolve(null);
  if (!moduleWait) {
    let okFn!: (m: WebAssembly.Module | null) => void;
    let errFn!: (e: Error) => void;
    const p = new Promise<WebAssembly.Module | null>((resolve, reject) => { okFn = resolve; errFn = reject; });
    moduleWait = { p, ok: okFn, err: errFn };
    self.postMessage({ needWasm: true });
  }
  return moduleWait.p;
}

function load(): Promise<unknown> {
  if (ready) return ready;
  const attempt = (async () => {
    const mod = sharedModule ?? (await requestSharedModule());
    return mod ? init({ module_or_path: mod }) : init({ module_or_path: wasmUrl });
  })();
  const tracked = attempt.catch((err: unknown) => {
    if (ready === tracked) ready = null;
    throw err;
  });
  ready = tracked;
  return tracked;
}

/** 核心的错误是 JSON 文本（kind、message）；拿出 code 和 message，拿不出就原样。 */
function coreError(err: unknown): { code?: string; message: string } {
  const text = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(text) as { error?: { kind?: unknown; message?: unknown }; message?: unknown };
    const code = typeof parsed.error?.kind === 'string' ? parsed.error.kind : undefined;
    const message = parsed.error?.message ?? parsed.message;
    if (typeof message === 'string') return { code, message };
  } catch {
    /* 不是 JSON，就用原文。 */
  }
  return { message: text };
}

function coreMessage(err: unknown): string {
  return coreError(err).message;
}

function ok(id: number, json: string, buffers: ArrayBuffer[] = []): void {
  const reply: CoreReply = { id, ok: true, json, buffers };
  self.postMessage(reply, { transfer: buffers });
}

function failed(id: number, err: unknown): void {
  const parsed = coreError(err);
  const reply: CoreReply = { id, ok: false, code: parsed.code, message: parsed.message };
  self.postMessage(reply);
}

function own(view: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(view.length);
  copy.set(view);
  return copy.buffer;
}

function describe(id: number, buffer: ArrayBuffer): void {
  const bytes = new Uint8Array(buffer);
  const text = dng_describe(bytes);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    ok(id, text);
    return;
  }
  // 镜头和 ISO：配方要按镜头单元和 ISO 选模型（桌面 meta.read_dng_meta 的同一组标签）。
  data.meta = photoMetaFromTiff(bytes);
  ok(id, JSON.stringify(data));
}

function libraryView(library: ArrayBuffer | null | undefined): Uint8Array | undefined {
  // 拷一份再交给 WASM：同一个库还要原样还给主线程，不能被借走。
  return library ? new Uint8Array(library.slice(0)) : undefined;
}

function dat(id: number, buffer: ArrayBuffer, library: ArrayBuffer | null): void {
  const bytes = new Uint8Array(buffer);
  const summary = camdata_parse(bytes, libraryView(library));
  // 配方列表照桌面 CameraData.listing（内置、文件里的 Looks、相机里的用户配方，各带旋钮）。
  const listing = color_listing(bytes, libraryView(library));
  const entries = camdata_entries(bytes, libraryView(library));
  // DAT 和库的字节原样还回去：之后每次 color_resolve 都要用（主线程不再复制一份）。
  const back = [own(entries), buffer];
  if (library) back.push(library);
  ok(id, JSON.stringify({ summary, listing }), back);
}

/** 一个配方选择 → 552 字节条目（旋钮已经套上，和桌面 CameraData.resolve 一样）。 */
function resolve(id: number, args: ResolveArgs): void {
  const text = color_resolve(new Uint8Array(args.dat), new TextEncoder().encode(args.recipe), libraryView(args.library));
  ok(id, text);
}

/** Exif Copyright 拍摄标签 → 拍摄配方选择或桌面同款错误 JSON。 */
function cameraRecipe(id: number, args: CameraRecipeArgs): void {
  const datView = args.dat && args.dat.byteLength > 0 ? new Uint8Array(args.dat) : undefined;
  let payload: string;
  try {
    payload = camdata_camera_recipe(args.tag, datView, libraryView(args.library));
  } catch (err) {
    const info = coreError(err);
    payload = JSON.stringify({ error: { code: info.code ?? 'camera_recipe_error', message: info.message } });
  }
  ok(id, payload);
}

/** 校准包对这个单元、这个 ISO 的 model_for 检查（gxr-cli color-calib-check --dir 的同一段代码）。 */
function calibCheck(id: number, args: CalibCheckArgs): void {
  const index: Record<string, [number, number]> = {};
  let size = 0;
  args.names.forEach((name, i) => {
    index[name] = [size, args.blobs[i].byteLength];
    size += args.blobs[i].byteLength;
  });
  const blob = new Uint8Array(size);
  args.blobs.forEach((part, i) => blob.set(new Uint8Array(part), index[args.names[i]][0]));
  const text = color_calib_check(
    new Uint8Array(args.manifest),
    new TextEncoder().encode(JSON.stringify(index)),
    blob,
    new Uint8Array(args.stock),
    args.unit,
    args.iso,
  );
  ok(id, text);
}

/** manifest 单独，其余文件拼成一块，加 `{名字: [偏移, 长度]}` 索引（color_calib_pack 的输入）。 */
function packBlob(entries: Map<string, Uint8Array>): { manifest: Uint8Array; index: Uint8Array; blob: Uint8Array } {
  const index: Record<string, [number, number]> = {};
  let size = 0;
  for (const [name, data] of entries) {
    if (name === 'manifest.json') continue;
    index[name] = [size, data.length];
    size += data.length;
  }
  const blob = new Uint8Array(size);
  for (const [name, data] of entries) if (name !== 'manifest.json') blob.set(data, index[name][0]);
  return { manifest: entries.get('manifest.json') ?? new Uint8Array(), index: new TextEncoder().encode(JSON.stringify(index)), blob };
}

/** 核对一份 zip；`save` 给了就在这里（Worker 里）存进 IndexedDB，主线程不复制整包。 */
async function checkZip(id: number, buffer: ArrayBuffer, extra: Record<string, unknown>, save: { name: string; savedAt: number } | null): Promise<void> {
  const zip = readStoredZip(new Uint8Array(buffer));
  if (!zip.ok) {
    ok(id, JSON.stringify({ ok: false, zip: zip.reason, detail: zip.detail }));
    return;
  }
  const checked = await checkPack(zip.entries);
  if (!checked.ok) {
    ok(id, JSON.stringify({ ok: false, message: checked.message, detail: checked.detail }));
    return;
  }
  // 存之前先跑核心的包级检查（gxr-cli color-calib-check --dir 不带 --unit 的同一段代码）：版本、单元、每个单元
  // 的文件清单和 SHA-256。旧版本、单元为空或不认得的包在这里就拒收，不会存下来再显示「已导入」（Sol r3）。
  await load();
  let units: Array<{ unit: string }>;
  try {
    const { manifest, index, blob } = packBlob(zip.entries);
    const reply = JSON.parse(color_calib_pack(manifest, index, blob)) as { units: string[] };
    units = reply.units.map((unit) => ({ unit }));
  } catch (err) {
    ok(id, JSON.stringify({ ok: false, message: coreMessage(err), detail: 'pack' }));
    return;
  }
  // 只有真的写进 IndexedDB 才算存下了：事务失败、或者已经有更新的版本都不算（Sol r2）。
  let saved = true;
  if (save) {
    try {
      saved = await savePack({ zip: buffer, name: save.name, savedAt: save.savedAt });
    } catch {
      saved = false;
    }
  }
  const names = [...zip.entries.keys()];
  ok(
    id,
    JSON.stringify({ ok: true, units, manifestSha256: checked.manifestSha256, names, saved, ...extra }),
    names.map((name) => own(zip.entries.get(name) ?? new Uint8Array())),
  );
}

/** 导入：先看大小，超过上限一个字节都不读（Sol r1）。 */
async function calibFile(id: number, file: File, meta: { name: string; savedAt: number }): Promise<void> {
  if (file.size > ZIP_LIMITS.bytes) {
    ok(id, JSON.stringify({ ok: false, zip: 'too_big', detail: 'file' }));
    return;
  }
  const buffer = await file.arrayBuffer();
  await checkZip(id, buffer, {}, meta);
}

/** 打开页面时：IndexedDB 里存的那份也在 Worker 里读、重新核对。 */
async function calibRestore(id: number): Promise<void> {
  const stored = await loadPack();
  if (!stored) {
    ok(id, JSON.stringify({ ok: false, none: true }));
    return;
  }
  await checkZip(id, stored.zip, { name: stored.name, savedAt: stored.savedAt }, null);
}

/**
 * 内置的默认校准：下载，先核对整个文件的 SHA-256 是记下的那一份，再和用户导入一样核对（不存 IndexedDB）。
 * 下载不下来回 `detail: 'fetch'`，文件不对回 `detail: 'sha256'`，都不抛。
 */
async function calibDefault(id: number, args: { url: string; sha256: string }): Promise<void> {
  let buffer: ArrayBuffer;
  try {
    const res = await fetch(args.url, { priority: 'low' } as RequestInit);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // 先看声明的长度：不像校准包的大文件一个字节都不读。
    if (Number(res.headers.get('content-length') ?? 0) > ZIP_LIMITS.bytes) {
      ok(id, JSON.stringify({ ok: false, detail: 'sha256' }));
      return;
    }
    buffer = await res.arrayBuffer();
  } catch {
    ok(id, JSON.stringify({ ok: false, detail: 'fetch' }));
    return;
  }
  if (buffer.byteLength > ZIP_LIMITS.bytes || (await sha256Buffer(buffer)) !== args.sha256) {
    ok(id, JSON.stringify({ ok: false, detail: 'sha256' }));
    return;
  }
  await checkZip(id, buffer, {}, null);
}

function bake(id: number, args: BakeArgs): void {
  const made = color_bake(
    new Uint8Array(args.entry),
    new Uint8Array(args.stock),
    new TextEncoder().encode(args.menu),
    new Uint8Array(args.ctx),
    new Uint8Array(args.ring),
    new TextEncoder().encode(args.params),
    args.priorKey ?? undefined,
    args.prior ? new Uint8Array(args.prior) : undefined,
  );
  const reply = JSON.stringify({ meta: made.meta, gridKey: made.grid_key, reused: made.reused });
  const bytes = made.bytes();
  ok(id, reply, [own(bytes)]);
}

async function headSlice(file: File | null): Promise<Uint8Array | null> {
  if (!file) return null;
  try {
    return new Uint8Array(await file.slice(0, 1 << 20).arrayBuffer());
  } catch {
    return null;
  }
}

async function frameMeta(id: number, args: FrameMetaArgs): Promise<void> {
  const [jpgHead, dngHead] = await Promise.all([headSlice(args.jpg), headSlice(args.dng)]);
  const size = shotSize(jpgHead, dngHead);
  const mtime = args.mtimeMs ?? undefined;
  const tz = args.tzOffsetMin ?? 0;
  const raw = JSON.parse(export_meta_photo(jpgHead, dngHead, args.name, mtime, tz)) as {
    frame?: Record<string, string>;
    taken?: string | null;
    file_time?: string | null;
  };
  ok(
    id,
    JSON.stringify({
      frame: raw.frame ?? {},
      taken: raw.taken ?? null,
      file_time: raw.file_time ?? null,
      width: size?.width ?? null,
      height: size?.height ?? null,
    }),
  );
}

async function ensureFontBytes(keys: readonly FontKey[]): Promise<Array<readonly [FontKey, Uint8Array]>> {
  const unique = [...new Set(keys)].filter((k): k is FontKey => k in FONT_URLS);
  return Promise.all(
    unique.map(async (key) => {
      let bytes = fontCache.get(key);
      if (!bytes) {
        const res = await fetch(FONT_URLS[key], { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`font_${key}_${res.status}`);
        bytes = new Uint8Array(await res.arrayBuffer());
        fontCache.set(key, bytes);
      }
      return [key, bytes] as const;
    }),
  );
}

async function frameLayoutOp(id: number, args: FrameLayoutArgs): Promise<void> {
  const loaded = await ensureFontBytes(args.fontKeys);
  const { indexJson, pack } = packFonts(loaded);
  if (args.cards) {
    const cards: Record<string, unknown> = {};
    for (const card of args.cards) {
      try {
        cards[card.id] = JSON.parse(frame_layout(args.metaJson, card.specJson, indexJson, pack));
      } catch {
        cards[card.id] = null;
      }
    }
    ok(id, JSON.stringify({ cards }));
    return;
  }
  const frame = args.frameSpecJson ? JSON.parse(frame_layout(args.metaJson, args.frameSpecJson, indexJson, pack)) : null;
  const stamp =
    args.stampSpecJson && args.stampMetaJson
      ? JSON.parse(stamp_layout(args.stampMetaJson, args.stampSpecJson, indexJson, pack))
      : null;
  ok(id, JSON.stringify({ frame, stamp }));
}

function bitmapToRgba(bmp: ImageBitmap, width: number, height: number): RgbaPixels {
  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error(LOGO_ERR.unreadable);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height);
    return { width, height, data: data.data };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function resizeRgba(rgba: RgbaPixels, outW: number, outH: number): RgbaPixels {
  const srcCanvas = new OffscreenCanvas(rgba.width, rgba.height);
  const dstCanvas = new OffscreenCanvas(outW, outH);
  try {
    const sctx = srcCanvas.getContext('2d');
    if (!sctx) throw new Error(LOGO_ERR.unreadable);
    sctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height), 0, 0);
    const dctx = dstCanvas.getContext('2d', { willReadFrequently: true });
    if (!dctx) throw new Error(LOGO_ERR.unreadable);
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(srcCanvas, 0, 0, outW, outH);
    const out = dctx.getImageData(0, 0, outW, outH);
    return { width: outW, height: outH, data: out.data };
  } finally {
    srcCanvas.width = 0;
    srcCanvas.height = 0;
    dstCanvas.width = 0;
    dstCanvas.height = 0;
  }
}

async function decodeLogoFile(file: File): Promise<{ bmp: ImageBitmap } | { error: string }> {
  if (file.size > LOGO_LIMITS.bytes) return { error: LOGO_ERR.tooBig };
  let magic: 'PNG' | 'JPEG' | 'WEBP' | null = null;
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    magic = sniffImageMagic(head);
  } catch {
    return { error: LOGO_ERR.unreadable };
  }
  if (!magic) return { error: LOGO_ERR.unreadable };
  try {
    const bmp = await createImageBitmap(file, {
      imageOrientation: 'from-image',
      colorSpaceConversion: 'default',
      premultiplyAlpha: 'none',
    });
    if (
      bmp.width <= 0 ||
      bmp.height <= 0 ||
      bmp.width > LOGO_LIMITS.dim ||
      bmp.height > LOGO_LIMITS.dim ||
      bmp.width * bmp.height > LOGO_LIMITS.pixels
    ) {
      bmp.close();
      return { error: LOGO_ERR.unreadable };
    }
    return { bmp };
  } catch {
    return { error: LOGO_ERR.unreadable };
  }
}

async function logoPreview(id: number, file: File): Promise<void> {
  const decoded = await decodeLogoFile(file);
  if ('error' in decoded) {
    ok(id, JSON.stringify({ ok: false, error: decoded.error }));
    return;
  }
  const { bmp } = decoded;
  try {
    const origW = bmp.width;
    const origH = bmp.height;
    const scale = Math.min(1, 480 / Math.max(origW, origH));
    const pw = Math.max(1, Math.round(origW * scale));
    const ph = Math.max(1, Math.round(origH * scale));
    const rgba = bitmapToRgba(bmp, pw, ph);
    const whiteBg = hasWhiteBackground(rgba);
    const origOpaque = isOpaqueImageData(rgba);
    const buf = own(new Uint8Array(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength));
    ok(id, JSON.stringify({ ok: true, width: pw, height: ph, origW, origH, whiteBg, origOpaque }), [buf]);
  } finally {
    bmp.close();
  }
}

async function logoSave(id: number, file: File, args: LogoSaveArgs): Promise<void> {
  if (!Number.isFinite(args.tol) || !Number.isInteger(args.tol) || args.tol < 0 || args.tol > 60) {
    ok(id, JSON.stringify({ ok: false, error: LOGO_ERR.badTol }));
    return;
  }
  const decoded = await decodeLogoFile(file);
  if ('error' in decoded) {
    ok(id, JSON.stringify({ ok: false, error: decoded.error }));
    return;
  }
  const { bmp } = decoded;
  let rgba: RgbaPixels;
  try {
    rgba = bitmapToRgba(bmp, bmp.width, bmp.height);
  } finally {
    bmp.close();
  }
  const origOpaque = isOpaqueImageData(rgba);
  if (args.keyWhite && origOpaque) {
    rgba = keyWhiteImageData(rgba, args.tol);
  }
  const box = trimBounds(rgba);
  if (!box || Math.min(box[2], box[3]) < LOGO_LIMITS.minSide) {
    ok(id, JSON.stringify({ ok: false, error: LOGO_ERR.tooSmall }));
    return;
  }
  let trimmed = cropImageData(rgba, box);
  const longEdge = Math.max(trimmed.width, trimmed.height);
  if (longEdge > LOGO_LIMITS.storeLongEdge) {
    const scale = LOGO_LIMITS.storeLongEdge / longEdge;
    const nw = Math.max(1, Math.round(trimmed.width * scale));
    const nh = Math.max(1, Math.round(trimmed.height * scale));
    trimmed = resizeRgba(trimmed, nw, nh);
  }
  const stats = logoStats(trimmed);
  const name = cleanLogoName(args.name, file.name);
  const buf = own(new Uint8Array(trimmed.data.buffer, trimmed.data.byteOffset, trimmed.data.byteLength));
  ok(
    id,
    JSON.stringify({
      ok: true,
      name,
      w: trimmed.width,
      h: trimmed.height,
      coverage: stats.coverage,
      opaque: stats.opaque,
      lum: stats.lum,
    }),
    [buf],
  );
}


function geomCropWrite(id: number, side: string, request: string): void {
  ok(id, geom_crop_write(side, request));
}

function geomGeometryWrite(id: number, side: string, geometry: string): void {
  ok(id, geom_geometry_write(side, geometry));
}

function geomFinalBox(id: number, w: number, h: number, geometry: string, crop: string): void {
  ok(id, geom_final_box(w, h, geometry, crop));
}

function outputSizes(id: number, w: number, h: number, side: string, rect: string, preset?: string): void {
  ok(id, export_output_sizes(w, h, side, '{}', '{}', rect, preset, '', EMPTY));
}

async function sha256Buffer(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Hex(new Uint8Array(buffer));
}

async function lutImport(id: number, args: LutImportArgs): Promise<void> {
  if (args.file.size > MAX_CUBE_BYTES) {
    ok(id, JSON.stringify({ ok: false, reason: 'too_big', message: LUT_ERRORS.cube_too_big }));
    return;
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await args.file.arrayBuffer();
  } catch {
    ok(id, JSON.stringify({ ok: false, reason: 'unreadable', message: LUT_ERRORS.cube_unreadable }));
    return;
  }
  const bytes = new Uint8Array(buffer);
  const text = decodeCubeUtf8(bytes);
  if (text === null) {
    ok(id, JSON.stringify({ ok: false, reason: 'unreadable', message: LUT_ERRORS.cube_unreadable }));
    return;
  }
  await load();
  let parsed: ParsedCubeSummary;
  let identified: IdentifyReport;
  try {
    parsed = JSON.parse(lut_parse(bytes)) as ParsedCubeSummary;
    identified = JSON.parse(lut_identify(bytes, args.filename)) as IdentifyReport;
  } catch (err) {
    const msg = coreMessage(err);
    const isUtf8 = /utf-?8/i.test(msg);
    ok(
      id,
      JSON.stringify({
        ok: false,
        reason: isUtf8 ? 'unreadable' : 'parse',
        message: isUtf8 || !msg ? LUT_ERRORS.cube_unreadable : msg,
      }),
    );
    return;
  }
  const cubeId = await sha256Buffer(buffer);
  const header = readLutHeader(text);
  const record = buildLutRecord({
    cubeId,
    filename: args.filename,
    byteLength: bytes.byteLength,
    parsed,
    identified,
    header,
    savedAt: args.version,
  });
  const saved = await saveLut(record, buffer, args.version);
  if (!saved.ok) {
    ok(
      id,
      JSON.stringify({
        ok: false,
        reason: saved.reason,
        message: saved.reason === 'full' ? LUT_ERRORS.library_full : '',
      }),
    );
    return;
  }
  ok(
    id,
    JSON.stringify({
      ok: true,
      duplicate: saved.duplicate,
      record: saved.record,
      totalBytes: saved.totalBytes,
    }),
  );
}

async function lutRestore(id: number): Promise<void> {
  const meta = await loadLutLibraryMeta();
  ok(id, JSON.stringify(meta));
}

async function lutPatch(id: number, args: LutPatchArgs): Promise<void> {
  const res = await patchLutRecord(args.cubeId, args.patch, args.version);
  ok(id, JSON.stringify(res));
}

async function lutDelete(id: number, args: LutDeleteArgs): Promise<void> {
  const deleted = await deleteLutRecord(args.cubeId, args.version);
  ok(id, JSON.stringify({ ok: deleted }));
}

async function lutBlob(id: number, args: LutBlobArgs): Promise<void> {
  const blob = await loadLutBlob(args.cubeId);
  if (!blob) {
    ok(id, JSON.stringify({ ok: false }));
    return;
  }
  ok(id, JSON.stringify({ ok: true }), [blob]);
}

async function lutSnapshot(id: number, args: LutSnapshotArgs): Promise<void> {
  const rows = await loadLutBatchSnapshot(args.cubeIds);
  const items: Array<{ cubeId: string; record: LutRecord | null; hasBlob: boolean }> = [];
  const buffers: ArrayBuffer[] = [];
  for (const row of rows) {
    if (row.blob) buffers.push(row.blob);
    items.push({ cubeId: row.cubeId, record: row.record, hasBlob: row.blob !== null });
  }
  ok(id, JSON.stringify({ items }), buffers);
}

async function run(id: number, op: CoreOp, req: CoreRequest): Promise<void> {
  const { buffer, args, file, meta } = req;
  if (op === 'calib-file' && file && meta) { await calibFile(id, file, meta); return; }
  if (op === 'calib-restore') { await calibRestore(id); return; }
  if (op === 'calib-default' && req.defaultCalib) { await calibDefault(id, req.defaultCalib); return; }
  if (op === 'logo-preview' && file) { await logoPreview(id, file); return; }
  if (op === 'logo-save' && file && req.logoSave) { await logoSave(id, file, req.logoSave); return; }
  if (op === 'lut-import' && req.lutImport) { await lutImport(id, req.lutImport); return; }
  if (op === 'lut-restore') { await lutRestore(id); return; }
  if (op === 'lut-patch' && req.lutPatch) { await lutPatch(id, req.lutPatch); return; }
  if (op === 'lut-delete' && req.lutDelete) { await lutDelete(id, req.lutDelete); return; }
  if (op === 'lut-blob' && req.lutBlob) { await lutBlob(id, req.lutBlob); return; }
  if (op === 'lut-snapshot' && req.lutSnapshot) { await lutSnapshot(id, req.lutSnapshot); return; }
  await load();
  if (op === 'describe' && buffer) describe(id, buffer);
  else if (op === 'dat' && buffer) dat(id, buffer, req.resolve?.library ?? null);
  else if (op === 'bake' && args) bake(id, args);
  else if (op === 'resolve' && req.resolve) resolve(id, req.resolve);
  else if (op === 'camera-recipe' && req.cameraRecipe) cameraRecipe(id, req.cameraRecipe);
  else if (op === 'calib-check' && req.check) calibCheck(id, req.check);
  else if (op === 'frame-meta' && req.frameMeta) await frameMeta(id, req.frameMeta);
  else if (op === 'frame-layout' && req.frameLayout) await frameLayoutOp(id, req.frameLayout);
  else if (op === 'creative' && buffer && req.creative) {
    const { width, height, spec } = req.creative;
    const rgba = new Uint8Array(buffer);
    const rgb = new Uint8Array(width * height * 3);
    for (let src = 0, dst = 0; src < rgba.length; src += 4) {
      rgb[dst++] = rgba[src];
      rgb[dst++] = rgba[src + 1];
      rgb[dst++] = rgba[src + 2];
    }
    const output = apply_creative_rgb(rgb, width, height, spec);
    for (let src = 0, dst = 0; src < output.length; dst += 4) {
      rgba[dst] = output[src++];
      rgba[dst + 1] = output[src++];
      rgba[dst + 2] = output[src++];
    }
    ok(id, '{}', [buffer]);
  } else if (op === 'geom-crop-write' && req.geom) geomCropWrite(id, req.geom.side, req.geom.payload);
  else if (op === 'geom-geometry-write' && req.geom) geomGeometryWrite(id, req.geom.side, req.geom.payload);
  else if (op === 'geom-final-box' && req.finalBox) geomFinalBox(id, req.finalBox.w, req.finalBox.h, req.finalBox.geometry, req.finalBox.crop);
  else if (op === 'export-output-sizes' && req.sizes) outputSizes(id, req.sizes.w, req.sizes.h, req.sizes.side, req.sizes.rect, req.sizes.preset);
  else if (op === 'hdr-preview-grid' && buffer && req.hdrGrid) hdrPreview(id, buffer, req.hdrGrid);
  else throw new Error('未知请求');
}

function hdrPreview(
  id: number,
  rgba: ArrayBuffer,
  args: {
    width: number;
    height: number;
    dng: ArrayBuffer;
    jpg: ArrayBuffer | null;
    base?: ArrayBuffer | null;
    baseWidth?: number;
    baseHeight?: number;
    geometryJson?: string | null;
    cropJson?: string | null;
    box?: { x: number; y: number; w: number; h: number } | null;
    frameLayoutJson?: string | null;
    factor?: number;
  },
): void {
  const rgb = rgbaToRgb(new Uint8Array(rgba), args.width, args.height);
  const base = args.base && args.baseWidth && args.baseHeight ? rgbaToRgb(new Uint8Array(args.base), args.baseWidth, args.baseHeight) : rgb;
  const grid = runHdrChain(
    { hdrtrack_begin, hdrtrack_warp, hdrtrack_box, hdrtrack_stamp, hdrtrack_frame, hdrtrack_to_grid, hdr_luma, hdr_gain, geom_final_box },
    {
      baseRgb: base,
      baseWidth: args.base ? (args.baseWidth ?? args.width) : args.width,
      baseHeight: args.base ? (args.baseHeight ?? args.height) : args.height,
      sdrRgb: rgb,
      sdrWidth: args.width,
      sdrHeight: args.height,
      dng: new Uint8Array(args.dng),
      jpg: args.jpg ? new Uint8Array(args.jpg) : null,
      dngName: 'preview.dng',
      geometryJson: args.geometryJson ?? null,
      cropJson: args.cropJson ?? null,
      box: args.box ?? null,
      frameLayoutJson: args.frameLayoutJson ?? null,
      // photo stamp mask is not applied to the preview gain: allowed preview difference (owner 2026-11-07); the overlay canvas draws the stamp above the HDR stage
      stamp: null,
      factor: args.factor ?? PREVIEW_FACTOR,
    },
  );
  if (!grid.ok) {
    ok(id, JSON.stringify(grid));
    return;
  }
  const codes = grid.codes.buffer.slice(grid.codes.byteOffset, grid.codes.byteOffset + grid.codes.byteLength) as ArrayBuffer;
  ok(id, JSON.stringify({ ok: true, width: grid.width, height: grid.height, meta: grid.meta }), [codes]);
}

type IncomingMessage =
  | (CoreRequest & { wasmManaged?: boolean; wasmModule?: WebAssembly.Module })
  | { wasmModule?: WebAssembly.Module; wasmFallback?: boolean; wasmError?: string };

self.onmessage = (event: MessageEvent<IncomingMessage>) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if ('wasmModule' in data && data.wasmModule instanceof WebAssembly.Module) {
    sharedModule = data.wasmModule;
    settleModule(sharedModule);
    if (!('op' in data)) return;
  }
  if (!('op' in data)) {
    if ('wasmFallback' in data && data.wasmFallback) { wasmFallback = true; settleModule(null); }
    else if ('wasmError' in data && typeof data.wasmError === 'string') settleModule(null, new Error(data.wasmError));
    return;
  }
  if (data.wasmManaged) poolManaged = true;
  if (data.op === 'ping') { ok(data.id, '{}'); return; }
  run(data.id, data.op, data).catch((err: unknown) => failed(data.id, err));
};
