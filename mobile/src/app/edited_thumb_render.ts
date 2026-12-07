// 成片缩略图 WebGPU 渲染器（仅在 editor_chunk 内加载，不增大首屏 main.js）：
// 1. EditorThumbCapturer：编辑器调整落定后防抖 260ms 读回 360px 小图，离开编辑器时 flush 一次。
// 2. renderVisibleGridThumbs：网格批量粘贴后，对可见区内未缓存的已编辑 JPG（及已在显存的 RAW）低优先级逐张补图。

import type { Engine, Geometry } from '../../../frontend/src/index';
import { geomFinalBox } from '../core/api';
import { geometrySidecar } from '../lib/crop';
import { hasVisualEdits, visualEditSignature } from '../lib/edited_thumb_key';
import { NEUTRAL_BAKE_KEY } from '../lib/neutral';
import { toAdjust } from './adjust_view';
import { DEFAULT_GEOMETRY } from './crop_stage';
import { previewCurve } from './curves_view';
import {
  forgetEditedThumb,
  hasMatchingEditedThumb,
  pinEditedThumb,
  storeEditedThumb,
} from './edited_thumbs';
import { exportPaused } from './export_pause';
import type { MediaMode } from './editor_media';
import type { AppApi, Photo } from './model';

const THUMB_MAX_EDGE = 360;
const CAPTURE_DEBOUNCE_MS = 260;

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
    const bookGen = this.host.api().book().generationId();
    const rawFallback = !photo.bitmap && photo.dng !== null;
    if (!hasVisualEdits(photo) && !rawFallback) {
      this.cancelTimer();
      this.dirty = false;
      forgetEditedThumb(photo.id, true);
      return;
    }
    if (hasMatchingEditedThumb(photo, bookGen)) {
      this.dirty = false;
      return;
    }
    this.dirty = true;
    this.cancelTimer();
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      void this.captureNow();
    }, CAPTURE_DEBOUNCE_MS);
  }

  /** 离开编辑器或切换照片前：若有尚未落盘的防抖任务，立即拍一张异步读回（不阻塞切屏）。 */
  flush(): void {
    this.cancelTimer();
    if (this.dirty) {
      this.dirty = false;
      void this.captureNow();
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

  private async captureNow(): Promise<void> {
    const engine = this.host.engine();
    const photo = this.host.photo();
    const mode = this.host.mode();
    if (!engine || !photo || mode === 'still' || this.host.holding() || exportPaused()) return;

    const api = this.host.api();
    const session = api.session();
    const version = photo.version;
    const bookGen = api.book().generationId();
    const rawFallback = !photo.bitmap && photo.dng !== null;
    if (!hasVisualEdits(photo) && !rawFallback) {
      forgetEditedThumb(photo.id, true);
      return;
    }

    const recipeKey = mode === 'raw' ? this.host.recipeKey() : null;
    const expectBaked = mode === 'raw' && !photo.recipeOff && Boolean(api.book().dat);
    if (expectBaked && recipeKey === NEUTRAL_BAKE_KEY) return;

    const lutToken = this.host.lutToken();
    if (photo.lut !== null && (!lutToken || !engine.hasLut(lutToken))) return;

    const source = mode === 'raw' ? `raw:${photo.id}` : `jpg:${photo.id}`;
    if (!engine.hasSource(source)) return;

    const sig = visualEditSignature(photo, bookGen);
    if (hasMatchingEditedThumb(photo, bookGen) || this.inFlightSig === `${photo.id}:${version}:${sig}`) return;

    const mySeq = ++this.seq;
    const flightKey = `${photo.id}:${version}:${sig}`;
    this.inFlightSig = flightKey;
    const layer = engine.layerSize() ?? (photo.frame ? { w: photo.frame.width, h: photo.frame.height } : null);
    const look = {
      recipe: recipeKey,
      lut: lutToken,
      lutStrength: 1,
      curve: previewCurve(photo.curve, false),
      adjust: toAdjust(photo.knobs),
    };
    try {
      const geometry = await resolveGeometry(photo, layer);
      if (api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version) return;
      if (exportPaused() || visualEditSignature(photo, api.book().generationId()) !== sig) return;
      const out = await engine.thumb({ source, look, geometry, aspect: null, maxEdge: THUMB_MAX_EDGE });
      if (!out) return;
      if (api.session() !== session || api.photo(photo.id) !== photo || photo.version !== version) return;
      if (visualEditSignature(photo, api.book().generationId()) !== sig) return;
      const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(out.data), out.w, out.h));
      if (
        api.session() !== session ||
        api.photo(photo.id) !== photo ||
        photo.version !== version ||
        visualEditSignature(photo, api.book().generationId()) !== sig
      ) {
        bitmap.close();
        return;
      }
      storeEditedThumb(photo.id, version, sig, bitmap);
      if (mySeq === this.seq) this.dirty = false;
    } catch {
      /* GPU 忙或设备丢失时沿用原始缩略图 */
    } finally {
      if (this.inFlightSig === flightKey) this.inFlightSig = '';
    }
  }
}

let gridPassToken = 0;
const uploadedJpgVersion = new WeakMap<Engine, Map<string, number>>();

function ensureJpgThumbSource(engine: Engine, source: string, photo: Photo): void {
  if (!photo.bitmap) return;
  let versions = uploadedJpgVersion.get(engine);
  if (!versions) {
    versions = new Map();
    uploadedJpgVersion.set(engine, versions);
  }
  if (!engine.hasSource(source) || versions.get(source) !== photo.version) {
    engine.addJpg(source, photo.bitmap);
    versions.set(source, photo.version);
  }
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
      if (!engine) return;
      const photo = opts.api.photo(id);
      if (!photo || photo.status !== 'ready') continue;
      const bookGen = opts.api.book().generationId();
      if (!hasVisualEdits(photo) || hasMatchingEditedThumb(photo, bookGen)) continue;
      // 带 LUT 或需要 RAW 配方烘焙的照片跳过无 I/O 快路径，避免错误近似。
      if (photo.lut !== null) continue;
      const useRawCached = Boolean(photo.dng && photo.recipeOff && engine.hasSource(`raw:${photo.id}`));
      const useJpg = !useRawCached && Boolean(photo.bitmap && (!photo.dng || (!photo.choice && !opts.api.book().dat)));
      if (!useRawCached && !useJpg) continue;

      const version = photo.version;
      const sig = visualEditSignature(photo, bookGen);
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
        if (opts.api.photo(id) !== photo || photo.version !== version) continue;
        if (visualEditSignature(photo, opts.api.book().generationId()) !== sig) continue;
        const out = await engine.thumb({
          source,
          look: {
            recipe: useRawCached ? NEUTRAL_BAKE_KEY : null,
            lut: null,
            lutStrength: 1,
            curve: previewCurve(photo.curve, false),
            adjust: toAdjust(photo.knobs),
          },
          geometry,
          aspect: null,
          maxEdge: THUMB_MAX_EDGE,
        });
        if (!out) continue;
        if (opts.api.session() !== session || opts.api.photo(id) !== photo || photo.version !== version) continue;
        if (visualEditSignature(photo, opts.api.book().generationId()) !== sig) continue;
        const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(out.data), out.w, out.h));
        if (
          opts.api.session() !== session ||
          opts.api.photo(id) !== photo ||
          photo.version !== version ||
          visualEditSignature(photo, opts.api.book().generationId()) !== sig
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
