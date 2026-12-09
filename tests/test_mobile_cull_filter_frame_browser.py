"""挑片闭环、单张直进大图、胶片条与网格联动筛选、工具栏一级边框与触屏长按拦截端到端测试。"""

from __future__ import annotations

import json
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
DRIVER = REPO / "tests" / "support" / "mobile_cull_filter_frame_browser.mjs"


def _synth_jpg(path: Path, tint: tuple[int, int, int]) -> None:
    ys, xs = np.mgrid[0:600, 0:900]
    rgb = np.zeros((600, 900, 3), dtype=np.uint8)
    rgb[..., 0] = np.clip(tint[0] + (xs * 120 // 900), 0, 255).astype(np.uint8)
    rgb[..., 1] = np.clip(tint[1] + (ys * 120 // 600), 0, 255).astype(np.uint8)
    rgb[..., 2] = np.clip(tint[2] + 50, 0, 255).astype(np.uint8)
    Image.fromarray(rgb).save(path, quality=88)


def test_mobile_cull_filter_frame_and_touch_browser(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    folder = tmp_path / "photos"
    folder.mkdir()
    photos: list[str] = []
    for idx, tint in enumerate(((30, 50, 90), (80, 40, 60), (45, 85, 50)), start=1):
        p = folder / f"R999400{idx}.JPG"
        _synth_jpg(p, tint)
        photos.append(str(p))

    out = tmp_path / "cull-report.json"
    manifest = tmp_path / "cull-manifest.json"
    manifest.write_text(json.dumps({"photos": photos, "out": str(out)}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=300)
    if result.returncode != 0 or not out.is_file():
        pytest.fail(f"cull browser driver failed\n{result.stdout[-1200:]}\n{result.stderr[-1200:]}", pytrace=False)

    report: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    check(report.get("error") is None, f"driver error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    check(report["ok"] is True, "driver finished ok")

    facts = report["facts"]
    check(facts["singleAutoOpen"] == {"entered": True, "stayedGrid": True}, f"singleAutoOpen: {facts['singleAutoOpen']}")
    check(
        facts["touchCheck"] == {"earlyPrevented": True, "readyWhileHeld": True, "clearedOnUp": True, "menuOpen": True},
        f"touchCheck: {facts['touchCheck']}",
    )

    desk = facts["desk"]
    check(desk["hasStartCull"] is True and desk["hasExportKeepBefore"] is False, f"grid initial cull acts: {desk}")
    check(desk["themeFlow"] == ["dark", "light", "light", "dark"], f"theme toggle flow: {desk['themeFlow']}")
    check(desk["pickFilterLabels"] == ["全部 3", "未选 1", "保留 1", "排除 1"], f"pick filter labels: {desk['pickFilterLabels']}")
    check(desk["navCullCount"] == 0 and desk["bannerCount"] == 0, f"nav-cull/banner removed: {desk}")
    check(desk["cullModeEntered"] == "1" and desk["dockZeroOverlap"] is True, f"stage-dock & cull mode: {desk}")
    check(desk["undoVisibleAfterPick"] is True and desk["undoRestoredPick"] == "false", f"inline undo after auto-advance: {desk}")
    check(desk["zoomedByBtn"] is True and desk["resetByKey"] is True, f"1:1 zoom & Z key: {desk}")
    acts = desk["stageMenuActs"]
    check(
        "stage-menu-pick-keep" in acts
        and "stage-menu-pick-reject" in acts
        and "stage-menu-pick-clear" in acts
        and acts.index("stage-menu-pick-keep") < acts.index("stage-menu-compare"),
        f"stage context menu cull rows: {acts}",
    )
    check(desk["dialVisible"] is True and desk["contrastLabel"] == "对比" and desk["resetLabel"] == "还原", f"dial/copy: {desk}")
    check(
        desk["editAutoKeepPos"] == "留 1/1" and desk["showAllBtnVisible"] is True and desk["editResetAllPos"] == "1 / 3",
        f"cull->edit auto keep narrow & show-all: {desk}",
    )
    check(desk["framedKeptOnHold"] is True and desk["framedHoldShift"] <= 0.5, f"framed compare-hold stability: {desk}")
    check(desk["advancedDistinct"] is True, f"cull auto-advance: {desk}")
    check(desk["rejectToastHasCardNote"] is True, f"grid first reject toast card note missing: {desk}")
    check(desk["editorRejectToastRepeated"] is False, f"reject toast should not repeat in same session: {desk}")
    check(desk["filmFilterVisible"] is True and desk["keepFilmCells"] == 1 and desk["keepPosText"] == "1 / 1", f"filmstrip keep filter: {desk}")
    check(desk["rejectAttr"] == "reject", f"filmstrip reject attr: {desk}")
    check(desk["revsAfterCull"] == [0, 0, 0], f"pick must not bump rev: {desk['revsAfterCull']}")
    check(
        desk["deskTools"]
        == [
            {"tool": "adjust", "label": "调整"},
            {"tool": "recipe", "label": "配方"},
            {"tool": "crop", "label": "裁剪"},
            {"tool": "frame", "label": "边框"},
            {"tool": "more", "label": "更多"},
        ],
        f"desktop 5-tool order/labels: {desk['deskTools']}",
    )
    check(desk["deskToolbarOverflow"] is False and desk["moreEdited"] is False, f"desktop toolbar overflow/dot: {desk}")
    check(desk["exportKeepText"] == "导出 1" and desk["gridKeepBadge"] == 1 and desk["gridRejectBadge"] == 1, f"grid badges/export: {desk}")
    check(desk["restoredKeep"] == 1 and desk["restoredReject"] == 1, f"draft restore pick: {desk}")

    phone = facts["phone"]
    geo = phone["phoneGeo"]
    check(geo["layout"] == "phone-portrait", f"phone layout: {geo}")
    check(geo["navOverflow"] is False and geo["tbOverflow"] is False, f"phone 390px overflow: {geo}")
    check(geo["saveRight"] is not None and geo["saveRight"] <= 390.5, f"phone save-btn inside 390px: {geo}")
    check([b["tool"] for b in geo["btns"]] == ["recipe", "adjust", "crop", "frame", "more"], f"phone 5-tool order: {geo['btns']}")
    check(all(b["w"] >= 44 and b["h"] >= 44 and b["labH"] <= 18 for b in geo["btns"]), f"phone 5-tool hit target/single-line: {geo['btns']}")
    check(
        phone["phoneDockHitOk"] is True
        and phone["phoneFilterCount"] == 0
        and phone["stageJumpPx"] == 0
        and phone["phoneKeepOn"] == "true"
        and phone["phoneKeepOnlyPos"] == "留 1/1"
        and phone["phoneNextDisabledInKeep"] is True
        and phone["phoneFrameOpened"] is True,
        f"phone dock, zero stage jump & frame: {phone}",
    )
    lgeo = phone["phoneLandGeo"]
    check(lgeo["tbOverflow"] is False and lgeo["wrapScrollable"] is True, f"phone landscape toolbar scroll: {lgeo}")
    check(all(b["w"] >= 44 and b["h"] >= 44 and b["labH"] <= 18 for b in lgeo["btns"]), f"phone landscape 5-tool hit target: {lgeo['btns']}")
    check(phone["phoneLandMoreOpened"] is True, f"phone landscape more sheet open: {phone}")
