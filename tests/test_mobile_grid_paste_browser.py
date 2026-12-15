"""网格右键菜单、选择性粘贴、快捷键、iPad 外接键鼠放行与手机长按动作表浏览器回归测试。"""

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
DRIVER = REPO / "tests" / "support" / "mobile_grid_paste_browser.mjs"


def _make_jpg(dest: Path, rgb: tuple[int, int, int], mtime: float) -> None:
    Image.new("RGB", (900, 600), rgb).save(dest, format="JPEG", quality=92)
    os.utime(dest, (mtime, mtime))


def test_mobile_grid_context_menu_and_selective_paste(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    p1 = tmp_path / "R0009301.JPG"
    p2 = tmp_path / "R0009302.JPG"
    p3 = tmp_path / "R0009303.JPG"
    _make_jpg(p1, (72, 82, 92), 1730003000)
    _make_jpg(p2, (76, 84, 90), 1730003010)
    _make_jpg(p3, (78, 86, 88), 1730003020)
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"photos": [str(p1), str(p2), str(p3)]}), encoding="utf-8")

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
    assert f["nonCellPrevented"] is False, why
    assert f["uneditedCopyDisabled"] is True, why

    assert f["afterCopy"]["toast"].startswith("已复制："), why
    assert f["afterCopy"]["modalCount"] == 0, why
    assert f["afterCopy"]["src0"] is True and f["afterCopy"]["src1"] is False, why

    assert f["sheetRows"] == {
        "recipeDisabled": True,
        "adjustDisabled": False,
        "frameDisabled": False,
        "cropDisabled": True,
        "frameCheckedBefore": "true",
    }, why
    assert f["selectiveConfirmOpened"] is False, why
    assert f["p1AfterSelective"]["exp"] == 1.4, why
    assert f["p1AfterSelective"]["border"] == "none", why
    assert f["p1AfterSelective"]["frmBadge"] is False, why
    assert f["p1AfterSelective"]["flashed"] is True, why
    assert f["p1AfterSelective"]["barState"] == "applied", why
    assert f["p1LumDelta"] > 40, why

    assert f["undoBlockedWhileBusy"] == {"exp": 1.4, "barState": "applied", "revertRet": None}, why
    assert f["p1AfterUndo"] == {"exp": 0, "border": "none"}, why
    assert f["multiPasteLabel"] == "粘贴到选中的 2 张", why
    assert f["multiConfirmOpened"] is False, why
    assert f["multiBorders"] == [f["chosenStyle"], "none", "none"], why
    assert f["infoOpened"] is True and f["infoClosedStayGrid"] is True, why
    assert f["spaceKeptFocus"] is True, why

    assert f["ipadLayout"].startswith("ipad"), why
    assert f["ipadMouseMenuOpened"] is True, why
    assert f["ipadKeyToast"] == "这张照片还没有调整", why
    assert f["ipadLongPress"] == {"beforeUp": False, "openAfterUp": True, "screen": "grid"}, why
    assert f["phoneLongPress"] == {"sheetOpen": True, "screen": "grid"}, why
