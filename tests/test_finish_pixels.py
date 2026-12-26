"""JPEG 基础调色与逐像素算法逐字节对拍。"""

from __future__ import annotations

import numpy as np
import pytest

from gxr_studio.finish.pixels import _linear_to_srgb, _srgb_to_linear, apply_base
from gxr_studio.render.params import Adjust, parse_curve
from gxr_studio.render.tones import apply_table, channel_gains, display_table

MASTER = [[0, 3.5], [100, 90], [210, 231], [255, 254.5]]
CURVES = parse_curve(
    {
        "master": MASTER,
        "r": [[0, 2], [110, 120], [255, 255]],
        "g": [[0, 255], [255, 0]],
        "b": [[0, 0], [10, 99.5], [11, 10], [255, 230]],
    }
)


def _per_pixel(rgb, adjust, curve):
    """查表优化前的顺序，增益后先回到 8 位，再做显示域映射。"""
    lin = _srgb_to_linear(rgb)
    gains = channel_gains(adjust)
    if gains is not None:
        lin = lin * gains.astype(np.float32)
    out = _linear_to_srgb(lin)
    table = display_table(adjust, curve)
    if table is not None:
        mapped = apply_table(out.astype(np.float32), table)
        out = np.clip(mapped + 0.5, 0, 255).astype(np.uint8).reshape(out.shape)
    return out


def test_identity_returns_the_original_even_with_later_adjustments():
    rgb = np.zeros((2, 3, 3), np.uint8)
    assert apply_base(rgb, Adjust(), None) is rgb
    assert apply_base(rgb, Adjust(saturation=30, vignette=-40), None) is rgb


@pytest.mark.parametrize(
    ("adjust", "curve"),
    [
        (Adjust(exposure_ev=0.33), None),
        (Adjust(warm=-100, tint=100), None),
        (Adjust(contrast=-100, highlight=100, shadow=-100), None),
        (Adjust(), parse_curve({"master": MASTER})),
        (Adjust(), CURVES),
        (Adjust(5, 100, -100, 100, -100, 100), CURVES),
        (Adjust(-5, -100, 100, -100, 100, -100), CURVES),
        (Adjust(0.5, 20, -7, 14, -8, 5), parse_curve({"r": [[0, 2], [110, 120], [255, 255]], "master": MASTER})),
    ],
)
def test_all_256_codes_in_each_channel(adjust, curve):
    codes = np.arange(256, dtype=np.uint8)
    rgb = np.stack([codes, codes[::-1], np.roll(codes, 73)], axis=-1).reshape(16, 16, 3)
    rgb.flags.writeable = False
    np.testing.assert_array_equal(apply_base(rgb, adjust, curve), _per_pixel(rgb, adjust, curve), strict=True)


def test_random_adjustments_and_strided_images():
    rng = np.random.default_rng(17)
    source = rng.integers(0, 256, (31, 47, 3), dtype=np.uint8)
    original = source.copy()
    for _ in range(16):
        adjust = Adjust(round(rng.uniform(-5, 5), 4), *rng.integers(-100, 101, 5).tolist())
        for rgb in (source, source[::-2, 1::3, ::-1], source.transpose(1, 0, 2), source[:1, :1], source[:0]):
            out = apply_base(rgb, adjust, CURVES)
            np.testing.assert_array_equal(out, _per_pixel(rgb, adjust, CURVES), strict=True)
            assert not np.shares_memory(out, source)
    np.testing.assert_array_equal(source, original)


@pytest.mark.parametrize(
    "rgb",
    [
        np.array([[[0.5, 11.25, 254.5]]], np.float32),
        np.array([[[0, 256, 1024]]], np.uint16),
        np.arange(12, dtype=np.uint8).reshape(3, 4, 1),
        np.arange(12, dtype=np.uint8).reshape(4, 3),
        np.arange(12, dtype=np.uint8).reshape(1, 2, 2, 3),
    ],
)
def test_other_inputs_keep_per_pixel_behavior(rgb):
    adjust = Adjust(exposure_ev=-1.25, warm=17)
    np.testing.assert_array_equal(apply_base(rgb, adjust, CURVES), _per_pixel(rgb, adjust, CURVES), strict=True)
