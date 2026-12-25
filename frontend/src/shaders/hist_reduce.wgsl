// 零读回 GPU 直方图归约通道：直接读取未修改的 hist.wgsl 产出的 1026 个 u32 槽位。
// 与 web/assets/histogram_draw.js 和 histogram_math.js 保持逐档等价：
//   - [1..254] 内部档做 1-2-1 平滑，0 和 255 原始保留；
//   - 取四通道内部最大峰值，按 sqrt(v / peak) 封顶到 [0, 1] 写入 vis（4 KB）；
//   - 写入 48 字节 hmeta 供直绘与按需低频读回（避开 Chromium Dawn 保留字 meta）。
struct ReduceUniform {
  samples: u32,
  warnShare: f32,
  pad0: u32,
  pad1: u32,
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

@group(0) @binding(0) var<uniform> cfg: ReduceUniform;
@group(0) @binding(1) var<storage, read> total: array<u32, 1026>;
@group(0) @binding(2) var<storage, read_write> vis: array<f32, 1024>;
@group(0) @binding(3) var<storage, read_write> hmeta: HistMeta;

var<workgroup> sm: array<f32, 1024>;
var<workgroup> wkMax: array<f32, 256>;
var<workgroup> wkSum: array<f32, 256>;

@compute @workgroup_size(256) fn main(@builtin(local_invocation_index) li: u32) {
  var localMax = 0.0;
  for (var ch = 0u; ch < 4u; ch++) {
    let base = ch * 256u;
    var val: f32;
    if (li == 0u || li == 255u) {
      val = f32(total[base + li]);
    } else {
      val = (f32(total[base + li - 1u]) + 2.0 * f32(total[base + li]) + f32(total[base + li + 1u])) * 0.25;
      localMax = max(localMax, val);
    }
    sm[base + li] = val;
  }

  wkMax[li] = localMax;
  wkSum[li] = f32(li) * f32(total[768u + li]);
  workgroupBarrier();

  for (var stride = 128u; stride > 0u; stride >>= 1u) {
    if (li < stride) {
      wkMax[li] = max(wkMax[li], wkMax[li + stride]);
      wkSum[li] += wkSum[li + stride];
    }
    workgroupBarrier();
  }

  let peak = max(1.0, wkMax[0]);
  let invPeak = 1.0 / peak;

  for (var ch = 0u; ch < 4u; ch++) {
    let base = ch * 256u;
    vis[base + li] = min(1.0, sqrt(sm[base + li] * invPeak));
  }

  if (li == 0u) {
    let crushed = total[1024u];
    let blown = total[1025u];
    let invN = select(0.0, 1.0 / f32(cfg.samples), cfg.samples > 0u);
    let shShare = f32(crushed) * invN;
    let hiShare = f32(blown) * invN;
    hmeta.samples = cfg.samples;
    hmeta.crushed = crushed;
    hmeta.blown = blown;
    hmeta.shadowShare = shShare;
    hmeta.highlightShare = hiShare;
    hmeta.shadowWarn = select(0u, 1u, shShare >= cfg.warnShare);
    hmeta.highlightWarn = select(0u, 1u, hiShare >= cfg.warnShare);
    hmeta.peak = peak;
    hmeta.meanLuma = wkSum[0] * invN;
    hmeta.pad0 = 0.0;
    hmeta.pad1 = 0.0;
    hmeta.pad2 = 0.0;
  }
}
