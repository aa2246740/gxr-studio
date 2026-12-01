"""自定义标志在电脑上端到端可用，和手机一样（Playwright，Vite 开发服务器）。

起因（机主 2026-12-01「怎么手机可以自定义logo，电脑不可以？」）。驱动脚本 tests/support/frame_logo_e2e_browser.mjs 每一步先量
「点得到吗」再点：边框 → 设置 → 标志 → 添加标志 → 选一张现做的白底品红 PNG → 预览、去白底 → 保存 → 我的标志里选中 →
更多选项的标志颜色 / 大小 → 舞台边框画出它 → 导出（电脑收下载）→ 重命名、删除。导出的 JPG 在这里查：边框上有一小块品红标志，
而不是 GXR 文字标志。测试 PNG 现做现用，不提交，不用任何厂商标志。报告和断言里没有照片信息。
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

from support import samples
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need, _pairs

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "frame_logo_e2e_browser.mjs"

RUNS = [
    {"name": "computer-1512x982", "context": {"viewport": {"width": 1512, "height": 982}}, "export": True},
    {
        "name": "ipad-landscape",
        "context": {"viewport": {"width": 1376, "height": 1032}, "hasTouch": True, "isMobile": True},
        "touch": 5,
        "export": False,
    },
]
NOTE = {
    "computer-1512x982": "标志只保存在这台电脑的浏览器里，不会上传；在手机上加的标志要在这里再加一次。",
    "ipad-landscape": "标志只保存在这台 iPad 的浏览器里，不会上传；在手机或电脑上加的标志要在这里再加一次。",
    "phone-portrait": "标志只保存在这台 iPhone 的浏览器里，不会上传；在电脑上加的标志要在这里再加一次。",
}
LAYOUT = {"computer-1512x982": "ipad-landscape", "ipad-landscape": "ipad-landscape", "phone-portrait": "phone-portrait"}


def _magenta_mark(dest: Path) -> None:
    """白底上一块品红圆角块：去白底后只剩品红，导出时好找（不提交，不是任何厂商标志）。"""
    img = Image.new("RGB", (240, 120), (255, 255, 255))
    ImageDraw.Draw(img).rounded_rectangle((16, 16, 224, 104), radius=20, fill=(255, 0, 255))
    img.save(dest, format="PNG")


def _magenta(arr: np.ndarray) -> np.ndarray:
    r, g, b = arr[..., 0].astype(int), arr[..., 1].astype(int), arr[..., 2].astype(int)
    return (r > 180) & (g < 90) & (b > 180)


def test_custom_logo_end_to_end_on_computer_and_ipad(tmp_path: Path) -> None:
    files = _pairs()[:2]
    samples.need_sample(len(files) >= 2, f"need a DNG+JPG pair in {REPO}")
    _need(len(files) >= 2, "need a DNG+JPG pair")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    logo = tmp_path / "magenta-mark.png"
    _magenta_mark(logo)
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    shot_dir = os.environ.get("GXR_FRAME_SHEETS_SHOT_DIR", "").strip()
    runs = json.loads(os.environ.get("GXR_FRAME_LOGO_E2E_RUNS", "null") or "null") or RUNS
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps({"pairs": [str(p) for p in files], "runs": runs, "logoPng": str(logo), "outDir": str(out_dir), "shotDir": shot_dir or None}),
        encoding="utf-8",
    )

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=900)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    assert report["error"] is None, report["error"]
    assert report["pageErrors"] == [], report["pageErrors"]

    for run in runs:
        got = report["runs"][run["name"]]
        why = json.dumps(got, ensure_ascii=False, indent=1)
        assert got["failed"] is None, f"{run['name']}: {got['failed']}\n{why}"
        assert got["layout"] == LAYOUT[run["name"]], why
        # 「更多」里的「标志」那一行：显示当前标志，「更换或添加 ›」关掉更多选项、打开标志面板（computer-logo 跟进）
        assert got["moreLogoBefore"] == "GXR 标志", why
        assert got["moreClosedOnSwitch"] is True, why
        assert got["deviceNote"] == NOTE[run["name"]], why
        # 预览有内容，去白底开关真的切换、右边预览跟着变
        assert got["keyOn"] is True and got["keyOff"] is False, why
        assert all(v > 0 for v in got["previewBefore"]), why
        assert got["previewKeyOff"] != got["previewKeyOn"], why
        # 保存后选中自定义标志、计数 1 / 12
        saved = got["afterSave"]
        assert saved["style"] == "hasselblad" and saved["show_logo"] is True, why
        assert saved["logo"] not in (None, "ricoh", "none"), why
        assert got["count"].startswith("1"), why
        assert got["customSelected"] is True, why
        # 更多选项里有标志颜色 / 大小并且能改
        assert got["customName"] and got["moreLogoAfter"] == got["customName"], why
        assert got["moreHasLogoRows"] == 1, why
        assert (got["afterMore"]["logo_mode"], got["afterMore"]["logo_size"]) == ("orig", "large"), why
        assert got["afterMore"]["logo"] == saved["logo"], why
        # 舞台边框画出了品红标志
        assert got["stageMagenta"] > 200, why
        # 删除后回到 GXR 标志
        assert got["renamed"] is True, why
        assert got["countAfterDelete"].startswith("0"), why
        assert got["afterDelete"]["logo"] == "ricoh", why

        if not run.get("export"):
            continue
        assert got["exportVia"] == ("download" if run["name"].startswith("computer") else "share"), why
        exported = Path(got["exported"])
        assert exported.is_file(), why
        with Image.open(exported) as img:
            arr = np.asarray(img.convert("RGB"))
        mask = _magenta(arr)
        h, w = mask.shape
        assert int(mask.sum()) > 400, f"{run['name']}: exported frame has no custom logo ({int(mask.sum())} magenta px)"
        ys, xs = np.nonzero(mask)
        # 一小块紧凑的标志，不是照片里零散的颜色
        assert (ys.max() - ys.min()) < h * 0.12 and (xs.max() - xs.min()) < w * 0.5, (ys.min(), ys.max(), xs.min(), xs.max(), h, w)
