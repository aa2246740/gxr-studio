"""成片空间调整。各阶段内部用 float32，方框滤波仅在累加时用 float64。"""

from __future__ import annotations

import math
from collections.abc import Iterator

import numpy as np
from numpy.typing import NDArray

MAX_PROXY = 256
_MAX_DENOISE_RADIUS = 7
FloatArray = NDArray[np.float32]
Pixels = NDArray[np.uint8]


def _half_up(x: float) -> int:
    return int(math.floor(x + 0.5))


def _q8(x: FloatArray) -> Pixels:
    values = np.floor(np.clip(x * 255.0, 0.0, 255.0) + 0.5)
    return np.asarray(np.clip(values, 0, 255), dtype=np.uint8)


def _luma(rgb: FloatArray) -> FloatArray:
    y: FloatArray = 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]
    return y


def _bands(height: int) -> Iterator[tuple[int, int]]:
    """大图的 RGB 中间结果只保留当前这批行。"""
    for start in range(0, height, 128):
        yield start, min(start + 128, height)


def _proxy_size(w: int, h: int) -> tuple[int, int]:
    if max(w, h) <= MAX_PROXY:
        return w, h
    scale = MAX_PROXY / max(w, h)
    return max(1, min(w, _half_up(w * scale))), max(1, min(h, _half_up(h * scale)))


def _coordinates(src: int, dst: int) -> tuple[NDArray[np.intp], NDArray[np.intp], FloatArray]:
    pos = (np.arange(dst, dtype=np.float32) + 0.5) * np.float32(src / dst) - 0.5
    pos = np.clip(pos, 0.0, src - 1)
    base = np.floor(pos)
    lo = base.astype(np.intp)
    return lo, np.minimum(lo + 1, src - 1), pos - base


def _bilinear(src: FloatArray, dw: int, dh: int) -> FloatArray:
    """按像素中心做四点插值，先横向再纵向，单通道和 RGB 共用。"""
    sh, sw = src.shape[:2]
    if (sw, sh) == (dw, dh):
        return src
    x0, x1, tx = _coordinates(sw, dw)
    y0, y1, ty = _coordinates(sh, dh)
    ty = ty[:, None]
    if src.ndim == 3:
        tx, ty = tx[:, None], ty[..., None]
    rows = src[:, x0] * (1.0 - tx) + src[:, x1] * tx
    out: FloatArray = rows[y0] * (1.0 - ty) + rows[y1] * ty
    return out


def box_h(arr: FloatArray, r: int) -> FloatArray:
    """分批处理整行，限制大图前缀和占用的临时内存。"""
    out = np.empty_like(arr, dtype=np.float32)
    width = 2 * r + 1
    for start in range(0, len(arr), 256):
        rows = arr[start : start + 256]
        padded = np.pad(rows, ((0, 0), (r, r)), mode="edge")
        prefix = np.empty((len(rows), padded.shape[1] + 1), dtype=np.float64)
        prefix[:, 0] = 0
        np.cumsum(padded, axis=1, dtype=np.float64, out=prefix[:, 1:])
        out[start : start + 256] = (prefix[:, width:] - prefix[:, :-width]) / width
    return out


def box_v(arr: FloatArray, r: int) -> FloatArray:
    return box_h(arr.T, r).T


def _box(arr: FloatArray, r: int) -> FloatArray:
    return box_v(box_h(arr, r), r)


def min_h(arr: FloatArray, r: int) -> FloatArray:
    padded = np.pad(arr, ((0, 0), (r, r)), mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, 2 * r + 1, axis=1)
    return np.asarray(windows.min(axis=-1), dtype=np.float32)


def min_v(arr: FloatArray, r: int) -> FloatArray:
    return min_h(arr.T, r).T


def fast_gauss(u: FloatArray) -> FloatArray:
    denom = 1.0 + u * (1.0 + u * (0.5 + u * 0.16666667))
    return np.divide(np.float32(1.0), denom, dtype=np.float32)


def _inv_2sigma_sq(sigma: float) -> np.float32:
    return np.float32(0.5 / (sigma * sigma))


def _neighbors(plane: FloatArray, radius: int, axis: int) -> Iterator[FloatArray]:
    """按 -radius 到 +radius 顺序返回平移视图，边缘重复最外侧像素。"""
    rows = plane.swapaxes(0, axis)
    padded = np.pad(rows, ((radius, radius), (0, 0)), mode="edge")
    for start in range(2 * radius + 1):
        yield padded[start : start + len(rows)].swapaxes(0, axis)


def _bilateral_luma(y: FloatArray, amount: int, scale: float) -> FloatArray:
    dl = amount / 100.0
    radius = max(1, min(5, _half_up((1.5 + 2.5 * dl) * scale)))
    space = _inv_2sigma_sq(max(0.75, radius * 0.55))
    intensity = _inv_2sigma_sq(0.025 + 0.115 * dl)
    current = y
    for axis in (1, 0):
        total = np.zeros_like(y)
        weighted = np.zeros_like(y)
        for d, neighbor in enumerate(_neighbors(current, radius, axis), -radius):
            dy = neighbor - current
            weight = fast_gauss(np.float32(d * d) * space + dy * dy * intensity)
            total += weight
            weighted += weight * neighbor
        current = weighted / total
    blend = np.float32(min(1.0, max(0.0, dl * 2.0)))
    return y + blend * (current - y)


def _bilateral_chroma(y: FloatArray, cb: FloatArray, cr: FloatArray, amount: int, scale: float) -> tuple[FloatArray, FloatArray]:
    dc = amount / 100.0
    radius = max(2, min(_MAX_DENOISE_RADIUS, _half_up((2.5 + 4.5 * dc) * scale)))
    space = _inv_2sigma_sq(max(1.0, radius * 0.55))
    guide = _inv_2sigma_sq(0.06 + 0.08 * dc)
    color = _inv_2sigma_sq(0.04 + 0.18 * dc)
    blue, red = cb, cr
    for axis in (1, 0):
        total = np.zeros_like(y)
        sum_b = np.zeros_like(y)
        sum_r = np.zeros_like(y)
        # 两遍都以原始亮度为引导，纵向的色差则取自横向滤波结果。
        neighbors = zip(_neighbors(y, radius, axis), _neighbors(blue, radius, axis), _neighbors(red, radius, axis), strict=True)
        for d, (yn, bn, rn) in enumerate(neighbors, -radius):
            dy, db, dr = yn - y, bn - blue, rn - red
            distance = np.float32(d * d) * space + dy * dy * guide + (db * db + dr * dr) * color
            weight = fast_gauss(np.asarray(distance, dtype=np.float32))
            total += weight
            sum_b += weight * bn
            sum_r += weight * rn
        blue, red = sum_b / total, sum_r / total
    blend = np.float32(min(1.0, max(0.0, dc * 2.0)))
    return cb + blend * (blue - cb), cr + blend * (red - cr)


def _denoise_rows(rgb: Pixels, luma: int, chroma: int, scale: float) -> Pixels:
    src = rgb.astype(np.float32) / np.float32(255.0)
    y = _luma(src)
    r, g, b = src[..., 0], src[..., 1], src[..., 2]
    cb = -0.114572 * r - 0.385428 * g + 0.5 * b
    cr = 0.5 * r - 0.454153 * g - 0.045847 * b
    if chroma > 0:
        cb, cr = _bilateral_chroma(y, cb, cr, chroma, scale)
    if luma > 0:
        y = _bilateral_luma(y, luma, scale)
    r = y + 1.5748 * cr
    g = y - 0.187324 * cb - 0.468124 * cr
    b = y + 1.8556 * cb
    return _q8(np.clip(np.stack((r, g, b), axis=-1), 0.0, 1.0))


def apply_denoise(rgb: Pixels, luma: int, chroma: int) -> Pixels:
    if luma == 0 and chroma == 0:
        return rgb
    h, w = rgb.shape[:2]
    scale = min(1.5, max(0.5, max(w, h) / 2048.0))
    # 每块上下多取一个最大半径，保证纵向滤波跨块时仍使用真实邻行。
    out = np.empty_like(rgb)
    for start, stop in _bands(h):
        top = max(0, start - _MAX_DENOISE_RADIUS)
        rows = _denoise_rows(rgb[top : stop + _MAX_DENOISE_RADIUS], luma, chroma, scale)
        out[start:stop] = rows[start - top : stop - top]
    return out


def _airlight(rgb: FloatArray) -> FloatArray:
    h, w = rgb.shape[:2]
    sx = [min(w - 1, math.floor((gx + 0.5) * w / 32.0)) for gx in range(32)]
    sy = [min(h - 1, math.floor((gy + 0.5) * h / 32.0)) for gy in range(32)]
    samples = rgb[np.ix_(sy, sx)]
    minimum = samples.min(axis=-1)
    peak = float(minimum.max())
    if peak < 1e-4:
        return np.full(3, 0.95, dtype=np.float32)
    u = minimum / np.float32(peak)
    u2 = u * u
    u4 = u2 * u2
    weights = (u4 * u4).astype(np.float64)
    avg = (weights[..., None] * samples.astype(np.float64)).sum(axis=(0, 1)) / weights.sum()
    return np.asarray(np.clip(avg.astype(np.float32), 0.55, 0.98), dtype=np.float32)


def _guided_coefficients(guide: FloatArray, signal: FloatArray, radius: int) -> tuple[FloatArray, FloatArray]:
    mean_i = _box(guide, radius)
    mean_p = _box(signal, radius)
    var = np.maximum(np.float32(0.0), _box(guide * guide, radius) - mean_i * mean_i)
    cov = _box(guide * signal, radius) - mean_i * mean_p
    a = np.divide(cov, var + np.float32(0.002), dtype=np.float32)
    b = np.subtract(mean_p, a * mean_i, dtype=np.float32)
    return _box(a, radius), _box(b, radius)


def _self_guided(y: FloatArray, radius: int, eps: float) -> tuple[FloatArray, FloatArray]:
    mean = _box(y, radius)
    var = np.maximum(np.float32(0.0), _box(y * y, radius) - mean * mean)
    a = np.divide(var, var + np.float32(eps), dtype=np.float32)
    b = np.multiply(1.0 - a, mean, dtype=np.float32)
    return _box(a, radius), _box(b, radius)


def apply_dehaze(rgb: Pixels, amount: int) -> Pixels:
    if amount == 0:
        return rgb
    h, w = rgb.shape[:2]
    src = rgb.astype(np.float32) / np.float32(255.0)
    air = _airlight(src)
    pw, ph = _proxy_size(w, h)
    proxy = _bilinear(src, pw, ph)
    guide = _luma(proxy)
    radius = max(2, _half_up(max(pw, ph) * 0.06))
    out = np.empty_like(rgb)
    if amount > 0:
        d = np.float32(amount / 100.0)
        omega = np.float32(0.85 * d)
        t_min = np.float32(max(0.22, 1.0 - 0.72 * float(d)))
        dark = np.clip((proxy / air).min(axis=-1), 0.0, 1.0)
        r_min = max(1, _half_up(max(pw, ph) * 0.015))
        dark_min = min_v(min_h(dark, r_min), r_min)
        ma, mb = _guided_coefficients(guide, np.float32(1.0) - omega * dark_min, radius)
        t = np.clip(_bilinear(ma, w, h) * _luma(src) + _bilinear(mb, w, h), t_min, np.float32(1.0))
        for start, stop in _bands(h):
            result = (src[start:stop] - air) / t[start:stop, :, None] + air
            out[start:stop] = _q8(np.clip(result, 0.0, 1.0))
    else:
        d = np.float32(-amount / 100.0)
        smooth = _bilinear(_box(guide, radius), w, h)
        mist = np.array([0.92, 0.93, 0.95], dtype=np.float32) * np.float32(0.65) + air * np.float32(0.35)
        veil = np.clip(d * np.float32(0.55) * (0.45 + 0.55 * (1.0 - smooth)), 0.0, 0.75)
        for start, stop in _bands(h):
            alpha = veil[start:stop, :, None]
            result = src[start:stop] * (1.0 - alpha) + mist * alpha
            out[start:stop] = _q8(np.clip(result, 0.0, 1.0))
    return out


def _texture_delta(y: FloatArray, texture: int) -> FloatArray:
    scale = min(2.0, max(0.5, max(y.shape) / 2048.0))
    radius = max(2, min(8, _half_up(4.0 * scale)))
    ma, mb = _self_guided(y, radius, 0.015)
    base = ma * y + mb
    gain = np.float32(texture / 100.0 * (1.15 if texture > 0 else 0.90))
    weight = np.clip(4.0 * y * (1.0 - y) + 0.35, 0.0, 1.0)
    return np.clip(gain * (y - base) * weight, -0.25, 0.25)


def _clarity_delta(y: FloatArray, clarity: int) -> FloatArray:
    h, w = y.shape
    pw, ph = _proxy_size(w, h)
    radius = max(2, _half_up(max(pw, ph) * 0.04))
    ma, mb = _self_guided(_bilinear(y, pw, ph), radius, 0.04)
    base = _bilinear(ma, w, h) * y + _bilinear(mb, w, h)
    gain = np.float32(clarity / 100.0 * (0.95 if clarity > 0 else 0.85))
    weight = 4.0 * y * (1.0 - y)
    return np.clip(gain * (y - base) * weight, -0.35, 0.35)


def _recombine(src: FloatArray, y: FloatArray, new_y: FloatArray) -> Pixels:
    nonblack = y > 1e-4
    ratio = np.clip(new_y / np.where(nonblack, y, 1.0), 0.25, 2.5)
    shifted = src + (new_y - y)[..., None]
    mixed = shifted * 0.35 + (src * ratio[..., None]) * 0.65
    return _q8(np.clip(np.where(nonblack[..., None], mixed, shifted), 0.0, 1.0))


def apply_detail(rgb: Pixels, clarity: int, texture: int) -> Pixels:
    if clarity == 0 and texture == 0:
        return rgb
    src = rgb.astype(np.float32) / np.float32(255.0)
    y = _luma(src)
    # 两个尺度都取原图亮度，只在叠加完两份增量后限幅、量化。
    new_y = y
    if texture:
        new_y = new_y + _texture_delta(y, texture)
    if clarity:
        new_y = new_y + _clarity_delta(y, clarity)
    new_y = np.clip(new_y, 0.0, 1.0)
    out = np.empty_like(rgb)
    for start, stop in _bands(len(src)):
        out[start:stop] = _recombine(src[start:stop], y[start:stop], new_y[start:stop])
    return out
