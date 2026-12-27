import shader from './shaders/dual_compose.wgsl?raw';

const modes = ['dblx_avg', 'dblx_bright', 'dblx_dark', 'dblx_screen', 'wide_diptych', 'clone_shot'] as const;
export type DualMode = typeof modes[number];
export interface DualSpec {
  mode: DualMode;
  swap: boolean;
  offset_a: number;
  offset_b: number;
  split: number;
  feather: number;
}

// 只在尺寸变化时生成系数。用 JS 双精度算窗口，避免 shader f32 在半像素边界上取错行。
function coefficients(axis: number, source: number, scaled: number, visible: number): Int32Array {
  const scale = source / scaled;
  const radius = Math.max(1, scale);
  const sinc = (x: number) => x === 0 ? 1 : Math.sin(x * Math.PI) / (x * Math.PI);
  const header = [axis];
  const taps: number[] = [];
  for (let i = 0; i < visible; i++) {
    const center = (i + Math.floor((scaled - visible) / 2) + 0.5) * scale;
    const start = Math.max(0, Math.floor(center - 3 * radius + 0.5));
    const end = Math.min(source, Math.floor(center + 3 * radius + 0.5));
    header.push(start, end - start, 1 + 3 * visible + taps.length);
    const weights: number[] = [];
    let sum = 0;
    for (let j = start; j < end; j++) {
      const x = (j + 0.5 - center) / radius;
      const weight = Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0;
      weights.push(weight);
      sum += weight;
    }
    for (const weight of weights) taps.push(Math.trunc(weight / sum * 4194304 + Math.sign(weight) * 0.5));
  }
  return new Int32Array(header.concat(taps));
}

export class DualPipeline {
  private readonly slots: (GPUTexture | null)[] = [null, null];
  private readonly params: GPUBuffer;
  private readonly compose: GPUComputePipeline;
  private readonly resize: GPUComputePipeline;
  private aligned: GPUTexture | null = null;
  private spec?: DualSpec;

  constructor(private readonly device: GPUDevice) {
    const module = device.createShaderModule({ code: shader });
    const pipeline = (entryPoint: string) => device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } });
    this.compose = pipeline('compose');
    this.resize = pipeline('resize');
    this.params = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  private texture(width: number, height: number): GPUTexture {
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
      | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
    return this.device.createTexture({ size: [width, height], format: 'rgba8unorm', usage });
  }

  upload(index: 0 | 1, image: ImageBitmap | HTMLCanvasElement | OffscreenCanvas): void {
    // 最多六张常驻 RGBA8（两片、铺满、合成、创意和显示），像素总量约 43 MB。
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height), Math.sqrt(1800000 / (image.width * image.height)));
    if (scale < 1) {
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
      canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
      image = canvas;
    }
    const { width, height } = image;
    let tex = this.slots[index];
    if (!tex || tex.width !== width || tex.height !== height) {
      tex?.destroy();
      this.slots[index] = tex = this.texture(width, height);
    }
    this.device.queue.copyExternalImageToTexture({ source: image }, { texture: tex }, [width, height]);
    this.invalidate();
  }

  private invalidate(): void {
    this.aligned?.destroy();
    this.aligned = null;
  }

  set(spec: DualSpec): boolean {
    if (this.spec && (Object.keys(spec) as (keyof DualSpec)[]).every(key => this.spec![key] === spec[key])) return false;
    if (this.spec?.swap !== spec.swap) this.invalidate();
    this.spec = { ...spec };
    return true;
  }

  size(): { w: number; h: number } | null {
    if (!this.spec || !this.slots[0] || !this.slots[1]) return null;
    const tex = this.slots[+this.spec.swap]!;
    return { w: tex.width, h: tex.height };
  }

  private dispatch(enc: GPUCommandEncoder, pipe: GPUComputePipeline, target: GPUTexture, entries: GPUBindGroupEntry[]): void {
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }));
    pass.dispatchWorkgroups(Math.ceil(target.width / 8), Math.ceil(target.height / 8));
    pass.end();
  }

  private cover(source: GPUTexture, tw: number, th: number): GPUTexture {
    const { width: w, height: h } = source;
    if (w === tw && h === th) return source;
    if (this.aligned) return this.aligned;
    const nw = Math.max(tw, Math.round(w * th / h));
    const nh = Math.max(th, Math.round(h * tw / w));
    const d = this.device;
    const enc = d.createCommandEncoder();
    const temp = this.texture(tw, h);
    const output = this.texture(tw, th);
    const buffers: GPUBuffer[] = [];
    for (const axis of [0, 1]) {
      const data = axis ? coefficients(1, h, nh, th) : coefficients(0, w, nw, tw);
      const buffer = d.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      buffers.push(buffer);
      d.queue.writeBuffer(buffer, 0, data as Int32Array<ArrayBuffer>);
      const target = axis ? output : temp;
      this.dispatch(enc, this.resize, target, [
        { binding: 0, resource: (axis ? temp : source).createView() },
        { binding: 2, resource: target.createView() },
        { binding: 3, resource: { buffer } },
      ]);
    }
    d.queue.submit([enc.finish()]);
    temp.destroy();
    for (const buf of buffers) buf.destroy();
    this.aligned = output;
    return output;
  }

  encode(enc: GPUCommandEncoder, target: GPUTexture): void {
    const spec = this.spec!;
    const a = this.slots[+spec.swap]!;
    const { width: w, height: h } = a;
    const b = this.cover(this.slots[+!spec.swap]!, w, h);
    const available = h - Math.max(1, Math.round(h * 1287 / 2848));
    const center = Math.min(available, Math.round(h * 780 / 2848));
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    const start = (offset: number) => {
      const o = clamp(offset, -1, 1);
      return Math.floor(center + o * (o < 0 ? center : available - center) + 0.5);
    };
    const width = w === 4288 && h === 2848 ? w / 2 : w;
    this.device.queue.writeBuffer(this.params, 0, new Int32Array([
      modes.indexOf(spec.mode), start(spec.offset_a), start(spec.offset_b),
      Math.floor(clamp(spec.split, 0.1, 0.9) * width + 0.5),
      Math.floor(clamp(spec.feather, 0, 0.25) * width + 0.5),
    ]));
    this.dispatch(enc, this.compose, target, [
      { binding: 0, resource: a.createView() }, { binding: 1, resource: b.createView() },
      { binding: 2, resource: target.createView() }, { binding: 4, resource: { buffer: this.params } },
    ]);
  }

  destroy(): void {
    for (const tex of this.slots) tex?.destroy();
    this.invalidate();
    this.params.destroy();
  }
}
