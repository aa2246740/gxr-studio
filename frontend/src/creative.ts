// 裁切后的创意效果。与 gxr-creative 共用定点尺度，所有中间结果留在 GPU。
import creativeWgsl from './shaders/creative.wgsl?raw';
import type { CreativeSpec } from './engine';

export function hasCreative(spec?: CreativeSpec | null): spec is CreativeSpec {
  return !!spec && spec.kind !== 'none' && spec.strength !== 0;
}

function gain(spec: CreativeSpec, levels: [number, number, number]): number {
  if (spec.strength == null) return levels[(spec.level ?? 2) - 1];
  const position = Math.max(0, Math.min(100, spec.strength)) * 3 / 100;
  const segment = Math.min(2, Math.floor(position));
  const lower = segment === 0 ? 0 : levels[segment - 1];
  return lower + Math.round((levels[segment] - lower) * (position - segment));
}

export class CreativePipeline {
  readonly module: GPUShaderModule;
  private layout?: GPUBindGroupLayout;
  private readonly pipelines = new Map<string, GPUComputePipeline>();
  private readonly buffers: GPUBuffer[] = [];

  constructor(private readonly device: GPUDevice) {
    this.module = device.createShaderModule({ code: creativeWgsl });
  }

  private resources(fine: number, coarse: number): GPUBindGroupLayout {
    const visibility = GPUShaderStage.COMPUTE;
    this.layout ??= this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility, buffer: { type: 'uniform' } },
        { binding: 1, visibility, texture: {} },
        { binding: 2, visibility, storageTexture: { format: 'rgba8unorm' } },
        ...[3, 4, 5, 6, 7].map(binding => ({ binding, visibility, buffer: { type: 'storage' as const } })),
      ],
    });
    // 细网格两个单通道、粗网格两组能量和色度、全局限幅参数。按需扩容，拖动不重新分配。
    const sizes = [48, fine * 4, fine * 4, coarse * 16, coarse * 16, 32];
    sizes.forEach((size, index) => {
      if (this.buffers[index]?.size >= size) return;
      this.buffers[index]?.destroy();
      const usage = index === 0 ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST : GPUBufferUsage.STORAGE;
      this.buffers[index] = this.device.createBuffer({ size, usage });
    });
    return this.layout;
  }

  encode(enc: GPUCommandEncoder, source: GPUTexture, target: GPUTexture, width: number, height: number, spec: CreativeSpec): void {
    const scale = (size: number) => Math.min(size, Math.max(4, Math.round(536 * size / Math.max(width, height))));
    const gw = scale(width);
    const gh = scale(height);
    const cw = Math.ceil(gw / 4);
    const ch = Math.ceil(gh / 4);
    const layout = this.resources(gw * gh, cw * ch);
    const hdf = spec.kind === 'hdf';
    const leak = spec.kind === 'light_leak';
    const params = new Int32Array([
      width, height, gw, gh, cw, ch, hdf ? 1 : leak ? 3 : 2, spec.seed || 1,
      gain(spec, [160, 210, 256]), gain(spec, [126, 204, 256]),
      gain(spec, hdf ? [152, 184, 216] : leak ? [10, 16, 24] : [38, 64, 96]),
      Math.floor(2200000 * gw * gh / (536 * 356)),
    ]);
    this.device.queue.writeBuffer(this.buffers[0], 0, params);
    const group = this.device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: this.buffers[0] } },
        { binding: 1, resource: source.createView() },
        { binding: 2, resource: target.createView() },
        ...this.buffers.slice(1).map((buffer, index) => ({ binding: index + 3, resource: { buffer } })),
      ],
    });
    const pass = enc.beginComputePass({ label: 'creative' });
    pass.setBindGroup(0, group);
    const dispatch = (entryPoint: string, w = gw, h = gh) => {
      let pipeline = this.pipelines.get(entryPoint);
      if (!pipeline) {
        pipeline = this.device.createComputePipeline({
          label: entryPoint,
          layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
          compute: { module: this.module, entryPoint },
        });
        this.pipelines.set(entryPoint, pipeline);
      }
      pass.setPipeline(pipeline);
      pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    };
    if (leak) {
      dispatch('lightLeak');
    } else {
      dispatch('sampleGrid');
      if (hdf) {
        dispatch('areaCap', 1, 1);
        for (let step = 0; step < 3; step++) {
          dispatch('wideHorizontal', cw, ch);
          dispatch('wideVertical', cw, ch);
        }
        dispatch('softKnee', cw, ch);
      }
      dispatch('coreHorizontal');
      dispatch('coreVertical');
      dispatch('coreHorizontal');
      dispatch('coreGain');
      if (hdf) {
        dispatch('screenGlow');
        dispatch('writeFloor', 1, 1);
      }
    }
    dispatch('writePairs', Math.ceil(width / 2), height);
    pass.end();
  }

  destroy(): void {
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers.length = 0;
    this.pipelines.clear();
  }
}
