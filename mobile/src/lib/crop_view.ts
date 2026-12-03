// 裁剪页的视图变换（2026-12-03 机主定「A」：像 iPhone 照片那样，框居中尽量大，构图靠移动照片）。
// 裁剪框（归一化 rect）仍是唯一的状态；屏幕上照片怎么摆是从 (rect, 预览区大小, 边距, 拉直角) 推出来的。
// 这里只有纯函数，不碰 DOM，node:test 直接测。

import { clamp, insideStraightened, type CanvasDims, type Rect } from './crop';

/** 屏幕坐标 = o + p × s；p 是画布像素（归一化坐标 × 画布宽高），s 是每个画布像素多少 CSS 像素。 */
export interface View {
  s: number;
  ox: number;
  oy: number;
}

export interface Size {
  w: number;
  h: number;
}

/** 预览区里的一个矩形（CSS 像素，相对 .pv 左上角）。 */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Pt {
  x: number;
  y: number;
}

/**
 * 框和预览区边缘留的边距（CSS 像素）。边手柄伸出框外 8 px、角手柄的点按区再外扩 8 px，
 * 20 px 让整个点按区都在舞台里，离屏幕边缘（iOS 边缘返回手势那一条）还剩 12 px，看起来也和 iPhone 照片一样。
 */
export const CROP_MARGIN = 20;
/** 松手后回到「居中最大」的动画时长（毫秒，ease-out）。 */
export const REFIT_MS = 280;
/**
 * 放大上限：照片一个像素最多铺 4 个设备像素。再往上只是把像素放大成色块，看不出更多东西，
 * 框也已经小到 MIN_SIDE 附近；4 倍时 iPhone 上框里还能看清一根头发丝是不是直的。
 */
export const NATIVE_CAP = 4;
/** 裁剪框边长下限（归一化），和 crop.ts / crop_gesture.ts 一致。 */
export const MIN_SIDE = 0.02;
/** 拖手柄超出边距那一段的放大倍数：手机两侧离屏幕边只剩约 20 px，1:1 一次只能放宽约 5%。 */
export const EDGE_GAIN = 2.5;
/** 橡皮筋最多再走框边长的多少（平移）和多少倍（缩放）。 */
const RUBBER_K = 0.55;
const RUBBER_SCALE = Math.log(1.25);
const EPS = 1e-9;

export function viewBox(view: View, rect: Rect, canvas: CanvasDims): Box {
  return {
    x: view.ox + rect.x * canvas.w * view.s,
    y: view.oy + rect.y * canvas.h * view.s,
    w: rect.w * canvas.w * view.s,
    h: rect.h * canvas.h * view.s,
  };
}

/** 屏幕框反算回归一化的裁剪框。 */
export function boxRect(view: View, box: Box, canvas: CanvasDims): Rect {
  return {
    x: (box.x - view.ox) / (canvas.w * view.s),
    y: (box.y - view.oy) / (canvas.h * view.s),
    w: box.w / (canvas.w * view.s),
    h: box.h / (canvas.h * view.s),
  };
}

/** 屏幕点 → 归一化照片坐标。 */
export function toPhoto(view: View, canvas: CanvasDims, x: number, y: number): Pt {
  return { x: (x - view.ox) / (canvas.w * view.s), y: (y - view.oy) / (canvas.h * view.s) };
}

/** 整张照片（没裁、拉直后的画布）在屏幕上的矩形。 */
export function photoBox(view: View, canvas: CanvasDims): Box {
  return viewBox(view, { x: 0, y: 0, w: 1, h: 1 }, canvas);
}

/** 整张照片装进预览区（不留边距）的比例：旧版裁剪页和非裁剪页用的就是它。 */
export function containScale(canvas: CanvasDims, pv: Size): number {
  return Math.min(pv.w / canvas.w, pv.h / canvas.h);
}

/**
 * 视图比例上限（每画布像素多少 CSS 像素）。`nativeW` 是导出宽（像素），`dpr` 设备像素比。
 * 永远不低于整张照片放进预览区的比例，免得小图连全图都放不满。
 */
export function maxViewScale(canvas: CanvasDims, pv: Size, nativeW: number, dpr: number): number {
  const native = nativeW > 0 ? nativeW : canvas.w;
  const d = dpr > 0 ? dpr : 1;
  return Math.max(containScale(canvas, pv), (NATIVE_CAP * native) / (canvas.w * d));
}

/** 框居中、在边距里尽量大的视图（比例不超过 `sMax`）。 */
export function fitView(rect: Rect, canvas: CanvasDims, pv: Size, margin = CROP_MARGIN, sMax = Infinity): View {
  const availW = Math.max(1, pv.w - 2 * margin);
  const availH = Math.max(1, pv.h - 2 * margin);
  const rw = Math.max(EPS, rect.w * canvas.w);
  const rh = Math.max(EPS, rect.h * canvas.h);
  const s = Math.min(availW / rw, availH / rh, sMax);
  const bw = rw * s;
  const bh = rh * s;
  const bx = (pv.w - bw) / 2;
  const by = (pv.h - bh) / 2;
  return { s, ox: bx - rect.x * canvas.w * s, oy: by - rect.y * canvas.h * s };
}

export function sameView(a: View, b: View, tol = 0.25): boolean {
  return Math.abs(a.ox - b.ox) <= tol && Math.abs(a.oy - b.oy) <= tol && Math.abs(a.s - b.s) <= Math.max(1e-9, a.s * 1e-4);
}

/** 以屏幕点 (x, y) 为中心把整个视图（照片和框一起）缩放 f 倍。 */
export function scaleViewAt(view: View, f: number, x: number, y: number): View {
  return { s: view.s * f, ox: x - (x - view.ox) * f, oy: y - (y - view.oy) * f };
}

/**
 * 大小为 (w, h)（归一化）的框最多还能等比放大几倍、仍然整个落在拉直后的照片里（≥ 1 才放得下）。
 * 和 `insideStraightened` 是同一组约束：框四角投影到旋转后的照片坐标系里不出半宽半高，且不出画布。
 */
export function coverScale(w: number, h: number, canvas: CanvasDims, angleDeg: number): number {
  const t = (Math.abs(angleDeg) * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const wp = Math.max(EPS, w * canvas.w);
  const hp = Math.max(EPS, h * canvas.h);
  return Math.min(1 / Math.max(EPS, w), 1 / Math.max(EPS, h), canvas.w / (wp * c + hp * s), canvas.h / (wp * s + hp * c));
}

/**
 * 把大小为 (w, h) 的框的中心挪到离 (cx, cy) 最近、框又整个盖在拉直后照片上的位置（归一化坐标）。
 * 可行的中心是两个矩形的交：画布里的轴对齐矩形 和 旋转后照片里的斜矩形；两者都是凸集，用 Dykstra 交替投影求最近点。
 * 框太大、放哪都盖不住时返回 null。
 */
export function clampCentre(cx: number, cy: number, w: number, h: number, canvas: CanvasDims, angleDeg: number): Pt | null {
  if (coverScale(w, h, canvas, angleDeg) < 1 - 1e-9) return null;
  const W = canvas.w;
  const H = canvas.h;
  const wp = w * W;
  const hp = h * H;
  const t = (angleDeg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const ac = Math.abs(c);
  const as = Math.abs(s);
  const ax = Math.max(0, (W - wp) / 2);
  const ay = Math.max(0, (H - hp) / 2);
  const bp = Math.max(0, (W - (wp * ac + hp * as)) / 2);
  const bq = Math.max(0, (H - (wp * as + hp * ac)) / 2);
  const projA = (x: number, y: number): [number, number] => [clamp(x, -ax, ax), clamp(y, -ay, ay)];
  const projB = (x: number, y: number): [number, number] => {
    const p = clamp(x * c + y * s, -bp, bp);
    const q = clamp(-x * s + y * c, -bq, bq);
    return [p * c - q * s, p * s + q * c];
  };
  let x = (cx - 0.5) * W;
  let y = (cy - 0.5) * H;
  if (Math.abs(t) < 1e-12) {
    [x, y] = projA(x, y);
  } else {
    let px = 0;
    let py = 0;
    let qx = 0;
    let qy = 0;
    for (let i = 0; i < 60; i += 1) {
      const [bx, by] = projB(x + px, y + py);
      px = x + px - bx;
      py = y + py - by;
      const [ax2, ay2] = projA(bx + qx, by + qy);
      qx = bx + qx - ax2;
      qy = by + qy - ay2;
      const done = Math.abs(ax2 - x) < 1e-9 && Math.abs(ay2 - y) < 1e-9;
      x = ax2;
      y = ay2;
      if (done && i > 2) break;
    }
  }
  const out = { x: x / W + 0.5, y: y / H + 0.5 };
  const r = { x: out.x - w / 2, y: out.y - h / 2, w, h };
  if (insideStraightened(r, canvas, angleDeg)) return out;
  // 交替投影停在边界外极小的一截：往画布中心收一点点。
  for (let k = 1; k <= 40; k += 1) {
    const f = 1 - k * 1e-6;
    const p = { x: 0.5 + (out.x - 0.5) * f, y: 0.5 + (out.y - 0.5) * f };
    if (insideStraightened({ x: p.x - w / 2, y: p.y - h / 2, w, h }, canvas, angleDeg)) return p;
  }
  return { x: 0.5, y: 0.5 };
}

/** 橡皮筋：超出 `over` 像素时实际只走这么多，越拉越沉，最多趋近 `dim`。 */
export function rubber(over: number, dim: number): number {
  if (!(dim > 0) || over === 0) return 0;
  const a = Math.abs(over);
  return Math.sign(over) * dim * (1 - 1 / ((a * RUBBER_K) / dim + 1));
}

/** 缩放的橡皮筋：想要的倍数比极限多了 `ratio` 倍时，实际多显示的倍数（最多约 1.25 倍）。 */
export function rubberScale(ratio: number): number {
  if (!(ratio > 0) || ratio === 1) return 1;
  const l = Math.log(ratio);
  const a = Math.abs(l);
  return Math.exp(Math.sign(l) * RUBBER_SCALE * (1 - 1 / (a / RUBBER_SCALE + 1)));
}

export interface PanResult {
  rect: Rect;
  /** 橡皮筋后整个视图（照片和框一起）额外平移的屏幕像素。 */
  shift: Pt;
}

/**
 * 单指拖照片：框不动，照片跟着手指走 (dx, dy) 屏幕像素。照片边碰到框边就停（框里永远没有空白），
 * 再往外拉时照片和框一起走一段橡皮筋（框里仍然盖满），松手弹回。
 */
export function panRect(start: Rect, view: View, dx: number, dy: number, canvas: CanvasDims, angleDeg: number, box: Size): PanResult {
  const wantX = start.x + start.w / 2 - dx / (canvas.w * view.s);
  const wantY = start.y + start.h / 2 - dy / (canvas.h * view.s);
  const c = clampCentre(wantX, wantY, start.w, start.h, canvas, angleDeg) ?? { x: start.x + start.w / 2, y: start.y + start.h / 2 };
  const overX = (c.x - wantX) * canvas.w * view.s;
  const overY = (c.y - wantY) * canvas.h * view.s;
  return {
    rect: { x: c.x - start.w / 2, y: c.y - start.h / 2, w: start.w, h: start.h },
    shift: { x: rubber(overX, box.w), y: rubber(overY, box.h) },
  };
}

export interface ZoomResult {
  view: View;
  rect: Rect;
  /** 已经到了上下限、手势还想再缩放的比例（1 = 没到限）。 */
  over: number;
}

/** 框固定时照片比例的上下限：放大到 MIN_SIDE 或像素上限为止，缩小到框碰到照片边（或拉直后的覆盖极限）为止。 */
export function zoomLimits(box: Box, view: View, canvas: CanvasDims, angleDeg: number, sMax: number): { lo: number; hi: number } {
  const w = box.w / (canvas.w * view.s);
  const h = box.h / (canvas.h * view.s);
  const lo = view.s / coverScale(w, h, canvas, angleDeg);
  const hiSide = Math.min(box.w / (canvas.w * MIN_SIDE), box.h / (canvas.h * MIN_SIDE));
  const hi = Math.max(lo, Math.min(sMax, hiSide));
  return { lo, hi };
}

/**
 * 双指捏合 / 滚轮缩放照片：框（屏幕上的 `box`）不动，照片以 `anchor0` 为中心缩放 `k` 倍，并跟着双指中点从 `anchor0` 挪到 `anchor`。
 * 放大让裁剪变紧，缩小让裁剪变松；到限后夹住，`over` 给出想再走的比例（调用方决定要不要橡皮筋）。
 */
export function zoomAt(
  view0: View,
  box: Box,
  k: number,
  anchor0: Pt,
  anchor: Pt,
  canvas: CanvasDims,
  angleDeg: number,
  sMax: number,
): ZoomResult {
  const want = view0.s * k;
  const { lo, hi } = zoomLimits(box, view0, canvas, angleDeg, sMax);
  const s = clamp(want, lo, hi);
  const px = (anchor0.x - view0.ox) / view0.s;
  const py = (anchor0.y - view0.oy) / view0.s;
  const raw = { s, ox: anchor.x - px * s, oy: anchor.y - py * s };
  const r0 = boxRect(raw, box, canvas);
  const c = clampCentre(r0.x + r0.w / 2, r0.y + r0.h / 2, r0.w, r0.h, canvas, angleDeg) ?? { x: 0.5, y: 0.5 };
  const rect = { x: c.x - r0.w / 2, y: c.y - r0.h / 2, w: r0.w, h: r0.h };
  const view = { s, ox: box.x - rect.x * canvas.w * s, oy: box.y - rect.y * canvas.h * s };
  return { view, rect, over: want / s };
}

/** 手柄对面那个不动的点（归一化）：角手柄是对角，边手柄是对边中点。 */
export function handleAnchor(rect: Rect, handle: string): Pt {
  const left = rect.x;
  const right = rect.x + rect.w;
  const top = rect.y;
  const bottom = rect.y + rect.h;
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  switch (handle) {
    case 'l':
      return { x: right, y: cy };
    case 'r':
      return { x: left, y: cy };
    case 't':
      return { x: cx, y: bottom };
    case 'b':
      return { x: cx, y: top };
    default:
      return { x: handle.includes('l') ? right : left, y: handle.includes('t') ? bottom : top };
  }
}

/** 手柄自己那个点（归一化）：拖动按位移算，不按手指按下时离手柄中心多远算，免得一按就跳。 */
export function handlePoint(rect: Rect, handle: string): Pt {
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const x = handle.includes('l') ? rect.x : handle.includes('r') ? rect.x + rect.w : cx;
  const y = handle.includes('t') ? rect.y : handle.includes('b') ? rect.y + rect.h : cy;
  return { x, y };
}

/**
 * 拖手柄时手指的屏幕位置：在边距以内照原样；超出边距的那一段乘 `EDGE_GAIN`，
 * 这样框边贴在边距上以后，再往外拖还能明显放宽裁剪。
 */
export function gainPointer(p: Pt, pv: Size, margin = CROP_MARGIN, gain = EDGE_GAIN): Pt {
  const g = (v: number, lo: number, hi: number) => (v < lo ? lo - (lo - v) * gain : v > hi ? hi + (v - hi) * gain : v);
  return { x: g(p.x, margin, pv.w - margin), y: g(p.y, margin, pv.h - margin) };
}

/**
 * 拖手柄时的显示视图：框在开始那个视图里放得下就不动视图（框跟着手指）；
 * 框要出边距时，以对面锚点为中心把照片缩小，框边钉在边距上，裁剪在照片里继续变大。
 */
export function resizeView(view0: View, rect: Rect, anchor: Pt, canvas: CanvasDims, pv: Size, margin = CROP_MARGIN): View {
  const b = viewBox(view0, rect, canvas);
  const ax = view0.ox + anchor.x * canvas.w * view0.s;
  const ay = view0.oy + anchor.y * canvas.h * view0.s;
  let f = 1;
  const limit = (side: number, a: number, lo: number, hi: number) => {
    const d = side - a;
    if (d > 1e-6 && side > hi) f = Math.min(f, Math.max(0, hi - a) / d);
    else if (d < -1e-6 && side < lo) f = Math.min(f, Math.max(0, a - lo) / -d);
  };
  limit(b.x, ax, margin, pv.w - margin);
  limit(b.x + b.w, ax, margin, pv.w - margin);
  limit(b.y, ay, margin, pv.h - margin);
  limit(b.y + b.h, ay, margin, pv.h - margin);
  if (!(f > 0)) f = 1e-3;
  return f >= 1 ? { ...view0 } : scaleViewAt(view0, f, ax, ay);
}

export function easeOut(t: number): number {
  const u = clamp(t, 0, 1);
  return 1 - (1 - u) ** 3;
}

/**
 * 回弹动画的中间视图：比例按对数插值，`rect` 的中心在屏幕上直线走，框和照片一起平滑地回到居中最大。
 */
export function lerpView(from: View, to: View, rect: Rect, canvas: CanvasDims, t: number): View {
  const e = easeOut(t);
  const s = Math.exp(Math.log(from.s) + (Math.log(to.s) - Math.log(from.s)) * e);
  const pcx = (rect.x + rect.w / 2) * canvas.w;
  const pcy = (rect.y + rect.h / 2) * canvas.h;
  const fx = from.ox + pcx * from.s;
  const fy = from.oy + pcy * from.s;
  const tx = to.ox + pcx * to.s;
  const ty = to.oy + pcy * to.s;
  const cx = fx + (tx - fx) * e;
  const cy = fy + (ty - fy) * e;
  return { s, ox: cx - pcx * s, oy: cy - pcy * s };
}

/** 框里有没有露出照片外面（拉直后的空角）：框四角都在拉直后的照片里才算盖满。 */
export function boxCovered(view: View, box: Box, canvas: CanvasDims, angleDeg: number): boolean {
  return insideStraightened(boxRect(view, box, canvas), canvas, angleDeg);
}

/**
 * 框最多伸出拉直后照片多少（画布像素，≤ 0 = 盖满）。核心存的裁剪框是 6 位小数，拉直时可能伸出零点几个像素，
 * 屏幕上看不见；测试按屏幕像素量这一点，不按浮点严格比。
 */
export function coverOvershoot(rect: Rect, canvas: CanvasDims, angleDeg: number): number {
  const W = canvas.w;
  const H = canvas.h;
  const t = (angleDeg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const x0 = rect.x * W - W / 2;
  const y0 = rect.y * H - H / 2;
  const x1 = x0 + rect.w * W;
  const y1 = y0 + rect.h * H;
  let worst = Math.max(-rect.x * W, -rect.y * H, (rect.x + rect.w - 1) * W, (rect.y + rect.h - 1) * H);
  for (const [dx, dy] of [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
  ] as const) {
    worst = Math.max(worst, Math.abs(dx * c + dy * s) - W / 2, Math.abs(-dx * s + dy * c) - H / 2);
  }
  return worst;
}

/**
 * 换比例（或横竖对调）时的新框：大小用核心给的那个最大框，中心尽量留在原来裁剪的中心。
 * 放不下就沿着照片边挪进来。`base` 是核心按画面中心给的框。
 */
export function recentre(base: Rect, centre: Pt, canvas: CanvasDims, angleDeg: number): Rect {
  const c = clampCentre(centre.x, centre.y, base.w, base.h, canvas, angleDeg);
  if (!c) return { ...base };
  return { x: c.x - base.w / 2, y: c.y - base.h / 2, w: base.w, h: base.h };
}
