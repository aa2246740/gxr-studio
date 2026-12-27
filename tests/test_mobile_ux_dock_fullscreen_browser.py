"""UX #1 真实浏览器验收测试（browser_serial）。

覆盖电脑 1407×882、矮窗口 1093×614、iPad 横屏 1180×820、iPad 竖屏 1024×1366、手机竖屏 390×844：
1. 进入 crop / frame / stamp 时 `.ipad-dock` 收起为 ~36 px 细栏，`.stage` 与 3:2 裁剪框明显增大；
2. 电脑悬停与点击 `[data-act="dock-peek-toggle"]` 以零重排浮层展开（`.stage` 与裁剪框 Δ = 0 px），保持 `:focus-within` 与弹层保护；
3. 浮层内选配方、切 LUT、点胶片条有效；点外部或按 Esc 优先关闭浮层而不离开编辑器；
4. 细栏 `‹` / `›` 步进切换照片与边界禁用准确；
5. 顶栏 `[data-act="full-view"]` 与 `F` / `Esc` 完全同步，退出全屏恢复原工具与紧凑态；
6. 手机竖屏（390×844）不挂载 `.ipad-dock` 与 `[data-act="full-view"]`，顶栏不溢出，128 pt 单带不变。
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
DRIVER = REPO / "tests" / "support" / "mobile_ux_dock_fullscreen_browser.mjs"


def _synth_photo(path: Path, w: int, h: int, tint: tuple[int, int, int]) -> None:
    ys, xs = np.mgrid[0:h, 0:w]
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    rgb[..., 0] = np.clip(tint[0] + (160 * xs / w), 0, 255).astype(np.uint8)
    rgb[..., 1] = np.clip(tint[1] + (160 * ys / h), 0, 255).astype(np.uint8)
    rgb[..., 2] = np.clip(tint[2] + 60 * (((xs // 200) + (ys // 200)) % 2), 0, 255).astype(np.uint8)
    Image.fromarray(rgb).save(path, quality=88)


def _write_minimal_cube(path: Path) -> None:
    lines = ['TITLE "TestWarm"', "LUT_3D_SIZE 2"]
    for b in (0, 1):
        for g in (0, 1):
            for r in (0, 1):
                lines.append(f"{min(1.0, r * 0.94 + 0.04):.4f} {g:.4f} {b * 0.92:.4f}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _build_fixture(tmp_path: Path) -> dict[str, Any]:
    lut_path = tmp_path / "test_warm.cube"
    _write_minimal_cube(lut_path)

    # 优先用本地 card250 实拍 DNG+JPG+DAT 以同时覆盖配方卡切换与配方筛选面板；无样本时自动退回合成 3:2 JPG。
    try:
        from gxr_studio.camdata import calib_export, store
        from support.mobile_ui_calib import pack_files
        from test_g250 import _need_g185_or_g250
        from test_mobile_camera_recipe_browser import _card250_pair

        raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
        pairs = [_card250_pair(i) for i in (1, 2, 3)]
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
            "lut": str(lut_path),
        }
    except pytest.skip.Exception:
        folder = tmp_path / "photos"
        folder.mkdir(exist_ok=True)
        tints = [(40, 50, 90), (80, 40, 60), (30, 80, 70)]
        files: list[str] = []
        stems: list[str] = []
        for idx, tint in enumerate(tints, start=1):
            stem = f"R999200{idx}"
            p = folder / f"{stem}.JPG"
            _synth_photo(p, 3000, 2000, tint)
            files.append(str(p))
            stems.append(stem)
        return {
            "files": files,
            "stems": stems,
            "count": len(stems),
            "pack": None,
            "hasDat": False,
            "lut": str(lut_path),
        }


def test_mobile_ux_dock_collapse_peek_and_fullscreen(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    fixture = _build_fixture(tmp_path)
    out = tmp_path / "ux-dock-fullscreen-report.json"
    manifest = tmp_path / "ux-dock-fullscreen-manifest.json"
    manifest.write_text(json.dumps({**fixture, "out": str(out)}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=600)
    if result.returncode != 0 or not out.is_file():
        err = json.loads(out.read_text(encoding="utf-8")).get("error") if out.is_file() else None
        pytest.fail(f"ux dock fullscreen driver failed: {err}\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}", pytrace=False)

    report: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    dump = os.environ.get("GXR_UX_DOCK_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    check(report.get("error") is None, f"driver error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")

    # 1. Computer 1407x882
    pc = report["surfaces"]["computer"]
    check(pc["adjust"]["layout"] == "ipad-landscape", f"computer layout: {pc['adjust']['layout']}")
    check(pc["adjust"]["dockCompact"] == "0" and pc["adjust"]["dockRect"]["h"] >= 220, f"adjust expanded dock: {pc['adjust']['dockRect']}")
    check(pc["crop"]["dockCompact"] == "1" and pc["crop"]["screenDockCompact"] == "1", f"crop compact flags: {pc['crop']}")
    check(35 <= pc["crop"]["dockRect"]["h"] <= 37, f"crop dock height ~36px: {pc['crop']['dockRect']}")
    check(pc["crop"]["rstripRect"] is None and pc["crop"]["filmRect"] is None, "compact dock hides strips from hit-testing")

    gain = pc["gain1407"]
    check(gain["stageGainPx"] >= 190, f"1407x882 stage gain >= 190px: {gain}")
    check(gain["box32AreaGainPct"] >= 40, f"1407x882 3:2 crop box area gain >= 40%: {gain}")

    # Hover peek + zero reflow + hover-out + :focus-within + Escape order
    ph = pc["peekHover"]
    check(ph["dockCompact"] == "1" and ph["dockPeek"] == "1" and ph["peekExpanded"] == "true", f"hover peek opened: {ph}")
    check(ph["railChev"] == "▾" and ph["rstripVisible"] and ph["filmVisible"], f"hover peek visuals: {ph}")
    check(ph["stageDeltaH"] == 0 and all(v == 0 for v in ph["cboxDelta"].values()), f"zero stage/crop reflow on peek: {ph}")
    check(pc["afterHoverOut"]["dockPeek"] == "0" and pc["afterHoverOut"]["railChev"] == "▴", "hover out closes peek")
    check(pc["focusWithinStayedOpen"] is True, ":focus-within prevents hover-out auto-close")

    esc_peek = pc["afterEscPeek"]
    check(
        esc_peek["screenName"] == "editor"
        and esc_peek["activeTool"] == "crop"
        and esc_peek["dockPeek"] == "0"
        and esc_peek["dockCompact"] == "1",
        f"Escape closes peek without leaving editor/crop: {esc_peek}",
    )
    check(esc_peek["focusedAct"] == "dock-peek-toggle", f"Escape restores focus to rail toggle: {esc_peek}")

    # Click peek + recipe pick + filter sheet Esc order + LUT label + outside click + filmstrip switch
    cp = pc["clickPeekOpened"]
    check(cp["dockPeek"] == "1" and cp["stageDeltaH"] == 0 and cp["cboxDeltaW"] == 0 and cp["cboxDeltaH"] == 0, f"click peek zero reflow: {cp}")
    if fixture["hasDat"]:
        check(pc["peekRecipePick"]["changed"] and pc["peekRecipePick"]["stillPeeking"], f"recipe pick in peek: {pc['peekRecipePick']}")
        fs = pc["peekFilterSheetEsc"]
        check(fs["peekWithSheet"] and fs["sheetGone"] and fs["peekAfterSheetEsc"], f"filter sheet Esc preserves peek: {fs}")
    check(str(pc["peekLutLabel"]).startswith("LUT · "), f"LUT rail label synced: {pc['peekLutLabel']}")
    check(pc["outsideClickClosed"] is True, "outside click dismisses peek")
    check(pc["outsideStageDragCropUnchanged"] is True, "outside stage drag (>4px) dismisses peek without panning or committing crop")
    check(pc["filmstripSwitched"] is True, "filmstrip click inside peek switches photo")

    # Rail stepper
    st = pc["railStepper"]
    check(st["atFirst"]["count"] == "1 / 3" and st["atFirst"]["prevDisabled"] and not st["atFirst"]["nextDisabled"], f"rail first photo: {st}")
    check(
        st["atSecond"]["count"] == "2 / 3" and not st["atSecond"]["prevDisabled"] and not st["atSecond"]["nextDisabled"],
        f"rail second photo: {st}",
    )
    check(st["returnedToFirst"] is True, "rail prev returned to first photo")

    # More / Frame / Stamp
    mfs = pc["moreFrameStamp"]
    check(mfs["moreCompact"] == "0", f"more restores normal dock: {mfs}")
    check(
        mfs["frameCompact"] == "1" and 35 <= mfs["frameDockH"] <= 37 and mfs["frameStageH"] > mfs["moreStageH"] + 180, f"frame compact: {mfs}"
    )
    check(
        mfs["stampCompact"] == "1" and 35 <= mfs["stampDockH"] <= 37 and mfs["stampStageH"] > mfs["moreStageH"] + 180, f"stamp compact: {mfs}"
    )

    # Full-view toggle + F + Esc
    fv = pc["fullView"]
    check(
        fv["pre"]["label"] == "全屏" and fv["pre"]["pressed"] == "false" and fv["pre"]["title"] == "全屏看图（F）",
        f"pre full-view: {fv['pre']}",
    )
    check(fv["pre"]["leftOfHdr"] is True, f"full-view button sits left of HDR: {fv['pre']}")
    check(
        fv["inFull"]["collapsed"] == "1"
        and fv["inFull"]["label"] == "退出全屏"
        and fv["inFull"]["pressed"] == "true"
        and fv["inFull"]["title"] == "退出全屏（F / Esc）"
        and fv["inFull"]["dockHidden"]
        and fv["inFull"]["bandHidden"]
        and fv["inFull"]["stageW"] >= 1400,
        f"in full-view: {fv['inFull']}",
    )
    check(
        fv["afterEsc"]["screen"] == "editor"
        and fv["afterEsc"]["collapsed"] == "0"
        and fv["afterEsc"]["label"] == "全屏"
        and fv["afterEsc"]["pressed"] == "false"
        and fv["afterEsc"]["tool"] == "crop"
        and fv["afterEsc"]["dockCompact"] == "1",
        f"Esc exits full-view back to crop compact: {fv['afterEsc']}",
    )
    check(
        fv["afterFIn"]["collapsed"] == "1" and fv["afterFIn"]["label"] == "退出全屏" and fv["afterFIn"]["pressed"] == "true",
        f"F sync: {fv['afterFIn']}",
    )
    check(
        fv["afterBtnOut"]["collapsed"] == "0"
        and fv["afterBtnOut"]["label"] == "全屏"
        and fv["afterBtnOut"]["tool"] == "crop"
        and fv["afterBtnOut"]["dockCompact"] == "1",
        f"button exit full-view restores crop compact: {fv['afterBtnOut']}",
    )

    # Short window (1093x614)
    sw = pc["shortWindow"]
    check(sw["cropCompact"] == "1" and 35 <= sw["cropDockH"] <= 37 and sw["stageGainPx"] >= 135, f"short window compact: {sw}")

    # 2. iPad landscape (1180x820) & iPad portrait (1024x1366)
    for key, want_layout in (("ipadLandscape", "ipad-landscape"), ("ipadPortrait", "ipad-portrait")):
        pad = report["surfaces"][key]
        check(pad["layout"] == want_layout, f"{key} layout: {pad['layout']}")
        check(pad["cropCompact"] == "1" and 35 <= pad["cropDockH"] <= 37 and pad["stageGainPx"] >= 190, f"{key} compact crop: {pad}")
        check(
            pad["peek"]["opened"]
            and pad["peek"]["stageDeltaH"] == 0
            and pad["peek"]["cboxDeltaW"] == 0
            and pad["peek"]["cboxDeltaH"] == 0
            and pad["peek"]["closedByToggle"],
            f"{key} zero-reflow peek: {pad['peek']}",
        )
        if key == "ipadPortrait":
            check(
                pad["peek"]["clearsBand"] is True and pad["peek"]["clearsToolbar"] is True,
                f"ipadPortrait peek above band/toolbar: {pad['peek']}",
            )
        check(
            pad["frame"]["compact"] == "1"
            and 35 <= pad["frame"]["dockH"] <= 37
            and pad["frame"]["stageTapClosedPeek"]
            and pad["frame"]["stageTapKeptPanels"]
            and pad["frame"]["nextStageTapWorked"],
            f"{key} frame compact & stage tap dismisses peek without swallowing next gesture: {pad['frame']}",
        )
        check(
            pad["fullView"]["noComputerTitle"]
            and pad["fullView"]["inCollapsed"] == "1"
            and pad["fullView"]["inLabel"] == "退出全屏"
            and pad["fullView"]["inDockHidden"]
            and pad["fullView"]["outCollapsed"] == "0"
            and pad["fullView"]["outLabel"] == "全屏"
            and pad["fullView"]["outTool"] == "frame"
            and pad["fullView"]["outCompact"] == "1",
            f"{key} full-view: {pad['fullView']}",
        )

    # 3. Phone portrait (390x844) untouched
    phone = report["surfaces"]["phone"]
    check(phone["layout"] == "phone-portrait", f"phone layout: {phone}")
    check(not phone["dockAttachedRecipe"] and not phone["dockAttachedCrop"], f"phone has no .ipad-dock: {phone}")
    check(not phone["fullBtnAttachedRecipe"] and not phone["fullBtnAttachedCrop"], f"phone has no full-view button: {phone}")
    check(not phone["navOverflowRecipe"] and not phone["navOverflowCrop"], f"phone top bar no overflow: {phone}")
    check(phone["bandHeightRecipe"] == 128 and phone["bandHeightCrop"] == 128, f"phone 128pt band unchanged: {phone}")
