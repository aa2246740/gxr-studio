// 零读回 GPU 直方图直绘着色器：复刻 web/assets/histogram_draw.js 的视觉契约。
// 桌面端溢出三角按钮位于 .hist-head 标题栏，此处仅绘制曲线、参考线与极细边缘溢出提示线，避免双份三角重影。
struct DrawUniform {
  size: vec4f, // x: width px, y: height px, z: dpr, w: topPadCss
};

struct HistMeta {
  samples: u32,
  crushed: u32,
  blown: u32,
  shadowWarn: u32,
  highlightWarn: u32,
  shadowShare: f32,
  highlightShare: f32,
  peak: f32,
  meanLuma: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
};

@group(0) @binding(0) var<uniform> u: DrawUniform;
@group(0) @binding(1) var<storage, read> vis: array<f32, 1024>;
@group(0) @binding(2) var<storage, read> hmeta: HistMeta;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

fn sampleCurve(ch: u32, xNorm: f32) -> f32 {
  let f = clamp(xNorm * 256.0 - 0.5, 0.0, 255.0);
  let i0 = u32(floor(f));
  let i1 = min(255u, i0 + 1u);
  let t = f - f32(i0);
  return mix(vis[ch * 256u + i0], vis[ch * 256u + i1], t);
}

fn segDist(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let h = clamp(dot(pa, ba) / max(1e-6, dot(ba, ba)), 0.0, 1.0);
  return length(pa - ba * h);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let w = max(1.0, u.size.x);
  let h = max(1.0, u.size.y);
  let dpr = max(1.0, u.size.z);
  let topPad = u.size.w * dpr;
  let usableH = max(1.0, h - topPad);

  let xNorm = pos.x / w;
  let yFromBot = h - pos.y;

  // --surface-app #161616
  var col = vec3f(0x16 / 255.0);

  // 25% / 50% / 75% 竖向参考线，与 histogram_draw.js 一致
  let gHalf = max(0.5, dpr * 0.3);
  for (var gi = 1; gi <= 3; gi++) {
    let gx = f32(gi) * 0.25 * w;
    if (abs(pos.x - gx) <= gHalf) {
      col = mix(col, vec3f(1.0), 0.07);
    }
  }

  if (hmeta.samples > 0u) {
    let hR = sampleCurve(0u, xNorm) * usableH;
    let hG = sampleCurve(1u, xNorm) * usableH;
    let hB = sampleCurve(2u, xNorm) * usableH;
    let hY = sampleCurve(3u, xNorm) * usableH;

    let covR = clamp(hR - yFromBot + 0.5, 0.0, 1.0);
    let covG = clamp(hG - yFromBot + 0.5, 0.0, 1.0);
    let covB = clamp(hB - yFromBot + 0.5, 0.0, 1.0);
    let covY = clamp(hY - yFromBot + 0.5, 0.0, 1.0);

    // 与 Canvas 2D 先在透明画布用 'lighter' 预乘相加再 source-over 盖到背景完全一致
    let alpha = 0.62;
    let aR = alpha * covR;
    let aG = alpha * covG;
    let aB = alpha * covB;
    let fgRgb = min(
      vec3f(1.0),
      vec3f(255.0, 72.0, 72.0) / 255.0 * aR
        + vec3f(64.0, 214.0, 96.0) / 255.0 * aG
        + vec3f(72.0, 120.0, 255.0) / 255.0 * aB,
    );
    let fgAlpha = min(1.0, aR + aG + aB);
    col = fgRgb + col * (1.0 - fgAlpha);

    // 亮度淡底与抗锯齿白线
    col = mix(col, vec3f(1.0), 0.08 * covY);
    let stepPx = max(1.0, dpr * 1.25);
    let xL = max(0.0, pos.x - stepPx) / w;
    let xR = min(1.0, pos.x + stepPx) / w;
    let p0 = vec2f(xL * w, h - sampleCurve(3u, xL) * usableH);
    let p1 = vec2f(pos.x, h - hY);
    let p2 = vec2f(xR * w, h - sampleCurve(3u, xR) * usableH);
    let distY = min(segDist(pos.xy, p0, p1), segDist(pos.xy, p1, p2));
    let strokeW = max(1.0, dpr * 1.1) * 0.5;
    let strokeCov = 1.0 - smoothstep(strokeW - 0.5, strokeW + 0.55, distY);
    col = mix(col, vec3f(236.0 / 255.0), strokeCov * 0.9);

    // 零读回边缘溢出微光：拖动期间即可感知，不抢标题栏三角按钮
    if (hmeta.shadowWarn != 0u && pos.x < 1.5 * dpr) {
      col = mix(col, vec3f(40.0, 110.0, 255.0) / 255.0, 0.65);
    }
    if (hmeta.highlightWarn != 0u && pos.x > w - 1.5 * dpr) {
      col = mix(col, vec3f(255.0, 50.0, 40.0) / 255.0, 0.65);
    }
  }

  return vec4f(col, 1.0);
}
