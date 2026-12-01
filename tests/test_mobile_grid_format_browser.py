"""网格的 DNG / JPG 角标和「全部 · DNG · JPG」筛选（grid-format-badge，机主 2026-12-01，`browser_serial`）。

- 每一格右上角一个小角标：有 DNG（配不配 JPG）写 DNG，只有 JPG 写 JPG；左下角不再有「JPG」，一格只有一个格式角标；读屏名称带格式。
- 选进来的照片两种都有时，网格顶上有「全部 4 · DNG 2 · JPG 2」；筛 DNG 藏起只有 JPG 的格子；电脑上 Tab 到、Enter 能点。
- 电脑：全选只选看得见的，换到 JPG 时藏起来的退出勾选；编辑器的 ←/→ 只在筛选里换，回网格筛选还在。
- 全都有 DNG 时没有筛选这一排（手机不多占一行）。

只用 a12-50 的四对样本（两对只给 JPG）；报告里没有文件名、拍摄时间或 EXIF。截图只在设了 ``GXR_GRID_FORMAT_SHOTS`` 时拍。
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import pytest

from support import samples
from support.export_pipeline_cases import check
from test_mobile_camera_recipe_browser import _prereq
from test_mobile_ui_browser import _drive

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_grid_format_browser.mjs"


def _pairs() -> list[tuple[Path, Path]]:
    folder = samples.a12_50_samples()
    if not folder.is_dir():
        samples.missing("captures/a12-50 样本不在本机")
    out: list[tuple[Path, Path]] = []
    for stem in sorted({p.stem for p in folder.iterdir() if p.suffix.upper() in (".DNG", ".JPG")}):
        dng = next((p for p in folder.iterdir() if p.stem == stem and p.suffix.upper() == ".DNG"), None)
        jpg = next((p for p in folder.iterdir() if p.stem == stem and p.suffix.upper() == ".JPG"), None)
        if dng is not None and jpg is not None:
            out.append((dng, jpg))
    if len(out) < 4:
        samples.missing(f"a12-50: need 4 RAW+JPG pairs, found {len(out)}")
    return out[:4]


@pytest.fixture(scope="module")
def steps(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    _prereq()
    tmp_path = tmp_path_factory.mktemp("grid_format")
    pairs = _pairs()
    shots = os.environ.get("GXR_GRID_FORMAT_SHOTS", "")
    if shots:
        Path(shots).mkdir(parents=True, exist_ok=True)
    report_path = tmp_path / "report.json"
    manifest = {
        # 前两对给 DNG+JPG，后两对只给 JPG：两种都有。
        "mixed": [str(p) for pair in pairs[:2] for p in pair] + [str(pair[1]) for pair in pairs[2:]],
        "mixedCount": 4,
        "jpgOnlyStems": [pair[1].stem for pair in pairs[2:]],
        "allDng": [str(p) for pair in pairs for p in pair],
        "allDngCount": 4,
        "pairs": [{"stem": dng.stem, "dng": str(dng), "jpg": str(jpg)} for dng, jpg in pairs],
        "shotsDir": shots,
        "phase": os.environ.get("GXR_GRID_FORMAT_PHASE", "after"),
        "reportPath": str(report_path),
    }
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    result = _drive(DRIVER, manifest_path, tmp_path, "", timeout=900)
    check(report_path.is_file(), "driver wrote its report")
    report = json.loads(report_path.read_text(encoding="utf-8"))
    check(result.returncode == 0 and report.get("error") is None, f"driver completed without error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    return {**report["steps"], "flowErrors": report["flowErrors"]}


def _badges_ok(grid: dict[str, Any], what: str) -> None:
    for i, cell in enumerate(grid["cells"]):
        check(cell["badge"] == cell["want"], f"{what} cell {i}: top-right badge reads {cell['want']}: {cell}")
        check(cell["topRight"] is True and cell["small"] is True, f"{what} cell {i}: the badge is a small pill in the top-right corner: {cell}")
        check(cell["badges"] == 1 and cell["blText"] == "", f"{what} cell {i}: one format badge, nothing at the bottom left: {cell}")
        check(cell["ariaFormat"] == cell["want"], f"{what} cell {i}: the screen-reader name says the format: {cell}")


def _bar(grid: dict[str, Any], texts: list[str], pressed: int, what: str) -> None:
    bar = grid["bar"]
    check(bar is not None and bar["shown"] is True and bar["aboveGrid"] is True, f"{what}: the filter row shows above the grid: {bar}")
    check([c["text"] for c in bar["chips"]] == texts, f"{what}: filter chips with counts: {bar['chips']}")
    want = ["true" if i == pressed else "false" for i in range(len(texts))]
    check([c["pressed"] for c in bar["chips"]] == want, f"{what}: the chosen chip is pressed: {bar['chips']}")


def _flow(steps: dict[str, Any], name: str) -> dict[str, Any]:
    check(name in steps and not steps["flowErrors"].get(name), f"{name} flow completed: {steps['flowErrors']}")
    return steps[name]


MIXED = ["全部 4", "DNG 2", "JPG 2"]


@pytest.mark.parametrize("name", ["phone", "computer"])
def test_mobile_grid_format_badges_and_filter(steps: dict[str, Any], name: str) -> None:
    flow = _flow(steps, name)
    mixed = flow["mixed"]
    check(mixed["count"] == 4, f"{name}: 4 tiles: {mixed['count']}")
    check(sorted(c["want"] for c in mixed["cells"]) == ["DNG", "DNG", "JPG", "JPG"], f"{name}: two DNG tiles and two JPG-only tiles")
    _badges_ok(mixed, f"{name} mixed")
    _bar(mixed, MIXED, 0, f"{name} mixed")
    dng = flow["dng"]
    check(dng["count"] == 2 and all(c["want"] == "DNG" for c in dng["cells"]), f"{name}: DNG hides the JPG-only tiles: {dng['cells']}")
    _badges_ok(dng, f"{name} DNG")
    _bar(dng, MIXED, 1, f"{name} DNG")
    all_dng = flow["allDng"]
    check(all_dng["count"] == 4, f"{name} all-DNG: 4 tiles")
    _badges_ok(all_dng, f"{name} all-DNG")
    no_bar = all_dng["bar"] is not None and all_dng["bar"]["shown"] is False
    check(no_bar, f"{name}: no filter row when every photo has a DNG: {all_dng['bar']}")


def test_mobile_grid_format_phone_back_to_all(steps: dict[str, Any]) -> None:
    phone = _flow(steps, "phone")
    check(phone["all"]["count"] == 4, f"phone: 全部 shows all four again: {phone['all']['count']}")
    _bar(phone["all"], MIXED, 0, "phone 全部")


def test_mobile_grid_format_computer_keyboard_selection_and_editor(steps: dict[str, Any]) -> None:
    pc = _flow(steps, "computer")
    chips = pc["mixed"]["bar"]["chips"]
    check(all(c["tag"] == "BUTTON" and c["tab"] >= 0 for c in chips), f"computer: filter chips are tabbable buttons: {chips}")
    check(pc["focusKept"] == "dng", f"computer: Enter on 「DNG」 applies it and keeps focus there: {pc['focusKept']}")
    picked = (pc["selectAll"], pc["exportLabel"])
    check(picked == ("已选 2 张", "导出 2 张"), f"select-all picks only visible tiles: {picked}")
    check(pc["afterAll"] == "已选 2 张", f"switching to 全部 keeps the selection: {pc['afterAll']}")
    check(pc["afterJpg"] == "已选 0 张", f"switching to JPG drops the hidden photos from the selection: {pc['afterJpg']}")
    ed = pc["editor"]
    check(ed["start"] == "1 / 2", f"editor position counts the filtered set: {ed['start']}")
    check(ed["right1"] == "2 / 2" and ed["right2"] == "2 / 2" and ed["left"] == "1 / 2", f"editor ←/→ stays inside the filter: {ed}")
    check(ed["ids"] == [1, 1, 0], f"editor ←/→ visits only the DNG photos: {ed['ids']}")
    check(pc["backFilter"] == "dng", f"back in the grid the filter is still DNG: {pc['backFilter']}")


def test_mobile_grid_format_computer_filmstrip_badges(steps: dict[str, Any]) -> None:
    """owner-polish-1201: the editor filmstrip carries the same top-right DNG / JPG badge as the grid tiles."""
    strip = _flow(steps, "computer")["filmstrip"]
    check(len(strip) == 4, f"computer filmstrip under 全部 shows all four photos: {len(strip)}")
    check(sorted(c["want"] for c in strip) == ["DNG", "DNG", "JPG", "JPG"], "filmstrip: two DNG and two JPG-only photos")
    check(sum(1 for c in strip if c["cur"]) == 1, f"filmstrip: one current-photo highlight: {strip}")
    for i, cell in enumerate(strip):
        check(cell["badge"] == cell["want"], f"filmstrip cell {i}: top-right badge reads {cell['want']}: {cell}")
        check(cell["badges"] == 1 and cell["topRight"] is True, f"filmstrip cell {i}: one badge in the top-right corner: {cell}")
        check(cell["insideRing"] is True, f"filmstrip cell {i}: the badge sits inside the current-photo ring: {cell}")
        check(cell["small"] is True and cell["fontPx"] >= 10, f"filmstrip cell {i}: small but legible (>= 10 px): {cell}")


def test_mobile_grid_format_paste_to_group_follows_the_filter(steps: dict[str, Any]) -> None:
    """Review P1: the post-copy sheet and the editor's 「套用到这一组」 only count and edit photos the filter shows."""
    paste = _flow(steps, "paste")
    grid = paste["gridGroup"]
    check(grid == {"cnt": "2 张", "size": 2, "hiddenShown": False}, f"DNG filter: the group header shows the 2 visible photos: {grid}")
    sheet = paste["sheet"]
    check(sheet["group"] == "这张所在的一组 · 2 张", f"post-copy sheet counts the same 2 photos as the grid: {sheet}")
    one_other = sheet["apply"] == "套用到这一组（1 张）" and sheet["enabled"] is True
    check(one_other, f"post-copy sheet applies to the 1 other visible photo: {sheet}")
    check(paste.get("sheetConfirm") == "套用到这一组的 1 张？", f"post-copy confirm: {paste.get('sheetConfirm')}")
    check(paste["menu"]["detail"].endswith(" · 2 张"), f"editor ⋯ 「套用到这一组」 detail counts 2: {paste['menu']}")
    check(paste["menu"]["confirm"] == "套用到这一组的 1 张？", f"editor ⋯ confirm targets 1 photo: {paste['menu']}")
    edits = paste["edits"]
    check(edits["targetAfterSheet"] == 0.7 and edits["targetEv"] == 0.7, f"the visible photo in the group got the exposure: {edits}")
    check(edits["hiddenAfterSheet"] == 0 and edits["hiddenEv"] == 0, f"the hidden JPG-only photo stays unedited: {edits}")
    check(edits["hiddenRevKept"] is True, f"the hidden photo's rev is untouched: {edits}")
    check(paste["pencilsAll"] == 2, f"back on 全部 only the source and the visible target carry the pencil: {paste['pencilsAll']}")
