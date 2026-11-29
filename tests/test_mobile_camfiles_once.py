"""相机配方文件只选一次（IndexedDB 持久化、双态起始页、库不匹配提示、RAW+JPG 默认相机 JPG、未校准文案拆分）。

所有样本与 DAT 均经 ``tests/support/samples.py`` 查找，缺样本按规则跳过，绝不打印照片文件名、拍摄时间或 EXIF。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from gxr_studio.camdata import datcodec
from raw_support import bayer_scene, build_dng
from support import g262_cases as g262
from support import mobile_ui_export as mx
from support import samples
from support.dng_writer import COLOR_MATRIX
from support.export_pipeline_cases import check
from test_g250 import _need_g185_or_g250
from test_g266 import _need_g266
from test_mobile_ui_browser import DATS, MODULES, PKG, RUNTIME, _drive, _need

REPO = Path(__file__).resolve().parents[1]
# 第 176 代配方库的目录 ID（mobile/src/lib/recipe_tags.ts TAG_CATALOG_GENERATIONS），和 g266 记住的 KUBIK 库不同代。
OTHER_LIBRARY_CATALOG_ID = "d25d2f0a68"
UNIT_DRIVER = REPO / "tests" / "support" / "mobile_camfiles_once_unit.mjs"
BROWSER_DRIVER = REPO / "tests" / "support" / "mobile_camfiles_once_browser.mjs"


def _prereq() -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")


def _single_file_dat() -> tuple[Path, int]:
    for path in DATS:
        if not path.is_file():
            continue
        gen = datcodec.peek_generation(path.read_bytes())
        if datcodec.PROFILES[gen].library_generation is None:
            return path, gen
    samples.missing("no single-file local GXRCE.DAT fixture")
    raise AssertionError("unreachable")


def _make_iso_out_pair(out_dir: Path, stem: str, *, iso: int = 1250) -> tuple[Path, Path]:
    """构造 50mm 镜头但 ISO 超出实拍校准档位（200 / 1600）的合成 DNG+JPG。"""
    when = "2026:11:24 12:00:00"
    height, width = 64, 96
    yy, xx = np.mgrid[0:height, 0:width]
    scene = np.stack(
        [
            0.12 + 0.55 * (xx / (width - 1)),
            0.18 + 0.42 * (yy / (height - 1)),
            0.22 + 0.30 * (1.0 - xx / (width - 1)),
        ],
        axis=-1,
    )
    neutral = [0.65, 1.0, 0.58]
    dng_bytes = build_dng(
        bayer_scene(height, width, scene * np.array(neutral), white=4095),
        bps=16,
        white=4095,
        neutral=neutral,
        orientation=1,
        iso=iso,
        when=when,
        lens=f"RICOH {g262.LENS_50}",
        exif_entries=[(42036, "ASCII", g262.LENS_50)],
        root_extra=[
            (50721, "SRATIONAL", COLOR_MATRIX),
            (50727, "RATIONAL", [1.0, 1.0, 1.0]),
            (50778, "SHORT", [21]),
        ],
    )
    dng_path, jpg_path = out_dir / f"{stem}.DNG", out_dir / f"{stem}.JPG"
    dng_path.write_bytes(dng_bytes)
    exif = Image.Exif()
    exif[271], exif[272], exif[274], exif[306] = "RICOH", "GXR A12", 1, when
    sub = exif.get_ifd(0x8769)
    sub[34855], sub[36867], sub[36868], sub[42036] = iso, when, when, g262.LENS_50
    rgb8 = np.clip(np.round(np.power(scene, 1.0 / 2.2) * 255.0), 0, 255).astype(np.uint8)
    Image.fromarray(rgb8, "RGB").save(jpg_path, "JPEG", quality=92, exif=exif)
    return dng_path, jpg_path


def _run_browser(tmp_path: Path, manifest: dict[str, Any], *, timeout: int = 600) -> dict[str, Any]:
    report_path = tmp_path / f"{manifest['mode']}-report.json"
    mpath = tmp_path / f"{manifest['mode']}-manifest.json"
    mpath.write_text(json.dumps({**manifest, "out": str(report_path)}), encoding="utf-8")
    result = _drive(BROWSER_DRIVER, mpath, tmp_path, "", timeout=timeout)
    if result.returncode != 0 or not report_path.is_file():
        pytest.fail(f"camfiles-once browser driver failed\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}", pytrace=False)
    data: dict[str, Any] = json.loads(report_path.read_text(encoding="utf-8"))
    check(data.get("error") is None, f"driver error: {data.get('error')}")
    check(data["pageErrors"] == [], f"pageErrors: {data['pageErrors']}")
    return data


def test_mobile_camfiles_once_unit() -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is required")
    result = subprocess.run(
        [node, "--experimental-strip-types", "--test", str(UNIT_DRIVER)],
        cwd=REPO,
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "ℹ fail 0" in result.stdout or "# fail 0" in result.stdout, result.stdout


@pytest.mark.browser_serial
def test_mobile_camfiles_once_persist_start_mismatch_and_sooc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """持久化+重载恢复、双态起始页、忘掉/换一份、两类不匹配提示与同库兼容、RAW+JPG 默认相机 JPG。"""
    monkeypatch.delenv("GXR_MOBILE_DEFAULT_CALIB", raising=False)
    _prereq()
    _, _, dat266, fx_kubik = _need_g266()
    _, _, dat262, fx262 = g262.need_g262()
    _, _, dat250, fx250 = _need_g185_or_g250(250)
    cross_dat, cross_gen = _single_file_dat()
    pairs = mx.real_pairs(1)
    if not pairs:
        samples.missing("need at least one real DNG+JPG pair")
    real_dng, real_jpg = pairs[0]
    kubik_tag = g262.encode_tag("50", 68, g262.KINO_FINETUNE)
    kubik_dng, kubik_jpg = g262.synth_tagged_pair(tmp_path, "R9980001", kubik_tag)

    manifest: dict[str, Any] = {
        "mode": "main",
        "g266": [str(dat266), str(fx_kubik)],
        "g262": [str(dat262), str(fx262)],
        "altDat": [str(dat250), str(fx250)],
        "altGen": 250,
        "crossGenDat": str(cross_dat),
        "crossGenNum": cross_gen,
        "nonKubikDat": [str(dat250), str(fx250)],
        "nonKubikGen": 250,
        "kubikPair": [str(kubik_dng), str(kubik_jpg)],
        "kubikStem": kubik_dng.stem,
        "realPair": [str(real_dng), str(real_jpg)],
        "realDngOnly": str(real_dng),
        "realStem": real_dng.stem,
    }
    if os.environ.get("GXR_CAMFILES_SHOTS"):
        manifest["shotsDir"] = os.environ["GXR_CAMFILES_SHOTS"]

    data = _run_browser(tmp_path, manifest, timeout=900)
    steps = data["steps"]

    # 1. Start screen (both states) & IndexedDB persistence across reload + clear photos + corrupt rejection
    p = steps["persist"]
    check(p["uploads"] == [], f"DAT/BIN must never leave the device; saw uploads: {p['uploads']}")
    check(p["beforePick"]["camfilesAttr"] == "none", f"first visit state: {p['beforePick']}")
    check("先选一次相机配方文件" in p["beforePick"]["text"] and "GXRCE.DAT" in p["beforePick"]["text"], "first visit explains step 1")
    check(any("选照片" in b for b in p["beforePick"]["buttons"]), "first visit offers photo pick")
    check(p["afterPick"]["camfilesAttr"] == "remembered", "start updates to remembered after pick")
    check("已记住 · 第 266 代" in (p["afterPick"]["status"] or ""), f"remembered status: {p['afterPick']['status']!r}")
    check(p["afterPick"]["buttons"][0] == "从存储卡选照片", f"remembered primary button: {p['afterPick']['buttons']!r}")
    check(
        p["afterReload"]["camfilesAttr"] == "remembered" and "已记住 · 第 266 代" in (p["afterReload"]["status"] or ""), "restored after reload"
    )
    check(p["adoptedAfterReload"]["heading"] == "K-KINO" and p["adoptedAfterReload"]["hasDat"], "photo-only pick after reload renders recipe")
    check(p["afterClearPhotos"]["camfilesAttr"] == "remembered", "clearing photos keeps remembered camera files")
    check(
        p["afterCorruptReload"]["hasDat"] is False
        and p["afterCorruptReload"]["camfilesAttr"] == "none"
        and p["afterCorruptReload"]["idbCleared"] is True
        and any("选相机配方文件" in b for b in p["afterCorruptReload"]["buttons"]),
        f"corrupted IDB entry rejected and tombstoned on restore: {p['afterCorruptReload']}",
    )

    # 2. 更多 → 校准与配方文件: 相机配方文件 card (换一份… / 忘掉)
    fr = steps["forgetReplace"]
    check("相机配方文件" in fr["card266"] and "已记住 · 第 266 代" in fr["card266"], "card shows remembered generation")
    check("换一份…" in fr["card266"] and "忘掉" in fr["card266"], "card offers replace and forget")
    check("已记住 · 第 250 代" in fr["cardReplaced"], "replace updates generation")
    check("已记住 · 第 250 代" in (fr["startAfterReplace"]["status"] or ""), "replacement persists across reload")
    check("未记住" in fr["cardForgotten"], "forget updates card state")
    check(fr["startAfterForget"]["camfilesAttr"] == "none", "forget persists across reload")

    # 3. Mismatch: cross library-generation (g158 remembered vs g266 KUBIK photo)
    cg = steps["mismatchCrossGen"]
    check(cg["before"]["promptOpen"] is False, "cross-gen mismatch does not open the sheet by itself (L13)")
    check(
        cg["before"]["recipeKey"] in (None, "", "dev-neutral") and cg["before"]["label"] != "电脑预测",
        f"no wrong recipe rendered: {cg['before']}",
    )
    check(
        cg["before"]["bakeCalls"] == 0
        and cg["before"]["bakesRecorded"] == 0
        and cg["before"]["allLocked"] is True
        and cg["before"]["stripState"] == "no-recipe-file"
        and cg["before"]["predictedThumbs"] == 0
        and cg["before"]["headName"] in ("中性转换", "相机 JPG")
        and cg["before"]["topBarTitle"] in ("中性转换", "相机 JPG")
        and cg["before"]["tapReopensPrompt"] is True,
        f"cross-gen mismatch must not bake cards, must grey strip, and must show neutral/camera-JPG head: {cg['before']}",
    )
    check(
        cg["after"]["promptOpen"] is False and cg["after"]["heading"] == "K-KINO" and cg["after"]["generation"] == 266,
        "picking g266 resolves mismatch",
    )

    # 4. Mismatch: same library_generation (178) but non-KUBIK g250 vs KUBIK photo
    dl = steps["mismatchSameGenDiffLib"]
    check(dl["before"]["promptOpen"] is False, "non-KUBIK vs KUBIK mismatch does not open the sheet by itself (L13)")
    check(
        dl["before"]["recipeKey"] in (None, "", "dev-neutral") and dl["before"]["label"] != "电脑预测",
        f"no wrong recipe rendered: {dl['before']}",
    )
    check(
        dl["before"]["bakeCalls"] == 0
        and dl["before"]["bakesRecorded"] == 0
        and dl["before"]["allLocked"] is True
        and dl["before"]["stripState"] == "no-recipe-file"
        and dl["before"]["predictedThumbs"] == 0
        and dl["before"]["headName"] in ("中性转换", "相机 JPG")
        and dl["before"]["topBarTitle"] in ("中性转换", "相机 JPG")
        and dl["before"]["tapReopensPrompt"] is True,
        f"diff-lib mismatch must not bake cards, must grey strip, and must show neutral/camera-JPG head: {dl['before']}",
    )
    check(
        dl["after"]["promptOpen"] is False and dl["after"]["heading"] == "K-KINO" and dl["after"]["generation"] == 266,
        "picking g266 resolves diff-lib mismatch",
    )

    # 5. Same library (g262 KUBIK serving g266 KUBIK photo): NOT a mismatch
    sl = steps["sameLibNoMismatch"]
    check(
        sl["promptOpen"] is False and sl["errorTile"] is False and sl["heading"] == "K-KINO", f"g262 serves g266 KUBIK without mismatch: {sl}"
    )

    # 6. RAW+JPG without files opens to camera JPG with no sheet; RAW-only still shows 中性转换
    sooc = steps["rawJpgDefault"]
    check(sooc["rawJpgOpen"]["label"] == "相机 JPG", f"RAW+JPG without files must show 相机 JPG, got {sooc['rawJpgOpen']}")
    check(sooc["rawJpgOpen"]["sheetCount"] == 0, "RAW+JPG open must not show blocking sheet")
    check("还差相机配方文件" in sooc["askSheetText"] and "每张卡选一次就行" not in sooc["askSheetText"], "recipe tap opens updated ask sheet")
    check(sooc["afterDatPicked"]["label"] == "电脑预测", f"picking DAT upgrades open editor to RAW prediction: {sooc['afterDatPicked']}")
    raw_only = steps["rawOnlyDefault"]
    check(raw_only["label"] == "中性转换" and raw_only["sheetCount"] == 0, f"RAW-only without files keeps 中性转换: {raw_only}")


@pytest.mark.browser_serial
def test_mobile_camfiles_once_uncalibrated_split(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """区分「完全无校准」（告警 未校准）与「ISO 超出实拍校准范围」（中性 校准范围外（推算）+ 一点即见原因）。"""
    _prereq()
    _, _, dat266, fx_kubik = _need_g266()
    iso_dng, iso_jpg = _make_iso_out_pair(tmp_path, "R9980002", iso=1250)

    # Case 1: default calibration enabled -> ISO 1250 is outside calibrated range (200 / 1600) -> neutral non-warning tile.
    monkeypatch.delenv("GXR_MOBILE_DEFAULT_CALIB", raising=False)
    sub_on = tmp_path / "on"
    sub_on.mkdir()
    on_data = _run_browser(
        sub_on,
        {
            "mode": "uncalibrated",
            "g266": [str(dat266), str(fx_kubik)],
            "isoOutPair": [str(iso_dng), str(iso_jpg)],
            "isoOutStem": iso_dng.stem,
        },
    )
    iso_tile = on_data["steps"]["uncalibratedSplit"]
    check(iso_tile["state"] == "uncalibrated", f"expected uncalibrated stateAttr, got {iso_tile}")
    check(
        "dim" in (iso_tile["className"] or "").split() and "warn" not in (iso_tile["className"] or "").split(),
        f"must be neutral non-warning style: {iso_tile}",
    )
    check("校准范围外（推算）" in iso_tile["label"] and "未校准" not in iso_tile["label"], f"expected neutral label, got {iso_tile['label']!r}")
    check(
        "ISO 1250" in iso_tile["sheetText"] and "校准范围外（推算）" in iso_tile["sheetText"], f"reason one tap away: {iso_tile['sheetText']!r}"
    )

    # Case 2: no calibration at all -> warning tile 「未校准」
    monkeypatch.setenv("GXR_MOBILE_DEFAULT_CALIB", "off")
    sub_off = tmp_path / "off"
    sub_off.mkdir()
    off_data = _run_browser(
        sub_off,
        {
            "mode": "uncalibrated",
            "g266": [str(dat266), str(fx_kubik)],
            "isoOutPair": [str(iso_dng), str(iso_jpg)],
            "isoOutStem": iso_dng.stem,
        },
    )
    nocal_tile = off_data["steps"]["uncalibratedSplit"]
    check(nocal_tile["state"] == "no-calibration", f"expected no-calibration stateAttr, got {nocal_tile}")
    check("warn" in (nocal_tile["className"] or "").split(), f"no-calibration must keep warn style: {nocal_tile}")
    check(nocal_tile["label"] == "未校准", f"no-calibration must keep label 未校准: {nocal_tile['label']!r}")
    check(nocal_tile["sheetState"] == "no-calibration", f"no-calibration sheet state: {nocal_tile}")


@pytest.mark.browser_serial
def test_mobile_camfiles_mismatch_hint_not_sheet(tmp_path: Path) -> None:
    """L13：不匹配时表不自己弹出，只亮一条不挡点按的提示；点状态瓷砖开表。1c：「先不用」后同批匹配的照片照常选配方。"""
    _prereq()
    _, _, dat266, fx_kubik = _need_g266()
    kubik_tag = g262.encode_tag("50", 68, g262.KINO_FINETUNE)
    other_tag = kubik_tag.replace(g262.KUBIK_CATALOG_ID, OTHER_LIBRARY_CATALOG_ID)
    kubik_dng, kubik_jpg = g262.synth_tagged_pair(tmp_path, "R9980001", kubik_tag)
    other_dng, other_jpg = g262.synth_tagged_pair(tmp_path, "R9980003", other_tag, seed=176)
    data = _run_browser(
        tmp_path,
        {
            "mode": "mismatchHint",
            "g266": [str(dat266), str(fx_kubik)],
            "kubikPair": [str(kubik_dng), str(kubik_jpg)],
            "kubikStem": kubik_dng.stem,
            "otherPair": [str(other_dng), str(other_jpg)],
            "otherStem": other_dng.stem,
        },
    )
    at = data["steps"]["mismatchHint"]["at"]
    check(at["sheetOpen"] is False, f"mismatch sheet must not open by itself after the camera-recipe lookup: {at}")
    check(
        at["tile"]["state"] == "camfiles-mismatch" and at["tile"]["label"] == "配方文件不匹配", f"status tile shows the mismatch: {at['tile']}"
    )
    hint = at["hint"]
    check(hint.get("present") is True and hint.get("visible") is True, f"non-blocking hint is shown once: {hint}")
    check(hint["pointerEvents"] == "none" and hint["hitIsHint"] is False, f"hint takes no pointer events: {hint}")
    check(hint["focusInHint"] is False and hint["focusable"] is False, f"hint does not take focus: {hint}")
    check("「配方文件不匹配」" in hint["text"], f"hint names the status tile: {hint['text']!r}")
    layouts = {row["layout"] for row in at["layouts"]}
    check(
        layouts >= {"phone-portrait", "phone-landscape", "ipad-portrait", "ipad-landscape"}, f"hint measured in every layout: {at['layouts']}"
    )
    for row in at["layouts"]:
        check(row["visible"] and row["inStage"] and row["covered"] == [], f"hint stays on the photo and covers no cards or controls: {row}")
    check(at["recipeTabHit"] is True and at["sheetAfterTab"] is False, f"a click on the 配方 tab right after reaches it: {at}")
    check(at["cardHit"] is True and at["cardTapOpensSheet"] is True, f"a click on a recipe card right after reaches the card: {at}")
    check(at["tileOpensSheet"] is True, "tapping the status tile opens the mismatch sheet")
    check("不会套用错误配方" in at["sheetText"], f"same mismatch sheet: {at['sheetText']!r}")
    check(at["lockedAfterLater"] is True, "the mismatched photo keeps its cards locked (no wrong recipe)")
    match = data["steps"]["mismatchHint"]["match"]
    check(
        match["heading"] == "K-KINO"
        and match["stripState"] != "no-recipe-file"
        and match["locked"] < match["cards"]
        and not match["sheetOpen"],
        f"after 先不用 the matching photo in the same pick still offers its recipes: {match}",
    )
    check(match["applied"] is True and match["sheetAfterTap"] is False, f"a recipe card click on the matching photo is applied: {match}")


@pytest.mark.browser_serial
def test_mobile_camfiles_change_or_forget_entry(tmp_path: Path) -> None:
    """P3-5：网格「更多」那一行叫「校准与配方文件」并写明相机配方文件状态；起始页能进同一张表，「忘掉」后两处都说未记住。"""
    _prereq()
    _, _, dat266, fx_kubik = _need_g266()
    kubik_tag = g262.encode_tag("50", 68, g262.KINO_FINETUNE)
    kubik_dng, kubik_jpg = g262.synth_tagged_pair(tmp_path, "R9980001", kubik_tag)
    data = _run_browser(
        tmp_path,
        {"mode": "camfilesEntry", "g266": [str(dat266), str(fx_kubik)], "kubikPair": [str(kubik_dng), str(kubik_jpg)]},
    )
    st = data["steps"]["camfilesEntry"]
    row = st["rowRemembered"]
    check(row["title"] == "校准与配方文件", f"grid more row is titled like the sheet: {row}")
    check(row["camfiles"] == "相机配方文件已记住 · 第 266 代", f"row detail names the remembered camera files: {row}")
    check(st["startRemembered"]["buttons"][0] == "从存储卡选照片", f"primary start button unchanged: {st['startRemembered']['buttons']}")
    check(st["entryVisible"] is True, "start screen offers a way into the camera-files sheet")
    check(st["sheetOpens"] is True and st["sheetTitle"] == "校准与配方文件", f"start entry opens the same sheet: {st.get('sheetTitle')!r}")
    check("未记住" in st["cardForgotten"], "忘掉 from the start-screen route works")
    fg = st["startForgotten"]
    check(fg["camfilesAttr"] == "none" and "先选一次相机配方文件" in fg["text"], f"start screen says not remembered: {fg}")
    check(st["entryAfterForget"] == 0, "no change/forget entry once nothing is remembered")
    row = st["rowForgotten"]
    check(row["title"] == "校准与配方文件" and row["camfiles"] == "相机配方文件未记住", f"row says not remembered: {row}")
