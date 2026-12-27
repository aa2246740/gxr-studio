"""用提交的引擎读回成片，与 Python 的整数创意滤镜逐像素对拍。"""

from __future__ import annotations

import io
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from gpu_support import run_engine
from gxr_studio.finish.compose import finish_unframed
from gxr_studio.finish.creative import apply_creative_rgb
from gxr_studio.finish.spec import StampSpec
from gxr_studio.render.params import Creative, EditState


@pytest.mark.browser_serial
def test_creative_readback(tmp_path: Path) -> None:
    sky = np.full((379, 609, 3), 75, dtype=np.uint8)
    sky[:140] = (216, 238, 253)
    night = np.full((413, 701, 3), 28, dtype=np.uint8)
    night[157:197, 231:263] = (255, 217, 112)
    night[166:185, 240:254] = 255
    night[73:85, 501:519] = (165, 235, 255)
    edge = np.full((149, 257, 3), 32, dtype=np.uint8)
    edge[45:99, 64:122] = 255
    detail = np.random.default_rng(15).integers(0, 256, (195, 329, 3), dtype=np.uint8)
    scenes = {"night": night, "sky": sky, "edge": edge, "detail": detail, "tiny": detail[:3, :1], "white": np.full_like(edge, 255)}
    files: dict[str, bytes] = {}
    for name, rgb in scenes.items():
        encoded = io.BytesIO()
        Image.fromarray(rgb).save(encoded, "PNG")
        files[f"/{name}.png"] = encoded.getvalue()

    cases: list[dict[str, Any]] = []
    expected = {}

    def add(name: str, scene: str, spec: Creative, box: tuple[int, int, int, int] | None = None) -> None:
        rgb = scenes[scene]
        if box:
            height, width = rgb.shape[:2]
            x, y, w, h = box
            expected[name], _ = finish_unframed(
                rgb,
                EditState(creative=spec),
                stage="final",
                stamp=StampSpec(),
                crop_rect=(x / width, y / height, w / width, h / height),
                taken=None,
                file_time=None,
                from_raw=False,
            )
        else:
            expected[name] = apply_creative_rgb(rgb, spec)
        cases.append(
            {
                "id": name,
                "source": scene,
                "jpg": f"/{scene}.png",
                "geometry": {"box": box},
                "look": {"creative": spec.to_json()},
            }
        )

    add("sky", "sky", Creative("hdf", 3))
    for level in (1, 2, 3):
        add(f"lamp{level}", "night", Creative("hdf", level))
    add("halation", "edge", Creative("halation"))
    for seed in (1, 41293, 65535):
        add(f"leak{seed}", "detail", Creative("light_leak", seed=seed))
    add("repeat", "detail", Creative("light_leak", seed=41293))
    for kind in ("light_leak", "hdf", "halation"):
        for strength in (0, 50, 100):
            add(f"{kind}{strength}", "edge", Creative(kind, strength=strength, seed=55))
    add("crop", "detail", Creative("light_leak", strength=78.5, seed=4665), (27, 19, 203, 161))
    add("texture", "detail", Creative("hdf", strength=42.75))
    add("tiny", "tiny", Creative("hdf"))
    add("clipped", "white", Creative("hdf"))
    add("off", "detail", Creative())
    actual, summary = run_engine(tmp_path, files, cases)
    print(summary["info"])
    for name, reference in expected.items():
        diff = np.abs(actual[name].astype(np.int16) - reference)
        print(f"{name}: max={diff.max()}, mean={diff.mean():.6f} LSB")
        assert diff.max() == 0 and diff.mean() == 0.0, name
    np.testing.assert_array_equal(actual["off"], detail)
    np.testing.assert_array_equal(actual["repeat"], actual["leak41293"])
    assert not np.array_equal(actual["leak1"], actual["leak65535"])
    np.testing.assert_array_equal(actual["halation"][45:99, 64:122], edge[45:99, 64:122])
    assert actual["halation"][72, 62, 0] > actual["halation"][72, 62, 2]
    assert np.ptp(actual["sky"][140:], axis=2).max() == 0
    assert actual["sky"][140:].max() < 105
    lamps = [actual[f"lamp{level}"] for level in (1, 2, 3)]
    assert lamps[0].mean() < lamps[1].mean() < lamps[2].mean()
    assert lamps[2][180, 268, 0] > lamps[2][180, 268, 2]
