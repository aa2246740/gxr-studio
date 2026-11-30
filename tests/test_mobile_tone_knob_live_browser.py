"""色调旋钮跟手（tone-knob-fast）：手机竖屏、真照片、g250 测试包的 DAT。

- 拖「对比度」：松手之前舞台已经换了好几张表，照片跟着变；
- 松手后的表：键和字节等于这一档重新 resolve、不带 prior 整张烘焙的那张，而且它是复用增益网格做出来的；
- 拖「饱和度」（会改增益网格）：按着不动 1.5 秒舞台不变，松手才换。
"""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

import pytest

from gxr_studio.camdata import calib_export, store
from support.mobile_ui_calib import pack_files
from test_g250 import _need_g185_or_g250
from test_mobile_camera_recipe_browser import _card250_pair
from test_mobile_ui_browser import PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_tone_knob_live.mjs"


def _redact(text: str) -> str:
    return re.sub(r"/(?:Volumes|Users|private|var/folders|tmp)/\S+", "[path]", text)[-800:]


def test_contrast_follows_the_finger_and_commits_a_full_bake(tmp_path: Path) -> None:
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")

    raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
    dng, jpg = _card250_pair(3)
    _parsed, entries = store.entries_from_dat(raw250, library=lib250)
    pack = pack_files({name: entries[(unit, 4)] for unit, name in enumerate(("jlaunch", "qlaunch", "l08firm"))})
    pack_zip = tmp_path / "calib.zip"
    pack_zip.write_bytes(calib_export.zip_bytes(pack, (2026, 11, 30, 9, 0, 0)))
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps({"files": [str(dng), str(jpg), str(dat250), str(fx250)], "pack": str(pack_zip)}),
        encoding="utf-8",
    )

    proc = _drive(DRIVER, manifest, tmp_path, "", timeout=300)
    raw = [line for line in proc.stdout.splitlines() if line.startswith("{")]
    assert raw, _redact((proc.stdout or "") + (proc.stderr or ""))
    got: dict[str, Any] = json.loads(raw[-1])
    assert got.get("error") is None, got.get("error")
    assert got["pageErrors"] == []

    # 松手之前：三格三张不同的表，都不是拖之前提交的那张，舞台像素也变了。
    live = got["liveKeys"]
    assert got["upsBeforeRelease"] == 0
    assert len(live) == 3 and len(set(live)) == 3, live
    assert got["committedBefore"] not in live
    assert all(key.startswith("bake:") for key in live)
    assert got["stageMovedBeforeUp"] is True

    # 松手以后：提交的是最后一格，键和字节等于重新整张烘焙的。
    final = got["final"]
    assert got["committed"] == live[-1]
    assert final["fresh"] is not None, final
    assert final["made"] is not None, final
    assert final["made"]["sha256"] == final["fresh"]["sha256"]
    assert final["made"]["bytes"] == final["fresh"]["bytes"] > 3_000_000
    assert final["made"]["meta"] == final["fresh"]["meta"]
    assert final["fresh"]["reused"] is False
    # 跟手的那几张是从舞台那张拿的增益网格（不然一张要 0.7 秒以上）。
    assert final["made"]["reused"] is True
    assert final["recordedPrior"] is True
    assert final["withPrior"] >= 3

    # 不是色调的旋钮：按着时舞台不动，松手才换。
    sat = got["saturation"]
    assert sat["moved"] is True
    assert sat["keyDuringDrag"] == sat["keyBefore"] == got["committed"]
    assert sat["changesDuringDrag"] == 0
    assert sat["after"] != sat["keyBefore"]
