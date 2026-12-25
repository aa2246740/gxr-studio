// 零读回 GPU 示波器直绘着色器：上半部分为 RGB 分量图（Parade），下半部分为 Rec.709 亮度波形（Waveform）。
struct ScopeUniform {
  size: vec4f, // x: width px, y: height px, z: dpr, w: samplesPerCol
  cfg: vec4f,  // x: xCols (1..256), y/z/w: reserved
};

@group(0) @binding(0) var<uniform> u: ScopeUniform;
@group(0) @binding(1) var<storage, read> bins: array<u32, 131072>;

const PLANE: u32 = 32768u; // 256 * 128

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

fn samplePlane(plane: u32, ux: f32, uy: f32, xCols: u32) -> f32 {
  let maxX = f32(max(1u, xCols) - 1u);
  let fx = clamp(ux * maxX, 0.0, maxX);
  let fy = clamp(uy * 127.0, 0.0, 127.0);
  let x0 = u32(floor(fx));
  let y0 = u32(floor(fy));
  let x1 = min(max(1u, xCols) - 1u, x0 + 1u);
  let y1 = min(127u, y0 + 1u);
  let tx = fx - f32(x0);
  let ty = fy - f32(y0);
  let base = plane * PLANE;
  let v00 = f32(bins[base + y0 * 256u + x0]);
  let v10 = f32(bins[base + y0 * 256u + x1]);
  let v01 = f32(bins[base + y1 * 256u + x0]);
  let v11 = f32(bins[base + y1 * 256u + x1]);
  return mix(mix(v00, v10, tx), mix(v01, v11, tx), ty);
}

fn drawGraticule(col: vec3f, pyNorm: f32) -> vec3f {
  var c = col;
  let ireLevels = array<f32, 5>(0.0, 0.25, 0.5, 0.75, 1.0);
  for (var i = 0; i < 5; i++) {
    let ireVal = ireLevels[i];
    if (abs(pyNorm - ireVal) < 0.01) {
      let isEnd = (i == 0 || i == 4);
      c = mix(c, vec3f(1.0), select(0.08, 0.14, isEnd));
    }
  }
  return c;
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let w = max(1.0, u.size.x);
  let h = max(1.0, u.size.y);
  let dpr = max(1.0, u.size.z);
  let samplesPerCol = max(1.0, u.size.w);
  let xCols = clamp(u32(round(u.cfg.x)), 1u, 256u);

  // --surface-app #161616
  var col = vec3f(0x16 / 255.0);

  let gap = 6.0 * dpr;
  let padX = 4.0 * dpr;
  let padY = 4.0 * dpr;
  let halfH = max(1.0, (h - gap - padY * 2.0) * 0.5);
  let topY0 = padY;
  let topY1 = topY0 + halfH;
  let botY0 = topY1 + gap;
  let botY1 = botY0 + halfH;

  // 荧光示波器密度压缩曲线：淡迹清晰可见、高密核心自然提亮
  let gain = 18.5 / samplesPerCol;
  let innerW = max(1.0, w - padX * 2.0);

  // 上半部分：RGB Parade（三通道并列）
  if (pos.y >= topY0 && pos.y <= topY1 && pos.x >= padX && pos.x <= w - padX) {
    let sep = 4.0 * dpr;
    let panelW = max(1.0, (innerW - sep * 2.0) / 3.0);
    let lx = pos.x - padX;
    let uy = clamp(1.0 - (pos.y - topY0) / halfH, 0.0, 1.0);

    let pIdx = i32(floor(lx / (panelW + sep)));
    let inPanelX = lx - f32(pIdx) * (panelW + sep);

    if (pIdx >= 0 && pIdx < 3 && inPanelX >= 0.0 && inPanelX <= panelW) {
      let ux = inPanelX / panelW;
      col = vec3f(0x10 / 255.0);
      col = drawGraticule(col, uy);

      let density = samplePlane(u32(pIdx), ux, uy, xCols);
      let trace = 1.0 - exp(-density * gain);
      let boosted = pow(trace, 0.72);
      var tint: vec3f;
      if (pIdx == 0) { tint = vec3f(1.0, 0.24, 0.22); }
      else if (pIdx == 1) { tint = vec3f(0.22, 0.94, 0.36); }
      else { tint = vec3f(0.26, 0.50, 1.0); }
      let hot = smoothstep(0.68, 1.0, boosted);
      let finalTint = mix(tint, vec3f(1.0), hot * 0.42);
      col = min(vec3f(1.0), col + finalTint * boosted * 1.15);

      if (inPanelX < 1.0 || inPanelX > panelW - 1.0 || pos.y < topY0 + 1.0 || pos.y > topY1 - 1.0) {
        col = mix(col, vec3f(1.0), 0.08);
      }
    }
  }
  // 下半部分：Rec.709 亮度波形
  else if (pos.y >= botY0 && pos.y <= botY1 && pos.x >= padX && pos.x <= w - padX) {
    let ux = (pos.x - padX) / innerW;
    let uy = clamp(1.0 - (pos.y - botY0) / halfH, 0.0, 1.0);

    col = vec3f(0x10 / 255.0);
    col = drawGraticule(col, uy);

    let dY = samplePlane(3u, ux, uy, xCols);
    let dR = samplePlane(0u, ux, uy, xCols);
    let dG = samplePlane(1u, ux, uy, xCols);
    let dB = samplePlane(2u, ux, uy, xCols);
    let traceY = pow(1.0 - exp(-dY * gain * 1.25), 0.72);
    let traceRGB = vec3f(
      1.0 - exp(-dR * gain * 0.55),
      1.0 - exp(-dG * gain * 0.55),
      1.0 - exp(-dB * gain * 0.55),
    );
    let phosphor = vec3f(0.84, 0.94, 0.88) * traceY * 0.95 + traceRGB * 0.22;
    col = min(vec3f(1.0), col + phosphor);

    if (uy > 0.985 && traceY > 0.15) {
      col = mix(col, vec3f(1.0, 0.22, 0.18), 0.55);
    } else if (uy < 0.015 && traceY > 0.15) {
      col = mix(col, vec3f(0.18, 0.48, 1.0), 0.55);
    }

    if (pos.x < padX + 1.0 || pos.x > w - padX - 1.0 || pos.y < botY0 + 1.0 || pos.y > botY1 - 1.0) {
      col = mix(col, vec3f(1.0), 0.08);
    }
  }

  return vec4f(col, 1.0);
}
