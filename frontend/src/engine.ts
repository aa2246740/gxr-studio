// WebGPU 预览引擎。源图、配方表、LUT 各上传一次；拖动只改 uniform 与 1 或 3 张 1021 点调子表。
// 颜色（源图分辨率，含可选的空间处理）→ 几何 → 创意（1:1 成片纹理）→ 显示（缩放到画布）。
import colorWgsl from './shaders/color.wgsl?raw';
import commonWgsl from './shaders/common.wgsl?raw';
import geoWgsl from './shaders/geo.wgsl?raw';
import binWgsl from './shaders/bin.wgsl?raw';
import presentWgsl from './shaders/present.wgsl?raw';
import histWgsl from './shaders/hist.wgsl?raw';
import { type GainMeta, HdrOutput, type HdrOutputMode, f16ToF32, presentMap, srgbDecode } from './hdr_output';
import {
  type PairInfo,
  type PairSourceConfig,
  type PairWindow,
  checkPairLimits as validatePairLimits,
  createPairResources,
  encodePairColor,
  loadPairRaw,
} from './pair';
import { type HistogramMeta, HistogramScope, type HistogramScopeOptions } from './hist_scope';
import { DualPipeline, type DualSpec } from './dual';
import { CreativePipeline, hasCreative } from './creative';
import { hasSpatial, SpatialPipeline } from './spatial';
import { type Adjust, type Curves, channelGains, displayTable, TABLE_SIZE } from './tones';
import { canvasOf, lens, rotatedSize } from './warp';

export type { PairSourceConfig, PairWindow };

type Mat3 = [number[], number[], number[]];

/** /api/photos/{id}/gpu 的 raw 部分（RAW 平面的布局，见 gpu/source.py）。 */
export interface RawLayout {
  bps: 12 | 16;
  big_endian: boolean;
  row_bytes: number;
  strips: Array<[number, number]>;
  crop: [number, number, number, number];
  active: [number, number];
  phase: [number, number, number, number];
  black: [number, number, number, number];
  white: number;
  wb: [number, number, number];
  orientation: number;
  width: number;
  height: number;
}

export interface BakeMeta {
  nx: number;
  ny: number;
  origin: [number, number];
  step: number;
}

export interface LutMeta {
  n: number;
  display: boolean;
  /** 显示类：256³ 精确 8 位表（RGBA）。Log 类：float32 3D 表 + 空间参数。 */
  table8?: boolean;
  input_space_id: number;
  output_space_id: number;
  input_legal: boolean;
  output_legal: boolean;
  domain_min: [number, number, number];
  domain_max: [number, number, number];
  range3: [number, number];
  xyz_to_input: Mat3;
  out_to_srgb: Mat3;
}

export interface Scene {
  A: Mat3;
  b: [number, number, number];
}

export interface CreativeSpec {
  kind: 'none' | 'hdf' | 'halation' | 'light_leak';
  level?: 1 | 2 | 3;
  strength?: number | null;
  seed?: number;
}

export interface Look {
  creative?: CreativeSpec | null;
  recipe: string | null;
  recipe2?: string | null;
  lut: string | null;
  lutStrength: number;
  lutGr4Bridge?: boolean;
  adjust: Adjust;
  curve: Curves | null;
}

export interface Geometry {
  straighten: number;
  rotate90: number;
  flip: boolean;
  /** 垂直、水平、畸变的滑块值（−100..100）。任何一个不是 0，画布就按 finish/geometry.py 的 _expanded_bounds 扩大。 */
  vertical: number;
  horizontal: number;
  distortion: number;
  /** 旋转后画布上的裁切框（颜色层像素）。null = 整幅。 */
  box: [number, number, number, number] | null;
}

interface Source {
  key: string;
  kind: 'raw' | 'jpg' | 'pair-raw';
  tex: GPUTexture;
  tex2?: GPUTexture;
  w: number;
  h: number;
  bytes: number;
  scene: Scene | null;
  sceneGr4?: Scene | null;
  scene2?: Scene | null;
  scene2Gr4?: Scene | null;
  pair?: PairInfo;
}

interface Bake {
  meta: BakeMeta;
  buf: GPUBuffer;
}

interface Lut {
  meta: LutMeta;
  tex: GPUTexture;
}

export interface FrameInfo {
  cpuMs: number;
  color: boolean;
  submitted: number;
  histogramComputed?: boolean;
  histogramDrawn?: boolean;
  histogramVersion?: number;
}

/** 溢出提示要不要盖在画面上（J、点三角）。 */
export interface ClipOverlay {
  shadow: boolean;
  highlight: boolean;
}

export type { GainMeta, GainTexture, HdrOutputMode } from './hdr_output';
export type { HistogramMeta, HistogramScopeMode, HistogramScopeOptions } from './hist_scope';

/** 一次直方图的结果。bins 排列：红、绿、蓝、亮度各 256 档，后面是暗部压死、高光溢出的点数（共 1026 个）。 */
export interface HistogramData {
  counts: Uint32Array;
  samples: number;
  stride: number;
  /** 取样的像素矩形 [x0, y0, x1, y1)（成片纹理的像素）。 */
  rect: [number, number, number, number];
  /** 数的时候成片纹理的内容版本（Engine.contentVersion）。 */
  version: number;
}

/** 溢出判定（码值）：三个颜色都 ≤ shadowMax = 暗部压死，都 ≥ highlightMin = 高光溢出。与 web/assets/histogram_math.js 相同。 */
export const CLIP = { shadowMax: 2, highlightMin: 253 } as const;
/** 一次最多数多少个点（512 × 512）。与 histogram_math.js 的 MAX_SAMPLES 相同。 */
export const HIST_MAX_SAMPLES = 262144;
const HIST_SIZE = 1026;

/** 横竖每隔 s 个像素取一个，取到的点不超过 maxSamples（与 histogram_math.js 的 sampleStride 相同）。 */
export function sampleStride(width: number, height: number, maxSamples = HIST_MAX_SAMPLES): number {
  let s = Math.max(1, Math.floor(Math.sqrt((width * height) / maxSamples)));
  while (Math.ceil(width / s) * Math.ceil(height / s) > maxSamples) s += 1;
  return s;
}

/** 归一化矩形 [x, y, w, h]（0–1）→ 像素矩形 [x0, y0, x1, y1)，至少一个像素（与 histogram_math.js 的 pixelRegion 相同）。 */
export function pixelRegion(width: number, height: number, region: [number, number, number, number] | null): [number, number, number, number] {
  if (!region) return [0, 0, width, height];
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const x0 = clamp(Math.round(region[0] * width), 0, width - 1);
  const y0 = clamp(Math.round(region[1] * height), 0, height - 1);
  const x1 = clamp(Math.round((region[0] + region[2]) * width), x0 + 1, width);
  const y1 = clamp(Math.round((region[1] + region[3]) * height), y0 + 1, height);
  return [x0, y0, x1, y1];
}

const UNIFORM_FLOATS = 18 * 4;
const MAX_SOURCE_BYTES = 640 << 20;
// 画布外的空白：设计系统的舞台灰 --stage-dark #2a2a2a
const STAGE_GRAY = 0x2a / 255;

function canvasSizeOf(g: Geometry, src: { w: number; h: number }): { w: number; h: number } {
  return rotatedSize(canvasOf(g, src.w, src.h), ((g.rotate90 % 4) + 4) % 4);
}

function finalSizeOf(g: Geometry, src: { w: number; h: number }): { w: number; h: number } {
  return g.box ? { w: g.box[2], h: g.box[3] } : canvasSizeOf(g, src);
}

function mul3(a: Mat3, b: Mat3): Mat3 {
  return a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j])) as Mat3;
}

export class Engine {
  readonly device: GPUDevice;
  readonly info: { vendor: string; architecture: string; description: string; fallback: boolean };
  private readonly sources = new Map<string, Source>();
  private readonly bakes = new Map<string, Bake>();
  private readonly luts = new Map<string, Lut>();
  private canvas: HTMLCanvasElement | null = null;
  private context: GPUCanvasContext | null = null;
  private readonly format: GPUTextureFormat;
  private readonly colorPipe: GPURenderPipeline;
  private readonly pairColorPipe: GPURenderPipeline;
  private readonly geoPipe: GPURenderPipeline;
  private readonly presentPipe: GPURenderPipeline;
  private readonly binPipe: GPUComputePipeline;
  private readonly histPipe: GPUComputePipeline;
  private readonly uniform: GPUBuffer;
  private readonly pairUniform: GPUBuffer;
  private readonly geoUniform: GPUBuffer;
  private readonly presentUniform: GPUBuffer;
  private readonly histUniform: GPUBuffer;
  private readonly histTotal: GPUBuffer;
  private readonly histStage: GPUBuffer;
  private readonly toneBuf: GPUBuffer;
  private readonly dummyLut: GPUTexture;
  private readonly dummyLut8: GPUTexture;
  private readonly dummy2d: GPUTexture;
  private readonly sampler: GPUSampler;
  private colorTex: GPUTexture | null = null;
  private geoTex: GPUTexture | null = null;
  private finalTex: GPUTexture | null = null;
  private current: Source | null = null;
  private look: Look = { recipe: null, recipe2: null, lut: null, lutStrength: 1, adjust: {}, curve: null };
  private geometry: Geometry = { straighten: 0, rotate90: 0, flip: false, vertical: 0, horizontal: 0, distortion: 0, box: null };
  private dirtyColor = true;
  private dirtyGeo = true;
  private dirtyCreative = false;
  private colorKey = JSON.stringify(this.look);
  private geoKey = JSON.stringify(this.geometry);
  private creativeKey: string | null = null;
  private raf = 0;
  private histBusy = false;
  private clipOverlay: ClipOverlay = { shadow: false, highlight: false };
  private displayAspect: number | null = null;
  private presentBoost = 1;
  private version = 0;
  private lost = false;
  private readonly hdr: HdrOutput;
  private readonly creative: CreativePipeline;
  private readonly spatial: SpatialPipeline;
  private readonly scope: HistogramScope;
  onFrame: ((f: FrameInfo) => void) | null = null;
  onLost: ((reason: string) => void) | null = null;

  static async create(): Promise<Engine | null> {
    if (!('gpu' in navigator) || !navigator.gpu) return null;
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return null;
    const device = await adapter.requestDevice({
      requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize },
    });
    const engine = new Engine(device, adapter);
    for (const msg of await engine.compileMessages()) if (msg.type === 'error') throw new Error(`WGSL ${msg.lineNum}: ${msg.message}`);
    return engine;
  }

  private readonly modules: GPUShaderModule[];

  private constructor(device: GPUDevice, adapter: GPUAdapter) {
    this.device = device;
    const ai = adapter.info;
    this.info = { vendor: ai.vendor, architecture: ai.architecture, description: ai.description, fallback: Boolean((ai as { isFallbackAdapter?: boolean }).isFallbackAdapter) };
    this.format = navigator.gpu.getPreferredCanvasFormat();
    void device.lost.then((e) => {
      this.lost = true;
      this.onLost?.(e.message || e.reason || 'lost');
    });
    const mod = (code: string) => device.createShaderModule({ code });
    const colorMod = mod(commonWgsl + colorWgsl);
    const pairRes = createPairResources(device, commonWgsl);
    const geoMod = mod(geoWgsl);
    const presentMod = mod(presentWgsl);
    const binMod = mod(binWgsl);
    const histMod = mod(histWgsl);
    this.hdr = new HdrOutput(device);
    this.creative = new CreativePipeline(device);
    this.spatial = new SpatialPipeline(this.device);
    this.colorPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: colorMod, entryPoint: 'vs' },
      fragment: { module: colorMod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
    });
    this.pairColorPipe = pairRes.pipeline;
    this.geoPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: geoMod, entryPoint: 'vs' },
      fragment: { module: geoMod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
    });
    this.presentPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: presentMod, entryPoint: 'vs' },
      fragment: { module: presentMod, entryPoint: 'fs', targets: [{ format: this.format }] },
    });
    this.binPipe = device.createComputePipeline({ layout: 'auto', compute: { module: binMod, entryPoint: 'main' } });
    this.histPipe = device.createComputePipeline({ layout: 'auto', compute: { module: histMod, entryPoint: 'main' } });
    this.scope = new HistogramScope(device, this.format, this.histPipe);
    this.modules = [colorMod, pairRes.module, geoMod, presentMod, binMod, histMod, this.hdr.module, this.spatial.module, this.creative.module, ...this.scope.modules];
    const ub = (size: number) => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.uniform = ub(UNIFORM_FLOATS * 4);
    this.pairUniform = pairRes.uniform;
    this.geoUniform = ub(5 * 16);
    this.presentUniform = ub(3 * 16);
    this.histUniform = ub(2 * 16);
    this.histTotal = device.createBuffer({ size: HIST_SIZE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.histStage = device.createBuffer({ size: HIST_SIZE * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    this.toneBuf = device.createBuffer({ size: TABLE_SIZE * 3 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.dummyLut = device.createTexture({ size: [2, 2, 2], dimension: '3d', format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.dummyLut8 = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.dummy2d = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  }

  private async compileMessages(): Promise<GPUCompilationMessage[]> {
    const out: GPUCompilationMessage[] = [];
    for (const m of this.modules) out.push(...(await m.getCompilationInfo()).messages);
    return out;
  }

  get isLost(): boolean {
    return this.lost;
  }

  // ---- 数据 ----

  hasSource(key: string): boolean {
    return this.sources.has(key);
  }

  sourceSize(key: string): { w: number; h: number } | null {
    const s = this.sources.get(key);
    return s ? { w: s.w, h: s.h } : null;
  }

  hasBake(key: string): boolean {
    return this.bakes.has(key);
  }

  hasLut(key: string): boolean {
    return this.luts.has(key);
  }

  private checkRawLimits(paddedBytes: number, w: number, h: number): void {
    const lim = this.device.limits;
    if (!lim) return;
    if (lim.maxStorageBufferBindingSize && paddedBytes > lim.maxStorageBufferBindingSize) throw new Error('raw_exceeds_storage_limit');
    if (lim.maxBufferSize && paddedBytes > lim.maxBufferSize) throw new Error('raw_exceeds_buffer_limit');
    if (lim.maxTextureDimension2D && (w > lim.maxTextureDimension2D || h > lim.maxTextureDimension2D)) throw new Error('raw_exceeds_texture_limit');
  }

  private async binRaw(layout: RawLayout, dng: ArrayBuffer): Promise<{ tex: GPUTexture; w: number; h: number }> {
    const d = this.device;
    const total = layout.strips.reduce((s, [, n]) => s + n, 0);
    const padded = Math.ceil(total / 4) * 4;
    const w2 = Math.floor(layout.crop[3] / 2);
    const h2 = Math.floor(layout.crop[2] / 2);
    const swap = layout.orientation >= 5;
    const w = swap ? h2 : w2;
    const h = swap ? w2 : h2;
    this.checkRawLimits(padded, w, h);
    const bytes = new Uint8Array(padded);
    let at = 0;
    for (const [off, n] of layout.strips) {
      bytes.set(new Uint8Array(dng, off, n), at);
      at += n;
    }
    const rawBuf = d.createBuffer({ size: bytes.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(rawBuf, 0, bytes);
    const tex = d.createTexture({ size: [w, h], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
    const u = new Float32Array(24);
    u.set(layout.crop, 0);
    u.set(layout.wb, 4);
    u.set([layout.row_bytes, layout.bps, layout.big_endian ? 1 : 0, layout.orientation], 8);
    u.set(layout.phase, 12);
    u.set(layout.black, 16);
    u.set([layout.white, layout.active[0], layout.active[1], 0], 20);
    const ubuf = d.createBuffer({ size: u.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(ubuf, 0, u);
    try {
      const enc = d.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(this.binPipe);
      pass.setBindGroup(0, d.createBindGroup({
        layout: this.binPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: ubuf } }, { binding: 1, resource: { buffer: rawBuf } }, { binding: 2, resource: tex.createView() }],
      }));
      pass.dispatchWorkgroups(Math.ceil(w / 16), Math.ceil(h / 16));
      pass.end();
      d.queue.submit([enc.finish()]);
      await d.queue.onSubmittedWorkDone();
    } catch (err) {
      tex.destroy();
      throw err;
    } finally {
      rawBuf.destroy();
      ubuf.destroy();
    }
    return { tex, w, h };
  }

  /** DNG 原字节 → 显卡上拆包、归一化、白平衡、2×2 合并、转正。 */
  async addRaw(key: string, layout: RawLayout, dng: ArrayBuffer, scene: Scene | null, sceneGr4: Scene | null = null): Promise<void> {
    const { tex, w, h } = await this.binRaw(layout, dng);
    this.putSource({ key, kind: 'raw', tex, w, h, bytes: w * h * 16, scene, sceneGr4 });
  }

  /** 下载或上传两份 DNG 之前核对成片和条带的显卡限额，超限抛错以便调用方退回服务器。 */
  checkPairLimits(cfg: PairSourceConfig): void {
    validatePairLimits(this.device.limits, cfg);
  }

  /** 半格一对的两份 DNG → 逐份按窗口拆包到两张半宽传感器条带纹理（总显存 ≤ 单张），顺序上传不叠加临时缓冲。 */
  async addPairRaw(key: string, cfg: PairSourceConfig, dng1: ArrayBuffer, dng2: ArrayBuffer): Promise<void> {
    this.putSource(await loadPairRaw(this.device.limits, (lay, dng) => this.binRaw(lay, dng), key, cfg, dng1, dng2));
  }

  /** 相机 JPG（浏览器按 EXIF 方向解码）→ rgba8 纹理。 */
  addJpg(key: string, bitmap: ImageBitmap): void {
    const tex = this.device.createTexture({
      size: [bitmap.width, bitmap.height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex }, [bitmap.width, bitmap.height]);
    this.putSource({ key, kind: 'jpg', tex, w: bitmap.width, h: bitmap.height, bytes: bitmap.width * bitmap.height * 4, scene: null });
  }

  private destroySource(src: Source): void {
    src.tex.destroy();
    src.tex2?.destroy();
  }

  private putSource(src: Source): void {
    const prev = this.sources.get(src.key);
    if (prev) this.destroySource(prev);
    this.sources.delete(src.key);
    this.sources.set(src.key, src);
    let total = 0;
    for (const s of this.sources.values()) total += s.bytes;
    for (const [k, s] of this.sources) {
      if (total <= MAX_SOURCE_BYTES || s === src || s === this.current) continue;
      this.destroySource(s);
      this.sources.delete(k);
      total -= s.bytes;
    }
  }

  /** 同一个键再加一次：先销毁旧缓冲（键里带着数据版本，内容相同的不会重复上传）。 */
  addBake(key: string, meta: BakeMeta, data: ArrayBuffer): void {
    const old = this.bakes.get(key);
    if (old) {
      old.buf.destroy();
      this.bakes.delete(key);
    }
    const buf = this.device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(buf, 0, data);
    this.bakes.set(key, { meta, buf });
    if (key === this.look.recipe || key === this.look.recipe2) this.dirtyColor = true;
    // 配方卡片会一次装进几十张表：舞台正在用的那张（半格一对为两张）不能被挤掉
    this.trim(this.bakes, 64, (b) => b.buf.destroy(), this.look.recipe, this.look.recipe2 ?? null);
  }

  addLut(key: string, meta: LutMeta, data: ArrayBuffer): void {
    const old = this.luts.get(key);
    if (old) {
      old.tex.destroy();
      this.luts.delete(key);
    }
    const n = meta.n;
    const exact = !!meta.table8;
    const tex = this.device.createTexture({
      size: [n, n, n],
      dimension: '3d',
      format: exact ? 'rgba8unorm' : 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: n * (exact ? 4 : 16), rowsPerImage: n }, [n, n, n]);
    this.luts.set(key, { meta, tex });
    if (key === this.look.lut) this.dirtyColor = true;
    this.trim(this.luts, 3, (l) => l.tex.destroy()); // 精确表每张 64 MB
  }

  clearLuts(): void {
    for (const l of this.luts.values()) l.tex.destroy();
    this.luts.clear();
    if (this.look.lut !== null) {
      this.look.lut = null;
      this.dirtyColor = true;
      this.schedule();
    }
  }

  private trim<T>(map: Map<string, T>, max: number, drop: (v: T) => void, keep: string | null = null, keep2: string | null = null): void {
    for (const [k, v] of map) {
      if (map.size <= max) break;
      if (k === keep || k === keep2) continue;
      drop(v);
      map.delete(k);
    }
  }

  // ---- 显示 ----

  attach(canvas: HTMLCanvasElement): void {
    if (this.canvas === canvas) return;
    this.canvas = canvas;
    this.context = canvas.getContext('webgpu');
    this.configureContext();
    this.dirtyGeo = true;
    this.schedule();
  }

  detach(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.context?.unconfigure();
    this.canvas = null;
    this.context = null;
  }

  /** 打开或关掉 HDR 预览。关掉时画布和显示遍回到 SDR，成片纹理的读回不变。 */
  setOutput(mode: HdrOutputMode): void {
    this.hdr.set(mode);
    this.configureContext();
    this.schedule();
  }

  hdrGainCount(): number {
    return this.hdr.textureCount;
  }

  private configureContext(): void {
    if (!this.context) return;
    if (this.hdr.active) {
      this.context.configure({
        device: this.device,
        format: 'rgba16float',
        alphaMode: 'opaque',
        colorSpace: 'srgb',
        toneMapping: { mode: 'extended' },
      });
    } else {
      this.context.configure({ device: this.device, format: this.format, alphaMode: 'opaque' });
    }
  }

  /** 换照片：只换绑定，不重建画布。 */
  show(key: string): boolean {
    const src = this.sources.get(key);
    if (!src) return false;
    this.sources.delete(key);
    this.sources.set(key, src);
    if (this.current !== src) {
      this.current = src;
      this.dirtyColor = true;
      this.dirtyGeo = true;
      this.schedule();
    }
    return true;
  }

  setLook(look: Partial<Look>): void {
    // 两端每次预览都传完整参数，且滑块可能原地改 adjust。保留值快照，避免靠引用判断。
    Object.assign(this.look, look);
    if ('recipe' in look && !('recipe2' in look)) this.look.recipe2 = null;
    const { creative, ...color } = this.look;
    const colorKey = JSON.stringify(color);
    const creativeKey = hasCreative(creative) ? JSON.stringify(creative) : null;
    if (colorKey !== this.colorKey) this.dirtyColor = true;
    if (creativeKey !== this.creativeKey) {
      if (creativeKey === null || this.creativeKey === null) this.dirtyGeo = true;
      this.dirtyCreative = true;
    }
    this.colorKey = colorKey;
    this.creativeKey = creativeKey;
    this.schedule();
  }

  setGeometry(geometry: Partial<Geometry>): void {
    Object.assign(this.geometry, geometry);
    const key = JSON.stringify(this.geometry);
    if (key !== this.geoKey) this.dirtyGeo = true;
    this.geoKey = key;
    this.schedule();
  }

  /** 成片显示的宽高比（宽 ÷ 高）。null = 成片纹理自己的比例。导出的照片和成片纹理比例略有不同时（透视 / 畸变），按导出的比例显示。 */
  setDisplayAspect(aspect: number | null): void {
    const next = aspect !== null && Number.isFinite(aspect) && aspect > 0 ? aspect : null;
    if (next === this.displayAspect) return;
    this.displayAspect = next;
    this.schedule();
  }

  /**
   * 画布比设备像素多画几倍（1 = 按设备像素）。裁剪页用 CSS 变换把画布放大时设这个倍数，放大后照样清楚；
   * 不超过成片自己的像素，长边最多 4096。
   */
  setPresentBoost(boost: number): void {
    const next = Number.isFinite(boost) && boost > 1 ? Math.min(boost, 8) : 1;
    if (Math.abs(next - this.presentBoost) < 1e-3) return;
    this.presentBoost = next;
    this.schedule();
  }

  /** 当前显示的源图键（测量和测试用）。 */
  currentKey(): string | null {
    return this.current ? this.current.key : null;
  }

  /** 颜色层尺寸（未拉直、未裁切）。 */
  layerSize(): { w: number; h: number } | null {
    return this.current ? { w: this.current.w, h: this.current.h } : null;
  }

  /** 未裁切的画布尺寸（拉直、透视、畸变、旋转之后；颜色层像素）。 */
  canvasSize(): { w: number; h: number } | null {
    const src = this.current;
    return src ? canvasSizeOf(this.geometry, src) : null;
  }

  private dual: DualPipeline | null = null;

  /** 调用方分别完成两片的调色、几何和裁剪。只替换有变化的那一片。 */
  setDualSlot(index: 0 | 1, image: ImageBitmap | HTMLCanvasElement | OffscreenCanvas): void {
    this.dual ??= new DualPipeline(this.device);
    this.dual.upload(index, image);
    this.dirtyGeo = true;
    this.schedule();
  }

  setDual(spec: DualSpec): void {
    this.dual ??= new DualPipeline(this.device);
    if (!this.dual.set(spec)) return;
    this.dirtyGeo = true;
    this.schedule();
  }

  clearDual(): void {
    if (!this.dual) return;
    this.dual.destroy();
    this.dual = null;
    this.geoTex?.destroy();
    this.geoTex = null;
    this.finalTex?.destroy();
    this.finalTex = null;
    this.creative.destroy();
    this.dirtyColor = this.dirtyGeo = true;
    this.schedule();
  }

  /** 成片尺寸（拉直、透视、畸变、旋转、裁切之后）。 */
  finalSize(): { w: number; h: number } | null {
    if (this.dual) return this.dual.size();
    const src = this.current;
    return src ? finalSizeOf(this.geometry, src) : null;
  }

  private schedule(): void {
    if (this.raf || !this.canvas || this.lost) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.frame();
    });
  }

  private lutState(src: Source, look: Look = this.look): { mode: number; lut: Lut | null } {
    const lut = look.lut ? this.luts.get(look.lut) ?? null : null;
    if (src.kind === 'jpg') return { mode: lut ? 4 : 3, lut };
    if (!lut) return { mode: 0, lut: null };
    return { mode: lut.meta.display ? 1 : 2, lut };
  }

  private writeUniform(src: Source, bake: Bake | null, lut: Lut | null, mode: number, look: Look = this.look): void {
    const a = look.adjust;
    const u = new Float32Array(UNIFORM_FLOATS);
    const gains = channelGains(a) ?? [1, 1, 1];
    u.set([...gains, 0], 0);
    const table = displayTable(a, look.curve);
    if (table) this.device.queue.writeBuffer(this.toneBuf, 0, table);
    const anyBase = Boolean(a.exposure_ev || a.wb?.warm || a.wb?.tint || table);
    u.set([table ? table.length / TABLE_SIZE : 0, mode, anyBase ? 1 : 0, look.lutStrength], 4);
    u.set([a.black_point ?? 0, a.saturation ?? 0, a.vibrance ?? 0, a.vignette ?? 0], 8);
    u.set([src.w, src.h, a.whites ?? 0, hasSpatial(a) ? 1 : 0], 12);
    if (bake) {
      u.set([bake.meta.origin[0], bake.meta.origin[1], 1 / bake.meta.step, bake.meta.nx], 16);
      u.set([bake.meta.ny, 0, 0, 0], 20);
    }
    if (lut && !lut.meta.table8) {
      const m = lut.meta;
      u.set([m.input_space_id, m.output_space_id, m.n, m.input_legal ? 1 : 0], 24);
      u.set([...m.domain_min, 0], 28);
      u.set([...m.domain_max, 0], 32);
      u.set([m.range3[0], m.range3[1], m.output_legal ? 1 : 0, 0], 36);
      let M: Mat3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      let off = [0, 0, 0];
      const activeScene = look.lutGr4Bridge && src.sceneGr4 ? src.sceneGr4 : src.scene;
      if (activeScene) {
        M = mul3(m.xyz_to_input, activeScene.A);
        const b = activeScene.b;
        off = m.xyz_to_input.map((r) => r[0] * b[0] + r[1] * b[1] + r[2] * b[2]);
      }
      for (let r = 0; r < 3; r++) u.set([...M[r], off[r]], 40 + r * 4);
      for (let r = 0; r < 3; r++) u.set([...m.out_to_srgb[r], 0], 52 + r * 4);
    }
    this.device.queue.writeBuffer(this.uniform, 0, u);
  }

  private ensureTextures(src: Source, fw: number, fh: number): void {
    const d = this.device;
    if (!this.colorTex || this.colorTex.width !== src.w || this.colorTex.height !== src.h) {
      this.colorTex?.destroy();
      this.colorTex = d.createTexture({ size: [src.w, src.h], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      this.dirtyColor = true;
    }
    if (!this.finalTex || this.finalTex.width !== fw || this.finalTex.height !== fh) {
      this.finalTex?.destroy();
      this.finalTex = d.createTexture({ size: [fw, fh], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
      this.dirtyGeo = true;
    }
  }

  private encodeColor(enc: GPUCommandEncoder, src: Source, look: Look = this.look, target: GPUTexture | null = this.colorTex): boolean {
    if (!target) return false;
    if (!hasSpatial(look.adjust)) return this.encodeColorPass(enc, src, look, target);
    const input = this.spatial.colorTarget(target, src.w, src.h, look.adjust);
    if (!this.encodeColorPass(enc, src, look, input)) return false;
    this.spatial.encode(enc, target, src.w, src.h, look.adjust, input);
    return true;
  }

  private encodeColorPass(enc: GPUCommandEncoder, src: Source, look: Look, target: GPUTexture): boolean {
    if (src.kind === 'pair-raw') {
      return encodePairColor(
        {
          device: this.device,
          pipeline: this.pairColorPipe,
          uniform: this.uniform,
          pairUniform: this.pairUniform,
          toneBuf: this.toneBuf,
          dummyLut: this.dummyLut,
          dummyLut8: this.dummyLut8,
          bakes: this.bakes,
          lutState: (lk) => this.lutState(src, lk),
          writeMainUniform: (bake1, lut, mode) => this.writeUniform(src, bake1, lut, mode, look),
        },
        enc,
        src,
        look,
        target,
      );
    }
    const { mode, lut } = this.lutState(src, look);
    const needsBake = mode === 0 || mode === 1;
    const bake = look.recipe ? this.bakes.get(look.recipe) ?? null : null;
    if (needsBake && !bake) return false;
    if (look.lut && !lut) return false;
    if (mode === 2 && !src.scene) return false;
    this.writeUniform(src, bake, lut, mode, look);
    const d = this.device;
    const anyBake = bake ?? this.bakes.values().next().value;
    const recBuf = anyBake ? anyBake.buf : this.toneBuf;
    const g0 = d.createBindGroup({
      layout: this.colorPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniform } },
        { binding: 1, resource: { buffer: recBuf } },
        { binding: 2, resource: { buffer: this.toneBuf } },
        { binding: 3, resource: (lut && !lut.meta.table8 ? lut.tex : this.dummyLut).createView({ dimension: '3d' }) },
        { binding: 4, resource: (lut && lut.meta.table8 ? lut.tex : this.dummyLut8).createView({ dimension: '3d' }) },
      ],
    });
    const rawView = src.kind === 'raw' ? src.tex.createView() : this.dummyRawView();
    const jpgView = src.kind === 'jpg' ? src.tex.createView() : this.dummy2d.createView();
    const g1 = d.createBindGroup({
      layout: this.colorPipe.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: rawView }, { binding: 1, resource: jpgView }],
    });
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    pass.setPipeline(this.colorPipe);
    pass.setBindGroup(0, g0);
    pass.setBindGroup(1, g1);
    pass.draw(3);
    pass.end();
    return true;
  }

  private dummyRaw: GPUTexture | null = null;
  private dummyRawView(): GPUTextureView {
    this.dummyRaw ??= this.device.createTexture({ size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING });
    return this.dummyRaw.createView();
  }

  private encodeGeo(enc: GPUCommandEncoder, src: Source, fw: number, fh: number, from: GPUTexture | null = this.colorTex, to: GPUTexture | null = this.finalTex, g: Geometry = this.geometry): void {
    const th = (g.straighten * Math.PI) / 180;
    const turns = ((g.rotate90 % 4) + 4) % 4;
    const canvas = canvasOf(g, src.w, src.h);
    const { w: rw, h: rh } = rotatedSize(canvas, turns);
    const box = g.box ?? [0, 0, rw, rh];
    const straight = Math.abs(g.straighten) < 1e-9;
    const l = lens(g, src.w, src.h);
    this.device.queue.writeBuffer(this.geoUniform, 0, new Float32Array([
      src.w, src.h, rw, rh,
      straight ? 1 : Math.cos(th), straight ? 0 : Math.sin(th), turns, g.flip ? 1 : 0,
      box[0], box[1], box[2], box[3],
      l.radial, l.sv, l.sh, l.halfDiag,
      canvas.minx, canvas.miny, canvas.expanded ? 1 : 0, 0,
    ]));
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: to!.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    pass.setPipeline(this.geoPipe);
    pass.setBindGroup(0, this.device.createBindGroup({
      layout: this.geoPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.geoUniform } }, { binding: 1, resource: from!.createView() }],
    }));
    pass.draw(3);
    pass.end();
    void fw;
    void fh;
  }

  private encodePresent(enc: GPUCommandEncoder, fw: number, fh: number): void {
    const canvas = this.canvas!;
    const dpr = window.devicePixelRatio || 1;
    let k = dpr;
    if (this.presentBoost > 1) {
      const base = Math.max(1, canvas.clientWidth * dpr, canvas.clientHeight * dpr);
      const cap = Math.min(4096, this.device.limits.maxTextureDimension2D || 4096);
      const boost = Math.max(1, Math.min(this.presentBoost, Math.max(fw / Math.max(1, canvas.clientWidth * dpr), fh / Math.max(1, canvas.clientHeight * dpr)), cap / base));
      k = dpr * boost;
    }
    if (this.dual) {
      const { clientWidth: w, clientHeight: h } = canvas;
      k = Math.min(k, 2048 / Math.max(1, w, h), Math.sqrt(1800000 / Math.max(1, w * h)));
    }
    const cw = Math.max(1, Math.round(canvas.clientWidth * k));
    const ch = Math.max(1, Math.round(canvas.clientHeight * k));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const view = this.context!.getCurrentTexture().createView();
    if (this.hdr.active && this.finalTex) {
      const map = presentMap(cw, ch, fw, fh, STAGE_GRAY, CLIP.shadowMax, CLIP.highlightMin, this.clipOverlay, this.displayAspect);
      this.hdr.present(enc, view, map, this.finalTex);
    } else {
      this.presentTo(enc, view, cw, ch, fw, fh);
    }
  }

  /** 第三遍画到指定的目标（画布的当前纹理，或测试读回用的离屏纹理）。 */
  private presentTo(enc: GPUCommandEncoder, target: GPUTextureView, cw: number, ch: number, fw: number, fh: number, from: GPUTexture | null = this.finalTex, o: ClipOverlay = this.clipOverlay, aspect: number | null = this.displayAspect): void {
    let sx = Math.max(fw / cw, fh / ch);
    let sy = sx;
    let ox = (cw - fw / sx) / 2;
    let oy = (ch - fh / sy) / 2;
    if (aspect !== null) {
      // 成片要显示成另一个宽高比（透视 / 畸变：导出的照片比半分辨率的成片比例略有不同）：显示矩形取这个比例，成片纹理横竖各自拉伸进去
      const dw = Math.min(cw, ch * aspect);
      const dh = dw / aspect;
      sx = fw / dw;
      sy = fh / dh;
      ox = (cw - dw) / 2;
      oy = (ch - dh) / 2;
    }
    this.device.queue.writeBuffer(this.presentUniform, 0, new Float32Array([
      sx, ox, oy, STAGE_GRAY,
      fw, fh, sy, 0,
      CLIP.shadowMax + 0.5, CLIP.highlightMin - 0.5, o.shadow ? 1 : 0, o.highlight ? 1 : 0,
    ]));
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: [STAGE_GRAY, STAGE_GRAY, STAGE_GRAY, 1] }] });
    pass.setPipeline(this.presentPipe);
    pass.setBindGroup(0, this.device.createBindGroup({
      layout: this.presentPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.presentUniform } }, { binding: 1, resource: from!.createView() }, { binding: 2, resource: this.sampler }],
    }));
    pass.draw(3);
    pass.end();
  }

  /** 舞台和离屏读回共享同一张成片。创意参数单独改变时复用上次的裁切像素。 */
  private encodeFinal(enc: GPUCommandEncoder, src: Source, fw: number, fh: number): void {
    const spec = this.look.creative;
    if (hasCreative(spec)) {
      const fresh = !this.geoTex || this.geoTex.width !== fw || this.geoTex.height !== fh;
      this.geoTex = this.scratch(this.geoTex, fw, fh);
      if (this.dirtyGeo || fresh) this.encodeGeo(enc, src, fw, fh, this.colorTex, this.geoTex);
      this.creative.encode(enc, this.geoTex, this.finalTex!, fw, fh, spec);
    } else {
      this.geoTex?.destroy();
      this.geoTex = null;
      this.encodeGeo(enc, src, fw, fh);
    }
    this.dirtyGeo = false;
    this.dirtyCreative = false;
    this.version += 1;
  }

  private encodeContent(enc: GPUCommandEncoder, src: Source, fw: number, fh: number): boolean {
    if (this.dirtyColor) {
      if (!this.encodeColor(enc, src)) return false;
      this.dirtyColor = false;
      this.dirtyGeo = true;
    }
    if (this.dirtyGeo || this.dirtyCreative) this.encodeFinal(enc, src, fw, fh);
    return true;
  }

  private encodePreview(enc: GPUCommandEncoder, w: number, h: number): boolean {
    if (!this.dual) {
      this.ensureTextures(this.current!, w, h);
      return this.encodeContent(enc, this.current!, w, h);
    }
    if (!this.dirtyGeo && !this.dirtyCreative) return true;
    if (!this.finalTex || this.finalTex.width !== w || this.finalTex.height !== h) {
      this.finalTex?.destroy();
      this.finalTex = this.device.createTexture({ size: [w, h], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
    }
    const spec = this.look.creative;
    if (hasCreative(spec)) {
      const fresh = !this.geoTex || this.geoTex.width !== w || this.geoTex.height !== h;
      this.geoTex = this.scratch(this.geoTex, w, h, true);
      if (fresh || this.dirtyGeo) this.dual.encode(enc, this.geoTex);
      this.creative.encode(enc, this.geoTex, this.finalTex, w, h, spec);
    } else {
      this.geoTex?.destroy();
      this.geoTex = null;
      this.dual.encode(enc, this.finalTex);
    }
    this.dirtyColor = this.dirtyGeo = this.dirtyCreative = false;
    this.version++;
    return true;
  }

  /** 画一帧到画布。数据还没到（配方表、LUT）时不画，保留上一帧。 */
  frame(): FrameInfo | null {
    const size = this.finalSize();
    if (!size || !this.context || this.lost) return null;
    const t0 = performance.now();
    const enc = this.device.createCommandEncoder();
    const color = this.dirtyColor;
    const contentChanged = color || this.dirtyGeo || this.dirtyCreative;
    if (!this.encodePreview(enc, size.w, size.h)) return null;
    this.encodePresent(enc, size.w, size.h);
    const scopeRes = this.scope.encode(enc, this.finalTex!, this.version, contentChanged, CLIP, pixelRegion, sampleStride);
    this.device.queue.submit([enc.finish()]);
    const info: FrameInfo = {
      cpuMs: performance.now() - t0,
      color,
      submitted: performance.now(),
      histogramComputed: scopeRes.computed,
      histogramDrawn: scopeRes.drawn,
      histogramVersion: scopeRes.scopeVersion,
    };
    this.onFrame?.(info);
    return info;
  }

  /** 重新铺满画布（窗口大小变了）。 */
  redraw(): void {
    this.schedule();
  }

  /** 读回成片纹理（1:1），给一致性测试和导出对拍用。 */
  async readback(): Promise<{ w: number; h: number; data: Uint8Array }> {
    const size = this.finalSize();
    if (!size) throw new Error('没有照片');
    const d = this.device;
    const enc = d.createCommandEncoder();
    if (!this.encodePreview(enc, size.w, size.h)) throw new Error('配方表或 LUT 还没到');
    const bpr = Math.ceil((size.w * 4) / 256) * 256;
    const buf = d.createBuffer({ size: bpr * size.h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    enc.copyTextureToBuffer({ texture: this.finalTex! }, { buffer: buf, bytesPerRow: bpr }, [size.w, size.h]);
    d.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(buf.getMappedRange());
    const out = new Uint8Array(size.w * size.h * 4);
    for (let y = 0; y < size.h; y++) out.set(mapped.subarray(y * bpr, y * bpr + size.w * 4), y * size.w * 4);
    buf.unmap();
    buf.destroy();
    return { w: size.w, h: size.h, data: out };
  }

  // ---- 直方图和溢出提示 ----

  /** 成片纹理的内容版本：每次重画颜色、几何或创意都加一。直方图据此知道要不要重数。 */
  get contentVersion(): number {
    return this.version;
  }

  /** 有一帧还没画出来（参数刚改、等下一次刷新）：这时成片纹理还是旧的。 */
  get pending(): boolean {
    return this.raf !== 0 || this.dirtyColor || this.dirtyGeo || this.dirtyCreative;
  }

  /** 溢出提示盖不盖在画面上。只重画最后一遍（显示），不重算颜色。 */
  setClipOverlay(overlay: Partial<ClipOverlay>): void {
    Object.assign(this.clipOverlay, overlay);
    this.schedule();
  }

  /**
   * 数成片纹理的直方图。region 是归一化矩形 [x, y, w, h]（裁剪页只数框里面的），null = 整幅。
   * 异步读回：上一次还没读完就直接返回 null（跳过，不排队）；成片纹理还没有、设备丢了也返回 null。
   * 只提交一个很小的计算通道，排在已经提交的画面之后，不会拖慢预览。
   */
  async histogram(region: [number, number, number, number] | null = null, maxSamples = HIST_MAX_SAMPLES): Promise<HistogramData | null> {
    const tex = this.finalTex;
    if (!tex || this.lost || this.histBusy) return null;
    this.histBusy = true;
    try {
      const rect = pixelRegion(tex.width, tex.height, region);
      const stride = sampleStride(rect[2] - rect[0], rect[3] - rect[1], maxSamples);
      const nx = Math.ceil((rect[2] - rect[0]) / stride);
      const ny = Math.ceil((rect[3] - rect[1]) / stride);
      const version = this.version;
      const d = this.device;
      d.queue.writeBuffer(this.histUniform, 0, new Uint32Array([rect[0], rect[1], nx, ny, stride, CLIP.shadowMax, CLIP.highlightMin, 0]));
      const enc = d.createCommandEncoder();
      enc.clearBuffer(this.histTotal);
      const pass = enc.beginComputePass();
      pass.setPipeline(this.histPipe);
      pass.setBindGroup(0, d.createBindGroup({
        layout: this.histPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.histUniform } },
          { binding: 1, resource: tex.createView() },
          { binding: 2, resource: { buffer: this.histTotal } },
        ],
      }));
      pass.dispatchWorkgroups(8, 8);
      pass.end();
      enc.copyBufferToBuffer(this.histTotal, 0, this.histStage, 0, HIST_SIZE * 4);
      d.queue.submit([enc.finish()]);
      await this.histStage.mapAsync(GPUMapMode.READ);
      const counts = new Uint32Array(this.histStage.getMappedRange().slice(0));
      this.histStage.unmap();
      return { counts, samples: nx * ny, stride, rect, version };
    } catch (e) {
      if (this.lost) return null;
      throw e;
    } finally {
      this.histBusy = false;
    }
  }

  /** 挂接零读回直方图画布（与主舞台共享同一个 GPUDevice，随主渲染帧同编码器直绘）。 */
  attachHistogram(canvas: HTMLCanvasElement): boolean {
    if (this.lost) return false;
    const ok = this.scope.attach(canvas);
    if (ok) this.schedule();
    return ok;
  }

  /** 卸载直方图画布并停止随帧直方图通道；传入 canvas 时仅在该画布仍为当前挂接者时才卸载，防止旧视图清理误拆新视图。 */
  detachHistogram(canvas?: HTMLCanvasElement): void {
    this.scope.detach(canvas);
  }

  /** 判断指定画布目前是否仍挂在直方图通道上。 */
  isHistogramAttached(canvas: HTMLCanvasElement): boolean {
    return !this.lost && this.scope.isAttached(canvas);
  }

  /** 更新直方图裁剪区域或开关（不重算颜色与几何，仅轻重绘直方图）。 */
  setHistogramOptions(opts: HistogramScopeOptions): void {
    if (this.scope.setOptions(opts)) this.schedule();
  }

  /** 按需读回最近一次直方图归约的 48 B 轻量元数据（溢出三角、占比与平均亮度），不重跑统计。 */
  async histogramMeta(): Promise<HistogramMeta | null> {
    return this.scope.readMeta(() => this.lost);
  }

  /** 离线跑完 hist → hist_reduce → hist_draw 并读回画布像素与 48 B 元数据，供一致性测试对拍。 */
  async readHistogramDraw(
    cw: number,
    ch: number,
    region: [number, number, number, number] | null = null,
  ): Promise<{ w: number; h: number; data: Uint8Array; meta: HistogramMeta }> {
    const size = this.finalSize();
    if (!size) throw new Error('没有照片');
    const d = this.device;
    const enc = d.createCommandEncoder();
    if (!this.encodePreview(enc, size.w, size.h)) throw new Error('配方表或 LUT 还没到');
    this.scope.encodeCompute(enc, this.finalTex!, this.version, CLIP, pixelRegion, sampleStride, region);
    const target = d.createTexture({ size: [cw, ch], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.scope.encodeDrawTo(enc, target.createView(), cw, ch, 1);
    const data = await this.readTarget(enc, target, cw, ch);
    const meta = await this.scope.readMeta(() => this.lost);
    this.scope.markDirty();
    this.schedule();
    if (!meta) throw new Error('直方图元数据读回失败');
    return { w: cw, h: ch, data, meta };
  }

  /** 离线跑完 parade → parade_draw 并读回画布像素，供 RGB 分量图与亮度波形测试对拍。 */
  async readParadeDraw(
    cw: number,
    ch: number,
    region: [number, number, number, number] | null = null,
  ): Promise<{ w: number; h: number; data: Uint8Array }> {
    const size = this.finalSize();
    if (!size) throw new Error('没有照片');
    const d = this.device;
    const enc = d.createCommandEncoder();
    if (!this.encodePreview(enc, size.w, size.h)) throw new Error('配方表或 LUT 还没到');
    this.scope.encodeParadeCompute(enc, this.finalTex!, this.version, pixelRegion, sampleStride, region);
    const target = d.createTexture({ size: [cw, ch], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.scope.encodeParadeDrawTo(enc, target.createView(), cw, ch, 1);
    const data = await this.readTarget(enc, target, cw, ch);
    this.scope.markDirty();
    this.schedule();
    return { w: cw, h: ch, data };
  }

  /** 读回最后一遍（显示）的结果，画布大小 cw × ch（含溢出提示）。给测试对拍溢出提示用。 */
  async readPresent(cw: number, ch: number): Promise<{ w: number; h: number; data: Uint8Array }> {
    const size = this.finalSize();
    if (!size) throw new Error('没有照片');
    const d = this.device;
    const enc = d.createCommandEncoder();
    if (!this.encodePreview(enc, size.w, size.h)) throw new Error('配方表或 LUT 还没到');
    const target = d.createTexture({ size: [cw, ch], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.presentTo(enc, target.createView(), cw, ch, size.w, size.h);
    const data = await this.readTarget(enc, target, cw, ch);
    this.schedule();
    return { w: cw, h: ch, data };
  }

  /** 把 enc 里已经画好的 target（显示格式）读回成 RGBA。读完销毁 target。 */
  private async readTarget(enc: GPUCommandEncoder, target: GPUTexture, cw: number, ch: number): Promise<Uint8Array> {
    const d = this.device;
    const bpr = Math.ceil((cw * 4) / 256) * 256;
    const buf = d.createBuffer({ size: bpr * ch, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    enc.copyTextureToBuffer({ texture: target }, { buffer: buf, bytesPerRow: bpr }, [cw, ch]);
    d.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(buf.getMappedRange());
    const bgra = this.format.startsWith('bgra');
    const out = new Uint8Array(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const i = y * bpr + x * 4;
        const o = (y * cw + x) * 4;
        out[o] = mapped[i + (bgra ? 2 : 0)];
        out[o + 1] = mapped[i + 1];
        out[o + 2] = mapped[i + (bgra ? 0 : 2)];
        out[o + 3] = mapped[i + 3];
      }
    }
    buf.unmap();
    buf.destroy();
    target.destroy();
    return out;
  }

  private scratch(tex: GPUTexture | null, w: number, h: number, storage = false): GPUTexture {
    if (tex && tex.width === w && tex.height === h && (!storage || tex.usage & GPUTextureUsage.STORAGE_BINDING)) return tex;
    tex?.destroy();
    return this.device.createTexture({ size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | (storage ? GPUTextureUsage.STORAGE_BINDING : 0) });
  }

  private thumbColor: GPUTexture | null = null;
  private thumbGeo: GPUTexture | null = null;
  private thumbFinal: GPUTexture | null = null;

  /**
   * 配方卡片的小图：给定的源图、颜色（配方 / LUT / 调整 / 曲线）和几何，画一张长边 maxEdge 个像素的小图。
   * 和舞台一样（颜色 → 几何 → 可选创意 → 缩小，缩小用同一个显示遍），画到自己的纹理里：不碰舞台的纹理，也不看舞台现在显示什么，
   * 所以舞台在画别的、或还在用相机 JPG 时也能给 RAW 的另一个配方出图。aspect：成片显示的宽高比（null = 成片自己的比例）。
   * 源图或配方表（LUT）还没到、设备丢了返回 null。
   */
  async thumb(opts: { source: string; look: Partial<Look>; geometry: Geometry; aspect: number | null; maxEdge: number }): Promise<{ w: number; h: number; data: Uint8Array } | null> {
    const src = this.sources.get(opts.source);
    if (!src || this.lost) return null;
    const size = finalSizeOf(opts.geometry, src);
    const maxEdge = opts.maxEdge;
    const d = this.device;
    this.thumbColor = this.scratch(this.thumbColor, src.w, src.h);
    this.thumbFinal = this.scratch(this.thumbFinal, size.w, size.h, true);
    const enc = d.createCommandEncoder();
    const mergedLook: Look = {
      ...this.look,
      ...opts.look,
      ...('recipe' in opts.look && !('recipe2' in opts.look) ? { recipe2: null } : {}),
    };
    if (!this.encodeColor(enc, src, mergedLook, this.thumbColor)) return null;
    if (hasCreative(mergedLook.creative)) {
      this.thumbGeo = this.scratch(this.thumbGeo, size.w, size.h);
      this.encodeGeo(enc, src, size.w, size.h, this.thumbColor, this.thumbGeo, opts.geometry);
      this.creative.encode(enc, this.thumbGeo, this.thumbFinal, size.w, size.h, mergedLook.creative);
    } else {
      this.thumbGeo?.destroy();
      this.thumbGeo = null;
      this.encodeGeo(enc, src, size.w, size.h, this.thumbColor, this.thumbFinal, opts.geometry);
    }
    const aspect = opts.aspect ?? size.w / size.h;
    const cw = Math.max(1, Math.round(aspect >= 1 ? maxEdge : maxEdge * aspect));
    const ch = Math.max(1, Math.round(aspect >= 1 ? maxEdge / aspect : maxEdge));
    const target = d.createTexture({ size: [cw, ch], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.presentTo(enc, target.createView(), cw, ch, size.w, size.h, this.thumbFinal, { shadow: false, highlight: false }, opts.aspect);
    const data = await this.readTarget(enc, target, cw, ch);
    return { w: cw, h: ch, data };
  }

  /** 显卡吞吐：同一帧（颜色 + 几何）连续提交 n 次的平均毫秒。 */
  async bench(n = 30): Promise<number> {
    const src = this.current;
    if (!src) return NaN;
    const size = this.finalSize()!;
    this.ensureTextures(src, size.w, size.h);
    await this.device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      const enc = this.device.createCommandEncoder();
      this.encodeColor(enc, src);
      this.dirtyGeo = true;
      this.encodeFinal(enc, src, size.w, size.h);
      this.device.queue.submit([enc.finish()]);
    }
    await this.device.queue.onSubmittedWorkDone();
    this.dirtyColor = true;
    return (performance.now() - t0) / n;
  }

  stats(): { sources: number; sourceBytes: number; bakes: number; luts: number } {
    let bytes = 0;
    for (const s of this.sources.values()) bytes += s.bytes;
    return { sources: this.sources.size, sourceBytes: bytes, bakes: this.bakes.size, luts: this.luts.size };
  }

  /**
   * 把一张合成的 SDR 图和增益网格画进离屏 rgba16float（和 HDR 画布同一条管道），读回后按画布的 sRGB 解码成线性 RGBA。
   * 不碰画布，也不改 SDR 的成片纹理。给着色器公式对拍用。
   */
  async renderHdrSample(input: {
    sdr: Uint8Array;
    width: number;
    height: number;
    gain: Uint8Array;
    gainWidth: number;
    gainHeight: number;
    meta: GainMeta;
    headroom?: number | null;
  }): Promise<{ width: number; height: number; rgba: Float32Array }> {
    const d = this.device;
    const sdr = d.createTexture({
      size: [input.width, input.height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const sbpr = Math.ceil((input.width * 4) / 256) * 256;
    const sPad = new Uint8Array(sbpr * input.height);
    for (let y = 0; y < input.height; y++) sPad.set(input.sdr.subarray(y * input.width * 4, (y + 1) * input.width * 4), y * sbpr);
    d.queue.writeTexture({ texture: sdr }, sPad, { bytesPerRow: sbpr, rowsPerImage: input.height }, [input.width, input.height]);
    this.hdr.set({
      hdr: true,
      gain: { width: input.gainWidth, height: input.gainHeight, codes: input.gain },
      meta: input.meta,
      headroom: input.headroom ?? null,
    });
    const target = d.createTexture({
      size: [input.width, input.height],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const enc = d.createCommandEncoder();
    const map = presentMap(input.width, input.height, input.width, input.height, STAGE_GRAY, CLIP.shadowMax, CLIP.highlightMin, { shadow: false, highlight: false }, null);
    this.hdr.present(enc, target.createView(), map, sdr);
    const bpr = Math.ceil((input.width * 8) / 256) * 256;
    const buf = d.createBuffer({ size: bpr * input.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    enc.copyTextureToBuffer({ texture: target }, { buffer: buf, bytesPerRow: bpr }, [input.width, input.height]);
    d.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const raw = new Uint16Array(buf.getMappedRange().slice(0));
    buf.unmap();
    buf.destroy();
    target.destroy();
    sdr.destroy();
    this.hdr.release();
    const rgba = new Float32Array(input.width * input.height * 4);
    for (let y = 0; y < input.height; y++) {
      for (let x = 0; x < input.width; x++) {
        const i = y * (bpr / 2) + x * 4;
        const o = (y * input.width + x) * 4;
        rgba[o] = srgbDecode(f16ToF32(raw[i] ?? 0));
        rgba[o + 1] = srgbDecode(f16ToF32(raw[i + 1] ?? 0));
        rgba[o + 2] = srgbDecode(f16ToF32(raw[i + 2] ?? 0));
        rgba[o + 3] = f16ToF32(raw[i + 3] ?? 0);
      }
    }
    return { width: input.width, height: input.height, rgba };
  }

  dispose(): void {
    this.detach();
    this.clearDual();
    this.scope.destroy();
    this.hdr.destroy();
    this.spatial.destroy();
    this.creative.destroy();
    this.geoTex?.destroy();
    this.thumbGeo?.destroy();
    this.thumbColor?.destroy();
    this.thumbFinal?.destroy();
    this.colorTex?.destroy();
    this.finalTex?.destroy();
    this.dummyRaw?.destroy();
    this.pairUniform.destroy();
    for (const s of this.sources.values()) this.destroySource(s);
    for (const b of this.bakes.values()) b.buf.destroy();
    for (const l of this.luts.values()) l.tex.destroy();
    this.sources.clear();
    this.bakes.clear();
    this.luts.clear();
    this.device.destroy();
  }
}
