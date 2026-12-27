// 与 gxr-creative 一样按 4:2:2 像素对计算，最后只把差量加回原始 RGB。
// 所有网格都不超过 536 × 536。粗网格每个单元最多收集 256 个亮度样本。
struct Params {
  size: vec2i,
  grid: vec2i,
  coarse: vec2i,
  kind: i32,
  seed: u32,
  cappedGain: i32,
  fullGain: i32,
  gain: i32,
  budget: i32,
}

struct Cap {
  scale: i32,
  coreGain: i32,
  floor: i32,
  knee: i32,
  colour: i32,
  writeFloor: i32,
}

@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var outputImage: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(3) var<storage, read_write> core: array<i32>;
@group(0) @binding(4) var<storage, read_write> scratch: array<i32>;
@group(0) @binding(5) var<storage, read_write> wide: array<vec4i>;
@group(0) @binding(6) var<storage, read_write> wideScratch: array<vec4i>;
@group(0) @binding(7) var<storage, read_write> cap: Cap;

fn indexOf(at: vec2i, size: vec2i) -> i32 {
  let pos = clamp(at, vec2i(0), size - 1);
  return pos.y * size.x + pos.x;
}

fn rgb(at: vec2i) -> vec3i {
  return vec3i(round(textureLoad(source, min(at, p.size - 1), 0).rgb * 255.0));
}

fn luma(pixel: vec3i) -> i32 {
  return (299 * pixel.r + 587 * pixel.g + 114 * pixel.b + 500) / 1000;
}

fn pair(left: vec3i, right: vec3i) -> vec4i {
  let sum = left + right;
  let cb = (257000000 - 168736 * sum.r - 331264 * sum.g + 500000 * sum.b) / 2000000;
  let cr = (257000000 + 500000 * sum.r - 418688 * sum.g - 81312 * sum.b) / 2000000;
  return vec4i(luma(left), luma(right), min(cb, 255), min(cr, 255));
}

fn lampWeight(y: i32) -> i32 {
  return select(0, y - 184, y >= 184 && y < 250);
}

var<workgroup> samples: array<vec4i, 64>;

@compute @workgroup_size(8, 8)
fn sampleGrid(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let at = vec2i(id.xy);
  let inside = all(at < p.grid);
  var sums = vec4i(0);
  if (inside) {
    var total = 0;
    var clipped = 0;
    for (var row = 0; row < 4; row++) {
      let y = (4 * at.y + row) * p.size.y / max(1, 4 * p.grid.y);
      for (var column = 0; column < 2; column++) {
        let x = ((2 * at.x + column) * p.size.x / max(1, 2 * p.grid.x)) & ~1;
        let word = pair(rgb(vec2i(x, y)), rgb(vec2i(x + 1, y)));
        total += word.x + word.y;
        clipped += select(0, 1, word.x >= 250) + select(0, 1, word.y >= 250);
        let weight = lampWeight(word.x) + lampWeight(word.y);
        // 直接累加未减 128 的色度，避免负数整除向零截断。
        sums += vec4i(0, word.zw * weight, weight);
      }
    }
    let index = indexOf(at, p.grid);
    if (p.kind == 1) {
      let signal = clamp((((total >> 4u) - 184) * 919 + 128) >> 8u, 0, 255);
      let energy = (signal * signal + 255) >> 8u;
      core[index] = min(255, energy + clipped * 16);
      sums.x = energy + clipped * 72;
    } else {
      core[index] = clamp((((total >> 4u) - 232) * 2838 + 128) >> 8u, 0, 255);
    }
  }
  samples[lane] = sums;
  workgroupBarrier();
  if (p.kind != 1 || !inside || any(at % 4 != vec2i(0))) { return; }
  var block = vec4i(0);
  for (var row = 0u; row < 4u; row++) {
    for (var col = 0u; col < 4u; col++) {
      block += samples[lane + row * 8u + col];
    }
  }
  let energy = (block.x + 8) >> 4u;
  let hue = select(vec2i(128), block.yz / max(1, block.w), block.w > 0);
  wide[indexOf(at / 4, p.coarse)] = vec4i(energy, (hue * energy + 64) >> vec2u(7), 0);
}

// scale < 256，四次方可以用 u32 精确比较，避免浮点开方跨过整数边界。
fn knee(scale: u32) -> i32 {
  if (scale >= 256u) { return 255; }
  let limit = scale * scale * scale * 256u;
  var root = 0u;
  for (var bit = 128u; bit > 0u; bit >>= 1u) {
    let candidate = root | bit;
    let square = candidate * candidate;
    if (square * square <= limit) { root = candidate; }
  }
  return i32((255u * root + 128u) >> 8u);
}

var<workgroup> energySum: atomic<i32>;

@compute @workgroup_size(256)
fn areaCap(@builtin(local_invocation_index) lane: u32) {
  let count = p.coarse.x * p.coarse.y;
  var subtotal = 0;
  for (var index = i32(lane); index < count; index += 256) {
    subtotal += wide[index].x;
  }
  atomicAdd(&energySum, subtotal);
  workgroupBarrier();
  if (lane != 0u) { return; }
  let energy = atomicLoad(&energySum);
  let limit = 64 * count;
  var scale = 256;
  if (energy * 16 > limit) {
    let raw = 16 * limit / max(1, energy);
    scale = select(max(24, raw), 0, raw == 0);
  }
  cap = Cap(scale, (68 * scale * scale + 32768) >> 16u, (16 * scale + 128) >> 8u,
            knee(u32(scale)), select(0, 1, scale >= 128), 0);
}

@compute @workgroup_size(8, 8)
fn wideHorizontal(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (any(at >= p.coarse)) { return; }
  var sum = vec4i(0);
  for (var dx = -5; dx <= 5; dx++) {
    sum += wide[indexOf(at + vec2i(dx, 0), p.coarse)];
  }
  wideScratch[indexOf(at, p.coarse)] = (sum * 5958 + 32768) >> vec4u(16);
}

@compute @workgroup_size(8, 8)
fn wideVertical(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (any(at >= p.coarse)) { return; }
  var sum = vec4i(0);
  for (var dy = -5; dy <= 5; dy++) {
    sum += wideScratch[indexOf(at + vec2i(0, dy), p.coarse)];
  }
  wide[indexOf(at, p.coarse)] = (sum * 5958 + 32768) >> vec4u(16);
}

@compute @workgroup_size(8, 8)
fn softKnee(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (any(at >= p.coarse)) { return; }
  let index = indexOf(at, p.coarse);
  let blurred = wide[index];
  let scaled = (blurred.x * 160 * cap.scale + 2048) >> 12u;
  let glow = scaled * cap.knee / max(1, scaled + cap.knee);
  let hue = clamp(blurred.yz * 128 / max(1, blurred.x), vec2i(1), vec2i(255));
  wide[index] = vec4i(glow, select(vec2i(128), hue, blurred.x >= 8 && cap.colour != 0), 0);
}

fn blurCore(at: vec2i, vertical: bool, gain: i32) {
  if (any(at >= p.grid)) { return; }
  let radius = select(4, 8, p.kind == 1);
  let reciprocal = select(7282, 3855, p.kind == 1);
  var sum = 0;
  for (var offset = -radius; offset <= radius; offset++) {
    if (vertical) {
      sum += scratch[indexOf(at + vec2i(0, offset), p.grid)];
    } else {
      sum += core[indexOf(at + vec2i(offset, 0), p.grid)];
    }
  }
  let mean = (sum * reciprocal + 32768) >> 16u;
  let index = indexOf(at, p.grid);
  if (vertical) {
    core[index] = min(255, (mean * gain + 8) >> 4u);
  } else {
    scratch[index] = mean;
  }
}

@compute @workgroup_size(8, 8)
fn coreHorizontal(@builtin(global_invocation_id) id: vec3u) {
  blurCore(vec2i(id.xy), false, 16);
}

@compute @workgroup_size(8, 8)
fn coreVertical(@builtin(global_invocation_id) id: vec3u) {
  blurCore(vec2i(id.xy), true, 16);
}

@compute @workgroup_size(8, 8)
fn coreGain(@builtin(global_invocation_id) id: vec3u) {
  blurCore(vec2i(id.xy), true, select(p.gain, cap.coreGain, p.kind == 1));
}

fn up4(at: vec2i) -> vec4i {
  let cell = at / 4;
  let weight = at % 4;
  let top = wide[indexOf(cell, p.coarse)] * (4 - weight.x) +
            wide[indexOf(cell + vec2i(1, 0), p.coarse)] * weight.x;
  let bottom = wide[indexOf(cell + vec2i(0, 1), p.coarse)] * (4 - weight.x) +
               wide[indexOf(cell + 1, p.coarse)] * weight.x;
  return (top * (4 - weight.y) + bottom * weight.y + 8) >> vec4u(4);
}

@compute @workgroup_size(8, 8)
fn screenGlow(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (any(at >= p.grid)) { return; }
  let index = indexOf(at, p.grid);
  let value = core[index];
  let glow = up4(at);
  let screened = min(255, value + glow.x - ((value * glow.x + 128) >> 8u));
  core[index] = max(0, screened - cap.floor);
  scratch[index] = glow.y | (glow.z << 8u);
}

fn corners(at: vec2i) -> vec4i {
  return vec4i(core[indexOf(at, p.grid)], core[indexOf(at + vec2i(1, 0), p.grid)],
               core[indexOf(at + vec2i(0, 1), p.grid)], core[indexOf(at + 1, p.grid)]);
}

var<workgroup> counts: array<atomic<i32>, 13>;

@compute @workgroup_size(256)
fn writeFloor(@builtin(local_invocation_index) lane: u32) {
  var bins: array<i32, 13>;
  for (var index = i32(lane); index < p.grid.x * p.grid.y; index += 256) {
    let values = corners(vec2i(index % max(1, p.grid.x), index / max(1, p.grid.x)));
    let peak = max(max(values.x, values.y), max(values.z, values.w));
    if (peak > 0) { bins[min(12, (peak - 1) / 4)]++; }
  }
  for (var bin = 0; bin < 13; bin++) { atomicAdd(&counts[bin], bins[bin]); }
  workgroupBarrier();
  if (lane != 0u) { return; }
  var remaining = 0;
  for (var bin = 0; bin < 13; bin++) { remaining += atomicLoad(&counts[bin]); }
  for (var step = 0; step < 13; step++) {
    if (remaining * 32 <= p.budget) {
      cap.writeFloor = step * 4;
      return;
    }
    remaining -= atomicLoad(&counts[step]);
  }
  cap.colour = 0;
  cap.writeFloor = 48;
}

@compute @workgroup_size(8, 8)
fn lightLeak(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy);
  if (any(at >= p.grid)) { return; }
  var state = max(1u, p.seed) * 0x9E3779B1u;
  let count = 1 + i32((state >> 18u) & 1u);
  var field = 0;
  for (var index = 0; index < count; index++) {
    let edge = state & 3u;
    let horizontal = edge < 2u;
    let span = select(p.grid.y, p.grid.x, horizontal);
    let along = (i32((state >> 2u) & 255u) * (span - 1)) >> 8u;
    let offset = 4 + i32((state >> 19u) & 15u);
    let normal = 16 + i32((state >> 10u) & 7u) + index * 4;
    let tangent = 10 + i32((state >> 14u) & 7u) + index * 2;
    let peak = select(80 + i32((state >> 24u) & 31u), 126 + i32((state >> 24u) & 63u), index == 0);
    let spanAcross = select(p.grid.x, p.grid.y, horizontal);
    let across = select(-offset, spanAcross - 1 + offset, (edge & 1u) != 0u);
    let delta = (select(at.yx, at, horizontal) - vec2i(along, across)) * vec2i(tangent, normal);
    let radius = (delta.x * delta.x + delta.y * delta.y) >> 14u;
    if (radius < 256) {
      field += ((256 - radius) * (256 - radius) * peak + 32768) >> 16u;
    }
    state = state * 1664525u + 1013904223u;
  }
  core[indexOf(at, p.grid)] = min(255, (field * p.gain + 8) >> 4u);
}

fn offsets(chroma: vec2i) -> vec3i {
  let blue = chroma.x - 128;
  let red = chroma.y - 128;
  return (vec3i(359 * red, -88 * blue - 183 * red, 454 * blue) + 128) >> vec3u(8);
}

fn ceiling(chroma: vec2i) -> i32 {
  let delta = offsets(chroma);
  return min(248, 252 - max(delta.r, max(delta.g, delta.b)));
}

fn brighten(word: vec4i, glow: i32, cell: vec2i) -> vec4i {
  let room = max(vec2i(0), ceiling(word.zw) - word.xy);
  let lift = (room * (glow * p.gain) + 32768) >> vec2u(16);
  let delta = lift.x + lift.y;
  let light = word.xy + lift;
  if (cap.colour != 0 && delta > 0) {
    let packed = scratch[indexOf(cell, p.grid)];
    let hue = vec2i(packed & 255, packed >> 8u);
    let reciprocal = 65536 / (2 * ((light.x + light.y) >> 1u) + 2);
    let fraction = min(128, (delta * reciprocal) >> 8u);
    let chroma = word.zw + (((hue - word.zw) * fraction + 128) >> vec2u(8));
    if (max(light.x, light.y) <= ceiling(chroma)) { return vec4i(light, chroma); }
  }
  return vec4i(light, word.zw);
}

fn warm(word: vec4i, glow: i32) -> vec4i {
  let maximum = max(word.x, word.y);
  if (maximum >= 232) { return word; }
  let acceptance = min(255, ((232 - maximum) * 281 + 128) >> 8u);
  let weight = (glow * acceptance + 128) >> 8u;
  if (weight < select(1, 8, p.kind == 2)) { return word; }
  let lift = (weight * 80 + 128) >> 8u;
  let delta = vec4i(lift, lift, -((weight * 52 + 128) >> 8u), (weight * 84 + 128) >> 8u);
  return clamp(word + delta, vec4i(0), vec4i(255));
}

fn storePixel(at: vec2i, pixel: vec3i) {
  textureStore(outputImage, at, vec4f(vec3f(clamp(pixel, vec3i(0), vec3i(255))) / 255.0, 1.0));
}

@compute @workgroup_size(8, 8)
fn writePairs(@builtin(global_invocation_id) id: vec3u) {
  let at = vec2i(id.xy) * vec2i(2, 1);
  if (any(at >= p.size)) { return; }
  let next = at + vec2i(1, 0);
  let left = rgb(at);
  let right = rgb(next);
  let scaled = at * p.grid;
  let size = max(vec2i(1), p.size);
  let cell = scaled / size;
  let weight = (scaled % size) * 256 / size;
  var values = corners(cell);
  if (p.kind == 1) {
    let gain = select(p.fullGain, p.cappedGain, cap.scale < 256);
    values = (max(vec4i(0), values - cap.writeFloor) * gain + 128) >> vec4u(8);
  }
  let top = values.x * (256 - weight.x) + values.y * weight.x;
  let bottom = values.z * (256 - weight.x) + values.w * weight.x;
  let glow = (top * (256 - weight.y) + bottom * weight.y + 32768) >> 16u;
  var delta = vec3i(0);
  var lift = vec2i(0);
  if (glow > 0) {
    let before = pair(left, right);
    var after: vec4i;
    if (p.kind == 1) { after = brighten(before, glow, cell); }
    else { after = warm(before, glow); }
    delta = offsets(after.zw) - offsets(before.zw);
    lift = after.xy - before.xy;
  }
  storePixel(at, left + delta + lift.x);
  if (next.x < p.size.x) { storePixel(next, right + delta + lift.y); }
}
