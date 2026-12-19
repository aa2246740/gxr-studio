"""UX #2 + #4 回归（2026-12-04，`browser_serial`）：
- Idea #2：HDR SDR 提示改为顶栏黄点 + 一次性 popover 卡片（无常驻舞台叠字）；
  滑块复位提示改为首次调整后一次性 toast（无常驻面板说明）。
- Idea #4：电脑（1407×882）与 iPad 横屏（1180×820）在「调整」面板按「光 / 色 / 效果」展开全部 10 根滑块，
  手机竖屏与 iPad 竖屏保持紧凑 1 滑块无重复 DOM，缩放保留参数并暴露 AdjustHost.onCommit 钩子。
"""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

import pytest

from gxr_studio.camdata import calib_export, store
from support import samples
from support.mobile_ui_calib import pack_files
from test_g250 import _need_g185_or_g250
from test_mobile_ui_browser import PKG, RUNTIME, _drive, _need, _pairs

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_ux_hints_sliders_browser.mjs"
SCREEN_NOTE = "这块屏幕显示不了 HDR，导出的照片仍带 HDR。"
BROWSER_NOTE = "这个浏览器显示不了 HDR 预览，导出的照片仍带 HDR。"
EXPECTED_GROUPS = [
    {"id": "light", "title": "光", "keys": ["exposure_ev", "contrast", "highlight", "shadow", "whites", "black_point"]},
    {"id": "color", "title": "色", "keys": ["warm", "tint", "saturation", "vibrance"]},
    {"id": "presence", "title": "质感", "keys": ["texture", "clarity", "dehaze"]},
    {"id": "denoise", "title": "降噪", "keys": ["denoise_luma", "denoise_chroma"]},
    {"id": "effect", "title": "效果", "keys": ["vignette"]},
]


def _redact(text: str) -> str:
    return re.sub(r"/(?:Volumes|Users|private|var/folders|tmp)/\S+", "[path]", text)[-800:]


def _run(tmp_path: Path) -> dict[str, Any]:
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    files = _pairs()[:4]
    if len(files) < 4:
        samples.missing("need two a12-50 DNG+JPG pairs")
    raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
    _parsed, entries = store.entries_from_dat(raw250, library=lib250)
    pack = pack_files({name: entries[(unit, 4)] for unit, name in enumerate(("jlaunch", "qlaunch", "l08firm"))})
    pack_zip = tmp_path / "calib.zip"
    pack_zip.write_bytes(calib_export.zip_bytes(pack, (2026, 12, 4, 9, 0, 0)))
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps({"files": [str(p) for p in files] + [str(dat250), str(fx250)], "pack": str(pack_zip)}),
        encoding="utf-8",
    )
    proc = _drive(DRIVER, manifest, tmp_path, "", timeout=600)
    raw = [line for line in proc.stdout.splitlines() if line.startswith("{")]
    assert raw, _redact((proc.stdout or "") + (proc.stderr or ""))
    got: dict[str, Any] = json.loads(raw[-1])
    assert got.get("error") is None, got.get("error")
    return got


def test_mobile_ux_hints_and_expanded_sliders(tmp_path: Path) -> None:
    got = _run(tmp_path)

    # 1. 电脑端 HDR SDR 黄点与一次性 popover 卡片完整生命周期
    d = got["desktop"]
    assert d["errors"] == [], d["errors"]
    h1 = d["hdrFirstOpen"]
    assert h1["stageNoteCount"] == 0, h1
    assert h1["checked"] == "true" and h1["sdrAttr"] == "1" and h1["dotVisible"] is True, h1
    assert h1["title"] == SCREEN_NOTE and h1["ariaDesc"] == SCREEN_NOTE and h1["ariaDescribedBy"] == "hdr-sdr-note-msg", h1
    assert h1["cardOpen"] is True and h1["cardText"] == SCREEN_NOTE and h1["cardBelowHdr"] is True, h1

    h2 = d["hdrAfterDone"]
    assert h2["cardOpen"] is False and h2["seenFlag"] == "1" and h2["dotVisible"] is True and h2["ariaDescribedBy"] is None, h2
    assert d["hdrSecondPhoto"]["cardOpen"] is False and d["hdrSecondPhoto"]["dotVisible"] is True, d["hdrSecondPhoto"]
    assert d["hdrAfterReload"]["cardOpen"] is False and d["hdrAfterReload"]["dotVisible"] is True, d["hdrAfterReload"]

    assert d["hdrOff"]["checked"] == "false" and d["hdrOff"]["dotVisible"] is False and d["hdrOff"]["sdrAttr"] is None, d["hdrOff"]
    reopen = d["hdrReopenOnToggle"]
    assert reopen["checked"] == "true" and reopen["dotVisible"] is True, reopen
    assert reopen["cardOpen"] is True and reopen["cardText"] == SCREEN_NOTE, reopen
    assert d["hdrAfterEsc"]["cardOpen"] is False and d["hdrAfterEsc"]["dotVisible"] is True, d["hdrAfterEsc"]

    on_hdr = d["hdrOnHdrScreen"]
    assert on_hdr["previewBadge"] is True and on_hdr["dotVisible"] is False and on_hdr["cardOpen"] is False, on_hdr
    back_sdr = d["hdrBackToSdr"]
    assert back_sdr["previewBadge"] is False and back_sdr["dotVisible"] is True and back_sdr["cardOpen"] is False, back_sdr

    # 2. 电脑端（1407×882）展开态 16 根滑块 + 一次性复位 toast + 双击归零 + 全部重置 + 曲线入口
    exp = d["expandedLayout"]
    assert exp["mode"] == "expanded" and exp["rangeCount"] == 16 and exp["groups"] == EXPECTED_GROUPS, exp
    assert exp["overflowX"] is False and exp["hasPermanentHint"] is False, exp
    assert exp["resetCount"] == 1 and exp["curvesCount"] == 1, exp
    assert 300 <= exp["panelHeight"] <= 760, exp

    assert d["firstToast"] == {"text": "双击滑块圆点可回到 0", "seen": "1"}, d["firstToast"]
    assert d["secondToast"] is None, d["secondToast"]

    assert len(d["allTenDragged"]) == 16, d["allTenDragged"]
    for row in d["allTenDragged"]:
        assert row["changed"] is True and row["revDelta"] == 1, row
        want_vt = f"{row['text']} EV" if row["key"] == "exposure_ev" else row["text"]
        assert row["ariaValueText"] == want_vt, row
        assert row["a"] and row["b"] and row["a"] != row["b"], row

    assert d["afterDblClick"] == {"value": "0", "text": "0", "changed": False, "revDelta": 1}, d["afterDblClick"]
    assert d["curvesOpened"] is True
    assert d["afterResetAll"] == {"allZero": True, "anyChanged": 0, "revDelta": 1}, d["afterResetAll"]

    # 3. 1407×882 ↔ 390×844 缩放无损保留所有已调参数，紧凑态零重复 DOM
    ph_res = d["resizedToPhone"]
    assert ph_res["mode"] == "compact" and ph_res["rangeCount"] == 1 and ph_res["curvesCount"] == 1, ph_res
    assert ph_res["expEdited"] is True and ph_res["warmEdited"] is True, ph_res
    back = d["resizedBackDesktop"]
    assert back == {"mode": "expanded", "rangeCount": 16, "exposure_ev": "1.2", "warm": "-24", "saturation": "33"}, back

    # 4. 拖动未松手跨 ipad-landscape 切换版式补提 rev，且 AdjustHost.onCommit 钩子在各路径准确触发
    assert d["midDragResize"] == {"moved": True, "keptValue": True, "revDelta": 1}, d["midDragResize"]
    assert d["onCommitHook"] == {
        "afterNoop": 0,
        "afterCompactChange": 1,
        "afterCompactDbl": 2,
        "afterZeroReset": 2,
        "afterCompactMidDragSwitch": 3,
        "afterExpandedChange": 4,
        "afterExpandedReset": 5,
        "afterExpandedDbl": 7,
        "afterExpandedMidDragSwitch": 8,
        "rev": 8,
    }, d["onCommitHook"]

    # 5. iPad 横屏 (1180×820) 展开 16 滑块且保持触控行高 >= 44px
    ipad_land = got["ipadLandscape"]
    assert ipad_land["errors"] == [], ipad_land["errors"]
    assert ipad_land["state"] == {
        "layout": "ipad-landscape",
        "mode": "expanded",
        "rangeCount": 16,
        "minRowHeight": 44,
        "groups": ["光", "色", "质感", "降噪", "效果"],
        "hasPermanentHint": False,
    }, ipad_land["state"]

    # 6. 手机竖屏 (390×844) 与 iPad 竖屏 (1024×1366) 保持紧凑 1 滑块、零隐藏重复控件
    phone = got["compact"]["phonePortrait"]
    assert phone["errors"] == [], phone["errors"]
    assert phone["layout"] == "phone-portrait" and phone["mode"] == "compact", phone
    assert phone["rangeCount"] == 1 and phone["curvesCount"] == 1 and phone["accessibleReset"] == 1, phone
    assert phone["hasPermanentHint"] is False and phone["toast"] == "点两下滑块圆点可回到 0", phone

    ipad_port = got["compact"]["ipadPortrait"]
    assert ipad_port["errors"] == [], ipad_port["errors"]
    assert ipad_port["layout"] == "ipad-portrait" and ipad_port["mode"] == "compact", ipad_port
    assert ipad_port["rangeCount"] == 1 and ipad_port["curvesCount"] == 1 and ipad_port["accessibleReset"] == 1, ipad_port
    assert ipad_port["hasPermanentHint"] is False, ipad_port

    # 7. 无 GPU 浏览器：浏览器版 HDR 文案 + 16 根滑块和曲线统一停用
    nogpu = got["noGpu"]
    assert nogpu["errors"] == [], nogpu["errors"]
    assert nogpu["hdr"]["stageNoteCount"] == 0 and nogpu["hdr"]["dotVisible"] is True, nogpu["hdr"]
    assert nogpu["hdr"]["cardOpen"] is True and nogpu["hdr"]["cardText"] == BROWSER_NOTE, nogpu["hdr"]
    assert nogpu["adjust"] == {
        "mode": "expanded",
        "total": 16,
        "disabledCount": 16,
        "reasons": ["无显卡预览，暂不能调整"],
        "curvesDisabled": True,
        "curvesReason": "无显卡预览，暂不能调整",
        "noteVisible": True,
        "noteText": "无显卡预览，暂不能调整",
    }, nogpu["adjust"]
