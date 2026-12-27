// 成片缩略图 WebGPU 渲染器（仅在 editor_chunk 内加载，不增大首屏 main.js）：
// 1. EditorThumbCapturer：编辑器调整落定后防抖 260ms 读回 360px 小图，离开编辑器时 flush 一次。
// 2. renderVisibleGridThumbs：网格批量粘贴后，对可见区内未缓存的已编辑 JPG（及已在显存的 RAW）低优先级逐张补图。

import type { Engine, Geometry } from '../../../frontend/src/index';
import { geomFinalBox } from '../core/api';
import { normalizeCreative } from '../lib/creative_spec';
import { creativeThumb } from './still_preview';
import { geometrySidecar } from '../lib/crop';
import { hasVisualEdits, visualEditSignature } from '../lib/edited_thumb_key';
import { NEUTRAL_BAKE_KEY } from '../lib/neutral';
import { toAdjust } from './adjust_view';
import { DEFAULT_GEOMETRY } from './crop_stage';
import { previewCurve } from './curves_view';
import {
  activeLutToken,
  forgetEditedThumb,
  hasMatchingEditedThumb,
  pinEditedThumb,
  storeEditedThumb,
} from './edited_thumbs';
import { exportPaused, whenExportIdle } from './export_pause';
import type { MediaMode } from './editor_media';
import type { AppApi, Photo } from './model';

const THUMB_MAX_EDGE = 360;
const CAPTURE_DEBOUNCE_MS = 260;

/** 正在异步 GPU 读回中的照片计数，避免网格后台补图撞上编辑器的 flush 读回，也防止新旧读回重叠时提前释放。 */
const activeCaptures = new Map<string, number>();

function incCapture(id: string): void {
  activeCaptures.set(id, (activeCaptures.get(id) ?? 0) + 1);
}

function decCapture(id: string): void {
  const n = (activeCaptures.get(id) ?? 0) - 1;
  if (n > 0) activeCaptures.set(id, n);
  else activeCaptures.delete(id);
}

function currentSig(api: AppApi, photo: Photo): string {
  return visualEditSignature(photo, api.book().generationId(), activeLutToken(photo, api.lutBook()));
}

async function captureStill(api: AppApi, photo: Photo, alive: () => boolean): Promise<void> {
  if (!normalizeCreative(photo.creative) || !photo.bitmap || exportPaused()) return;
  const session = api.session();
  const version = photo.version;
  const sig = currentSig(api, photo);
  incCapture(photo.id);
  try {
    const bitmap = await creativeThumb(photo, photo.bitmap, THUMB_MAX_EDGE);
    if (!alive() || api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version || currentSig(api, photo) !== sig) {
      bitmap.close();
      return;
    }
    storeEditedThumb(photo.id, version, sig, bitmap);
  } catch {
    // 与显卡路径一样，未成功的缩略图不进缓存。
  } finally {
    decCapture(photo.id);
  }
}

async function resolveGeometry(
  photo: Photo,
  layer: { w: number; h: number } | null,
): Promise<Geometry> {
  const straighten = photo.geometry.straighten;
  const crop = photo.crop;
  if (!crop && straighten === 0) return { ...DEFAULT_GEOMETRY };
  if (!layer || layer.w <= 0 || layer.h <= 0) {
    return { ...DEFAULT_GEOMETRY, straighten };
  }
  try {
    const reply = await geomFinalBox(layer.w, layer.h, geometrySidecar(straighten), crop);
    return { ...DEFAULT_GEOMETRY, straighten, box: reply.box };
  } catch {
    return { ...DEFAULT_GEOMETRY, straighten };
  }
}

export interface EditorThumbHost {
  api(): AppApi;
  engine(): Engine | null;
  photo(): Photo | null;
  mode(): MediaMode;
  recipeKey(): string;
  lutToken(): string | null;
  dragging(): boolean;
  holding(): boolean;
}

export class EditorThumbCapturer {
  private timer = 0;
  private inFlightSig = '';
  private dirty = false;
  private seq = 0;

  constructor(private readonly host: EditorThumbHost) {}

  schedule(): void {
    const photo = this.host.photo();
    if (!photo) return;
    pinEditedThumb(photo.id);
    if (this.host.dragging() || this.host.holding()) return;
    const api = this.host.api();
    const bookGen = api.book().generationId();
    const lutToken = activeLutToken(photo, api.lutBook());
    const rawFallback = !photo.bitmap && photo.dng !== null;
    if (!hasVisualEdits(photo, lutToken) && !rawFallback) {
      this.cancelTimer();
      this.dirty = false;
      forgetEditedThumb(photo.id, true);
      return;
    }
    if (hasMatchingEditedThumb(photo, bookGen, lutToken)) {
      this.dirty = false;
      return;
    }
    this.dirty = true;
    this.cancelTimer();
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      void this.captureNow(false);
    }, CAPTURE_DEBOUNCE_MS);
  }

  /** 离开编辑器或切换照片前：若有尚未落盘的防抖任务，立即拍一张异步读回（忽略按住对比态，因 look 为显式参数）。 */
  flush(): void {
    this.cancelTimer();
    if (this.dirty) {
      void this.captureNow(true);
    }
    pinEditedThumb(null);
  }

  cancel(): void {
    this.cancelTimer();
    this.dirty = false;
    this.seq += 1;
    pinEditedThumb(null);
  }

  private cancelTimer(): void {
    if (this.timer) {
      window.clearTimeout(this.timer);
      this.timer = 0;
    }
  }

  private async captureNow(ignoreHolding: boolean): Promise<void> {
    const engine = this.host.engine();
    const photo = this.host.photo();
    const mode = this.host.mode();
    if (!photo || (engine && mode === 'still')) return;
    if (!ignoreHolding && this.host.holding()) return;

    const api = this.host.api();
    const session = api.session();
    const version = photo.version;
    const bookGen = api.book().generationId();
    const expectedLutToken = activeLutToken(photo, api.lutBook());
    const rawFallback = !photo.bitmap && photo.dng !== null;
    if (!hasVisualEdits(photo, expectedLutToken) && !rawFallback) {
      this.dirty = false;
      forgetEditedThumb(photo.id, true);
      return;
    }

    if (!engine) {
      await captureStill(api, photo, () => this.host.photo() === photo || ignoreHolding);
      return;
    }
    const recipeKey = mode === 'raw' ? this.host.recipeKey() : null;
    const expectBaked = mode === 'raw' && !photo.recipeOff && Boolean(api.book().dat);
    if (expectBaked && recipeKey === NEUTRAL_BAKE_KEY) return;

    const stagedLutToken = expectedLutToken !== null ? this.host.lutToken() : null;
    if (expectedLutToken !== null && (stagedLutToken !== expectedLutToken || !engine.hasLut(stagedLutToken))) return;

    const source = mode === 'raw' ? `raw:${photo.id}` : `jpg:${photo.id}`;
    if (!engine.hasSource(source)) return;

    const sig = visualEditSignature(photo, bookGen, expectedLutToken);
    if (hasMatchingEditedThumb(photo, bookGen, expectedLutToken)) {
      this.dirty = false;
      return;
    }
    const flightKey = `${photo.id}:${version}:${sig}`;
    if (this.inFlightSig === flightKey) return;

    const mySeq = ++this.seq;
    const layer = engine.layerSize() ?? (photo.frame ? { w: photo.frame.width, h: photo.frame.height } : null);
    const look = {
      recipe: recipeKey,
      lut: stagedLutToken,
      lutStrength: 1,
      creative: normalizeCreative(photo.creative),
      curve: previewCurve(photo.curve, false),
      adjust: toAdjust(photo.knobs),
    };

    if (exportPaused()) {
      void whenExportIdle().then(() => {
        if (mySeq !== this.seq || !this.dirty) return;
        if (api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version) return;
        if (currentSig(api, photo) !== sig) return;
        void this.runReadback(api, engine, photo, session, version, sig, source, layer, look, mySeq, flightKey);
      });
      return;
    }

    await this.runReadback(api, engine, photo, session, version, sig, source, layer, look, mySeq, flightKey);
  }

  private async runReadback(
    api: AppApi,
    engine: Engine,
    photo: Photo,
    session: number,
    version: number,
    sig: string,
    source: string,
    layer: { w: number; h: number } | null,
    look: {
      recipe: string | null;
      lut: string | null;
      lutStrength: number;
      creative: ReturnType<typeof normalizeCreative>;
      curve: ReturnType<typeof previewCurve>;
      adjust: ReturnType<typeof toAdjust>;
    },
    mySeq: number,
    flightKey: string,
  ): Promise<void> {
    if (!engine.hasSource(source)) return;
    if (exportPaused()) {
      void whenExportIdle().then(() => {
        if (mySeq !== this.seq || !this.dirty) return;
        if (api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version) return;
        if (currentSig(api, photo) !== sig) return;
        void this.runReadback(api, engine, photo, session, version, sig, source, layer, look, mySeq, flightKey);
      });
      return;
    }
    this.inFlightSig = flightKey;
    incCapture(photo.id);
    try {
      const geometry = await resolveGeometry(photo, layer);
      if (api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version) return;
      if (currentSig(api, photo) !== sig) return;
      if (exportPaused()) {
        void whenExportIdle().then(() => {
          if (mySeq !== this.seq || !this.dirty) return;
          if (api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version) return;
          if (currentSig(api, photo) !== sig) return;
          void this.runReadback(api, engine, photo, session, version, sig, source, layer, look, mySeq, flightKey);
        });
        return;
      }
      const out = await engine.thumb({ source, look, geometry, aspect: null, maxEdge: THUMB_MAX_EDGE });
      if (!out) return;
      if (api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version) return;
      if (currentSig(api, photo) !== sig) return;
      const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(out.data), out.w, out.h));
      if (
        api.session() !== session ||
        api.photo(photo.id) !== photo ||
        photo.version !== version ||
        currentSig(api, photo) !== sig
      ) {
        bitmap.close();
        return;
      }
      storeEditedThumb(photo.id, version, sig, bitmap);
      if (mySeq === this.seq) this.dirty = false;
    } catch {
      /* GPU 忙或设备丢失时沿用原始缩略图 */
    } finally {
      decCapture(photo.id);
      if (this.inFlightSig === flightKey) this.inFlightSig = '';
    }
  }
}

let gridPassToken = 0;
const uploadedJpgSource = new WeakMap<Engine, Map<string, { photo: Photo | null; version: number }>>();

/** 记录编辑器或网格上传的 jpg:${id} 对应的照片对象与文件版本，既防降采样覆盖高清图，也防跨批次同名同版本误复用旧源。 */
export function noteJpgSource(engine: Engine, source: string, version: number, photo: Photo | null = null): void {
  let sources = uploadedJpgSource.get(engine);
  if (!sources) {
    sources = new Map();
    uploadedJpgSource.set(engine, sources);
  }
  sources.set(source, { photo, version });
}

function ensureJpgThumbSource(engine: Engine, source: string, photo: Photo): void {
  if (!photo.bitmap) return;
  const known = uploadedJpgSource.get(engine)?.get(source);
  if (engine.hasSource(source) && known !== undefined && known.photo === photo && known.version === photo.version) {
    return;
  }
  engine.addJpg(source, photo.bitmap);
  noteJpgSource(engine, source, photo.version, photo);
}

export function cancelGridThumbPass(): void {
  gridPassToken += 1;
}

/**
 * 网格后台低优先级补图：针对批量粘贴后尚未缓存成片小图的可见格子，
 * 优先复用零文件 I/O 的相机 JPG 缩略图源（不含未烘焙 RAW 配方或 LUT，保证颜色准确不做近似）。
 */
export function scheduleGridThumbPass(opts: {
  api: AppApi;
  engine: () => Engine | null;
  visibleIds: () => readonly string[];
  isActive: () => boolean;
}): void {
  const token = ++gridPassToken;
  const session = opts.api.session();
  const queue = [...opts.visibleIds()];
  if (!queue.length) return;

  const step = async (): Promise<void> => {
    for (const id of queue) {
      if (token !== gridPassToken || !opts.isActive() || opts.api.session() !== session) return;
      if (exportPaused()) return;
      const engine = opts.engine();
      const photo = opts.api.photo(id);
      if (!photo || photo.status !== 'ready' || activeCaptures.has(id)) continue;
      const bookGen = opts.api.book().generationId();
      const lutToken = activeLutToken(photo, opts.api.lutBook());
      if (!hasVisualEdits(photo, lutToken) || hasMatchingEditedThumb(photo, bookGen, lutToken)) continue;
      if (!engine) {
        await captureStill(opts.api, photo, () => token === gridPassToken && opts.isActive());
        continue;
      }
      // 仍存在的 LUT 或需要 RAW 配方烘焙的照片跳过无 I/O 快路径，避免错误近似；已删除 LUT 按无 LUT 补图。
      if (lutToken !== null) continue;
      const useRawCached = Boolean(photo.dng && photo.recipeOff && engine.hasSource(`raw:${photo.id}`));
      const useJpg = !useRawCached && Boolean(photo.bitmap && (!photo.dng || (!photo.choice && !opts.api.book().dat)));
      if (!useRawCached && !useJpg) continue;

      const version = photo.version;
      const sig = visualEditSignature(photo, bookGen, lutToken);
      const source = useRawCached ? `raw:${photo.id}` : `jpg:${photo.id}`;
      try {
        if (useJpg && photo.bitmap) {
          ensureJpgThumbSource(engine, source, photo);
        }
        const layer = photo.frame
          ? { w: photo.frame.width, h: photo.frame.height }
          : photo.bitmap
            ? { w: photo.bitmap.width, h: photo.bitmap.height }
            : null;
        const geometry = await resolveGeometry(photo, layer);
        if (token !== gridPassToken || !opts.isActive() || opts.api.session() !== session || exportPaused()) return;
        if (activeCaptures.has(id) || opts.api.photo(id) !== photo || photo.version !== version) continue;
        if (currentSig(opts.api, photo) !== sig) continue;
        const out = await engine.thumb({
          source,
          look: {
            recipe: useRawCached ? NEUTRAL_BAKE_KEY : null,
            lut: null,
            lutStrength: 1,
            creative: normalizeCreative(photo.creative),
            curve: previewCurve(photo.curve, false),
            adjust: toAdjust(photo.knobs),
          },
          geometry,
          aspect: null,
          maxEdge: THUMB_MAX_EDGE,
        });
        if (!out) continue;
        if (opts.api.session() !== session || opts.api.photo(id) !== photo || photo.version !== version) continue;
        if (currentSig(opts.api, photo) !== sig) continue;
        const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(out.data), out.w, out.h));
        if (
          opts.api.session() !== session ||
          opts.api.photo(id) !== photo ||
          photo.version !== version ||
          currentSig(opts.api, photo) !== sig
        ) {
          bitmap.close();
          continue;
        }
        storeEditedThumb(photo.id, version, sig, bitmap);
      } catch {
        /* 单张失败保持原图加铅笔 */
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  };

  window.setTimeout(() => {
    if (token === gridPassToken && opts.isActive() && opts.api.session() === session) void step();
  }, 80);
}
