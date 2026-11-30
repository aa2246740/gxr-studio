"""做好以后又改过，编辑器主按钮重新导出（ux-final-export，2026-11-30，`browser_serial`）。

主按钮导出一张、就绪条先不点，调曝光，再点主按钮：以前这一下被悄悄吞掉，就绪条一直给改之前的那份。现在：
- 重新导出一张（批次换了），导出中和做好以后都只给一份，交出去的文件和第一份不同；
- 做好以后没再改，再点主按钮就和点就绪条一样当场交出（电脑下载，手机和 iPad 走共享面板），不再导出。
电脑（无触摸点）、手机（1 个触摸点）、iPad（5 个触摸点）各走一遍，都在固定的 Chromium 里。

只用本地 card250 实拍照片和 g250 相机配方文件；报告里没有文件名、拍摄时间或 EXIF。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from support.export_pipeline_cases import check
from test_g250 import _need_g185_or_g250
from test_mobile_camera_recipe_browser import _card250_pair, _prereq
from test_mobile_ui_browser import _drive

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_stale_export_browser.mjs"


def _run(tmp_path: Path) -> dict[str, Any]:
    _prereq()
    _raw, _lib, dat250, fx250 = _need_g185_or_g250(250)
    pair = _card250_pair(1)
    report_path = tmp_path / "report.json"
    manifest = {
        "files": [str(p) for p in pair] + [str(dat250), str(fx250)],
        "count": 1,
        "stem": pair[0].stem,
        "reportPath": str(report_path),
    }
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    result = _drive(DRIVER, manifest_path, tmp_path, "", timeout=1800)
    check(report_path.is_file(), "driver wrote its report")
    report: dict[str, Any] = json.loads(report_path.read_text(encoding="utf-8"))
    check(result.returncode == 0 and report.get("error") is None, f"driver completed without error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    return report["steps"]


def _check_flow(label: str, step: dict[str, Any], touch: int, layout_prefix: str) -> None:
    check(step["env"]["touch"] == touch, f"{label}: {touch} touch points")
    check(step["env"]["layout"].startswith(layout_prefix), f"{label}: layout {step['env']['layout']}")
    first = step["first"]
    check(first is not None and len(first["files"]) == 1, f"{label}: the first export made one file")
    check(step["firstDock"]["state"] == "ready", f"{label}: ready bar shows after the first export")
    check(step["nudge"]["after"] != step["nudge"]["before"], f"{label}: exposure moved")
    # 改过以后点主按钮：重新导出，导出中不给旧的那份。
    check(step["reExported"] is True, f"{label}: the main button re-exports after an edit")
    check(step["duringDock"]["state"] in ("running", "ready"), f"{label}: no stale file offered while re-exporting: {step['duringDock']}")
    second = step["second"]
    check(second is not None and second["id"] != first["id"] and len(second["files"]) == 1, f"{label}: a new batch made one file")
    check(second["files"][0]["sha"] != first["files"][0]["sha"], f"{label}: the new file differs from the pre-edit one")
    check(step["secondEntries"] == 1, f"{label}: only one ready file is offered, never both: {step['secondEntries']}")
    check(step["secondDock"]["state"] == "ready", f"{label}: ready bar after the re-export")
    # 没再改时点主按钮：当场交出新的那份，不再导出。
    hand = step["handOff"]
    check(hand["calls"] == 1 and len(hand["files"]) == 1, f"{label}: the main button hands off one file: {hand['calls']} calls")
    check(hand["files"][0]["sha"] == second["files"][0]["sha"], f"{label}: the handed-off file is the post-edit one")
    check(hand["files"][0]["sha"] != first["files"][0]["sha"], f"{label}: the handed-off file differs from the first")
    if touch:
        check(all(a is not False for a in hand["active"]), f"{label}: share() ran inside the click's user activation")
    check(step["noReExport"] is True, f"{label}: no re-export when nothing changed")
    check(step["dockGoneAfter"] is True, f"{label}: ready bar closes after the hand-off")


def test_mobile_stale_export_main_button(tmp_path: Path) -> None:
    steps = _run(tmp_path)
    _check_flow("computer", steps["computer"], 0, "ipad")
    _check_flow("phone", steps["phone"], 1, "phone")
    _check_flow("ipad", steps["ipad"], 5, "ipad")
