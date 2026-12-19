"""Python 与 Rust（gxr-cli）在 v2.0 六项调整上的参数解析与像素对拍测试。"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from gxr_studio.finish.pixels import apply_extra
from gxr_studio.render.params import EditError, EditState, parse_adjust
from support.core_cli import error_of, require_cli, run_json


def _synth_scene(w: int, h: int, seed: int = 27) -> np.ndarray:
    """确定性多频合成图（含梯度、余弦纹理与模拟噪点，可同时触发代理降采样和细节放大）。"""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    xn = xx / max(1, w)
    yn = yy / max(1, h)
    r = np.clip(xn * 206.0 + rng.integers(0, 42, size=(h, w)), 0, 255)
    g = np.clip(yn * 188.0 + rng.integers(0, 42, size=(h, w)), 0, 255)
    b = np.clip(100.0 + 60.0 * np.cos(xn * 31.0) + rng.integers(0, 50, size=(h, w)), 0, 255)
    return np.ascontiguousarray(np.stack([r, g, b], axis=-1).astype(np.uint8))


def _worker_c_lcg_scene(w: int = 311, h: int = 149) -> np.ndarray:
    """Worker C 定位出 .5 取整边界的确定性 LCG 样本（311×149, seed=27）。"""
    seed = 27
    out = np.empty((h, w, 3), dtype=np.uint8)
    for row in range(h):
        y = row / h
        for col in range(w):
            x = col / w
            vals = []
            for base, denom in ((x * 206.0, 6.0), (y * 188.0, 6.0), (100.0 + 60.0 * np.cos(x * 31.0), 5.0)):
                seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
                v = base + (seed >> 24) / denom
                vals.append(int(min(255, max(0, np.floor(v + 0.5)))))
            out[row, col] = vals
    return out


def _run_finish(tmp_path: Path, rgb: np.ndarray, adjust: dict[str, Any], tag: str) -> np.ndarray:
    in_path = tmp_path / f"{tag}-in.npy"
    out_path = tmp_path / f"{tag}-out.npy"
    edit_path = tmp_path / f"{tag}-edit.json"
    opts_path = tmp_path / f"{tag}-opts.json"
    np.save(in_path, np.ascontiguousarray(rgb, dtype=np.uint8))
    edit_path.write_text(json.dumps({"adjust": adjust}), encoding="utf-8")
    opts_path.write_text(json.dumps({"from_raw": True}), encoding="utf-8")
    code, payload = run_json(
        [
            "finish-array",
            "--in",
            str(in_path),
            "--edit",
            str(edit_path),
            "--options",
            str(opts_path),
            "--out",
            str(out_path),
        ]
    )
    assert code == 0, payload
    return np.asarray(np.load(out_path), dtype=np.uint8)


@pytest.mark.parametrize(
    ("name", "raw_adjust"),
    [
        ("all_zero", {"whites": 0, "texture": 0, "clarity": 0, "dehaze": 0, "denoise_luma": 0, "denoise_chroma": 0}),
        (
            "all_nonzero",
            {
                "exposure_ev": 0.5,
                "wb": {"warm": 12, "tint": -8},
                "contrast": 15,
                "highlight": -40,
                "shadow": 30,
                "black_point": 10,
                "whites": -44,
                "texture": 28,
                "clarity": -15,
                "dehaze": 35,
                "denoise_luma": 45,
                "denoise_chroma": 60,
                "saturation": -12,
                "vibrance": 18,
                "vignette": -20,
            },
        ),
        ("integer_floats", {"whites": -20.0, "texture": 10.0, "denoise_luma": 25.0, "denoise_chroma": 0.0}),
        ("reject_neg_luma", {"denoise_luma": -1}),
        ("reject_neg_chroma", {"denoise_chroma": -5}),
        ("reject_hi_whites", {"whites": 101}),
        ("reject_lo_clarity", {"clarity": -101}),
        ("reject_frac_dehaze", {"dehaze": 0.5}),
        ("reject_bool_texture", {"texture": True}),
    ],
)
def test_v2_adjust_parse_and_canonical_parity(tmp_path: Path, name: str, raw_adjust: dict[str, Any]) -> None:
    require_cli()
    path = tmp_path / f"{name}.json"
    path.write_text(json.dumps({"adjust": raw_adjust}), encoding="utf-8")
    code, payload = run_json(["color-parse-edit", "--json", str(path)])
    try:
        py_state = EditState(adjust=parse_adjust(raw_adjust))
    except EditError as exc:
        err = error_of(code, payload)
        assert err is not None, (name, payload)
        assert err.kind == exc.code, (name, err, exc)
        return
    assert code == 0, (name, payload)
    assert payload["canonical"] == py_state.canonical(), (name, payload)
    assert payload["digest"] == py_state.digest(), (name, payload)
    assert payload["adjust"] == py_state.adjust.to_json(), (name, payload)


@pytest.mark.parametrize(
    ("tag", "dims", "raw_adjust"),
    [
        ("whites_pos", (64, 48), {"whites": 65}),
        ("whites_neg", (64, 48), {"whites": -44}),
        ("denoise_luma", (64, 48), {"denoise_luma": 55}),
        ("denoise_chroma", (64, 48), {"denoise_chroma": 70}),
        ("denoise_both", (64, 48), {"denoise_luma": 40, "denoise_chroma": 65}),
        ("dehaze_pos_small", (64, 48), {"dehaze": 60}),
        ("dehaze_neg_small", (64, 48), {"dehaze": -50}),
        ("dehaze_pos_proxy", (320, 200), {"dehaze": 75}),
        ("dehaze_neg_proxy", (320, 200), {"dehaze": -60}),
        ("texture_pos", (64, 48), {"texture": 65}),
        ("texture_neg", (64, 48), {"texture": -55}),
        ("clarity_pos_proxy", (320, 200), {"clarity": 70}),
        ("clarity_neg_proxy", (320, 200), {"clarity": -65}),
        (
            "full_chain_proxy",
            (320, 200),
            {
                "black_point": 12,
                "whites": -24,
                "denoise_luma": 30,
                "denoise_chroma": 45,
                "dehaze": 35,
                "clarity": 40,
                "texture": 35,
                "saturation": 10,
                "vibrance": 15,
                "vignette": -18,
            },
        ),
    ],
)
def test_v2_adjust_python_rust_pixel_parity(tmp_path: Path, tag: str, dims: tuple[int, int], raw_adjust: dict[str, Any]) -> None:
    require_cli()
    w, h = dims
    rgb = _synth_scene(w, h)
    py_out = apply_extra(rgb, parse_adjust(raw_adjust))
    rs_out = _run_finish(tmp_path, rgb, raw_adjust, tag)
    diff = np.abs(py_out.astype(np.int16) - rs_out.astype(np.int16))
    assert int(diff.max()) <= 1, (tag, int(diff.max()), float(diff.mean()))


def test_v2_adjust_airlight_f64_tie_breaker_parity(tmp_path: Path) -> None:
    """确认 Python 与 Rust 统一使用 f64 累加大气光后，极值去雾+质感+清晰度对拍误差不超过 1/255。"""
    require_cli()
    rgb = _worker_c_lcg_scene(311, 149)
    raw = {"dehaze": 100, "texture": 100, "clarity": 100}
    py_out = apply_extra(rgb, parse_adjust(raw))
    rs_out = _run_finish(tmp_path, rgb, raw, "lcg_tie")
    diff = np.abs(py_out.astype(np.int16) - rs_out.astype(np.int16))
    assert int(diff.max()) <= 1, (int(diff.max()), float(diff.mean()))
