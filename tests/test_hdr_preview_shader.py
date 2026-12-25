"""HDR 显示遍和 CPU 上的同一条 ISO 21496-1 公式，差在 float16 的舍入里。

无头 Chrome + SwiftShader（或可选 Dawn Metal），画进离屏 rgba16float。合成像素，不读照片。
画布按 extended sRGB 编码值写入 rgba16float，读回后按 sRGB EOTF 解回线性 HDR：
- 存储域（extended sRGB float16）：硬件 pow/exp2 与 rgba16float 写入（含 RTZ 截断）每通道容差 ≤ 2 ULP（在 [1, 2) 即 2⁻⁹）。
- 线性域：将存储域 2 ULP 误差按 sRGB EOTF 导数 dL/de 传播，避免在 sRGB→线性非线性放大处（e≈1.13 时 dL/de≈2.67）误报。
"""

from __future__ import annotations

import numpy as np

from gpu_support import run_engine

STORAGE_ULP_BOUND = 2.0


def _srgb_to_linear(code: np.ndarray) -> np.ndarray:
    v = code.astype(np.float32) / np.float32(255.0)
    low = v / np.float32(12.92)
    high = ((v + np.float32(0.055)) / np.float32(1.055)) ** np.float32(2.4)
    return np.where(v <= np.float32(0.04045), low, high).astype(np.float32)


def _linear_to_srgb(lin: np.ndarray) -> np.ndarray:
    x = np.maximum(lin.astype(np.float64), 0.0)
    low = x * 12.92
    high = 1.055 * np.power(x, 1.0 / 2.4) - 0.055
    return np.where(x <= 0.0031308, low, high)


def _f16_ulp(val: np.ndarray) -> np.ndarray:
    """float16 在 |val| 处的 1 ULP 步长（最小到次正规最小步长 2⁻²⁴）。"""
    a = np.abs(val.astype(np.float64))
    exp = np.floor(np.log2(np.maximum(a, 2.0**-14)))
    return np.maximum(np.exp2(exp - 10.0), 2.0**-24)


def _srgb_eotf_deriv(enc: np.ndarray) -> np.ndarray:
    """sRGB EOTF 的一阶导数 dL/de（用于把存储域 float16 容差传播到线性域）。"""
    e = np.abs(enc.astype(np.float64))
    high = (2.4 / 1.055) * np.power((e + 0.055) / 1.055, 1.4)
    return np.where(e <= 0.04045, 1.0 / 12.92, high)


def _apply(sdr: np.ndarray, gain: np.ndarray, meta: dict[str, float], weight: float) -> np.ndarray:
    lin = _srgb_to_linear(sdr)
    g = gain.astype(np.float32) / np.float32(255.0)
    shaped = np.power(np.maximum(g, np.float32(0)), np.float32(1.0 / meta["gamma"]))
    log2_gain = np.float32(meta["gain_min"]) + (np.float32(meta["gain_max"]) - np.float32(meta["gain_min"])) * shaped
    factor = np.exp2(log2_gain * np.float32(weight))
    hdr = (lin + np.float32(meta["offset_sdr"])) * factor[..., None] - np.float32(meta["offset_hdr"])
    return np.maximum(hdr, np.float32(0))


def test_hdr_shader_matches_the_iso_formula(tmp_path) -> None:
    h = w = 4
    sdr = np.zeros((h, w, 3), np.uint8)
    sdr[..., 0] = np.arange(h * w, dtype=np.uint8).reshape(h, w) * 8
    sdr[..., 1] = 40
    sdr[..., 2] = 200
    gain = ((np.arange(h * w) * 17) % 256).astype(np.uint8).reshape(h, w)
    meta = {"gain_min": 0.0, "gain_max": 1.25, "gamma": 1.0, "offset_sdr": 1 / 64, "offset_hdr": 1 / 64, "cap_min": 0.0, "cap_max": 1.25}
    rgba = np.concatenate([sdr, np.full((h, w, 1), 255, np.uint8)], axis=-1)
    case = {
        "id": "formula",
        "hdr": {
            "sdr": rgba.reshape(-1).astype(int).tolist(),
            "width": w,
            "height": h,
            "gain": gain.reshape(-1).astype(int).tolist(),
            "gainWidth": w,
            "gainHeight": h,
            "meta": meta,
            "headroom": None,
        },
    }
    got, _summary = run_engine(tmp_path, {}, [case])
    image = got["formula"]
    assert image.shape == (h, w, 4)
    ref = _apply(sdr, gain, meta, 1.0)
    ref_enc = _linear_to_srgb(ref)
    got_enc = _linear_to_srgb(image[..., :3])
    ulp = _f16_ulp(ref_enc)
    enc_err = np.abs(got_enc - ref_enc)
    enc_limit = STORAGE_ULP_BOUND * ulp
    assert np.all(enc_err <= enc_limit + 1e-7), f"encoded sRGB err/ulp max={float((enc_err / ulp).max()):.3f}"
    lin_err = np.abs(image[..., :3].astype(np.float64) - ref.astype(np.float64))
    lin_limit = _srgb_eotf_deriv(ref_enc + enc_limit) * enc_limit
    assert np.all(lin_err <= lin_limit + 1e-7), f"linear err/limit max={float((lin_err / lin_limit).max()):.3f}"
    assert image[..., 3].min() > 0.9
