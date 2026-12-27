"""用提交的 WebGPU 引擎逐像素核对双张合成、居中铺满及公共创意。"""

import io
from dataclasses import asdict
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from gpu_support import run_engine
from gxr_studio.finish.creative import Dual, apply_creative_rgb, compose_dual_rgb
from gxr_studio.finish.dual_compose import compose_aligned
from gxr_studio.render.params import Creative


@pytest.mark.browser_serial
def test_dual_readback(tmp_path: Path) -> None:
    rng = np.random.default_rng(876)
    images = [rng.integers(0, 256, (*size, 3), dtype=np.uint8) for size in ((197, 329), (197, 329), (381, 173), (457, 499), (3, 1), (3, 1))]
    files = {}
    for index, image in enumerate(images):
        encoded = io.BytesIO()
        Image.fromarray(image).save(encoded, "PNG")
        files[f"/{index}.png"] = encoded.getvalue()
    cases: list[dict[str, Any]] = []
    expected = {}
    for i, j in ((0, 1), (0, 2), (0, 3), (4, 5)):
        for mode in ("dblx_avg", "dblx_bright", "dblx_dark", "dblx_screen", "wide_diptych", "clone_shot"):
            for swap in (False, True):
                dual = Dual(mode, swap, -0.67, 0.33, 0.35, 0.17 if swap else 0)
                a, b = images[i], images[j]
                rgb = compose_dual_rgb(a, b, dual) if a.shape == b.shape else compose_aligned(a, b, dual)
                looks = [Creative()]
                if (i, j) == (0, 1) and swap:
                    looks += [Creative("hdf", 3), Creative("halation", strength=44), Creative("light_leak", seed=355)]
                for look in looks:
                    name = f"{i}-{j}-{mode}-{int(swap)}-{look.kind}"
                    expected[name] = apply_creative_rgb(rgb, look)
                    cases.append({"id": name, "slots": [f"/{i}.png", f"/{j}.png"], "dual": asdict(dual), "creative": look.to_json()})
        cases[-1]["clear"] = True
    actual, summary = run_engine(tmp_path, files, cases)
    print(summary["info"])
    for name, reference in expected.items():
        diff = np.abs(actual[name].astype(np.int16) - reference)
        print(f"{name} max={diff.max()}, mean={diff.mean():.6f} LSB")
        assert diff.max() == 0 and diff.mean() == 0, name
