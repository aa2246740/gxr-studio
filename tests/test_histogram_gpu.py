"""显卡上的直方图和溢出提示，和 numpy 参考实现逐个核对（无头 Chrome + SwiftShader，和显卡一致性测试同一套）。

输入是无损 PNG（当"相机 JPG"传上显卡，颜色层原样通过），所以成片纹理的内容就是 PNG 的像素，参考值直接从 PNG 算。
页面还把成片纹理读回来发给测试：显卡数出的直方图必须等于"对读回的像素按规则数"，不依赖颜色链是否正确。
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

import histogram_support as ref
from gpu_support import run_engine

HARNESS = Path(__file__).parent / "support" / "histogram_harness.mjs"


def _big() -> np.ndarray:
    big = ref.noise(800, 1000, seed=3)
    big[:200, :250] = 0
    big[600:, 700:] = 255
    return big


IMAGES = {
    "ramp": ref.ramp(),
    "noise": ref.noise(),
    "blocks": ref.clipping_blocks(),
    "big": _big(),  # 80 万像素：取样间隔 2
    "odd": ref.noise(777, 1001, seed=11),
}
# id → (图, 归一化矩形, 最多取样点数, 溢出提示 (暗部, 高光) 与读回的显示尺寸)
CASES: dict[str, tuple[str, tuple[float, float, float, float] | None, int | None]] = {
    "ramp": ("ramp", None, None),
    "noise": ("noise", None, None),
    "blocks": ("blocks", None, None),
    "big_stride2": ("big", None, None),
    "odd": ("odd", None, None),
    "noise_region": ("noise", (0.1, 0.2, 0.5, 0.4), None),
    "big_region": ("big", (0.25, 0.25, 0.5, 0.5), None),
    "blocks_corner": ("blocks", (0.0, 0.0, 0.25, 0.3), None),
    "big_stride7": ("big", None, 20000),
    "noise_out_of_range": ("noise", (0.9, 0.9, 0.5, 0.5), None),
}
OVERLAYS = {
    "overlay_both": ("blocks", {"shadow": True, "highlight": True}),
    "overlay_shadow": ("blocks", {"shadow": True, "highlight": False}),
    "overlay_highlight": ("blocks", {"shadow": False, "highlight": True}),
    "overlay_none": ("blocks", {"shadow": False, "highlight": False}),
}


PARADE_CASES = ("ramp", "blocks", "big_stride2", "noise_region", "blocks_corner")


@pytest.fixture(scope="module")
def gpu(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("histgpu")
    files = {f"/{k}.png": ref.png(v) for k, v in IMAGES.items()}
    cases = []
    for cid, (image, region, max_samples) in CASES.items():
        case: dict[str, object] = {"id": cid, "image": f"/{image}.png", "region": list(region) if region else None, "maxSamples": max_samples}
        if max_samples is None:
            case["drawScope"] = [256, 88]
        if cid in PARADE_CASES:
            case["drawParade"] = [256, 176]
        cases.append(case)
    for cid, (image, overlay) in OVERLAYS.items():
        h, w = IMAGES[image].shape[:2]
        cases.append({"id": cid, "image": f"/{image}.png", "overlay": overlay, "present": [w, h]})
    out, summary = run_engine(tmp, files, cases, harness=HARNESS)
    return out, summary


@pytest.mark.parametrize("cid", list(CASES))
def test_gpu_histogram_matches_numpy(gpu, cid):
    out, summary = gpu
    image, region, max_samples = CASES[cid]
    src = IMAGES[image]
    # 页面读回的成片纹理就是 PNG 的像素（颜色层原样通过）
    np.testing.assert_array_equal(out[cid], src, err_msg="成片纹理不是原图")
    got = summary["hist"][cid]
    rect = ref.pixel_rect(src.shape[1], src.shape[0], region)
    want = ref.reference(src, rect, None, max_samples or ref.MAX_SAMPLES)
    assert tuple(got["rect"]) == want["rect"], cid
    assert got["stride"] == want["stride"], cid
    assert got["samples"] == want["samples"], cid
    np.testing.assert_array_equal(np.asarray(got["counts"]), want["counts"], err_msg=cid)


def test_gpu_histogram_skips_instead_of_queueing(gpu):
    """两次同时来：一次数完，另一次直接返回 null（跳过，不排队）；数完的那次和单独数的一致。"""
    _out, summary = gpu
    for cid in CASES:
        h = summary["hist"][cid]
        assert h["skipped"] is True, cid
        assert h["again"] == h["counts"], cid


@pytest.mark.parametrize("cid", list(OVERLAYS))
def test_gpu_overlay_matches_numpy(gpu, cid):
    out, _summary = gpu
    image, overlay = OVERLAYS[cid]
    src = IMAGES[image]
    want = ref.overlay(src, shadow=overlay["shadow"], highlight=overlay["highlight"])
    got = out[f"{cid}.present"]
    assert got.shape == want.shape
    np.testing.assert_array_equal(got, want, err_msg=cid)
    # 提示确实画出来了（不是两边都没动）
    assert (got != src).any(axis=2).sum() == (want != src).any(axis=2).sum()
    if overlay["shadow"] or overlay["highlight"]:
        assert (got != src).any()
    else:
        np.testing.assert_array_equal(got, src)


@pytest.mark.parametrize("cid", [k for k, v in CASES.items() if v[2] is None])
def test_gpu_zero_readback_meta_and_draw_match_numpy(gpu, cid):
    """零读回通道 hist_reduce + hist_draw 的 48 B 元数据与直绘像素应和 numpy 规则一致。"""
    out, summary = gpu
    image, region, _max_samples = CASES[cid]
    src = IMAGES[image]
    rect = ref.pixel_rect(src.shape[1], src.shape[0], region)
    want = ref.reference(src, rect, None, ref.MAX_SAMPLES)
    meta = summary["hist"][cid]["scopeMeta"]
    assert meta is not None, cid
    assert tuple(meta["rect"]) == want["rect"], cid
    assert meta["stride"] == want["stride"], cid
    assert meta["samples"] == want["samples"], cid
    assert meta["crushed"] == int(want["counts"][1024]), cid
    assert meta["blown"] == int(want["counts"][1025]), cid
    want_sh = float(want["counts"][1024]) / want["samples"]
    want_hi = float(want["counts"][1025]) / want["samples"]
    assert meta["shadowWarn"] is (want_sh >= 0.005), cid
    assert meta["highlightWarn"] is (want_hi >= 0.005), cid
    assert abs(meta["shadowShare"] - want_sh) < 1e-5, cid
    assert abs(meta["highlightShare"] - want_hi) < 1e-5, cid
    y_bins = want["counts"][768:1024].astype(np.float64)
    want_mean = float((np.arange(256, dtype=np.float64) * y_bins).sum() / want["samples"])
    assert abs(meta["mean"] - want_mean) < 1e-3, (cid, meta["mean"], want_mean)
    drawn = out[f"{cid}.draw"]
    assert drawn.shape == (88, 256, 3), cid
    # 确认直方图确实在画布上绘出了非背景颜色（曲线与参考线）
    bg = np.array([0x16, 0x16, 0x16], dtype=np.uint8)
    non_bg = int((drawn != bg).any(axis=2).sum())
    assert non_bg > 500, (cid, non_bg)
    if meta["shadowWarn"]:
        assert int(drawn[:, 0, 2].max()) > int(drawn[:, 0, 0].max()), (cid, "shadow edge indicator missing")
    if meta["highlightWarn"]:
        assert int(drawn[:, -1, 0].max()) > int(drawn[:, -1, 2].max()), (cid, "highlight edge indicator missing")


@pytest.mark.parametrize("cid", PARADE_CASES)
def test_gpu_parade_waveform_draw(gpu, cid):
    """RGB 分量图与 Rec.709 亮度波形：三色通道分栏正确、波形非空，裁剪区域也能铺满全宽。"""
    out, _summary = gpu
    img = out[f"{cid}.parade"]
    assert img.shape == (176, 256, 3), cid
    # padX=4, padY=4, gap=6, halfH=81 -> 上半 y=[4,85), 下半 y=[91,172); 三栏 x=[4,84), [88,168), [172,252)
    r_panel = img[4:85, 5:83, :]
    g_panel = img[4:85, 89:167, :]
    b_panel = img[4:85, 173:251, :]
    bot = img[91:172, 5:251, :]
    # 阈值 70 高于面板底色 (16) 与 0%/100% 刻度线 (~49)，仅选中真实荧光迹线像素
    for ch, panel, name in ((0, r_panel, "R"), (1, g_panel, "G"), (2, b_panel, "B")):
        lit = panel[panel.max(axis=2) > 70].astype(np.float32)
        assert len(lit) >= 50, (cid, name, len(lit))
        others = [i for i in range(3) if i != ch]
        assert lit[:, ch].mean() > lit[:, others[0]].mean() + 15.0 and lit[:, ch].mean() > lit[:, others[1]].mean() + 15.0, (cid, name)
    # 亮度波形下半区应有明显荧光迹线，且左右两半均铺开（验证裁剪区域含 nx<256 时的横向归一化）
    bot_lit = bot.max(axis=2) > 70
    mid = bot_lit.shape[1] // 2
    assert int(bot_lit[:, :mid].sum()) >= 80 and int(bot_lit[:, mid:].sum()) >= 80, (cid, int(bot_lit.sum()))
    if cid == "ramp":
        # ramp 的 R 从左 0 升到右 255（左半质心 y 更大），G 从左 255 降到右 0（右半质心 y 更大）
        def mean_y(mask: np.ndarray) -> float:
            ys, _ = np.nonzero(mask)
            return float(ys.mean())

        r_lit = r_panel.max(axis=2) > 70
        g_lit = g_panel.max(axis=2) > 70
        # 阈值 140 仅取亮度波形主荧光迹线，避开 0.22 权重的对称 RGB 淡底色
        bot_luma = bot.mean(axis=2) > 140
        rm = r_lit.shape[1] // 2
        gm = g_lit.shape[1] // 2
        assert mean_y(r_lit[:, :rm]) > mean_y(r_lit[:, rm:]) + 25.0, "ramp 红栏应从左下升到右上"
        assert mean_y(g_lit[:, gm:]) > mean_y(g_lit[:, :gm]) + 25.0, "ramp 绿栏应从左上降到右下"
        assert mean_y(bot_luma[:, mid:]) > mean_y(bot_luma[:, :mid]) + 15.0, "ramp Rec.709 亮度波形应整体由左上向右下倾斜"
