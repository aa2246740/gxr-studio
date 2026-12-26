"""Log LUT 场景色修复与增强回归：4095 高光封顶、28mm GR IV 试验校正开关、Leica L-Log 导入提示。"""

from __future__ import annotations

import hashlib
import io
import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from gxr_studio.gpu import source as gsource
from gxr_studio.gpu.tables import lut_bytes
from gxr_studio.lut import colorimetry
from gxr_studio.lut.cube import Cube
from gxr_studio.lut.identify import IDENTIFICATION_VERSION, LEICA_LLOG_REASON, guess_space, identify
from gxr_studio.lut.library import LutLibrary
from gxr_studio.lut.page import input_choice
from gxr_studio.lut.scene import (
    ANCHOR,
    GR4_BRIDGE_M_EMP6,
    GR4_DNG_COLOR_MATRIX_1,
    GR4_DNG_COLOR_MATRIX_2,
    SceneError,
    gr4_bridge_weight,
    scene_colour,
)
from gxr_studio.lut.spaces import Target
from gxr_studio.raw import open_dng
from gxr_studio.raw.codes import CODE_MAX, half_res_codes
from gxr_studio.render.params import EditError, EditState, parse_edit, parse_lut_gr4_bridge
from support import export_source_cases as xs
from support import export_source_run as xr
from support import samples
from support.core_cli import require_cli, run_json
from test_gpu_parity import bayer_scene, build_dng
from test_lut_library import client as client
from test_lut_library import cube_bytes, upload

REPO = Path(__file__).resolve().parents[1]

# 28mm CC24 实测样本的公开 DNG ColorMatrix（仅测试构造合成 DNG，不含像素或固件字节）
_TEST_CM1 = [0.68, -0.22, -0.05, -0.40, 1.15, 0.25, -0.04, 0.12, 0.65]
_TEST_CM2 = [0.62, -0.14, -0.08, -0.44, 1.24, 0.20, -0.06, 0.14, 0.56]


def _make_28mm_dng_bytes(
    *,
    neutral: tuple[float, float, float] = (0.45, 1.0, 0.55),
    rgb_fill: tuple[float, float, float] = (0.4, 0.5, 0.3),
    lens: str = "GR LENS A12 28mm F2.5",
    h: int = 24,
    w: int = 32,
) -> bytes:
    scene = np.broadcast_to(np.array(rgb_fill, dtype=np.float32), (h, w, 3)).copy()
    return build_dng(
        bayer_scene(h, w, scene, white=4095),
        bps=16,
        white=4095,
        neutral=neutral,
        lens=lens,
        root_extra=[
            (50721, "SRATIONAL", _TEST_CM1),
            (50722, "SRATIONAL", _TEST_CM2),
            (50778, "SHORT", [17]),
            (50779, "SHORT", [21]),
        ],
    )


def _seed_raw_photo(lib: Any, rel_dir: str, stem: str, dng_bytes: bytes) -> dict[str, Any]:
    folder = lib.root / rel_dir
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{stem}.DNG").write_bytes(dng_bytes)
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), (120, 120, 120)).save(buf, "JPEG")
    (folder / f"{stem}.JPG").write_bytes(buf.getvalue())
    lib.rebuild()
    return next(s for s in lib.list_shots() if s["name"] == stem)


# ---- 1. 4095 高光封顶 ------------------------------------------------------------


def test_scene_colour_caps_above_4095_without_altering_in_range_or_masking_nonfinite() -> None:
    dng = open_dng(_make_28mm_dng_bytes())
    try:
        col = scene_colour(dng)
    finally:
        dng.release()

    # 1) 低于等于 4095 的码值（含去马赛克负旁瓣）与原公式逐位一致
    in_range = np.array([[-12.5, 0.0, 100.0], [420.0, 1200.0, 3999.5], [4095.0, 4095.0, 4095.0]], dtype=np.float64)
    u, f = ANCHOR["u_m"], ANCHOR["f"]
    white = col.neutral @ col.matrix.T
    scale = 0.18 / ((u - f) * white[1])
    expected_in_range = ((in_range / CODE_MAX - f) * col.neutral) @ col.matrix.T * scale
    np.testing.assert_array_equal(col.xyz(in_range), expected_in_range)

    # 2) 白平衡放大后的过曝满码像素（如红蓝通道乘增益后超过 4095）封顶后与 (4095, 4095, 4095) 完全一致，呈中性 D65 不发粉
    at_cap = col.xyz(np.array([[4095.0, 4095.0, 4095.0]], dtype=np.float64))
    overexposed = col.xyz(np.array([[6400.0, 4095.0, 7200.0], [9999.0, 5000.0, 8190.0]], dtype=np.float64))
    np.testing.assert_allclose(overexposed[0], at_cap[0], rtol=0, atol=1e-14)
    np.testing.assert_allclose(overexposed[1], at_cap[0], rtol=0, atol=1e-14)
    xy = colorimetry.xyz_to_xy(overexposed[0])
    np.testing.assert_allclose(xy, colorimetry.D65_XY, atol=1e-6)

    # 3) 非有限输入不能被封顶吞掉
    for bad in (np.array([[np.nan, 100.0, 100.0]]), np.array([[np.inf, 100.0, 100.0]]), np.array([[-np.inf, 100.0, 100.0]])):
        with pytest.raises(SceneError) as err:
            col.xyz(bad)
        assert err.value.code == "bad_colour"


def test_gpu_log_lut_caps_overexposed_codes_and_switches_gr4_bridge(tmp_path: Path) -> None:
    """WebGPU Log LUT 对超 4095 过曝码值封顶，并在同一 RAW 源上实时切换 28mm GR IV 试验矩阵，均与 Python 一致。"""
    import gpu_support

    # 构造一幅含超白过曝（R/B 白平衡后 > 4095）与中灰/彩色像素的 28mm RAW（4339 K 落入全量窗）
    neutral = (0.45, 1.0, 0.55)
    img = np.zeros((24, 32, 3), dtype=np.float32)
    img[:12, :, :] = 1.0  # 上半幅三通道传感器满码：白平衡后 R≈9100, G=4095, B≈7445
    img[12:, :, :] = (0.25, 0.45, 0.70)
    raw = build_dng(
        bayer_scene(24, 32, img, white=4095),
        bps=16,
        white=4095,
        neutral=neutral,
        lens="GR LENS A12 28mm F2.5",
        root_extra=[
            (50721, "SRATIONAL", _TEST_CM1),
            (50722, "SRATIONAL", _TEST_CM2),
            (50778, "SHORT", [17]),
            (50779, "SHORT", [21]),
        ],
    )
    dng = open_dng(raw)
    try:
        src = gsource.describe(dng, with_scene=True, unit="qlaunch")
        assert src.layout is not None and src.scene is not None and src.scene_gr4 is not None
        codes = half_res_codes(dng)
        assert float(codes[:6, :, 0].max()) > 5000.0, "上半幅白平衡码值应明显超 4095"
        cube = Cube.parse(cube_bytes(lambda x: np.clip(x * 0.9 + 0.05, 0.0, 1.0), title="cap-test", size=5).decode())
        target = Target(cube, "vlog", "srgb")
        xyz_base = scene_colour(dng).xyz(codes.reshape(-1, 3))
        xyz_gr4 = scene_colour(dng, gr4_bridge=True, unit="qlaunch").xyz(codes.reshape(-1, 3))
        py_base = np.floor(np.clip(target.render(None, xyz_base), 0, 255) + 0.5).astype(np.uint8).reshape(codes.shape)
        py_gr4 = np.floor(np.clip(target.render(None, xyz_gr4), 0, 255) + 0.5).astype(np.uint8).reshape(codes.shape)
        # 上半幅满码区在 Python 侧应保持中性（R==G==B）且开关切换改变下半幅彩色区
        assert int(np.ptp(py_base[2, 4])) <= 1
        assert int(np.ptp(py_gr4[2, 4])) <= 1
        assert not np.array_equal(py_base[10:], py_gr4[10:])
    finally:
        dng.release()

    lut_raw, lut_meta, reason = lut_bytes(target)
    assert lut_raw is not None and lut_meta is not None and reason is None
    geom = {"straighten": 0, "rotate90": 0, "flip": False, "vertical": 0, "horizontal": 0, "distortion": 0, "box": None}
    raw_spec = {"layout": src.layout, "url": "/raw.dng", "scene": src.scene, "scene_gr4": src.scene_gr4}
    lut_spec = {"key": "vlog", "meta": lut_meta, "url": "/lut.bin"}
    got, _summary = gpu_support.run_engine(
        tmp_path,
        {"/raw.dng": raw, "/lut.bin": lut_raw},
        [
            {
                "id": "base_cap",
                "source": "shot",
                "raw": raw_spec,
                "lut": lut_spec,
                "look": {"recipe": None, "lut": "vlog", "lutStrength": 1.0, "lutGr4Bridge": False, "adjust": {}, "curve": None},
                "geometry": geom,
            },
            {
                "id": "gr4_bridge",
                "source": "shot",
                "raw": raw_spec,
                "lut": lut_spec,
                "look": {"recipe": None, "lut": "vlog", "lutStrength": 1.0, "lutGr4Bridge": True, "adjust": {}, "curve": None},
                "geometry": geom,
            },
        ],
    )
    assert got["base_cap"].shape == py_base.shape and got["gr4_bridge"].shape == py_gr4.shape
    assert int(np.max(np.abs(got["base_cap"].astype(int) - py_base.astype(int)))) <= 1
    assert int(np.max(np.abs(got["gr4_bridge"].astype(int) - py_gr4.astype(int)))) <= 1
    assert not np.array_equal(got["base_cap"], got["gr4_bridge"])


def test_real_r8053111_reala_overexposed_sky_does_not_turn_pink() -> None:
    """真机过曝样本 R8053111 + REALA：满码过曝区封顶后彩度显著压低，未满码像素零改动。"""
    parent = samples.sample_parent()
    dng_path = parent / "captures/g280-field-20261217/card/R8053111.DNG"
    lut_path = parent / "artifacts/downloads/v-log-alchemy-e51ba9a2/Luts/Fujifilm/FLog2C_to_REALA-ACE_VLog.cube"
    if not dng_path.is_file() or not lut_path.is_file():
        samples.missing("R8053111.DNG 或 REALA LUT 不在本机")

    dng = open_dng(dng_path)
    try:
        codes = half_res_codes(dng)
        col = scene_colour(dng)
    finally:
        dng.release()

    flat = codes.reshape(-1, 3)
    over_mask = flat.max(axis=1) > CODE_MAX + 50
    in_mask = flat.max(axis=1) <= CODE_MAX
    assert int(over_mask.sum()) > 100

    # 未满码像素零改动
    sample_in = flat[in_mask][::500].astype(np.float64)
    u, f = ANCHOR["u_m"], ANCHOR["f"]
    white = col.neutral @ col.matrix.T
    scale = 0.18 / ((u - f) * white[1])
    raw_unclipped = ((sample_in / CODE_MAX - f) * col.neutral) @ col.matrix.T * scale
    np.testing.assert_array_equal(col.xyz(sample_in), raw_unclipped)

    # 过曝满码区过 REALA 后不发粉（sRGB 通道最大差显著收窄，不再出现大红/品红偏色）
    cube = Cube.read(lut_path)
    target = Target(cube, "vlog", "srgb")
    sample_over = flat[over_mask][:: max(1, int(over_mask.sum()) // 2000)]
    rgb_capped = np.clip(target.render(None, col.xyz(sample_over)), 0, 255)
    # 检验最大通道跨度（红-绿/蓝差）中位数极小，防止天空发粉
    assert float(np.median(np.ptp(rgb_capped, axis=1))) < 8.0


# ---- 2. 28mm GR IV 试验校正开关 -------------------------------------------------


@pytest.mark.parametrize(
    ("cct", "expected"),
    (
        (float("nan"), 0.0),
        (2850.0, 0.0),
        (3600.0, 0.0),
        (3900.0, 0.5),
        (4200.0, 1.0),
        (4842.7, 1.0),
        (5200.0, 1.0),
        (5850.0, 0.5),
        (6500.0, 0.0),
        (8000.0, 0.0),
    ),
)
def test_gr4_bridge_cct_window(cct: float, expected: float) -> None:
    assert gr4_bridge_weight(cct) == pytest.approx(expected, abs=1e-12)


def test_gr4_bridge_only_applies_to_28mm_and_preserves_d65_neutral() -> None:
    # neutral=(0.45, 1.0, 0.55) 在 _TEST_CM1/_TEST_CM2 下自估色温约 4339 K，落入 4200–5200 K 全量窗内
    dng = open_dng(_make_28mm_dng_bytes(neutral=(0.45, 1.0, 0.55)))
    try:
        base = scene_colour(dng)
        for blocked_unit in (None, "jlaunch", "l08firm"):
            got = scene_colour(dng, gr4_bridge=True, unit=blocked_unit)
            np.testing.assert_array_equal(got.neutral, base.neutral)
            np.testing.assert_array_equal(got.matrix, base.matrix)

        bridged = scene_colour(dng, gr4_bridge=True, unit="qlaunch")
    finally:
        dng.release()

    # 28mm 在 4200–5200 K 窗口内确实切换到桥接矩阵
    probe = np.array([[800.0, 1600.0, 2800.0]], dtype=np.float64)
    assert not np.allclose(bridged.xyz(probe), base.xyz(probe), atol=1e-4)

    # 中性灰 (4095, 4095, 4095) 严格保持 D65 色度与相同 Y 亮度
    white_code = np.array([[4095.0, 4095.0, 4095.0]], dtype=np.float64)
    xyz_base = base.xyz(white_code)[0]
    xyz_bridge = bridged.xyz(white_code)[0]
    np.testing.assert_allclose(colorimetry.xyz_to_xy(xyz_bridge), colorimetry.D65_XY, atol=1e-5)
    np.testing.assert_allclose(xyz_bridge[1], xyz_base[1], rtol=1e-12, atol=1e-12)

    # 暖光（< 3600 K）自动关闭，回落到原厂矩阵
    warm_dng = open_dng(_make_28mm_dng_bytes(neutral=(0.88, 1.0, 0.30)))
    try:
        warm_base = scene_colour(warm_dng)
        warm_bridge = scene_colour(warm_dng, gr4_bridge=True, unit="qlaunch")
        np.testing.assert_array_equal(warm_bridge.neutral, warm_base.neutral)
        np.testing.assert_array_equal(warm_bridge.matrix, warm_base.matrix)
    finally:
        warm_dng.release()


def test_edit_state_lut_gr4_bridge_defaults_off_and_validates() -> None:
    ed = EditState()
    assert ed.lut_gr4_bridge is False
    assert "lut_gr4_bridge" not in ed.to_json()
    assert parse_edit({}).lut_gr4_bridge is False
    assert parse_edit({"lut_gr4_bridge": True}).lut_gr4_bridge is True
    assert parse_lut_gr4_bridge(None) is False
    with pytest.raises(EditError):
        parse_lut_gr4_bridge("yes")


def test_api_gpu_edit_preview_and_paste_enforce_28mm_log_only(client) -> None:
    photo_lib = client.app.state.ctx.lib
    dng_28 = _make_28mm_dng_bytes(neutral=(0.45, 1.0, 0.55), rgb_fill=(0.25, 0.45, 0.70), lens="GR LENS A12 28mm F2.5")
    dng_50 = _make_28mm_dng_bytes(neutral=(0.45, 1.0, 0.55), rgb_fill=(0.25, 0.45, 0.70), lens="GR LENS A12 50mm F2.5 MACRO")
    dng_mt = _make_28mm_dng_bytes(neutral=(0.45, 1.0, 0.55), rgb_fill=(0.25, 0.45, 0.70), lens="GXR MOUNT A12")
    shot28 = _seed_raw_photo(photo_lib, "2026/2026-12-26", "R9000028", dng_28)
    shot50 = _seed_raw_photo(photo_lib, "2026/2026-12-26", "R9000050", dng_50)
    shotmt = _seed_raw_photo(photo_lib, "2026/2026-12-26", "R90000MT", dng_mt)

    # 1) /api/photos/{id}/gpu 仅对 28mm 返回 scene_gr4，50mm 与 MOUNT 均为 None
    g28 = client.get(f"/api/photos/{shot28['shot_id']}/gpu").json()
    g50 = client.get(f"/api/photos/{shot50['shot_id']}/gpu").json()
    gmt = client.get(f"/api/photos/{shotmt['shot_id']}/gpu").json()
    assert g28["scene"] is not None and g28["scene_gr4"] is not None
    assert g50["scene"] is not None and g50["scene_gr4"] is None
    assert gmt["scene"] is not None and gmt["scene_gr4"] is None
    # scene_gr4 与 Python scene_colour(gr4_bridge=True, unit='qlaunch') 精确一致
    dng = open_dng(dng_28)
    try:
        codes = np.array([[200.0, 1200.0, 3200.0], [4095.0, 4095.0, 4095.0]], dtype=np.float64)
        want = scene_colour(dng, gr4_bridge=True, unit="qlaunch").xyz(codes)
    finally:
        dng.release()
    got_aff = codes @ np.asarray(g28["scene_gr4"]["A"]).T + np.asarray(g28["scene_gr4"]["b"])
    np.testing.assert_allclose(got_aff, want, rtol=1e-12, atol=1e-12)

    # 2) 上传一个 Log LUT 和一个 Display LUT
    log_lut = upload(
        client,
        cube_bytes(lambda x: np.clip(x * 0.95 + 0.02, 0, 1), title="V-Log look", comments="# Input: V-Log\n", size=5),
        "test_vlog.cube",
    ).json()
    disp_lut = upload(
        client,
        cube_bytes(lambda x: np.clip(x * 0.9 + 0.05, 0, 1), title="sRGB look", comments="# Input: sRGB\n", size=5),
        "test_srgb.cube",
    ).json()

    # 3) PUT /edit 读写 lut_gr4_bridge，关闭时从 sidecar 清掉
    r_on = client.put(f"/api/photos/{shot28['shot_id']}/edit", json={"lut": log_lut["cube_id"], "lut_gr4_bridge": True})
    assert r_on.status_code == 200 and r_on.json()["lut_gr4_bridge"] is True
    side = photo_lib.read_sidecar_or_default(shot28)[0]
    assert side.get("lut_gr4_bridge") is True

    # 4) 28mm + Log LUT：gr4_bridge 开关改变成片像素；50mm + Log LUT 与 Display LUT 均完全不受影响
    img_28_on = client.post(
        f"/api/photos/{shot28['shot_id']}/render?stage=final&size=preview",
        json={"lut": log_lut["cube_id"], "lut_gr4_bridge": True},
    )
    img_28_off = client.post(
        f"/api/photos/{shot28['shot_id']}/render?stage=final&size=preview",
        json={"lut": log_lut["cube_id"], "lut_gr4_bridge": False},
    )
    assert img_28_on.status_code == 200 and img_28_off.status_code == 200
    assert img_28_on.content != img_28_off.content

    img_50_on = client.post(
        f"/api/photos/{shot50['shot_id']}/render?stage=final&size=preview",
        json={"lut": log_lut["cube_id"], "lut_gr4_bridge": True},
    )
    img_50_off = client.post(
        f"/api/photos/{shot50['shot_id']}/render?stage=final&size=preview",
        json={"lut": log_lut["cube_id"], "lut_gr4_bridge": False},
    )
    assert img_50_on.content == img_50_off.content

    img_disp_on = client.post(
        f"/api/photos/{shot28['shot_id']}/render?stage=final&size=preview",
        json={"lut": disp_lut["cube_id"], "lut_gr4_bridge": True},
    )
    img_disp_off = client.post(
        f"/api/photos/{shot28['shot_id']}/render?stage=final&size=preview",
        json={"lut": disp_lut["cube_id"], "lut_gr4_bridge": False},
    )
    assert img_disp_on.content == img_disp_off.content

    # 5) LUT 页预览接口 /api/lut/{id}/preview?gr4_bridge=1 仅在 28mm + Log 时变化
    pv_28_on = client.get(f"/api/lut/{log_lut['cube_id']}/preview?which=lut&space=vlog&photo={shot28['shot_id']}&gr4_bridge=1")
    pv_28_off = client.get(f"/api/lut/{log_lut['cube_id']}/preview?which=lut&space=vlog&photo={shot28['shot_id']}&gr4_bridge=0")
    pv_50_on = client.get(f"/api/lut/{log_lut['cube_id']}/preview?which=lut&space=vlog&photo={shot50['shot_id']}&gr4_bridge=1")
    pv_50_off = client.get(f"/api/lut/{log_lut['cube_id']}/preview?which=lut&space=vlog&photo={shot50['shot_id']}&gr4_bridge=0")
    assert pv_28_on.status_code == 200 and pv_28_on.content != pv_28_off.content
    assert pv_50_on.status_code == 200 and pv_50_on.content == pv_50_off.content

    # 6) 复制粘贴：从 28mm 粘贴到 50mm 不打开 lut_gr4_bridge；桥关着的 28mm 粘贴到桥开着的 28mm 必须关掉桥且撤销可恢复
    dng_28_b = _make_28mm_dng_bytes(neutral=(0.45, 1.0, 0.55), rgb_fill=(0.30, 0.50, 0.65), lens="GR LENS A12 28mm F2.5")
    shot28_b = _seed_raw_photo(photo_lib, "2026/2026-12-26", "R9000029", dng_28_b)
    assert client.put(f"/api/photos/{shot28_b['shot_id']}/edit", json={"lut": log_lut["cube_id"], "lut_gr4_bridge": False}).status_code == 200
    p_res = client.post(
        "/api/edits/paste",
        json={"source_id": shot28["shot_id"], "groups": ["recipe"], "targets": [{"id": shot50["shot_id"]}]},
    )
    assert p_res.status_code == 200
    assert client.get(f"/api/photos/{shot50['shot_id']}/edit").json()["lut_gr4_bridge"] is False

    # 从桥关（shot28_b，省略 lut_gr4_bridge）粘贴到桥开（shot28），应清除目标桥开关；撤销后恢复为 True
    p_clear = client.post(
        "/api/edits/paste",
        json={"source_id": shot28_b["shot_id"], "groups": ["recipe"], "targets": [{"id": shot28["shot_id"]}], "batch_id": "clear-bridge"},
    )
    assert p_clear.status_code == 200
    assert client.get(f"/api/photos/{shot28['shot_id']}/edit").json()["lut_gr4_bridge"] is False
    assert "lut_gr4_bridge" not in photo_lib.read_sidecar_or_default(shot28)[0]

    u_res = client.post("/api/edits/paste/undo", json={"batch_id": "clear-bridge"})
    assert u_res.status_code == 200
    assert client.get(f"/api/photos/{shot28['shot_id']}/edit").json()["lut_gr4_bridge"] is True

    r_off = client.put(f"/api/photos/{shot28['shot_id']}/edit", json={"lut_gr4_bridge": False})
    assert r_off.status_code == 200 and r_off.json()["lut_gr4_bridge"] is False
    assert "lut_gr4_bridge" not in photo_lib.read_sidecar_or_default(shot28)[0]


def test_gr4_bridge_reproduces_lut_cc24_ab_b_train_exact() -> None:
    """用研究真源 lut_cc24_ab.json 的 rgb.B_train（非 B_loo）逐块核对 7 个 Log LUT × 24 色块。"""
    parent = samples.sample_parent()
    ab_path = parent / "research/gr4_cc24_lut_bridge_r1/local/lut_cc24_ab.json"
    cc_path = parent / "research/gr4_cc24_cal28_r2/local/cc24_measurements.json"
    br_path = parent / "research/gr4_cc24_cal28_r2/local/sensor_bridge_28mm_gr4.json"
    if not (ab_path.is_file() and cc_path.is_file() and br_path.is_file()):
        samples.missing("gr4_cc24_lut_bridge_r1 真源不在本机")

    assert hashlib.sha256(ab_path.read_bytes()).hexdigest() == "752d932d9f2ff97e9d72db5bb79dad247242ca4edbe43f46684a01bd255b96e8"
    assert hashlib.sha256(cc_path.read_bytes()).hexdigest() == "9de2b114bdb70da2240772f577f739e76d7057d8f1013bd1c849e0593e25815c"
    assert hashlib.sha256(br_path.read_bytes()).hexdigest() == "525d35adc3601f415a425ffb4b31970bcd8fd39bc3d3235a98e19e9d43dbd048"

    ab = json.loads(ab_path.read_text(encoding="utf-8"))
    cc = json.loads(cc_path.read_text(encoding="utf-8"))
    br = json.loads(br_path.read_text(encoding="utf-8"))

    np.testing.assert_allclose(GR4_BRIDGE_M_EMP6, np.array(br["M_emp6"], dtype=np.float64), rtol=0, atol=1e-15)
    r_tags = cc["R0000071"]["dng_tags"]
    np.testing.assert_allclose(GR4_DNG_COLOR_MATRIX_1, np.array(r_tags["50721"], dtype=np.float64).reshape(3, 3), rtol=0, atol=1e-15)
    np.testing.assert_allclose(GR4_DNG_COLOR_MATRIX_2, np.array(r_tags["50722"], dtype=np.float64).reshape(3, 3), rtol=0, atol=1e-15)

    g = cc["R0018097"]
    raw_x = np.array(g["raw_means"], dtype=np.float64)
    nx = raw_x[18:22].mean(axis=0)
    shade = np.array(br["shade_q_24"], dtype=np.float64)
    xrite_gray_l = np.array([95.19, 81.29, 66.89, 50.76], dtype=np.float64)
    expo = float((((xrite_gray_l + 16.0) / 116.0) ** 3).mean())
    x_wb = (raw_x / nx) * expo * shade[:, None]  # 白平衡且去暗角后的 24 块线性相机 RGB

    # 用真实 R0018097 的 DNG 标签构造合成 DNG，直接通过 Studio 的 scene_colour(gr4_bridge=True, unit="qlaunch") 走完完整路径
    g_tags = g["dng_tags"]
    nx_norm = tuple(float(v) for v in (nx / nx[1]))
    dng_bytes = build_dng(
        bayer_scene(8, 8, np.full((8, 8, 3), 0.5, dtype=np.float32)),
        bps=16,
        neutral=nx_norm,
        root_extra=[
            (50721, "SRATIONAL", [float(v) for v in g_tags["50721"]]),
            (50722, "SRATIONAL", [float(v) for v in g_tags["50722"]]),
            (50778, "SHORT", [int(g_tags["50778"][0])]),
            (50779, "SHORT", [int(g_tags["50779"][0])]),
        ],
    )
    dng = open_dng(dng_bytes)
    try:
        col = scene_colour(dng, gr4_bridge=True, unit="qlaunch")
    finally:
        dng.release()

    # 反推出与 x_wb 等价的输入码值（x_wb 对应的场景 XYZ = x_wb @ W_b.T，去掉 ANCHOR 缩放后逐式对齐）
    xyz_24 = x_wb @ col.matrix.T
    leica = "artifacts/downloads/leica-luts/20261023-official/"
    legacy = leica + "pm-14626-Leica-Look-Up-Tables--Legacy-/Leica SL2-S - Leica Look Up Tables (LUT)/"
    vlog = "artifacts/downloads/v-log-alchemy-e51ba9a2/Luts/"
    luts = {
        "classic": (legacy + "Classic/Classic_Rec709.cube", "llog", "gamma24"),
        "natural": (legacy + "Natural/Natural_Rec709.cube", "llog", "gamma24"),
        "pure": (leica + "pm-28364-Leica-Pure/Leica Pure/Leica_Pure_Rec2020_LLog_to_Rec709_Gamma24_65.cube", "llog", "gamma24"),
        "cine": (leica + "pm-28363-Leica-Cine/Leica Cine/Leica_Cine_Rec2020_LLog_to_Rec709_Gamma24_65_.cube", "llog", "gamma24"),
        "reala": (vlog + "Fujifilm/FLog2C_to_REALA-ACE_VLog.cube", "vlog", "srgb"),
        "velvia": (vlog + "Fujifilm/FLog2C_to_Velvia_VLog.cube", "vlog", "srgb"),
        "arri": (vlog + "Arri/ARRI_LogC2Video_Classic709_VLog.cube", "vlog", "srgb"),
    }
    checked = 0
    for key, (rel, inp, outp) in luts.items():
        lp = parent / rel
        if not lp.is_file():
            continue
        got_rgb = Target(Cube.read(lp), inp, outp).render(None, xyz_24)
        ref_rgb = np.array(ab["luts"][key]["rgb"]["B_train"], dtype=np.float64)
        # lut_cc24_ab.json 中 rgb.B_train 保留两位小数，四舍五入后应逐块精确 0.00 一致
        np.testing.assert_allclose(np.round(got_rgb, 2), ref_rgb, rtol=0, atol=1e-9, err_msg=f"LUT {key} mismatch vs B_train")
        checked += 1
    assert checked == len(luts)


# ---- 3. Leica Classic / Natural L-Log 导入识别与提示 -----------------------------


@pytest.mark.parametrize(
    ("filename", "title"),
    (
        ("Classic_Rec709.cube", "Software Leica Camera LUT Film V6.3 Rec709 Gamma 2.4"),
        ("Natural_Rec709.cube", "Software Leica Camera LUT Modern V6.2 Rec709 Gamma 2.4"),
        ("Classic_Rec2020.cube", "Software Leica Camera LUT Film V6.3 Rec2020 Gamma 2.4"),
        ("Natural_Rec2020.cube", "Software Leica Camera LUT Modern V6.2 Rec2020 Gamma 2.4"),
    ),
)
def test_leica_classic_natural_llog_identification_three_ends(tmp_path: Path, filename: str, title: str) -> None:
    """Leica SL2-S Legacy LUT（Classic / Natural）在 Python、Rust CLI 与 Mobile TS 三端均识别为 L-Log + Gamma 2.4。"""
    # 使用非恒等灰轴（与真实 Leica Legacy LUT 相同，content_kind 为 None 或 log）
    raw = cube_bytes(lambda x: np.clip(x**0.65 * 0.9 + 0.08, 0.0, 1.0), title=title, size=5)
    cube = Cube.parse(raw.decode())
    py_res = identify(cube, filename)
    py_choice = input_choice({**py_res, "filename": filename, "title": cube.title, "comments": cube.comments})

    assert py_res["identification_version"] == IDENTIFICATION_VERSION == 3
    assert py_res["input_space"] == "llog"
    assert py_res["input_space_state"] == "guessed"
    assert py_res["output_space"] == "gamma24"
    assert py_res["output_space_state"] == "guessed"
    assert py_res["guess_reason"] == LEICA_LLOG_REASON
    assert py_choice["default_input_space"] == "llog"
    assert py_choice["default_input_source"] == "guessed"
    assert "L-Log / Rec.2020 输入，Gamma 2.4 输出" in py_choice["default_input_note"]
    assert guess_space(filename, title) == ("llog", LEICA_LLOG_REASON)

    # Rust CLI 对拍
    if shutil.which("node") is not None:
        script = (
            "import assert from 'node:assert/strict';"
            "import { computeInputChoice, guessSpace } from './mobile/src/lib/lut.ts';"
            f"const title = {json.dumps(title)};"
            f"const filename = {json.dumps(filename)};"
            "const g = guessSpace(filename, title);"
            f"assert.deepEqual(g, ['llog', {json.dumps(LEICA_LLOG_REASON)}]);"
            "const ch = computeInputChoice({"
            "  input_space: 'llog', input_space_state: 'guessed', input_space_manual: false,"
            "  filename, title, comments: [], space_evidence: {}"
            "});"
            f"assert.equal(ch.default_input_space, {json.dumps(py_choice['default_input_space'])});"
            f"assert.equal(ch.default_input_source, {json.dumps(py_choice['default_input_source'])});"
            f"assert.equal(ch.default_input_note, {json.dumps(py_choice['default_input_note'])});"
        )
        proc = subprocess.run(["node", "--experimental-strip-types", "-e", script], cwd=REPO, capture_output=True, text=True, check=False)
        assert proc.returncode == 0, proc.stdout + proc.stderr

    # Rust CLI & WASM 对拍
    require_cli()
    cube_path = tmp_path / filename
    cube_path.write_bytes(raw)
    code, payload = run_json(["lut-identify", "--cube", str(cube_path), "--name", filename])
    assert code == 0, payload
    assert payload["identification_version"] == 3
    assert payload["input_space"] == py_res["input_space"]
    assert payload["input_space_state"] == py_res["input_space_state"]
    assert payload["output_space"] == py_res["output_space"]
    assert payload["output_space_state"] == py_res["output_space_state"]
    assert payload["guess_reason"] == py_res["guess_reason"]
    assert payload["default_input_space"] == py_choice["default_input_space"]
    assert payload["default_input_source"] == py_choice["default_input_source"]
    assert payload["default_input_note"] == py_choice["default_input_note"]


def test_leica_identification_guards_display_conflict_and_upgrades_legacy_v2_records(tmp_path: Path) -> None:
    title = "Software Leica Camera LUT Film V6.3 Rec709 Gamma 2.4"

    # 1) 灰轴明显是显示域恒等曲线的假 Leica LUT 必须仍判冲突，不强行猜 L-Log
    disp_cube = Cube.parse(cube_bytes(lambda x: x, title=title, size=5).decode())
    disp_res = identify(disp_cube, "Classic_Rec709.cube")
    assert disp_res["input_space"] is None and disp_res["input_space_state"] == "conflict"
    assert disp_res["output_space"] == "gamma24"

    # 2) 显式输入声明仍优先于 Leica 标题
    decl_cube = Cube.parse(cube_bytes(lambda x: x, title=title, comments="# Input: V-Log\n", size=5).decode())
    assert identify(decl_cube, "Classic_Rec709.cube")["input_space"] == "vlog"

    # 3) Leica Spectra（#LUMIXPHOTOSTYLE STD）不受影响，仍要求手选
    spectra = Cube.parse(cube_bytes(lambda x: 1 - x, title="Leica Spectra by Author", comments="#LUMIXPHOTOSTYLE STD\n", size=5).decode())
    spec_res = identify(spectra, "Leica Spectra.cube")
    assert spec_res["input_space"] is None and spec_res["input_space_state"] == "unknown"

    # 4) 旧 v2 库中未手选的 Classic_Rec709.cube 重新打开时自动迁移到 v3 (llog / gamma24)；已手选条目保持不动
    raw_auto = cube_bytes(lambda x: np.clip(x**0.65 * 0.9 + 0.08, 0.0, 1.0), title=title, size=5)
    raw_manual = cube_bytes(lambda x: np.clip(x**0.70 * 0.85 + 0.06, 0.0, 1.0), title=title, size=5)
    home = tmp_path / "home"
    lib = LutLibrary(home)
    auto_item = lib.add(raw_auto, "Classic_Rec709.cube")
    manual_item = lib.add(raw_manual, "Classic_Rec709_manual.cube")

    path = home / "luts/library.json"
    doc = json.loads(path.read_text(encoding="utf-8"))
    for cid, manual in ((auto_item["cube_id"], False), (manual_item["cube_id"], True)):
        doc["items"][cid]["identification_version"] = 2
        doc["items"][cid]["input_space"] = "srgb" if manual else None
        doc["items"][cid]["input_space_state"] = "known" if manual else "conflict"
        doc["items"][cid]["input_space_manual"] = manual
        doc["items"][cid]["output_space"] = "srgb"
        doc["items"][cid]["output_space_state"] = "conflict"
    path.write_text(json.dumps(doc), encoding="utf-8")

    reloaded = LutLibrary(home)
    got_auto = reloaded.get(auto_item["cube_id"])
    got_manual = reloaded.get(manual_item["cube_id"])
    assert (got_auto["identification_version"], got_auto["input_space"], got_auto["output_space"]) == (3, "llog", "gamma24")
    assert (got_manual["identification_version"], got_manual["input_space"], got_manual["output_space"]) == (2, "srgb", "srgb")


def test_rust_export_source_matches_python_with_gr4_bridge_and_4095_cap(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Rust `gxr-export` (`source-color-image`) 与桌面 Python 在 28mm 桥接开关 + 4095 封顶下逐像素一致。"""
    require_cli()
    neutral = (0.45, 1.0, 0.55)
    img = np.zeros((24, 32, 3), dtype=np.float32)
    img[:12, :, :] = 1.0  # 过曝高光区（白平衡后 > 4095）
    img[12:, :, :] = (0.25, 0.45, 0.70)
    dng_path = tmp_path / "R9000128.DNG"
    dng_path.write_bytes(
        build_dng(
            bayer_scene(24, 32, img, white=4095),
            bps=16,
            white=4095,
            neutral=neutral,
            root_extra=[
                (50721, "SRATIONAL", _TEST_CM1),
                (50722, "SRATIONAL", _TEST_CM2),
                (50778, "SHORT", [17]),
                (50779, "SHORT", [21]),
            ],
        )
    )
    home = xs.make_home(tmp_path / "home", None)
    cube_text = cube_bytes(lambda x: np.clip(x * 0.9 + 0.04, 0.0, 1.0), title="bridge-parity", size=5).decode()
    lut = xr.Lut(tmp_path, cube_text, {"input_space": "vlog", "output_space": "srgb"}, lut_id="a" * 64)

    for tag, lens, expect_diff in (("28", "GR LENS A12 28mm F2.5", True), ("50", "GR LENS A12 50mm F2.5 MACRO", False)):
        shot = xs.shot_for(dng_path, None, lens=lens, iso=200)
        d_off = tmp_path / f"{tag}-off"
        d_on = tmp_path / f"{tag}-on"
        d_off.mkdir()
        d_on.mkdir()
        _poff, _roff, py_off, rs_off = xr.color_case(
            home, d_off, shot, EditState(lut=lut.id, lut_gr4_bridge=False), "auto", lut=lut, monkeypatch=monkeypatch
        )
        _pon, _ron, py_on, rs_on = xr.color_case(
            home, d_on, shot, EditState(lut=lut.id, lut_gr4_bridge=True), "auto", lut=lut, monkeypatch=monkeypatch
        )
        assert py_off is not None and rs_off is not None
        assert py_on is not None and rs_on is not None
        np.testing.assert_array_equal(rs_off, py_off)
        np.testing.assert_array_equal(rs_on, py_on)
        if expect_diff:
            assert not np.array_equal(py_on, py_off)
        else:
            np.testing.assert_array_equal(py_on, py_off)


def test_real_leica_legacy_cubes_identify_as_llog_gamma24() -> None:
    """本机存在官方 Leica SL2-S Legacy LUT 时，4 份 Classic / Natural 均识别为 L-Log + Gamma 2.4。"""
    parent = samples.sample_parent()
    base = (
        parent
        / "artifacts/downloads/leica-luts/20261023-official/pm-14626-Leica-Look-Up-Tables--Legacy-/Leica SL2-S - Leica Look Up Tables (LUT)"
    )
    files = (
        base / "Classic/Classic_Rec709.cube",
        base / "Classic/Classic_Rec2020.cube",
        base / "Natural/Natural_Rec709.cube",
        base / "Natural/Natural_Rec2020.cube",
    )
    if not all(p.is_file() for p in files):
        samples.missing("官方 Leica SL2-S Legacy LUT 不在本机")
    for path in files:
        cube = Cube.read(path)
        res = identify(cube, path.name)
        ch = input_choice({**res, "filename": path.name, "title": cube.title, "comments": cube.comments})
        assert (res["input_space"], res["input_space_state"]) == ("llog", "guessed"), path.name
        assert (res["output_space"], res["output_space_state"]) == ("gamma24", "guessed"), path.name
        assert ch["default_input_space"] == "llog" and ch["default_input_source"] == "guessed"
        assert "L-Log / Rec.2020 输入，Gamma 2.4 输出" in ch["default_input_note"]


def test_gr4_bridge_ui_copy_is_honest_experimental_never_claims_more_accurate() -> None:
    """界面文案必须诚实标注「试验」与「更接近 GR IV」，不能写「更准确」。"""
    for rel in ("web/assets/lut_library.js", "web/assets/lut.js"):
        text = (REPO / rel).read_text(encoding="utf-8")
        assert "GR IV 实测校正（试验）" in text
        assert "更接近 GR IV" in text
        assert "更准确" not in text
