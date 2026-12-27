var e=`// 颜色链：逐项对应 src/gxr_studio 里的 Python 实现（文件名:函数写在注释里），不另发明调整。
// 数值约定：链内颜色是 0..255 的浮点；Python 里落成 uint8 的地方，这里都做 floor(clamp(x)+0.5)。

struct P {
  gains: vec4f,     // render/tones.py channel_gains：R、G、B 乘数（无调整时为 1）
  flags: vec4f,     // x 调子表数量（0、1 或 3）；y 模式（0 配方、1 配方+显示类 LUT、2 Log LUT、3 相机 JPG、4 相机 JPG+显示类 LUT）；z apply_base 生效；w LUT 强度
  extra: vec4f,     // finish/pixels.py apply_extra：黑点、饱和度、自然饱和度、暗角
  dims: vec4f,      // 颜色层（未裁切、未拉直）宽、高、白点、是否把末三步留给空间处理
  bake: vec4f,      // render/chain.py ChromaBake：origin cb、origin cr、1/step、nx
  bake2: vec4f,     // ny
  lutA: vec4f,      // 输入空间 id、输出空间 id、边长 n、输入 range（1 = legal）
  lutDom0: vec4f,   // domain_min
  lutDom1: vec4f,   // domain_max
  lutRng: vec4f,    // range3 lo、hi；z 输出 range（1 = legal）
  inM0: vec4f, inM1: vec4f, inM2: vec4f,     // 进 LUT 前的 3×3 + 偏移
  outM0: vec4f, outM1: vec4f, outM2: vec4f,  // LUT 输出线性 → sRGB 线性
};
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> rec: array<f32>;   // pre(4096×3) | matrix(9) | offset(3) | input(30) | lookup(12) | gain(ny×nx×2)
@group(0) @binding(2) var<storage, read> tone: array<f32>;  // render/tones.py display_table（每通道 1021 点）
@group(0) @binding(3) var lut3: texture_3d<f32>;             // Log 类 LUT：.cube 3D 表，x=R、y=G、z=B
@group(0) @binding(4) var lut8: texture_3d<f32>;             // 显示类 LUT：256³ 精确表（服务器用 lut.photo._apply 逐个算好），rgba8unorm

const MAT_AT: u32 = 12288u;
const OFF_AT: u32 = 12297u;
const INPUT_AT = 12300u;
const LOOK_AT = 12330u;
const LOOK_OFF = 12339u;
const GAIN_AT: u32 = 12342u;

fn q8(v: vec3f) -> vec3f { return floor(clamp(v, vec3f(0.0), vec3f(255.0)) + 0.5); }

// render/tones.py apply_table
fn applyTable(v: vec3f) -> vec3f {
  var o: vec3f;
  for (var c = 0u; c < 3u; c++) {
    let pos = clamp(v[c], 0.0, 255.0) * 4.0;
    let i = min(u32(pos), 1019u);
    let at = select(0u, c * 1021u, p.flags.x > 1.5);
    let lo = tone[at + i];
    o[c] = lo + (tone[at + i + 1u] - lo) * (pos - f32(i));
  }
  return o;
}

// render/chain.py _chroma_chunk + quantize
// 注意：pair_color.wgsl 的 recipeChain2 在构建时由此函数生成，仅重命名 rec[ -> rec2[ 与 p.bake -> pp.bake。
fn recipeChain(codesIn: vec3f, gains: vec3f, useTable: bool) -> vec3f {
  let raw = codesIn * gains;
  let norm = raw / 4095.0;
  let basis = array<f32, 10>(1.0, norm.x, norm.y, norm.z,
    norm.x * norm.x, norm.y * norm.y, norm.z * norm.z,
    norm.x * norm.y, norm.x * norm.z, norm.y * norm.z);
  var mapped = raw;
  for (var c = 0u; c < 3u; c++) {
    var delta = 0.0;
    for (var j = 0u; j < 10u; j++) { delta += basis[j] * rec[INPUT_AT + j * 3u + c]; }
    mapped[c] += 4095.0 * delta;
  }
  let x = clamp(mapped, vec3f(0.0), vec3f(4095.0));
  var pc: vec3f;
  for (var c = 0u; c < 3u; c++) {
    let i = min(u32(x[c]), 4094u);
    let v0 = rec[i * 3u + c];
    pc[c] = v0 + (rec[(i + 1u) * 3u + c] - v0) * (x[c] - f32(i));
  }
  let y = rec[MAT_AT] * pc.x + rec[MAT_AT + 1u] * pc.y + rec[MAT_AT + 2u] * pc.z + rec[OFF_AT];
  let cb = rec[MAT_AT + 3u] * pc.x + rec[MAT_AT + 4u] * pc.y + rec[MAT_AT + 5u] * pc.z + rec[OFF_AT + 1u];
  let cr = rec[MAT_AT + 6u] * pc.x + rec[MAT_AT + 7u] * pc.y + rec[MAT_AT + 8u] * pc.z + rec[OFF_AT + 2u];
  let nx = i32(p.bake.w);
  let ny = i32(p.bake2.x);
  let lookCb = rec[LOOK_AT + 3u] * pc.x + rec[LOOK_AT + 4u] * pc.y + rec[LOOK_AT + 5u] * pc.z + rec[LOOK_OFF + 1u];
  let lookCr = rec[LOOK_AT + 6u] * pc.x + rec[LOOK_AT + 7u] * pc.y + rec[LOOK_AT + 8u] * pc.z + rec[LOOK_OFF + 2u];
  let u = (lookCb - p.bake.x) * p.bake.z;
  let v = (lookCr - p.bake.y) * p.bake.z;
  let iu = clamp(i32(clamp(u, -1e6, 1e6)), 0, nx - 2);   // numpy astype(int32)：向零取整，再夹
  let iv = clamp(i32(clamp(v, -1e6, 1e6)), 0, ny - 2);
  let fu = u - f32(iu);
  let fv = v - f32(iv);
  let at = u32(iv * nx + iu);
  let un = u32(nx);
  let a00 = vec2f(rec[GAIN_AT + at * 2u], rec[GAIN_AT + at * 2u + 1u]);
  let a01 = vec2f(rec[GAIN_AT + (at + 1u) * 2u], rec[GAIN_AT + (at + 1u) * 2u + 1u]);
  let a10 = vec2f(rec[GAIN_AT + (at + un) * 2u], rec[GAIN_AT + (at + un) * 2u + 1u]);
  let a11 = vec2f(rec[GAIN_AT + (at + un + 1u) * 2u], rec[GAIN_AT + (at + un + 1u) * 2u + 1u]);
  let gg = (a00 * (1.0 - fu) + a01 * fu) * (1.0 - fv) + (a10 * (1.0 - fu) + a11 * fu) * fv;
  let cbo = cb * gg.x - cr * gg.y;
  let cro = cb * gg.y + cr * gg.x;
  var rgb = clamp(vec3f(y + 1.402 * cro, y - 0.344136 * cbo - 0.714136 * cro, y + 1.772 * cbo), vec3f(0.0), vec3f(255.0));
  if (useTable) { rgb = applyTable(rgb); }
  return q8(rgb);
}

// lut/spaces.py encode / decode：srgb=0 rec709=1 gamma24=2 llog=3 linear=4 flog=5 flog2=6 vlog=7 slog3=8 applelog=9
fn log10f(x: f32) -> f32 { return log2(max(x, 1e-30)) * 0.30102999566398120; }
fn enc1(x: f32, s: u32) -> f32 {
  switch s {
    case 0u: { if (x <= 0.0031308) { return 12.92 * x; } return 1.055 * pow(max(x, 0.0), 1.0 / 2.4) - 0.055; }
    case 1u: { if (x < 0.018) { return 4.5 * x; } return 1.099 * pow(max(x, 0.0), 0.45) - 0.099; }
    case 2u: { return sign(x) * pow(abs(x), 1.0 / 2.4); }
    case 3u: { if (x <= 0.006) { return 8.0 * x + 0.09; } return 0.27 * log10f(1.3 * x + 0.0115) + 0.6; }
    case 5u: { if (x < 0.00089) { return 8.735631 * x + 0.092864; } return 0.344676 * log10f(0.555556 * x + 0.009468) + 0.790453; }
    case 6u: { if (x < 0.000889) { return 8.799461 * x + 0.092864; } return 0.245281 * log10f(5.555556 * x + 0.064829) + 0.384316; }
    case 7u: { if (x < 0.01) { return 5.6 * x + 0.125; } return 0.241514 * log10f(x + 0.00873) + 0.598206; }
    case 8u: { if (x < 0.01125) { return (95.0 + x * (171.2102946929 - 95.0) / 0.01125) / 1023.0; } return (420.0 + 261.5 * log10f((x + 0.01) / 0.19)) / 1023.0; }
    case 9u: { if (x >= 0.01) { return 0.08550479 * log2(max(x + 0.00964052, 1e-30)) + 0.69336945; } return 47.28711236 * pow(max(x + 0.05641088, 0.0), 2.0); }
    default: { return x; }
  }
}
fn dec1(x: f32, s: u32) -> f32 {
  switch s {
    case 0u: { if (x <= 0.04045) { return x / 12.92; } return pow(max((x + 0.055) / 1.055, 0.0), 2.4); }
    case 1u: { if (x < 0.081) { return x / 4.5; } return pow(max((x + 0.099) / 1.099, 0.0), 1.0 / 0.45); }
    case 2u: { return sign(x) * pow(abs(x), 2.4); }
    default: { return x; }
  }
}
fn enc3(v: vec3f, s: u32) -> vec3f { return vec3f(enc1(v.x, s), enc1(v.y, s), enc1(v.z, s)); }
fn dec3(v: vec3f, s: u32) -> vec3f { return vec3f(dec1(v.x, s), dec1(v.y, s), dec1(v.z, s)); }
fn mat3x(v: vec3f, a: vec4f, b: vec4f, c: vec4f) -> vec3f {
  return vec3f(dot(a.xyz, v) + a.w, dot(b.xyz, v) + b.w, dot(c.xyz, v) + c.w);
}

// lut/cube.py Cube.tetrahedral：小数部分从大到小（相等时通道序号小的在前）
fn lutAt(c: vec3i) -> vec3f { return textureLoad(lut3, c, 0).xyz; }
fn tetra(x: vec3f) -> vec3f {
  let n = i32(p.lutA.z);
  let pos = x * f32(n - 1);
  let base = min(vec3i(pos), vec3i(n - 2));
  let f = pos - vec3f(base);
  var o0 = 0; var o1 = 1; var o2 = 2;
  if (f[o1] > f[o0]) { let t = o0; o0 = o1; o1 = t; }
  if (f[o2] > f[o1]) { let t = o1; o1 = o2; o2 = t; }
  if (f[o1] > f[o0]) { let t = o0; o0 = o1; o1 = t; }
  var b = base;
  let v0 = lutAt(b);
  b[o0] += 1; let v1 = lutAt(b);
  b[o1] += 1; let v2 = lutAt(b);
  b[o2] += 1; let v3 = lutAt(b);
  return v0 + f[o0] * (v1 - v0) + f[o1] * (v2 - v1) + f[o2] * (v3 - v2);
}

// lut/spaces.py Target.render（+ lut/photo.py _apply 的量化在调用处）
fn lutRender(lin_in: vec3f) -> vec3f {
  var x = enc3(lin_in, u32(p.lutA.x));
  if (p.lutA.w > 0.5) { x = (64.0 + 876.0 * x) / 1023.0; }
  x = (x - p.lutDom0.xyz) / (p.lutDom1.xyz - p.lutDom0.xyz);
  x = (x - vec3f(p.lutRng.x)) / (p.lutRng.y - p.lutRng.x);
  var o = tetra(clamp(x, vec3f(0.0), vec3f(1.0)));
  if (p.lutRng.z > 0.5) { o = (1023.0 * o - 64.0) / 876.0; }
  let srgb = enc3(mat3x(dec3(o, u32(p.lutA.y)), p.outM0, p.outM1, p.outM2), 0u);
  return clamp(srgb, vec3f(0.0), vec3f(1.0)) * 255.0;
}

// finish/pixels.py _srgb_to_linear / apply_base（LUT 后和相机 JPG 上的调整）
fn srgbToLin(u: vec3f) -> vec3f {
  let x = u / 255.0;
  return select(pow((x + 0.055) / 1.055, vec3f(2.4)), x / 12.92, x <= vec3f(0.04045));
}
fn applyBase(u: vec3f) -> vec3f {
  let x = max(srgbToLin(u) * p.gains.xyz, vec3f(0.0));
  let e = select(1.055 * pow(x, vec3f(1.0 / 2.4)) - 0.055, x * 12.92, x <= vec3f(0.0031308));
  var o = floor(clamp(e * 255.0 + 0.5, vec3f(0.0), vec3f(255.0)));
  if (p.flags.x > 0.5) { o = floor(clamp(applyTable(o) + 0.5, vec3f(0.0), vec3f(255.0))); }
  return o;
}

// 黑点 → 白点 → 可选的空间处理 → 饱和度 → 自然饱和度 → 暗角，每步落成 uint8
fn applyExtra(u0: vec3f, pix: vec2f, wh: vec2f) -> vec3f {
  var u = u0;
  let bp = p.extra.x;
  if (bp != 0.0) {
    var y = u / 255.0;
    let k = abs(bp) / 100.0 * 0.35;
    if (bp > 0.0) { y = clamp((y - k) / max(1e-4, 1.0 - k), vec3f(0.0), vec3f(1.0)); } else { y = y * (1.0 - k) + k; }
    u = floor(clamp(y * 255.0 + 0.5, vec3f(0.0), vec3f(255.0)));
  }
  let wh_amt = p.dims.z;
  if (wh_amt != 0.0) {
    let y = u / 255.0;
    let s = wh_amt / 100.0 * 0.35;
    u = floor(clamp(clamp(y + s * y * y, vec3f(0.0), vec3f(1.0)) * 255.0 + 0.5, vec3f(0.0), vec3f(255.0)));
  }
  if (p.dims.w > 0.5) { return u; }
  if (p.extra.y != 0.0) {
    let gray = u.x * 0.2126 + u.y * 0.7152 + u.z * 0.0722;
    u = floor(clamp(gray + (u - gray) * (1.0 + p.extra.y / 100.0) + 0.5, vec3f(0.0), vec3f(255.0)));
  }
  if (p.extra.z != 0.0) {
    let gray = u.x * 0.2126 + u.y * 0.7152 + u.z * 0.0722;
    let dull = 1.0 - clamp((max(u.x, max(u.y, u.z)) - min(u.x, min(u.y, u.z))) / 255.0, 0.0, 1.0);
    u = floor(clamp(gray + (u - gray) * (1.0 + p.extra.z / 100.0 * dull) + 0.5, vec3f(0.0), vec3f(255.0)));
  }
  if (p.extra.w != 0.0) {
    let hx = max((wh.x - 1.0) / 2.0, 1.0);
    let hy = max((wh.y - 1.0) / 2.0, 1.0);
    let r = clamp(length(vec2f((pix.x - (wh.x - 1.0) / 2.0) / hx, (pix.y - (wh.y - 1.0) / 2.0) / hy)), 0.0, 1.0);
    let g = 1.0 + p.extra.w / 100.0 * 0.65 * (r * r * (3.0 - 2.0 * r));
    u = floor(clamp(u * g + 0.5, vec3f(0.0), vec3f(255.0)));
  }
  return u;
}

// 一个像素的整条颜色链。codes：白平衡码值（RAW 模式）；jpg：相机 JPG 的 0..255 整数（JPG 模式）
fn colorChain(codes: vec3f, jpg: vec3f, pix: vec2f) -> vec3f {
  let mode = u32(p.flags.y);
  var u: vec3f;
  if (mode == 0u) {
    u = recipeChain(codes, p.gains.xyz, p.flags.x > 0.5);
  } else if (mode == 3u) {
    u = jpg;
    if (p.flags.z > 0.5) { u = applyBase(u); }
  } else {
    var base: vec3f;
    var looked: vec3f;
    if (mode == 2u) {
      base = q8(enc3(clamp(codes / 4095.0, vec3f(0.0), vec3f(1.0)), 0u) * 255.0);
      looked = lutRender(mat3x(min(codes, vec3f(4095.0)), p.inM0, p.inM1, p.inM2));  // 封顶 4095 → 场景 XYZ → LUT 输入色域
    } else {
      // 显示类：底图是 8 位，查精确表（与 _apply 逐像素相同，包括取整平局）
      // 用分支而非 select，避免 JPG + 显示 LUT（mode 4）在没有配方数据时无条件求值 recipeChain
      if (mode == 4u) {
        base = jpg;
      } else {
        base = recipeChain(codes, vec3f(1.0), false);
      }
      looked = floor(textureLoad(lut8, vec3i(base), 0).xyz * 255.0 + 0.5);
    }
    u = q8(mix(base, looked, p.flags.w));
    if (p.flags.z > 0.5) { u = applyBase(u); }
  }
  return applyExtra(u, pix, p.dims.xy);
}
`;function t(e,t){let n=t==null||!(t>0)?null:t,r=n==null?e.cap_max:Math.log2(n),i=e.cap_max-e.cap_min;return i>0?Math.min(1,Math.max(0,(r-e.cap_min)/i)):+(r>=e.cap_max)}function n(e){let t=Math.abs(e),n=t<=.04045?t/12.92:((t+.055)/1.055)**2.4;return e<0?-n:n}function r(e){let t=e&32768?-1:1,n=(e&31744)>>10,r=e&1023;return n===0?t*2**-14*(r/1024):n===31?r===0?t*(1/0):NaN:t*2**(n-15)*(1+r/1024)}function i(e,t,n,r,i,a,o,s,c){let l=Math.max(n/e,r/t),u=l,d=(e-n/l)/2,f=(t-r/u)/2;if(c!==null){let i=Math.min(e,t*c),a=i/c;l=n/i,u=r/a,d=(e-i)/2,f=(t-a)/2}return new Float32Array([l,d,f,i,n,r,u,0,a+.5,o-.5,+!!s.shadow,+!!s.highlight])}var a=class{device;module;pipe;uniform;sampler;gain=null;dummy;meta=null;headroom=null;constructor(e){this.device=e,this.module=e.createShaderModule({code:`// HDR 显示遍。只在 setOutput({hdr:true}) 之后使用。SDR 的 present.wgsl 不走这里。
// 成片纹理仍是 8 位 sRGB 码值。这里先解成线性，再按 ISO 21496-1 / Ultra HDR 乘增益：
//   shaped = pow(G, 1/gamma)
//   log2Gain = mix(gainMin, gainMax, shaped)
//   factor = exp2(log2Gain * weight)
//   hdr = (linear + offsetSdr) * factor - offsetHdr
// weight 由 CPU 用显示 headroom（没有就用 cap_max）算好。
// 画布是 rgba16float + colorSpace 'srgb'：合成器把写进去的值当扩展 sRGB（sRGB 传递函数，延伸到 1 以上）解码，
// 和 SDR 画布一样。所以输出前再按 sRGB 编码回去：增益为 1 的地方和 SDR 预览一模一样，编码值 1.0 仍是 SDR 白，
// 大于 1 的是更亮的高光。舞台灰和溢出提示的颜色也直接写 SDR 的码值。
struct V {
  map: vec4f,
  size: vec4f,
  clip: vec4f,
  gain: vec4f, // gainMin, gainMax, 1/gamma, weight
  off: vec4f,  // offsetSdr, offsetHdr
};
@group(0) @binding(0) var<uniform> v: V;
@group(0) @binding(1) var finalTex: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
@group(0) @binding(3) var gainTex: texture_2d<f32>;

fn srgb_eotf(c: f32) -> f32 {
  if (c <= 0.04045) { return c / 12.92; }
  return pow((c + 0.055) / 1.055, 2.4);
}

fn srgb_oetf(l: f32) -> f32 {
  if (l <= 0.0031308) { return l * 12.92; }
  return 1.055 * pow(l, 1.0 / 2.4) - 0.055;
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let sc = vec2f(v.map.x, v.size.z);
  let s = max(sc.x, sc.y);
  let q = (pos.xy - v.map.yz) * sc;
  if (q.x < 0.0 || q.y < 0.0 || q.x > v.size.x || q.y > v.size.y) {
    return vec4f(vec3f(v.map.w), 1.0);
  }
  let inv = 1.0 / v.size.xy;
  var c: vec3f;
  if (s > 1.25) {
    let d = sc * 0.25;
    c = (textureSampleLevel(finalTex, smp, (q + vec2f(-d.x, -d.y)) * inv, 0.0).xyz
       + textureSampleLevel(finalTex, smp, (q + vec2f(d.x, -d.y)) * inv, 0.0).xyz
       + textureSampleLevel(finalTex, smp, (q + vec2f(-d.x, d.y)) * inv, 0.0).xyz
       + textureSampleLevel(finalTex, smp, (q + d) * inv, 0.0).xyz) * 0.25;
  } else {
    c = textureSampleLevel(finalTex, smp, q * inv, 0.0).xyz;
  }
  let code = c * 255.0;
  if (v.clip.z > 0.5 && max(code.x, max(code.y, code.z)) < v.clip.x) { return vec4f(40.0 / 255.0, 110.0 / 255.0, 1.0, 1.0); }
  if (v.clip.w > 0.5 && min(code.x, min(code.y, code.z)) > v.clip.y) { return vec4f(1.0, 50.0 / 255.0, 40.0 / 255.0, 1.0); }
  let uv = q * inv;
  let g = textureSampleLevel(gainTex, smp, uv, 0.0).r;
  let shaped = pow(max(g, 0.0), v.gain.z);
  let log2_gain = mix(v.gain.x, v.gain.y, shaped);
  let factor = exp2(log2_gain * v.gain.w);
  let lin = vec3f(srgb_eotf(c.x), srgb_eotf(c.y), srgb_eotf(c.z));
  let hdr = max((lin + v.off.x) * factor - v.off.y, vec3f(0.0));
  return vec4f(srgb_oetf(hdr.x), srgb_oetf(hdr.y), srgb_oetf(hdr.z), 1.0);
}
`}),this.pipe=e.createRenderPipeline({layout:`auto`,vertex:{module:this.module,entryPoint:`vs`},fragment:{module:this.module,entryPoint:`fs`,targets:[{format:`rgba16float`}]}}),this.uniform=e.createBuffer({size:80,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),this.sampler=e.createSampler({magFilter:`linear`,minFilter:`linear`}),this.dummy=e.createTexture({size:[1,1],format:`r8unorm`,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST})}get active(){return this.gain!==null&&this.meta!==null}get textureCount(){return+!!this.gain}set(e){if(this.gain?.destroy(),this.gain=null,this.meta=null,this.headroom=null,!e.hdr||e.gain.width<1||e.gain.height<1||e.gain.codes.length<e.gain.width*e.gain.height)return;let t=this.device.createTexture({size:[e.gain.width,e.gain.height],format:`r8unorm`,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST}),n=Math.ceil(e.gain.width/256)*256,r=new Uint8Array(n*e.gain.height);for(let t=0;t<e.gain.height;t++)r.set(e.gain.codes.subarray(t*e.gain.width,(t+1)*e.gain.width),t*n);this.device.queue.writeTexture({texture:t},r,{bytesPerRow:n,rowsPerImage:e.gain.height},[e.gain.width,e.gain.height]),this.gain=t,this.meta=e.meta,this.headroom=e.headroom??null}release(){this.set({hdr:!1})}destroy(){this.release(),this.dummy.destroy(),this.uniform.destroy()}present(e,t,n,r){this.writeUniform(n);let i=e.beginRenderPass({colorAttachments:[{view:t,loadOp:`clear`,storeOp:`store`,clearValue:[0,0,0,1]}]});i.setPipeline(this.pipe),i.setBindGroup(0,this.device.createBindGroup({layout:this.pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.uniform}},{binding:1,resource:r.createView()},{binding:2,resource:this.sampler},{binding:3,resource:(this.gain??this.dummy).createView()}]})),i.draw(3),i.end()}writeUniform(e){let n=this.meta,r=n&&n.gamma!==0?1/n.gamma:1,i=n?t(n,this.headroom):0,a=new Float32Array([n?.gain_min??0,n?.gain_max??0,r,i,n?.offset_sdr??0,n?.offset_hdr??0,0,0]),o=/* @__PURE__ */ new Float32Array(20);o.set(e,0),o.set(a,12),this.device.queue.writeBuffer(this.uniform,0,o)}},o=`// 半格一对的第一遍：两张传感器坐标半格条带纹理（tex1/tex2）按共享方向和接缝位置实时合成到转正后的颜色层。
// 与 common.wgsl 拼接后使用；单张照片仍走 color.wgsl，不受影响。
struct PairP {
  geo: vec4f,   // sensor_w (w2), sensor_h (h2), half_w, right_x0
  cfg: vec4f,   // orientation (1/3/6/8), first_left (1 = left, 0 = right), sameBake (1 = 共用 rec, 0 = rec2), 0
  bake: vec4f,  // 第二半烘焙表：origin cb, origin cr, 1/step, nx
  bake2: vec4f, // 第二半烘焙表：ny, 0, 0, 0
  inM0: vec4f,  // 第二半 Log LUT 进表 3×3 + 偏移
  inM1: vec4f,
  inM2: vec4f,
};
@group(1) @binding(0) var<uniform> pp: PairP;
@group(1) @binding(1) var tex1: texture_2d<f32>;
@group(1) @binding(2) var tex2: texture_2d<f32>;
@group(1) @binding(3) var<storage, read> rec2: array<f32>;

// recipeChain2 由 pair_wgsl.ts 从 common.wgsl 的 recipeChain 自动派生（仅重命名 rec→rec2、p.bake→pp.bake），不手工抄一份

fn recipeChain2(codesIn: vec3f, gains: vec3f, useTable: bool) -> vec3f {
  let raw = codesIn * gains;
  let norm = raw / 4095.0;
  let basis = array<f32, 10>(1.0, norm.x, norm.y, norm.z,
    norm.x * norm.x, norm.y * norm.y, norm.z * norm.z,
    norm.x * norm.y, norm.x * norm.z, norm.y * norm.z);
  var mapped = raw;
  for (var c = 0u; c < 3u; c++) {
    var delta = 0.0;
    for (var j = 0u; j < 10u; j++) { delta += basis[j] * rec2[INPUT_AT + j * 3u + c]; }
    mapped[c] += 4095.0 * delta;
  }
  let x = clamp(mapped, vec3f(0.0), vec3f(4095.0));
  var pc: vec3f;
  for (var c = 0u; c < 3u; c++) {
    let i = min(u32(x[c]), 4094u);
    let v0 = rec2[i * 3u + c];
    pc[c] = v0 + (rec2[(i + 1u) * 3u + c] - v0) * (x[c] - f32(i));
  }
  let y = rec2[MAT_AT] * pc.x + rec2[MAT_AT + 1u] * pc.y + rec2[MAT_AT + 2u] * pc.z + rec2[OFF_AT];
  let cb = rec2[MAT_AT + 3u] * pc.x + rec2[MAT_AT + 4u] * pc.y + rec2[MAT_AT + 5u] * pc.z + rec2[OFF_AT + 1u];
  let cr = rec2[MAT_AT + 6u] * pc.x + rec2[MAT_AT + 7u] * pc.y + rec2[MAT_AT + 8u] * pc.z + rec2[OFF_AT + 2u];
  let nx = i32(pp.bake.w);
  let ny = i32(pp.bake2.x);
  let lookCb = rec2[LOOK_AT + 3u] * pc.x + rec2[LOOK_AT + 4u] * pc.y + rec2[LOOK_AT + 5u] * pc.z + rec2[LOOK_OFF + 1u];
  let lookCr = rec2[LOOK_AT + 6u] * pc.x + rec2[LOOK_AT + 7u] * pc.y + rec2[LOOK_AT + 8u] * pc.z + rec2[LOOK_OFF + 2u];
  let u = (lookCb - pp.bake.x) * pp.bake.z;
  let v = (lookCr - pp.bake.y) * pp.bake.z;
  let iu = clamp(i32(clamp(u, -1e6, 1e6)), 0, nx - 2);   // numpy astype(int32)：向零取整，再夹
  let iv = clamp(i32(clamp(v, -1e6, 1e6)), 0, ny - 2);
  let fu = u - f32(iu);
  let fv = v - f32(iv);
  let at = u32(iv * nx + iu);
  let un = u32(nx);
  let a00 = vec2f(rec2[GAIN_AT + at * 2u], rec2[GAIN_AT + at * 2u + 1u]);
  let a01 = vec2f(rec2[GAIN_AT + (at + 1u) * 2u], rec2[GAIN_AT + (at + 1u) * 2u + 1u]);
  let a10 = vec2f(rec2[GAIN_AT + (at + un) * 2u], rec2[GAIN_AT + (at + un) * 2u + 1u]);
  let a11 = vec2f(rec2[GAIN_AT + (at + un + 1u) * 2u], rec2[GAIN_AT + (at + un + 1u) * 2u + 1u]);
  let gg = (a00 * (1.0 - fu) + a01 * fu) * (1.0 - fv) + (a10 * (1.0 - fu) + a11 * fu) * fv;
  let cbo = cb * gg.x - cr * gg.y;
  let cro = cb * gg.y + cr * gg.x;
  var rgb = clamp(vec3f(y + 1.402 * cro, y - 0.344136 * cbo - 0.714136 * cro, y + 1.772 * cbo), vec3f(0.0), vec3f(255.0));
  if (useTable) { rgb = applyTable(rgb); }
  return q8(rgb);
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let pix = vec2i(pos.xy);
  let j = u32(pix.x);
  let i = u32(pix.y);
  let w2 = u32(pp.geo.x);
  let h2 = u32(pp.geo.y);
  let ori = u32(pp.cfg.x);
  var rr = i;
  var cc = j;
  switch ori {
    case 3u: { rr = h2 - 1u - i; cc = w2 - 1u - j; }
    case 6u: { rr = h2 - 1u - j; cc = i; }
    case 8u: { rr = j; cc = w2 - 1u - i; }
    default: {}
  }
  let halfW = u32(pp.geo.z);
  let rightX0 = u32(pp.geo.w);
  let firstLeft = pp.cfg.y > 0.5;
  var isSeam = true;
  var useSecond = false;
  var lx = 0u;
  if (cc < halfW) {
    isSeam = false;
    useSecond = !firstLeft;
    lx = cc;
  } else if (cc >= rightX0) {
    isSeam = false;
    useSecond = firstLeft;
    lx = cc - rightX0;
  }
  let mode = u32(p.flags.y);
  let sameBake = pp.cfg.z > 0.5;
  var u = vec3f(0.0);
  if (mode == 0u) {
    if (!isSeam) {
      var codes: vec3f;
      if (!useSecond) {
        codes = textureLoad(tex1, vec2i(i32(lx), i32(rr)), 0).xyz;
      } else {
        codes = textureLoad(tex2, vec2i(i32(lx), i32(rr)), 0).xyz;
      }
      if (!useSecond || sameBake) {
        u = recipeChain(codes, p.gains.xyz, p.flags.x > 0.5);
      } else {
        u = recipeChain2(codes, p.gains.xyz, p.flags.x > 0.5);
      }
    }
  } else if (mode == 1u) {
    var base = vec3f(0.0);
    if (!isSeam) {
      var codes: vec3f;
      if (!useSecond) {
        codes = textureLoad(tex1, vec2i(i32(lx), i32(rr)), 0).xyz;
      } else {
        codes = textureLoad(tex2, vec2i(i32(lx), i32(rr)), 0).xyz;
      }
      if (!useSecond || sameBake) {
        base = recipeChain(codes, vec3f(1.0), false);
      } else {
        base = recipeChain2(codes, vec3f(1.0), false);
      }
    }
    let looked = floor(textureLoad(lut8, vec3i(base), 0).xyz * 255.0 + 0.5);
    u = q8(mix(base, looked, p.flags.w));
    if (p.flags.z > 0.5) { u = applyBase(u); }
  } else {
    if (!isSeam) {
      var codes: vec3f;
      var linIn: vec3f;
      if (!useSecond) {
        codes = textureLoad(tex1, vec2i(i32(lx), i32(rr)), 0).xyz;
        linIn = mat3x(min(codes, vec3f(4095.0)), p.inM0, p.inM1, p.inM2);
      } else {
        codes = textureLoad(tex2, vec2i(i32(lx), i32(rr)), 0).xyz;
        linIn = mat3x(min(codes, vec3f(4095.0)), pp.inM0, pp.inM1, pp.inM2);
      }
      let base = q8(enc3(clamp(codes / 4095.0, vec3f(0.0), vec3f(1.0)), 0u) * 255.0);
      let looked = lutRender(linIn);
      u = q8(mix(base, looked, p.flags.w));
    }
    if (p.flags.z > 0.5) { u = applyBase(u); }
  }
  return vec4f(applyExtra(u, vec2f(pix), p.dims.xy) / 255.0, 1.0);
}
`;function s(e){let t=e.match(/fn recipeChain\([^)]*\)\s*->\s*vec3f\s*\{[\s\S]*?\n\}/);if(!t)throw Error(`common.wgsl: recipeChain function not found`);let n=t[0],r=n.replace(`fn recipeChain(`,`fn recipeChain2(`);if(r===n)throw Error(`recipeChain2: function name rename failed`);n=r;let i=n.replaceAll(`rec[`,`rec2[`);if(i===n)throw Error(`recipeChain2: rec[ rename failed`);n=i;let a=n.replaceAll(`p.bake`,`pp.bake`);if(a===n)throw Error(`recipeChain2: p.bake rename failed`);return a}function c(e,t){if(t.includes(`fn recipeChain2(`))return t;let n=s(e),r=t.indexOf(`@vertex fn vs(`);if(r<0)throw Error(`pair_color.wgsl: @vertex fn vs not found`);return`${t.slice(0,r)}${n}\n\n${t.slice(r)}`}var l=28;function u(e,t){let n=e.createShaderModule({code:t+c(t,o)});return{module:n,pipeline:e.createRenderPipeline({layout:`auto`,vertex:{module:n,entryPoint:`vs`},fragment:{module:n,entryPoint:`fs`,targets:[{format:`rgba8unorm`}]}}),uniform:e.createBuffer({size:112,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})}}function d(e,t){let n=t.orientation>=5,r=n?t.window.height:t.window.width,i=n?t.window.width:t.window.height;if(e){if(e.maxTextureDimension2D&&(r>e.maxTextureDimension2D||i>e.maxTextureDimension2D))throw Error(`pair_exceeds_texture_limit`);for(let n of t.sources){let t=n.layout,r=t.strips.reduce((e,[,t])=>e+t,0),i=Math.ceil(r/4)*4,a=Math.floor(t.crop[3]/2),o=Math.floor(t.crop[2]/2),s=t.orientation>=5?o:a,c=t.orientation>=5?a:o;if(e.maxStorageBufferBindingSize&&i>e.maxStorageBufferBindingSize)throw Error(`raw_exceeds_storage_limit`);if(e.maxBufferSize&&i>e.maxBufferSize)throw Error(`raw_exceeds_buffer_limit`);if(e.maxTextureDimension2D&&(s>e.maxTextureDimension2D||c>e.maxTextureDimension2D))throw Error(`raw_exceeds_texture_limit`)}}return{outW:r,outH:i}}async function f(e,t,n,r,i,a){let{outW:o,outH:s}=d(e,r),c=await t(r.sources[0].layout,i),l;try{l=await t(r.sources[1].layout,a)}catch(e){throw c.tex.destroy(),e}if(c.w!==r.window.half_w||c.h!==r.window.height||l.w!==r.window.half_w||l.h!==r.window.height)throw c.tex.destroy(),l.tex.destroy(),Error(`pair_strip_size_mismatch`);return{key:n,kind:`pair-raw`,tex:c.tex,tex2:l.tex,w:o,h:s,bytes:(c.w*c.h+l.w*l.h)*16,scene:r.sources[0].scene,sceneGr4:r.sources[0].scene_gr4??null,scene2:r.sources[1].scene,scene2Gr4:r.sources[1].scene_gr4??null,pair:{sensorW:r.window.width,sensorH:r.window.height,halfW:r.window.half_w,rightX0:r.window.right_x0,orientation:r.orientation,firstLeft:r.first_half===`left`}}}function p(e,t){return e.map(e=>[0,1,2].map(n=>e[0]*t[0][n]+e[1]*t[1][n]+e[2]*t[2][n]))}function m(e,t,n,r,i,a){let o=n.pair,s=new Float32Array(l);if(s.set([o.sensorW,o.sensorH,o.halfW,o.rightX0],0),s.set([o.orientation,+!!o.firstLeft,+!!a,0],4),r&&(s.set([r.meta.origin[0],r.meta.origin[1],1/r.meta.step,r.meta.nx],8),s.set([r.meta.ny,0,0,0],12)),i&&!i.meta.table8){let e=i.meta,t=[[0,0,0],[0,0,0],[0,0,0]],r=[0,0,0];if(n.scene2){t=p(e.xyz_to_input,n.scene2.A);let i=n.scene2.b;r=e.xyz_to_input.map(e=>e[0]*i[0]+e[1]*i[1]+e[2]*i[2])}for(let e=0;e<3;e++)s.set([...t[e],r[e]],16+e*4)}e.queue.writeBuffer(t,0,s)}function h(e,t,n,r,i){if(!n.tex2||!n.pair)return!1;let{mode:a,lut:o}=e.lutState(r),s=a===0||a===1,c=r.recipe?e.bakes.get(r.recipe)??null:null,l=r.recipe2?e.bakes.get(r.recipe2)??null:null;if(s&&(!c||!l)||r.lut&&!o||a===2&&(!n.scene||!n.scene2))return!1;e.writeMainUniform(c,o,a);let u=r.lutGr4Bridge&&n.scene2Gr4?n.scene2Gr4:n.scene2;m(e.device,e.pairUniform,{pair:n.pair,scene2:u},l,o,c!==null&&c===l);let d=e.device,f=c??e.bakes.values().next().value,p=f?f.buf:e.toneBuf,h=(l??f)?.buf??e.toneBuf,g=d.createBindGroup({layout:e.pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:e.uniform}},{binding:1,resource:{buffer:p}},{binding:2,resource:{buffer:e.toneBuf}},{binding:3,resource:(o&&!o.meta.table8?o.tex:e.dummyLut).createView({dimension:`3d`})},{binding:4,resource:(o&&o.meta.table8?o.tex:e.dummyLut8).createView({dimension:`3d`})}]}),_=d.createBindGroup({layout:e.pipeline.getBindGroupLayout(1),entries:[{binding:0,resource:{buffer:e.pairUniform}},{binding:1,resource:n.tex.createView()},{binding:2,resource:n.tex2.createView()},{binding:3,resource:{buffer:h}}]}),v=t.beginRenderPass({colorAttachments:[{view:i.createView(),loadOp:`clear`,storeOp:`store`,clearValue:[0,0,0,1]}]});return v.setPipeline(e.pipeline),v.setBindGroup(0,g),v.setBindGroup(1,_),v.draw(3),v.end(),!0}var g=`struct ReduceUniform { samples: u32, warnShare: f32, pad0: u32, pad1: u32, }; struct HistMeta { samples: u32, crushed: u32, blown: u32, shadowWarn: u32, highlightWarn: u32, shadowShare: f32, highlightShare: f32, peak: f32, meanLuma: f32, pad0: f32, pad1: f32, pad2: f32, }; @group(0) @binding(0) var<uniform> cfg: ReduceUniform; @group(0) @binding(1) var<storage, read> total: array<u32, 1026>; @group(0) @binding(2) var<storage, read_write> vis: array<f32, 1024>; @group(0) @binding(3) var<storage, read_write> hmeta: HistMeta; var<workgroup> sm: array<f32, 1024>; var<workgroup> wkMax: array<f32, 256>; var<workgroup> wkSum: array<f32, 256>; @compute @workgroup_size(256) fn main(@builtin(local_invocation_index) li: u32) { var localMax = 0.0; for (var ch = 0u; ch < 4u; ch++) { let base = ch * 256u; var val: f32; if (li == 0u || li == 255u) { val = f32(total[base + li]); } else { val = (f32(total[base + li - 1u]) + 2.0 * f32(total[base + li]) + f32(total[base + li + 1u])) * 0.25; localMax = max(localMax, val); } sm[base + li] = val; } wkMax[li] = localMax; wkSum[li] = f32(li) * f32(total[768u + li]); workgroupBarrier(); for (var stride = 128u; stride > 0u; stride >>= 1u) { if (li < stride) { wkMax[li] = max(wkMax[li], wkMax[li + stride]); wkSum[li] += wkSum[li + stride]; } workgroupBarrier(); } let peak = max(1.0, wkMax[0]); let invPeak = 1.0 / peak; for (var ch = 0u; ch < 4u; ch++) { let base = ch * 256u; vis[base + li] = min(1.0, sqrt(sm[base + li] * invPeak)); } if (li == 0u) { let crushed = total[1024u]; let blown = total[1025u]; let invN = select(0.0, 1.0 / f32(cfg.samples), cfg.samples > 0u); let shShare = f32(crushed) * invN; let hiShare = f32(blown) * invN; hmeta.samples = cfg.samples; hmeta.crushed = crushed; hmeta.blown = blown; hmeta.shadowShare = shShare; hmeta.highlightShare = hiShare; hmeta.shadowWarn = select(0u, 1u, shShare >= cfg.warnShare); hmeta.highlightWarn = select(0u, 1u, hiShare >= cfg.warnShare); hmeta.peak = peak; hmeta.meanLuma = wkSum[0] * invN; hmeta.pad0 = 0.0; hmeta.pad1 = 0.0; hmeta.pad2 = 0.0; } }`,_=`struct DrawUniform { size: vec4f, }; struct HistMeta { samples: u32, crushed: u32, blown: u32, shadowWarn: u32, highlightWarn: u32, shadowShare: f32, highlightShare: f32, peak: f32, meanLuma: f32, pad0: f32, pad1: f32, pad2: f32, }; @group(0) @binding(0) var<uniform> u: DrawUniform; @group(0) @binding(1) var<storage, read> vis: array<f32, 1024>; @group(0) @binding(2) var<storage, read> hmeta: HistMeta; @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(xy * 2.0 - 1.0, 0.0, 1.0); } fn sampleCurve(ch: u32, xNorm: f32) -> f32 { let f = clamp(xNorm * 256.0 - 0.5, 0.0, 255.0); let i0 = u32(floor(f)); let i1 = min(255u, i0 + 1u); let t = f - f32(i0); return mix(vis[ch * 256u + i0], vis[ch * 256u + i1], t); } fn segDist(p: vec2f, a: vec2f, b: vec2f) -> f32 { let pa = p - a; let ba = b - a; let h = clamp(dot(pa, ba) / max(1e-6, dot(ba, ba)), 0.0, 1.0); return length(pa - ba * h); } @fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f { let w = max(1.0, u.size.x); let h = max(1.0, u.size.y); let dpr = max(1.0, u.size.z); let topPad = u.size.w * dpr; let usableH = max(1.0, h - topPad); let xNorm = pos.x / w; let yFromBot = h - pos.y; var col = vec3f(0x16 / 255.0); let gHalf = max(0.5, dpr * 0.3); for (var gi = 1; gi <= 3; gi++) { let gx = f32(gi) * 0.25 * w; if (abs(pos.x - gx) <= gHalf) { col = mix(col, vec3f(1.0), 0.07); } } if (hmeta.samples > 0u) { let hR = sampleCurve(0u, xNorm) * usableH; let hG = sampleCurve(1u, xNorm) * usableH; let hB = sampleCurve(2u, xNorm) * usableH; let hY = sampleCurve(3u, xNorm) * usableH; let covR = clamp(hR - yFromBot + 0.5, 0.0, 1.0); let covG = clamp(hG - yFromBot + 0.5, 0.0, 1.0); let covB = clamp(hB - yFromBot + 0.5, 0.0, 1.0); let covY = clamp(hY - yFromBot + 0.5, 0.0, 1.0); let alpha = 0.62; let aR = alpha * covR; let aG = alpha * covG; let aB = alpha * covB; let fgRgb = min( vec3f(1.0), vec3f(255.0, 72.0, 72.0) / 255.0 * aR + vec3f(64.0, 214.0, 96.0) / 255.0 * aG + vec3f(72.0, 120.0, 255.0) / 255.0 * aB, ); let fgAlpha = min(1.0, aR + aG + aB); col = fgRgb + col * (1.0 - fgAlpha); col = mix(col, vec3f(1.0), 0.08 * covY); let stepPx = max(1.0, dpr * 1.25); let xL = max(0.0, pos.x - stepPx) / w; let xR = min(1.0, pos.x + stepPx) / w; let p0 = vec2f(xL * w, h - sampleCurve(3u, xL) * usableH); let p1 = vec2f(pos.x, h - hY); let p2 = vec2f(xR * w, h - sampleCurve(3u, xR) * usableH); let distY = min(segDist(pos.xy, p0, p1), segDist(pos.xy, p1, p2)); let strokeW = max(1.0, dpr * 1.1) * 0.5; let strokeCov = 1.0 - smoothstep(strokeW - 0.5, strokeW + 0.55, distY); col = mix(col, vec3f(236.0 / 255.0), strokeCov * 0.9); if (hmeta.shadowWarn != 0u && pos.x < 1.5 * dpr) { col = mix(col, vec3f(40.0, 110.0, 255.0) / 255.0, 0.65); } if (hmeta.highlightWarn != 0u && pos.x > w - 1.5 * dpr) { col = mix(col, vec3f(255.0, 50.0, 40.0) / 255.0, 0.65); } } return vec4f(col, 1.0); }`,v=`struct P { grid: vec4u, info: vec4u, }; @group(0) @binding(0) var<uniform> u: P; @group(0) @binding(1) var src: texture_2d<f32>; @group(0) @binding(2) var<storage, read_write> bins: array<atomic<u32>, 131072>; const PLANE: u32 = 32768u; @compute @workgroup_size(16, 16) fn main( @builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wg: vec3u, ) { let stride = u.info.x; let xCols = clamp(u.info.y, 1u, 256u); let i = wg.x * 16u + lid.x; let j = wg.y * 16u + lid.y; if (i >= u.grid.z || j >= u.grid.w) { return; } let px = u.grid.x + i * stride; let py = u.grid.y + j * stride; let rgb = clamp(textureLoad(src, vec2i(vec2u(px, py)), 0).xyz, vec3f(0.0), vec3f(1.0)); let c = vec3u(round(rgb * 255.0)); let y8 = min(255u, (2126u * c.x + 7152u * c.y + 722u * c.z + 5000u) / 10000u); let xBin = min(xCols - 1u, (i * xCols) / max(1u, u.grid.z)); atomicAdd(&bins[0u * PLANE + (c.x >> 1u) * 256u + xBin], 1u); atomicAdd(&bins[1u * PLANE + (c.y >> 1u) * 256u + xBin], 1u); atomicAdd(&bins[2u * PLANE + (c.z >> 1u) * 256u + xBin], 1u); atomicAdd(&bins[3u * PLANE + (y8 >> 1u) * 256u + xBin], 1u); }`,y=`struct ScopeUniform { size: vec4f, cfg: vec4f, }; @group(0) @binding(0) var<uniform> u: ScopeUniform; @group(0) @binding(1) var<storage, read> bins: array<u32, 131072>; const PLANE: u32 = 32768u; @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(xy * 2.0 - 1.0, 0.0, 1.0); } fn samplePlane(plane: u32, ux: f32, uy: f32, xCols: u32) -> f32 { let maxX = f32(max(1u, xCols) - 1u); let fx = clamp(ux * maxX, 0.0, maxX); let fy = clamp(uy * 127.0, 0.0, 127.0); let x0 = u32(floor(fx)); let y0 = u32(floor(fy)); let x1 = min(max(1u, xCols) - 1u, x0 + 1u); let y1 = min(127u, y0 + 1u); let tx = fx - f32(x0); let ty = fy - f32(y0); let base = plane * PLANE; let v00 = f32(bins[base + y0 * 256u + x0]); let v10 = f32(bins[base + y0 * 256u + x1]); let v01 = f32(bins[base + y1 * 256u + x0]); let v11 = f32(bins[base + y1 * 256u + x1]); return mix(mix(v00, v10, tx), mix(v01, v11, tx), ty); } fn drawGraticule(col: vec3f, pyNorm: f32) -> vec3f { var c = col; let ireLevels = array<f32, 5>(0.0, 0.25, 0.5, 0.75, 1.0); for (var i = 0; i < 5; i++) { let ireVal = ireLevels[i]; if (abs(pyNorm - ireVal) < 0.01) { let isEnd = (i == 0 || i == 4); c = mix(c, vec3f(1.0), select(0.08, 0.14, isEnd)); } } return c; } @fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f { let w = max(1.0, u.size.x); let h = max(1.0, u.size.y); let dpr = max(1.0, u.size.z); let samplesPerCol = max(1.0, u.size.w); let xCols = clamp(u32(round(u.cfg.x)), 1u, 256u); var col = vec3f(0x16 / 255.0); let gap = 6.0 * dpr; let padX = 4.0 * dpr; let padY = 4.0 * dpr; let halfH = max(1.0, (h - gap - padY * 2.0) * 0.5); let topY0 = padY; let topY1 = topY0 + halfH; let botY0 = topY1 + gap; let botY1 = botY0 + halfH; let gain = 18.5 / samplesPerCol; let innerW = max(1.0, w - padX * 2.0); if (pos.y >= topY0 && pos.y <= topY1 && pos.x >= padX && pos.x <= w - padX) { let sep = 4.0 * dpr; let panelW = max(1.0, (innerW - sep * 2.0) / 3.0); let lx = pos.x - padX; let uy = clamp(1.0 - (pos.y - topY0) / halfH, 0.0, 1.0); let pIdx = i32(floor(lx / (panelW + sep))); let inPanelX = lx - f32(pIdx) * (panelW + sep); if (pIdx >= 0 && pIdx < 3 && inPanelX >= 0.0 && inPanelX <= panelW) { let ux = inPanelX / panelW; col = vec3f(0x10 / 255.0); col = drawGraticule(col, uy); let density = samplePlane(u32(pIdx), ux, uy, xCols); let trace = 1.0 - exp(-density * gain); let boosted = pow(trace, 0.72); var tint: vec3f; if (pIdx == 0) { tint = vec3f(1.0, 0.24, 0.22); } else if (pIdx == 1) { tint = vec3f(0.22, 0.94, 0.36); } else { tint = vec3f(0.26, 0.50, 1.0); } let hot = smoothstep(0.68, 1.0, boosted); let finalTint = mix(tint, vec3f(1.0), hot * 0.42); col = min(vec3f(1.0), col + finalTint * boosted * 1.15); if (inPanelX < 1.0 || inPanelX > panelW - 1.0 || pos.y < topY0 + 1.0 || pos.y > topY1 - 1.0) { col = mix(col, vec3f(1.0), 0.08); } } } else if (pos.y >= botY0 && pos.y <= botY1 && pos.x >= padX && pos.x <= w - padX) { let ux = (pos.x - padX) / innerW; let uy = clamp(1.0 - (pos.y - botY0) / halfH, 0.0, 1.0); col = vec3f(0x10 / 255.0); col = drawGraticule(col, uy); let dY = samplePlane(3u, ux, uy, xCols); let dR = samplePlane(0u, ux, uy, xCols); let dG = samplePlane(1u, ux, uy, xCols); let dB = samplePlane(2u, ux, uy, xCols); let traceY = pow(1.0 - exp(-dY * gain * 1.25), 0.72); let traceRGB = vec3f( 1.0 - exp(-dR * gain * 0.55), 1.0 - exp(-dG * gain * 0.55), 1.0 - exp(-dB * gain * 0.55), ); let phosphor = vec3f(0.84, 0.94, 0.88) * traceY * 0.95 + traceRGB * 0.22; col = min(vec3f(1.0), col + phosphor); if (uy > 0.985 && traceY > 0.15) { col = mix(col, vec3f(1.0, 0.22, 0.18), 0.55); } else if (uy < 0.015 && traceY > 0.15) { col = mix(col, vec3f(0.18, 0.48, 1.0), 0.55); } if (pos.x < padX + 1.0 || pos.x > w - padX - 1.0 || pos.y < botY0 + 1.0 || pos.y > botY1 - 1.0) { col = mix(col, vec3f(1.0), 0.08); } } return vec4f(col, 1.0); }`,b=1026,x=1024,S=48,C=131072,ee=.005,te=3;function ne(e,t){return e===t?!0:!e||!t?!1:Math.abs(e[0]-t[0])<1e-6&&Math.abs(e[1]-t[1])<1e-6&&Math.abs(e[2]-t[2])<1e-6&&Math.abs(e[3]-t[3])<1e-6}var re=class{modules;device;format;histPipe;reducePipe;drawPipe;histUniform;totalBuf;reduceUniform;visBuf;metaBuf;metaStage;drawUniform;canvas=null;context=null;region=null;active=!1;drawEnabled=!0;mode=`histogram`;drawnMode=null;dirtyCompute=!0;dirtyParade=!1;hasData=!1;hasParade=!1;metaBusy=!1;computedContentVersion=-1;paradeContentVersion=-1;paradeSamplesPerCol=1;paradeXCols=256;parade=null;scopeVer=0;lastRect=[0,0,0,0];lastStride=1;constructor(e,t,n){this.device=e,this.format=t,this.histPipe=n;let r=e.createShaderModule({code:g}),i=e.createShaderModule({code:_});this.modules=[r,i],this.reducePipe=e.createComputePipeline({layout:`auto`,compute:{module:r,entryPoint:`main`}}),this.drawPipe=e.createRenderPipeline({layout:`auto`,vertex:{module:i,entryPoint:`vs`},fragment:{module:i,entryPoint:`fs`,targets:[{format:t}]}});let a=t=>e.createBuffer({size:t,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});this.histUniform=a(32),this.totalBuf=e.createBuffer({size:b*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST}),this.reduceUniform=a(16),this.visBuf=e.createBuffer({size:x*4,usage:GPUBufferUsage.STORAGE}),this.metaBuf=e.createBuffer({size:S,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),this.metaStage=e.createBuffer({size:S,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}),this.drawUniform=a(16)}get scopeVersion(){return this.scopeVer}get hasComputed(){return this.hasData}isAttached(e){return this.canvas===e&&this.context!==null}markDirty(){this.dirtyCompute=!0,this.dirtyParade=!0}ensureParade(){if(this.parade)return this.parade;let e=this.device,t=e.createShaderModule({code:v}),n=e.createShaderModule({code:y}),r=e.createComputePipeline({layout:`auto`,compute:{module:t,entryPoint:`main`}}),i=e.createRenderPipeline({layout:`auto`,vertex:{module:n,entryPoint:`vs`},fragment:{module:n,entryPoint:`fs`,targets:[{format:this.format}]}}),a=e.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),o=e.createBuffer({size:C*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST}),s=e.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});return this.parade={pipe:r,drawPipe:i,uniform:a,bins:o,drawUniform:s},this.parade}attach(e){if(this.canvas===e&&this.context)return this.active=!0,!0;this.detach();let t=e.getContext(`webgpu`);return t?(t.configure({device:this.device,format:this.format,alphaMode:`opaque`}),this.canvas=e,this.context=t,this.active=!0,this.dirtyCompute=!0,this.mode===`scope`&&(this.dirtyParade=!0),!0):!1}detach(e){if(!(e&&this.canvas!==e)){try{this.context?.unconfigure()}catch{}this.canvas=null,this.context=null,this.active=!1}}setOptions(e){let t=!1;if(`region`in e){let n=e.region?[...e.region]:null;ne(this.region,n)||(this.region=n,this.dirtyCompute=!0,this.dirtyParade=!0,t=!0)}return e.mode&&e.mode!==this.mode&&(this.mode=e.mode,this.mode===`scope`&&(this.dirtyParade=!0),this.active&&this.drawEnabled&&(t=!0)),typeof e.active==`boolean`&&e.active!==this.active&&(this.active=e.active,this.active&&(this.dirtyCompute=!0,this.mode===`scope`&&(this.dirtyParade=!0),t=!0)),typeof e.draw==`boolean`&&e.draw!==this.drawEnabled&&(this.drawEnabled=e.draw,this.drawEnabled&&this.active&&(this.mode!==`scope`||this.hasParade&&this.paradeContentVersion===this.computedContentVersion||(this.dirtyParade=!0),t=!0)),t}encodeCompute(e,t,n,r,i,a,o=this.region){let s=i(t.width,t.height,o),c=a(s[2]-s[0],s[3]-s[1]),l=Math.ceil((s[2]-s[0])/c),u=Math.ceil((s[3]-s[1])/c),d=l*u,f=this.device;f.queue.writeBuffer(this.histUniform,0,new Uint32Array([s[0],s[1],l,u,c,r.shadowMax,r.highlightMin,0]));let p=/* @__PURE__ */ new ArrayBuffer(16),m=new DataView(p);m.setUint32(0,d,!0),m.setFloat32(4,ee,!0),f.queue.writeBuffer(this.reduceUniform,0,p),e.clearBuffer(this.totalBuf);let h=e.beginComputePass();h.setPipeline(this.histPipe),h.setBindGroup(0,f.createBindGroup({layout:this.histPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.histUniform}},{binding:1,resource:t.createView()},{binding:2,resource:{buffer:this.totalBuf}}]})),h.dispatchWorkgroups(8,8),h.end();let g=e.beginComputePass();g.setPipeline(this.reducePipe),g.setBindGroup(0,f.createBindGroup({layout:this.reducePipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.reduceUniform}},{binding:1,resource:{buffer:this.totalBuf}},{binding:2,resource:{buffer:this.visBuf}},{binding:3,resource:{buffer:this.metaBuf}}]})),g.dispatchWorkgroups(1),g.end(),this.computedContentVersion=n,this.lastRect=s,this.lastStride=c,this.dirtyCompute=!1,this.hasData=!0,this.scopeVer+=1}encodeDrawTo(e,t,n,r,i){let a=this.device;a.queue.writeBuffer(this.drawUniform,0,new Float32Array([n,r,i,te]));let o=e.beginRenderPass({colorAttachments:[{view:t,loadOp:`clear`,storeOp:`store`,clearValue:[22/255,22/255,22/255,1]}]});o.setPipeline(this.drawPipe),o.setBindGroup(0,a.createBindGroup({layout:this.drawPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.drawUniform}},{binding:1,resource:{buffer:this.visBuf}},{binding:2,resource:{buffer:this.metaBuf}}]})),o.draw(3),o.end()}encodeParadeCompute(e,t,n,r,i,a=this.region){let o=this.ensureParade(),s=r(t.width,t.height,a),c=i(s[2]-s[0],s[3]-s[1]),l=Math.ceil((s[2]-s[0])/c),u=Math.ceil((s[3]-s[1])/c),d=Math.max(1,Math.min(256,l)),f=this.device;if(f.queue.writeBuffer(o.uniform,0,new Uint32Array([s[0],s[1],l,u,c,d,0,0])),e.clearBuffer(o.bins),l>0&&u>0){let n=e.beginComputePass();n.setPipeline(o.pipe),n.setBindGroup(0,f.createBindGroup({layout:o.pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:o.uniform}},{binding:1,resource:t.createView()},{binding:2,resource:{buffer:o.bins}}]})),n.dispatchWorkgroups(Math.ceil(l/16),Math.ceil(u/16)),n.end()}this.paradeContentVersion=n,this.paradeXCols=d,this.paradeSamplesPerCol=Math.max(1,l*u/d),this.dirtyParade=!1,this.hasParade=!0,this.scopeVer+=1}encodeParadeDrawTo(e,t,n,r,i){let a=this.ensureParade(),o=this.device;o.queue.writeBuffer(a.drawUniform,0,new Float32Array([n,r,i,this.paradeSamplesPerCol,this.paradeXCols,0,0,0]));let s=e.beginRenderPass({colorAttachments:[{view:t,loadOp:`clear`,storeOp:`store`,clearValue:[22/255,22/255,22/255,1]}]});s.setPipeline(a.drawPipe),s.setBindGroup(0,o.createBindGroup({layout:a.drawPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:a.drawUniform}},{binding:1,resource:{buffer:a.bins}}]})),s.draw(3),s.end()}encode(e,t,n,r,i,a,o){if(!this.active)return{computed:!1,drawn:!1,scopeVersion:this.scopeVer};let s=!1;(r||this.dirtyCompute||!this.hasData||this.computedContentVersion!==n)&&(this.encodeCompute(e,t,n,i,a,o),s=!0);let c=this.mode===`scope`&&this.drawEnabled;c&&(r||this.dirtyParade||!this.hasParade||this.paradeContentVersion!==n)&&(this.encodeParadeCompute(e,t,n,a,o),s=!0);let l=!1;if(this.drawEnabled&&this.canvas&&this.context&&(c?this.hasParade:this.hasData)){let t=typeof window<`u`&&window.devicePixelRatio||1,n=Math.round(this.canvas.clientWidth*t),r=Math.round(this.canvas.clientHeight*t);if(n>=1&&r>=1){(this.canvas.width!==n||this.canvas.height!==r)&&(this.canvas.width=n,this.canvas.height=r);try{let i=this.context.getCurrentTexture().createView();c?this.encodeParadeDrawTo(e,i,n,r,t):this.encodeDrawTo(e,i,n,r,t),l=!0,!s&&this.drawnMode!==this.mode&&(this.scopeVer+=1),this.drawnMode=this.mode}catch{l=!1}}}return{computed:s,drawn:l,scopeVersion:this.scopeVer}}async readMeta(e){if(e()||!this.hasData||this.metaBusy)return null;this.metaBusy=!0;try{let e=this.computedContentVersion,t=this.scopeVer,n=[...this.lastRect],r=this.lastStride,i=this.device.createCommandEncoder();i.copyBufferToBuffer(this.metaBuf,0,this.metaStage,0,S),this.device.queue.submit([i.finish()]),await this.metaStage.mapAsync(GPUMapMode.READ);let a=this.metaStage.getMappedRange().slice(0);this.metaStage.unmap();let o=new DataView(a);return{samples:o.getUint32(0,!0),crushed:o.getUint32(4,!0),blown:o.getUint32(8,!0),shadowWarn:o.getUint32(12,!0)!==0,highlightWarn:o.getUint32(16,!0)!==0,shadowShare:o.getFloat32(20,!0),highlightShare:o.getFloat32(24,!0),peak:o.getFloat32(28,!0),mean:o.getFloat32(32,!0),stride:r,rect:n,version:e,scopeVersion:t}}catch(t){if(e())return null;throw t}finally{this.metaBusy=!1}}destroy(){this.detach(),this.histUniform.destroy(),this.totalBuf.destroy(),this.reduceUniform.destroy(),this.visBuf.destroy(),this.metaBuf.destroy(),this.metaStage.destroy(),this.drawUniform.destroy(),this.parade&&=(this.parade.uniform.destroy(),this.parade.bins.destroy(),this.parade.drawUniform.destroy(),null)}},ie=`@group(0) @binding(0) var first: texture_2d<f32>; @group(0) @binding(1) var second: texture_2d<f32>; @group(0) @binding(2) var outputImage: texture_storage_2d<rgba8unorm, write>; @group(0) @binding(3) var<storage, read> taps: array<i32>; fn rgb(t: texture_2d<f32>, p: vec2i) -> vec3i { return vec3i(textureLoad(t, p, 0).rgb * 255.0 + 0.5); } fn store(p: vec2i, c: vec3i) { textureStore(outputImage, p, vec4f(vec3f(c) / 255.0, 1.0)); } @compute @workgroup_size(8, 8) fn resize(@builtin(global_invocation_id) gid: vec3u) { if (any(gid.xy >= textureDimensions(outputImage))) { return; } let axis = taps[0]; let header = 1 + 3 * i32(gid[axis]); let start = taps[header]; let count = taps[header+1]; let offset = taps[header+2]; var pos = vec2i(gid.xy); var sum = vec3i(1 << 21); for (var i = 0; i < count; i++) { pos[axis] = start + i; sum += rgb(first, pos) * taps[offset+i]; } store(vec2i(gid.xy), sum >> vec3u(22)); } struct Spec { mode: i32, startA: i32, startB: i32, middle: i32, length: i32, padding0: i32, padding1: i32, padding2: i32, } @group(0) @binding(4) var<uniform> spec: Spec; fn luma(c: vec3i) -> i32 { return (dot(c, vec3i(299,587,114)) + 500) / 1000; } fn pair(t: texture_2d<f32>, pos: vec2i, c: vec3i, w: i32) -> vec4i { let other = rgb(t, vec2i(min(pos.x ^ 1, w-1), pos.y)); let sum = other + c; let cb = (257000000 + dot(sum, vec3i(-168736,-331264,500000))) / 2000000; let cr = (257000000 + dot(sum, vec3i(500000,-418688,-81312))) / 2000000; return vec4i(luma(c), luma(other), min(255,cb), min(255,cr)); } fn screen(pos: vec2i, a: vec3i, b: vec3i, w: i32) -> vec3i { let l = pair(first,pos,a,w); let r = pair(second,pos,b,w); let prod = (255-l.x)*(255-r.x); let y = 255 - ((prod + (prod >> 8u) + 128) >> 8u); let u = (255-((r.x+r.y)>>1u)) * (l.zw-vec2i(128)); let v = (255-((l.x+l.y)>>1u)) * (r.zw-vec2i(128)); let cc = clamp(((u+v+vec2i(128)) >> vec2u(8)) + vec2i(128),vec2i(0),vec2i(255)); if (y == l.x && all(cc == l.zw)) { return a; } if (y == r.x && all(cc == r.zw)) { return b; } let d = cc - vec2i(128); return vec3i(y) + ((vec3i(359*d.y,-88*d.x-183*d.y,454*d.x)+vec3i(128)) >> vec3u(8)); } fn composite(p: vec2i, w: i32, h: i32) -> vec3i { if (spec.mode == 4) { let margin = (w*402+2144)/4288; let span = clamp((w*3484+2144)/4288,1,w-margin); if (p.x < margin || p.x >= margin+span) { return vec3i(0); } let rows = max(1,(h*1287+1424)/2848); let bottom = p.y - min(h-rows,(h*1433+1424)/2848); let top = p.y - min(h-rows,(h*128+1424)/2848); if (bottom >= 0 && bottom < rows) { return rgb(second,vec2i(p.x,spec.startB+bottom)); } if (top >= 0 && top < rows) { return rgb(first,vec2i(p.x,spec.startA+top)); } return vec3i(0); } let a = rgb(first,p); let b = rgb(second,p); switch spec.mode { case 0: { return (a+b+vec3i(1))/2; } case 1: { return select(b,a,luma(a)>=luma(b)); } case 2: { return select(b,a,luma(a)<=luma(b)); } case 3: { return screen(p,a,b,w); } default: { let stride = select(1,2,w == 4288 && h == 2848); let len = spec.length; let x = p.x/stride - clamp(spec.middle-len/2,0,w/stride-len); if (x < 0) { return a; } if (x >= len) { return b; } return (a*(len-x-1)+b*(x+1)+vec3i(len/2))/len; } } } @compute @workgroup_size(8, 8) fn compose(@builtin(global_invocation_id) gid: vec3u) { let size = textureDimensions(outputImage); if (any(gid.xy >= size)) { return; } let p = vec2i(gid.xy); store(p, composite(p,i32(size.x),i32(size.y))); }`,ae=[`dblx_avg`,`dblx_bright`,`dblx_dark`,`dblx_screen`,`wide_diptych`,`clone_shot`];function w(e,t,n,r){let i=t/n,a=Math.max(1,i),o=e=>e===0?1:Math.sin(e*Math.PI)/(e*Math.PI),s=[e],c=[];for(let e=0;e<r;e++){let l=(e+Math.floor((n-r)/2)+.5)*i,u=Math.max(0,Math.floor(l-3*a+.5)),d=Math.min(t,Math.floor(l+3*a+.5));s.push(u,d-u,1+3*r+c.length);let f=[],p=0;for(let e=u;e<d;e++){let t=(e+.5-l)/a,n=Math.abs(t)<3?o(t)*o(t/3):0;f.push(n),p+=n}for(let e of f)c.push(Math.trunc(e/p*4194304+Math.sign(e)*.5))}return new Int32Array(s.concat(c))}var T=class{device;slots=[null,null];params;compose;resize;aligned=null;spec;constructor(e){this.device=e;let t=e.createShaderModule({code:ie}),n=n=>e.createComputePipeline({layout:`auto`,compute:{module:t,entryPoint:n}});this.compose=n(`compose`),this.resize=n(`resize`),this.params=e.createBuffer({size:32,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})}texture(e,t){let n=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT;return this.device.createTexture({size:[e,t],format:`rgba8unorm`,usage:n})}upload(e,t){let n=Math.min(1,2048/Math.max(t.width,t.height),Math.sqrt(18e5/(t.width*t.height)));if(n<1){let e=new OffscreenCanvas(Math.max(1,Math.round(t.width*n)),Math.max(1,Math.round(t.height*n)));e.getContext(`2d`).drawImage(t,0,0,e.width,e.height),t=e}let{width:r,height:i}=t,a=this.slots[e];a&&a.width===r&&a.height===i||(a?.destroy(),this.slots[e]=a=this.texture(r,i)),this.device.queue.copyExternalImageToTexture({source:t},{texture:a},[r,i]),this.invalidate()}invalidate(){this.aligned?.destroy(),this.aligned=null}set(e){return this.spec&&Object.keys(e).every(t=>this.spec[t]===e[t])?!1:(this.spec?.swap!==e.swap&&this.invalidate(),this.spec={...e},!0)}size(){if(!this.spec||!this.slots[0]||!this.slots[1])return null;let e=this.slots[+this.spec.swap];return{w:e.width,h:e.height}}dispatch(e,t,n,r){let i=e.beginComputePass();i.setPipeline(t),i.setBindGroup(0,this.device.createBindGroup({layout:t.getBindGroupLayout(0),entries:r})),i.dispatchWorkgroups(Math.ceil(n.width/8),Math.ceil(n.height/8)),i.end()}cover(e,t,n){let{width:r,height:i}=e;if(r===t&&i===n)return e;if(this.aligned)return this.aligned;let a=Math.max(t,Math.round(r*n/i)),o=Math.max(n,Math.round(i*t/r)),s=this.device,c=s.createCommandEncoder(),l=this.texture(t,i),u=this.texture(t,n),d=[];for(let f of[0,1]){let p=f?w(1,i,o,n):w(0,r,a,t),m=s.createBuffer({size:p.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});d.push(m),s.queue.writeBuffer(m,0,p);let h=f?u:l;this.dispatch(c,this.resize,h,[{binding:0,resource:(f?l:e).createView()},{binding:2,resource:h.createView()},{binding:3,resource:{buffer:m}}])}s.queue.submit([c.finish()]),l.destroy();for(let e of d)e.destroy();return this.aligned=u,u}encode(e,t){let n=this.spec,r=this.slots[+n.swap],{width:i,height:a}=r,o=this.cover(this.slots[+!n.swap],i,a),s=a-Math.max(1,Math.round(a*1287/2848)),c=Math.min(s,Math.round(a*780/2848)),l=(e,t,n)=>Math.max(t,Math.min(n,e)),u=e=>{let t=l(e,-1,1);return Math.floor(c+t*(t<0?c:s-c)+.5)},d=i===4288&&a===2848?i/2:i;this.device.queue.writeBuffer(this.params,0,new Int32Array([ae.indexOf(n.mode),u(n.offset_a),u(n.offset_b),Math.floor(l(n.split,.1,.9)*d+.5),Math.floor(l(n.feather,0,.25)*d+.5)])),this.dispatch(e,this.compose,t,[{binding:0,resource:r.createView()},{binding:1,resource:o.createView()},{binding:2,resource:t.createView()},{binding:4,resource:{buffer:this.params}}])}destroy(){for(let e of this.slots)e?.destroy();this.invalidate(),this.params.destroy()}},oe=`struct Params { size: vec2i, grid: vec2i, coarse: vec2i, kind: i32, seed: u32, cappedGain: i32, fullGain: i32, gain: i32, budget: i32, } struct Cap { scale: i32, coreGain: i32, floor: i32, knee: i32, colour: i32, writeFloor: i32, } @group(0) @binding(0) var<uniform> p: Params; @group(0) @binding(1) var source: texture_2d<f32>; @group(0) @binding(2) var outputImage: texture_storage_2d<rgba8unorm, write>; @group(0) @binding(3) var<storage, read_write> core: array<i32>; @group(0) @binding(4) var<storage, read_write> scratch: array<i32>; @group(0) @binding(5) var<storage, read_write> wide: array<vec4i>; @group(0) @binding(6) var<storage, read_write> wideScratch: array<vec4i>; @group(0) @binding(7) var<storage, read_write> cap: Cap; fn indexOf(at: vec2i, size: vec2i) -> i32 { let pos = clamp(at, vec2i(0), size - 1); return pos.y * size.x + pos.x; } fn rgb(at: vec2i) -> vec3i { return vec3i(round(textureLoad(source, min(at, p.size - 1), 0).rgb * 255.0)); } fn luma(pixel: vec3i) -> i32 { return (299 * pixel.r + 587 * pixel.g + 114 * pixel.b + 500) / 1000; } fn pair(left: vec3i, right: vec3i) -> vec4i { let sum = left + right; let cb = (257000000 - 168736 * sum.r - 331264 * sum.g + 500000 * sum.b) / 2000000; let cr = (257000000 + 500000 * sum.r - 418688 * sum.g - 81312 * sum.b) / 2000000; return vec4i(luma(left), luma(right), min(cb, 255), min(cr, 255)); } fn lampWeight(y: i32) -> i32 { return select(0, y - 184, y >= 184 && y < 250); } var<workgroup> samples: array<vec4i, 64>; @compute @workgroup_size(8, 8) fn sampleGrid(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) { let at = vec2i(id.xy); let inside = all(at < p.grid); var sums = vec4i(0); if (inside) { var total = 0; var clipped = 0; for (var row = 0; row < 4; row++) { let y = (4 * at.y + row) * p.size.y / max(1, 4 * p.grid.y); for (var column = 0; column < 2; column++) { let x = ((2 * at.x + column) * p.size.x / max(1, 2 * p.grid.x)) & ~1; let word = pair(rgb(vec2i(x, y)), rgb(vec2i(x + 1, y))); total += word.x + word.y; clipped += select(0, 1, word.x >= 250) + select(0, 1, word.y >= 250); let weight = lampWeight(word.x) + lampWeight(word.y); sums += vec4i(0, word.zw * weight, weight); } } let index = indexOf(at, p.grid); if (p.kind == 1) { let signal = clamp((((total >> 4u) - 184) * 919 + 128) >> 8u, 0, 255); let energy = (signal * signal + 255) >> 8u; core[index] = min(255, energy + clipped * 16); sums.x = energy + clipped * 72; } else { core[index] = clamp((((total >> 4u) - 232) * 2838 + 128) >> 8u, 0, 255); } } samples[lane] = sums; workgroupBarrier(); if (p.kind != 1 || !inside || any(at % 4 != vec2i(0))) { return; } var block = vec4i(0); for (var row = 0u; row < 4u; row++) { for (var col = 0u; col < 4u; col++) { block += samples[lane + row * 8u + col]; } } let energy = (block.x + 8) >> 4u; let hue = select(vec2i(128), block.yz / max(1, block.w), block.w > 0); wide[indexOf(at / 4, p.coarse)] = vec4i(energy, (hue * energy + 64) >> vec2u(7), 0); } fn knee(scale: u32) -> i32 { if (scale >= 256u) { return 255; } let limit = scale * scale * scale * 256u; var root = 0u; for (var bit = 128u; bit > 0u; bit >>= 1u) { let candidate = root | bit; let square = candidate * candidate; if (square * square <= limit) { root = candidate; } } return i32((255u * root + 128u) >> 8u); } var<workgroup> energySum: atomic<i32>; @compute @workgroup_size(256) fn areaCap(@builtin(local_invocation_index) lane: u32) { let count = p.coarse.x * p.coarse.y; var subtotal = 0; for (var index = i32(lane); index < count; index += 256) { subtotal += wide[index].x; } atomicAdd(&energySum, subtotal); workgroupBarrier(); if (lane != 0u) { return; } let energy = atomicLoad(&energySum); let limit = 64 * count; var scale = 256; if (energy * 16 > limit) { let raw = 16 * limit / max(1, energy); scale = select(max(24, raw), 0, raw == 0); } cap = Cap(scale, (68 * scale * scale + 32768) >> 16u, (16 * scale + 128) >> 8u, knee(u32(scale)), select(0, 1, scale >= 128), 0); } @compute @workgroup_size(8, 8) fn wideHorizontal(@builtin(global_invocation_id) id: vec3u) { let at = vec2i(id.xy); if (any(at >= p.coarse)) { return; } var sum = vec4i(0); for (var dx = -5; dx <= 5; dx++) { sum += wide[indexOf(at + vec2i(dx, 0), p.coarse)]; } wideScratch[indexOf(at, p.coarse)] = (sum * 5958 + 32768) >> vec4u(16); } @compute @workgroup_size(8, 8) fn wideVertical(@builtin(global_invocation_id) id: vec3u) { let at = vec2i(id.xy); if (any(at >= p.coarse)) { return; } var sum = vec4i(0); for (var dy = -5; dy <= 5; dy++) { sum += wideScratch[indexOf(at + vec2i(0, dy), p.coarse)]; } wide[indexOf(at, p.coarse)] = (sum * 5958 + 32768) >> vec4u(16); } @compute @workgroup_size(8, 8) fn softKnee(@builtin(global_invocation_id) id: vec3u) { let at = vec2i(id.xy); if (any(at >= p.coarse)) { return; } let index = indexOf(at, p.coarse); let blurred = wide[index]; let scaled = (blurred.x * 160 * cap.scale + 2048) >> 12u; let glow = scaled * cap.knee / max(1, scaled + cap.knee); let hue = clamp(blurred.yz * 128 / max(1, blurred.x), vec2i(1), vec2i(255)); wide[index] = vec4i(glow, select(vec2i(128), hue, blurred.x >= 8 && cap.colour != 0), 0); } fn blurCore(at: vec2i, vertical: bool, gain: i32) { if (any(at >= p.grid)) { return; } let radius = select(4, 8, p.kind == 1); let reciprocal = select(7282, 3855, p.kind == 1); var sum = 0; for (var offset = -radius; offset <= radius; offset++) { if (vertical) { sum += scratch[indexOf(at + vec2i(0, offset), p.grid)]; } else { sum += core[indexOf(at + vec2i(offset, 0), p.grid)]; } } let mean = (sum * reciprocal + 32768) >> 16u; let index = indexOf(at, p.grid); if (vertical) { core[index] = min(255, (mean * gain + 8) >> 4u); } else { scratch[index] = mean; } } @compute @workgroup_size(8, 8) fn coreHorizontal(@builtin(global_invocation_id) id: vec3u) { blurCore(vec2i(id.xy), false, 16); } @compute @workgroup_size(8, 8) fn coreVertical(@builtin(global_invocation_id) id: vec3u) { blurCore(vec2i(id.xy), true, 16); } @compute @workgroup_size(8, 8) fn coreGain(@builtin(global_invocation_id) id: vec3u) { blurCore(vec2i(id.xy), true, select(p.gain, cap.coreGain, p.kind == 1)); } fn up4(at: vec2i) -> vec4i { let cell = at / 4; let weight = at % 4; let top = wide[indexOf(cell, p.coarse)] * (4 - weight.x) + wide[indexOf(cell + vec2i(1, 0), p.coarse)] * weight.x; let bottom = wide[indexOf(cell + vec2i(0, 1), p.coarse)] * (4 - weight.x) + wide[indexOf(cell + 1, p.coarse)] * weight.x; return (top * (4 - weight.y) + bottom * weight.y + 8) >> vec4u(4); } @compute @workgroup_size(8, 8) fn screenGlow(@builtin(global_invocation_id) id: vec3u) { let at = vec2i(id.xy); if (any(at >= p.grid)) { return; } let index = indexOf(at, p.grid); let value = core[index]; let glow = up4(at); let screened = min(255, value + glow.x - ((value * glow.x + 128) >> 8u)); core[index] = max(0, screened - cap.floor); scratch[index] = glow.y | (glow.z << 8u); } fn corners(at: vec2i) -> vec4i { return vec4i(core[indexOf(at, p.grid)], core[indexOf(at + vec2i(1, 0), p.grid)], core[indexOf(at + vec2i(0, 1), p.grid)], core[indexOf(at + 1, p.grid)]); } var<workgroup> counts: array<atomic<i32>, 13>; @compute @workgroup_size(256) fn writeFloor(@builtin(local_invocation_index) lane: u32) { var bins: array<i32, 13>; for (var index = i32(lane); index < p.grid.x * p.grid.y; index += 256) { let values = corners(vec2i(index % max(1, p.grid.x), index / max(1, p.grid.x))); let peak = max(max(values.x, values.y), max(values.z, values.w)); if (peak > 0) { bins[min(12, (peak - 1) / 4)]++; } } for (var bin = 0; bin < 13; bin++) { atomicAdd(&counts[bin], bins[bin]); } workgroupBarrier(); if (lane != 0u) { return; } var remaining = 0; for (var bin = 0; bin < 13; bin++) { remaining += atomicLoad(&counts[bin]); } for (var step = 0; step < 13; step++) { if (remaining * 32 <= p.budget) { cap.writeFloor = step * 4; return; } remaining -= atomicLoad(&counts[step]); } cap.colour = 0; cap.writeFloor = 48; } @compute @workgroup_size(8, 8) fn lightLeak(@builtin(global_invocation_id) id: vec3u) { let at = vec2i(id.xy); if (any(at >= p.grid)) { return; } var state = max(1u, p.seed) * 0x9E3779B1u; let count = 1 + i32((state >> 18u) & 1u); var field = 0; for (var index = 0; index < count; index++) { let edge = state & 3u; let horizontal = edge < 2u; let span = select(p.grid.y, p.grid.x, horizontal); let along = (i32((state >> 2u) & 255u) * (span - 1)) >> 8u; let offset = 4 + i32((state >> 19u) & 15u); let normal = 16 + i32((state >> 10u) & 7u) + index * 4; let tangent = 10 + i32((state >> 14u) & 7u) + index * 2; let peak = select(80 + i32((state >> 24u) & 31u), 126 + i32((state >> 24u) & 63u), index == 0); let spanAcross = select(p.grid.x, p.grid.y, horizontal); let across = select(-offset, spanAcross - 1 + offset, (edge & 1u) != 0u); let delta = (select(at.yx, at, horizontal) - vec2i(along, across)) * vec2i(tangent, normal); let radius = (delta.x * delta.x + delta.y * delta.y) >> 14u; if (radius < 256) { field += ((256 - radius) * (256 - radius) * peak + 32768) >> 16u; } state = state * 1664525u + 1013904223u; } core[indexOf(at, p.grid)] = min(255, (field * p.gain + 8) >> 4u); } fn offsets(chroma: vec2i) -> vec3i { let blue = chroma.x - 128; let red = chroma.y - 128; return (vec3i(359 * red, -88 * blue - 183 * red, 454 * blue) + 128) >> vec3u(8); } fn ceiling(chroma: vec2i) -> i32 { let delta = offsets(chroma); return min(248, 252 - max(delta.r, max(delta.g, delta.b))); } fn brighten(word: vec4i, glow: i32, cell: vec2i) -> vec4i { let room = max(vec2i(0), ceiling(word.zw) - word.xy); let lift = (room * (glow * p.gain) + 32768) >> vec2u(16); let delta = lift.x + lift.y; let light = word.xy + lift; if (cap.colour != 0 && delta > 0) { let packed = scratch[indexOf(cell, p.grid)]; let hue = vec2i(packed & 255, packed >> 8u); let reciprocal = 65536 / (2 * ((light.x + light.y) >> 1u) + 2); let fraction = min(128, (delta * reciprocal) >> 8u); let chroma = word.zw + (((hue - word.zw) * fraction + 128) >> vec2u(8)); if (max(light.x, light.y) <= ceiling(chroma)) { return vec4i(light, chroma); } } return vec4i(light, word.zw); } fn warm(word: vec4i, glow: i32) -> vec4i { let maximum = max(word.x, word.y); if (maximum >= 232) { return word; } let acceptance = min(255, ((232 - maximum) * 281 + 128) >> 8u); let weight = (glow * acceptance + 128) >> 8u; if (weight < select(1, 8, p.kind == 2)) { return word; } let lift = (weight * 80 + 128) >> 8u; let delta = vec4i(lift, lift, -((weight * 52 + 128) >> 8u), (weight * 84 + 128) >> 8u); return clamp(word + delta, vec4i(0), vec4i(255)); } fn storePixel(at: vec2i, pixel: vec3i) { textureStore(outputImage, at, vec4f(vec3f(clamp(pixel, vec3i(0), vec3i(255))) / 255.0, 1.0)); } @compute @workgroup_size(8, 8) fn writePairs(@builtin(global_invocation_id) id: vec3u) { let at = vec2i(id.xy) * vec2i(2, 1); if (any(at >= p.size)) { return; } let next = at + vec2i(1, 0); let left = rgb(at); let right = rgb(next); let scaled = at * p.grid; let size = max(vec2i(1), p.size); let cell = scaled / size; let weight = (scaled % size) * 256 / size; var values = corners(cell); if (p.kind == 1) { let gain = select(p.fullGain, p.cappedGain, cap.scale < 256); values = (max(vec4i(0), values - cap.writeFloor) * gain + 128) >> vec4u(8); } let top = values.x * (256 - weight.x) + values.y * weight.x; let bottom = values.z * (256 - weight.x) + values.w * weight.x; let glow = (top * (256 - weight.y) + bottom * weight.y + 32768) >> 16u; var delta = vec3i(0); var lift = vec2i(0); if (glow > 0) { let before = pair(left, right); var after: vec4i; if (p.kind == 1) { after = brighten(before, glow, cell); } else { after = warm(before, glow); } delta = offsets(after.zw) - offsets(before.zw); lift = after.xy - before.xy; } storePixel(at, left + delta + lift.x); if (next.x < p.size.x) { storePixel(next, right + delta + lift.y); } }`;function E(e){return!!e&&e.kind!==`none`&&e.strength!==0}function D(e,t){if(e.strength==null)return t[(e.level??2)-1];let n=Math.max(0,Math.min(100,e.strength))*3/100,r=Math.min(2,Math.floor(n)),i=r===0?0:t[r-1];return i+Math.round((t[r]-i)*(n-r))}var se=class{device;module;layout;pipelines=/* @__PURE__ */ new Map;buffers=[];constructor(e){this.device=e,this.module=e.createShaderModule({code:oe})}resources(e,t){let n=GPUShaderStage.COMPUTE;return this.layout??=this.device.createBindGroupLayout({entries:[{binding:0,visibility:n,buffer:{type:`uniform`}},{binding:1,visibility:n,texture:{}},{binding:2,visibility:n,storageTexture:{format:`rgba8unorm`}},...[3,4,5,6,7].map(e=>({binding:e,visibility:n,buffer:{type:`storage`}}))]}),[48,e*4,e*4,t*16,t*16,32].forEach((e,t)=>{if(this.buffers[t]?.size>=e)return;this.buffers[t]?.destroy();let n=t===0?GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST:GPUBufferUsage.STORAGE;this.buffers[t]=this.device.createBuffer({size:e,usage:n})}),this.layout}encode(e,t,n,r,i,a){let o=e=>Math.min(e,Math.max(4,Math.round(536*e/Math.max(r,i)))),s=o(r),c=o(i),l=Math.ceil(s/4),u=Math.ceil(c/4),d=this.resources(s*c,l*u),f=a.kind===`hdf`,p=a.kind===`light_leak`,m=new Int32Array([r,i,s,c,l,u,f?1:p?3:2,a.seed||1,D(a,[160,210,256]),D(a,[126,204,256]),D(a,f?[152,184,216]:p?[10,16,24]:[38,64,96]),Math.floor(22e5*s*c/190816)]);this.device.queue.writeBuffer(this.buffers[0],0,m);let h=this.device.createBindGroup({layout:d,entries:[{binding:0,resource:{buffer:this.buffers[0]}},{binding:1,resource:t.createView()},{binding:2,resource:n.createView()},...this.buffers.slice(1).map((e,t)=>({binding:t+3,resource:{buffer:e}}))]}),g=e.beginComputePass({label:`creative`});g.setBindGroup(0,h);let _=(e,t=s,n=c)=>{let r=this.pipelines.get(e);r||(r=this.device.createComputePipeline({label:e,layout:this.device.createPipelineLayout({bindGroupLayouts:[d]}),compute:{module:this.module,entryPoint:e}}),this.pipelines.set(e,r)),g.setPipeline(r),g.dispatchWorkgroups(Math.ceil(t/8),Math.ceil(n/8))};if(p)_(`lightLeak`);else{if(_(`sampleGrid`),f){_(`areaCap`,1,1);for(let e=0;e<3;e++)_(`wideHorizontal`,l,u),_(`wideVertical`,l,u);_(`softKnee`,l,u)}_(`coreHorizontal`),_(`coreVertical`),_(`coreHorizontal`),_(`coreGain`),f&&(_(`screenGlow`),_(`writeFloor`,1,1))}_(`writePairs`,Math.ceil(r/2),i),g.end()}destroy(){for(let e of this.buffers)e.destroy();this.buffers.length=0,this.pipelines.clear()}},ce=`struct Params { args: vec4f, chroma: vec4f, blendC: f32, }; @group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var<uniform> p: Params; @group(0) @binding(2) var aux: texture_2d<f32>; @group(0) @binding(3) var proxy: texture_2d<f32>; @group(0) @binding(4) var<storage, read> airlight: vec4f; @group(0) @binding(5) var<storage, read_write> airlightOut: vec4f; @group(0) @binding(6) var residual: texture_2d<f32>; @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(xy * 2.0 - 1.0, 0.0, 1.0); } fn q8(v: vec3f) -> vec3f { return floor(clamp(v, vec3f(0.0), vec3f(255.0)) + 0.5); } fn rgba8(rgb: vec3f) -> vec4f { return vec4f(q8(clamp(rgb, vec3f(0.0), vec3f(1.0)) * 255.0) / 255.0, 1.0); } fn luma(rgb: vec3f) -> f32 { return rgb.x * 0.2126 + rgb.y * 0.7152 + rgb.z * 0.0722; } fn rgbToYcbcr(rgb: vec3f) -> vec3f { return vec3f(luma(rgb), -0.114572 * rgb.x - 0.385428 * rgb.y + 0.5 * rgb.z, 0.5 * rgb.x - 0.454153 * rgb.y - 0.045847 * rgb.z); } fn ycbcrToRgb(ycc: vec3f) -> vec3f { return vec3f(ycc.x + 1.5748 * ycc.z, ycc.x - 0.187324 * ycc.y - 0.468124 * ycc.z, ycc.x + 1.8556 * ycc.y); } fn fastGauss(u: f32) -> f32 { return 1.0 / (1.0 + u * (1.0 + u * (0.5 + u * 0.16666667))); } fn pixel(tex: texture_2d<f32>, coord: vec2i) -> vec4f { let dims = vec2i(textureDimensions(tex)); return textureLoad(tex, clamp(coord, vec2i(0), dims - 1), 0); } const SCALE = 4096.0; fn storePair(v: vec2f) -> vec4f { let hi = quantizeToF16(v); return vec4f(hi, (v - hi) * SCALE); } fn pair(v: vec4f) -> vec2f { return v.xy + v.zw / SCALE; } struct Split { @location(0) hi: vec4f, @location(1) lo: vec4f, }; fn split(v: vec4f) -> Split { let hi = quantizeToF16(v); return Split(hi, (v - hi) * SCALE); } fn readSplit(at: vec2i) -> vec4f { return pixel(src, at) + pixel(residual, at) / SCALE; } fn tap(tex: texture_2d<f32>, at: vec2i, packed: bool) -> vec4f { let v = pixel(tex, at); if (packed) { return vec4f(pair(v), 0.0, 0.0); } return v; } fn bilerp(tex: texture_2d<f32>, dst: vec2i, size: vec2i, packed: bool) -> vec4f { let dims = vec2i(textureDimensions(tex)); let f = clamp((vec2f(dst) + 0.5) * (vec2f(dims) / vec2f(size)) - 0.5, vec2f(0.0), vec2f(dims - 1)); let lo = vec2i(floor(f)); let hi = min(lo + 1, dims - 1); let t = f - vec2f(lo); let v00 = tap(tex, lo, packed); let v10 = tap(tex, vec2i(hi.x, lo.y), packed); let v01 = tap(tex, vec2i(lo.x, hi.y), packed); let v11 = tap(tex, hi, packed); return (v00 * (1.0 - t.x) + v10 * t.x) * (1.0 - t.y) + (v01 * (1.0 - t.x) + v11 * t.x) * t.y; } fn denoiseSample(at: vec2i, vertical: bool) -> vec4f { if (vertical) { return readSplit(at); } let ycc = rgbToYcbcr(pixel(src, at).rgb); return vec4f(ycc, ycc.x); } fn bilateral(at: vec2i, axis: vec2i) -> vec4f { let vertical = axis.y != 0; let center = denoiseSample(at, vertical); let ry = select(0, i32(p.args.x), p.args.w > 0.0); let rc = select(0, i32(p.chroma.x), p.blendC > 0.0); let radius = max(ry, rc); var sumY = 0.0; var sumC = vec2f(0.0); var weightY = 0.0; var weightC = 0.0; for (var d = -radius; d <= radius; d++) { let v = denoiseSample(at + axis * d, vertical); let dd = f32(d * d); if (ry > 0 && abs(d) <= ry) { let dy = v.x - center.x; let wy = fastGauss(dd * p.args.y + dy * dy * p.args.z); sumY += wy * v.x; weightY += wy; } if (rc > 0 && abs(d) <= rc) { let dy = v.w - center.w; let dc = v.yz - center.yz; let wc = fastGauss(dd * p.chroma.y + dy * dy * p.chroma.z + dot(dc, dc) * p.chroma.w); sumC += wc * v.yz; weightC += wc; } } var outY = center.x; if (ry > 0) { outY = sumY / weightY; } var outC = center.yz; if (rc > 0) { outC = sumC / weightC; } return vec4f(outY, outC, center.w); } @fragment fn denoiseH(@builtin(position) pos: vec4f) -> Split { return split(bilateral(vec2i(pos.xy), vec2i(1, 0))); } @fragment fn denoiseV(@builtin(position) pos: vec4f) -> @location(0) vec4f { let at = vec2i(pos.xy); let ycc0 = rgbToYcbcr(pixel(aux, at).rgb); let filtered = bilateral(at, vec2i(0, 1)).xyz; let ycc = ycc0 + vec3f(p.args.w, p.blendC, p.blendC) * (filtered - ycc0); return rgba8(ycbcrToRgb(ycc)); } fn minRgb(rgb: vec3f) -> f32 { return min(rgb.x, min(rgb.y, rgb.z)); } fn gridSample(i: i32) -> vec3f { let grid = vec2i(i % 32, i / 32); let at = floor((vec2f(grid) + 0.5) * vec2f(textureDimensions(src)) / 32.0); return pixel(src, vec2i(at)).rgb; } const FP_SCALE: f32 = 1048576.0; fn addU40(hi: ptr<function, u32>, lo: ptr<function, u32>, v: f32) { let scaled = clamp(v, 0.0, 1.0) * FP_SCALE; let qHi = u32(floor(scaled)); let qLo = u32(floor((scaled - f32(qHi)) * FP_SCALE + 0.5)); *hi += qHi; *lo += qLo; } fn addU40Vec3(hi: ptr<function, vec3u>, lo: ptr<function, vec3u>, v: vec3f) { let scaled = clamp(v, vec3f(0.0), vec3f(1.0)) * FP_SCALE; let qHi = vec3u(floor(scaled)); let qLo = vec3u(floor((scaled - vec3f(qHi)) * FP_SCALE + 0.5)); *hi += qHi; *lo += qLo; } fn u40ShiftToF32(hi: u32, lo: u32, shift: u32) -> f32 { let carry = lo >> 20u; let loRem = lo & 0xfffffu; let totalHi = hi + carry; if (shift == 0u) { return f32(totalHi) + f32(loRem) / FP_SCALE; } let top = totalHi >> shift; let mask = (1u << shift) - 1u; let rem = ((totalHi & mask) << (20u - shift)) | (loRem >> shift); return f32(top) + f32(rem) / FP_SCALE; } @compute @workgroup_size(1) fn estimateAirlight() { var peak = 0.0; for (var i = 0; i < 1024; i++) { peak = max(peak, minRgb(gridSample(i))); } if (peak < 1e-4) { airlightOut = vec4f(0.95, 0.95, 0.95, 0.0); return; } var sumHi = vec3u(0u); var sumLo = vec3u(0u); var weightHi = 0u; var weightLo = 0u; for (var i = 0; i < 1024; i++) { let rgb = gridSample(i); let u = minRgb(rgb) / peak; let u2 = u * u; let u4 = u2 * u2; let w = u4 * u4; addU40Vec3(&sumHi, &sumLo, rgb * w); addU40(&weightHi, &weightLo, w); } let wTotalHi = weightHi + (weightLo >> 20u); let bits = 32u - countLeadingZeros(max(1u, wTotalHi)); let shift = select(0u, bits - 24u, bits > 24u); let weight = u40ShiftToF32(weightHi, weightLo, shift); let sum = vec3f( u40ShiftToF32(sumHi.x, sumLo.x, shift), u40ShiftToF32(sumHi.y, sumLo.y, shift), u40ShiftToF32(sumHi.z, sumLo.z, shift), ); airlightOut = vec4f(clamp(sum / weight, vec3f(0.55), vec3f(0.98)), 0.0); } @fragment fn hazeProxy(@builtin(position) pos: vec4f) -> @location(0) vec4f { let rgb = bilerp(src, vec2i(pos.xy), vec2i(p.args.xy), false).rgb; return storePair(vec2f(luma(rgb), clamp(minRgb(rgb / airlight.rgb), 0.0, 1.0))); } fn darkMin(at: vec2i, axis: vec2i) -> f32 { let radius = i32(p.args.x); var dark = 1.0; for (var d = -radius; d <= radius; d++) { dark = min(dark, pair(pixel(src, at + axis * d)).y); } return dark; } @fragment fn minH(@builtin(position) pos: vec4f) -> @location(0) vec4f { let at = vec2i(pos.xy); return storePair(vec2f(pair(pixel(src, at)).x, darkMin(at, vec2i(1, 0)))); } @fragment fn minV(@builtin(position) pos: vec4f) -> Split { let at = vec2i(pos.xy); let y = pair(pixel(src, at)).x; let t = 1.0 - p.args.y * darkMin(at, vec2i(0, 1)); return split(vec4f(y, t, y * y, y * t)); } fn boxMean(at: vec2i, axis: vec2i) -> vec2f { let radius = i32(p.args.x); var sum = vec4f(0.0); for (var d = -radius; d <= radius; d++) { sum += pixel(src, at + axis * d); } let n = f32(2 * radius + 1); let mean = sum.xy / n; return mean + (fma(-mean, vec2f(n), sum.xy) + sum.zw / SCALE) / n; } @fragment fn box(@builtin(position) pos: vec4f) -> @location(0) vec4f { return storePair(boxMean(vec2i(pos.xy), vec2i(p.args.yz))); } fn hazeMean(at: vec2i, axis: vec2i) -> vec4f { let radius = i32(p.args.x); var hi = vec4f(0.0); var lo = vec4f(0.0); for (var d = -radius; d <= radius; d++) { hi += pixel(src, at + axis * d); lo += pixel(residual, at + axis * d); } let n = f32(2 * radius + 1); let mean = hi / n; return mean + (fma(-mean, vec4f(n), hi) + lo / SCALE) / n; } @fragment fn hazeBoxH(@builtin(position) pos: vec4f) -> Split { return split(hazeMean(vec2i(pos.xy), vec2i(1, 0))); } @fragment fn hazeCoefficientsV(@builtin(position) pos: vec4f) -> @location(0) vec4f { let m = hazeMean(vec2i(pos.xy), vec2i(0, 1)); let variance = max(0.0, m.z - m.x * m.x); let a = (m.w - m.x * m.y) / (variance + 0.002); return storePair(vec2f(a, m.y - a * m.x)); } @fragment fn applyHaze(@builtin(position) pos: vec4f) -> @location(0) vec4f { let at = vec2i(pos.xy); let rgb = pixel(src, at).rgb; let m = bilerp(proxy, at, vec2i(textureDimensions(src)), true).xy; let d = p.args.x; if (d > 0.0) { let t = clamp(m.x * luma(rgb) + m.y, max(0.22, 1.0 - 0.72 * d), 1.0); return rgba8((rgb - airlight.rgb) / t + airlight.rgb); } let mist = vec3f(0.92, 0.93, 0.95) * 0.65 + airlight.rgb * 0.35; let veil = clamp(-d * 0.55 * (0.45 + 0.55 * (1.0 - m.x)), 0.0, 0.75); return rgba8(rgb * (1.0 - veil) + mist * veil); } @fragment fn lumaProxy(@builtin(position) pos: vec4f) -> @location(0) vec4f { let y = luma(bilerp(src, vec2i(pos.xy), vec2i(p.args.xy), false).rgb); return storePair(vec2f(y, y * y)); } fn u40Mean(hi: u32, lo: u32, n: u32) -> f32 { let totalHi = hi + (lo >> 20u); let loRem = lo & 0xfffffu; let q = totalHi / n; let r = totalHi % n; return (f32(q) + (f32(r) + f32(loRem) / FP_SCALE) / f32(n)) / FP_SCALE; } @fragment fn textureH(@builtin(position) pos: vec4f) -> @location(0) vec4f { let at = vec2i(pos.xy); let radius = i32(p.args.x); var hiY = 0u; var loY = 0u; var hiY2 = 0u; var loY2 = 0u; for (var d = -radius; d <= radius; d++) { let y = luma(pixel(src, at + vec2i(d, 0)).rgb); addU40(&hiY, &loY, y); addU40(&hiY2, &loY2, y * y); } let n = u32(2 * radius + 1); return storePair(vec2f(u40Mean(hiY, loY, n), u40Mean(hiY2, loY2, n))); } @fragment fn detailCoefficientsV(@builtin(position) pos: vec4f) -> @location(0) vec4f { let m = boxMean(vec2i(pos.xy), vec2i(0, 1)); let variance = max(0.0, m.y - m.x * m.x); let a = variance / (variance + p.args.y); return storePair(vec2f(a, (1.0 - a) * m.x)); } @fragment fn detailCombine(@builtin(position) pos: vec4f) -> @location(0) vec4f { let at = vec2i(pos.xy); let rgb = pixel(src, at).rgb; let y = luma(rgb); let mid = 4.0 * y * (1.0 - y); var dt = 0.0; var dc = 0.0; if (p.args.x != 0.0) { let m = pair(pixel(aux, at)); dt = clamp(p.args.x * (y - (m.x * y + m.y)) * clamp(mid + 0.35, 0.0, 1.0), -0.25, 0.25); } if (p.args.y != 0.0) { let m = bilerp(proxy, at, vec2i(textureDimensions(src)), true).xy; dc = clamp(p.args.y * (y - (m.x * y + m.y)) * mid, -0.35, 0.35); } let yNew = clamp(y + dt + dc, 0.0, 1.0); let dy = yNew - y; if (y > 1e-4) { let ratio = clamp(yNew / y, 0.25, 2.5); return rgba8((rgb + dy) * 0.35 + (rgb * ratio) * 0.65); } return rgba8(rgb + dy); } @fragment fn postTail(@builtin(position) pos: vec4f) -> @location(0) vec4f { let at = vec2i(pos.xy); var u = q8(pixel(src, at).rgb * 255.0); if (p.args.x != 0.0) { let gray = luma(u); u = q8(gray + (u - gray) * (1.0 + p.args.x / 100.0)); } if (p.args.y != 0.0) { let gray = luma(u); let dull = 1.0 - clamp((max(u.x, max(u.y, u.z)) - min(u.x, min(u.y, u.z))) / 255.0, 0.0, 1.0); u = q8(gray + (u - gray) * (1.0 + p.args.y / 100.0 * dull)); } if (p.args.z != 0.0) { let center = (vec2f(textureDimensions(src)) - 1.0) / 2.0; let r = clamp(length((vec2f(at) - center) / max(center, vec2f(1.0))), 0.0, 1.0); let g = 1.0 + p.args.z / 100.0 * 0.65 * (r * r * (3.0 - 2.0 * r)); u = q8(u * g); } return vec4f(u / 255.0, 1.0); }`,le=256;function O(e){return!!(e.denoise_luma||e.denoise_chroma||e.dehaze||e.clarity||e.texture)}function ue(e){return{denoise:(e.denoise_luma??0)>0||(e.denoise_chroma??0)>0,haze:!!e.dehaze,detail:!!(e.texture||e.clarity),tail:!!(e.saturation||e.vibrance||e.vignette)}}function k(e,t,n){return Math.max(t,Math.min(n,e))}function de(e,t){let n=Math.max(e,t);if(n<=le)return[e,t];let r=le/n;return[k(Math.round(e*r),1,e),k(Math.round(t*r),1,t)]}function fe(e,t){let n=k(t/2048,.5,1.5),r=(e.denoise_luma??0)/100,i=(e.denoise_chroma??0)/100,a=k(Math.round((1.5+2.5*r)*n),1,5),o=k(Math.round((2.5+4.5*i)*n),2,7),s=e=>.5/(e*e);return[a,s(Math.max(.75,a*.55)),s(.025+.115*r),k(r*2,0,1),o,s(Math.max(1,o*.55)),s(.06+.08*i),s(.04+.18*i),k(i*2,0,1)]}var pe=class{module;device;textures=/* @__PURE__ */ new Map;pipelines=/* @__PURE__ */ new Map;uniforms=[];airlightPipe;airlightBuf;constructor(e){this.device=e,this.module=e.createShaderModule({code:ce})}texture(e,t,n){let r=this.textures.get(e);if(r?.width===t&&r.height===n)return r;r?.destroy();let i=e===`stageTex`,a=this.device.createTexture({label:e,size:[t,n],format:i?`rgba8unorm`:`rgba16float`,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|(i?GPUTextureUsage.COPY_SRC:0)});return this.textures.set(e,a),a}pipeline(e,t,n){let r=this.pipelines.get(e);return r||(r=this.device.createRenderPipeline({label:e,layout:`auto`,vertex:{module:this.module,entryPoint:`vs`},fragment:{module:this.module,entryPoint:e,targets:n?[{format:t},{format:t}]:[{format:t}]}}),this.pipelines.set(e,r)),r}estimateAirlight(e,t){this.airlightPipe??=this.device.createComputePipeline({layout:`auto`,compute:{module:this.module,entryPoint:`estimateAirlight`}}),this.airlightBuf??=this.device.createBuffer({size:16,usage:GPUBufferUsage.STORAGE});let n=e.beginComputePass();return n.setPipeline(this.airlightPipe),n.setBindGroup(0,this.device.createBindGroup({layout:this.airlightPipe.getBindGroupLayout(0),entries:[{binding:0,resource:t.createView()},{binding:5,resource:{buffer:this.airlightBuf}}]})),n.dispatchWorkgroups(1,1,1),n.end(),this.airlightBuf}colorTarget(e,t,n,r){return Object.values(ue(r)).filter(Boolean).length%2==0?e:this.texture(`stageTex`,t,n)}encode(e,t,n,r,i,a=t){if(!O(i))return;let o=this.device,s=ue(i),c=this.texture(`stageTex`,n,r),l=a,u=()=>l===t?c:t,[d,f]=de(n,r),p=Math.max(d,f),m=Math.max(n,r),h=0,g=(t,n,r,i,a={})=>{let s=this.pipeline(t,r.format,!!a.residualOut),c=this.uniforms[h++]??=o.createBuffer({size:48,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});o.queue.writeBuffer(c,0,new Float32Array(i));let l=[{binding:0,resource:n.createView()},{binding:1,resource:{buffer:c}}];a.aux&&l.push({binding:2,resource:a.aux.createView()}),a.proxy&&l.push({binding:3,resource:a.proxy.createView()}),a.airlight&&l.push({binding:4,resource:{buffer:a.airlight}}),a.residual&&l.push({binding:6,resource:a.residual.createView()});let u=a.residualOut?[r,a.residualOut]:[r],d=e.beginRenderPass({label:t,colorAttachments:u.map(e=>({view:e.createView(),loadOp:`clear`,storeOp:`store`}))});return d.setPipeline(s),d.setBindGroup(0,o.createBindGroup({layout:s.getBindGroupLayout(0),entries:l})),d.draw(3),d.end(),r},_=(e,t,n)=>{g(`box`,e,t,[n,1,0]),g(`box`,t,e,[n,0,1])};if(s.denoise){let e=this.texture(`f16TexA`,n,r),t=this.texture(`f16TexB`,n,r),a=fe(i,m);g(`denoiseH`,l,e,a,{residual:l,residualOut:t}),l=g(`denoiseV`,e,u(),a,{aux:l,residual:t})}if(s.haze){let t=(i.dehaze??0)/100,n=this.estimateAirlight(e,l),r=this.texture(`proxyA`,d,f),a=this.texture(`proxyB`,d,f),o=Math.max(2,Math.round(p*.06));if(t>0){let e=Math.max(1,Math.round(p*.015)),i=this.texture(`proxyLowA`,d,f),s=this.texture(`proxyLowB`,d,f);g(`hazeProxy`,l,r,[d,f],{airlight:n}),g(`minH`,r,a,[e]),g(`minV`,a,r,[e,.85*t],{residualOut:i}),g(`hazeBoxH`,r,a,[o],{residual:i,residualOut:s}),g(`hazeCoefficientsV`,a,r,[o],{residual:s})}else g(`lumaProxy`,l,r,[d,f]);_(r,a,o),l=g(`applyHaze`,l,u(),[t],{proxy:r,airlight:n})}if(s.detail){let e=(i.texture??0)/100,t=(i.clarity??0)/100,a=l,o=l;if(e){let e=k(Math.round(4*k(m/2048,.5,2)),2,8),t=this.texture(`f16TexA`,n,r);a=this.texture(`f16TexB`,n,r),g(`textureH`,l,t,[e]),g(`detailCoefficientsV`,t,a,[e,.015]),_(a,t,e)}if(t){let e=Math.max(2,Math.round(p*.04));o=this.texture(`proxyA`,d,f);let t=this.texture(`proxyB`,d,f);g(`lumaProxy`,l,o,[d,f]),g(`box`,o,t,[e,1,0]),g(`detailCoefficientsV`,t,o,[e,.04]),_(o,t,e)}let s=e*(e>0?1.15:.9),c=t*(t>0?.95:.85);l=g(`detailCombine`,l,u(),[s,c],{aux:a,proxy:o})}s.tail&&l===t&&(l=g(`postTail`,l,c,[0,0,0])),l!==t&&g(`postTail`,l,t,[i.saturation??0,i.vibrance??0,i.vignette??0])}destroy(){for(let e of this.textures.values())e.destroy();this.textures.clear();for(let e of this.uniforms)e.destroy();this.uniforms.length=0,this.airlightBuf?.destroy(),this.pipelines.clear()}},A=.35,j=.25,M=.13,N=1021;function P(e){let t=e.exposure_ev??0,n=(e.wb?.warm??0)/100,r=(e.wb?.tint??0)/100;return t===0&&n===0&&r===0?null:[2**(t+A*n+j*r),2**t,2**(t-A*n+j*r)]}function me(e){return!e.contrast&&!e.highlight&&!e.shadow}function he(e,t){let n=e;if(t.contrast){let e=t.contrast/100;n+=e*(n*n*(3-2*n)-n)}return t.highlight&&(n+=t.highlight/100*M*6.75*n*n*(1-n)),t.shadow&&(n+=t.shadow/100*M*6.75*n*(1-n)**2),Math.min(1,Math.max(0,n))}function F(e,t,n,r){let i=((2*e+t)*n-e*r)/(e+t);return Math.sign(i)===Math.sign(n)?Math.sign(n)!==Math.sign(r)&&Math.abs(i)>Math.abs(3*n)&&(i=3*n):i=0,i}function I(e,t){let n=e.length,r=[],i=[];for(let a=0;a<n-1;a++)r.push(e[a+1]-e[a]),i.push((t[a+1]-t[a])/r[a]);let a=Array(n).fill(0);if(n===2)a[0]=i[0],a[1]=i[0];else{for(let e=1;e<n-1;e++){if(i[e-1]*i[e]<=0)continue;let t=2*r[e]+r[e-1],n=r[e]+2*r[e-1];a[e]=(t+n)/(t/i[e-1]+n/i[e])}a[0]=F(r[0],r[1],i[0],i[1]),a[n-1]=F(r[n-2],r[n-3],i[n-2],i[n-3])}return i=>{let o=0;for(;o<n-2&&i>e[o+1];)o++;let s=(i-e[o])/r[o],c=s*s,l=c*s;return(2*l-3*c+1)*t[o]+(l-2*c+s)*r[o]*a[o]+(-2*l+3*c)*t[o+1]+(l-c)*r[o]*a[o+1]}}function ge(e){return!e||e.length<2||e.every(([e,t])=>e===t)?null:e}function L(e){let t=ge(e);if(!t)return null;let n=t.map(e=>e[0]),r=I(n,t.map(e=>e[1]));return e=>Math.min(255,Math.max(0,r(Math.min(n[n.length-1],Math.max(n[0],e)))))}function R(e,t){let n=L(t?.master),r=[t?.r,t?.g,t?.b].map(L),i=r.some(e=>e!==null);if(me(e)&&!n&&!i)return null;let a=i?3:1,o=new Float32Array(N*a);for(let t=0;t<N;t++){let i=he(255*t/1020/255,e)*255;for(let e=0;e<a;e++){let a=r[e]?.(i)??i;o[e*N+t]=n?.(a)??a}}return o}function z(e){return e.vertical!==0||e.horizontal!==0||e.distortion!==0}var B=Math.PI/180;function V(e){let t=1/Math.tan(13.5*B);return Math.tan(e/100*(30*B))/t}function H(e,t,n){let r=e.straighten*B;return{radial:-(e.distortion/100)*.35,sv:V(e.vertical),sh:-V(e.horizontal),cos:Math.cos(r),sin:Math.sin(r),halfDiag:Math.hypot(t,n)/2}}function U(e,t){let n=e/(t-1),r=Array.from({length:t},(e,t)=>t*n);return r[t-1]=e,r}function _e(e,t,n){let{radial:r,sv:i,sh:a,cos:o,sin:s,halfDiag:c}=H(e,t,n),l=[...U(t-1,80),...U(t-1,80),...Array(40).fill(0),...Array(40).fill(t-1)],u=[...Array(80).fill(0),...Array(80).fill(n-1),...U(n-1,40),...U(n-1,40)],d=1/0,f=1/0,p=-1/0,m=-1/0;for(let e=0;e<l.length;e++){let h=l[e]-(t-1)/2,g=u[e]-(n-1)/2,_=Math.hypot(h,g)/c,v=1+r*_*_;h*=v,g*=v;let y=h/(t/2),b=g/(n/2),x=1+i*b+a*y;y/=x,b/=x,h=t/2*y,g=n/2*b;let S=o*h-s*g,C=s*h+o*g;S<d&&(d=S),S>p&&(p=S),C<f&&(f=C),C>m&&(m=C)}let h=Math.floor(d-1.5),g=Math.floor(f-1.5);return{minx:h,miny:g,w:Math.max(1,Math.ceil(p+1.5)-h),h:Math.max(1,Math.ceil(m+1.5)-g)}}function W(e,t,n){return z(e)?{..._e(e,t,n),expanded:!0}:{minx:0,miny:0,w:t,h:n,expanded:!1}}function ve(e,t,n,r,i,a,o=H(e,t,n)){let s=r.minx+i+.5,c=r.miny+a+.5,l=o.cos*s+o.sin*c,u=-o.sin*s+o.cos*c,d=l/(t/2),f=u/(n/2),p=1-o.sh*d-o.sv*f;d/=p,f/=p;let m=t/2*d,h=n/2*f,g=Math.hypot(m,h)/o.halfDiag,_=g;if(Math.abs(o.radial)>=1e-8)for(let e=0;e<8;e++){let e=o.radial*_**3+_-g,t=3*o.radial*_**2+1;_-=e/(Math.abs(t)<1e-6?1:t)}let v=g>1e-8?_/g:1;return[m*v+(t-1)/2,h*v+(n-1)/2]}function ye(e,t,n,r){return n>=-.001&&r>=-.001&&n<=e-1+.001&&r<=t-1+.001}function G(e,t){return t%2?{w:e.h,h:e.w}:{w:e.w,h:e.h}}var K=240;function be(e){let t=Math.floor(e),n=e-t;return n<.5?t:n>.5?t+1:t%2==0?t:t+1}function xe(e,t){return U(e-1,t).map(e=>Math.trunc(e))}function Se(e,t,n){let r=new Int32Array(t),i=[0,0,0,0],a=0,o=[];for(let s=0;s<n;s++){for(let n=0;n<t;n++)r[n]=e[s*t+n]?r[n]+1:0;o.length=0,o.push(-1);for(let e=0;e<=t;e++){let n=e<t?r[e]:0;for(;o[o.length-1]!==-1&&r[o[o.length-1]]>n;){let t=r[o.pop()],n=o[o.length-1],c=e-n-1;t*c>a&&(a=t*c,i=[n+1,s-t+1,c,t])}o.push(e)}}return i}function Ce(e,t,n){let r=(e.rotate90%4+4)%4,i=W(e,t,n),{w:a,h:o}=G(i,r),s=H(e,t,n),c=(o,c)=>{let l=e.flip?a-1-c:c,u=l,d=o;r===1?(u=i.w-1-o,d=l):r===2?(u=i.w-1-l,d=i.h-1-o):r===3&&(u=o,d=i.h-1-l);let[f,p]=i.expanded?ve(e,t,n,i,u,d,s):we(e,t,n,u,d);return ye(t,n,f,p)},l=Math.max(o,a);if(l<=K){let e=new Uint8Array(a*o),t=!0;for(let n=0;n<o;n++)for(let r=0;r<a;r++)t=(e[n*a+r]=+!!c(n,r))!=0&&t;if(t)return[0,0,1,1];let[n,r,i,s]=Se(e,a,o);return i<=0||s<=0?[0,0,1,1]:[n/a,r/o,i/a,s/o]}let u=K/l,d=Math.max(2,be(o*u)),f=Math.max(2,be(a*u)),p=xe(o,d),m=xe(a,f),h=new Uint8Array(f*d);for(let e=0;e<d;e++)for(let t=0;t<f;t++)h[e*f+t]=+!!c(p[e],m[t]);let[g,_,v,y]=Se(h,f,d);if(v<=0||y<=0)return[0,0,1,1];let b=Math.trunc(g/f*a)+1,x=Math.trunc(_/d*o)+1,S=Math.max(b+1,Math.trunc((g+v)/f*a)-1),C=Math.max(x+1,Math.trunc((_+y)/d*o)-1);return[b/a,x/o,(S-b)/a,(C-x)/o]}function we(e,t,n,r,i){if(Math.abs(e.straighten)<1e-9)return[r,i];let a=e.straighten*B,o=Math.cos(a),s=Math.sin(a),c=(t-1)/2,l=(n-1)/2,u=r-c,d=i-l;return[o*u+s*d+c,-s*u+o*d+l]}var q={shadowMax:2,highlightMin:253},J=262144,Y=1026;function X(e,t,n=J){let r=Math.max(1,Math.floor(Math.sqrt(e*t/n)));for(;Math.ceil(e/r)*Math.ceil(t/r)>n;)r+=1;return r}function Z(e,t,n){if(!n)return[0,0,e,t];let r=(e,t,n)=>Math.min(n,Math.max(t,e)),i=r(Math.round(n[0]*e),0,e-1),a=r(Math.round(n[1]*t),0,t-1);return[i,a,r(Math.round((n[0]+n[2])*e),i+1,e),r(Math.round((n[1]+n[3])*t),a+1,t)]}var Te=72,Ee=640<<20,Q=42/255;function De(e,t){return G(W(e,t.w,t.h),(e.rotate90%4+4)%4)}function $(e,t){return e.box?{w:e.box[2],h:e.box[3]}:De(e,t)}function Oe(e,t){return e.map(e=>[0,1,2].map(n=>e[0]*t[0][n]+e[1]*t[1][n]+e[2]*t[2][n]))}var ke=class t{device;info;sources=/* @__PURE__ */ new Map;bakes=/* @__PURE__ */ new Map;luts=/* @__PURE__ */ new Map;canvas=null;context=null;format;colorPipe;pairColorPipe;geoPipe;presentPipe;binPipe;histPipe;uniform;pairUniform;geoUniform;presentUniform;histUniform;histTotal;histStage;toneBuf;dummyLut;dummyLut8;dummy2d;sampler;colorTex=null;geoTex=null;finalTex=null;current=null;look={recipe:null,recipe2:null,lut:null,lutStrength:1,adjust:{},curve:null};geometry={straighten:0,rotate90:0,flip:!1,vertical:0,horizontal:0,distortion:0,box:null};dirtyColor=!0;dirtyGeo=!0;dirtyCreative=!1;colorKey=JSON.stringify(this.look);geoKey=JSON.stringify(this.geometry);creativeKey=null;raf=0;histBusy=!1;clipOverlay={shadow:!1,highlight:!1};displayAspect=null;presentBoost=1;version=0;lost=!1;hdr;creative;spatial;scope;onFrame=null;onLost=null;static async create(){if(!(`gpu`in navigator)||!navigator.gpu)return null;let e=await navigator.gpu.requestAdapter({powerPreference:`high-performance`});if(!e)return null;let n=await e.requestDevice({requiredLimits:{maxStorageBufferBindingSize:e.limits.maxStorageBufferBindingSize,maxBufferSize:e.limits.maxBufferSize}}),r=new t(n,e);for(let e of await r.compileMessages())if(e.type===`error`)throw Error(`WGSL ${e.lineNum}: ${e.message}`);return r}modules;constructor(t,n){this.device=t;let r=n.info;this.info={vendor:r.vendor,architecture:r.architecture,description:r.description,fallback:!!r.isFallbackAdapter},this.format=navigator.gpu.getPreferredCanvasFormat(),t.lost.then(e=>{this.lost=!0,this.onLost?.(e.message||e.reason||`lost`)});let i=e=>t.createShaderModule({code:e}),o=i(e+`// 第一遍：源图（RAW 码值或相机 JPG）→ 颜色层，未拉直、未裁切。rgba8unorm 存整数码值。
@group(1) @binding(0) var proxy: texture_2d<f32>;
@group(1) @binding(1) var jpgTex: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let pix = vec2i(pos.xy);
  let mode = u32(p.flags.y);
  var codes = vec3f(0.0);
  var jpg = vec3f(0.0);
  if (mode == 3u || mode == 4u) {
    jpg = floor(textureLoad(jpgTex, pix, 0).xyz * 255.0 + 0.5);
  } else {
    codes = textureLoad(proxy, pix, 0).xyz;
  }
  return vec4f(colorChain(codes, jpg, vec2f(pix)) / 255.0, 1.0);
}
`),s=u(t,e),c=i(`// 第二遍：纠正（拉直，或透视 / 畸变）→ 90° 旋转 / 水平翻转 → 裁切框，1:1 写进成片纹理（读回和 Python 逐像素比较的就是它）。
// finish/geometry.py：_straighten_coords、_expanded_coords + _sample（双线性后 +0.5 取整，FILL = 1B1C1F），_rot_flip（np.rot90 逆时针、fliplr）。
struct G {
  src: vec4f,   // 颜色层宽、高；旋转后画布宽、高
  geo: vec4f,   // cos、sin、90° 次数（0..3）、翻转
  box: vec4f,   // 裁切框（旋转后画布的像素）：x、y、w、h
  lens: vec4f,  // 径向系数、垂直系数、水平系数、半对角线（_lens）
  org: vec4f,   // 透视 / 畸变的画布原点 x、y，是否透视 / 畸变（1 = 是）
};
@group(0) @binding(0) var<uniform> g: G;
@group(0) @binding(1) var colorTex: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

fn texel(x: i32, y: i32) -> vec3f { return textureLoad(colorTex, vec2i(x, y), 0).xyz * 255.0; }

// _sample：取样位置 (sx, sy) 在颜色层里双线性取样；超出有效区（边缘留 1e-3 像素）是 FILL
fn sampleAt(sx: f32, sy: f32) -> vec4f {
  let W = g.src.x;
  let H = g.src.y;
  // f32 坐标：落在有效区边界 1e-4 像素以内的个别像素，可能与 Python（float64）判断不同。NaN（分母为零）也落到这里
  if (!(sx >= -1e-3 && sy >= -1e-3 && sx <= W - 1.0 + 1e-3 && sy <= H - 1.0 + 1e-3)) {
    return vec4f(27.0, 28.0, 31.0, 1.0);
  }
  let fx = floor(sx);
  let fy = floor(sy);
  let x0 = clamp(i32(fx), 0, i32(W) - 1);
  let y0 = clamp(i32(fy), 0, i32(H) - 1);
  let x1 = min(x0 + 1, i32(W) - 1);
  let y1 = min(y0 + 1, i32(H) - 1);
  let tx = sx - fx;
  let ty = sy - fy;
  let s = texel(x0, y0) * ((1.0 - tx) * (1.0 - ty)) + texel(x1, y0) * (tx * (1.0 - ty)) + texel(x0, y1) * ((1.0 - tx) * ty) + texel(x1, y1) * (tx * ty);
  return vec4f(floor(clamp(s + 0.5, vec3f(0.0), vec3f(255.0))), 1.0);
}

// 透视 / 畸变：输出画布上的点 (X, Y) → 颜色层里的取样位置（_expanded_coords：先逆透视，再用 8 步牛顿法逆径向畸变）
fn expanded(X: f32, Y: f32) -> vec4f {
  let W = g.src.x;
  let H = g.src.y;
  let ox = g.org.x + X + 0.5;
  let oy = g.org.y + Y + 0.5;
  let rx = g.geo.x * ox + g.geo.y * oy;
  let ry = -g.geo.y * ox + g.geo.x * oy;
  var nx = rx / (W / 2.0);
  var ny = ry / (H / 2.0);
  let denom = 1.0 - g.lens.z * nx - g.lens.y * ny;
  nx = nx / denom;
  ny = ny / denom;
  let cx = nx * (W / 2.0);
  let cy = ny * (H / 2.0);
  let rOut = length(vec2f(cx, cy)) / g.lens.w;
  var rSrc = rOut;
  if (abs(g.lens.x) >= 1e-8) {
    for (var i = 0; i < 8; i++) {
      let f = g.lens.x * rSrc * rSrc * rSrc + rSrc - rOut;
      let df = 3.0 * g.lens.x * rSrc * rSrc + 1.0;
      rSrc = rSrc - f / select(df, 1.0, abs(df) < 1e-6);
    }
  }
  let scale = select(1.0, rSrc / rOut, rOut > 1e-8);
  return sampleAt(cx * scale + (W - 1.0) / 2.0, cy * scale + (H - 1.0) / 2.0);
}

// 拉直：输出画布上的点 (X, Y) → 在颜色层里取样
fn straightened(X: f32, Y: f32) -> vec4f {
  let W = g.src.x;
  let H = g.src.y;
  if (g.org.z > 0.5) { return expanded(X, Y); }
  if (g.geo.x == 1.0 && g.geo.y == 0.0) {
    return vec4f(texel(i32(X), i32(Y)), 1.0);
  }
  let dx = X - (W - 1.0) / 2.0;
  let dy = Y - (H - 1.0) / 2.0;
  return sampleAt(g.geo.x * dx + g.geo.y * dy + (W - 1.0) / 2.0, -g.geo.y * dx + g.geo.x * dy + (H - 1.0) / 2.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // 成片像素 → 旋转后画布的整数像素
  var cx = g.box.x + floor(pos.x);
  let cy = g.box.y + floor(pos.y);
  if (g.geo.w > 0.5) { cx = g.src.z - 1.0 - cx; }
  // np.rot90(a, k) 的逆映射：输出 [i, j] ← 输入（W、H 是旋转之前画布的宽高；没有透视、畸变时就是颜色层的宽高）
  let k = u32(g.geo.z);
  let odd = (k & 1u) == 1u;
  let W = select(g.src.z, g.src.w, odd);
  let H = select(g.src.w, g.src.z, odd);
  var X = cx;
  var Y = cy;
  if (k == 1u) { X = W - 1.0 - cy; Y = cx; }
  else if (k == 2u) { X = W - 1.0 - cx; Y = H - 1.0 - cy; }
  else if (k == 3u) { X = cy; Y = H - 1.0 - cx; }
  return vec4f(straightened(X, Y).xyz / 255.0, 1.0);
}
`),l=i(`// 第三遍：成片纹理 → 画布。按显示比例缩放；缩小时 2×2 超采样，避免锯齿。只影响显示，不影响读回。
// 溢出提示（J）：把暗部压死的点盖成蓝色、高光溢出的点盖成红色。判定与 histogram_math.js 的 isCrushed / isBlown 相同
// （码值 ≤ clip.x 或 ≥ clip.y），颜色与 SHADOW_RGB / HIGHLIGHT_RGB 相同。
struct V {
  map: vec4f,   // 画布像素 → 成片像素：横向缩放、偏移 x、偏移 y、背景灰度
  size: vec4f,  // 成片宽、高、纵向缩放（和横向相同，除非成片按另一个宽高比显示）
  clip: vec4f,  // 暗部上限 + 0.5、高光下限 − 0.5（码值）、盖暗部（1）、盖高光（1）
};
@group(0) @binding(0) var<uniform> v: V;
@group(0) @binding(1) var finalTex: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let sc = vec2f(v.map.x, v.size.z);
  let s = max(sc.x, sc.y);
  let q = (pos.xy - v.map.yz) * sc;  // 成片像素坐标（左上角为 0）
  if (q.x < 0.0 || q.y < 0.0 || q.x > v.size.x || q.y > v.size.y) { return vec4f(vec3f(v.map.w), 1.0); }
  let inv = 1.0 / v.size.xy;
  var c: vec3f;
  if (s > 1.25) {
    let d = sc * 0.25;
    c = (textureSampleLevel(finalTex, smp, (q + vec2f(-d.x, -d.y)) * inv, 0.0).xyz
       + textureSampleLevel(finalTex, smp, (q + vec2f(d.x, -d.y)) * inv, 0.0).xyz
       + textureSampleLevel(finalTex, smp, (q + vec2f(-d.x, d.y)) * inv, 0.0).xyz
       + textureSampleLevel(finalTex, smp, (q + d) * inv, 0.0).xyz) * 0.25;
  } else {
    c = textureSampleLevel(finalTex, smp, q * inv, 0.0).xyz;
  }
  let code = c * 255.0;
  if (v.clip.z > 0.5 && max(code.x, max(code.y, code.z)) < v.clip.x) { return vec4f(40.0 / 255.0, 110.0 / 255.0, 1.0, 1.0); }
  if (v.clip.w > 0.5 && min(code.x, min(code.y, code.z)) > v.clip.y) { return vec4f(1.0, 50.0 / 255.0, 40.0 / 255.0, 1.0); }
  return vec4f(c, 1.0);
}
`),d=i(`// RAW 条带字节 → 半分辨率白平衡码值（raw/codes.py half_res_codes：裁切窗口内每个 2×2 同色取平均 / AsShotNeutral × 4095，不去马赛克），
// 再按 Orientation 转正（raw/codes.py orient_array）。输出 rgba32float。
struct R {
  crop: vec4f,    // 裁切窗口：y0、x0、高、宽（RAW 平面坐标）
  wb: vec4f,      // 4095 / AsShotNeutral（R、G、B）
  info: vec4f,    // 每行字节数、位深（12 / 16）、大端（1）、方向（1..8）
  phase: vec4f,   // 裁切窗口第一个 2×2 的颜色（行优先）
  black: vec4f,   // 黑电平：相对 ActiveArea 的 (y%2, x%2) 四个值（行优先）
  level: vec4f,   // 白电平、ActiveArea 顶、ActiveArea 左
};
@group(0) @binding(0) var<uniform> r: R;
@group(0) @binding(1) var<storage, read> raw: array<u32>;
@group(0) @binding(2) var outTex: texture_storage_2d<rgba32float, write>;

fn byteAt(i: u32) -> u32 { return (raw[i >> 2u] >> ((i & 3u) * 8u)) & 255u; }

fn sample(y: u32, x: u32) -> f32 {
  let rb = u32(r.info.x);
  var v: u32;
  if (r.info.y == 16.0) {
    let b = y * rb + x * 2u;
    if (r.info.z > 0.5) { v = (byteAt(b) << 8u) | byteAt(b + 1u); } else { v = byteAt(b) | (byteAt(b + 1u) << 8u); }
  } else {
    let b = y * rb + (x >> 1u) * 3u;
    if ((x & 1u) == 0u) { v = (byteAt(b) << 4u) | (byteAt(b + 1u) >> 4u); } else { v = ((byteAt(b + 1u) & 15u) << 8u) | byteAt(b + 2u); }
  }
  let ry = (y - u32(r.level.y)) & 1u;
  let rx = (x - u32(r.level.z)) & 1u;
  let black = r.black[ry * 2u + rx];
  return (f32(v) - black) / (r.level.x - black);
}

@compute @workgroup_size(16, 16) fn main(@builtin(global_invocation_id) id: vec3u) {
  let w2 = u32(r.crop.w) / 2u;
  let h2 = u32(r.crop.z) / 2u;
  let o = u32(r.info.w);
  let swap = o >= 5u;
  let wo = select(w2, h2, swap);
  let ho = select(h2, w2, swap);
  if (id.x >= wo || id.y >= ho) { return; }
  let i = id.y;
  let j = id.x;
  // 输出 [i, j] ← 存储 [rr, cc]（与 orient_array 的 numpy 写法一一对应）
  var rr = i; var cc = j;
  switch o {
    case 2u: { cc = w2 - 1u - j; }
    case 3u: { rr = h2 - 1u - i; cc = w2 - 1u - j; }
    case 4u: { rr = h2 - 1u - i; }
    case 5u: { rr = j; cc = i; }
    case 6u: { rr = h2 - 1u - j; cc = i; }
    case 7u: { rr = h2 - 1u - j; cc = w2 - 1u - i; }
    case 8u: { rr = j; cc = w2 - 1u - i; }
    default: {}
  }
  let y = u32(r.crop.x) + rr * 2u;
  let x = u32(r.crop.y) + cc * 2u;
  var sum = vec3f(0.0);
  var cnt = vec3f(0.0);
  for (var a = 0u; a < 2u; a++) {
    for (var b = 0u; b < 2u; b++) {
      let c = u32(r.phase[a * 2u + b]);
      sum[c] += sample(y + a, x + b);
      cnt[c] += 1.0;
    }
  }
  textureStore(outTex, vec2i(i32(j), i32(i)), vec4f(sum / cnt * r.wb.xyz, 0.0));
}
`),f=i(`// 直方图：在成片纹理上按网格取样，数红、绿、蓝、亮度各 256 档，再数"暗部压死""高光溢出"的点。
// 取样点 = 矩形 (x0, y0) 起，横竖每隔 stride 个像素一个，共 nx × ny 个；取法、亮度公式和溢出判定
// 与 web/assets/histogram_math.js 的 countRGBA 完全一致（tests/test_histogram_gpu.py 用 numpy 逐个核对）。
// 每个工作组先在组内数一份，最后再并进全局，全局原子操作不会成为瓶颈。
struct H {
  grid: vec4u,   // x0、y0、nx、ny
  rule: vec4u,   // 间隔、暗部上限、高光下限、0
};
@group(0) @binding(0) var<uniform> u: H;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> total: array<atomic<u32>, 1026>;
var<workgroup> part: array<atomic<u32>, 1026>;

// 派发 8 × 8 个工作组、每组 16 × 16 个线程 = 128 × 128 个线程，每个线程隔 128 个格点取一个
const THREADS: u32 = 128u;

@compute @workgroup_size(16, 16) fn main(
  @builtin(local_invocation_index) li: u32,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wg: vec3u,
) {
  for (var i = li; i < 1026u; i += 256u) { atomicStore(&part[i], 0u); }
  workgroupBarrier();
  let stride = u.rule.x;
  for (var j = wg.y * 16u + lid.y; j < u.grid.w; j += THREADS) {
    for (var i = wg.x * 16u + lid.x; i < u.grid.z; i += THREADS) {
      let p = vec2i(vec2u(u.grid.x + i * stride, u.grid.y + j * stride));
      let c = vec3u(round(textureLoad(src, p, 0).xyz * 255.0));
      atomicAdd(&part[c.x], 1u);
      atomicAdd(&part[256u + c.y], 1u);
      atomicAdd(&part[512u + c.z], 1u);
      atomicAdd(&part[768u + (2126u * c.x + 7152u * c.y + 722u * c.z + 5000u) / 10000u], 1u);
      if (max(c.x, max(c.y, c.z)) <= u.rule.y) { atomicAdd(&part[1024], 1u); }
      if (min(c.x, min(c.y, c.z)) >= u.rule.z) { atomicAdd(&part[1025], 1u); }
    }
  }
  workgroupBarrier();
  for (var i = li; i < 1026u; i += 256u) {
    let n = atomicLoad(&part[i]);
    if (n != 0u) { atomicAdd(&total[i], n); }
  }
}
`);this.hdr=new a(t),this.creative=new se(t),this.spatial=new pe(this.device),this.colorPipe=t.createRenderPipeline({layout:`auto`,vertex:{module:o,entryPoint:`vs`},fragment:{module:o,entryPoint:`fs`,targets:[{format:`rgba8unorm`}]}}),this.pairColorPipe=s.pipeline,this.geoPipe=t.createRenderPipeline({layout:`auto`,vertex:{module:c,entryPoint:`vs`},fragment:{module:c,entryPoint:`fs`,targets:[{format:`rgba8unorm`}]}}),this.presentPipe=t.createRenderPipeline({layout:`auto`,vertex:{module:l,entryPoint:`vs`},fragment:{module:l,entryPoint:`fs`,targets:[{format:this.format}]}}),this.binPipe=t.createComputePipeline({layout:`auto`,compute:{module:d,entryPoint:`main`}}),this.histPipe=t.createComputePipeline({layout:`auto`,compute:{module:f,entryPoint:`main`}}),this.scope=new re(t,this.format,this.histPipe),this.modules=[o,s.module,c,l,d,f,this.hdr.module,this.spatial.module,this.creative.module,...this.scope.modules];let p=e=>t.createBuffer({size:e,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});this.uniform=p(288),this.pairUniform=s.uniform,this.geoUniform=p(80),this.presentUniform=p(48),this.histUniform=p(32),this.histTotal=t.createBuffer({size:Y*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST}),this.histStage=t.createBuffer({size:Y*4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}),this.toneBuf=t.createBuffer({size:N*3*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST}),this.dummyLut=t.createTexture({size:[2,2,2],dimension:`3d`,format:`rgba32float`,usage:GPUTextureUsage.TEXTURE_BINDING}),this.dummyLut8=t.createTexture({size:[1,1,1],dimension:`3d`,format:`rgba8unorm`,usage:GPUTextureUsage.TEXTURE_BINDING}),this.dummy2d=t.createTexture({size:[1,1],format:`rgba8unorm`,usage:GPUTextureUsage.TEXTURE_BINDING}),this.sampler=t.createSampler({magFilter:`linear`,minFilter:`linear`})}async compileMessages(){let e=[];for(let t of this.modules)e.push(...(await t.getCompilationInfo()).messages);return e}get isLost(){return this.lost}hasSource(e){return this.sources.has(e)}sourceSize(e){let t=this.sources.get(e);return t?{w:t.w,h:t.h}:null}hasBake(e){return this.bakes.has(e)}hasLut(e){return this.luts.has(e)}checkRawLimits(e,t,n){let r=this.device.limits;if(r){if(r.maxStorageBufferBindingSize&&e>r.maxStorageBufferBindingSize)throw Error(`raw_exceeds_storage_limit`);if(r.maxBufferSize&&e>r.maxBufferSize)throw Error(`raw_exceeds_buffer_limit`);if(r.maxTextureDimension2D&&(t>r.maxTextureDimension2D||n>r.maxTextureDimension2D))throw Error(`raw_exceeds_texture_limit`)}}async binRaw(e,t){let n=this.device,r=e.strips.reduce((e,[,t])=>e+t,0),i=Math.ceil(r/4)*4,a=Math.floor(e.crop[3]/2),o=Math.floor(e.crop[2]/2),s=e.orientation>=5,c=s?o:a,l=s?a:o;this.checkRawLimits(i,c,l);let u=new Uint8Array(i),d=0;for(let[n,r]of e.strips)u.set(new Uint8Array(t,n,r),d),d+=r;let f=n.createBuffer({size:u.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});n.queue.writeBuffer(f,0,u);let p=n.createTexture({size:[c,l],format:`rgba32float`,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING}),m=/* @__PURE__ */ new Float32Array(24);m.set(e.crop,0),m.set(e.wb,4),m.set([e.row_bytes,e.bps,+!!e.big_endian,e.orientation],8),m.set(e.phase,12),m.set(e.black,16),m.set([e.white,e.active[0],e.active[1],0],20);let h=n.createBuffer({size:m.byteLength,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});n.queue.writeBuffer(h,0,m);try{let e=n.createCommandEncoder(),t=e.beginComputePass();t.setPipeline(this.binPipe),t.setBindGroup(0,n.createBindGroup({layout:this.binPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:h}},{binding:1,resource:{buffer:f}},{binding:2,resource:p.createView()}]})),t.dispatchWorkgroups(Math.ceil(c/16),Math.ceil(l/16)),t.end(),n.queue.submit([e.finish()]),await n.queue.onSubmittedWorkDone()}catch(e){throw p.destroy(),e}finally{f.destroy(),h.destroy()}return{tex:p,w:c,h:l}}async addRaw(e,t,n,r,i=null){let{tex:a,w:o,h:s}=await this.binRaw(t,n);this.putSource({key:e,kind:`raw`,tex:a,w:o,h:s,bytes:o*s*16,scene:r,sceneGr4:i})}checkPairLimits(e){d(this.device.limits,e)}async addPairRaw(e,t,n,r){this.putSource(await f(this.device.limits,(e,t)=>this.binRaw(e,t),e,t,n,r))}addJpg(e,t){let n=this.device.createTexture({size:[t.width,t.height],format:`rgba8unorm`,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});this.device.queue.copyExternalImageToTexture({source:t},{texture:n},[t.width,t.height]),this.putSource({key:e,kind:`jpg`,tex:n,w:t.width,h:t.height,bytes:t.width*t.height*4,scene:null})}destroySource(e){e.tex.destroy(),e.tex2?.destroy()}putSource(e){let t=this.sources.get(e.key);t&&this.destroySource(t),this.sources.delete(e.key),this.sources.set(e.key,e);let n=0;for(let e of this.sources.values())n+=e.bytes;for(let[t,r]of this.sources)n<=Ee||r===e||r===this.current||(this.destroySource(r),this.sources.delete(t),n-=r.bytes)}addBake(e,t,n){let r=this.bakes.get(e);r&&(r.buf.destroy(),this.bakes.delete(e));let i=this.device.createBuffer({size:n.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});this.device.queue.writeBuffer(i,0,n),this.bakes.set(e,{meta:t,buf:i}),(e===this.look.recipe||e===this.look.recipe2)&&(this.dirtyColor=!0),this.trim(this.bakes,64,e=>e.buf.destroy(),this.look.recipe,this.look.recipe2??null)}addLut(e,t,n){let r=this.luts.get(e);r&&(r.tex.destroy(),this.luts.delete(e));let i=t.n,a=!!t.table8,o=this.device.createTexture({size:[i,i,i],dimension:`3d`,format:a?`rgba8unorm`:`rgba32float`,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});this.device.queue.writeTexture({texture:o},n,{bytesPerRow:i*(a?4:16),rowsPerImage:i},[i,i,i]),this.luts.set(e,{meta:t,tex:o}),e===this.look.lut&&(this.dirtyColor=!0),this.trim(this.luts,3,e=>e.tex.destroy())}clearLuts(){for(let e of this.luts.values())e.tex.destroy();this.luts.clear(),this.look.lut!==null&&(this.look.lut=null,this.dirtyColor=!0,this.schedule())}trim(e,t,n,r=null,i=null){for(let[a,o]of e){if(e.size<=t)break;a!==r&&a!==i&&(n(o),e.delete(a))}}attach(e){this.canvas!==e&&(this.canvas=e,this.context=e.getContext(`webgpu`),this.configureContext(),this.dirtyGeo=!0,this.schedule())}detach(){this.raf&&cancelAnimationFrame(this.raf),this.raf=0,this.context?.unconfigure(),this.canvas=null,this.context=null}setOutput(e){this.hdr.set(e),this.configureContext(),this.schedule()}hdrGainCount(){return this.hdr.textureCount}configureContext(){this.context&&(this.hdr.active?this.context.configure({device:this.device,format:`rgba16float`,alphaMode:`opaque`,colorSpace:`srgb`,toneMapping:{mode:`extended`}}):this.context.configure({device:this.device,format:this.format,alphaMode:`opaque`}))}show(e){let t=this.sources.get(e);return t?(this.sources.delete(e),this.sources.set(e,t),this.current!==t&&(this.current=t,this.dirtyColor=!0,this.dirtyGeo=!0,this.schedule()),!0):!1}setLook(e){Object.assign(this.look,e),`recipe`in e&&!(`recipe2`in e)&&(this.look.recipe2=null);let{creative:t,...n}=this.look,r=JSON.stringify(n),i=E(t)?JSON.stringify(t):null;r!==this.colorKey&&(this.dirtyColor=!0),i!==this.creativeKey&&((i===null||this.creativeKey===null)&&(this.dirtyGeo=!0),this.dirtyCreative=!0),this.colorKey=r,this.creativeKey=i,this.schedule()}setGeometry(e){Object.assign(this.geometry,e);let t=JSON.stringify(this.geometry);t!==this.geoKey&&(this.dirtyGeo=!0),this.geoKey=t,this.schedule()}setDisplayAspect(e){let t=e!==null&&Number.isFinite(e)&&e>0?e:null;t!==this.displayAspect&&(this.displayAspect=t,this.schedule())}setPresentBoost(e){let t=Number.isFinite(e)&&e>1?Math.min(e,8):1;Math.abs(t-this.presentBoost)<.001||(this.presentBoost=t,this.schedule())}currentKey(){return this.current?this.current.key:null}layerSize(){return this.current?{w:this.current.w,h:this.current.h}:null}canvasSize(){let e=this.current;return e?De(this.geometry,e):null}dual=null;setDualSlot(e,t){this.dual??=new T(this.device),this.dual.upload(e,t),this.dirtyGeo=!0,this.schedule()}setDual(e){this.dual??=new T(this.device),this.dual.set(e)&&(this.dirtyGeo=!0,this.schedule())}clearDual(){this.dual&&(this.dual.destroy(),this.dual=null,this.geoTex?.destroy(),this.geoTex=null,this.finalTex?.destroy(),this.finalTex=null,this.creative.destroy(),this.dirtyColor=this.dirtyGeo=!0,this.schedule())}finalSize(){if(this.dual)return this.dual.size();let e=this.current;return e?$(this.geometry,e):null}schedule(){this.raf||!this.canvas||this.lost||(this.raf=requestAnimationFrame(()=>{this.raf=0,this.frame()}))}lutState(e,t=this.look){let n=t.lut?this.luts.get(t.lut)??null:null;return e.kind===`jpg`?{mode:n?4:3,lut:n}:n?{mode:n.meta.display?1:2,lut:n}:{mode:0,lut:null}}writeUniform(e,t,n,r,i=this.look){let a=i.adjust,o=new Float32Array(Te),s=P(a)??[1,1,1];o.set([...s,0],0);let c=R(a,i.curve);c&&this.device.queue.writeBuffer(this.toneBuf,0,c);let l=!!(a.exposure_ev||a.wb?.warm||a.wb?.tint||c);if(o.set([c?c.length/N:0,r,+!!l,i.lutStrength],4),o.set([a.black_point??0,a.saturation??0,a.vibrance??0,a.vignette??0],8),o.set([e.w,e.h,a.whites??0,+!!O(a)],12),t&&(o.set([t.meta.origin[0],t.meta.origin[1],1/t.meta.step,t.meta.nx],16),o.set([t.meta.ny,0,0,0],20)),n&&!n.meta.table8){let t=n.meta;o.set([t.input_space_id,t.output_space_id,t.n,+!!t.input_legal],24),o.set([...t.domain_min,0],28),o.set([...t.domain_max,0],32),o.set([t.range3[0],t.range3[1],+!!t.output_legal,0],36);let r=[[0,0,0],[0,0,0],[0,0,0]],a=[0,0,0],s=i.lutGr4Bridge&&e.sceneGr4?e.sceneGr4:e.scene;if(s){r=Oe(t.xyz_to_input,s.A);let e=s.b;a=t.xyz_to_input.map(t=>t[0]*e[0]+t[1]*e[1]+t[2]*e[2])}for(let e=0;e<3;e++)o.set([...r[e],a[e]],40+e*4);for(let e=0;e<3;e++)o.set([...t.out_to_srgb[e],0],52+e*4)}this.device.queue.writeBuffer(this.uniform,0,o)}ensureTextures(e,t,n){let r=this.device;this.colorTex&&this.colorTex.width===e.w&&this.colorTex.height===e.h||(this.colorTex?.destroy(),this.colorTex=r.createTexture({size:[e.w,e.h],format:`rgba8unorm`,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING}),this.dirtyColor=!0),this.finalTex&&this.finalTex.width===t&&this.finalTex.height===n||(this.finalTex?.destroy(),this.finalTex=r.createTexture({size:[t,n],format:`rgba8unorm`,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC}),this.dirtyGeo=!0)}encodeColor(e,t,n=this.look,r=this.colorTex){if(!r)return!1;if(!O(n.adjust))return this.encodeColorPass(e,t,n,r);let i=this.spatial.colorTarget(r,t.w,t.h,n.adjust);return this.encodeColorPass(e,t,n,i)?(this.spatial.encode(e,r,t.w,t.h,n.adjust,i),!0):!1}encodeColorPass(e,t,n,r){if(t.kind===`pair-raw`)return h({device:this.device,pipeline:this.pairColorPipe,uniform:this.uniform,pairUniform:this.pairUniform,toneBuf:this.toneBuf,dummyLut:this.dummyLut,dummyLut8:this.dummyLut8,bakes:this.bakes,lutState:e=>this.lutState(t,e),writeMainUniform:(e,r,i)=>this.writeUniform(t,e,r,i,n)},e,t,n,r);let{mode:i,lut:a}=this.lutState(t,n),o=i===0||i===1,s=n.recipe?this.bakes.get(n.recipe)??null:null;if(o&&!s||n.lut&&!a||i===2&&!t.scene)return!1;this.writeUniform(t,s,a,i,n);let c=this.device,l=s??this.bakes.values().next().value,u=l?l.buf:this.toneBuf,d=c.createBindGroup({layout:this.colorPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.uniform}},{binding:1,resource:{buffer:u}},{binding:2,resource:{buffer:this.toneBuf}},{binding:3,resource:(a&&!a.meta.table8?a.tex:this.dummyLut).createView({dimension:`3d`})},{binding:4,resource:(a&&a.meta.table8?a.tex:this.dummyLut8).createView({dimension:`3d`})}]}),f=t.kind===`raw`?t.tex.createView():this.dummyRawView(),p=t.kind===`jpg`?t.tex.createView():this.dummy2d.createView(),m=c.createBindGroup({layout:this.colorPipe.getBindGroupLayout(1),entries:[{binding:0,resource:f},{binding:1,resource:p}]}),g=e.beginRenderPass({colorAttachments:[{view:r.createView(),loadOp:`clear`,storeOp:`store`,clearValue:[0,0,0,1]}]});return g.setPipeline(this.colorPipe),g.setBindGroup(0,d),g.setBindGroup(1,m),g.draw(3),g.end(),!0}dummyRaw=null;dummyRawView(){return this.dummyRaw??=this.device.createTexture({size:[1,1],format:`rgba32float`,usage:GPUTextureUsage.TEXTURE_BINDING}),this.dummyRaw.createView()}encodeGeo(e,t,n,r,i=this.colorTex,a=this.finalTex,o=this.geometry){let s=o.straighten*Math.PI/180,c=(o.rotate90%4+4)%4,l=W(o,t.w,t.h),{w:u,h:d}=G(l,c),f=o.box??[0,0,u,d],p=Math.abs(o.straighten)<1e-9,m=H(o,t.w,t.h);this.device.queue.writeBuffer(this.geoUniform,0,new Float32Array([t.w,t.h,u,d,p?1:Math.cos(s),p?0:Math.sin(s),c,+!!o.flip,f[0],f[1],f[2],f[3],m.radial,m.sv,m.sh,m.halfDiag,l.minx,l.miny,+!!l.expanded,0]));let h=e.beginRenderPass({colorAttachments:[{view:a.createView(),loadOp:`clear`,storeOp:`store`,clearValue:[0,0,0,1]}]});h.setPipeline(this.geoPipe),h.setBindGroup(0,this.device.createBindGroup({layout:this.geoPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.geoUniform}},{binding:1,resource:i.createView()}]})),h.draw(3),h.end()}encodePresent(e,t,n){let r=this.canvas,a=window.devicePixelRatio||1,o=a;if(this.presentBoost>1){let e=Math.max(1,r.clientWidth*a,r.clientHeight*a),i=Math.min(4096,this.device.limits.maxTextureDimension2D||4096);o=a*Math.max(1,Math.min(this.presentBoost,Math.max(t/Math.max(1,r.clientWidth*a),n/Math.max(1,r.clientHeight*a)),i/e))}if(this.dual){let{clientWidth:e,clientHeight:t}=r;o=Math.min(o,2048/Math.max(1,e,t),Math.sqrt(18e5/Math.max(1,e*t)))}let s=Math.max(1,Math.round(r.clientWidth*o)),c=Math.max(1,Math.round(r.clientHeight*o));(r.width!==s||r.height!==c)&&(r.width=s,r.height=c);let l=this.context.getCurrentTexture().createView();if(this.hdr.active&&this.finalTex){let r=i(s,c,t,n,Q,q.shadowMax,q.highlightMin,this.clipOverlay,this.displayAspect);this.hdr.present(e,l,r,this.finalTex)}else this.presentTo(e,l,s,c,t,n)}presentTo(e,t,n,r,i,a,o=this.finalTex,s=this.clipOverlay,c=this.displayAspect){let l=Math.max(i/n,a/r),u=l,d=(n-i/l)/2,f=(r-a/u)/2;if(c!==null){let e=Math.min(n,r*c),t=e/c;l=i/e,u=a/t,d=(n-e)/2,f=(r-t)/2}this.device.queue.writeBuffer(this.presentUniform,0,new Float32Array([l,d,f,Q,i,a,u,0,q.shadowMax+.5,q.highlightMin-.5,+!!s.shadow,+!!s.highlight]));let p=e.beginRenderPass({colorAttachments:[{view:t,loadOp:`clear`,storeOp:`store`,clearValue:[Q,Q,Q,1]}]});p.setPipeline(this.presentPipe),p.setBindGroup(0,this.device.createBindGroup({layout:this.presentPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.presentUniform}},{binding:1,resource:o.createView()},{binding:2,resource:this.sampler}]})),p.draw(3),p.end()}encodeFinal(e,t,n,r){let i=this.look.creative;if(E(i)){let a=!this.geoTex||this.geoTex.width!==n||this.geoTex.height!==r;this.geoTex=this.scratch(this.geoTex,n,r),(this.dirtyGeo||a)&&this.encodeGeo(e,t,n,r,this.colorTex,this.geoTex),this.creative.encode(e,this.geoTex,this.finalTex,n,r,i)}else this.geoTex?.destroy(),this.geoTex=null,this.encodeGeo(e,t,n,r);this.dirtyGeo=!1,this.dirtyCreative=!1,this.version+=1}encodeContent(e,t,n,r){if(this.dirtyColor){if(!this.encodeColor(e,t))return!1;this.dirtyColor=!1,this.dirtyGeo=!0}return(this.dirtyGeo||this.dirtyCreative)&&this.encodeFinal(e,t,n,r),!0}encodePreview(e,t,n){if(!this.dual)return this.ensureTextures(this.current,t,n),this.encodeContent(e,this.current,t,n);if(!this.dirtyGeo&&!this.dirtyCreative)return!0;this.finalTex&&this.finalTex.width===t&&this.finalTex.height===n||(this.finalTex?.destroy(),this.finalTex=this.device.createTexture({size:[t,n],format:`rgba8unorm`,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC}));let r=this.look.creative;if(E(r)){let i=!this.geoTex||this.geoTex.width!==t||this.geoTex.height!==n;this.geoTex=this.scratch(this.geoTex,t,n,!0),(i||this.dirtyGeo)&&this.dual.encode(e,this.geoTex),this.creative.encode(e,this.geoTex,this.finalTex,t,n,r)}else this.geoTex?.destroy(),this.geoTex=null,this.dual.encode(e,this.finalTex);return this.dirtyColor=this.dirtyGeo=this.dirtyCreative=!1,this.version++,!0}frame(){let e=this.finalSize();if(!e||!this.context||this.lost)return null;let t=performance.now(),n=this.device.createCommandEncoder(),r=this.dirtyColor,i=r||this.dirtyGeo||this.dirtyCreative;if(!this.encodePreview(n,e.w,e.h))return null;this.encodePresent(n,e.w,e.h);let a=this.scope.encode(n,this.finalTex,this.version,i,q,Z,X);this.device.queue.submit([n.finish()]);let o={cpuMs:performance.now()-t,color:r,submitted:performance.now(),histogramComputed:a.computed,histogramDrawn:a.drawn,histogramVersion:a.scopeVersion};return this.onFrame?.(o),o}redraw(){this.schedule()}async readback(){let e=this.finalSize();if(!e)throw Error(`没有照片`);let t=this.device,n=t.createCommandEncoder();if(!this.encodePreview(n,e.w,e.h))throw Error(`配方表或 LUT 还没到`);let r=Math.ceil(e.w*4/256)*256,i=t.createBuffer({size:r*e.h,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});n.copyTextureToBuffer({texture:this.finalTex},{buffer:i,bytesPerRow:r},[e.w,e.h]),t.queue.submit([n.finish()]),await i.mapAsync(GPUMapMode.READ);let a=new Uint8Array(i.getMappedRange()),o=new Uint8Array(e.w*e.h*4);for(let t=0;t<e.h;t++)o.set(a.subarray(t*r,t*r+e.w*4),t*e.w*4);return i.unmap(),i.destroy(),{w:e.w,h:e.h,data:o}}get contentVersion(){return this.version}get pending(){return this.raf!==0||this.dirtyColor||this.dirtyGeo||this.dirtyCreative}setClipOverlay(e){Object.assign(this.clipOverlay,e),this.schedule()}async histogram(e=null,t=J){let n=this.finalTex;if(!n||this.lost||this.histBusy)return null;this.histBusy=!0;try{let r=Z(n.width,n.height,e),i=X(r[2]-r[0],r[3]-r[1],t),a=Math.ceil((r[2]-r[0])/i),o=Math.ceil((r[3]-r[1])/i),s=this.version,c=this.device;c.queue.writeBuffer(this.histUniform,0,new Uint32Array([r[0],r[1],a,o,i,q.shadowMax,q.highlightMin,0]));let l=c.createCommandEncoder();l.clearBuffer(this.histTotal);let u=l.beginComputePass();u.setPipeline(this.histPipe),u.setBindGroup(0,c.createBindGroup({layout:this.histPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.histUniform}},{binding:1,resource:n.createView()},{binding:2,resource:{buffer:this.histTotal}}]})),u.dispatchWorkgroups(8,8),u.end(),l.copyBufferToBuffer(this.histTotal,0,this.histStage,0,Y*4),c.queue.submit([l.finish()]),await this.histStage.mapAsync(GPUMapMode.READ);let d=new Uint32Array(this.histStage.getMappedRange().slice(0));return this.histStage.unmap(),{counts:d,samples:a*o,stride:i,rect:r,version:s}}catch(e){if(this.lost)return null;throw e}finally{this.histBusy=!1}}attachHistogram(e){if(this.lost)return!1;let t=this.scope.attach(e);return t&&this.schedule(),t}detachHistogram(e){this.scope.detach(e)}isHistogramAttached(e){return!this.lost&&this.scope.isAttached(e)}setHistogramOptions(e){this.scope.setOptions(e)&&this.schedule()}async histogramMeta(){return this.scope.readMeta(()=>this.lost)}async readHistogramDraw(e,t,n=null){let r=this.finalSize();if(!r)throw Error(`没有照片`);let i=this.device,a=i.createCommandEncoder();if(!this.encodePreview(a,r.w,r.h))throw Error(`配方表或 LUT 还没到`);this.scope.encodeCompute(a,this.finalTex,this.version,q,Z,X,n);let o=i.createTexture({size:[e,t],format:this.format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});this.scope.encodeDrawTo(a,o.createView(),e,t,1);let s=await this.readTarget(a,o,e,t),c=await this.scope.readMeta(()=>this.lost);if(this.scope.markDirty(),this.schedule(),!c)throw Error(`直方图元数据读回失败`);return{w:e,h:t,data:s,meta:c}}async readParadeDraw(e,t,n=null){let r=this.finalSize();if(!r)throw Error(`没有照片`);let i=this.device,a=i.createCommandEncoder();if(!this.encodePreview(a,r.w,r.h))throw Error(`配方表或 LUT 还没到`);this.scope.encodeParadeCompute(a,this.finalTex,this.version,Z,X,n);let o=i.createTexture({size:[e,t],format:this.format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});this.scope.encodeParadeDrawTo(a,o.createView(),e,t,1);let s=await this.readTarget(a,o,e,t);return this.scope.markDirty(),this.schedule(),{w:e,h:t,data:s}}async readPresent(e,t){let n=this.finalSize();if(!n)throw Error(`没有照片`);let r=this.device,i=r.createCommandEncoder();if(!this.encodePreview(i,n.w,n.h))throw Error(`配方表或 LUT 还没到`);let a=r.createTexture({size:[e,t],format:this.format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});this.presentTo(i,a.createView(),e,t,n.w,n.h);let o=await this.readTarget(i,a,e,t);return this.schedule(),{w:e,h:t,data:o}}async readTarget(e,t,n,r){let i=this.device,a=Math.ceil(n*4/256)*256,o=i.createBuffer({size:a*r,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});e.copyTextureToBuffer({texture:t},{buffer:o,bytesPerRow:a},[n,r]),i.queue.submit([e.finish()]),await o.mapAsync(GPUMapMode.READ);let s=new Uint8Array(o.getMappedRange()),c=this.format.startsWith(`bgra`),l=new Uint8Array(n*r*4);for(let e=0;e<r;e++)for(let t=0;t<n;t++){let r=e*a+t*4,i=(e*n+t)*4;l[i]=s[r+(c?2:0)],l[i+1]=s[r+1],l[i+2]=s[r+(c?0:2)],l[i+3]=s[r+3]}return o.unmap(),o.destroy(),t.destroy(),l}scratch(e,t,n,r=!1){return e&&e.width===t&&e.height===n&&(!r||e.usage&GPUTextureUsage.STORAGE_BINDING)?e:(e?.destroy(),this.device.createTexture({size:[t,n],format:`rgba8unorm`,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|(r?GPUTextureUsage.STORAGE_BINDING:0)}))}thumbColor=null;thumbGeo=null;thumbFinal=null;async thumb(e){let t=this.sources.get(e.source);if(!t||this.lost)return null;let n=$(e.geometry,t),r=e.maxEdge,i=this.device;this.thumbColor=this.scratch(this.thumbColor,t.w,t.h),this.thumbFinal=this.scratch(this.thumbFinal,n.w,n.h,!0);let a=i.createCommandEncoder(),o={...this.look,...e.look,...`recipe`in e.look&&!(`recipe2`in e.look)?{recipe2:null}:{}};if(!this.encodeColor(a,t,o,this.thumbColor))return null;E(o.creative)?(this.thumbGeo=this.scratch(this.thumbGeo,n.w,n.h),this.encodeGeo(a,t,n.w,n.h,this.thumbColor,this.thumbGeo,e.geometry),this.creative.encode(a,this.thumbGeo,this.thumbFinal,n.w,n.h,o.creative)):(this.thumbGeo?.destroy(),this.thumbGeo=null,this.encodeGeo(a,t,n.w,n.h,this.thumbColor,this.thumbFinal,e.geometry));let s=e.aspect??n.w/n.h,c=Math.max(1,Math.round(s>=1?r:r*s)),l=Math.max(1,Math.round(s>=1?r/s:r)),u=i.createTexture({size:[c,l],format:this.format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});return this.presentTo(a,u.createView(),c,l,n.w,n.h,this.thumbFinal,{shadow:!1,highlight:!1},e.aspect),{w:c,h:l,data:await this.readTarget(a,u,c,l)}}async bench(e=30){let t=this.current;if(!t)return NaN;let n=this.finalSize();this.ensureTextures(t,n.w,n.h),await this.device.queue.onSubmittedWorkDone();let r=performance.now();for(let r=0;r<e;r++){let e=this.device.createCommandEncoder();this.encodeColor(e,t),this.dirtyGeo=!0,this.encodeFinal(e,t,n.w,n.h),this.device.queue.submit([e.finish()])}return await this.device.queue.onSubmittedWorkDone(),this.dirtyColor=!0,(performance.now()-r)/e}stats(){let e=0;for(let t of this.sources.values())e+=t.bytes;return{sources:this.sources.size,sourceBytes:e,bakes:this.bakes.size,luts:this.luts.size}}async renderHdrSample(e){let t=this.device,a=t.createTexture({size:[e.width,e.height],format:`rgba8unorm`,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST}),o=Math.ceil(e.width*4/256)*256,s=new Uint8Array(o*e.height);for(let t=0;t<e.height;t++)s.set(e.sdr.subarray(t*e.width*4,(t+1)*e.width*4),t*o);t.queue.writeTexture({texture:a},s,{bytesPerRow:o,rowsPerImage:e.height},[e.width,e.height]),this.hdr.set({hdr:!0,gain:{width:e.gainWidth,height:e.gainHeight,codes:e.gain},meta:e.meta,headroom:e.headroom??null});let c=t.createTexture({size:[e.width,e.height],format:`rgba16float`,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC}),l=t.createCommandEncoder(),u=i(e.width,e.height,e.width,e.height,Q,q.shadowMax,q.highlightMin,{shadow:!1,highlight:!1},null);this.hdr.present(l,c.createView(),u,a);let d=Math.ceil(e.width*8/256)*256,f=t.createBuffer({size:d*e.height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});l.copyTextureToBuffer({texture:c},{buffer:f,bytesPerRow:d},[e.width,e.height]),t.queue.submit([l.finish()]),await f.mapAsync(GPUMapMode.READ);let p=new Uint16Array(f.getMappedRange().slice(0));f.unmap(),f.destroy(),c.destroy(),a.destroy(),this.hdr.release();let m=new Float32Array(e.width*e.height*4);for(let t=0;t<e.height;t++)for(let i=0;i<e.width;i++){let a=d/2*t+i*4,o=(t*e.width+i)*4;m[o]=n(r(p[a]??0)),m[o+1]=n(r(p[a+1]??0)),m[o+2]=n(r(p[a+2]??0)),m[o+3]=r(p[a+3]??0)}return{width:e.width,height:e.height,rgba:m}}dispose(){this.detach(),this.clearDual(),this.scope.destroy(),this.hdr.destroy(),this.spatial.destroy(),this.creative.destroy(),this.geoTex?.destroy(),this.thumbGeo?.destroy(),this.thumbColor?.destroy(),this.thumbFinal?.destroy(),this.colorTex?.destroy(),this.finalTex?.destroy(),this.dummyRaw?.destroy(),this.pairUniform.destroy();for(let e of this.sources.values())this.destroySource(e);for(let e of this.bakes.values())e.buf.destroy();for(let e of this.luts.values())e.tex.destroy();this.sources.clear(),this.bakes.clear(),this.luts.clear(),this.device.destroy()}};export{q as CLIP,ke as Engine,J as HIST_MAX_SAMPLES,N as TABLE_SIZE,W as canvasOf,P as channelGains,R as displayTable,z as expands,I as pchip,Z as pixelRegion,G as rotatedSize,X as sampleStride,Ce as validRect};