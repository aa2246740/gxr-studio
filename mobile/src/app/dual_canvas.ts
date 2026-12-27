// 无 WebGPU 时仍保留 4:4:4 原色。只有滤色用两个相邻像素的共享色度。
import type { DualSpec } from '../../../frontend/src/index';

type Bytes = Uint8ClampedArray;
const clip = (v: number) => Math.max(0, Math.min(255, v));
const luma = (c: Bytes, i: number) => Math.floor((299*c[i] + 587*c[i+1] + 114*c[i+2] + 500) / 1000);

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
  const nw = Math.max(w, Math.round(second.width*h/second.height));
  const nh = Math.max(h, Math.round(second.height*w/second.width));
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(second, -Math.floor((nw-w)/2), -Math.floor((nh-h)/2), nw, nh);
  const b = ctx.getImageData(0, 0, w, h).data;
  if (spec.mode === 'wide_diptych') {
    const margin = Math.round(w*402/4288);
    const span = Math.max(1, Math.min(w-margin, Math.round(w*3484/4288)));
    const rows = Math.max(1, Math.round(h*1287/2848));
    const center = Math.min(h-rows, Math.round(h*780/2848));
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    for (const [src, top, offset] of [[a,128,spec.offset_a], [b,1433,spec.offset_b]] as const) {
      const dest = Math.min(h-rows, Math.round(h*top/2848));
      const start = Math.floor(center + offset*(offset < 0 ? center : h-rows-center) + 0.5);
      const image = new ImageData(src, w, h);
      ctx.putImageData(image, 0, dest-start, margin, start, span, rows);
    }
    return ctx.getImageData(0, 0, w, h);
  }
  const stride = w === 4288 && h === 2848 ? 2 : 1;
  const length = Math.floor(spec.feather*(w/stride) + 0.5);
  const start = Math.min(w/stride-length, Math.max(0, Math.floor(spec.split*(w/stride)+0.5)-Math.floor(length/2)));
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
