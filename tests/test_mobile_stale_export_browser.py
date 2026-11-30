"""做好以后又改过，编辑器主按钮重新导出（ux-final-export，2026-11-30，`browser_serial`）。

主按钮导出一张、就绪条先不点，调曝光，再点主按钮：以前这一下被悄悄吞掉，就绪条一直给改之前的那份。
规矩：哪条路都不交出照片最近一次修改以前做的成片。现在：
- 重新导出一张（批次换了），导出中和做好以后都只给一份，交出去的文件和第一份不同；
- 做好以后没再改，再点主按钮就和点就绪条一样当场交出（电脑下载，手机和 iPad 走共享面板），不再导出。
- 改过以后不点主按钮：就绪条不再给旧的那份，主按钮不再说「已做好」；改完同一下点交出（就绪条，手机是「详情」表的按钮）不交旧的，改成重做；
- 电脑：导出还在跑时改了再点主按钮，排一次重做，改之前的那份不给；ZIP 里有 A、B，改了 B 再在 A 上点「导出」，只下载 A，B 重做；
- 读屏名称含看得见的字（电脑「下载 JPG」）。
电脑（无触摸点）、手机（1 个触摸点）、iPad（5 个触摸点）各走一遍，都在固定的 Chromium 里。

只用本地 card250 实拍照片和 g250 相机配方文件；报告里没有文件名、拍摄时间或 EXIF。
"""

from __future__ import annotations

import json
import os
import re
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
    pair, other = _card250_pair(1), _card250_pair(3)
    report_path = tmp_path / "report.json"
    manifest = {
        "files": [str(p) for p in (*pair, *other)] + [str(dat250), str(fx250)],
        "count": 2,
        "stem": pair[0].stem,
        "stems": [pair[0].stem, other[0].stem],
        "reportPath": str(report_path),
    }
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    result = _drive(DRIVER, manifest_path, tmp_path, "", timeout=1800)
    check(report_path.is_file(), "driver wrote its report")
    report: dict[str, Any] = json.loads(report_path.read_text(encoding="utf-8"))
    report_out = os.environ.get("GXR_STALE_REPORT_OUT")  # 只有计数、尺寸、哈希和就绪条文字
    if report_out:
        Path(report_out).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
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
    _check_aria(label, step, touch)
    _check_pill_after_edit(label, step, touch)


def _check_aria(label: str, step: dict[str, Any], touch: int) -> None:
    """读屏名称含看得见的字（Label in Name）：电脑上是「下载 JPG」。"""
    aria = step["readyAria"]
    if touch:
        check(aria["main"] == "存到相册：当前照片已做好，请点上方存进相册", f"{label}: main button aria while ready: {aria['main']!r}")
        check(re.fullmatch(r"第 \d+ 张做好了，存进相册，打开系统分享", aria["pill"] or "") is not None, f"{label}: pill aria: {aria['pill']!r}")
    else:
        check(aria["main"] == "导出：当前照片已做好，请点上方下载 JPG", f"{label}: main button aria while ready: {aria['main']!r}")
        check(re.fullmatch(r"第 \d+ 张做好了，下载 JPG", aria["pill"] or "") is not None, f"{label}: pill aria: {aria['pill']!r}")


def _check_pill_after_edit(label: str, step: dict[str, Any], touch: int) -> None:
    """做好以后改了：就绪条不再给旧的；改完同一下点交出（手机点「详情」表的按钮），不交旧的，改成重做。"""
    after = step["afterEdit"]
    check(after["dock"]["present"] is False and after["revs"] == [], f"{label}: an edit drops the stale file from the bar: {after['dock']}")
    check("已做好" not in (after["main"] or ""), f"{label}: main button no longer says 已做好 after the edit: {after['main']!r}")
    check(step["raceNudge"]["clicked"] is True, f"{label}: the hand-off button was clicked right after the edit")
    check(step["raceHandOff"]["calls"] == 0, f"{label}: a hand-off right after an edit gives nothing stale: {step['raceHandOff']['calls']}")
    check(step["raceReExported"] is True, f"{label}: that click re-exports instead")
    before, again = step["raceBefore"], step["raceAfter"]
    check(again is not None and before is not None and again["id"] != before["id"], f"{label}: a new batch made the file")
    revs = step["raceRevs"]
    check(len(revs) == 1 and revs[0]["rev"] == revs[0]["now"], f"{label}: the offered file is made at the current rev: {revs}")
    final = step["raceFinal"]
    check(final["calls"] == 1 and len(final["files"]) == 1, f"{label}: the next pill click hands off one file")
    check(final["files"][0]["sha"] == again["files"][0]["sha"] != before["files"][0]["sha"], f"{label}: handed off the post-edit file")


def _check_running(step: dict[str, Any]) -> None:
    """电脑：导出还在跑时改了再点主按钮，排一次重做；做好的是改过以后的那份。"""
    run = step["running"]
    check(run["mid"]["phase"] == "running", f"computer: the first export was still running: {run['mid']}")
    check(run["mid"]["queued"] >= 1, f"computer: the main button queued a re-export behind it: {run['mid']}")
    check(run["last"] is not None and run["last"] != run["first"], "computer: a new batch made the offered file")
    revs = run["revs"]
    check(len(revs) == 1 and revs[0]["rev"] == revs[0]["now"], f"computer: the pre-edit result is never offered: {revs}")


def _check_zip(step: dict[str, Any]) -> None:
    """电脑：ZIP 里有 A、B，改了 B 再在 A 上点「导出」：只下载 A 的 JPG（不是带旧 B 的 ZIP），B 重做。"""
    z = step["zip"]
    made = [f["sha"] for f in z["made"]["files"]]
    check(len(made) == 2 and "ZIP" in (z["ready"]["pill"] or ""), f"computer: two photos make a ZIP pill: {z['ready']['pill']!r}")
    check("下载 JPG" in (z["afterEdit"]["pill"] or ""), f"computer: after editing B the pill offers only A: {z['afterEdit']['pill']!r}")
    check(z["hand"]["calls"] == 1 and z["kinds"] == ["jpg"], f"computer: A's main button downloads one JPG, no ZIP with old B: {z['kinds']}")
    check(z["hand"]["files"][0]["sha"] in made, "computer: the downloaded JPG is A's ready file")
    check(z["redone"] is True, "computer: B is exported again")
    after = z["after"]
    check(after is not None and len(after["files"]) == 1 and after["files"][0]["sha"] not in made, "computer: B's new file is new")
    revs = z["revs"]
    check(len(revs) == 1 and revs[0]["rev"] == revs[0]["now"], f"computer: B's offered file is made at its current rev: {revs}")


def test_mobile_stale_export_main_button(tmp_path: Path) -> None:
    steps = _run(tmp_path)
    _check_flow("computer", steps["computer"], 0, "ipad")
    _check_running(steps["computer"])
    _check_zip(steps["computer"])
    _check_flow("phone", steps["phone"], 1, "phone")
    _check_flow("ipad", steps["ipad"], 5, "ipad")
