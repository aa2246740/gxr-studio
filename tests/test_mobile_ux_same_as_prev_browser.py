"""UX #5「同上一张」一键沿用 + 电脑 ⌘C/⌘V + 电脑舞台右键上下文菜单真实浏览器验收测试（browser_serial）。

覆盖手机竖屏（390×844）与电脑（1407×882）：
1. 手机：同组未编辑第二张出现「同上一张」芯片（非 .rc、无重复 DOM、>=44pt）；点击沿用配方和调整（排除裁剪），
   严格记录 1 条撤销栈并显示「已沿用上一张的… · 撤销」；点击「撤销」还原各字段且 rev 单调递增；
   已编辑后芯片隐藏；跨时间分组首张不出现「同上一张」；触屏右键不弹电脑上下文菜单。
2. 电脑：未编辑时 ⌘C / ⌘V 给出礼貌提示；编辑第一张后 ⌘C 复制、同源 ⌘V 礼貌无操作、第二张 ⌘V 原地粘贴并只记 1 步撤销，
   且浮动提示条不阻断立刻 ⌘Z 撤销；舞台右键弹出原生 popover="auto" 菜单并在视口边缘夹紧；
   完整验证 6 个菜单项、键盘方向键跳过禁用项、Esc 仅关菜单不退编辑器，以及「看原图」自动释放不卡住。
"""

from __future__ import annotations

import json
import os
import re
import shutil
from datetime import timedelta
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from support.export_pipeline_cases import check
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_ux_same_as_prev_browser.mjs"
DATE_RE = re.compile(rb"\d{4}:\d\d:\d\d \d\d:\d\d:\d\d")


def _synth_photo(path: Path, w: int, h: int, tint: tuple[int, int, int], mtime: int) -> None:
    ys, xs = np.mgrid[0:h, 0:w]
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    rgb[..., 0] = np.clip(tint[0] + (150 * xs / w), 0, 255).astype(np.uint8)
    rgb[..., 1] = np.clip(tint[1] + (150 * ys / h), 0, 255).astype(np.uint8)
    rgb[..., 2] = np.clip(tint[2] + 55 * (((xs // 200) + (ys // 200)) % 2), 0, 255).astype(np.uint8)
    Image.fromarray(rgb).save(path, quality=88)
    os.utime(path, (mtime, mtime))


def _shift_copy(src: Path, dst: Path, old_date: bytes, new_date: bytes) -> None:
    data = src.read_bytes()
    check(old_date in data and len(DATE_RE.findall(new_date)) == 1, f"date bytes present in {src.name}")
    dst.write_bytes(data.replace(old_date, new_date))


def _build_fixture(tmp_path: Path) -> dict[str, Any]:
    folder = tmp_path / "photos"
    folder.mkdir(exist_ok=True)
    try:
        from gxr_studio.camdata import calib_export, store
        from gxr_studio.meta import read_jpeg_meta
        from support.mobile_ui_calib import pack_files
        from test_g250 import _need_g185_or_g250
        from test_mobile_camera_recipe_browser import _card250_pair

        raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
        dng0, jpg0 = _card250_pair(1)
        taken = read_jpeg_meta(jpg0).taken
        assert taken is not None
        old_date = taken.strftime("%Y:%m:%d %H:%M:%S").encode()

        # P1 (+0s) 与 P2 (+40s) 同属第 1 组；P3 (+1800s，间隔 30 分钟 > 默认 3 分钟) 独立为第 2 组。
        specs = (("R9995001", 0), ("R9995002", 40), ("R9995003", 1800))
        files: list[str] = []
        stems: list[str] = []
        for stem, delta_s in specs:
            new_date = (taken + timedelta(seconds=delta_s)).strftime("%Y:%m:%d %H:%M:%S").encode()
            for src, ext in ((dng0, ".DNG"), (jpg0, ".JPG")):
                dst = folder / f"{stem}{ext}"
                if delta_s == 0:
                    shutil.copyfile(src, dst)
                else:
                    _shift_copy(src, dst, old_date, new_date)
                files.append(str(dst))
            stems.append(stem)

        _parsed, entries = store.entries_from_dat(raw250, library=lib250)
        all_units = ("jlaunch", "qlaunch", "l08firm")
        pack = pack_files({name: entries[(unit, 4)] for unit, name in enumerate(all_units)})
        pack_zip = tmp_path / "GXR 校准数据 2026-12-04.zip"
        pack_zip.write_bytes(calib_export.zip_bytes(pack, (2026, 12, 4, 9, 0, 0)))
        files.extend([str(dat250), str(fx250)])
        return {
            "files": files,
            "stems": stems,
            "count": len(stems),
            "pack": str(pack_zip),
            "hasDat": True,
        }
    except pytest.skip.Exception:
        base_ts = 1_760_000_000
        specs_fb = (
            ("R9995001", (40, 60, 90), 0),
            ("R9995002", (60, 50, 80), 40),
            ("R9995003", (80, 40, 60), 1800),
        )
        files_fb: list[str] = []
        stems_fb: list[str] = []
        for stem, tint, delta_s in specs_fb:
            p = folder / f"{stem}.JPG"
            _synth_photo(p, 1800, 1200, tint, base_ts + delta_s)
            files_fb.append(str(p))
            stems_fb.append(stem)
        return {
            "files": files_fb,
            "stems": stems_fb,
            "count": len(stems_fb),
            "pack": None,
            "hasDat": False,
        }


def test_mobile_ux_same_as_prev_shortcuts_and_context_menu(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    fixture = _build_fixture(tmp_path)
    out = tmp_path / "ux-same-as-prev-report.json"
    manifest = tmp_path / "ux-same-as-prev-manifest.json"
    manifest.write_text(json.dumps({**fixture, "out": str(out)}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=600)
    if result.returncode != 0 or not out.is_file():
        err = json.loads(out.read_text(encoding="utf-8")).get("error") if out.is_file() else None
        pytest.fail(
            f"ux same-as-prev driver failed: {err}\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}",
            pytrace=False,
        )

    report: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    dump = os.environ.get("GXR_UX_SAME_AS_PREV_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    check(report.get("error") is None, f"driver error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")

    # 1. Phone 390x844
    ph = report["surfaces"]["phone"]
    check(ph["layout"] == "phone-portrait", f"phone layout: {ph['layout']}")
    check(ph["p1ChipHidden"] is True and ph["p1ChipDomCount"] == 1, f"p1 first in group hides chip: {ph}")
    check(ph["p2ChipVisible"] is True and ph["p2ChipNotRc"] is True, f"p2 same group shows non-.rc chip: {ph}")
    check(
        ph["p2ChipHit"]["w"] >= 43.5 and ph["p2ChipHit"]["h"] >= 43.5 and ph["p2ChipInsideViewport"] is True,
        f"p2 chip touch target and viewport: {ph['p2ChipHit']}",
    )
    applied = ph["afterApply"]
    check(
        applied["exposure"] == 0.8
        and applied["crop"] is None
        and applied["rev"] == 1
        and applied["histCounts"] == {"undo": 1, "redo": 0}
        and applied["chipHidden"] is True
        and applied["toastVisible"] is True
        and "已沿用上一张的" in applied["toastText"]
        and applied["undoBtnVisible"] is True,
        f"phone same-as-prev apply: {applied}",
    )
    if fixture["hasDat"]:
        check(applied["choiceMatchesPrev"] is True, f"phone recipe carried over: {applied}")

    undone = ph["afterUndo"]
    check(
        undone["exposure"] == 0
        and undone["choiceId"] is None
        and undone["rev"] == 2
        and undone["histCounts"] == {"undo": 0, "redo": 1}
        and undone["toastGone"] is True
        and undone["chipHidden"] is True,
        f"phone action toast undo: {undone}",
    )
    check(ph["p3CrossGroupChipHidden"] is True, f"phone cross-group photo hides chip: {ph}")
    check(ph["touchContextMenuBlocked"] is True, f"touch phone does not open desktop context menu: {ph}")

    # 2. Computer 1407x882
    pc = report["surfaces"]["computer"]
    check(pc["layout"] == "ipad-landscape", f"computer layout: {pc['layout']}")
    check(pc["untouchedCopyToast"] == "这张照片还没有可复制的调整", f"untouched Cmd+C toast: {pc['untouchedCopyToast']}")
    check("复制配方和调整" in pc["emptyPasteToast"], f"empty Cmd+V toast: {pc['emptyPasteToast']}")
    check(pc["p2ChipVisible"] is True and pc["p2ChipInsideDock"] is True, f"computer dock chip visible: {pc}")

    sc = pc["shortcuts"]
    check(
        sc["copyToast"].startswith("已复制 ")
        and sc["copyOpenedSheet"] is False
        and "复制来源" in sc["sameSourceToast"]
        and sc["sameSourceRevUnchanged"] is True,
        f"computer Cmd+C / same-source Cmd+V: {sc}",
    )
    check(
        sc["afterPaste"]["exposure"] == 1.1
        and sc["afterPaste"]["contrast"] == 20
        and sc["afterPaste"]["crop"] is None
        and sc["afterPaste"]["rev"] == 1
        and sc["afterPaste"]["histCounts"] == {"undo": 1, "redo": 0}
        and sc["afterPaste"]["sliderVal"] == "1.1"
        and sc["afterPaste"]["chipHidden"] is True
        and sc["afterPaste"]["toastVisible"] is True
        and "已粘贴来自" in sc["afterPaste"]["toastText"],
        f"computer Cmd+V in-place apply: {sc['afterPaste']}",
    )
    if fixture["hasDat"]:
        check(sc["afterPaste"]["choiceMatchesPrev"] is True, f"computer Cmd+V recipe carried over: {sc['afterPaste']}")
    check(
        sc["afterCmdZ"]["exposure"] == 0
        and sc["afterCmdZ"]["contrast"] == 0
        and sc["afterCmdZ"]["choiceId"] is None
        and sc["afterCmdZ"]["rev"] == 2
        and sc["afterCmdZ"]["histCounts"] == {"undo": 0, "redo": 1}
        and sc["afterCmdZ"]["toastGone"] is True,
        f"computer Cmd+Z while action toast open: {sc['afterCmdZ']}",
    )
    rep = sc["identicalPaste"]
    check(
        rep["noExtraHistoryStep"] is True
        and rep["actionToastVisible"] is False
        and "已是相同的" in rep["plainToast"]
        and rep["cmdZRestoredClean"] is True,
        f"identical repeat Cmd+V shows plain toast without misleading Undo button: {rep}",
    )

    cm = pc["contextMenu"]
    check(
        cm["opened"] is True
        and cm["role"] == "menu"
        and cm["itemCount"] == 9
        and cm["insideViewport"] is True
        and cm["clampedCorner"] is True
        and cm["kbds"] == [f"{cm['mod']}C", f"{cm['mod']}V", "P", "X", "U", "\\"],
        f"context menu structure and clamping: {cm}",
    )
    check(
        cm["kbNav"]
        == {
            "initialAct": "stage-menu-copy",
            "afterDownSkippedDisabledPaste": "stage-menu-apply-group",
            "afterEnd": "stage-menu-info",
            "afterHome": "stage-menu-copy",
            "afterUpWrap": "stage-menu-info",
        },
        f"context menu keyboard nav skips disabled items: {cm['kbNav']}",
    )
    check(
        cm["escClosedOnlyMenu"] is True and cm["escKeptEditor"] is True,
        f"context menu Esc closes only menu: {cm}",
    )
    check(cm["menuCopyWorked"] is True, f"menu item 1 copy: {cm}")
    check(
        cm["menuPasteWorked"] is True and cm["menuPasteUndoCount"] == 1 and cm["menuPasteUndoneClean"] is True,
        f"menu item 2 paste + undo: {cm}",
    )
    check(cm["menuApplyGroupOpenedConfirm"] is True, f"menu item 3 apply group confirm: {cm}")
    check(
        cm["compare"]["heldSub"] == "原图"
        and cm["compare"]["heldPressed"] == "true"
        and cm["compare"]["releasedByClick"] is True
        and cm["compare"]["releasedByEscKeptEditor"] is True
        and cm["compare"]["releasedByBlur"] is True,
        f"menu item 4 compare toggle and auto-releases: {cm['compare']}",
    )
    check(cm["menuPhotoInfoOpened"] is True, f"menu item 6 photo info: {cm}")
    check(cm["menuExportStartedQuick"] is True, f"menu item 5 quick export: {cm}")
    check(cm["moreBtnStillVisible"] is True, f"visible top-bar more button preserved: {cm}")
