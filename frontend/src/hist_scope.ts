// 零读回 GPU 直方图直绘与 48 B 轻量元数据通道。
// 复用未修改的 hist.wgsl 计算管线，但使用独立缓冲避免与 Engine.histogram() 异步读回竞争。
import histReduceWgsl from './shaders/hist_reduce.wgsl?raw';
import histDrawWgsl from './shaders/hist_draw.wgsl?raw';
import paradeWgsl from './shaders/parade.wgsl?raw';
import paradeDrawWgsl from './shaders/parade_draw.wgsl?raw';

const HIST_SIZE = 1026;
const VIS_SIZE = 1024;
const META_BYTES = 48;
const PARADE_BINS = 256 * 128 * 4;
const WARN_SHARE = 0.005;
const TOP_PAD_CSS = 3;

export type HistogramScopeMode = 'histogram' | 'scope';

export interface HistogramMeta {
  samples: number;
  crushed: number;
  blown: number;
  shadowWarn: boolean;
  highlightWarn: boolean;
  shadowShare: number;
  highlightShare: number;
  peak: number;
  mean: number;
  stride: number;
  rect: [number, number, number, number];
  version: number;
  scopeVersion: number;
}

export interface HistogramScopeOptions {
  region?: [number, number, number, number] | null;
  active?: boolean;
  draw?: boolean;
  mode?: HistogramScopeMode;
}

interface ParadeResources {
  pipe: GPUComputePipeline;
  drawPipe: GPURenderPipeline;
  uniform: GPUBuffer;
  bins: GPUBuffer;
  drawUniform: GPUBuffer;
}

export interface ScopeEncodeResult {
  computed: boolean;
  drawn: boolean;
  scopeVersion: number;
}

type RectFn = (w: number, h: number, region: [number, number, number, number] | null) => [number, number, number, number];
type StrideFn = (w: number, h: number, maxSamples?: number) => number;

function sameRegion(a: [number, number, number, number] | null, b: [number, number, number, number] | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(a[2] - b[2]) < 1e-6 && Math.abs(a[3] - b[3]) < 1e-6;
}

export class HistogramScope {
  readonly modules: GPUShaderModule[];
  private readonly device: GPUDevice;
  private readonly format: GPUTextureFormat;
  private readonly histPipe: GPUComputePipeline;
  private readonly reducePipe: GPUComputePipeline;
  private readonly drawPipe: GPURenderPipeline;
  private readonly histUniform: GPUBuffer;
  private readonly totalBuf: GPUBuffer;
  private readonly reduceUniform: GPUBuffer;
  private readonly visBuf: GPUBuffer;
  private readonly metaBuf: GPUBuffer;
  private readonly metaStage: GPUBuffer;
  private readonly drawUniform: GPUBuffer;
  private canvas: HTMLCanvasElement | null = null;
  private context: GPUCanvasContext | null = null;
  private region: [number, number, number, number] | null = null;
  private active = false;
  private drawEnabled = true;
  private mode: HistogramScopeMode = 'histogram';
  private drawnMode: HistogramScopeMode | null = null;
  private dirtyCompute = true;
  private dirtyParade = false;
  private hasData = false;
  private hasParade = false;
  private metaBusy = false;
  private computedContentVersion = -1;
  private paradeContentVersion = -1;
  private paradeSamplesPerCol = 1;
  private paradeXCols = 256;
  private parade: ParadeResources | null = null;
  private scopeVer = 0;
  private lastRect: [number, number, number, number] = [0, 0, 0, 0];
  private lastStride = 1;

  constructor(device: GPUDevice, format: GPUTextureFormat, histPipe: GPUComputePipeline) {
    this.device = device;
    this.format = format;
    this.histPipe = histPipe;
    const reduceMod = device.createShaderModule({ code: histReduceWgsl });
    const drawMod = device.createShaderModule({ code: histDrawWgsl });
    this.modules = [reduceMod, drawMod];
    this.reducePipe = device.createComputePipeline({ layout: 'auto', compute: { module: reduceMod, entryPoint: 'main' } });
    this.drawPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: drawMod, entryPoint: 'vs' },
      fragment: { module: drawMod, entryPoint: 'fs', targets: [{ format }] },
    });
    const ub = (size: number) => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.histUniform = ub(2 * 16);
    this.totalBuf = device.createBuffer({ size: HIST_SIZE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.reduceUniform = ub(16);
    this.visBuf = device.createBuffer({ size: VIS_SIZE * 4, usage: GPUBufferUsage.STORAGE });
    this.metaBuf = device.createBuffer({ size: META_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    this.metaStage = device.createBuffer({ size: META_BYTES, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    this.drawUniform = ub(16);
  }

  get scopeVersion(): number {
    return this.scopeVer;
  }

  get hasComputed(): boolean {
    return this.hasData;
  }

  isAttached(canvas: HTMLCanvasElement): boolean {
    return this.canvas === canvas && this.context !== null;
  }

  markDirty(): void {
    this.dirtyCompute = true;
    this.dirtyParade = true;
  }

  private ensureParade(): ParadeResources {
    if (this.parade) return this.parade;
    const d = this.device;
    const compMod = d.createShaderModule({ code: paradeWgsl });
    const drawMod = d.createShaderModule({ code: paradeDrawWgsl });
    const pipe = d.createComputePipeline({ layout: 'auto', compute: { module: compMod, entryPoint: 'main' } });
    const drawPipe = d.createRenderPipeline({
      layout: 'auto',
      vertex: { module: drawMod, entryPoint: 'vs' },
      fragment: { module: drawMod, entryPoint: 'fs', targets: [{ format: this.format }] },
    });
    const uniform = d.createBuffer({ size: 2 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const bins = d.createBuffer({ size: PARADE_BINS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const drawUniform = d.createBuffer({ size: 2 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.parade = { pipe, drawPipe, uniform, bins, drawUniform };
    return this.parade;
  }

  attach(canvas: HTMLCanvasElement): boolean {
    if (this.canvas === canvas && this.context) {
      this.active = true;
      return true;
    }
    this.detach();
    const ctx = canvas.getContext('webgpu');
    if (!ctx) return false;
    ctx.configure({ device: this.device, format: this.format, alphaMode: 'opaque' });
    this.canvas = canvas;
    this.context = ctx;
    this.active = true;
    this.dirtyCompute = true;
    if (this.mode === 'scope') this.dirtyParade = true;
    return true;
  }

  detach(canvas?: HTMLCanvasElement): void {
    if (canvas && this.canvas !== canvas) return;
    try {
      this.context?.unconfigure();
    } catch { /* 设备丢失时跳过 */ }
    this.canvas = null;
    this.context = null;
    this.active = false;
  }

  setOptions(opts: HistogramScopeOptions): boolean {
    let wake = false;
    if ('region' in opts) {
      const next = opts.region ? ([...opts.region] as [number, number, number, number]) : null;
      if (!sameRegion(this.region, next)) {
        this.region = next;
        this.dirtyCompute = true;
        this.dirtyParade = true;
        wake = true;
      }
    }
    if (opts.mode && opts.mode !== this.mode) {
      this.mode = opts.mode;
      if (this.mode === 'scope') this.dirtyParade = true;
      if (this.active && this.drawEnabled) wake = true;
    }
    if (typeof opts.active === 'boolean' && opts.active !== this.active) {
      this.active = opts.active;
      if (this.active) {
        this.dirtyCompute = true;
        if (this.mode === 'scope') this.dirtyParade = true;
        wake = true;
      }
    }
    if (typeof opts.draw === 'boolean' && opts.draw !== this.drawEnabled) {
      this.drawEnabled = opts.draw;
      if (this.drawEnabled && this.active) {
        if (this.mode === 'scope' && (!this.hasParade || this.paradeContentVersion !== this.computedContentVersion)) {
          this.dirtyParade = true;
        }
        wake = true;
      }
    }
    return wake;
  }

  /** 在外部编码器里记录 hist + hist_reduce 计算通道。 */
  encodeCompute(
    enc: GPUCommandEncoder,
    finalTex: GPUTexture,
    contentVersion: number,
    clip: { shadowMax: number; highlightMin: number },
    pixelRegion: RectFn,
    sampleStride: StrideFn,
    region: [number, number, number, number] | null = this.region,
  ): void {
    const rect = pixelRegion(finalTex.width, finalTex.height, region);
    const stride = sampleStride(rect[2] - rect[0], rect[3] - rect[1]);
    const nx = Math.ceil((rect[2] - rect[0]) / stride);
    const ny = Math.ceil((rect[3] - rect[1]) / stride);
    const samples = nx * ny;
    const d = this.device;

    d.queue.writeBuffer(this.histUniform, 0, new Uint32Array([rect[0], rect[1], nx, ny, stride, clip.shadowMax, clip.highlightMin, 0]));
    const rBuf = new ArrayBuffer(16);
    const rView = new DataView(rBuf);
    rView.setUint32(0, samples, true);
    rView.setFloat32(4, WARN_SHARE, true);
    d.queue.writeBuffer(this.reduceUniform, 0, rBuf);

    enc.clearBuffer(this.totalBuf);
    const histPass = enc.beginComputePass();
    histPass.setPipeline(this.histPipe);
    histPass.setBindGroup(0, d.createBindGroup({
      layout: this.histPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.histUniform } },
        { binding: 1, resource: finalTex.createView() },
        { binding: 2, resource: { buffer: this.totalBuf } },
      ],
    }));
    histPass.dispatchWorkgroups(8, 8);
    histPass.end();

    const reducePass = enc.beginComputePass();
    reducePass.setPipeline(this.reducePipe);
    reducePass.setBindGroup(0, d.createBindGroup({
      layout: this.reducePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.reduceUniform } },
        { binding: 1, resource: { buffer: this.totalBuf } },
        { binding: 2, resource: { buffer: this.visBuf } },
        { binding: 3, resource: { buffer: this.metaBuf } },
      ],
    }));
    reducePass.dispatchWorkgroups(1);
    reducePass.end();

    this.computedContentVersion = contentVersion;
    this.lastRect = rect;
    this.lastStride = stride;
    this.dirtyCompute = false;
    this.hasData = true;
    this.scopeVer += 1;
  }

  /** 将已归约的直方图画到指定目标纹理（画布交换链或离屏测试目标）。 */
  encodeDrawTo(enc: GPUCommandEncoder, target: GPUTextureView, cw: number, ch: number, dpr: number): void {
    const d = this.device;
    d.queue.writeBuffer(this.drawUniform, 0, new Float32Array([cw, ch, dpr, TOP_PAD_CSS]));
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: [0x16 / 255, 0x16 / 255, 0x16 / 255, 1] }],
    });
    pass.setPipeline(this.drawPipe);
    pass.setBindGroup(0, d.createBindGroup({
      layout: this.drawPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.drawUniform } },
        { binding: 1, resource: { buffer: this.visBuf } },
        { binding: 2, resource: { buffer: this.metaBuf } },
      ],
    }));
    pass.draw(3);
    pass.end();
  }

  /** 在外部编码器里记录 RGB Parade 与 Rec.709 Luma Waveform 计算通道（惰性分配 512 KB 缓冲）。 */
  encodeParadeCompute(
    enc: GPUCommandEncoder,
    finalTex: GPUTexture,
    contentVersion: number,
    pixelRegion: RectFn,
    sampleStride: StrideFn,
    region: [number, number, number, number] | null = this.region,
  ): void {
    const p = this.ensureParade();
    const rect = pixelRegion(finalTex.width, finalTex.height, region);
    const stride = sampleStride(rect[2] - rect[0], rect[3] - rect[1]);
    const nx = Math.ceil((rect[2] - rect[0]) / stride);
    const ny = Math.ceil((rect[3] - rect[1]) / stride);
    const xCols = Math.max(1, Math.min(256, nx));
    const d = this.device;

    d.queue.writeBuffer(p.uniform, 0, new Uint32Array([rect[0], rect[1], nx, ny, stride, xCols, 0, 0]));
    enc.clearBuffer(p.bins);
    if (nx > 0 && ny > 0) {
      const pass = enc.beginComputePass();
      pass.setPipeline(p.pipe);
      pass.setBindGroup(0, d.createBindGroup({
        layout: p.pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: p.uniform } },
          { binding: 1, resource: finalTex.createView() },
          { binding: 2, resource: { buffer: p.bins } },
        ],
      }));
      pass.dispatchWorkgroups(Math.ceil(nx / 16), Math.ceil(ny / 16));
      pass.end();
    }
    this.paradeContentVersion = contentVersion;
    this.paradeXCols = xCols;
    this.paradeSamplesPerCol = Math.max(1, (nx * ny) / xCols);
    this.dirtyParade = false;
    this.hasParade = true;
    this.scopeVer += 1;
  }

  /** 将已统计的 RGB Parade + Luma Waveform 画到指定目标纹理。 */
  encodeParadeDrawTo(enc: GPUCommandEncoder, target: GPUTextureView, cw: number, ch: number, dpr: number): void {
    const p = this.ensureParade();
    const d = this.device;
    d.queue.writeBuffer(p.drawUniform, 0, new Float32Array([cw, ch, dpr, this.paradeSamplesPerCol, this.paradeXCols, 0, 0, 0]));
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: [0x16 / 255, 0x16 / 255, 0x16 / 255, 1] }],
    });
    pass.setPipeline(p.drawPipe);
    pass.setBindGroup(0, d.createBindGroup({
      layout: p.drawPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: p.drawUniform } },
        { binding: 1, resource: { buffer: p.bins } },
      ],
    }));
    pass.draw(3);
    pass.end();
  }

  /** 并入主渲染同一个 GPUCommandEncoder 执行零读回直方图 / 分量波形计算与直绘。 */
  encode(
    enc: GPUCommandEncoder,
    finalTex: GPUTexture,
    contentVersion: number,
    contentChanged: boolean,
    clip: { shadowMax: number; highlightMin: number },
    pixelRegion: RectFn,
    sampleStride: StrideFn,
  ): ScopeEncodeResult {
    if (!this.active) return { computed: false, drawn: false, scopeVersion: this.scopeVer };
    let computed = false;
    if (contentChanged || this.dirtyCompute || !this.hasData || this.computedContentVersion !== contentVersion) {
      this.encodeCompute(enc, finalTex, contentVersion, clip, pixelRegion, sampleStride);
      computed = true;
    }
    const wantParade = this.mode === 'scope' && this.drawEnabled;
    if (wantParade && (contentChanged || this.dirtyParade || !this.hasParade || this.paradeContentVersion !== contentVersion)) {
      this.encodeParadeCompute(enc, finalTex, contentVersion, pixelRegion, sampleStride);
      computed = true;
    }
    let drawn = false;
    if (this.drawEnabled && this.canvas && this.context && (wantParade ? this.hasParade : this.hasData)) {
      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      const cw = Math.round(this.canvas.clientWidth * dpr);
      const ch = Math.round(this.canvas.clientHeight * dpr);
      if (cw >= 1 && ch >= 1) {
        if (this.canvas.width !== cw || this.canvas.height !== ch) {
          this.canvas.width = cw;
          this.canvas.height = ch;
        }
        try {
          const view = this.context.getCurrentTexture().createView();
          if (wantParade) this.encodeParadeDrawTo(enc, view, cw, ch, dpr);
          else this.encodeDrawTo(enc, view, cw, ch, dpr);
          drawn = true;
          if (!computed && this.drawnMode !== this.mode) this.scopeVer += 1;
          this.drawnMode = this.mode;
        } catch {
          // 画布在缩放或设备丢失瞬间获取交换链纹理失败时，跳过示波器绘制，绝不中断主预览提交
          drawn = false;
        }
      }
    }
    return { computed, drawn, scopeVersion: this.scopeVer };
  }

  /** 仅拷贝 48 字节元数据（供松手/悬停更新三角亮灭、tooltip 与无障碍文案），不重算也不阻塞主渲染。 */
  async readMeta(isLost: () => boolean): Promise<HistogramMeta | null> {
    if (isLost() || !this.hasData || this.metaBusy) return null;
    this.metaBusy = true;
    try {
      const version = this.computedContentVersion;
      const scopeVersion = this.scopeVer;
      const rect: [number, number, number, number] = [...this.lastRect];
      const stride = this.lastStride;
      const enc = this.device.createCommandEncoder();
      enc.copyBufferToBuffer(this.metaBuf, 0, this.metaStage, 0, META_BYTES);
      this.device.queue.submit([enc.finish()]);
      await this.metaStage.mapAsync(GPUMapMode.READ);
      const copy = this.metaStage.getMappedRange().slice(0);
      this.metaStage.unmap();
      const view = new DataView(copy);
      return {
        samples: view.getUint32(0, true),
        crushed: view.getUint32(4, true),
        blown: view.getUint32(8, true),
        shadowWarn: view.getUint32(12, true) !== 0,
        highlightWarn: view.getUint32(16, true) !== 0,
        shadowShare: view.getFloat32(20, true),
        highlightShare: view.getFloat32(24, true),
        peak: view.getFloat32(28, true),
        mean: view.getFloat32(32, true),
        stride,
        rect,
        version,
        scopeVersion,
      };
    } catch (e) {
      if (isLost()) return null;
      throw e;
    } finally {
      this.metaBusy = false;
    }
  }

  destroy(): void {
    this.detach();
    this.histUniform.destroy();
    this.totalBuf.destroy();
    this.reduceUniform.destroy();
    this.visBuf.destroy();
    this.metaBuf.destroy();
    this.metaStage.destroy();
    this.drawUniform.destroy();
    if (this.parade) {
      this.parade.uniform.destroy();
      this.parade.bins.destroy();
      this.parade.drawUniform.destroy();
      this.parade = null;
    }
  }
}
