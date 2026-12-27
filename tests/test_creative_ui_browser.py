"""桌面真服务器、手机 WebGPU 和无显卡 WASM 路径的创意外观验收。"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from conftest import REAL_HOME
from support import shared_browser
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need
from test_viewer_browser import live as live

pytestmark = pytest.mark.browser_serial
DRIVER = Path(__file__).parent / "support" / "creative_ui_browser.mjs"


def test_desktop_creative(live) -> None:  # noqa: F811
    _need(RUNTIME.is_file() and shutil.which("node") is not None, "需要固定版本的 Playwright 和 Node")
    runtime, env = shared_browser.runtime_for_driver(RUNTIME, REAL_HOME)
    result = subprocess.run(
        ["node", str(DRIVER), str(runtime), "desktop"],
        input=json.dumps(live),
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    assert result.returncode == 0, result.stderr.replace(live["token"], "…")


@pytest.mark.parametrize("mode", ["gpu", "wasm", "ipad"])
def test_mobile_creative(tmp_path: Path, mode: str) -> None:
    _need(PKG.is_file() and MODULES.is_dir(), "需要手机 WASM 和前端依赖")
    _need(RUNTIME.is_file() and shutil.which("node") is not None, "需要固定版本的 Playwright 和 Node")
    photos = []
    for index in (1, 2):
        rgb = np.full((401, 607, 3), 30 + index, np.uint8)
        rgb[152:207, 180:251] = 255
        path = tmp_path / f"R000240{index}.JPG"
        Image.fromarray(rgb).save(path, quality=96)
        photos.append(str(path))
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"photos": photos, "mode": mode}), encoding="utf-8")
    result = _drive(DRIVER, manifest, tmp_path, "", shared_chromium=False)
    assert result.returncode == 0, result.stderr
