"""UX #8 出片样式（Export Presets，安全导出层覆盖版）真实浏览器端到端验收测试（browser_serial）。

覆盖电脑（1407×882）与手机竖屏（390×844）：
1. 预设 A（小红书 · 3:4 · 白边）就绪后不改照片切到预设 B（朋友圈 · 原比例 · 无边框）：
   立刻失效旧就绪条，再点导出真正按预设 B 生成（验证两份 JPEG 宽高比、角像素白边与 SHA-256 截然不同）。
2. 手动裁剪横图（16:9）后按「小红书 · 3:4 · 白边」导出：
   photo.crop 保持 100% 不变，成品为 3:4 白边且像素内容不同于未裁剪版本。
3. 保存自定义出片样式（含边框与日期戳）、刷新页面持久化、重命名、删除当前激活样式自动回退「按照片当前设置」。
4. 网格多选 2 张不同裁剪、不同 EXIF DateTimeOriginal 的照片批量导出：
   顶部显示「共 2 张 · 样式：<name>」，ZIP 内两张成片均应用预设且各自保留原裁剪与原 EXIF 拍摄时间。
5. 手机端主按钮「存到相册」保持不拆分 >=44pt、无隐藏重复 [data-act]，在导出选项顶部选/管预设，激活时显示紧凑舞台胶囊。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from gxr_studio.meta import read_jpeg_meta
from support.export_pipeline_cases import check
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_ux_export_presets_browser.mjs"


def _make_exif_jpeg(
    path: Path,
    w: int,
    h: int,
    left_rgb: tuple[int, int, int],
    right_rgb: tuple[int, int, int],
    dt_str: str,
    dt_utc: datetime,
) -> None:
    """生成带真实 EXIF DateTimeOriginal 的深色横图（角像素远低于白色，便于严格区分白边与无边框）。"""
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    ys, xs = np.mgrid[0:h, 0:w]
    half = w // 2
    for ch in range(3):
        grad_x = (24.0 * xs / w).astype(np.int16)
        grad_y = (24.0 * ys / h).astype(np.int16)
        left_val = np.clip(left_rgb[ch] + grad_x[:, :half] + grad_y[:, :half], 0, 140).astype(np.uint8)
        right_val = np.clip(right_rgb[ch] + grad_x[:, half:] + grad_y[:, half:], 0, 140).astype(np.uint8)
        rgb[:, :half, ch] = left_val
        rgb[:, half:, ch] = right_val

    exif = Image.Exif()
    exif[271] = "RICOH"  # Make
    exif[272] = "GXR"  # Model
    exif[306] = dt_str  # DateTime
    exif_ifd = exif.get_ifd(0x8769)
    exif_ifd[36867] = dt_str  # DateTimeOriginal
    exif_ifd[36868] = dt_str  # DateTimeDigitized

    Image.fromarray(rgb).save(path, format="JPEG", quality=92, exif=exif.tobytes())
    ts = dt_utc.timestamp()
    os.utime(path, (ts, ts))


def _jpeg_facts(path: Path) -> dict[str, Any]:
    raw = path.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    with Image.open(path) as im:
        w, h = im.size
        arr = np.asarray(im.convert("RGB"))
    # 取四个角落 8×8 平均亮度，用于区分白边画廊（~255）与无边框深色原图（<150）
    corners = np.concatenate(
        [
            arr[:8, :8].reshape(-1, 3),
            arr[:8, -8:].reshape(-1, 3),
            arr[-8:, :8].reshape(-1, 3),
            arr[-8:, -8:].reshape(-1, 3),
        ],
        axis=0,
    )
    corner_min = float(corners.min())
    corner_mean = float(corners.mean())
    meta = read_jpeg_meta(path)
    return {
        "w": w,
        "h": h,
        "ratio": w / h,
        "longEdge": max(w, h),
        "cornerMin": corner_min,
        "cornerMean": corner_mean,
        "sha": sha,
        "taken": meta.taken.strftime("%Y:%m:%d %H:%M:%S") if meta.taken is not None else None,
    }


def _check_xhs_gallery(facts: dict[str, Any], label: str) -> None:
    check(facts["w"] < facts["h"], f"{label}: 3:4 gallery should be portrait: {facts}")
    check(abs(facts["ratio"] - 0.75) <= 0.02, f"{label}: 3:4 aspect ratio: {facts}")
    check(facts["longEdge"] == 2048, f"{label}: 2048px long edge: {facts}")
    check(facts["cornerMean"] >= 240.0 and facts["cornerMin"] >= 225.0, f"{label}: white gallery corners: {facts}")


def _check_moments_borderless(facts: dict[str, Any], label: str) -> None:
    check(facts["w"] > facts["h"], f"{label}: original 3:2 should stay landscape: {facts}")
    check(abs(facts["ratio"] - 1.5) <= 0.02, f"{label}: 3:2 aspect ratio: {facts}")
    check(facts["longEdge"] == 2048, f"{label}: 2048px long edge: {facts}")
    check(facts["cornerMean"] <= 160.0, f"{label}: borderless dark corners: {facts}")


def test_mobile_ux_export_presets_end_to_end(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    photos_dir = tmp_path / "photos"
    photos_dir.mkdir()
    out_dir = tmp_path / "exports"
    out_dir.mkdir()

    dt1 = datetime(2026, 3, 11, 10, 20, 30, tzinfo=UTC)
    dt2 = datetime(2026, 9, 24, 16, 45, 10, tzinfo=UTC)
    p1 = photos_dir / "R9998001.JPG"
    p2 = photos_dir / "R9998002.JPG"
    _make_exif_jpeg(p1, 2400, 1600, (95, 25, 35), (25, 40, 100), "2026:03:11 10:20:30", dt1)
    _make_exif_jpeg(p2, 2400, 1600, (25, 90, 45), (55, 30, 95), "2026:09:24 16:45:10", dt2)

    check(read_jpeg_meta(p1).taken is not None, "synthetic P1 carries readable EXIF DateTimeOriginal")
    check(read_jpeg_meta(p2).taken is not None, "synthetic P2 carries readable EXIF DateTimeOriginal")
    check(read_jpeg_meta(p1).taken != read_jpeg_meta(p2).taken, "synthetic P1/P2 have distinct EXIF timestamps")

    report_path = tmp_path / "ux-export-presets-report.json"
    manifest = {
        "files": [str(p1), str(p2)],
        "stems": ["R9998001", "R9998002"],
        "count": 2,
        "pack": None,
        "hasDat": False,
        "outDir": str(out_dir),
        "out": str(report_path),
    }
    manifest_path = tmp_path / "ux-export-presets-manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    result = _drive(DRIVER, manifest_path, tmp_path, "", timeout=900)
    if result.returncode != 0 or not report_path.is_file():
        err = json.loads(report_path.read_text(encoding="utf-8")).get("error") if report_path.is_file() else None
        pytest.fail(
            f"ux export presets driver failed: {err}\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}",
            pytrace=False,
        )

    report: dict[str, Any] = json.loads(report_path.read_text(encoding="utf-8"))
    check(report.get("error") is None, f"driver error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")

    # ---------- 1. Computer (1407×882) ----------
    pc = report["surfaces"]["computer"]
    dui = pc["defaultUi"]
    check(dui["layout"] == "ipad-landscape", f"computer layout: {dui}")
    check(dui["saveText"] == "导出", f"default export label: {dui}")
    check(
        dui["togglePresent"] is True
        and dui["toggleW"] >= 43.5
        and dui["toggleH"] >= 43.5
        and dui["toggleAriaLabel"] == "切换出片样式"
        and dui["toggleHasPopup"] == "menu"
        and dui["toggleExpanded"] == "false"
        and dui["stagePillCount"] == 0,
        f"computer split toggle & aria: {dui}",
    )

    pop = pc["popover"]
    check(
        pop is not None
        and pop["popoverAttr"] == "auto"
        and pop["role"] == "menu"
        and pop["expanded"] == "true"
        and pop["aboveTrigger"] is True
        and pop["insideViewport"] is True
        and pop["itemCount"] >= 4,
        f"computer popover geometry and semantics: {pop}",
    )
    check(
        pc["escCheck"] == {"menuGone": True, "stillInEditor": True, "expandedAfter": "false"},
        f"computer popover Esc closes only popover: {pc['escCheck']}",
    )
    check(pc["secondClickClosed"] is True, "clicking split toggle a second time closes popover cleanly")

    # Case 1: Preset A ready -> switch to Preset B without editing -> stale ready invalidated -> B exported
    check(pc["indicatorA"] == "小红书 · 3:4 · 白边", f"active indicator A: {pc['indicatorA']!r}")
    sw = pc["staleSwitch"]
    check(
        sw["revBeforeSwitch"] == sw["revAfterSwitch"]
        and sw["dockBeforeSwitch"] == "ready"
        and sw["dockGoneAfterSwitch"] is True
        and sw["saveNotReadyAfterSwitch"] is True,
        f"switching preset invalidates stale ready bar without photo edit: {sw}",
    )
    facts_a = _jpeg_facts(out_dir / sw["fileA"])
    facts_b = _jpeg_facts(out_dir / sw["fileB"])
    _check_xhs_gallery(facts_a, "computer Preset A")
    _check_moments_borderless(facts_b, "computer Preset B")
    check(facts_a["sha"] != facts_b["sha"], "Preset A and Preset B produce different bytes")

    # Case 2: Cropped landscape photo + XHS 3:4 gallery preserves photo.crop and reflects cropped framing
    cr = pc["croppedExport"]
    check(cr["cropBefore"] is not None and cr["cropBefore"] == cr["cropAfter"], f"crop untouched by preset export: {cr}")
    facts_crop = _jpeg_facts(out_dir / cr["file"])
    _check_xhs_gallery(facts_crop, "computer cropped XHS")
    check(facts_crop["sha"] != facts_a["sha"], "cropped XHS output differs from uncropped XHS output")

    # Case 3: Custom preset save -> reload persistence -> rename -> delete active fallback
    cl = pc["customLifecycle"]
    check(
        cl["createdIndicator"] == "我的日期白边"
        and cl["hasStoredPresets"] is True
        and cl["indicatorAfterReload"] == "我的日期白边"
        and cl["indicatorAfterRename"] == "旅行归档",
        f"custom preset create/reload/rename: {cl}",
    )

    # Case 4: Grid multi-select batch export preserves individual crops and distinct EXIF dates
    be = pc["batchExport"]
    check(be["batchSummary"] == "共 2 张 · 样式：旅行归档", f"batch summary: {be['batchSummary']!r}")
    check(be["p1CropBefore"] == be["p1CropAfter"] and be["p1CropBefore"]["preset"] == "16:9", f"batch P1 crop untouched: {be}")
    check(be["p2CropBefore"] == be["p2CropAfter"] and be["p2CropBefore"]["preset"] == "1:1", f"batch P2 crop untouched: {be}")

    zip_path = out_dir / be["zipFile"]
    check(zip_path.is_file() and zip_path.suffix.lower() == ".zip", f"batch exported ZIP: {zip_path.name}")
    unzip_dir = tmp_path / "unzipped"
    unzip_dir.mkdir()
    with zipfile.ZipFile(zip_path) as zf:
        names = sorted(zf.namelist())
        check(len(names) == 2, f"ZIP contains both photos: {names}")
        for name in names:
            (unzip_dir / name).write_bytes(zf.read(name))

    batch_facts = {name: _jpeg_facts(unzip_dir / name) for name in names}
    f_p1 = next(v for k, v in batch_facts.items() if "R9998001" in k.upper())
    f_p2 = next(v for k, v in batch_facts.items() if "R9998002" in k.upper())
    check(f_p1["cornerMean"] >= 240.0 and f_p2["cornerMean"] >= 240.0, f"batch preset white gallery border applied to both: {batch_facts}")
    check(f_p1["taken"] == "2026:03:11 10:20:30", f"batch P1 keeps its own EXIF capture date: {f_p1}")
    check(f_p2["taken"] == "2026:09:24 16:45:10", f"batch P2 keeps its own EXIF capture date: {f_p2}")
    check(f_p1["sha"] != f_p2["sha"], "batch outputs are distinct photos with individual crops")

    # Delete active preset falls back to null (按照片当前设置)
    da = pc["afterDeleteActive"]
    check(
        da["activeStorage"] is None and da["saveText"] == "导出" and da["indicatorHidden"] is True,
        f"deleting active preset resets to default: {da}",
    )

    # ---------- 2. Phone (390×844) ----------
    ph = report["surfaces"]["phone"]
    pdui = ph["defaultUi"]
    check(
        pdui["layout"] == "phone-portrait"
        and pdui["saveText"] == "存到相册"
        and pdui["saveH"] >= 43.5
        and pdui["splitToggleCount"] == 0
        and pdui["stagePillCount"] == 0,
        f"phone default UI unsplit and clean: {pdui}",
    )
    pill = ph["activePill"]
    check(
        pill["present"] is True
        and "小红书 · 3:4 · 白边" in pill["text"]
        and pill["insideViewport"] is True
        and pill["pillDuringCrop"] == 0
        and pill["lockedTier"] == {"sizeOn": "medium", "qualOn": "high"}
        and pill["saveStillText"] == "存到相册"
        and pill["saveStillH"] >= 43.5
        and pill["splitToggleCount"] == 0,
        f"phone active preset stage pill & unsplit button: {pill}",
    )

    ph_a = _jpeg_facts(out_dir / ph["exports"]["fileA"])
    ph_b = _jpeg_facts(out_dir / ph["exports"]["fileB"])
    _check_xhs_gallery(ph_a, "phone Preset A")
    _check_moments_borderless(ph_b, "phone Preset B")
    check(ph_a["sha"] != ph_b["sha"], "phone Preset A and Preset B produce different bytes")

    cph = ph["customPhone"]
    check(
        "手机样式" in cph["pillAfterCreate"] and cph["pillGoneAfterDelete"] is True and cph["activeStorageAfterDelete"] is None,
        f"phone custom preset create & delete fallback: {cph}",
    )
