"""创意滤镜。每对像素的四个通道依次为 Y0、Y1、Cb、Cr，与 Rust 核心共用整数运算规则。"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import cast

import numpy as np
from numpy.typing import NDArray

from ..render.params import Creative

Bytes = NDArray[np.uint8]
Field = NDArray[np.int32]
Words = NDArray[np.uint32]
_BAND = 128


def _gain(spec: Creative, levels: tuple[int, int, int]) -> int:
    if spec.strength is None:
        return levels[spec.level - 1]
    position = spec.strength * 3 / 100
    segment = min(2, int(position))
    lower = (0, *levels)[segment]
    return lower + int((levels[segment] - lower) * (position - segment) + 0.5)


def _pairs(rgb: Bytes) -> Bytes:
    if rgb.shape[1] % 2:
        rgb = np.pad(rgb, ((0, 0), (0, 1), (0, 0)), mode="edge")
    return rgb.reshape(rgb.shape[0], -1, 6)


def _encode(pixels: Bytes) -> Bytes:
    # 按十进制定点计算，两个像素的色度只在取平均之后舍入一次。
    red, green, blue, red2, green2, blue2 = np.moveaxis(pixels, -1, 0).astype(np.int32)
    channels = np.empty((*pixels.shape[:-1], 4), dtype=np.uint8)
    channels[..., 0] = (299 * red + 587 * green + 114 * blue + 500) // 1000
    channels[..., 1] = (299 * red2 + 587 * green2 + 114 * blue2 + 500) // 1000
    red = red + red2
    green = green + green2
    blue = blue + blue2
    channels[..., 2] = np.minimum(255, (257_000_000 - 168736 * red - 331264 * green + 500000 * blue) // 2_000_000)
    channels[..., 3] = np.minimum(255, (257_000_000 + 500000 * red - 418688 * green - 81312 * blue) // 2_000_000)
    return channels


def _offsets(cb: Field, cr: Field) -> tuple[Field, Field, Field]:
    blue, red = cb - 128, cr - 128
    return (359 * red + 128) >> 8, (-88 * blue - 183 * red + 128) >> 8, (454 * blue + 128) >> 8


def _ceiling(cb: Field, cr: Field) -> Field:
    red, green, blue = _offsets(cb, cr)
    return cast(Field, np.minimum(248, 252 - np.maximum(np.maximum(red, green), blue)))


def _blur(field: Field, radius: int, passes: int, gain: int = 16, *, clamp: bool = False) -> Field:
    span = 2 * radius + 1
    reciprocal = (65536 + span // 2) // span
    for step in range(2 * passes):
        padded = np.pad(field, ((0, 0), (radius + 1, radius)), mode="edge")
        sums = padded.cumsum(axis=1, dtype=np.int32)
        mean = ((sums[:, span:] - sums[:, :-span]) * reciprocal + 32768) >> 16
        if step == 2 * passes - 1:
            mean = (mean * gain + 8) >> 4
        field = np.minimum(mean, 255).T if clamp else mean.T
    return field


def _coarse_sum(field: Field) -> Field:
    height, width = field.shape
    padded = np.pad(field, ((0, -height % 4), (0, -width % 4)))
    blocks = padded.reshape((height + 3) // 4, 4, (width + 3) // 4, 4)
    return cast(Field, blocks.sum(axis=(1, 3), dtype=np.int32))


def _coarse_sum_i64(field: NDArray[np.int64]) -> NDArray[np.int64]:
    height, width = field.shape
    padded = np.pad(field, ((0, -height % 4), (0, -width % 4)))
    blocks = padded.reshape((height + 3) // 4, 4, (width + 3) // 4, 4)
    return cast(NDArray[np.int64], blocks.sum(axis=(1, 3), dtype=np.int64))


def _up4(field: Field, shape: tuple[int, int]) -> Field:
    for size in reversed(shape):
        index = np.arange(size, dtype=np.int32) // 4
        fraction = np.arange(size, dtype=np.int32) % 4
        right = np.minimum(index + 1, field.shape[1] - 1)
        field = (field[:, index] * (4 - fraction) + field[:, right] * fraction).T
    return (field + 8) >> 4


def _hue(channel: NDArray[np.int64], weights: NDArray[np.int64], wide: Field, blurred: Field, shape: tuple[int, int]) -> Field:
    mean = np.where(weights != 0, _coarse_sum_i64(channel) // np.maximum(1, weights), 0).astype(np.int32)
    numerator = _blur((wide * (mean + 128) + 64) >> 7, 5, 3)
    shifted = np.where(blurred >= 8, ((numerator.astype(np.int64) << 7) // np.maximum(blurred, 1)) - 128, 0)
    hue = (shifted.clip(-127, 127) + 128).astype(np.int32)
    return _up4(hue, shape)


@dataclass
class _Glow:
    field: Field
    gain: int = 0
    hue: tuple[Field, Field] | None = None


def _floor(field: Field) -> tuple[int, bool]:
    padded = np.pad(field, ((0, 1), (0, 1)), mode="edge")
    horizontal = np.maximum(padded[:, :-1], padded[:, 1:])
    maxima = np.maximum(horizontal[:-1], horizontal[1:])
    budget = 2_200_000 * field.size // (536 * 356)
    for step in range(0, 49, 4):
        if np.count_nonzero(maxima > step) * 32 <= budget:
            return step, True
    return 48, False


def _hdf(samples: Bytes, mean: Field, spec: Creative) -> _Glow:
    shape = (mean.shape[0], mean.shape[1])
    luma = samples[..., :2]
    clipped = (luma >= 250).sum(axis=(2, 3), dtype=np.int32)
    signal = (((mean - 184) * 919 + 128) >> 8).clip(0, 255)
    energy = (signal * signal + 255) >> 8
    core = np.minimum(255, energy + clipped * 16)
    wide = (_coarse_sum(energy + clipped * 72) + 8) >> 4
    total = int(wide.sum())
    limit = 64 * wide.size
    scale, knee = 256, 255
    if total * 16 > limit:
        raw = 16 * limit // total
        scale = max(24, raw) if raw else 0
        knee = (255 * math.isqrt(math.isqrt(scale**3 << 8)) + 128) >> 8

    core = _blur(core, 8, 2, (68 * scale * scale + 32768) >> 16, clamp=True)
    blurred = _blur(wide, 5, 3)
    scaled = (blurred * 160 * scale + 2048) >> 12
    glow = _up4(scaled * knee // np.maximum(scaled + knee, 1), shape)
    screen = np.minimum(255, core + glow - ((core * glow + 128) >> 8))
    core = np.maximum(0, screen - ((16 * scale + 128) >> 8))
    floor, colour = _floor(core)
    factor = _gain(spec, (160, 210, 256) if scale < 256 else (126, 204, 256))
    field = (np.maximum(0, core - floor) * factor + 128) >> 8
    result = _Glow(field, _gain(spec, (152, 184, 216)))
    if colour and scale >= 128 and field.any():
        luma_i32 = luma.astype(np.int32)
        weight = np.where((luma_i32 >= 184) & (luma_i32 < 250), luma_i32 - 184, 0).sum(axis=3, dtype=np.int64)
        weights = _coarse_sum_i64(weight.sum(axis=2, dtype=np.int64))

        def hue(lane: int) -> Field:
            channel = (weight * (samples[..., lane].astype(np.int64) - 128)).sum(axis=2, dtype=np.int64)
            return _hue(channel, weights, wide, blurred, shape)

        result.hue = hue(2), hue(3)
    return result


def _leak(width: int, height: int, spec: Creative) -> Field:
    field = np.zeros((height, width), dtype=np.int32)
    x = np.arange(width, dtype=np.int32)
    y = np.arange(height, dtype=np.int32)[:, None]
    state = max(1, spec.seed) * 0x9E3779B1 & 0xFFFFFFFF
    for index in range(1 + ((state >> 18) & 1)):
        edge = state & 3
        length = width if edge < 2 else height
        along = (((state >> 2) & 255) * (length - 1)) >> 8
        offset = 4 + ((state >> 19) & 15)
        normal = 16 + ((state >> 10) & 7) + index * 4
        tangent = 10 + ((state >> 14) & 7) + index * 2
        peak = 80 + ((state >> 24) & 31) if index else 126 + ((state >> 24) & 63)
        if edge < 2:
            lx, ly = along, -offset if edge == 0 else height - 1 + offset
            dx, dy = tangent, normal
        else:
            lx, ly = -offset if edge == 2 else width - 1 + offset, along
            dx, dy = normal, tangent
        radius = (((x - lx) * dx) ** 2 + ((y - ly) * dy) ** 2) >> 14
        field += (np.maximum(0, 256 - radius) ** 2 * peak + 32768) >> 16
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
    return cast(Field, np.minimum(255, (field * _gain(spec, (10, 16, 24)) + 8) >> 4))


def _sample(pairs: Bytes, width: int, spec: Creative) -> _Glow:
    height = pairs.shape[0]
    long = int(max(width, height))

    def cells(size: int) -> int:
        return min(size, max(4, (size * 536 + long // 2) // long))

    gw, gh = cells(width), cells(height)
    if spec.kind == "light_leak":
        return _Glow(_leak(gw, gh, spec))
    # 原尺寸下每格四行 (0,2,4,6)，每行两个字 (0,2)。
    rows = np.arange(4 * gh) * height // (4 * gh)
    columns = np.arange(2 * gw) * width // (4 * gw)
    samples = pairs[rows[:, None], columns]
    if samples.shape[-1] == 6:
        samples = _encode(samples)
    samples = samples.reshape(gh, 4, gw, 2, 4).transpose(0, 2, 1, 3, 4).reshape(gh, gw, 8, 4)
    mean = samples[..., :2].sum(axis=(2, 3), dtype=np.int32) >> 4
    if spec.kind == "hdf":
        return _hdf(samples, mean, spec)
    signal = (((mean - 232) * 2838 + 128) >> 8).clip(0, 255)
    return _Glow(_blur(signal, 4, 2, _gain(spec, (38, 64, 96)), clamp=True))


def _brighten(channels: Field, glow: Field, hue: tuple[Field, Field] | None) -> Field:
    left, right, cb, cr = channels.T
    limit = _ceiling(cb, cr)
    first = left + ((glow * np.maximum(limit - left, 0) + 32768) >> 16)
    second = right + ((glow * np.maximum(limit - right, 0) + 32768) >> 16)
    if hue is not None:
        delta = first + second - left - right
        reciprocal = 65536 // (2 * ((first + second) >> 1) + 2)
        fraction = np.minimum(128, (delta * reciprocal) >> 8)
        blue = cb + (((hue[0] - cb) * fraction + 128) >> 8)
        red = cr + (((hue[1] - cr) * fraction + 128) >> 8)
        allowed = np.maximum(first, second) <= _ceiling(blue, red)
        cb = np.where(allowed, blue, cb)
        cr = np.where(allowed, red, cr)
    return np.stack((first, second, cb, cr), axis=1)


def _warm(channels: Field, glow: Field, minimum: int) -> Field:
    left, right, cb, cr = channels.T
    acceptance = (((232 - np.maximum(left, right)) * 281 + 128) >> 8).clip(0, 255)
    weight = (glow * acceptance + 128) >> 8
    weight[weight < minimum] = 0
    lift = (weight * 80 + 128) >> 8
    return np.stack((left + lift, right + lift, cb - ((weight * 52 + 128) >> 8), cr + ((weight * 84 + 128) >> 8)), axis=1).clip(0, 255)


def _delta(pixels: Bytes, before: Field, after: Field) -> Bytes:
    old = _offsets(before[:, 2], before[:, 3])
    new = _offsets(after[:, 2], after[:, 3])
    change = np.stack(new, axis=1) - np.stack(old, axis=1)
    output = pixels.astype(np.int32).reshape(-1, 2, 3)
    output += change[:, None, :]
    output += (after[:, :2] - before[:, :2])[:, :, None]
    return output.clip(0, 255).astype(np.uint8).reshape(-1, 6)


def _apply(pairs: Bytes, width: int, spec: Creative) -> Bytes:
    # 按行分批回写，只转换有光晕的像素对，避免全图往返 4:2:2。
    result = _sample(pairs, width, spec)
    field = result.field
    if not field.any():
        return pairs
    height, stride, channels = pairs.shape
    gh, gw = field.shape
    x, remainder = np.divmod(np.arange(stride) * 2 * gw, width)
    wx = (remainder * 256 // width).astype(np.int32)
    horizontal = field[:, x] * (256 - wx) + field[:, np.minimum(x + 1, gw - 1)] * wx
    output = pairs.copy()
    for start in range(0, height, _BAND):
        rows = np.arange(start, min(start + _BAND, height))
        y, remainder = np.divmod(rows * gh, height)
        wy = (remainder * 256 // height).astype(np.int32)[:, None]
        glow = (horizontal[y] * (256 - wy) + horizontal[np.minimum(y + 1, gh - 1)] * wy + 32768) >> 16
        row, col = np.nonzero(glow)
        if not row.size:
            continue
        pixels = pairs[start + row, col]
        before = (_encode(pixels) if channels == 6 else pixels).astype(np.int32)
        values = glow[row, col]
        if spec.kind == "hdf":
            hue = None
            if result.hue is not None:
                cells = (y[row], x[col])
                hue = result.hue[0][cells], result.hue[1][cells]
            after = _brighten(before, values * result.gain, hue)
        else:
            after = _warm(before, values, 8 if spec.kind == "halation" else 1)
        output[start + row, col] = _delta(pixels, before, after) if channels == 6 else after
    return output


def apply_creative_rgb(rgb: Bytes, spec: Creative) -> Bytes:
    if spec.is_identity:
        return rgb
    height, width = rgb.shape[:2]
    return _apply(_pairs(rgb), width, spec).reshape(height, -1, 3)[:, :width]


def _unpack(words: Words) -> Bytes:
    return np.ascontiguousarray(words, dtype=">u4").view(np.uint8).reshape(*words.shape, 4)


def _pack(channels: Bytes) -> Words:
    return cast(Words, np.ascontiguousarray(channels).view(">u4")[..., 0].astype(np.uint32))


def apply_creative_ycc422(words: Words, spec: Creative) -> Words:
    if spec.is_identity:
        return words
    return _pack(_apply(_unpack(words), 2 * words.shape[1], spec))


@dataclass(frozen=True)
class Dual:
    mode: str
    swap: bool = False
    offset_a: float = 0.0
    offset_b: float = 0.0
    split: float = 0.5
    feather: float = 64 / 4288

    def __post_init__(self) -> None:
        if self.mode not in ("dblx_avg", "dblx_bright", "dblx_dark", "dblx_screen", "wide_diptych", "clone_shot"):
            raise ValueError("无法识别双片合成模式")
        if not isinstance(self.swap, bool) or not (-1 <= self.offset_a <= 1 and -1 <= self.offset_b <= 1):
            raise ValueError("双片次序或偏移量无效")
        if not (0.1 <= self.split <= 0.9 and 0 <= self.feather <= 0.25):
            raise ValueError("接缝位置或宽度无效")


def _diptych(first: Bytes, second: Bytes, spec: Dual) -> Bytes:
    height, width, channels = first.shape
    result = np.zeros_like(first)
    if channels == 4:
        result[..., 2:] = 128
    margin = (width * 402 + 2144) // 4288
    span = min(width - margin, max(1, (width * 3484 + 2144) // 4288))
    columns = slice(margin, margin + span)
    rows = max(1, (height * 1287 + 1424) // 2848)
    available = height - rows
    centre = min(available, (height * 780 + 1424) // 2848)
    for source, top, offset in ((first, 128, spec.offset_a), (second, 1433, spec.offset_b)):
        dest = min(available, (height * top + 1424) // 2848)
        travel = centre if offset < 0 else available - centre
        start = int(centre + offset * travel + 0.5)
        result[dest : dest + rows, columns] = source[start : start + rows, columns]
    return result


def _clone(first: Bytes, second: Bytes, spec: Dual) -> Bytes:
    stride = 2 if first.shape == (2848, 4288, 3) else 1
    width = first.shape[1] // stride
    middle = int(spec.split * width + 0.5)
    length = int(spec.feather * width + 0.5)
    start = min(width - length, max(0, middle - length // 2))
    left, right = start * stride, (start + length) * stride
    result = first.copy()
    result[:, right:] = second[:, right:]
    if length:
        weight = np.repeat(np.arange(1, length + 1, dtype=np.int32), stride)[None, :, None]
        mixed = first[:, left:right] * (length - weight) + second[:, left:right] * weight
        result[:, left:right] = (mixed + length // 2) // length
    return result


def _screen(first: Field, second: Field) -> Bytes:
    product = (255 - first[..., :2]) * (255 - second[..., :2])
    luma = 255 - ((product + (product >> 8) + 128) >> 8)
    weight_a = 255 - ((second[..., 0] + second[..., 1]) >> 1)
    weight_b = 255 - ((first[..., 0] + first[..., 1]) >> 1)
    chroma = weight_a[..., None] * (first[..., 2:] - 128) + weight_b[..., None] * (second[..., 2:] - 128)
    return np.concatenate((luma, 128 + ((chroma + 128) >> 8)), axis=-1).clip(0, 255).astype(np.uint8)


def _blend(first: Bytes, second: Bytes, spec: Dual) -> Bytes:
    if spec.mode == "dblx_avg":
        return ((first.astype(np.uint16) + second + 1) >> 1).astype(np.uint8)
    rgb = first.shape[2] == 3
    width = first.shape[1]
    left = (_encode(_pairs(first)) if rgb else first).astype(np.int32)
    right = (_encode(_pairs(second)) if rgb else second).astype(np.int32)
    if spec.mode == "dblx_screen":
        mixed = _screen(left, right)
        if not rgb:
            return mixed
        offsets = _offsets(mixed[..., 2].astype(np.int32), mixed[..., 3].astype(np.int32))
        pixels = mixed[..., :2, None] + np.stack(offsets, axis=-1)[:, :, None, :]
        output = pixels.clip(0, 255).astype(np.uint8).reshape(first.shape[0], -1, 3)[:, :width]
        # 滤色后亮度和色度都没变时直接保留原像素，包括相邻两像素之间的色差。
        for source, channels in ((second, right), (first, left)):
            same_chroma = np.all(mixed[..., 2:] == channels[..., 2:], axis=2)
            unchanged = (mixed[..., :2] == channels[..., :2]) & same_chroma[..., None]
            np.copyto(output, source, where=unchanged.reshape(first.shape[0], -1)[:, :width, None])
        return output
    compare = np.greater_equal if spec.mode == "dblx_bright" else np.less_equal
    choose = compare(left[..., :2], right[..., :2])
    if rgb:
        select = choose.reshape(first.shape[0], -1)[:, :width]
        return np.where(select[..., None], first, second)
    luma = np.where(choose, left[..., :2], right[..., :2])
    same = choose[..., 0] == choose[..., 1]
    chosen = np.where(choose[..., :1], left[..., 2:], right[..., 2:])
    average = (left[..., 2:] + right[..., 2:] + 1) >> 1
    chroma = np.where(same[..., None], chosen, average)
    return np.concatenate((luma, chroma), axis=-1).astype(np.uint8)


def _compose(first: Bytes, second: Bytes, spec: Dual) -> Bytes:
    if first.shape != second.shape:
        raise ValueError("双片尺寸须相同")
    if spec.swap:
        first, second = second, first
    if spec.mode == "wide_diptych":
        return _diptych(first, second, spec)
    if spec.mode == "clone_shot":
        return _clone(first, second, spec)
    result = np.empty_like(first)
    for start in range(0, first.shape[0], _BAND):
        rows = slice(start, start + _BAND)
        result[rows] = _blend(first[rows], second[rows], spec)
    return result


def compose_dual_rgb(first: Bytes, second: Bytes, spec: Dual) -> Bytes:
    return _compose(first, second, spec)


def compose_dual_ycc422(first: Words, second: Words, spec: Dual) -> Words:
    return _pack(_compose(_unpack(first), _unpack(second), spec))
