"""UX #6 真实浏览器验收测试（browser_serial）。

覆盖电脑 1407×882、手机竖屏 390×844 与手机横屏 844×390：
1. 未编辑照片完全隐藏顶栏 Undo/Redo 按钮（零多余 chrome、零重复 DOM）；
2. 调整滑块 + 配方 + 边框 + 裁剪多步混合编辑后，逐次撤销/重做及 ⌘Z / ⇧⌘Z 准确还原各字段与 UI；
3. 裁剪 refit / 无变化重复点预设增加 0 步历史；拖动中 / 弹层打开时 ⌘Z 不误触；
4. 切换照片各自保留独立历史栈；
5. 角落对比按钮（[data-act="compare-hold"]）按住显示「原图」、松开还原且不触发舞台收起；
   键盘 Space 与失焦 blur 安全释放；裁剪模式与拖动滑块期间隐藏；手机浮窗直方图开启时零重叠；
   手机竖屏与横屏在 Undo/Redo 可见时顶栏零溢出。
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
DRIVER = REPO / "tests" / "support" / "mobile_ux_undo_compare_browser.mjs"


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
            stem = f"R999600{idx}"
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


def test_mobile_ux_undo_redo_and_compare(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    fixture = _build_fixture(tmp_path)
    out = tmp_path / "ux-undo-compare-report.json"
    manifest = tmp_path / "ux-undo-compare-manifest.json"
    manifest.write_text(json.dumps({**fixture, "out": str(out)}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=600)
    if result.returncode != 0 or not out.is_file():
        err = json.loads(out.read_text(encoding="utf-8")).get("error") if out.is_file() else None
        pytest.fail(f"ux undo/compare driver failed: {err}\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}", pytrace=False)

    report: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    dump = os.environ.get("GXR_UX_UNDO_COMPARE_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    check(report.get("error") is None, f"driver error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")

    # 1. Computer 1407x882
    pc = report["surfaces"]["computer"]
    u0 = pc["untouched"]
    check(u0["layout"] == "ipad-landscape", f"computer layout: {u0}")
    check(u0["histGroupHidden"] is True and u0["undoVisible"] is False and u0["redoVisible"] is False, f"untouched hides undo/redo: {u0}")
    check(u0["domCounts"] == {"undo": 1, "redo": 1, "compare": 1}, f"zero duplicate controls: {u0['domCounts']}")
    check(u0["compareVisible"] is True and u0["compareTitle"] == "按住看原图（\\）", f"computer compare button: {u0}")
    check(u0["compareInsideStage"] is True, f"computer compare inside stage: {u0}")

    edits = pc["edits"]
    check(
        edits["afterAdjust"]["histGroupHidden"] is False
        and edits["afterAdjust"]["undoDisabled"] is False
        and edits["afterAdjust"]["redoDisabled"] is True
        and edits["afterAdjust"]["navOverflow"] is False
        and edits["afterAdjust"]["leftOfFullView"] is True,
        f"after adjust nav state: {edits['afterAdjust']}",
    )
    check(edits["cropHiddenCompare"] is True, "compare button hidden in crop mode")
    check(edits["refitZeroSteps"] is True, f"crop repeat/refit adds 0 history steps: {edits}")
    check(edits["totalSteps"] == (4 if fixture["hasDat"] else 3), f"expected exact edit steps: {edits}")

    ur = pc["undoRedo"]
    check(ur["afterUndoCrop"]["crop"] is None and ur["afterUndoCrop"]["borderStyle"] == "leica", f"undo crop: {ur['afterUndoCrop']}")
    check(ur["afterUndoCrop"]["revDelta"] >= 1, f"undo bumps rev: {ur['afterUndoCrop']}")
    check(
        ur["afterUndoFrame"]["borderStyle"] == "none" and ur["afterUndoFrame"]["decor"] != "1",
        f"undo frame (Cmd+Z): {ur['afterUndoFrame']}",
    )
    if fixture["hasDat"]:
        check(ur["afterUndoRecipe"]["choiceRestored"] is True, f"undo recipe (Cmd+Z): {ur['afterUndoRecipe']}")
    check(
        ur["afterUndoAll"]["exposure"] == 0
        and ur["afterUndoAll"]["sliderVal"] == "0"
        and ur["afterUndoAll"]["undoDisabled"] is True
        and ur["afterUndoAll"]["redoDisabled"] is False
        and ur["afterUndoAll"]["histGroupHidden"] is False,
        f"undo back to base: {ur['afterUndoAll']}",
    )
    check(
        ur["afterRedoAll"]["exposure"] == 1.2
        and ur["afterRedoAll"]["borderStyle"] == "leica"
        and ur["afterRedoAll"]["cropPreset"] == "3:2"
        and ur["afterRedoAll"]["redoDisabled"] is True,
        f"redo all forward: {ur['afterRedoAll']}",
    )
    if fixture["hasDat"]:
        check(ur["afterRedoAll"]["recipeRestored"] is True, f"redo recipe restored: {ur['afterRedoAll']}")

    guards = pc["guards"]
    check(guards["sheetBlocksCmdZ"] is True, f"sheet open blocks Cmd+Z: {guards}")
    check(guards["dragHidesCompare"] is True, f"slider drag hides compare button: {guards}")
    check(guards["dragBlocksCmdZ"] is True, f"slider drag blocks Cmd+Z: {guards}")
    check(guards["afterDragCompareVisible"] is True, f"compare visible after drag end: {guards}")

    iso = pc["photoSwitch"]
    check(iso["p2UntouchedHidden"] is True, f"photo 2 starts with hidden undo/redo: {iso}")
    check(iso["p2UndoCount"] == 1, f"photo 2 has own 1-step stack: {iso}")
    check(iso["p1PreservedUndoCount"] == edits["totalSteps"], f"photo 1 stack preserved across switch: {iso}")

    cmp_pc = pc["compare"]
    check(
        cmp_pc["pointerHoldSub"] == "原图"
        and cmp_pc["pointerHoldPressed"] == "true"
        and cmp_pc["pointerHoldDecor"] == "1"
        and cmp_pc["pointerReleaseSub"] == cmp_pc["restSub"]
        and cmp_pc["pointerReleasePressed"] == "false"
        and cmp_pc["collapsedAfterRelease"] == "0",
        f"computer pointer hold/release: {cmp_pc}",
    )
    check(cmp_pc["spaceHoldSub"] == "原图" and cmp_pc["spaceReleaseSub"] == cmp_pc["restSub"], f"keyboard Space compare: {cmp_pc}")
    check(cmp_pc["blurReleased"] is True, f"window blur releases compare: {cmp_pc}")
    check(cmp_pc["backslashStillWorks"] is True, f"existing backslash shortcut still works: {cmp_pc}")

    st_hist = pc["stampTextHistory"]
    check(
        st_hist
        == {
            "peekHidesCompare": True,
            "midTypingNoStep": True,
            "commitSingleStep": True,
            "committedText": "TOKYO",
            "oneUndoClearedAll": True,
            "cancelNoGhostStep": True,
            "frameMidTypingNoStep": True,
            "frameFlushBeforeNonText": True,
        },
        f"stamp text live preview does not pollute undo stack and peek hides compare: {st_hist}",
    )

    # 2. Phone portrait 390x844 + phone landscape 844x390
    ph = report["surfaces"]["phone"]
    check(ph["untouched"]["layout"] == "phone-portrait", f"phone layout: {ph['untouched']}")
    check(
        ph["untouched"]["histGroupHidden"] is True
        and ph["untouched"]["navOverflow"] is False
        and ph["untouched"]["compareVisible"] is True
        and ph["untouched"]["compareTitle"] is None
        and ph["untouched"]["compareInsideStage"] is True
        and ph["untouched"]["compareHit"]["w"] >= 43.5
        and ph["untouched"]["compareHit"]["h"] >= 43.5,
        f"phone untouched state: {ph['untouched']}",
    )
    check(
        ph["afterEdit"]["histGroupHidden"] is False
        and ph["afterEdit"]["navOverflow"] is False
        and ph["afterEdit"]["undoHit"]["w"] >= 43.5
        and ph["afterEdit"]["undoHit"]["h"] >= 43.5
        and ph["afterEdit"]["redoHit"]["w"] >= 43.5
        and ph["afterEdit"]["redoHit"]["h"] >= 43.5
        and ph["afterEdit"]["hdrInsideNav"] is True
        and ph["afterEdit"]["moreInsideNav"] is True,
        f"phone edited top bar fits 390px without overflow: {ph['afterEdit']}",
    )
    check(
        ph["undoRedo"]["afterUndoExposure"] == 0 and ph["undoRedo"]["afterRedoExposure"] == 1.0,
        f"phone undo/redo buttons work: {ph['undoRedo']}",
    )
    check(
        ph["compare"]["holdSub"] == "原图"
        and ph["compare"]["releaseSub"] == ph["compare"]["restSub"]
        and ph["compare"]["collapsedAfterRelease"] == "0",
        f"phone compare button does not trigger tap-to-collapse: {ph['compare']}",
    )
    check(
        ph["histFloat"]["histVisible"] is True
        and ph["histFloat"]["compareVisible"] is True
        and ph["histFloat"]["overlaps"] is False
        and ph["histFloat"]["compareInsideStage"] is True,
        f"phone compare clears floating histogram with zero overlap: {ph['histFloat']}",
    )
    check(ph["dragHidden"] is True and ph["cropHidden"] is True, f"phone compare hidden in drag/crop: {ph}")
    check(
        ph["landscape"]["layout"] == "phone-landscape"
        and ph["landscape"]["navOverflow"] is False
        and ph["landscape"]["histGroupHidden"] is False
        and ph["landscape"]["undoHit"]["w"] >= 43.5
        and ph["landscape"]["undoHit"]["h"] >= 43.5
        and ph["landscape"]["redoHit"]["w"] >= 43.5
        and ph["landscape"]["redoHit"]["h"] >= 43.5
        and ph["landscape"]["hdrInsideNav"] is True
        and ph["landscape"]["moreInsideNav"] is True,
        f"phone landscape 844x390 nav has zero overflow and preserves 44pt targets: {ph['landscape']}",
    )
