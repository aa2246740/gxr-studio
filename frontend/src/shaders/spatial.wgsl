// 颜色链的空间部分。各阶段在 [0,1] 上算，阶段间和末三步逐次量化到 8 位。
struct Params {
  args: vec4f,    // 各遍自己的参数；降噪时为亮度半径、空间/值域的 1/(2σ²)、混合量
  chroma: vec4f,  // 色度半径、空间/亮度引导/色度值域的 1/(2σ²)
  blendC: f32,
};
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> p: Params;
@group(0) @binding(2) var aux: texture_2d<f32>;
@group(0) @binding(3) var proxy: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> airlight: vec4f;
@group(0) @binding(5) var<storage, read_write> airlightOut: vec4f;
@group(0) @binding(6) var residual: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

fn q8(v: vec3f) -> vec3f { return floor(clamp(v, vec3f(0.0), vec3f(255.0)) + 0.5); }
fn rgba8(rgb: vec3f) -> vec4f {
  return vec4f(q8(clamp(rgb, vec3f(0.0), vec3f(1.0)) * 255.0) / 255.0, 1.0);
}
fn luma(rgb: vec3f) -> f32 { return rgb.x * 0.2126 + rgb.y * 0.7152 + rgb.z * 0.0722; }
fn rgbToYcbcr(rgb: vec3f) -> vec3f {
  return vec3f(luma(rgb),
    -0.114572 * rgb.x - 0.385428 * rgb.y + 0.5 * rgb.z,
     0.5 * rgb.x - 0.454153 * rgb.y - 0.045847 * rgb.z);
}
fn ycbcrToRgb(ycc: vec3f) -> vec3f {
  return vec3f(ycc.x + 1.5748 * ycc.z,
    ycc.x - 0.187324 * ycc.y - 0.468124 * ycc.z,
    ycc.x + 1.8556 * ycc.y);
}
fn fastGauss(u: f32) -> f32 { return 1.0 / (1.0 + u * (1.0 + u * (0.5 + u * 0.16666667))); }

fn pixel(tex: texture_2d<f32>, coord: vec2i) -> vec4f {
  let dims = vec2i(textureDimensions(tex));
  return textureLoad(tex, clamp(coord, vec2i(0), dims - 1), 0);
}

// 连续滤波会放大半精度舍入误差，特别是去雾的协方差。把舍入余量放在空闲的 zw；
// 四分量都在用时，同一遍的第二个 rgba16float 输出存余量。放大后避开半精度次正规数。
const SCALE = 4096.0;
fn storePair(v: vec2f) -> vec4f {
  let hi = quantizeToF16(v);
  return vec4f(hi, (v - hi) * SCALE);
}
fn pair(v: vec4f) -> vec2f { return v.xy + v.zw / SCALE; }
struct Split {
  @location(0) hi: vec4f,
  @location(1) lo: vec4f,
};
fn split(v: vec4f) -> Split {
  let hi = quantizeToF16(v);
  return Split(hi, (v - hi) * SCALE);
}
fn readSplit(at: vec2i) -> vec4f {
  return pixel(src, at) + pixel(residual, at) / SCALE;
}

// 先还原每个采样点，再按像素中心插值。降采样读 RGB，放大读两个导向系数。
fn tap(tex: texture_2d<f32>, at: vec2i, packed: bool) -> vec4f {
  let v = pixel(tex, at);
  if (packed) { return vec4f(pair(v), 0.0, 0.0); }
  return v;
}

fn bilerp(tex: texture_2d<f32>, dst: vec2i, size: vec2i, packed: bool) -> vec4f {
  let dims = vec2i(textureDimensions(tex));
  let f = clamp((vec2f(dst) + 0.5) * (vec2f(dims) / vec2f(size)) - 0.5, vec2f(0.0), vec2f(dims - 1));
  let lo = vec2i(floor(f));
  let hi = min(lo + 1, dims - 1);
  let t = f - vec2f(lo);
  let v00 = tap(tex, lo, packed);
  let v10 = tap(tex, vec2i(hi.x, lo.y), packed);
  let v01 = tap(tex, vec2i(lo.x, hi.y), packed);
  let v11 = tap(tex, hi, packed);
  return (v00 * (1.0 - t.x) + v10 * t.x) * (1.0 - t.y) + (v01 * (1.0 - t.x) + v11 * t.x) * t.y;
}

// 降噪：水平遍从 RGB 转换，垂直遍读 (Y_h, Cb_h, Cr_h, Y0)。色度始终由原亮度引导。
fn denoiseSample(at: vec2i, vertical: bool) -> vec4f {
  if (vertical) { return readSplit(at); }
  let ycc = rgbToYcbcr(pixel(src, at).rgb);
  return vec4f(ycc, ycc.x);
}

fn bilateral(at: vec2i, axis: vec2i) -> vec4f {
  let vertical = axis.y != 0;
  let center = denoiseSample(at, vertical);
  let ry = select(0, i32(p.args.x), p.args.w > 0.0);
  let rc = select(0, i32(p.chroma.x), p.blendC > 0.0);
  let radius = max(ry, rc);
  var sumY = 0.0;
  var sumC = vec2f(0.0);
  var weightY = 0.0;
  var weightC = 0.0;
  for (var d = -radius; d <= radius; d++) {
    let v = denoiseSample(at + axis * d, vertical);
    let dd = f32(d * d);
    if (ry > 0 && abs(d) <= ry) {
      let dy = v.x - center.x;
      let wy = fastGauss(dd * p.args.y + dy * dy * p.args.z);
      sumY += wy * v.x;
      weightY += wy;
    }
    if (rc > 0 && abs(d) <= rc) {
      let dy = v.w - center.w;
      let dc = v.yz - center.yz;
      let wc = fastGauss(dd * p.chroma.y + dy * dy * p.chroma.z + dot(dc, dc) * p.chroma.w);
      sumC += wc * v.yz;
      weightC += wc;
    }
  }
  var outY = center.x;
  if (ry > 0) { outY = sumY / weightY; }
  var outC = center.yz;
  if (rc > 0) { outC = sumC / weightC; }
  return vec4f(outY, outC, center.w);
}

@fragment fn denoiseH(@builtin(position) pos: vec4f) -> Split {
  return split(bilateral(vec2i(pos.xy), vec2i(1, 0)));
}

@fragment fn denoiseV(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let at = vec2i(pos.xy);
  let ycc0 = rgbToYcbcr(pixel(aux, at).rgb);
  let filtered = bilateral(at, vec2i(0, 1)).xyz;
  let ycc = ycc0 + vec3f(p.args.w, p.blendC, p.blendC) * (filtered - ycc0);
  return rgba8(ycbcrToRgb(ycc));
}

// 去雾：单个线程按固定顺序扫两遍，各取 32×32 个点，无需把大气光读回 CPU。
fn minRgb(rgb: vec3f) -> f32 { return min(rgb.x, min(rgb.y, rgb.z)); }
fn gridSample(i: i32) -> vec3f {
  let grid = vec2i(i % 32, i / 32);
  let at = floor((vec2f(grid) + 0.5) * vec2f(textureDimensions(src)) / 32.0);
  return pixel(src, vec2i(at)).rgb;
}

// 按 2^20 拆成高低两段 u32 定点数累加（1024 项和 ≤ 2^30 不溢出），免疫 Metal 等驱动的 fast-math 折叠 Kahan 补偿。
const FP_SCALE: f32 = 1048576.0;
fn addU40(hi: ptr<function, u32>, lo: ptr<function, u32>, v: f32) {
  let scaled = clamp(v, 0.0, 1.0) * FP_SCALE;
  let qHi = u32(floor(scaled));
  let qLo = u32(floor((scaled - f32(qHi)) * FP_SCALE + 0.5));
  *hi += qHi;
  *lo += qLo;
}
fn addU40Vec3(hi: ptr<function, vec3u>, lo: ptr<function, vec3u>, v: vec3f) {
  let scaled = clamp(v, vec3f(0.0), vec3f(1.0)) * FP_SCALE;
  let qHi = vec3u(floor(scaled));
  let qLo = vec3u(floor((scaled - vec3f(qHi)) * FP_SCALE + 0.5));
  *hi += qHi;
  *lo += qLo;
}
fn u40ShiftToF32(hi: u32, lo: u32, shift: u32) -> f32 {
  let carry = lo >> 20u;
  let loRem = lo & 0xfffffu;
  let totalHi = hi + carry;
  if (shift == 0u) {
    return f32(totalHi) + f32(loRem) / FP_SCALE;
  }
  let top = totalHi >> shift;
  let mask = (1u << shift) - 1u;
  let rem = ((totalHi & mask) << (20u - shift)) | (loRem >> shift);
  return f32(top) + f32(rem) / FP_SCALE;
}

@compute @workgroup_size(1) fn estimateAirlight() {
  var peak = 0.0;
  for (var i = 0; i < 1024; i++) {
    peak = max(peak, minRgb(gridSample(i)));
  }
  if (peak < 1e-4) {
    airlightOut = vec4f(0.95, 0.95, 0.95, 0.0);
    return;
  }
  var sumHi = vec3u(0u);
  var sumLo = vec3u(0u);
  var weightHi = 0u;
  var weightLo = 0u;
  for (var i = 0; i < 1024; i++) {
    let rgb = gridSample(i);
    let u = minRgb(rgb) / peak;
    let u2 = u * u;
    let u4 = u2 * u2;
    let w = u4 * u4;
    addU40Vec3(&sumHi, &sumLo, rgb * w);
    addU40(&weightHi, &weightLo, w);
  }
  let wTotalHi = weightHi + (weightLo >> 20u);
  let bits = 32u - countLeadingZeros(max(1u, wTotalHi));
  let shift = select(0u, bits - 24u, bits > 24u);
  let weight = u40ShiftToF32(weightHi, weightLo, shift);
  let sum = vec3f(
    u40ShiftToF32(sumHi.x, sumLo.x, shift),
    u40ShiftToF32(sumHi.y, sumLo.y, shift),
    u40ShiftToF32(sumHi.z, sumLo.z, shift),
  );
  airlightOut = vec4f(clamp(sum / weight, vec3f(0.55), vec3f(0.98)), 0.0);
}

@fragment fn hazeProxy(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let rgb = bilerp(src, vec2i(pos.xy), vec2i(p.args.xy), false).rgb;
  return storePair(vec2f(luma(rgb), clamp(minRgb(rgb / airlight.rgb), 0.0, 1.0)));
}

fn darkMin(at: vec2i, axis: vec2i) -> f32 {
  let radius = i32(p.args.x);
  var dark = 1.0;
  for (var d = -radius; d <= radius; d++) {
    dark = min(dark, pair(pixel(src, at + axis * d)).y);
  }
  return dark;
}

@fragment fn minH(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let at = vec2i(pos.xy);
  return storePair(vec2f(pair(pixel(src, at)).x, darkMin(at, vec2i(1, 0))));
}

@fragment fn minV(@builtin(position) pos: vec4f) -> Split {
  let at = vec2i(pos.xy);
  let y = pair(pixel(src, at)).x;
  let t = 1.0 - p.args.y * darkMin(at, vec2i(0, 1));
  return split(vec4f(y, t, y * y, y * t));
}

// 边界复制的一维均值。高低位分开累加，除法余量与低位一起补回，接近 CPU 双精度累加。
fn boxMean(at: vec2i, axis: vec2i) -> vec2f {
  let radius = i32(p.args.x);
  var sum = vec4f(0.0);
  for (var d = -radius; d <= radius; d++) {
    sum += pixel(src, at + axis * d);
  }
  let n = f32(2 * radius + 1);
  let mean = sum.xy / n;
  return mean + (fma(-mean, vec2f(n), sum.xy) + sum.zw / SCALE) / n;
}

@fragment fn box(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return storePair(boxMean(vec2i(pos.xy), vec2i(p.args.yz)));
}

fn hazeMean(at: vec2i, axis: vec2i) -> vec4f {
  let radius = i32(p.args.x);
  var hi = vec4f(0.0);
  var lo = vec4f(0.0);
  for (var d = -radius; d <= radius; d++) {
    hi += pixel(src, at + axis * d);
    lo += pixel(residual, at + axis * d);
  }
  let n = f32(2 * radius + 1);
  let mean = hi / n;
  return mean + (fma(-mean, vec4f(n), hi) + lo / SCALE) / n;
}

@fragment fn hazeBoxH(@builtin(position) pos: vec4f) -> Split {
  return split(hazeMean(vec2i(pos.xy), vec2i(1, 0)));
}

@fragment fn hazeCoefficientsV(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let m = hazeMean(vec2i(pos.xy), vec2i(0, 1));
  let variance = max(0.0, m.z - m.x * m.x);
  let a = (m.w - m.x * m.y) / (variance + 0.002);
  return storePair(vec2f(a, m.y - a * m.x));
}

@fragment fn applyHaze(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let at = vec2i(pos.xy);
  let rgb = pixel(src, at).rgb;
  let m = bilerp(proxy, at, vec2i(textureDimensions(src)), true).xy;
  let d = p.args.x;
  if (d > 0.0) {
    let t = clamp(m.x * luma(rgb) + m.y, max(0.22, 1.0 - 0.72 * d), 1.0);
    return rgba8((rgb - airlight.rgb) / t + airlight.rgb);
  }
  let mist = vec3f(0.92, 0.93, 0.95) * 0.65 + airlight.rgb * 0.35;
  let veil = clamp(-d * 0.55 * (0.45 + 0.55 * (1.0 - m.x)), 0.0, 0.75);
  return rgba8(rgb * (1.0 - veil) + mist * veil);
}

// 清晰度在代理图上算；加雾只需要同一份下采样的亮度。
@fragment fn lumaProxy(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let y = luma(bilerp(src, vec2i(pos.xy), vec2i(p.args.xy), false).rgb);
  return storePair(vec2f(y, y * y));
}

// 纹理按原尺寸算，水平遍直接从颜色层取亮度的一阶和二阶矩。
// 用 u32 分段定点累加 + 整数带余除法（n ≤ 17，和 ≤ 17×2^20 不溢出），免疫 Metal fast-math 折叠 Kahan 补偿。
fn u40Mean(hi: u32, lo: u32, n: u32) -> f32 {
  let totalHi = hi + (lo >> 20u);
  let loRem = lo & 0xfffffu;
  let q = totalHi / n;
  let r = totalHi % n;
  return (f32(q) + (f32(r) + f32(loRem) / FP_SCALE) / f32(n)) / FP_SCALE;
}

@fragment fn textureH(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let at = vec2i(pos.xy);
  let radius = i32(p.args.x);
  var hiY = 0u;
  var loY = 0u;
  var hiY2 = 0u;
  var loY2 = 0u;
  for (var d = -radius; d <= radius; d++) {
    let y = luma(pixel(src, at + vec2i(d, 0)).rgb);
    addU40(&hiY, &loY, y);
    addU40(&hiY2, &loY2, y * y);
  }
  let n = u32(2 * radius + 1);
  return storePair(vec2f(u40Mean(hiY, loY, n), u40Mean(hiY2, loY2, n)));
}

@fragment fn detailCoefficientsV(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let m = boxMean(vec2i(pos.xy), vec2i(0, 1));
  let variance = max(0.0, m.y - m.x * m.x);
  let a = variance / (variance + p.args.y);
  return storePair(vec2f(a, (1.0 - a) * m.x));
}

@fragment fn detailCombine(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let at = vec2i(pos.xy);
  let rgb = pixel(src, at).rgb;
  let y = luma(rgb);
  let mid = 4.0 * y * (1.0 - y);
  var dt = 0.0;
  var dc = 0.0;
  if (p.args.x != 0.0) {
    let m = pair(pixel(aux, at));
    dt = clamp(p.args.x * (y - (m.x * y + m.y)) * clamp(mid + 0.35, 0.0, 1.0), -0.25, 0.25);
  }
  if (p.args.y != 0.0) {
    let m = bilerp(proxy, at, vec2i(textureDimensions(src)), true).xy;
    dc = clamp(p.args.y * (y - (m.x * y + m.y)) * mid, -0.35, 0.35);
  }
  let yNew = clamp(y + dt + dc, 0.0, 1.0);
  let dy = yNew - y;
  if (y > 1e-4) {
    let ratio = clamp(yNew / y, 0.25, 2.5);
    return rgba8((rgb + dy) * 0.35 + (rgb * ratio) * 0.65);
  }
  return rgba8(rgb + dy);
}

// 与 common.wgsl 的 applyExtra 末三步一致，从 8 位整数码值开始。
@fragment fn postTail(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let at = vec2i(pos.xy);
  var u = q8(pixel(src, at).rgb * 255.0);
  if (p.args.x != 0.0) {
    let gray = luma(u);
    u = q8(gray + (u - gray) * (1.0 + p.args.x / 100.0));
  }
  if (p.args.y != 0.0) {
    let gray = luma(u);
    let dull = 1.0 - clamp((max(u.x, max(u.y, u.z)) - min(u.x, min(u.y, u.z))) / 255.0, 0.0, 1.0);
    u = q8(gray + (u - gray) * (1.0 + p.args.y / 100.0 * dull));
  }
  if (p.args.z != 0.0) {
    let center = (vec2f(textureDimensions(src)) - 1.0) / 2.0;
    let r = clamp(length((vec2f(at) - center) / max(center, vec2f(1.0))), 0.0, 1.0);
    let g = 1.0 + p.args.z / 100.0 * 0.65 * (r * r * (3.0 - 2.0 * r));
    u = q8(u * g);
  }
  return vec4f(u / 255.0, 1.0);
}
