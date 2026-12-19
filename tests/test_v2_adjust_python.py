"""成片调整的参数兼容、合成图效果和参考像素测试，不依赖相机样本。"""

from __future__ import annotations

import hashlib
import json

import numpy as np
import pytest

from gxr_studio.api.routes import _needs_finish_export
from gxr_studio.finish import spatial
from gxr_studio.finish.pixels import _black, _chroma, _vignette, _whites, apply_extra
from gxr_studio.finish.spatial import apply_dehaze, apply_denoise, apply_detail
from gxr_studio.render.params import Adjust, EditError, EditState, parse_adjust

SLIDERS = {
    "whites": (-100, "白色色阶"),
    "texture": (-100, "纹理"),
    "clarity": (-100, "清晰度"),
    "dehaze": (-100, "去朦胧"),
    "denoise_luma": (0, "明度降噪"),
    "denoise_chroma": (0, "色彩降噪"),
}


@pytest.mark.parametrize("key", SLIDERS)
def test_slider_range_and_errors(key):
    low, label = SLIDERS[key]
    for value in range(low, 101):
        adjust = parse_adjust({key: value})
        assert getattr(adjust, key) == value
        assert adjust.is_identity == (value == 0)
        assert (key in adjust.to_json()) == (value != 0)
        assert parse_adjust(adjust.to_json()) == adjust
    for invalid in (low - 1, 101, True, False, 0.25, float("nan"), float("inf"), "1", None):
        with pytest.raises(EditError) as exc:
            parse_adjust({key: invalid})
        assert exc.value.code == "bad_adjust"
        assert label in exc.value.detail
    assert getattr(parse_adjust({key: 1.0}), key) == 1


@pytest.mark.parametrize("key", [*SLIDERS, "black_point", "saturation", "vibrance", "vignette"])
def test_finish_export_for_each_slider(key):
    assert not _needs_finish_export(EditState(adjust=parse_adjust({key: 0})))
    assert _needs_finish_export(EditState(adjust=parse_adjust({key: 1})))
    if not key.startswith("denoise_"):
        assert _needs_finish_export(EditState(adjust=parse_adjust({key: -1})))


@pytest.mark.parametrize(
    "legacy",
    [
        '{"exposure_ev":0.0,"wb":{"warm":0,"tint":0},"contrast":0,"highlight":0,"shadow":0}',
        '{"exposure_ev":0.25,"wb":{"warm":-1,"tint":8},"contrast":2,"highlight":-3,"shadow":4,'
        '"black_point":-5,"saturation":6,"vibrance":-7,"vignette":8}',
    ],
)
def test_v1_json_and_cache_key_are_byte_identical(legacy):
    raw = json.loads(legacy)
    expected = {"recipe": None, "adjust": raw, "curve": None}
    canonical = json.dumps(expected, sort_keys=True, separators=(",", ":"))
    for fields in ({}, dict.fromkeys(SLIDERS, 0)):
        adjust = parse_adjust({**raw, **fields})
        edit = EditState(adjust=adjust)
        assert json.dumps(adjust.to_json(), separators=(",", ":")) == legacy
        assert edit.to_json() == expected
        assert edit.canonical() == canonical
        assert edit.digest() == hashlib.sha256(canonical.encode()).hexdigest()


def test_mixed_adjustments_and_legacy_integer_floats():
    values = dict(zip(SLIDERS, [-10, 20, -30, 40, 50, 60], strict=True))
    adjust = parse_adjust({**values, "saturation": 2.0})
    assert adjust == Adjust(whites=-10, texture=20, clarity=-30, dehaze=40, denoise_luma=50, denoise_chroma=60, saturation=2)
    assert parse_adjust(adjust.to_json()) == adjust
    assert EditState(adjust=adjust).digest() != EditState(adjust=Adjust(saturation=2)).digest()
    with pytest.raises(EditError, match="请求无效"):
        parse_adjust({"denoise": 50})


def _gray(plane):
    return np.repeat(plane.astype(np.uint8)[..., None], 3, axis=-1)


def _luma(rgb):
    return rgb.astype(np.float32) @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def test_whites_monotone_and_black_anchored():
    src = _gray(np.arange(256)[None, :])
    up = _whites(src, 100)[0, :, 0].astype(int)
    down = _whites(src, -100)[0, :, 0].astype(int)
    assert np.all(np.diff(up) >= 0) and np.all(np.diff(down) >= 0)
    assert np.all(down <= np.arange(256)) and np.all(up >= np.arange(256))
    assert (up[0], up[128], up[200], up[255]) == (0, 150, 255, 255)
    assert (down[0], down[128], down[200], down[255]) == (0, 106, 145, 166)


def test_chroma_denoise_preserves_sharp_luminance_edge():
    rng = np.random.default_rng(904)
    y = np.where(np.arange(96) < 48, 68, 184)
    cb, cr = rng.integers(-22, 23, (2, 64, 96))
    noisy = np.stack((y + 1.5748 * cr, y - 0.187324 * cb - 0.468124 * cr, y + 1.8556 * cb), axis=-1)
    src = np.floor(noisy + 0.5).astype(np.uint8)
    out = apply_denoise(src, 0, 100)
    for channel in (0, 2):
        before = src[..., channel].astype(float) - _luma(src)
        after = out[..., channel].astype(float) - _luma(out)
        assert after.std() < 0.45 * before.std()
    np.testing.assert_allclose(_luma(out), _luma(src), atol=0.55)
    assert np.min(_luma(out)[:, 48] - _luma(out)[:, 47]) > 113


def test_luma_denoise_reduces_grain_but_preserves_step():
    rng = np.random.default_rng(314)
    step = np.where(np.arange(96) < 48, 64, 192)
    src = _gray(step + rng.integers(-20, 21, (64, 96)))
    out = apply_denoise(src, 100, 0)
    assert (_luma(out) - step).std() < 0.5 * (_luma(src) - step).std()
    assert (_luma(out)[:, 48] - _luma(out)[:, 47]).mean() > 120
    np.testing.assert_array_equal(out, _gray(out[..., 0]))


def _pixel_pass(planes, axis, guide=None):
    """直接逐像素取五个邻点，独立核对 60% 明度、40% 色彩时的双边滤波。"""
    h, w = planes.shape[:2]
    out = np.empty_like(planes)
    for y, x in np.ndindex(h, w):
        weights = []
        samples = []
        for d in range(-2, 3):
            row = min(h - 1, max(0, y + d)) if axis == 0 else y
            col = min(w - 1, max(0, x + d)) if axis == 1 else x
            sample = planes[row, col]
            diff = sample - planes[y, x]
            u = d * d / (2 * 1.1**2)
            if guide is None:
                u += diff[0] ** 2 / (2 * 0.094**2)
            else:
                u += (guide[row, col] - guide[y, x]) ** 2 / (2 * 0.092**2)
                u += np.dot(diff, diff) / (2 * 0.112**2)
            samples.append(sample)
            weights.append(1 / (1 + u + u**2 / 2 + u**3 * 0.16666667))
        out[y, x] = np.average(samples, axis=0, weights=weights)
    return out


def test_joint_denoise_matches_pixel_reference():
    src = np.random.default_rng(31).integers(20, 236, (5, 7, 3), dtype=np.uint8)
    forward = np.array([[0.2126, 0.7152, 0.0722], [-0.114572, -0.385428, 0.5], [0.5, -0.454153, -0.045847]])
    inverse = np.array([[1, 0, 1.5748], [1, -0.187324, -0.468124], [1, 1.8556, 0]])
    original = (src / 255.0) @ forward.T
    y, color = original[..., :1], original[..., 1:]
    for axis in (1, 0):
        y = _pixel_pass(y, axis)
        color = _pixel_pass(color, axis, original[..., 0])
    mixed = np.concatenate((y, 0.2 * original[..., 1:] + 0.8 * color), axis=-1)
    expected = np.floor(np.clip((mixed @ inverse.T) * 255, 0, 255) + 0.5).astype(np.uint8)
    np.testing.assert_array_equal(apply_denoise(src, 60, 40), expected)


def test_joint_denoise_uses_original_luma_guide_and_has_no_tile_seams():
    src = np.random.default_rng(62).integers(32, 224, (3090, 9, 3), dtype=np.uint8)
    together = apply_denoise(src, 83, 96)
    # 移动分块起点，长边仍在缩放上限，去掉与两端相邻的行后应逐像素相同。
    shifted = apply_denoise(src[13:], 83, 96)
    np.testing.assert_array_equal(together[20:], shifted[7:])
    # 只改亮度降噪时，色差信号只能受 8 位重建的舍入影响。
    chroma_only = apply_denoise(src, 0, 96)
    for out in (together, chroma_only):
        assert out.min() > 0 and out.max() < 255
    np.testing.assert_allclose(np.diff(together.astype(int), axis=-1), np.diff(chroma_only.astype(int), axis=-1), atol=1)


def test_dehaze_recovers_contrast_and_negative_adds_veil():
    src = _gray(np.tile(np.linspace(128, 200, 300), (64, 1)))
    clear = _luma(apply_dehaze(src, 80))
    mist = _luma(apply_dehaze(src, -80))
    assert clear.std() > 1.3 * _luma(src).std()
    assert np.all(mist > _luma(src))
    assert mist.std() < _luma(src).std()
    black = np.zeros((1, 1, 3), dtype=np.uint8)
    np.testing.assert_array_equal(apply_dehaze(black, -100), [[[131, 131, 133]]])


def test_airlight_samples_cell_centers_and_weights_dark_channel_to_eighth_power():
    image = np.ones((64, 64, 3), dtype=np.float32)
    bright = np.array([1.0, 0.75, 0.875], dtype=np.float32)
    dim = np.array([0.375, 0.5, 0.625], dtype=np.float32)
    image[1::2, 1::4] = bright
    image[1::2, 3::4] = dim
    expected = np.minimum(0.98, (256 * bright + dim) / 257)
    np.testing.assert_allclose(spatial._airlight(image), expected, atol=1e-6)


def test_texture_enhances_or_softens_checkerboard():
    src = _gray(116 + 24 * (np.indices((48, 64)).sum(axis=0) % 2))
    enhanced = apply_detail(src, 0, 100)
    softened = apply_detail(src, 0, -100)
    assert enhanced.std() > 1.6 * src.std()
    assert softened.std() < 0.4 * src.std()
    assert abs(enhanced.mean() - src.mean()) < 1


def test_clarity_enhances_broad_midtones_and_anchors_extremes():
    plane = np.tile(128 + 28 * np.sin(2 * np.pi * np.arange(300) / 44), (48, 1))
    plane[:, 0] = 0
    plane[:, -1] = 255
    src = _gray(plane)
    enhanced = apply_detail(src, 100, 0)
    softened = apply_detail(src, -100, 0)
    for out in (enhanced, softened):
        np.testing.assert_array_equal(out[:, [0, -1]], src[:, [0, -1]])
    assert enhanced[:, 32:-32].std() > 1.3 * src[:, 32:-32].std()
    assert softened[:, 32:-32].std() < 0.8 * src[:, 32:-32].std()


@pytest.mark.parametrize(("h", "w"), [(1, 1), (2, 2), (5, 7), (200, 300), (300, 200)])
def test_identity_small_images_and_uniform_extremes(h, w):
    src = np.random.default_rng(59).integers(0, 256, (h, w, 3), dtype=np.uint8)
    original = src.copy()
    assert _whites(src, 0) is src
    assert apply_denoise(src, 0, 0) is src
    assert apply_dehaze(src, 0) is src
    assert apply_detail(src, 0, 0) is src
    assert apply_extra(src, Adjust()) is src
    for sign in (1, -1):
        adjust = Adjust(whites=80 * sign, denoise_luma=40, denoise_chroma=60, dehaze=70 * sign, clarity=80 * sign, texture=-60 * sign)
        out = apply_extra(src, adjust)
        assert out.dtype == np.uint8 and out.shape == src.shape
    np.testing.assert_array_equal(src, original)
    for gray in (0, 255):
        flat = np.full_like(src, gray)
        np.testing.assert_array_equal(apply_denoise(flat, 100, 100), flat)
        np.testing.assert_array_equal(apply_dehaze(flat, 100), flat)
        np.testing.assert_array_equal(apply_detail(flat, 100, -100), flat)


@pytest.mark.parametrize("amount", [-75, 75])
def test_spatial_bands_match_whole_image(monkeypatch, amount):
    src = np.random.default_rng(17).integers(0, 256, (300, 200, 3), dtype=np.uint8)
    adjust = Adjust(denoise_luma=61, denoise_chroma=28, dehaze=amount, texture=40, clarity=-33)
    banded = apply_extra(src, adjust)
    monkeypatch.setattr(spatial, "_bands", lambda height: [(0, height)])
    np.testing.assert_array_equal(banded, apply_extra(src, adjust))


def test_proxy_rounding_bilinear_centers_and_quantization():
    assert spatial._proxy_size(256, 3) == (256, 3)
    assert spatial._proxy_size(512, 5) == (256, 3)
    assert spatial._proxy_size(1, 2048) == (1, 256)
    src = np.array([[0, 4], [8, 12]], dtype=np.float32)
    expected = np.array([[0, 1, 3, 4], [2, 3, 5, 6], [6, 7, 9, 10], [8, 9, 11, 12]], dtype=np.float32)
    np.testing.assert_array_equal(spatial._bilinear(src, 4, 4), expected)
    rgb = np.stack((src, src + 1, src + 2), axis=-1)
    np.testing.assert_array_equal(spatial._bilinear(rgb, 1, 1), [[[6, 7, 8]]])
    halfway = np.array([-1, 0, 0.5, 1.5, 2.5, 254.5, 256], dtype=np.float32) / 255.0
    np.testing.assert_array_equal(spatial._q8(halfway), [0, 0, 1, 2, 3, 255, 255])


def test_edge_clamped_box_and_min_filters():
    src = np.array([[2, 4, 0], [3, 6, 8]], dtype=np.float32)
    np.testing.assert_array_equal(spatial.box_h(src, 1), np.array([[8, 6, 4], [12, 17, 22]], dtype=np.float32) / 3)
    np.testing.assert_array_equal(spatial.box_v(src, 2), np.array([[12, 24, 16], [13, 26, 24]], dtype=np.float32) / 5)
    np.testing.assert_array_equal(spatial.min_h(src, 1), [[2, 0, 0], [3, 3, 6]])
    np.testing.assert_array_equal(spatial.min_v(src, 2), [[2, 4, 0], [2, 4, 0]])


def test_apply_extra_preserves_stage_order_and_quantizes_each_stage():
    src = np.random.default_rng(809).integers(0, 256, (31, 45, 3), dtype=np.uint8)
    adj = Adjust(
        black_point=-12,
        whites=38,
        denoise_luma=30,
        denoise_chroma=84,
        dehaze=65,
        clarity=-34,
        texture=73,
        saturation=22,
        vibrance=-17,
        vignette=52,
    )
    expected = _whites(_black(src, -12), 38)
    expected = apply_denoise(expected, 30, 84)
    expected = apply_dehaze(expected, 65)
    expected = apply_detail(expected, -34, 73)
    expected = _vignette(_chroma(_chroma(expected, 22, False), -17, True), 52)
    np.testing.assert_array_equal(apply_extra(src, adj), expected)
