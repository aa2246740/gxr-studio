"""真服务和两种移动预览的双张编辑、持久化、顺序导出。只用合成图。"""

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from conftest import REAL_HOME
from support import shared_browser
from test_dual_backend import _exif
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need
from test_viewer_browser import live as live

pytestmark = pytest.mark.browser_serial
DRIVER = Path(__file__).parent / "support" / "dual_ui_browser.mjs"


def test_desktop_dual(live, settings) -> None:  # noqa: F811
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
    report = json.loads(result.stdout.strip().splitlines()[-1])
    path = settings.export_dir / report["filename"]
    assert path.is_file() and report["format"] == "jpeg"
    assert (report["width"], report["height"]) == (640, 480)
    _exif(path, "clone_shot", (640, 480))
    print(report)


@pytest.mark.parametrize("mode", ["gpu", "wasm", "ipad"])
def test_mobile_dual(tmp_path: Path, mode: str) -> None:
    _need(PKG.is_file() and MODULES.is_dir(), "需要手机 WASM 和前端依赖")
    _need(RUNTIME.is_file() and shutil.which("node") is not None, "需要固定版本的 Playwright 和 Node")
    photos = []
    short, long = (2848, 4288) if mode == "gpu" else (803, 1207)
    for index, (height, width) in enumerate(((short, long), (long, short))):
        rgb = np.full((height, width, 3), (22, 40 + index * 94, 60), np.uint8)
        rgb[150:500, 180:450] = 255
        path = tmp_path / f"R000240{index + 1}.JPG"
        Image.fromarray(rgb).save(path, quality=96)
        photos.append(str(path))
    manifest = tmp_path / "manifest.json"
    output = tmp_path / "dual.jpg"
    manifest.write_text(json.dumps({"photos": photos, "mode": mode, "output": str(output)}), encoding="utf-8")
    result = _drive(DRIVER, manifest, tmp_path, "", shared_chromium=False)
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout.strip().splitlines()[-1])
    print(mode, report)
    assert 0 < report["peak"] <= 512 * 1024 * 1024
    assert [mark["stage"] for mark in report["marks"]] == ["slot_a", "slot_b", "prepare", "ink", "complete"]
    rgb = short * long * 3
    assert [mark["js"] for mark in report["marks"]] == [rgb, 2 * rgb, rgb, rgb, report["bytes"]]
    assert output.stat().st_size == report["bytes"]
    with Image.open(output) as image:
        assert image.format == "JPEG"
        assert image.size == (short, long)
        _exif(output, "clone_shot", image.size)
