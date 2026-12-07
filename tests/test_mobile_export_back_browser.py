"""导出回执、已导出角标、浏览器返回回列表与异常重载提示的浏览器回归测试。"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_export_back_browser.mjs"


def _make_jpg(dest: Path, color: tuple[int, int, int], mtime: float) -> None:
    img = Image.new("RGB", (900, 600), color)
    ImageDraw.Draw(img).rectangle((160, 110, 740, 490), fill=(min(255, color[0] + 45), color[1], max(0, color[2] - 25)))
    img.save(dest, format="JPEG", quality=90)
    os.utime(dest, (mtime, mtime))


def test_export_receipt_badge_history_back_and_reload_note(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    p1 = tmp_path / "R0009101.JPG"
    p2 = tmp_path / "R0009102.JPG"
    _make_jpg(p1, (80, 105, 130), 1730001000)
    _make_jpg(p2, (110, 90, 75), 1730001010)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"photos": [str(p1), str(p2)]}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=300)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    why = json.dumps(report, ensure_ascii=False, indent=1)
    assert report["ok"] is True and report["error"] is None, why
    assert report["pageErrors"] == [], why

    f = report["facts"]
    assert f["freshReloadNote"] == 0, why
    assert f["downloadCount"] >= 1, why
    assert any("已开始下载 1 个文件" in t for t in f["receiptToasts"]), why
    assert len(f["afterBack"]) == 2, why
    assert f["afterBack"][0]["drawn"] is True and f["afterBack"][0]["exported"] is True, why
    assert f["afterBack"][0]["w"] > 0 and f["afterBack"][0]["h"] > 0, why
    assert f["afterBack"][1]["drawn"] is True and f["afterBack"][1]["exported"] is False, why

    assert f["filmstripExportedBefore"] == 0, why
    assert f["filmstripExportedInPlace"] == 1, why
    assert f["filmstripExported"] == 1, why
    assert f["filmstripExportedAfterEditInPlace"] == 0, why
    assert f["afterGoBackCells"] == 2, why
    assert f["afterReedit"] == {"exported": False, "edited": True}, why
    assert "2 张照片" in f["reloadNoteText"], why
    assert f["reloadNoteSecond"] == 0, why
    assert f["reloadNoteAfterClear"] == 0, why
