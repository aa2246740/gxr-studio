"""列表与胶片条成片缩略图（实时捕获、原图对比隔离、批量粘贴补图、快速返回 flush）浏览器回归测试。"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest
from PIL import Image

from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_edited_thumb_browser.mjs"


def _make_jpg(dest: Path, rgb: tuple[int, int, int], mtime: float) -> None:
    Image.new("RGB", (900, 600), rgb).save(dest, format="JPEG", quality=92)
    os.utime(dest, (mtime, mtime))


def test_mobile_edited_thumbnails_in_grid_and_filmstrip(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    p1 = tmp_path / "R0009201.JPG"
    p2 = tmp_path / "R0009202.JPG"
    _make_jpg(p1, (75, 85, 95), 1730002000)
    _make_jpg(p2, (80, 88, 92), 1730002010)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"photos": [str(p1), str(p2)]}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=300)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    if report.get("skipped"):
        pytest.skip(str(report["skipped"]))
    why = json.dumps(report, ensure_ascii=False, indent=1)
    assert report["ok"] is True and report["error"] is None, why
    assert report["pageErrors"] == [], why

    f = report["facts"]
    assert f["gpu"] == "1", why

    assert f["filmLumAfterBright"] > f["baseLum0"] + 40, why
    assert abs(f["filmLumDuringHold"] - f["filmLumAfterBright"]) < 5, why
    assert f["gridCell0"] == {"editedThumb": "1", "edt": True, "frm": True}, why
    assert f["gridLum0Bright"] > f["baseLum0"] + 40, why
    assert f["gridCell1Before"] == "0", why
    assert abs(f["gridLum1Before"] - f["baseLum1"]) < 5, why
    assert f["gridLum1AfterPaste"] > f["baseLum1"] + 40, why
    assert f["gridCell0Reset"] == {"editedThumb": "0", "frm": True}, why
    assert abs(f["gridLum0Reset"] - f["baseLum0"]) < 5, why
    assert f["gridLum1DarkFlush"] < f["baseLum1"] - 25, why
    assert f["addJpgDowngrades"] == 0, why
