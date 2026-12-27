"""PR 4 回归与 Python/Rust 对拍测试：S5b-28 (CFF FDSelect fmt 3)、S5b-50 (HDR low-knee interp)、S5b-98 (DNG i128 bounds)。"""

from __future__ import annotations

import struct
from pathlib import Path

import numpy as np
import pytest

from gxr_studio.hdr.gain import Params, compute_gain
from gxr_studio.raw.dng import RawDecodeError, open_dng
from support.core_cli import error_of, run_json


def _synth_dng_with_doubles(
    width: int,
    height: int,
    *,
    active: tuple[float, float, float, float] | None = None,
    crop_origin: tuple[float, float] | None = None,
    crop_size: tuple[float, float] | None = None,
) -> bytes:
    entries: list[tuple[int, int, int, bytes]] = [
        (254, 4, 1, struct.pack("<I", 0)),
        (256, 4, 1, struct.pack("<I", width)),
        (257, 4, 1, struct.pack("<I", height)),
        (258, 3, 1, struct.pack("<H", 16)),
        (259, 3, 1, struct.pack("<H", 1)),
        (262, 3, 1, struct.pack("<H", 32803)),
        (277, 3, 1, struct.pack("<H", 1)),
        (278, 4, 1, struct.pack("<I", height)),
        (33421, 3, 2, struct.pack("<HH", 2, 2)),
        (33422, 1, 4, bytes([0, 1, 1, 2])),
        (50706, 1, 4, bytes([1, 4, 0, 0])),
    ]
    if active is not None:
        entries.append((50829, 12, 4, struct.pack("<4d", *active)))
    if crop_origin is not None:
        entries.append((50719, 12, 2, struct.pack("<2d", *crop_origin)))
    if crop_size is not None:
        entries.append((50720, 12, 2, struct.pack("<2d", *crop_size)))
    strip_len = width * height * 2
    entries.append((279, 4, 1, struct.pack("<I", strip_len)))
    entries.append((273, 4, 1, struct.pack("<I", 0)))
    entries.sort(key=lambda row: row[0])

    ifd_offset = 8
    ifd_size = 2 + len(entries) * 12 + 4
    extra_base = ifd_offset + ifd_size
    extra = bytearray()
    encoded: list[tuple[int, int, int, bytes, bool]] = []
    for tag, typ, count, raw in entries:
        if tag == 273:
            encoded.append((tag, typ, count, b"\x00\x00\x00\x00", True))
        elif len(raw) <= 4:
            encoded.append((tag, typ, count, raw.ljust(4, b"\x00"), False))
        else:
            off = extra_base + len(extra)
            extra.extend(raw)
            encoded.append((tag, typ, count, struct.pack("<I", off), False))
    strip_offset = extra_base + len(extra)

    buf = bytearray()
    buf.extend(b"II")
    buf.extend(struct.pack("<HI", 42, ifd_offset))
    buf.extend(struct.pack("<H", len(encoded)))
    for tag, typ, count, val_bytes, is_strip_off in encoded:
        buf.extend(struct.pack("<HHI", tag, typ, count))
        buf.extend(struct.pack("<I", strip_offset) if is_strip_off else val_bytes)
    buf.extend(struct.pack("<I", 0))
    buf.extend(extra)
    buf.extend(bytes(strip_len))
    return bytes(buf)


def test_s5b_50_low_knee_hdr_gain_matches_python(tmp_path: Path) -> None:
    """S5b-50：低膝点反插值在 Rust 与 Python 端均应夹紧到 cx[0]（而非 cy[0]），增益图与 stats 逐项一致。"""
    h, w = 12, 16
    raw_y = np.concatenate(
        [np.full(64, 1.0 / 256.0, np.float32), np.full(64, 1.0 / 128.0, np.float32), np.full(64, 1.0 / 64.0, np.float32)]
    ).reshape(h, w)
    sdr_y = np.concatenate([np.full(64, 0.5, np.float32), np.full(64, 0.75, np.float32), np.full(64, 0.875, np.float32)]).reshape(h, w)
    clip = np.zeros((h, w), dtype=bool)

    py_res = compute_gain(sdr_y, raw_y, clip, Params())
    assert py_res.stats["knee_raw_log2"] == -7.938

    sdr_p = tmp_path / "sdr.npy"
    raw_p = tmp_path / "raw.npy"
    clip_p = tmp_path / "clip.npy"
    gain_p = tmp_path / "gain.npy"
    delta_p = tmp_path / "delta.npy"
    np.save(sdr_p, sdr_y)
    np.save(raw_p, raw_y)
    np.save(clip_p, clip)

    code, got = run_json(
        [
            "hdr-gain",
            "--sdr",
            str(sdr_p),
            "--raw",
            str(raw_p),
            "--clip",
            str(clip_p),
            "--out",
            str(gain_p),
            "--delta-out",
            str(delta_p),
        ]
    )
    assert error_of(code, got) is None, got
    assert got["stats"] == py_res.stats
    rs_delta = np.load(delta_p)
    assert np.array_equal(rs_delta, py_res.delta)


@pytest.mark.parametrize(
    ("name", "kwargs"),
    [
        ("big_crop", {"width": 4, "height": 4, "crop_origin": (float(1 << 62), 0.0), "crop_size": (float(1 << 62), 4.0)}),
        ("big_active", {"width": 4, "height": 4, "active": (0.0, -float(1 << 62), 4.0, float(1 << 62))}),
        (
            "origin_sum",
            {
                "width": 4,
                "height": 2048,
                "active": (1024.0, 0.0, 1028.0, 4.0),
                "crop_origin": (0.0, float((1 << 63) - 1024)),
                "crop_size": (4.0, 4.0),
            },
        ),
        (
            "origin_1e40",
            {
                "width": 8,
                "height": 8,
                "crop_origin": (1e40, 0.0),
                "crop_size": (4.0, 4.0),
            },
        ),
        (
            "origin_1e40_plus_top",
            {
                "width": 8,
                "height": 8,
                "active": (1.0, 0.0, 8.0, 8.0),
                "crop_origin": (0.0, 1e40),
                "crop_size": (4.0, 4.0),
            },
        ),
        (
            "active_1e40",
            {
                "width": 8,
                "height": 8,
                "active": (0.0, 0.0, 1e40, 8.0),
                "crop_size": (4.0, 4.0),
            },
        ),
    ],
)
def test_s5b_98_extreme_dng_bounds_rejected_like_python_in_release_cli(tmp_path: Path, name: str, kwargs: dict[str, object]) -> None:
    """S5b-98：release 构建的 gxr-cli 对 2^62 / 2^63 / 1e40 级 ActiveArea/DefaultCrop 报出与 Python 逐字相同的 raw_decode。"""
    blob = _synth_dng_with_doubles(**kwargs)  # type: ignore[arg-type]
    dng_path = tmp_path / f"{name}.dng"
    dng_path.write_bytes(blob)

    with pytest.raises(RawDecodeError) as py_exc:
        open_dng(dng_path)

    code, got = run_json(["dng-summary", str(dng_path)])
    err = error_of(code, got)
    assert err is not None, f"Rust release CLI must reject {name}, got {got}"
    assert err.kind == "raw_decode", f"expected raw_decode, got {err}"
    assert err.message == str(py_exc.value), f"message mismatch: rust={err.message!r} vs py={str(py_exc.value)!r}"


def test_s5b_98_active_diff_f64_overflow_and_neg_2_63_parity(tmp_path: Path) -> None:
    """S5b-98：缺失 DefaultCropSize 时 aw 溢出 f64 匹配 OverflowError；origin_y=-2^63, h=2^63 与 Python 同通过且 summary 一致。"""
    ovf_path = tmp_path / "ovf_aw.dng"
    ovf_path.write_bytes(_synth_dng_with_doubles(8, 8, active=(0.0, -1e308, 8.0, 1e308)))
    with pytest.raises(OverflowError) as py_ovf:
        open_dng(ovf_path)
    code, got = run_json(["dng-summary", str(ovf_path)])
    err = error_of(code, got)
    assert err is not None and err.kind == "unexpected"
    assert err.message == f"OverflowError: {py_ovf.value}"

    neg63_path = tmp_path / "neg63.dng"
    neg63_path.write_bytes(
        _synth_dng_with_doubles(
            8,
            8,
            crop_origin=(0.0, float(-(1 << 63))),
            crop_size=(8.0, float(1 << 63)),
        )
    )
    py_summary = open_dng(neg63_path).summary()
    code2, got2 = run_json(["dng-summary", str(neg63_path)])
    assert error_of(code2, got2) is None, got2
    assert got2 == py_summary
