"""电脑、iPad 和手机横屏的边框面板：「设置」看得见，点开后「标志」点得到，标志页能换标志（Playwright，Vite 开发服务器）。

起因（机主 2026-12-01「电脑端边框加不了 logo」）：ipad.css 给 iPad/电脑版式（和手机横屏）的款式卡写了 display: grid，
比 shell.css 的 `.band .strip[hidden]` 更具体，盖过了 hidden。点「设置」后「设置」按设计藏起来，款式卡却还占着面板，
「‹ 边框 / 标志」那排被挤到卡片下面、点不到，看上去就是「‹ 更多 哈苏水印」一行、没有「设置」。手机竖屏不受影响。

驱动脚本 tests/support/frame_logo_entry_browser.mjs 每一步先量「点得到吗」（滚进视野后中心点打到的是它自己），点不到就记下、这一轮停下，
不靠点击超时。报告里只有选择器、尺寸和边框状态，没有照片信息。`GXR_FRAME_LOGO_SHOT_DIR` 有值时存截图。
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest

from support import samples
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need, _pairs

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "frame_logo_entry_browser.mjs"
LOGO_STYLES = ["hasselblad", "leica"]

RUNS = [
    # 机主的 MacBook Pro 窗口：哈苏水印 → 设置 → 标志 → 换标志；徕卡水印同样；白边有选项但没有标志；「无」没有「设置」。
    {
        "name": "computer-1512x982",
        "context": {"viewport": {"width": 1512, "height": 982}},
        "styles": ["hasselblad", "leica", "gallery", "none"],
        "pickLogo": True,
    },
    # 宽不到 1440 的电脑窗口，侧边面板窄一档（359 px）。
    {"name": "computer-1280x800", "context": {"viewport": {"width": 1280, "height": 800}}, "styles": ["hasselblad"], "pickLogo": False},
    {
        "name": "ipad-portrait",
        "context": {"viewport": {"width": 1032, "height": 1376}, "hasTouch": True, "isMobile": True},
        "touch": 5,
        "styles": ["hasselblad"],
        "pickLogo": False,
    },
    {
        "name": "phone-landscape",
        "context": {"viewport": {"width": 844, "height": 390}, "hasTouch": True, "isMobile": True},
        "touch": 1,
        "styles": ["hasselblad"],
        "pickLogo": False,
    },
]
LAYOUT = {
    "computer-1512x982": "ipad-landscape",
    "computer-1280x800": "ipad-landscape",
    "ipad-portrait": "ipad-portrait",
    "phone-landscape": "phone-landscape",
}


def test_frame_settings_reach_the_logo_on_every_wide_layout(tmp_path: Path) -> None:
    files = _pairs()[:2]
    samples.need_sample(len(files) >= 2, f"need a DNG+JPG pair in {REPO}")
    _need(len(files) >= 2, "need a DNG+JPG pair")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    shot_dir = os.environ.get("GXR_FRAME_LOGO_SHOT_DIR", "").strip()
    if shot_dir:
        Path(shot_dir).mkdir(parents=True, exist_ok=True)
    runs = [{**run, "logoStyles": LOGO_STYLES, "shotDir": shot_dir or None} for run in RUNS]
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"pairs": [str(p) for p in files], "runs": runs}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=360)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    assert report["error"] is None, report["error"]
    assert report["pageErrors"] == [], report["pageErrors"]

    for run in RUNS:
        got = report["runs"][run["name"]]
        why = json.dumps(got, ensure_ascii=False, indent=1)
        assert got["layout"] == LAYOUT[run["name"]], why
        assert got["failed"] is None, f"{run['name']}: {got['failed']}\n{why}"
        bad = [s for s in got["steps"] if not s["ok"]]
        assert not bad, f"{run['name']}\n{why}"
        labels = [s["label"] for s in got["steps"]]
        for style in run["styles"]:
            if style == "none":
                assert "none: 设置 stays away" in labels, why
                continue
            assert f"{style}: 设置 visible" in labels and f"{style}: options open" in labels, why
            if style in LOGO_STYLES:
                want = f"{style}: logo changed" if run["pickLogo"] else f"{style}: 标志 reachable"
                assert want in labels, why

    # 换标志和手机一样落到 photo.border 上（logo / show_logo）
    changed = [s for s in report["runs"]["computer-1512x982"]["steps"] if s["label"].endswith("logo changed")]
    assert [s["label"].split(":")[0] for s in changed] == LOGO_STYLES
    for step in changed:
        before, after = step["before"], step["after"]
        assert (before["logo"], before["show_logo"]) != (after["logo"], after["show_logo"]), step
        if step["target"] == "none":
            assert after["show_logo"] is False or after["logo"] == "none", step
        else:
            assert after == {**after, "logo": "ricoh", "show_logo": True}, step
