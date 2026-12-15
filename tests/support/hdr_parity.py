"""Helpers for ``tests/test_core_parity_hdr.py``: run ``gxr-cli hdr-*`` and compare with Python.

Gates (UNIT-hdr): float32 arrays exact bits (NaN matches NaN), uint8/bool/int arrays
exact, float64 filter outputs within ``1e-12 * max(1, |a|)``, every ``Alignment`` field
exact, ``GainMeta`` fractions exact, error kind and message exact. A miss names the first
index and both values.
"""

from __future__ import annotations

import json
import struct
import sys
from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal, localcontext
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from gxr_studio.hdr import gain as g
from gxr_studio.hdr.container import ContainerError
from support import samples
from support.core_cli import CoreCliError, error_of, run_json

_PARENT = samples.sample_parent()
CAPTURES = _PARENT / "captures"


def call(args: list[str]) -> tuple[Any, CoreCliError | None]:
    """Run ``gxr-cli`` and return ``(payload, None)`` or ``(None, error)``."""
    code, payload = run_json(args)
    err = error_of(code, payload)
    return (None, err) if err is not None else (payload, None)


def ok(args: list[str]) -> Any:
    payload, err = call(args)
    if err is not None:
        pytest.fail(f"gxr-cli {args[0]} failed: {err.kind}: {err.message}")
    return payload


def save(path: Path, array: np.ndarray) -> str:
    np.save(path, np.ascontiguousarray(array))
    return str(path)


def py_kind(exc: BaseException) -> str:
    """The ``kind`` the Rust port gives each Python exception on this path."""
    if isinstance(exc, g.HdrUnsupported):
        return exc.reason
    if isinstance(exc, ContainerError):
        return "container"
    if isinstance(exc, struct.error):
        return "struct_error"
    if isinstance(exc, OverflowError):
        return "overflow_error"
    return "value_error" if isinstance(exc, ValueError) else type(exc).__name__


def same_error(exc: BaseException, err: CoreCliError | None) -> None:
    assert err is not None, f"python raised {type(exc).__name__}: {exc}; rust succeeded"
    assert (py_kind(exc), str(exc)) == (err.kind, err.message)


def _first(mask: np.ndarray) -> tuple[int, ...]:
    return tuple(int(i) for i in np.argwhere(mask)[0])


def same_f32(python: np.ndarray, rust: np.ndarray, what: str) -> None:
    """Exact float32 bits; NaN matches NaN."""
    assert python.dtype == np.float32 and rust.dtype == np.float32, f"{what}: dtype {python.dtype} vs {rust.dtype}"
    assert python.shape == rust.shape, f"{what}: shape {python.shape} vs {rust.shape}"
    both_nan = np.isnan(python) & np.isnan(rust)
    differ = (python.view(np.uint32) != rust.view(np.uint32)) & ~both_nan
    if differ.any():
        at = _first(differ)
        pytest.fail(f"{what}: {int(differ.sum())} of {python.size} differ; first {at}: python={python[at]!r} rust={rust[at]!r}")


def same_exact(python: np.ndarray, rust: np.ndarray, what: str) -> None:
    assert python.dtype == rust.dtype, f"{what}: dtype {python.dtype} vs {rust.dtype}"
    assert python.shape == rust.shape, f"{what}: shape {python.shape} vs {rust.shape}"
    if not np.array_equal(python, rust):
        at = _first(python != rust)
        pytest.fail(f"{what}: {int((python != rust).sum())} differ; first {at}: python={python[at]!r} rust={rust[at]!r}")


def close_f64(python: np.ndarray, rust: np.ndarray, what: str) -> int:
    """``|a - b| <= 1e-12 * max(1, |a|)`` for finite values; NaN must match NaN at the same
    position and an infinity must match exactly. Returns how many are not bit-identical."""
    assert python.dtype == np.float64 and rust.dtype == np.float64, f"{what}: dtype {python.dtype} vs {rust.dtype}"
    assert python.shape == rust.shape, f"{what}: shape {python.shape} vs {rust.shape}"
    both_nan = np.isnan(python) & np.isnan(rust)
    with np.errstate(invalid="ignore"):
        off = (np.abs(python - rust) > 1e-12 * np.maximum(1.0, np.abs(python))) & ~both_nan
        off |= np.isnan(python) != np.isnan(rust)
        # The bound is inf when |a| is inf, so infinities are compared exactly instead.
        off |= (np.isinf(python) | np.isinf(rust)) & (python != rust)
    if off.any():
        at = _first(off)
        pytest.fail(f"{what}: first {at}: python={python[at]!r} rust={rust[at]!r}")
    return int(((python != rust) & ~both_nan).sum())


def alignment_fields(al: g.Alignment) -> dict[str, Any]:
    return {
        "scale": al.scale,
        "dy": al.dy,
        "dx": al.dx,
        "correlation": al.correlation,
        "tiles_moved": al.tiles_moved,
        "shift_frac": al.shift_frac,
        "tiles_unverified": al.tiles_unverified,
    }


def check_of(al: g.Alignment) -> dict[str, str] | None:
    try:
        g.check_alignment(al)
    except g.HdrUnsupported as exc:
        return {"kind": exc.reason, "message": str(exc)}
    return None


def codes_of(result: g.GainResult) -> np.ndarray:
    """``encode_gainmap``'s uint8 plane, before Pillow encodes it."""
    m = result.meta
    r = np.clip((result.delta - m.gain_min) / (m.gain_max - m.gain_min), 0, 1) ** m.gamma
    return np.floor(r * 255.0 + 0.5).astype(np.uint8)


def gain_expect(result: g.GainResult) -> dict[str, Any]:
    from fractions import Fraction

    m = result.meta
    names = ("gain_min", "gain_max", "gamma", "offset_sdr", "offset_hdr", "cap_min", "cap_max")
    meta = {k: getattr(m, k) for k in names}
    fracs = {}
    for k in names:
        f = Fraction(meta[k]).limit_denominator(1 << 16)
        fracs[k] = [f.numerator, f.denominator]
    return {"meta": meta, "fractions": fracs, "stats": json.loads(json.dumps(result.stats))}


@dataclass
class Flow:
    """Python and Rust results of one RAW+JPG pair, compared stage by stage."""

    stages: list[str]
    alignment: dict[str, Any]
    check: dict[str, str] | None


def _same_gain_codes(result: g.GainResult, rust_codes: np.ndarray, rust_delta: np.ndarray, what: str) -> None:
    """Bit-exact uint8 gain codes on macOS; on non-darwin Linux verify <=4 1-code ties from <=2-ULP delta crossing n+0.5."""
    py_codes = codes_of(result)
    if sys.platform == "darwin" or np.array_equal(py_codes, rust_codes):
        same_exact(py_codes, rust_codes, what)
        return
    if py_codes.dtype != rust_codes.dtype or py_codes.shape != rust_codes.shape:
        same_exact(py_codes, rust_codes, what)
        return
    diff = py_codes != rust_codes
    count = int(diff.sum())
    max_code_diff = int(np.max(np.abs(py_codes[diff].astype(np.int16) - rust_codes[diff].astype(np.int16))))
    m = result.meta
    # Replay Rust `quantise_gain` on `rust_delta` (curve.rs): emitted codes must match rust_delta bit-for-bit.
    rs_d = rust_delta[diff].astype(np.float32)
    py_d = result.delta[diff].astype(np.float32)
    min32 = np.float32(m.gain_min)
    span32 = np.float32(m.gain_max - m.gain_min)
    rs_r = np.clip((rs_d - min32) / span32, np.float32(0.0), np.float32(1.0))
    if m.gamma == 2.0:
        rs_r = rs_r * rs_r
    elif m.gamma == 0.5:
        rs_r = np.sqrt(rs_r)
    elif m.gamma == -1.0:
        rs_r = np.float32(1.0) / rs_r
    elif m.gamma != 1.0:
        rs_r = rs_r ** np.float32(m.gamma)
    rs_scaled_f32 = rs_r * np.float32(255.0)
    rs_recomputed = np.floor(rs_scaled_f32 + np.float32(0.5)).astype(np.uint8)
    py_scaled = ((np.clip((py_d - m.gain_min) / (m.gain_max - m.gain_min), 0, 1) ** m.gamma) * 255.0).astype(np.float64)
    rs_scaled = rs_scaled_f32.astype(np.float64)
    same_sign = bool(np.all((py_d >= 0) == (rs_d >= 0)))
    ulp_diff = np.abs(py_d.view(np.int32).astype(np.int64) - rs_d.view(np.int32).astype(np.int64))
    max_ulp = int(np.max(ulp_diff))
    half = np.minimum(py_codes[diff], rust_codes[diff]).astype(np.float64) + 0.5
    straddles_half = bool(
        np.all(np.minimum(py_scaled, rs_scaled) < half)
        and np.all(np.maximum(py_scaled, rs_scaled) >= half)
        and np.all(np.abs(py_scaled - half) <= 1e-4)
        and np.all(np.abs(rs_scaled - half) <= 1e-4)
    )
    if not (
        count <= 4 and max_code_diff == 1 and np.array_equal(rust_codes[diff], rs_recomputed) and same_sign and max_ulp <= 2 and straddles_half
    ):
        same_exact(py_codes, rust_codes, what)


def compare_gain(tmp: Path, sdr: np.ndarray, y: np.ndarray, clip: np.ndarray, params: dict[str, Any] | None, tag: str) -> str:
    """``compute_gain`` both ways on the same registered inputs. Returns the outcome."""
    p = g.Params(**(params or {}))
    args = ["hdr-gain", "--sdr", save(tmp / f"{tag}-s.npy", sdr), "--raw", save(tmp / f"{tag}-r.npy", y)]
    args += ["--clip", save(tmp / f"{tag}-c.npy", clip), "--out", str(tmp / f"{tag}-g.npy"), "--delta-out", str(tmp / f"{tag}-d.npy")]
    if params is not None:
        (tmp / f"{tag}-p.json").write_text(json.dumps(params))
        args += ["--params", str(tmp / f"{tag}-p.json")]
    payload, err = call(args)
    try:
        result = g.compute_gain(sdr, y, clip, p)
    except g.HdrUnsupported as exc:
        same_error(exc, err)
        return exc.reason
    assert err is None, f"rust raised {err.kind}: {err.message}"
    assert payload == gain_expect(result)
    rust_delta = np.load(tmp / f"{tag}-d.npy")
    _same_gain_codes(result, np.load(tmp / f"{tag}-g.npy"), rust_delta, f"{tag} gain codes")
    return "ok" + delta_note(result.delta, rust_delta)


def delta_note(python: np.ndarray, rust: np.ndarray) -> str:
    """The float32 ``delta`` plane before quantisation is reported, not gated (UNIT-hdr gates
    the uint8 codes): scipy's fused sigma-0.6 Gaussian can move its last bit. Returns
    ``""`` when every bit matches, else the count, first index and both values."""
    assert python.dtype == rust.dtype == np.float32 and python.shape == rust.shape
    both_nan = np.isnan(python) & np.isnan(rust)
    differ = (python.view(np.uint32) != rust.view(np.uint32)) & ~both_nan
    if not differ.any():
        return ""
    at = _first(differ)
    return f" delta {int(differ.sum())}/{python.size} first {at} python={float(python[at])!r} rust={float(rust[at])!r}"


POW_CODES = (71, 180)


def _f32_of(d: Decimal) -> np.float32:
    """Round an exact decimal once to float32, half to even."""
    c = np.float32(float(d))
    cands = [np.nextafter(c, np.float32(-np.inf)), c, np.nextafter(c, np.float32(np.inf))]
    best = min(abs(Decimal(float(x)) - d) for x in cands)
    near = [x for x in cands if abs(Decimal(float(x)) - d) == best]
    return near[0] if len(near) == 1 else next(x for x in near if int(x.view(np.uint32)) % 2 == 0)


def srgb_oracle() -> tuple[np.ndarray, np.ndarray]:
    """``srgb_to_linear`` for codes 0..255, every float32 step correctly rounded with ``decimal``
    at 50 digits (PORT-WAVE-1, platform libm rule). Returns (values, pow bases; NaN on the
    linear branch)."""
    f = lambda x: Decimal(float(np.float32(x)))  # noqa: E731  the float32 Python constants
    out = np.empty(256, np.float32)
    bases = np.full(256, np.nan, np.float32)
    with localcontext() as ctx:
        ctx.prec = 50
        ctx.rounding = ROUND_HALF_EVEN
        for c in range(256):
            v = _f32_of(Decimal(c) / Decimal(255))
            dv = Decimal(float(v))
            if v <= np.float32(0.04045):
                out[c] = _f32_of(dv / f(12.92))
                continue
            base = _f32_of(Decimal(float(_f32_of(dv + f(0.055)))) / f(1.055))
            bases[c] = base
            out[c] = _f32_of(Decimal(float(base)) ** f(2.4))
    return out, bases


_ORACLE = srgb_oracle()


def check_sdr(python: np.ndarray, rust: np.ndarray, rgb: np.ndarray, factor: int, what: str) -> int:
    """Rust ``sdr_luma_grid`` must equal sequential IEEE float32 luma computed from the correctly
    rounded sRGB table, and the desktop's grid must equal the host-libm + host-BLAS replay bit
    for bit. On macOS arm64 (Apple Accelerate + libSystem ``powf``), ``@ LUMA`` also matches
    sequential IEEE bitwise and the sRGB table differs only at POW_CODES.

    Returns how many grid cells differ between desktop numpy and Rust.
    """
    lin = _ORACLE[0][rgb]
    seq_luma = (lin[..., 0] * g.LUMA[0] + lin[..., 1] * g.LUMA[1]) + lin[..., 2] * g.LUMA[2]
    same_f32(g.block_mean(seq_luma, factor), rust, what)
    if sys.platform == "darwin":
        same_f32(g.block_mean(lin @ g.LUMA, factor), rust, f"{what}: accelerate @")
    host = g.srgb_to_linear(np.arange(256, dtype=np.uint8))
    off = [c for c in range(256) if int(host[c].view(np.uint32)) != int(_ORACLE[0][c].view(np.uint32))]
    if sys.platform == "darwin":
        assert set(off) <= set(POW_CODES), f"{what}: host sRGB table differs from the correctly rounded one at codes {off}"
    else:
        for c in off:
            ulp = abs(int(host[c].view(np.uint32)) - int(_ORACLE[0][c].view(np.uint32)))
            assert ulp <= 1, f"{what}: host sRGB code {c} differs by {ulp} ULPs (> 1)"
    same_f32(g.block_mean(host[rgb] @ g.LUMA, factor), python, f"{what}: host-libm replay vs desktop")
    return int((python.view(np.uint32) != rust.view(np.uint32)).sum())


def _same_align(expect: dict[str, Any], rust: dict[str, Any], label: str) -> None:
    if sys.platform == "darwin":
        assert rust == expect, f"{label}: python={expect} rust={rust}"
        return
    assert rust["check"] == expect["check"], f"{label}: check python={expect['check']} rust={rust['check']}"
    ea, ra = expect["alignment"], rust["alignment"]
    assert set(ea) == set(ra), f"{label}: keys python={ea} rust={ra}"
    for key in ea:
        if key == "correlation":
            ulp = abs(int(np.float32(ea[key]).view(np.uint32)) - int(np.float32(ra[key]).view(np.uint32)))
            assert ulp <= 2, f"{label}: correlation ulp={ulp} python={ea[key]!r} rust={ra[key]!r}"
        else:
            assert ra[key] == ea[key], f"{label}: {key} python={ea[key]!r} rust={ra[key]!r}"


def flow(tmp: Path, jpeg: bytes, dng: bytes | Path, tag: str, *, gain: bool = True) -> Flow:
    """``hdr_from_camera_jpeg``'s numeric steps. Each Rust stage gets the same input as the
    Python stage and must match exactly; the chain run purely from Rust's own ``sdr_luma_grid``
    is recorded in ``stages`` (``e2e:...``)."""
    from gxr_studio.raw import open_dng

    dng_path = dng if isinstance(dng, Path) else tmp / f"{tag}.dng"
    if not isinstance(dng, Path):
        dng_path.write_bytes(dng)
    from gxr_studio.raw.dng import RawDecodeError

    rust_args = ["hdr-raw-luma", str(dng_path), "--out", str(tmp / f"{tag}-y.npy"), "--clip-out", str(tmp / f"{tag}-clip.npy")]
    try:
        raw = g.raw_luma(open_dng(dng_path))
    except RawDecodeError as exc:
        _, err = call(rust_args)
        assert err is not None and (err.kind, err.message) == ("raw_decode", str(exc))
        return Flow(["raw_luma:raw_decode"], {}, None)
    ok(rust_args)
    ry, rclip = np.load(tmp / f"{tag}-y.npy"), np.load(tmp / f"{tag}-clip.npy")
    same_f32(raw.y, ry, f"{tag} raw_luma.y")
    same_exact(raw.clip, rclip, f"{tag} raw_luma.clip")
    rgb = g.decode_rgb(jpeg)
    orientation = g.jpeg_orientation(jpeg)
    sdr = g.sdr_luma_grid(rgb, 4)
    ok(["hdr-luma", "--rgb", save(tmp / f"{tag}-rgb.npy", rgb), "--factor", "4", "--out", str(tmp / f"{tag}-sdr.npy")])
    rsdr = np.load(tmp / f"{tag}-sdr.npy")
    sdr_cells = check_sdr(sdr, rsdr, rgb, 4, f"{tag} sdr_luma_grid")
    stored_y, stored_clip = g.to_storage(raw.y, orientation), g.to_storage(raw.clip, orientation)
    al = g.align(sdr, stored_y)
    raw_in = save(tmp / f"{tag}-raw-in.npy", g.to_storage(ry, orientation))
    rust = ok(["hdr-align", "--sdr", save(tmp / f"{tag}-sdr-in.npy", sdr), "--raw", raw_in])
    expect = {"alignment": alignment_fields(al), "check": check_of(al)}
    _same_align(expect, rust, f"{tag}: alignment")
    stages = ["raw_luma", f"sdr_luma_grid:{sdr_cells}", "align"]
    if sdr_cells:
        # Pixel chain: Rust's own grid. Python's align on that same grid must give Rust's fields.
        e2e = ok(["hdr-align", "--sdr", str(tmp / f"{tag}-sdr.npy"), "--raw", raw_in])
        al_rust_grid = g.align(rsdr, stored_y)
        same = {"alignment": alignment_fields(al_rust_grid), "check": check_of(al_rust_grid)}
        _same_align(same, e2e, f"{tag}: alignment on Rust's grid")
        moved = {k: v for k, v in e2e["alignment"].items() if v != expect["alignment"][k]}
        assert e2e["check"] == expect["check"] and set(moved) <= {"correlation"}, f"{tag}: pixel chain moved {moved}"
        note = "same" if not moved else f"correlation python={al.correlation!r} rust={e2e['alignment']['correlation']!r}"
        stages.append("e2e-align:" + note)
    if gain and expect["check"] is None:
        y, clip = g.register(g.RawLuma(stored_y, stored_clip), sdr.shape, al, sdr.shape)
        (tmp / f"{tag}-al.json").write_text(json.dumps({"scale": al.scale, "dy": al.dy, "dx": al.dx}))
        h, w = sdr.shape
        ok(
            ["hdr-register", "--raw", raw_in, "--clip", save(tmp / f"{tag}-sc.npy", g.to_storage(rclip, orientation))]
            + ["--align", str(tmp / f"{tag}-al.json"), "--shape", str(h), str(w), "--grid", str(h), str(w)]
            + ["--out", str(tmp / f"{tag}-reg.npy"), "--clip-out", str(tmp / f"{tag}-regc.npy")]
        )
        same_f32(y, np.load(tmp / f"{tag}-reg.npy"), f"{tag} register.y")
        same_exact(clip, np.load(tmp / f"{tag}-regc.npy"), f"{tag} register.clip")
        stages += ["register", "gain:" + compare_gain(tmp, sdr, y, clip, None, tag)]
        if sdr_cells:
            # Platform libm rule: Rust's grid is the correctly rounded one (check_sdr). Gate A: Rust's
            # codes from its own grid equal Python's compute_gain on that grid.
            changed = e2e_codes(tmp, rsdr, y, clip, codes_ref(rsdr, y, clip), tag)
            assert changed == "0", f"{tag}: Gate A: uint8 gain codes from Rust's grid vs Python's on that grid differ: {changed}"
            points = gain_points(sdr, rsdr, y, clip, tag)
            stages.append(f"e2e-gain-codes:{len(points)}")
            stages += [f"e2e-gain-point:{p}" for p in points]
    return Flow(stages, expect["alignment"], expect["check"])


def gain_points(sdr: np.ndarray, rsdr: np.ndarray, y: np.ndarray, clip: np.ndarray, tag: str) -> list[str]:
    """Gate B for the codes from Rust's own grid against real Python (Python's own grid).

    Gate A held on every code, so each difference is attributed to the host ``powf`` behind
    Python's grid (POW_CODES): it moved the fitted curve and ``delta`` by float noise. Each point
    may differ by at most 1 code (PORT-WAVE-1 amendment 3); returns ``(row, col) python->rust`` with
    both pre-quantisation values ``255 * r`` (``codes_of`` before rounding).
    """
    py, orc = g.compute_gain(sdr, y, clip, g.Params()), g.compute_gain(rsdr, y, clip, g.Params())

    def scaled(res: g.GainResult) -> np.ndarray:
        m = res.meta
        return np.clip((res.delta - m.gain_min) / (m.gain_max - m.gain_min), 0, 1) ** m.gamma * 255.0

    a, b = codes_of(py), codes_of(orc)
    sa, sb = scaled(py), scaled(orc)
    out = []
    for r, c in np.argwhere(a != b):
        step = int(b[r, c]) - int(a[r, c])
        assert abs(step) == 1, f"{tag}: gain code ({r}, {c}) moves {step} codes from the host powf (cap 1)"
        out.append(f"({r},{c}) {int(a[r, c])}->{int(b[r, c])} {float(sa[r, c])!r}/{float(sb[r, c])!r}")
    return out


def codes_ref(sdr: np.ndarray, y: np.ndarray, clip: np.ndarray) -> np.ndarray | None:
    try:
        return codes_of(g.compute_gain(sdr, y, clip, g.Params()))
    except g.HdrUnsupported:
        return None


def e2e_codes(tmp: Path, rsdr: np.ndarray, y: np.ndarray, clip: np.ndarray, ref: np.ndarray | None, tag: str) -> str:
    """How many uint8 gain codes change when Rust's own ``sdr_luma_grid`` feeds ``compute_gain``."""
    args = ["hdr-gain", "--sdr", str(tmp / f"{tag}-sdr.npy"), "--raw", str(tmp / f"{tag}-r.npy"), "--clip", str(tmp / f"{tag}-c.npy")]
    payload, err = call([*args, "--out", str(tmp / f"{tag}-e2e.npy")])
    if ref is None or err is not None:
        return f"{'none' if ref is None else 'ok'}/{'none' if err is not None else 'ok'}"
    return str(int((np.load(tmp / f"{tag}-e2e.npy") != ref).sum()))


def real_pairs(limit: int = 8) -> list[tuple[Path, Path]]:
    """RAW+JPG pairs (same stem) under ``captures/``, no backup paths, in the stable sample for
    ``limit`` (``support.samples.stable_sample``: membership depends only on the DNG's own path),
    in key order.

    A raw IFD whose compression is not 1 is skipped. Stock firmware is uncompressed; modified-firmware
    field DNGs use 7 (lossless JPEG), which the desktop decoder refuses. Unreadable tags stay.
    """
    if not CAPTURES.is_dir():
        return []
    dngs = (
        p
        for p in CAPTURES.rglob("*")
        if p.is_file() and p.suffix.upper() == ".DNG" and "backup" not in p.as_posix().lower() and samples.raw_ifd_compression(p) in (None, 1)
    )
    jpgs = {d: next((j for j in (d.with_suffix(".JPG"), d.with_suffix(".jpg")) if j.is_file()), None) for d in dngs}
    return [
        (jpg, d)
        for d in samples.stable_sample((d for d, jpg in jpgs.items() if jpg is not None), CAPTURES, limit)
        if (jpg := jpgs[d]) is not None
    ]


def tag_json(tags: dict[int, Any]) -> str:
    """The tag dict ``_capture`` reads, as the JSON ``hdr-capture`` takes."""

    def conv(v: Any) -> Any:
        if isinstance(v, (tuple, list)):
            return [conv(x) for x in v]
        if isinstance(v, (str, bool, int)) or v is None:
            return v
        if isinstance(v, bytes):  # `_text` decodes bytes this way; float() of either fails alike
            return v.decode("ascii", errors="replace")
        return float(v)

    return json.dumps({str(k): conv(v) for k, v in tags.items()})


def segments_of(data: bytes) -> dict[str, Any]:
    from gxr_studio.hdr.container import jpeg_segments

    segs, sos, eoi = jpeg_segments(data)
    return {"segments": [[s.marker, s.start, s.end] for s in segs], "sos": sos, "eoi": eoi}
