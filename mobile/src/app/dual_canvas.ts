// 无 WebGPU 时仍保留 4:4:4 原色，异尺寸铺满与 GPU/导出使用相同的可见窗口 Lanczos3 定点重采样。
import type { DualSpec } from '../../../frontend/src/index';

type Bytes = Uint8ClampedArray;
const clip = (v: number) => Math.max(0, Math.min(255, v));
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const luma = (c: Bytes, i: number) => Math.floor((299*c[i] + 587*c[i+1] + 114*c[i+2] + 500) / 1000);

interface AxisTaps {
  starts: Int32Array;
  counts: Int32Array;
  offsets: Int32Array;
  weights: Int32Array;
  first: number;
  last: number;
}

// 与 frontend/src/dual.ts 及 Rust cover_rgb 相同的 Lanczos3 窗口与 22 位定点舍入。
function lanczosTaps(source: number, scaled: number, visible: number): AxisTaps {
  const scale = source / scaled;
  const radius = Math.max(1, scale);
  const sinc = (x: number) => (x === 0 ? 1 : Math.sin(x * Math.PI) / (x * Math.PI));
  const starts = new Int32Array(visible);
  const counts = new Int32Array(visible);
  const offsets = new Int32Array(visible);
  const taps: number[] = [];
  let first = source;
  let last = 0;
  for (let i = 0; i < visible; i++) {
    const center = (i + Math.floor((scaled - visible) / 2) + 0.5) * scale;
    const start = Math.max(0, Math.floor(center - 3 * radius + 0.5));
    const end = Math.min(source, Math.floor(center + 3 * radius + 0.5));
    starts[i] = start;
    counts[i] = end - start;
    offsets[i] = taps.length;
    if (start < first) first = start;
    if (end > last) last = end;
    const raw: number[] = [];
    let sum = 0;
    for (let j = start; j < end; j++) {
      const x = (j + 0.5 - center) / radius;
      const weight = Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0;
      raw.push(weight);
      sum += weight;
    }
    for (const weight of raw) taps.push(Math.trunc((weight / sum) * 4194304 + Math.sign(weight) * 0.5));
  }
  return { starts, counts, offsets, weights: Int32Array.from(taps), first, last };
}

function coverSecond(second: ImageBitmap, tw: number, th: number): Bytes {
  const sw = second.width;
  const sh = second.height;
  const srcCtx = new OffscreenCanvas(sw, sh).getContext('2d', { willReadFrequently: true })!;
  srcCtx.drawImage(second, 0, 0);
  const src = srcCtx.getImageData(0, 0, sw, sh).data;
  if (sw === tw && sh === th) return src;
  const nw = Math.max(tw, Math.round((sw * th) / sh));
  const nh = Math.max(th, Math.round((sh * tw) / sw));
  const xt = lanczosTaps(sw, nw, tw);
  const yt = lanczosTaps(sh, nh, th);
  const bandH = Math.max(1, yt.last - yt.first);
  const horiz = new Uint8Array(tw * bandH * 3);
  for (let y = 0; y < bandH; y++) {
    const srcRow = (yt.first + y) * sw;
    const dstRow = y * tw;
    for (let x = 0; x < tw; x++) {
      const start = xt.starts[x];
      const count = xt.counts[x];
      const off = xt.offsets[x];
      let sr = 1 << 21, sg = 1 << 21, sb = 1 << 21;
      for (let k = 0; k < count; k++) {
        const w = xt.weights[off + k];
        const idx = (srcRow + start + k) * 4;
        sr += src[idx] * w;
        sg += src[idx + 1] * w;
        sb += src[idx + 2] * w;
      }
      const out = (dstRow + x) * 3;
      horiz[out] = clip(sr >> 22);
      horiz[out + 1] = clip(sg >> 22);
      horiz[out + 2] = clip(sb >> 22);
    }
  }
  const dst = new Uint8ClampedArray(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const start = yt.starts[y] - yt.first;
    const count = yt.counts[y];
    const off = yt.offsets[y];
    const dstRow = y * tw;
    for (let x = 0; x < tw; x++) {
      let sr = 1 << 21, sg = 1 << 21, sb = 1 << 21;
      for (let k = 0; k < count; k++) {
        const w = yt.weights[off + k];
        const idx = ((start + k) * tw + x) * 3;
        sr += horiz[idx] * w;
        sg += horiz[idx + 1] * w;
        sb += horiz[idx + 2] * w;
      }
      const out = (dstRow + x) * 4;
      dst[out] = clip(sr >> 22);
      dst[out + 1] = clip(sg >> 22);
      dst[out + 2] = clip(sb >> 22);
      dst[out + 3] = 255;
    }
  }
  return dst;
}

function channels(c: Bytes, i: number, j: number) {
  const r = c[i]+c[j], g = c[i+1]+c[j+1], b = c[i+2]+c[j+2];
  return [
    luma(c,i), luma(c,j),
    clip(Math.floor((257000000 - 168736*r - 331264*g + 500000*b) / 2000000)),
    clip(Math.floor((257000000 + 500000*r - 418688*g - 81312*b) / 2000000)),
  ];
}

function screen(a: Bytes, b: Bytes, out: Bytes, i: number, j: number): void {
  const l = channels(a, i, j), r = channels(b, i, j);
  const wa = 255 - ((r[0]+r[1]) >> 1), wb = 255 - ((l[0]+l[1]) >> 1);
  const chroma = (k: number) => clip(128 + ((wa*(l[k]-128) + wb*(r[k]-128) + 128) >> 8));
  const cb = chroma(2), cr = chroma(3);
  const blue = cb-128, red = cr-128;
  for (let k = 0; k < (i === j ? 1 : 2); k++) {
    const p = k ? j : i;
    const product = (255-l[k])*(255-r[k]);
    const y = 255 - ((product + (product >> 8) + 128) >> 8);
    const same = (c: number[]) => y === c[k] && cb === c[2] && cr === c[3];
    const src = same(l) ? a : same(r) ? b : null;
    out[p] = src ? src[p] : y + ((359*red+128) >> 8);
    out[p+1] = src ? src[p+1] : y + ((-88*blue-183*red+128) >> 8);
    out[p+2] = src ? src[p+2] : y + ((454*blue+128) >> 8);
  }
}

export function composeCanvas(slots: ImageBitmap[], spec: DualSpec): ImageData {
  const first = slots[+spec.swap], second = slots[+!spec.swap];
  const { width: w, height: h } = first;
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(first, 0, 0);
  const frame = ctx.getImageData(0, 0, w, h);
  const a = frame.data;
  const b = coverSecond(second, w, h);
  if (spec.mode === 'wide_diptych') {
    const margin = Math.round(w*402/4288);
    const span = Math.max(1, Math.min(w-margin, Math.round(w*3484/4288)));
    const rows = Math.max(1, Math.round(h*1287/2848));
    const center = Math.min(h-rows, Math.round(h*780/2848));
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    for (const [src, top, rawOffset] of [[a,128,spec.offset_a], [b,1433,spec.offset_b]] as const) {
      const offset = clamp(rawOffset, -1, 1);
      const dest = Math.min(h-rows, Math.round(h*top/2848));
      const start = Math.floor(center + offset*(offset < 0 ? center : h-rows-center) + 0.5);
      const image = new ImageData(src as ImageDataArray, w, h);
      ctx.putImageData(image, 0, dest-start, margin, start, span, rows);
    }
    return ctx.getImageData(0, 0, w, h);
  }
  const stride = w === 4288 && h === 2848 ? 2 : 1;
  const length = Math.floor(clamp(spec.feather, 0, 0.25)*(w/stride) + 0.5);
  const start = Math.min(w/stride-length, Math.max(0, Math.floor(clamp(spec.split, 0.1, 0.9)*(w/stride)+0.5)-Math.floor(length/2)));
  for (let i = 0; i < a.length; i += 4) {
    const x = (i/4) % w;
    if (spec.mode === 'dblx_screen') {
      if (!(x % 2)) screen(a,b,a,i,x+1 === w ? i : i+4);
    } else if (spec.mode === 'dblx_avg') {
      for (let k = i; k < i+3; k++) a[k] = (a[k]+b[k]+1) >> 1;
    } else if (spec.mode === 'clone_shot') {
      const p = Math.floor(x/stride)-start;
      if (p < 0) continue;
      for (let k = i; k < i+3; k++) {
        a[k] = p >= length ? b[k] : Math.floor((a[k]*(length-p-1)+b[k]*(p+1)+Math.floor(length/2))/length);
      }
    } else {
      const diff = luma(a,i)-luma(b,i);
      if (spec.mode === 'dblx_bright' ? diff < 0 : diff > 0) {
        a[i] = b[i]; a[i+1] = b[i+1]; a[i+2] = b[i+2];
      }
    }
  }
  return frame;
}
