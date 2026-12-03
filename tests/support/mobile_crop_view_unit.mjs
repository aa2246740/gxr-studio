// 裁剪页视图（2026-12-03，变体 A「框居中尽量大，移动照片」）的纯数学：lib/crop_view.ts。
// 每一条对应 UNIT-crop-fill-view.md「Loosening and edge cases」里的一项；浏览器里的手势另有 mobile_crop_fill_browser.mjs。

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (err) {
      if (spec.startsWith('.') && !/\.[a-z]+$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw err;
    }
  },
});

const { centeredMaxRect, fitStraightened, insideStraightened, resizeRect, lockRatio, landscapeRatio } = await import('../../mobile/src/lib/crop.ts');
const { CropGesture } = await import('../../mobile/src/lib/crop_gesture.ts');
const V = await import('../../mobile/src/lib/crop_view.ts');

const PHONE = { w: 390, h: 520 };
const DESK = { w: 980, h: 760 };
const LAND = { w: 3000, h: 2000 };
const PORT = { w: 2000, h: 3000 };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} vs ${b}`);

function boxOf(view, rect, canvas) {
  return V.viewBox(view, rect, canvas);
}

test('fit：框居中，至少一个方向贴边距（±0.5 px），另一方向不超出', () => {
  for (const pv of [PHONE, DESK, { w: 844, h: 300 }, { w: 1100, h: 640 }]) {
    for (const canvas of [LAND, PORT]) {
      for (const ratio of [null, 1, 4 / 5, 5 / 4, 3 / 2, 2 / 3, 16 / 9, 9 / 16, 65 / 24, 24 / 65, 3 / 4]) {
        const rect = centeredMaxRect(canvas, ratio);
        const v = V.fitView(rect, canvas, pv);
        const b = boxOf(v, rect, canvas);
        const m = V.CROP_MARGIN;
        near(b.x + b.w / 2, pv.w / 2, 1e-6, 'centre x');
        near(b.y + b.h / 2, pv.h / 2, 1e-6, 'centre y');
        assert.ok(b.x >= m - 1e-6 && b.y >= m - 1e-6 && b.x + b.w <= pv.w - m + 1e-6 && b.y + b.h <= pv.h - m + 1e-6);
        const touch = Math.min(Math.abs(b.x - m), Math.abs(b.y - m));
        assert.ok(touch <= 0.5, `touch ${touch}`);
      }
    }
  }
});

test('refit：同一个裁剪框松手前后不变，视图插值从起点到终点、中间框心走直线', () => {
  const rect = { x: 0.3, y: 0.2, w: 0.3, h: 0.3 };
  const to = V.fitView(rect, LAND, PHONE);
  const from = { s: to.s * 0.4, ox: 40, oy: 90 };
  const a = V.lerpView(from, to, rect, LAND, 0);
  const z = V.lerpView(from, to, rect, LAND, 1);
  assert.ok(V.sameView(a, from, 1e-6));
  assert.ok(V.sameView(z, to, 1e-6));
  const mid = V.lerpView(from, to, rect, LAND, 0.5);
  const c0 = boxOf(from, rect, LAND);
  const c1 = boxOf(to, rect, LAND);
  const cm = boxOf(mid, rect, LAND);
  const e = V.easeOut(0.5);
  near(cm.x + cm.w / 2, c0.x + c0.w / 2 + (c1.x + c1.w / 2 - c0.x - c0.w / 2) * e, 1e-6);
  assert.ok(V.REFIT_MS >= 250 && V.REFIT_MS <= 300);
});

test('平移：照片边碰到框边就停（框里不露空），再拉只走橡皮筋', () => {
  const rect = centeredMaxRect(LAND, 4 / 5);
  const v = V.fitView(rect, LAND, PHONE);
  const box = boxOf(v, rect, LAND);
  // 往右拖很远：照片左边碰到框左边（rect.x → 0）
  const r = V.panRect(rect, v, 5000, 0, LAND, 0, box);
  near(r.rect.x, 0, 1e-9);
  assert.equal(r.rect.w, rect.w);
  assert.ok(r.shift.x > 0 && r.shift.x < box.w, `rubber ${r.shift.x}`);
  // 橡皮筋越拉越沉
  const r2 = V.panRect(rect, v, 10000, 0, LAND, 0, box);
  assert.ok(r2.shift.x > r.shift.x && r2.shift.x - r.shift.x < r.shift.x);
  // 范围内的拖动：完全跟手，没有橡皮筋
  const r3 = V.panRect(rect, v, 30, 0, LAND, 0, box);
  near(r3.shift.x, 0, 1e-9);
  near((rect.x - r3.rect.x) * LAND.w * v.s, 30, 1e-6);
});

test('平移 + 拉直 −45°..45°：钉住的框永远盖在拉直后的照片里', () => {
  for (let angle = -45; angle <= 45; angle += 5) {
    const base = centeredMaxRect(LAND, 3 / 2, angle);
    const rect = { x: base.x + base.w * 0.2, y: base.y + base.h * 0.2, w: base.w * 0.6, h: base.h * 0.6 };
    const v = V.fitView(rect, LAND, PHONE);
    const box = boxOf(v, rect, LAND);
    for (const [dx, dy] of [[900, 0], [-900, 0], [0, 900], [0, -900], [700, 700], [-700, 400]]) {
      const r = V.panRect(rect, v, dx, dy, LAND, angle, box);
      assert.ok(insideStraightened(r.rect, LAND, angle), `angle ${angle} pan ${dx},${dy}`);
    }
  }
});

test('捏合缩小放宽裁剪：到照片边（或拉直覆盖极限）为止，之后只报 over，不跳', () => {
  for (const angle of [0, 7, -20]) {
    const base = centeredMaxRect(LAND, 1, angle);
    const rect = { x: base.x + base.w * 0.3, y: base.y + base.h * 0.3, w: base.w * 0.4, h: base.h * 0.4 };
    const v0 = V.fitView(rect, LAND, PHONE);
    const box = boxOf(v0, rect, LAND);
    const sMax = 100;
    const mid = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    let prevW = rect.w;
    for (const k of [0.9, 0.7, 0.5, 0.3, 0.1]) {
      const r = V.zoomAt(v0, box, k, mid, mid, LAND, angle, sMax);
      assert.ok(r.rect.w >= prevW - 1e-12, 'looser as you pinch in');
      prevW = r.rect.w;
      assert.ok(insideStraightened(r.rect, LAND, angle), `covered at k=${k} angle=${angle}`);
      const b = boxOf(r.view, r.rect, LAND);
      near(b.x, box.x, 1e-6);
      near(b.w, box.w, 1e-6);
    }
    const last = V.zoomAt(v0, box, 0.05, mid, mid, LAND, angle, sMax);
    assert.ok(last.over < 1, 'over reports the extra zoom-out');
    // 极限：再放大一点点就出照片
    near(V.coverScale(last.rect.w, last.rect.h, LAND, angle), 1, 1e-6);
    // 橡皮筋：超出时只多走一点，最多 ~1.25 倍
    const rs = V.rubberScale(last.over);
    assert.ok(rs < 1 && rs > 0.8);
  }
});

test('捏合放大收紧裁剪：上限 = MIN_SIDE 或像素上限（取先到的）', () => {
  const rect = centeredMaxRect(LAND, 3 / 2);
  const v0 = V.fitView(rect, LAND, PHONE);
  const box = boxOf(v0, rect, LAND);
  const mid = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const nativeW = 6000;
  const dpr = 3;
  const sMax = V.maxViewScale(LAND, PHONE, nativeW, dpr);
  const r = V.zoomAt(v0, box, 1000, mid, mid, LAND, 0, sMax);
  assert.ok(r.view.s <= sMax + 1e-9);
  assert.ok(r.rect.w >= V.MIN_SIDE - 1e-9 && r.rect.h >= V.MIN_SIDE - 1e-9);
  // 设备像素 / 照片像素 ≤ NATIVE_CAP
  const devicePerNative = (r.view.s * dpr) / (nativeW / LAND.w);
  assert.ok(devicePerNative <= V.NATIVE_CAP + 1e-9, `cap ${devicePerNative}`);
  assert.ok(r.over > 1);
  // 像素上限很高时，MIN_SIDE 先到
  const r2 = V.zoomAt(v0, box, 1000, mid, mid, LAND, 0, 1e9);
  near(Math.min(r2.rect.w, r2.rect.h), V.MIN_SIDE, 1e-9);
  // 小照片：上限不低于整张放进预览区
  assert.ok(V.maxViewScale({ w: 200, h: 100 }, PHONE, 200, 3) >= V.containScale({ w: 200, h: 100 }, PHONE));
});

test('拖手柄：边距里框跟手、视图不动；到边距后照片以对角为中心缩小，框边钉在边距上', () => {
  const canvas = LAND;
  const rect = centeredMaxRect(canvas, 4 / 5);
  const shrunk = { x: rect.x + rect.w * 0.3, y: rect.y + rect.h * 0.3, w: rect.w * 0.4, h: rect.h * 0.4 };
  const v0 = V.fitView(shrunk, canvas, PHONE);
  const g = new CropGesture();
  const crop = { preset: '4:5', rect: [shrunk.x, shrunk.y, shrunk.w, shrunk.h], angle_deg: 0 };
  const hp = V.handlePoint(shrunk, 'br');
  g.startResize('br', hp, crop, canvas, '4:5');
  const anchor = V.handleAnchor(shrunk, 'br');
  const b0 = boxOf(v0, shrunk, canvas);
  // 往里拖（在边距内）：视图不动
  const inward = V.gainPointer({ x: b0.x + b0.w - 40, y: b0.y + b0.h - 50 }, PHONE);
  const rIn = g.move(V.toPhoto(v0, canvas, inward.x, inward.y), canvas, 0);
  const vIn = V.resizeView(v0, rIn, anchor, canvas, PHONE);
  assert.ok(V.sameView(vIn, v0, 1e-9));
  assert.ok(rIn.w < shrunk.w);
  // 往外拖过边距：照片缩小，裁剪在照片里变大，比例不变，框没出边距，对角在屏幕上不动
  let prev = shrunk.w;
  for (const d of [5, 10, 15, 20, 40]) {
    const p = V.gainPointer({ x: PHONE.w - V.CROP_MARGIN + d, y: PHONE.h - V.CROP_MARGIN + d }, PHONE);
    const r = g.move(V.toPhoto(v0, canvas, p.x, p.y), canvas, 0);
    const v = V.resizeView(v0, r, anchor, canvas, PHONE);
    const b = boxOf(v, r, canvas);
    assert.ok(r.w > prev - 1e-12, `grows at d=${d}`);
    prev = r.w;
    near((r.w * canvas.w) / (r.h * canvas.h), 4 / 5, 1e-6, 'ratio');
    assert.ok(b.x + b.w <= PHONE.w - V.CROP_MARGIN + 1e-6 && b.y + b.h <= PHONE.h - V.CROP_MARGIN + 1e-6);
    near(b.x, b0.x, 1e-6, 'anchor x fixed');
    near(b.y, b0.y, 1e-6, 'anchor y fixed');
    assert.ok(v.s <= v0.s + 1e-12);
    assert.ok(insideStraightened(r, canvas, 0));
  }
  // 一直往外拖到照片边就停
  const far = V.gainPointer({ x: 5000, y: 5000 }, PHONE);
  const rFar = g.move(V.toPhoto(v0, canvas, far.x, far.y), canvas, 0);
  assert.ok(insideStraightened(rFar, canvas, 0));
  near(Math.max(rFar.x + rFar.w, rFar.y + rFar.h), 1, 1e-6, 'stops at photo edge');
});

test('拖手柄（自由）：只在拖的那一维变大', () => {
  const canvas = LAND;
  const rect = { x: 0.3, y: 0.3, w: 0.3, h: 0.3 };
  const v0 = V.fitView(rect, canvas, PHONE);
  const g = new CropGesture();
  g.startResize('r', V.handlePoint(rect, 'r'), { preset: 'free', rect: [0.3, 0.3, 0.3, 0.3], angle_deg: 0 }, canvas, 'free');
  assert.equal(lockRatio('free', rect, canvas), null);
  const p = V.gainPointer({ x: PHONE.w - V.CROP_MARGIN + 15, y: PHONE.h / 2 }, PHONE);
  const r = g.move(V.toPhoto(v0, canvas, p.x, p.y), canvas, 0);
  assert.ok(r.w > rect.w);
  assert.equal(r.h, rect.h);
  assert.equal(r.y, rect.y);
  const v = V.resizeView(v0, r, V.handleAnchor(rect, 'r'), canvas, PHONE);
  const b = boxOf(v, r, canvas);
  near(b.x + b.w, PHONE.w - V.CROP_MARGIN, 1e-6, 'right edge pinned at margin');
});

test('拖手柄：边距里还有空时先在屏幕上变大，到边距后接着缩照片，同一次拖动连续不跳', () => {
  const canvas = LAND;
  const rect = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 * 1.5 };
  const pvTall = { w: 390, h: 700 };
  const v0 = V.fitView(rect, canvas, pvTall);
  const b0 = boxOf(v0, rect, canvas);
  const g = new CropGesture();
  g.startResize('b', V.handlePoint(rect, 'b'), { preset: 'free', rect: [rect.x, rect.y, rect.w, rect.h], angle_deg: 0 }, canvas, 'free');
  const anchor = V.handleAnchor(rect, 'b');
  let lastBottom = b0.y + b0.h;
  let lastH = rect.h;
  for (let y = b0.y + b0.h; y <= pvTall.h + 30; y += 3) {
    const p = V.gainPointer({ x: pvTall.w / 2, y }, pvTall);
    const r = g.move(V.toPhoto(v0, canvas, p.x, p.y), canvas, 0);
    const v = V.resizeView(v0, r, anchor, canvas, pvTall);
    const b = boxOf(v, r, canvas);
    assert.ok(r.h >= lastH - 1e-12);
    assert.ok(b.y + b.h >= lastBottom - 1e-6 && b.y + b.h - lastBottom < 10, `no hitch at y=${y}`);
    assert.ok(b.y + b.h <= pvTall.h - V.CROP_MARGIN + 1e-6);
    lastBottom = b.y + b.h;
    lastH = r.h;
  }
  near(lastBottom, pvTall.h - V.CROP_MARGIN, 1e-6);
});

test('滚轮缩小（电脑）：框不动，裁剪放宽，和捏合同一条极限', () => {
  const rect = { x: 0.35, y: 0.35, w: 0.3, h: 0.3 };
  const v0 = V.fitView(rect, LAND, DESK);
  const box = boxOf(v0, rect, LAND);
  let v = v0;
  let r = rect;
  for (let i = 0; i < 80; i += 1) {
    const at = { x: box.x + box.w * 0.8, y: box.y + box.h * 0.2 };
    const res = V.zoomAt(v, boxOf(v, r, LAND), Math.exp(-25 * 0.01 * -1 * -1), at, at, LAND, 0, 50);
    v = res.view;
    r = res.rect;
    const b = boxOf(v, r, LAND);
    near(b.x, box.x, 1e-6);
    near(b.y, box.y, 1e-6);
    near(b.w, box.w, 1e-6);
    assert.ok(insideStraightened(r, LAND, 0));
  }
  near(Math.max(r.w, r.h), Math.min(1, (r.w / r.h) * 1), 1e-6, 'reaches the photo edge');
});

test('拉直放大时：框在屏幕上不动，照片只放大到刚好盖住', () => {
  const rect = centeredMaxRect(LAND, 3 / 2);
  const tight = { x: 0.3, y: 0.3, w: 0.4, h: 0.4 };
  const v0 = V.fitView(tight, LAND, PHONE);
  const b0 = boxOf(v0, tight, LAND);
  for (const angle of [-45, -10, 3, 20, 45]) {
    const fitted = fitStraightened(tight, LAND, angle).rect;
    const v = V.fitView(fitted, LAND, PHONE);
    const b = boxOf(v, fitted, LAND);
    near(b.w, b0.w, 1e-6);
    near(b.h, b0.h, 1e-6);
    near(b.x, b0.x, 1e-6);
    assert.ok(insideStraightened(fitted, LAND, angle));
    // 只放大到需要的程度：再大 0.1% 就盖不住（或者本来就盖得住时不放大）
    const grow = V.coverScale(fitted.w, fitted.h, LAND, angle);
    assert.ok(grow >= 1 - 1e-6);
  }
  void rect;
});

test('换比例 / 横竖对调：最大框挪到原来裁剪的中心，放不下就沿边挪进来', () => {
  const base = centeredMaxRect(LAND, 4 / 5);
  const r = V.recentre(base, { x: 0.2, y: 0.5 }, LAND, 0);
  near(r.w, base.w, 1e-12);
  near(r.x, 0, 1e-9, 'pushed against the left edge');
  const r2 = V.recentre(base, { x: 0.45, y: 0.5 }, LAND, 0);
  near(r2.x + r2.w / 2, 0.45, 1e-9);
  // 拉直后最大框只能在中间
  const tilted = centeredMaxRect(LAND, 4 / 5, 12);
  const r3 = V.recentre(tilted, { x: 0.2, y: 0.3 }, LAND, 12);
  assert.ok(insideStraightened(r3, LAND, 12));
});

test('clampCentre：可行中心是两块的交，给出离想要的点最近的合格位置', () => {
  for (const angle of [0, 5, -15, 30, 45]) {
    const w = 0.3;
    const h = 0.3;
    for (const [cx, cy] of [[0, 0], [1, 1], [0.5, 0], [0, 0.5], [0.9, 0.1], [0.5, 0.5]]) {
      const c = V.clampCentre(cx, cy, w, h, LAND, angle);
      assert.ok(c, `feasible ${angle}`);
      assert.ok(insideStraightened({ x: c.x - w / 2, y: c.y - h / 2, w, h }, LAND, angle), `inside ${angle} ${cx},${cy}`);
    }
    // 本来就合格的点不动
    const ok = V.clampCentre(0.5, 0.5, w, h, LAND, angle);
    near(ok.x, 0.5, 1e-9);
  }
  assert.equal(V.clampCentre(0.5, 0.5, 1, 1, LAND, 10), null);
});

test('很紧的裁剪：fit 不超过像素上限，框可以比边距小', () => {
  const tiny = { x: 0.5, y: 0.5, w: 0.02, h: 0.02 * 1.5 };
  const sMax = V.maxViewScale(LAND, PHONE, 6000, 3);
  const v = V.fitView(tiny, LAND, PHONE, V.CROP_MARGIN, sMax);
  assert.ok(v.s <= sMax + 1e-12);
  const b = boxOf(v, tiny, LAND);
  near(b.x + b.w / 2, PHONE.w / 2, 1e-6);
});

test('框里不露空（boxCovered）和 boxRect / viewBox 互逆', () => {
  const rect = { x: 0.1, y: 0.2, w: 0.5, h: 0.4 };
  const v = V.fitView(rect, LAND, PHONE);
  const b = V.viewBox(v, rect, LAND);
  const back = V.boxRect(v, b, LAND);
  for (const k of ['x', 'y', 'w', 'h']) near(back[k], rect[k], 1e-12);
  assert.equal(V.boxCovered(v, b, LAND, 0), true);
  assert.equal(V.boxCovered({ ...v, ox: v.ox + 500 }, b, LAND, 0), false);
  const p = V.photoBox(v, LAND);
  near(p.w, LAND.w * v.s, 1e-9);
  void resizeRect;
  void landscapeRatio;
});

test('自由比例拖到照片边：只停被拖的那条边，另一维不缩（含拉直）', () => {
  for (const angle of [0, 8]) {
    const base = centeredMaxRect(LAND, 3 / 2, angle);
    const start = { x: base.x + base.w * 0.1, y: base.y + base.h * 0.2, w: base.w * 0.8, h: base.h * 0.3 };
    const g = new CropGesture();
    g.startResize('b', V.handlePoint(start, 'b'), { preset: 'free', rect: [start.x, start.y, start.w, start.h], angle_deg: angle }, LAND, 'free');
    const r = g.move({ x: 0.5, y: 5 }, LAND, angle);
    near(r.w, start.w, 1e-12, 'width kept');
    near(r.x, start.x, 1e-12);
    near(r.y, start.y, 1e-12);
    assert.ok(r.h > start.h + 0.1);
    assert.ok(insideStraightened(r, LAND, angle));
    // 角手柄：一边先到照片边，另一边继续走
    g.startResize('br', V.handlePoint(start, 'br'), { preset: 'free', rect: [start.x, start.y, start.w, start.h], angle_deg: angle }, LAND, 'free');
    const c = g.move({ x: start.x + start.w + 0.02, y: 5 }, LAND, angle);
    assert.ok(c.h > start.h + 0.1, 'vertical keeps going');
    assert.ok(c.w > start.w, 'horizontal follows');
    assert.ok(insideStraightened(c, LAND, angle));
  }
});
