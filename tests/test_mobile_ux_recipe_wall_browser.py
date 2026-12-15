"""UX #7 可滚动懒加载配方预览墙（第一期）真实浏览器验收测试（browser_serial）。

覆盖电脑（1407×882）、手机竖屏（390×844）与手机横屏（844×390）：
1. RAW + gen=158 DAT（含 内置 / Looks / 自定义 全 4 组、26+ 配方）打开「配方墙」展示正确列数
   （390px 2 列、844px 4 列、1407px 4–5 列），当前配方高亮，非空分类（含 Looks 与自定义）可正常筛选，
   存在调整/曲线/LUT 时诚实提示「小样展示配方基色」；另以 card250 + g250 验证「拍摄配方」徽标。
2. 懒加载可见卡片正常渲染、不一口气全量烘焙 26+ 张、无 console error / pageerror；按 Esc / 点返回仅关墙不退编辑器、
   恢复焦点、photo.rev 与当前配方不变、墙内 canvas 已卸载归零。
3. 点选不同配方卡关墙并更新舞台、顶栏与配方条（滚入可视区），⌘Z / 撤销准确回到原配方；
   点选当前已激活配方卡仅关墙，不递增 photo.rev、不多压撤销步、手机端不误进微调页。
4. 纯 JPG 照片或切到 LUT 子模式时 [data-act="recipe-wall"] 彻底不挂载；
   与 UX #5「同上一张」芯片共存无遮挡无溢出；手机竖屏单带高度仍锁死 128px。
"""

from __future__ import annotations

import json
import os
import re
import shutil
from datetime import timedelta
from pathlib import Path
from typing import Any

import pytest

from gxr_studio.camdata import calib_export, datcodec, store
from gxr_studio.meta import read_jpeg_meta
from support import samples
from support.export_pipeline_cases import check
from support.mobile_ui_calib import pack_files
from test_g250 import _need_g185_or_g250
from test_mobile_camera_recipe_browser import _card250_pair
from test_mobile_ui_browser import DATS, MODULES, PKG, RUNTIME, _drive, _need, _pairs

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_ux_recipe_wall_browser.mjs"
DATE_RE = re.compile(rb"\d{4}:\d\d:\d\d \d\d:\d\d:\d\d")


def _shift_copy(src: Path, dst: Path, old_date: bytes, new_date: bytes) -> None:
    data = src.read_bytes()
    check(old_date in data and len(DATE_RE.findall(new_date)) == 1, f"date bytes present in {src.name}")
    dst.write_bytes(data.replace(old_date, new_date))


def _find_looks_dat() -> Path:
    for path in DATS:
        if not path.is_file():
            continue
        raw = path.read_bytes()
        if datcodec.peek_generation(raw) == 158:
            return path
    pytest.skip("gen-158 GXRCE.DAT fixture with Looks shelf is missing")
    raise AssertionError("unreachable")


def _build_fixture(tmp_path: Path) -> dict[str, Any]:
    folder = tmp_path / "photos"
    folder.mkdir(exist_ok=True)
    pairs = _pairs()
    if len(pairs) < 2:
        samples.missing("a12-50 stage2c RAW+JPG sample pair is missing")
    dng0, jpg0 = pairs[0], pairs[1]
    dat158 = _find_looks_dat()

    taken = read_jpeg_meta(jpg0).taken
    assert taken is not None
    old_date = taken.strftime("%Y:%m:%d %H:%M:%S").encode()

    # R9997001 (+0s) 与 R9997002 (+30s) 同组 RAW+JPG（触发 UX #5 同上一张）；R9997003 (+90s) 为纯 JPG。
    files: list[str] = []
    for stem, delta_s in (("R9997001", 0), ("R9997002", 30)):
        new_date = (taken + timedelta(seconds=delta_s)).strftime("%Y:%m:%d %H:%M:%S").encode()
        for src, ext in ((dng0, ".DNG"), (jpg0, ".JPG")):
            dst = folder / f"{stem}{ext}"
            if delta_s == 0:
                shutil.copyfile(src, dst)
            else:
                _shift_copy(src, dst, old_date, new_date)
            files.append(str(dst))

    jpg_only_stem = "R9997003"
    jpg_only = folder / f"{jpg_only_stem}.JPG"
    jpg_only_date = (taken + timedelta(seconds=90)).strftime("%Y:%m:%d %H:%M:%S").encode()
    _shift_copy(jpg0, jpg_only, old_date, jpg_only_date)
    files.append(str(jpg_only))

    _parsed158, entries158 = store.entries_from_dat(dat158.read_bytes())
    all_units = ("jlaunch", "qlaunch", "l08firm")
    pack158 = pack_files({name: entries158[(unit, 4)] for unit, name in enumerate(all_units)})
    pack158_zip = tmp_path / "GXR 校准数据 158.zip"
    pack158_zip.write_bytes(calib_export.zip_bytes(pack158, (2026, 12, 4, 9, 0, 0)))
    files.append(str(dat158))

    # 额外附带 card250 #1 + g250，用来核实带 GXR1 拍摄标签照片在配方墙中展示「拍摄配方」徽标。
    raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
    shot_dng, shot_jpg = _card250_pair(1)
    _parsed250, entries250 = store.entries_from_dat(raw250, library=lib250)
    pack250 = pack_files({name: entries250[(unit, 4)] for unit, name in enumerate(all_units)})
    pack250_zip = tmp_path / "GXR 校准数据 250.zip"
    pack250_zip.write_bytes(calib_export.zip_bytes(pack250, (2026, 12, 4, 9, 5, 0)))

    return {
        "files": files,
        "raw1": "R9997001",
        "raw2": "R9997002",
        "jpgOnly": jpg_only_stem,
        "count": 3,
        "pack": str(pack158_zip),
        "shotFiles": [str(shot_dng), str(shot_jpg), str(dat250), str(fx250)],
        "shotStem": shot_dng.stem,
        "shotPack": str(pack250_zip),
    }


def test_mobile_ux_recipe_wall_desktop_phone_and_landscape(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    fixture = _build_fixture(tmp_path)
    out = tmp_path / "ux-recipe-wall-report.json"
    manifest = tmp_path / "ux-recipe-wall-manifest.json"
    manifest.write_text(json.dumps({**fixture, "out": str(out)}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=600)
    if result.returncode != 0 or not out.is_file():
        err = json.loads(out.read_text(encoding="utf-8")).get("error") if out.is_file() else None
        pytest.fail(
            f"ux recipe wall driver failed: {err}\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}",
            pytrace=False,
        )

    report: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    dump = os.environ.get("GXR_UX_RECIPE_WALL_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    check(report.get("error") is None, f"driver error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    check(report["consoleErrors"] == [], f"no console errors: {report['consoleErrors']}")

    # 1. Computer 1407x882
    pc = report["surfaces"]["computer"]
    check(pc["layout"] == "ipad-landscape", f"computer layout: {pc['layout']}")
    check(
        pc["entryCount"] == 1 and pc["entryVisible"] is True and pc["entryInsideStrip"] is True,
        f"computer single visible trigger in dock strip: {pc}",
    )
    check(
        pc["lutSubEntryCount"] == 0 and pc["backToRecipeEntryCount"] == 1,
        f"computer LUT sub-mode removes recipe-wall trigger: {pc}",
    )
    wall_pc = pc["wall"]
    check(
        wall_pc["role"] == "dialog"
        and wall_pc["ariaModal"] == "true"
        and wall_pc["ariaLabel"] == "配方墙"
        and 4 <= wall_pc["cols"] <= 5
        and wall_pc["totalCards"] >= 26
        and wall_pc["activeCount"] == 0
        and wall_pc["stageZoomBlockedWhileOpen"] is True
        and wall_pc["compareBlockedWhileOpen"] is True,
        f"computer wall structure, unset activeCount=0, and blocked stage keys: {wall_pc}",
    )
    check(
        wall_pc["shelves"] == ["all", "builtin", "looks", "mine"]
        and wall_pc["looksFilteredCount"] > 0
        and wall_pc["looksFilteredCount"] < wall_pc["totalCards"],
        f"computer wall preserves all 4 shelves including Looks and filters cleanly: {wall_pc}",
    )
    check(
        wall_pc["baseNoteVisibleWithAdjust"] is True and wall_pc["baseNoteText"] == "小样展示配方基色",
        f"computer wall shows honest base-color note when adjust is active: {wall_pc}",
    )
    check(
        wall_pc["paintedVisibleCount"] >= 4 and wall_pc["paintedTotalCount"] < wall_pc["totalCards"],
        f"computer wall lazy-renders visible cards without baking all 26+ upfront: {wall_pc}",
    )

    esc_pc = pc["escClose"]
    check(
        esc_pc["wallGone"] is True
        and esc_pc["screen"] == "editor"
        and esc_pc["focusRestoredToTrigger"] is True
        and esc_pc["revUnchanged"] is True
        and esc_pc["recipeUnchanged"] is True
        and esc_pc["canvasesReleased"] is True
        and esc_pc["canvasCountBefore"] >= 4,
        f"computer Esc closes only wall, restores focus, keeps photo unchanged and zeroes canvases: {esc_pc}",
    )

    unset_pc = pc["pickUnsetDefault"]
    check(
        unset_pc["activeCountBefore"] == 0
        and unset_pc["defaultActiveAttrBefore"] == "0"
        and unset_pc["choiceAfter"] == "builtin:4"
        and unset_pc["revDelta"] == 1
        and unset_pc["undoDelta"] == 1
        and unset_pc["stripActiveAfter"] == "builtin:4",
        f"computer clicking builtin:4 from unset state applies it instead of skipping: {unset_pc}",
    )

    same_pc = pc["pickActive"]
    check(
        same_pc["activeCountWhenSelected"] == 1
        and same_pc["wallGone"] is True
        and same_pc["revUnchanged"] is True
        and same_pc["undoCountUnchanged"] is True,
        f"computer clicking genuinely active recipe card closes wall without rev/undo bump: {same_pc}",
    )

    pick_pc = pc["pickDifferent"]
    check(
        pick_pc["wallGone"] is True
        and pick_pc["canvasesReleased"] is True
        and pick_pc["recipeKeyChanged"] is True
        and pick_pc["topTitleMatches"] is True
        and pick_pc["stripActiveMatches"] is True
        and pick_pc["stripActiveInView"] is True
        and pick_pc["stripBakeCandidate"] is not None
        and pick_pc["stripResumedBake"] is True
        and pick_pc["undoDelta"] == 1
        and pick_pc["afterCmdZRestored"] is True,
        f"computer pick different card applies, scrolls strip, resumes strip bake, and Cmd+Z reverts: {pick_pc}",
    )

    coex_pc = pc["sameAsPrevCoexist"]
    check(
        coex_pc["wallVisible"] is True
        and coex_pc["samePrevVisible"] is True
        and coex_pc["noOverlap"] is True
        and coex_pc["insideViewport"] is True
        and coex_pc["baseNoteHiddenWhenClean"] is True,
        f"computer recipe-wall coexists cleanly with UX #5 same-as-prev: {coex_pc}",
    )
    check(pc["jpgOnlyEntryCount"] == 0, f"computer JPG-only hides trigger: {pc}")

    # 2. Phone portrait 390x844
    ph = report["surfaces"]["phonePortrait"]
    check(ph["layout"] == "phone-portrait", f"phone portrait layout: {ph['layout']}")
    check(
        ph["bandHeight"] == 128
        and ph["entryCount"] == 1
        and ph["entryVisible"] is True
        and ph["entryInsideHeader"] is True
        and ph["entryNoWrap"] is True
        and ph["entryHitH"] >= 43.5
        and ph["pageOverflowX"] is False,
        f"phone portrait 128px band, single non-wrapping trigger inside header: {ph}",
    )
    check(
        ph["lutSubEntryCount"] == 0 and ph["backToRecipeEntryCount"] == 1,
        f"phone portrait LUT sub-mode hides trigger: {ph}",
    )
    check(
        ph["wallCols"] == 2
        and ph["shelves"] == ["all", "builtin", "looks", "mine"]
        and ph["looksFilteredCount"] > 0
        and ph["paintedVisibleCount"] >= 2
        and ph["paintedTotalCount"] < ph["totalCards"]
        and ph["activeCount"] == 0,
        f"phone portrait wall 2 cols, Looks filter, lazy visible cards, unset activeCount=0: {ph}",
    )
    check(
        ph["backClose"]["wallGone"] is True
        and ph["backClose"]["screen"] == "editor"
        and ph["backClose"]["revUnchanged"] is True
        and ph["backClose"]["canvasesReleased"] is True,
        f"phone portrait back button closes wall cleanly: {ph['backClose']}",
    )
    check(
        ph["pickActive"]["activeCountWhenSelected"] == 1
        and ph["pickActive"]["wallGone"] is True
        and ph["pickActive"]["revUnchanged"] is True
        and ph["pickActive"]["undoCountUnchanged"] is True
        and ph["pickActive"]["fineTuneStillHidden"] is True,
        f"phone portrait picking active card closes wall without entering fine-tune or bumping rev: {ph['pickActive']}",
    )
    check(
        ph["pickDifferent"]["wallGone"] is True
        and ph["pickDifferent"]["topTitleMatches"] is True
        and ph["pickDifferent"]["stripActiveMatches"] is True
        and ph["pickDifferent"]["stripActiveInView"] is True
        and ph["pickDifferent"]["undoDelta"] == 1
        and ph["pickDifferent"]["afterUndoRestored"] is True,
        f"phone portrait pick different card applies and undo reverts: {ph['pickDifferent']}",
    )
    check(
        ph["sameAsPrevCoexist"]["wallVisible"] is True
        and ph["sameAsPrevCoexist"]["samePrevVisible"] is True
        and ph["sameAsPrevCoexist"]["noOverlap"] is True
        and ph["sameAsPrevCoexist"]["bandHeight"] == 128
        and ph["sameAsPrevCoexist"]["pageOverflowX"] is False,
        f"phone portrait coexists with UX #5 same-as-prev in 128px band: {ph['sameAsPrevCoexist']}",
    )
    check(ph["jpgOnlyEntryCount"] == 0, f"phone portrait JPG-only hides trigger: {ph}")

    # 3. Phone landscape 844x390
    pl = report["surfaces"]["phoneLandscape"]
    check(pl["layout"] == "phone-landscape", f"phone landscape layout: {pl['layout']}")
    check(
        pl["entryCount"] == 1
        and pl["entryVisible"] is True
        and pl["entryNoOverlapWithKnobs"] is True
        and pl["entryInsideViewport"] is True
        and pl["wallCols"] == 4
        and pl["paintedVisibleCount"] >= 4
        and pl["closedClean"] is True,
        f"phone landscape trigger and 4-column wall: {pl}",
    )

    # 4. Shooting recipe badge check on card250 + g250
    shot = report["surfaces"]["shotBadge"]
    check(
        shot["shotBadgeCount"] == 1 and shot["activeMatchesShot"] is True and shot["closedClean"] is True,
        f"camera shooting recipe badge shown on adopted card: {shot}",
    )
