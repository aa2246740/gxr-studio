// 零读回 GPU RGB 分量图（Parade）与 Rec.709 亮度波形（Waveform）统计着色器。
// 累加到 256 × 128 × 4 的 u32 缓冲（512 KB）：
//   平面 0/1/2：R / G / B 分量图；平面 3：Rec.709 亮度波形。
// 与 hist.wgsl 复用相同采样步长与裁剪区域，并按裁剪框内有效采样列数归一化横向分箱。
struct P {
  grid: vec4u, // x0, y0, nx, ny
  info: vec4u, // stride, xCols (1..256), 0, 0
};

@group(0) @binding(0) var<uniform> u: P;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> bins: array<atomic<u32>, 131072>; // 256 * 128 * 4

const PLANE: u32 = 32768u; // 256 * 128

@compute @workgroup_size(16, 16) fn main(
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wg: vec3u,
) {
  let stride = u.info.x;
  let xCols = clamp(u.info.y, 1u, 256u);
  let i = wg.x * 16u + lid.x;
  let j = wg.y * 16u + lid.y;
  if (i >= u.grid.z || j >= u.grid.w) { return; }

  let px = u.grid.x + i * stride;
  let py = u.grid.y + j * stride;
  let rgb = clamp(textureLoad(src, vec2i(vec2u(px, py)), 0).xyz, vec3f(0.0), vec3f(1.0));
  let c = vec3u(round(rgb * 255.0));
  let y8 = min(255u, (2126u * c.x + 7152u * c.y + 722u * c.z + 5000u) / 10000u);

  let xBin = min(xCols - 1u, (i * xCols) / max(1u, u.grid.z));
  atomicAdd(&bins[0u * PLANE + (c.x >> 1u) * 256u + xBin], 1u);
  atomicAdd(&bins[1u * PLANE + (c.y >> 1u) * 256u + xBin], 1u);
  atomicAdd(&bins[2u * PLANE + (c.z >> 1u) * 256u + xBin], 1u);
  atomicAdd(&bins[3u * PLANE + (y8 >> 1u) * 256u + xBin], 1u);
}
