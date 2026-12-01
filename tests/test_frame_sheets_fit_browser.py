"""边框面板打开的工作表（标志、添加标志、更多选项、时间戳）在电脑、iPad 上整张落在窗口里，每个控件滚进视野后点得到（Playwright，Vite）。

起因（机主 2026-12-01「怎么手机可以自定义logo，电脑不可以？」）：工作表挂在 .app 上，iPad/电脑版式把它横向居中、贴在窗口底下，
宽 460。「更多选项」只有两行，于是成了窗口底部一个矮盒子，压在配方条和胶片条上，离点它的右侧面板很远，看着像被截掉。
现在和相机配方表（.ms.recipe-sheet）一样上下也居中；内容多了照旧在 .ms-body 里滚。

驱动脚本 tests/support/frame_sheets_fit_browser.mjs 只报选择器、尺寸和状态，不含照片信息。`GXR_FRAME_SHEETS_SHOT_DIR` 有值时存截图。
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from support import samples
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need, _pairs

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "frame_sheets_fit_browser.mjs"

RUNS = [
    {"name": "computer-1407x882", "context": {"viewport": {"width": 1407, "height": 882}}},
    {"name": "computer-1280x800", "context": {"viewport": {"width": 1280, "height": 800}}},
    {
        "name": "ipad-landscape",
        "context": {"viewport": {"width": 1376, "height": 1032}, "hasTouch": True, "isMobile": True},
        "touch": 5,
    },
]
SHEETS = ["logo", "logoUpload", "more", "stamp"]


def _test_logo(dest: Path) -> None:
    """现做一张白底深色圆角块的测试 PNG（不提交，不用任何厂商标志）。"""
    img = Image.new("RGB", (240, 120), (255, 255, 255))
    ImageDraw.Draw(img).rounded_rectangle((20, 20, 220, 100), radius=24, fill=(30, 60, 140))
    img.save(dest, format="PNG")


def test_frame_sheets_fit_the_window_on_computer_and_ipad(tmp_path: Path) -> None:
    files = _pairs()[:2]
    samples.need_sample(len(files) >= 2, f"need a DNG+JPG pair in {REPO}")
    _need(len(files) >= 2, "need a DNG+JPG pair")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    logo = tmp_path / "test-mark.png"
    _test_logo(logo)
    shot_dir = os.environ.get("GXR_FRAME_SHEETS_SHOT_DIR", "").strip()
    if shot_dir:
        Path(shot_dir).mkdir(parents=True, exist_ok=True)
    runs = json.loads(os.environ.get("GXR_FRAME_SHEETS_RUNS", "null") or "null") or RUNS
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "pairs": [str(p) for p in files],
                "runs": runs,
                "logoPng": str(logo),
                "shotDir": shot_dir or None,
                "shotPrefix": os.environ.get("GXR_FRAME_SHEETS_SHOT_PREFIX", ""),
            }
        ),
        encoding="utf-8",
    )

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=360)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    dump = os.environ.get("GXR_FRAME_SHEETS_REPORT", "").strip()
    if dump:
        Path(dump).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    assert report["error"] is None, report["error"]
    assert report["pageErrors"] == [], report["pageErrors"]

    for run in runs:
        got = report["runs"][run["name"]]
        why = json.dumps(got, ensure_ascii=False, indent=1)
        assert "error" not in got, why
        if not run["name"].startswith("phone"):
            assert got["layout"].startswith("ipad"), why
        for name in SHEETS:
            sheet = got["sheets"][name]
            assert not sheet.get("missing"), f"{run['name']} {name}: {why}"
            assert sheet["inView"], f"{run['name']} {name} not inside the window: {sheet['rect']} vs {sheet['viewport']}"
            assert sheet["unreachable"] == [], f"{run['name']} {name}: {sheet['unreachable']}"
            assert sheet["controls"] > 0, f"{run['name']} {name}: no controls"
            # 电脑和 iPad 上和相机配方表一样居中，不贴底压着配方条和胶片条
            if got["layout"].startswith("ipad"):
                rect, (vw, vh) = sheet["rect"], sheet["viewport"]
                assert abs(rect["y"] + rect["h"] / 2 - vh / 2) <= 2, f"{run['name']} {name} not centred: {rect} in {vw}x{vh}"
                assert abs(rect["x"] + rect["w"] / 2 - vw / 2) <= 2, f"{run['name']} {name} not centred: {rect} in {vw}x{vh}"
