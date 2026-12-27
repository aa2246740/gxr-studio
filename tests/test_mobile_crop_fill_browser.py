"""裁剪页「框居中尽量大、移动照片」（UNIT-crop-fill-view，2026-12-03 机主定变体 A）的真浏览器验收。

- 手机竖屏 390×844、手机横屏 844×390、iPad 1180×820、电脑 1407×882：横图（3:2）和竖图（2:3）在每档比例和横竖下，
  框在 .pv 里居中、至少一边贴着 20 px 边距（±2 px），框里不露空；
- 手机竖屏（触摸）和电脑（鼠标、滚轮、键盘）：拖角松手回弹、提交的框 = 松手时的框；平移到边有橡皮筋；
  捏合 / Ctrl+滚轮放大收紧、缩小放宽到照片边；收紧后在边距上往外拖手柄放宽（锁比例不变、自由只长一维）；
  放大后换比例留在原中心；拉直时框不动、−45°..45° 每帧不露空；长按看原图视图不变；
  拖到一半换工具 / 改窗口 / 换照片都不提交；「原始」一步回到整张；
- 没有 WebGPU（静态画布）和半格双联照片也照样能裁。

照片是测试自己画的（横图、竖图、带黑缝的半格双联），不读相机样本；墙钟相关的断言（回弹 ≤ 400 ms、WebKit 帧间隔）在
``test_mobile_crop_refit_timing`` 里，标 ``exclusive``。
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from support.export_pipeline_cases import check
from support.speed import speed_budgets
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_crop_fill_browser.mjs"


def _card(path: Path, w: int, h: int, seam: tuple[int, int] | None = None) -> None:
    """有渐变和网格线的测试图（看得出平移和缩放），半格双联在 2088–2199 列留黑缝。"""
    ys, xs = np.mgrid[0:h, 0:w]
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    rgb[..., 0] = (255 * xs / w).astype(np.uint8)
    rgb[..., 1] = (255 * ys / h).astype(np.uint8)
    rgb[..., 2] = (128 + 100 * (((xs // 200) + (ys // 200)) % 2)).astype(np.uint8)
    rgb[(xs % (w // 12)) < 3] = 255
    rgb[(ys % (h // 12)) < 3] = 255
    if seam:
        rgb[:, seam[0] : seam[1] + 1] = 0
    Image.fromarray(rgb).save(path, quality=88)


def _photos(tmp_path: Path) -> dict[str, Any]:
    folder = tmp_path / "photos"
    folder.mkdir()
    _card(folder / "R9991001.JPG", 3000, 2000)
    _card(folder / "R9991002.JPG", 2000, 3000)
    _card(folder / "R9991003.JPG", 4288, 2848, seam=(2088, 2199))
    return {
        "files": [str(folder / f"R999100{i}.JPG") for i in (1, 2, 3)],
        "land": "R9991001",
        "port": "R9991002",
        "diptych": "R9991003",
    }


def _prereq() -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")


def _run(tmp_path: Path, extra: dict[str, Any], *, timeout: int = 1500) -> dict[str, Any]:
    _prereq()
    out = tmp_path / "crop-fill-report.json"
    manifest = tmp_path / "crop-fill-manifest.json"
    manifest.write_text(json.dumps({**_photos(tmp_path), **extra, "out": str(out)}), encoding="utf-8")
    result = _drive(DRIVER, manifest, tmp_path, "", timeout=timeout)
    if result.returncode != 0 or not out.is_file():
        pytest.fail(f"crop fill driver failed\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}", pytrace=False)
    report: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
    check(report.get("error") is None, f"crop fill driver raised: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    return report


def _fill_ok(fill: dict[str, Any], what: str) -> None:
    check(fill["touch"] <= 2 and fill["centred"] and fill["inside"], f"{what}: box centred and filling to the margin: {fill}")


def test_mobile_crop_fill_gestures_and_edges(tmp_path: Path) -> None:
    report = _run(tmp_path, {"webkit": False})

    rows = report["fill"]
    check(len(rows) == 4 * 2 * 13, f"4 surfaces x 2 photos x 13 presets ({len(rows)})")
    layouts = {row["surface"]: row["layout"] for row in rows}
    check(layouts["phone"] == "phone-portrait" and layouts["phoneLand"] == "phone-landscape", f"phone layouts: {layouts}")
    check(layouts["ipad"].startswith("ipad") and layouts["desk"].startswith("ipad"), f"iPad / computer layouts: {layouts}")
    for row in rows:
        what = f"{row['surface']} {row['photo']} {row['preset']} {row['orient']}"
        _fill_ok(row, what)
        check(row["covered"], f"{what}: no empty area inside the box")

    for kind in ("phone", "desk"):
        g = report["gestures"][kind]
        s = g["shrink"]
        check(0.35 <= s["widthRatio"] <= 0.5, f"{kind}: corner drag shrinks the box to about 40% ({s['widthRatio']})")
        check(
            s["animated"] and s["committedEqualsRelease"] and s["revDelta"] == 1,
            f"{kind}: refit animates, commits the release rect once: {s}",
        )
        check(s["uncovered"] == 0, f"{kind}: no empty area during shrink + refit")
        _fill_ok(s["fill"], f"{kind} after refit")

        p = g["panToEdge"]
        check(p["atEdge"] and p["sameSize"] and p["revDelta"] == 1 and p["uncovered"] == 0, f"{kind}: pan stops at the photo edge: {p}")
        check(p["rubberShift"] > 5, f"{kind}: rubber band past the edge ({p['rubberShift']} px)")
        _fill_ok(p["fill"], f"{kind} after pan")

        z = g["zoom"]
        check(z["inTighter"] and z["inRevDelta"] == 1, f"{kind}: zoom in tightens: {z}")
        check(
            z["outLooser"] and z["outReachesPhotoEdge"] and z["ratioHeld"] and z["uncovered"] == 0,
            f"{kind}: zoom out loosens to the photo edge: {z}",
        )

        h = g["handleOutAtMargin"]
        check(h["startTouchesMargin"] and h["looser"] and h["photoShrankLive"], f"{kind}: handle dragged out at the margin loosens live: {h}")
        check(
            h["edgePinned"] and h["ratioHeld"] and h["uncovered"] == 0 and h["revDelta"] == 1,
            f"{kind}: box stays in the margin, ratio held: {h}",
        )

        r = g["handleOutWithRoom"]
        check(
            r["roomAtStart"] and r["grewOnScreenThenScaled"] and r["bottomReachedMargin"],
            f"{kind}: grows on screen first, then scales the photo: {r}",
        )
        check(r["heightGrew"] and r["widthSame"] and r["maxStepPx"] < 16 and r["uncovered"] == 0, f"{kind}: free grows one axis, no hitch: {r}")

        pr = g["presetRecentre"]
        check(pr["keptCentreOrEdge"] and pr["notCentred"], f"{kind}: preset change keeps the crop centre: {pr}")
        _fill_ok(pr["fill"], f"{kind} after preset change")
        _fill_ok(g["flipFill"], f"{kind} after orientation flip")

        st = g["straightenZoomed"]
        check(
            abs(st["angle"]) > 0.5 and st["boxDriftPx"] <= 1 and st["uncovered"] == 0 and st["releaseJumpPx"] <= 2,
            f"{kind}: straighten keeps the box still: {st}",
        )

        hz = g["holdZoomed"]
        check(hz["holding"] and hz["sameView"] and hz["zoomed"], f"{kind}: long-press original keeps the zoomed view: {hz}")

        it = g["interruptTab"]
        check(it["revDelta"] == 0 and it["sameCrop"] and it["mediaCleared"], f"{kind}: leaving crop mid-drag commits nothing: {it}")
        _fill_ok(it["fillBack"], f"{kind} back in crop")
        ir = g["interruptResize"]
        check(ir["revDelta"] == 0 and ir["sameCrop"], f"{kind}: resize mid-drag commits nothing: {ir}")
        _fill_ok(ir["fill"], f"{kind} after resize")
        _fill_ok(ir["fillRestored"], f"{kind} after resize back")
        ia = g["interruptAnim"]
        check(ia["committed"] and ia["mediaCleared"], f"{kind}: leaving mid-refit is clean: {ia}")
        _fill_ok(ia["fillBack"], f"{kind} back after mid-refit")
        ip = g["interruptPhoto"]
        check(ip["changedPhoto"] and ip["revDelta"] == 0 and ip["sameCrop"], f"{kind}: changing photo mid-drag commits nothing: {ip}")

        rr = g["raceRefitRuler"]
        check(rr["refitAtPress"] and rr["settledAtPress"], f"{kind}: pressing the ruler mid-refit ends the refit at once: {rr}")
        check(
            abs(rr["angle"]) > 0.3 and rr["boxDriftPx"] <= 1 and rr["uncovered"] == 0,
            f"{kind}: box stays put while straightening right after a refit: {rr}",
        )
        _fill_ok(rr["fill"], f"{kind} after straighten during refit")
        rb = g["raceBoost"]
        if rb["mode"] != "still":
            check(rb["boosted"] is not None and rb["boosted"] > 1, f"{kind}: zooming in raises the GPU present boost: {rb}")
            check(rb["afterSwap"] == 1, f"{kind}: changing photo resets the present boost: {rb}")

        o = g["original"]
        check(o["whole"] and o["revDelta"] == 1, f"{kind}: 原始 returns to the whole photo in one step: {o}")
        _fill_ok(o["fill"], f"{kind} after 原始")

    desk = report["gestures"]["desk"]
    sw = desk["straightenSweep"]
    check(
        abs(sw["angleReached"]) >= 44.9 and sw["uncovered"] == 0 and sw["frames"] > 100,
        f"−45°..45° sweep with pan and zoom keeps the box covered: {sw}",
    )
    w = desk["wheel"]
    check(
        w["tighter"] and w["revDelta"] == 1 and w["boxDriftPx"] <= 1 and w["uncovered"] == 0,
        f"Ctrl+wheel zooms the photo, box fixed, one commit: {w}",
    )
    check(w["keyLooser"] and w["keyRevDelta"] == 1 and w["plainPans"], f"− key loosens, plain wheel pans: {w}")
    rw = desk["raceWheelRuler"]
    check(rw["replyAfterMove"], f"the wheel commit landed while the ruler was held still (race exercised): {rw}")
    check(rw["wheelCommitted"] and abs(rw["held"]) > 0.3, f"wheel zoom commits and the ruler moved: {rw}")
    check(
        abs(rw["heldAfterReply"] - rw["held"]) < 0.05 and abs(rw["saved"] - rw["held"]) < 0.05,
        f"a wheel commit landing while the ruler is held keeps and saves the held angle: {rw}",
    )
    check(report["gestures"]["phone"]["zoom"]["minScaleDuringRubber"] is not None, "pinch rubber band recorded")

    still = report["gestures"]["still"]
    check(still["stillShown"] and still["panToEdge"] and still["uncovered"] == 0, f"no-GPU still canvas crops the same way: {still}")
    _fill_ok(still["fill"], "still canvas")
    dip = report["gestures"]["diptych"]
    check(dip["title"] and dip["panned"], f"half-frame diptych crops per photo as before: {dip}")
    _fill_ok(dip["fill"], "diptych")


def test_mobile_crop_fill_no_gpu_gesture_photo_swap(tmp_path: Path) -> None:
    """S2a-126：无 WebGPU 回退模式在手势换照片后不得错误等待 WebGPU 帧。"""
    report = _run(
        tmp_path,
        {"fill": [], "gestures": ["desk"], "steps": ["interrupt", "races"], "still": False, "webkit": False, "gpu": False},
        timeout=300,
    )
    desk = report["gestures"]["desk"]
    ip = desk["interruptPhoto"]
    check(ip["changedPhoto"] and ip["revDelta"] == 0 and ip["sameCrop"], f"no-GPU interruptPhoto swap: {ip}")
    rb = desk["raceBoost"]
    check(rb["mode"] == "still", f"no-GPU raceBoost ran in still mode: {rb}")


@pytest.mark.exclusive
def test_mobile_crop_refit_timing(tmp_path: Path) -> None:
    """墙钟：拖角收到约 40% 松手，400 ms 内回到居中最大；钉住的 WebKit 上拖照片每帧都跟手。"""
    report = _run(tmp_path, {"fill": [], "gestures": ["phone", "desk"], "steps": ["shrink"], "still": False, "webkit": True}, timeout=900)
    with speed_budgets() as speed:
        for kind in ("phone", "desk"):
            s = report["gestures"][kind]["shrink"]
            check(s["animated"] and s["refitMs"] > 0, f"{kind}: refit animated ({s['refitMs']} ms)")
            speed.at_most(s["refitMs"], 400, f"{kind}: refit within 400 ms")
        wk = report["timing"]["webkit"]
        if wk.get("skipped"):
            pytest.skip(wk["skipped"])
        same = wk["frameMs"]["sameFrame"]
        check(
            same["moves"] >= 50 and same["updated"] >= same["moves"] - 1,
            f"WebKit: every pointer move updates the photo in its own handler: {same}",
        )
        speed.at_most(wk["frameMs"]["p95"], 34, "WebKit: frames keep up while panning")
