"""UX #3 相框入口重构（方案 A）真实浏览器验收测试（browser_serial）。

覆盖手机竖屏 390×844、手机横屏 844×390 与电脑 1407×882：
1. 底栏第 4 项保持 data-tool="more" 与文案「更多」，手机竖屏相框带高度严格为 128px（相对 adjust 差值 0px），390px 顶栏零溢出零换行；
2. 底部「更多」依次为「创意外观」「边框」「时间戳」「导出选项」「双张合成」5 项；顶栏「⋯」可直开「校准与配方文件」；「调整」仍可打开「曲线 ›」；
3. 选 leica 时相框页直出「比例」与「标志」（单 DOM 控件，一键改比例与一键选标志生效，且 ⌘Z/撤销准确还原）；
   切到 gallery/film/instant/darkroom 立即隐藏「标志」；切到 none 同时隐藏「比例」「标志」「设置」；
4. 快捷比例选择器首次展示一次性说明、二次不重复，Esc 只关选择器不退编辑器；相框选项内部按钮名为「边框细节」而非「更多」。
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from support.export_pipeline_cases import check
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_ux_frame_entry_browser.mjs"
EXPECTED_MORE = [
    {"key": "creative", "title": "创意外观"},
    {"key": "frame", "title": "边框"},
    {"key": "stamp", "title": "时间戳"},
    {"key": "export", "title": "导出选项"},
    {"key": "dual", "title": "双张合成"},
]


def _synth_photo(path: Path, w: int, h: int, tint: tuple[int, int, int]) -> None:
    ys, xs = np.mgrid[0:h, 0:w]
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    rgb[..., 0] = np.clip(tint[0] + (160 * xs / w), 0, 255).astype(np.uint8)
    rgb[..., 1] = np.clip(tint[1] + (160 * ys / h), 0, 255).astype(np.uint8)
    rgb[..., 2] = np.clip(tint[2] + 60 * (((xs // 200) + (ys // 200)) % 2), 0, 255).astype(np.uint8)
    Image.fromarray(rgb).save(path, quality=88)


def _build_fixture(tmp_path: Path) -> dict[str, Any]:
    try:
        from gxr_studio.camdata import calib_export, store
        from support.mobile_ui_calib import pack_files
        from test_g250 import _need_g185_or_g250
        from test_mobile_camera_recipe_browser import _card250_pair

        raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
        pairs = [_card250_pair(i) for i in (1, 3)]
        _parsed, entries = store.entries_from_dat(raw250, library=lib250)
        all_units = ("jlaunch", "qlaunch", "l08firm")
        pack = pack_files({name: entries[(unit, 4)] for unit, name in enumerate(all_units)})
        pack_zip = tmp_path / "GXR 校准数据 2026-12-04.zip"
        pack_zip.write_bytes(calib_export.zip_bytes(pack, (2026, 12, 4, 9, 0, 0)))
        return {
            "files": [str(p) for pair in pairs for p in pair] + [str(dat250), str(fx250)],
            "stems": [pair[0].stem for pair in pairs],
            "count": len(pairs),
            "pack": str(pack_zip),
            "hasDat": True,
        }
    except pytest.skip.Exception:
        folder = tmp_path / "photos"
        folder.mkdir(exist_ok=True)
        files: list[str] = []
        stems: list[str] = []
        for idx, (w, h, tint) in enumerate(((3000, 2000, (40, 50, 90)), (2000, 3000, (80, 40, 60))), start=1):
            stem = f"R999300{idx}"
            p = folder / f"{stem}.JPG"
            _synth_photo(p, w, h, tint)
            files.append(str(p))
            stems.append(stem)
        return {
            "files": files,
            "stems": stems,
            "count": len(stems),
            "pack": None,
            "hasDat": False,
        }


def _check_menus(menus: dict[str, Any], label: str) -> None:
    check(menus["moreEntries"] == EXPECTED_MORE, f"{label}: bottom 更多 must be strictly 5 items: {menus['moreEntries']}")
    check(menus["topMoreCalibLabel"] == "校准与配方文件", f"{label}: top ⋯ missing 校准与配方文件: {menus}")
    check(menus["calibTitle"] == "校准与配方文件", f"{label}: top ⋯ failed to open calib sheet: {menus}")
    check(menus["curvesBtnText"] == "曲线 ›" and menus["curvesOpened"] is True, f"{label}: 调整 -> 曲线 › broken: {menus}")


def test_mobile_ux_frame_entry(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    fixture = _build_fixture(tmp_path)
    out = tmp_path / "ux-frame-entry-report.json"
    manifest = tmp_path / "ux-frame-entry-manifest.json"
    manifest.write_text(json.dumps({**fixture, "out": str(out)}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=600)
    if result.returncode != 0 or not out.is_file():
        err = json.loads(out.read_text(encoding="utf-8")).get("error") if out.is_file() else None
        pytest.fail(f"ux frame entry driver failed: {err}\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}", pytrace=False)

    report: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    dump = os.environ.get("GXR_UX_FRAME_ENTRY_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    check(report.get("error") is None, f"driver error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")

    # 1. Phone portrait (390x844)
    pp = report["surfaces"]["phone"]["portrait"]
    _check_menus(pp["menus"], "phone-portrait")
    adjust_h = pp["menus"]["adjustBandH"]
    check(adjust_h == 128, f"phone portrait adjust band height={adjust_h}, want 128")

    p_none = pp["noneState"]
    check(p_none["layout"] == "phone-portrait", f"phone portrait layout: {p_none}")
    check(
        p_none["toolCount"] == 5
        and p_none["frameTool"] == {"tool": "frame", "label": "边框"}
        and p_none["lastTool"] == {"tool": "more", "label": "更多"},
        f"5-tab bar must include 边框 and end with 更多: {p_none}",
    )
    check(p_none["bandH"] == 128, f"phone portrait frame(none) band height={p_none['bandH']}, want 128")
    check(p_none["counts"] == {"ratio": 0, "logo": 0, "stamp": 0} and p_none["optsVisible"] is False, f"none hides quick & opts: {p_none}")

    p_leica = pp["leicaState"]
    check(
        p_leica["bandH"] == 128 and p_leica["bandH"] == adjust_h,
        f"phone portrait frame(leica) band height={p_leica['bandH']} vs adjust={adjust_h}",
    )
    check(p_leica["containerOverflow"] is False, f"390px header overflow: {p_leica}")
    check(p_leica["counts"] == {"ratio": 1, "logo": 1, "stamp": 0} and p_leica["optsVisible"] is True, f"leica quick controls: {p_leica}")
    for key in ("ratio", "logo"):
        btn = p_leica[key]
        check(
            btn is not None
            and btn["insideContainer"]
            and btn["insideViewport"]
            and btn["hitSelf"]
            and btn["singleLine"]
            and btn["w"] >= 43.5
            and btn["h"] >= 43.5,
            f"phone portrait leica {key} geometry: {btn}",
        )
    check(p_leica["ratio"]["text"] == "比例 · 3:4" and p_leica["logo"]["text"] == "标志", f"phone portrait labels: {p_leica}")
    check(
        p_leica["opts"] is not None
        and p_leica["opts"]["insideContainer"]
        and p_leica["opts"]["insideViewport"]
        and p_leica["opts"]["singleLine"],
        f"phone portrait 设置 geometry: {p_leica['opts']}",
    )

    # First-open ratio hint, Esc, 2nd-open no hint, widest ratio 16:9 no overflow, Undo, original label
    first_sheet = pp["firstRatioSheet"]
    check(
        first_sheet
        == {
            "hintCount": 1,
            "hintText": "调整外框成品比例，不改变裁剪构图",
            "optionCount": 8,
            "stored": "1",
        },
        f"first ratio sheet hint/options: {first_sheet}",
    )
    check(pp["afterEsc"] == {"sheetClosed": True, "screen": "editor"}, f"Esc closes only ratio sheet: {pp['afterEsc']}")
    check(pp["secondHintCount"] == 0, f"second open must not repeat hint: {pp['secondHintCount']}")
    check(
        pp["afterWideRatio"]["border"]["output_ratio"] == "16:9"
        and pp["afterWideRatio"]["metrics"]["ratio"]["text"] == "比例 · 16:9"
        and pp["afterWideRatio"]["metrics"]["containerOverflow"] is False
        and pp["afterWideRatio"]["metrics"]["bandH"] == 128
        and pp["afterWideRatio"]["metrics"]["ratio"]["insideViewport"]
        and pp["afterWideRatio"]["metrics"]["opts"]["insideViewport"],
        f"widest 16:9 ratio fits 390px: {pp['afterWideRatio']}",
    )
    check(
        pp["afterUndoRatio"]["border"]["output_ratio"] == "3:4" and pp["afterUndoRatio"]["ratioText"] == "比例 · 3:4",
        f"phone undo ratio: {pp['afterUndoRatio']}",
    )
    check(pp["originalRatioText"] == "比例", f"original ratio shows compact 比例: {pp['originalRatioText']!r}")

    # Direct 1-tap logo & Undo
    check(
        pp["afterQuickLogo"]["logo"] == "none" and pp["afterQuickLogo"]["show_logo"] is False,
        f"phone quick logo -> none: {pp['afterQuickLogo']}",
    )
    check(
        pp["afterUndoLogo"]["logo"] == "ricoh" and pp["afterUndoLogo"]["show_logo"] is True,
        f"phone undo logo -> ricoh: {pp['afterUndoLogo']}",
    )

    # Inner rename to 边框细节 + quick buttons hidden in options subview
    check(
        pp["optsView"] == {"quickRatioCount": 0, "quickLogoCount": 0, "detailBtnText": "边框细节"},
        f"options subview renamed inner button and hides quick duplicates: {pp['optsView']}",
    )
    check(pp["detailSheetTitle"] == "边框细节", f"frame detail sheet title: {pp['detailSheetTitle']!r}")

    # Non-logo styles hide 标志 completely; none hides all
    for st, info in pp["nonLogoChecks"].items():
        check(
            info == {"ratioCount": 1, "logoCount": 0, "optsVisible": True, "bandH": 128},
            f"non-logo style {st} must hide 标志: {info}",
        )
    check(
        pp["backNone"]["counts"] == {"ratio": 0, "logo": 0, "stamp": 0}
        and pp["backNone"]["optsVisible"] is False
        and pp["backNone"]["bandH"] == 128,
        f"back to none hides quick & opts: {pp['backNone']}",
    )

    # 2. Phone landscape (844x390)
    pl = report["surfaces"]["phone"]["landscape"]
    check(
        pl["leica"]["layout"] == "phone-landscape"
        and pl["leica"]["toolCount"] == 5
        and pl["leica"]["frameTool"] == {"tool": "frame", "label": "边框"}
        and pl["leica"]["lastTool"] == {"tool": "more", "label": "更多"}
        and pl["leica"]["counts"] == {"ratio": 1, "logo": 1, "stamp": 0}
        and pl["leica"]["containerOverflow"] is False
        and pl["leica"]["ratio"]["insideContainer"]
        and pl["leica"]["ratio"]["hitSelf"]
        and pl["leica"]["ratio"]["w"] >= 43.5
        and pl["leica"]["ratio"]["h"] >= 43.5
        and pl["leica"]["logo"]["insideContainer"]
        and pl["leica"]["logo"]["hitSelf"]
        and pl["leica"]["logo"]["w"] >= 43.5
        and pl["leica"]["logo"]["h"] >= 43.5,
        f"phone landscape leica quick bar: {pl['leica']}",
    )
    check(
        pl["afterRatio"]["border"]["output_ratio"] == "4:5"
        and pl["afterRatio"]["metrics"]["ratio"]["text"] == "比例 · 4:5"
        and pl["afterRatio"]["metrics"]["containerOverflow"] is False,
        f"phone landscape ratio change: {pl['afterRatio']}",
    )
    check(
        pl["gallery"]["counts"] == {"ratio": 1, "logo": 0, "stamp": 0},
        f"phone landscape gallery hides 标志: {pl['gallery']}",
    )
    check(
        pl["none"]["counts"] == {"ratio": 0, "logo": 0, "stamp": 0} and pl["none"]["optsVisible"] is False,
        f"phone landscape none hides quick & opts: {pl['none']}",
    )

    # 3. Computer (1407x882, ipad-landscape)
    pc = report["surfaces"]["computer"]
    _check_menus(pc["menus"], "computer")
    check(
        pc["noneState"]["layout"] == "ipad-landscape"
        and pc["noneState"]["toolCount"] == 5
        and pc["noneState"]["frameTool"] == {"tool": "frame", "label": "边框"}
        and pc["noneState"]["lastTool"] == {"tool": "more", "label": "更多"}
        and pc["noneState"]["dockCompact"] == "1"
        and pc["noneState"]["counts"] == {"ratio": 0, "logo": 0, "stamp": 1}
        and pc["noneState"]["optsVisible"] is False,
        f"computer frame(none) state: {pc['noneState']}",
    )
    check(
        pc["leicaState"]["counts"] == {"ratio": 1, "logo": 1, "stamp": 1}
        and pc["leicaState"]["dockCompact"] == "1"
        and pc["leicaState"]["optsVisible"] is True
        and pc["leicaState"]["ratio"]["hitSelf"]
        and pc["leicaState"]["logo"]["hitSelf"]
        and pc["leicaState"]["stamp"]["hitSelf"],
        f"computer frame(leica) quick row: {pc['leicaState']}",
    )
    check(pc["firstHintCount"] == 1, f"computer fresh context shows first-open ratio hint: {pc['firstHintCount']}")
    check(
        pc["afterRatioPick"]["output_ratio"] == "4:5"
        and pc["afterCmdZRatio"]["output_ratio"] == "3:4"
        and pc["afterRedoRatio"]["output_ratio"] == "4:5",
        f"computer quick ratio undo/redo: {pc['afterRatioPick']} -> {pc['afterCmdZRatio']} -> {pc['afterRedoRatio']}",
    )
    check(
        pc["afterLogoPick"]["logo"] == "none"
        and pc["afterLogoPick"]["show_logo"] is False
        and pc["afterCmdZLogo"]["logo"] == "ricoh"
        and pc["afterCmdZLogo"]["show_logo"] is True,
        f"computer quick logo undo: {pc['afterLogoPick']} -> {pc['afterCmdZLogo']}",
    )
    check(
        pc["galleryState"]["counts"] == {"ratio": 1, "logo": 0, "stamp": 1},
        f"computer gallery hides 标志 while keeping 比例 and 时间戳: {pc['galleryState']}",
    )
    check(pc["detailBtnText"] == "边框细节", f"computer inner button renamed to 边框细节: {pc['detailBtnText']!r}")
    check(
        pc["stampJump"] == {"stampVisible": True, "dockCompact": "1"},
        f"computer quick 时间戳 jump keeps dock collapsed: {pc['stampJump']}",
    )
    check(pc["sheetClosedOnPhotoSwitch"] is True, "ratio sheet closes automatically on photo switch")
