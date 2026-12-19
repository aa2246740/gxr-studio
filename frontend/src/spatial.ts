// 颜色层的可选空间处理。阶段之间交替写两张 8 位纹理，滤波中间值用半精度。
import spatialWgsl from './shaders/spatial.wgsl?raw';
import type { Adjust } from './tones';

const MAX_PROXY = 256;

export function hasSpatial(a: Adjust): boolean {
  return Boolean(a.denoise_luma || a.denoise_chroma || a.dehaze || a.clarity || a.texture);
}

function stages(a: Adjust) {
  const denoise = (a.denoise_luma ?? 0) > 0 || (a.denoise_chroma ?? 0) > 0;
  const haze = Boolean(a.dehaze);
  const detail = Boolean(a.texture || a.clarity);
  const tail = Boolean(a.saturation || a.vibrance || a.vignette);
  return { denoise, haze, detail, tail };
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

function proxySize(w: number, h: number): [number, number] {
  const edge = Math.max(w, h);
  if (edge <= MAX_PROXY) return [w, h];
  const scale = MAX_PROXY / edge;
  return [clamp(Math.round(w * scale), 1, w), clamp(Math.round(h * scale), 1, h)];
}

function denoiseParams(a: Adjust, edge: number): number[] {
  const scale = clamp(edge / 2048, 0.5, 1.5);
  const dl = (a.denoise_luma ?? 0) / 100;
  const dc = (a.denoise_chroma ?? 0) / 100;
  const ry = clamp(Math.round((1.5 + 2.5 * dl) * scale), 1, 5);
  const rc = clamp(Math.round((2.5 + 4.5 * dc) * scale), 2, 7);
  const inv = (sigma: number) => 0.5 / (sigma * sigma);
  return [
    ry, inv(Math.max(0.75, ry * 0.55)), inv(0.025 + 0.115 * dl), clamp(dl * 2, 0, 1),
    rc, inv(Math.max(1, rc * 0.55)), inv(0.06 + 0.08 * dc), inv(0.04 + 0.18 * dc),
    clamp(dc * 2, 0, 1),
  ];
}

type TextureName = 'stageTex' | 'f16TexA' | 'f16TexB' | 'proxyA' | 'proxyB' | 'proxyLowA' | 'proxyLowB';
type Bindings = { aux?: GPUTexture; proxy?: GPUTexture; airlight?: GPUBuffer; residual?: GPUTexture; residualOut?: GPUTexture };

export class SpatialPipeline {
  readonly module: GPUShaderModule;
  private readonly device: GPUDevice;
  private readonly textures = new Map<TextureName, GPUTexture>();
  private readonly pipelines = new Map<string, GPURenderPipeline>();
  private readonly uniforms: GPUBuffer[] = [];
  private airlightPipe?: GPUComputePipeline;
  private airlightBuf?: GPUBuffer;

  constructor(device: GPUDevice) {
    this.device = device;
    this.module = device.createShaderModule({ code: spatialWgsl });
  }

  private texture(name: TextureName, w: number, h: number): GPUTexture {
    const old = this.textures.get(name);
    if (old?.width === w && old.height === h) return old;
    old?.destroy();
    const stage = name === 'stageTex';
    const tex = this.device.createTexture({
      label: name,
      size: [w, h],
      format: stage ? 'rgba8unorm' : 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | (stage ? GPUTextureUsage.COPY_SRC : 0),
    });
    this.textures.set(name, tex);
    return tex;
  }

  private pipeline(entryPoint: string, format: GPUTextureFormat, split: boolean): GPURenderPipeline {
    let pipe = this.pipelines.get(entryPoint);
    if (!pipe) {
      pipe = this.device.createRenderPipeline({
        label: entryPoint,
        layout: 'auto',
        vertex: { module: this.module, entryPoint: 'vs' },
        fragment: { module: this.module, entryPoint, targets: split ? [{ format }, { format }] : [{ format }] },
      });
      this.pipelines.set(entryPoint, pipe);
    }
    return pipe;
  }

  private estimateAirlight(enc: GPUCommandEncoder, src: GPUTexture): GPUBuffer {
    this.airlightPipe ??= this.device.createComputePipeline({
      layout: 'auto', compute: { module: this.module, entryPoint: 'estimateAirlight' },
    });
    this.airlightBuf ??= this.device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    const pass = enc.beginComputePass();
    pass.setPipeline(this.airlightPipe);
    pass.setBindGroup(0, this.device.createBindGroup({
      layout: this.airlightPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: src.createView() },
        { binding: 5, resource: { buffer: this.airlightBuf } },
      ],
    }));
    pass.dispatchWorkgroups(1, 1, 1);
    pass.end();
    return this.airlightBuf;
  }

  // 每个启用的阶段恰好写一次 8 位图。奇数次从 stageTex 开始，偶数次从 target 开始，
  // 这样末遍一定写回 target，不用额外复制，也不在同一遍里读写同一张纹理。
  colorTarget(target: GPUTexture, w: number, h: number, a: Adjust): GPUTexture {
    const count = Object.values(stages(a)).filter(Boolean).length;
    return count % 2 === 0 ? target : this.texture('stageTex', w, h);
  }

  encode(enc: GPUCommandEncoder, target: GPUTexture, w: number, h: number, a: Adjust, input = target): void {
    if (!hasSpatial(a)) return;
    const d = this.device;
    const enabled = stages(a);
    const stageTex = this.texture('stageTex', w, h);
    let cur = input;
    const next = () => cur === target ? stageTex : target;
    const [pw, ph] = proxySize(w, h);
    const proxyEdge = Math.max(pw, ph);
    const edge = Math.max(w, h);
    let slot = 0;

    const draw = (entry: string, src: GPUTexture, dst: GPUTexture, params: number[], inputs: Bindings = {}) => {
      const pipe = this.pipeline(entry, dst.format, !!inputs.residualOut);
      // 同一编码器里的 writeBuffer 都先于绘制执行。每遍独占一个 Params，下一次提交才复用。
      const buffer = this.uniforms[slot++] ??= d.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      d.queue.writeBuffer(buffer, 0, new Float32Array(params));
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: src.createView() },
        { binding: 1, resource: { buffer } },
      ];
      if (inputs.aux) entries.push({ binding: 2, resource: inputs.aux.createView() });
      if (inputs.proxy) entries.push({ binding: 3, resource: inputs.proxy.createView() });
      if (inputs.airlight) entries.push({ binding: 4, resource: { buffer: inputs.airlight } });
      if (inputs.residual) entries.push({ binding: 6, resource: inputs.residual.createView() });
      const outputs = inputs.residualOut ? [dst, inputs.residualOut] : [dst];
      const pass = enc.beginRenderPass({
        label: entry,
        colorAttachments: outputs.map((tex) => ({ view: tex.createView(), loadOp: 'clear', storeOp: 'store' })),
      });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }));
      pass.draw(3);
      pass.end();
      return dst;
    };
    const box = (tex: GPUTexture, tmp: GPUTexture, radius: number) => {
      draw('box', tex, tmp, [radius, 1, 0]);
      draw('box', tmp, tex, [radius, 0, 1]);
    };

    if (enabled.denoise) {
      const tmp = this.texture('f16TexA', w, h);
      const low = this.texture('f16TexB', w, h);
      const params = denoiseParams(a, edge);
      draw('denoiseH', cur, tmp, params, { residual: cur, residualOut: low });
      cur = draw('denoiseV', tmp, next(), params, { aux: cur, residual: low });
    }

    if (enabled.haze) {
      const amount = (a.dehaze ?? 0) / 100;
      const airlight = this.estimateAirlight(enc, cur);
      const proxy = this.texture('proxyA', pw, ph);
      const tmp = this.texture('proxyB', pw, ph);
      const radius = Math.max(2, Math.round(proxyEdge * 0.06));
      if (amount > 0) {
        const rMin = Math.max(1, Math.round(proxyEdge * 0.015));
        const lowA = this.texture('proxyLowA', pw, ph);
        const lowB = this.texture('proxyLowB', pw, ph);
        draw('hazeProxy', cur, proxy, [pw, ph], { airlight });
        draw('minH', proxy, tmp, [rMin]);
        draw('minV', tmp, proxy, [rMin, 0.85 * amount], { residualOut: lowA });
        draw('hazeBoxH', proxy, tmp, [radius], { residual: lowA, residualOut: lowB });
        draw('hazeCoefficientsV', tmp, proxy, [radius], { residual: lowB });
      } else {
        draw('lumaProxy', cur, proxy, [pw, ph]);
      }
      box(proxy, tmp, radius);
      cur = draw('applyHaze', cur, next(), [amount], { proxy, airlight });
    }

    if (enabled.detail) {
      const texture = (a.texture ?? 0) / 100;
      const clarity = (a.clarity ?? 0) / 100;
      // 未启用的通道用只读输入占位；着色器按增益跳过，不为它分配中间纹理。
      let aux = cur;
      let proxy = cur;
      if (texture) {
        const radius = clamp(Math.round(4 * clamp(edge / 2048, 0.5, 2)), 2, 8);
        const tmp = this.texture('f16TexA', w, h);
        aux = this.texture('f16TexB', w, h);
        draw('textureH', cur, tmp, [radius]);
        draw('detailCoefficientsV', tmp, aux, [radius, 0.015]);
        box(aux, tmp, radius);
      }
      if (clarity) {
        const radius = Math.max(2, Math.round(proxyEdge * 0.04));
        proxy = this.texture('proxyA', pw, ph);
        const tmp = this.texture('proxyB', pw, ph);
        draw('lumaProxy', cur, proxy, [pw, ph]);
        draw('box', proxy, tmp, [radius, 1, 0]);
        draw('detailCoefficientsV', tmp, proxy, [radius, 0.04]);
        box(proxy, tmp, radius);
      }
      const gainTex = texture * (texture > 0 ? 1.15 : 0.90);
      const gainCla = clarity * (clarity > 0 ? 0.95 : 0.85);
      cur = draw('detailCombine', cur, next(), [gainTex, gainCla], { aux, proxy });
    }

    // 单独调用时，颜色可能已经写在 target 上。Engine 预先选择起点，不走复制遍。
    if (enabled.tail && cur === target) cur = draw('postTail', cur, stageTex, [0, 0, 0]);
    if (cur !== target) draw('postTail', cur, target, [a.saturation ?? 0, a.vibrance ?? 0, a.vignette ?? 0]);
  }

  destroy(): void {
    for (const tex of this.textures.values()) tex.destroy();
    this.textures.clear();
    for (const buffer of this.uniforms) buffer.destroy();
    this.uniforms.length = 0;
    this.airlightBuf?.destroy();
    this.pipelines.clear();
  }
}
