"""真服务和两种移动预览的双张编辑、持久化、顺序导出。只用合成图。"""

import json
import math
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from conftest import REAL_HOME
from gxr_studio.finish.creative import Dual
from gxr_studio.finish.dual_compose import compose_aligned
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
        # 高频纹理与高反差边：若回退预览改用双线性而非可见窗口 Lanczos3，异朝向铺满误差会立刻跃升至数十 LSB。
        yy = np.arange(height, dtype=np.int32)[:, None]
        xx = np.arange(width, dtype=np.int32)[None, :]
        stripe = ((xx // (3 + index) + yy // (5 - index)) % 2) * 140
        checker = (((xx * 7 + yy * 11 + index * 29) // 13) % 2) * 60
        rgb = np.stack(
            [
                (28 + stripe + (xx * 180) // width) % 256,
                (44 + index * 70 + checker + (yy * 160) // height) % 256,
                (64 + ((stripe + checker) // 2)) % 256,
            ],
            axis=-1,
        ).astype(np.uint8)
        rgb[150:500, 180:450] = 255
        path = tmp_path / f"R000240{index + 1}.JPG"
        Image.fromarray(rgb).save(path, quality=96)
        photos.append(str(path))
    manifest = tmp_path / "manifest.json"
    output = tmp_path / "dual.jpg"
    preview_out = tmp_path / "preview.png"
    manifest.write_text(
        json.dumps({"photos": photos, "mode": mode, "output": str(output), "preview": str(preview_out)}),
        encoding="utf-8",
    )
    result = _drive(DRIVER, manifest, tmp_path, "", shared_chromium=False)
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout.strip().splitlines()[-1])
    print(mode, report)
    # 核对混合朝向实时预览（GPU 与 WASM 回退）逐像素对齐 Lanczos3 + compose_aligned。
    decoded_slots = []
    for photo_path in photos:
        with Image.open(photo_path) as im:
            w, h = im.size
            scale = min(1.0, 2048 / max(w, h), math.sqrt(1_800_000 / (w * h)))
            if scale < 1.0:
                im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.Resampling.LANCZOS)
            decoded_slots.append(np.asarray(im.convert("RGB")))
    expected_preview = compose_aligned(decoded_slots[0], decoded_slots[1], Dual("dblx_avg"))
    with Image.open(preview_out) as actual_im:
        actual_preview = np.asarray(actual_im.convert("RGB"))
    assert actual_preview.shape == expected_preview.shape
    diff = np.abs(actual_preview.astype(np.int16) - expected_preview.astype(np.int16))
    print(f"{mode} mixed-orientation preview diff: max={diff.max()}, mean={diff.mean():.4f} LSB")
    assert diff.max() == 0 and diff.mean() == 0.0
    assert 0 < report["peak"] <= 512 * 1024 * 1024
    assert [mark["stage"] for mark in report["marks"]] == ["slot_a", "slot_b", "prepare", "ink", "complete"]
    rgb = short * long * 3
    assert [mark["js"] for mark in report["marks"]] == [rgb, 2 * rgb, rgb, rgb, report["bytes"]]
    assert output.stat().st_size == report["bytes"]
    with Image.open(output) as image:
        assert image.format == "JPEG"
        assert image.size == (short, long)
        _exif(output, "clone_shot", image.size)
