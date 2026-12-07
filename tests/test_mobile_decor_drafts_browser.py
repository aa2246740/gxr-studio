"""边框/时间戳默认偏好跨照片与跨刷新记忆 + 网格非阻塞编辑草稿恢复浏览器回归测试。"""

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
DRIVER = REPO / "tests" / "support" / "mobile_decor_drafts_browser.mjs"


def _make_jpg(dest: Path, rgb: tuple[int, int, int], mtime: float) -> None:
    Image.new("RGB", (900, 600), rgb).save(dest, format="JPEG", quality=92)
    os.utime(dest, (mtime, mtime))


def test_mobile_decor_prefs_and_edit_draft_restore(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    p1 = tmp_path / "R0009401.JPG"
    p2 = tmp_path / "R0009402.JPG"
    p3 = tmp_path / "R0009403.JPG"
    _make_jpg(p1, (70, 80, 90), 1730004000)
    _make_jpg(p2, (74, 82, 88), 1730004010)
    _make_jpg(p3, (78, 84, 86), 1730004020)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"photos": [str(p1), str(p2), str(p3)]}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=300)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    why = json.dumps(report, ensure_ascii=False, indent=1)
    assert report["ok"] is True and report["error"] is None, why
    assert report["pageErrors"] == [], why

    f = report["facts"]
    assert f["gpu"] == "1", why
    assert f["p1Inherited"] == {
        "color": "black",
        "weight": "thick",
        "ratio": "1:1",
        "stampColor": "white",
        "stampCorner": "bl",
    }, why
    assert f["p2SlideColor"] == "cream", why
    assert f["p2SlideRatio"] == "1:1", why
    assert f["rawContainsStem"] is False, why

    assert f["beforeRestore"] == {"barText": "发现 3 张照片上次的调整", "p0Rev": 0, "p0Exp": 0}, why
    assert f["secondReloadCount"] == "3", why
    assert f["afterRestore"] == {
        "toast": "已恢复 3 张照片的调整",
        "barGone": True,
        "exp": 1.5,
        "border": {"style": "gallery", "color": "black", "weight": "thick", "ratio": "1:1"},
        "stamp": {"enabled": True, "color": "white", "corner": "bl"},
        "p2Style": "slide_mount",
    }, why
    assert f["restoredLumDelta"] > 40, why
    assert f["barAfterDismiss"] == 0, why
    assert f["prefAfterReload"] == {"color": "black", "weight": "thick", "ratio": "1:1"}, why
    assert f["barAfterClear"] == 0, why
