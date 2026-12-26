"""合成 JPEG 的完整导出基准。每一类单独起进程，避免混用进程峰值。

    uv run --frozen python scripts/bench_jpeg_base.py base --runs 5

用同一份脚本分别跑优化前后，逐行比较导出及预览的像素、EXIF、ICC 摘要。
"""

from __future__ import annotations

import argparse
import io
import json
import os
import resource
import sys
import tempfile
from hashlib import sha256
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from gxr_studio.app import create_app
from gxr_studio.config import Settings
from gxr_studio.finish import compose

EDITS = {
    "none": {"adjust": {}, "curve": None},
    "exposure": {"adjust": {"exposure_ev": 0.33}, "curve": None},
    "base": {
        "adjust": {"exposure_ev": 0.5, "wb": {"warm": 20, "tint": -7}, "contrast": 14, "highlight": -8, "shadow": 5},
        "curve": {"r": [[0, 2], [110, 120], [255, 255]], "master": [[0, 0], [168, 155], [255, 255]]},
    },
}


def _fingerprint(image: Image.Image) -> dict:
    icc = image.info["icc_profile"]
    if icc[36:40] != b"acsp":
        raise ValueError("缺少有效的 ICC 头")
    # Little CMS 每个进程生成 sRGB 时会写入当前时间。只排除 ICC 头的创建日期字段。
    return {
        "size": image.size,
        "pixels": sha256(image.tobytes()).hexdigest(),
        "exif": sha256(image.info.get("exif", b"")).hexdigest(),
        "icc": sha256(icc[:24] + icc[36:]).hexdigest(),
        "icc_bytes": len(icc),
        "icc_created": icc[24:36].hex(),
    }


def _measure(client: TestClient, url: str, case: str, runs: int) -> None:
    apply_base = compose.apply_base
    durations = []

    def timed(*args, **kwargs):
        start = perf_counter()
        result = apply_base(*args, **kwargs)
        durations.append((perf_counter() - start) * 1000)
        return result

    client.put(url + "/edit", json=EDITS[case]).raise_for_status()
    with patch.object(compose, "apply_base", timed):
        for i in range(runs):
            durations.clear()
            start = perf_counter()
            response = client.post(url + "/export", json={"size": "original", "format": "jpeg"})
            elapsed = (perf_counter() - start) * 1000
            peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1048576 if sys.platform == "darwin" else 1024)
            response.raise_for_status()
            path = Path(response.json()["path"])
            if not path.resolve().is_relative_to(client.app.state.ctx.settings.export_dir.resolve()):
                raise ValueError("导出文件不在临时目录内")
            with Image.open(path) as image:
                row = {"case": case, "run": i + 1, "ms": elapsed, "apply_base_ms": sum(durations), "peak_mib": peak}
                print(json.dumps({**row, "bytes": path.stat().st_size, **_fingerprint(image)}), flush=True)
            path.unlink()
    preview = client.get(url + "/render", params={"stage": "final", "size": "preview"})
    preview.raise_for_status()
    with Image.open(io.BytesIO(preview.content)) as image:
        print(json.dumps({"case": case, "preview": True, **_fingerprint(image)}))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", choices=EDITS)
    parser.add_argument("--runs", type=int, default=5)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs 必须为正数")
    os.environ.pop("GXR_STUDIO_SENTRY_DSN", None)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        settings = Settings(root / "library", root / "home", root / "export", ())
        path = settings.library_dir / "2026/2026-12-10/R0000001.JPG"
        path.parent.mkdir(parents=True)
        rgb = np.random.default_rng(17).integers(0, 256, (2848, 4288, 3), np.uint8)
        Image.fromarray(rgb).save(path, quality=91, subsampling=1)
        del rgb
        os.utime(path, (1796893200, 1796893200))
        app = create_app(settings)
        with TestClient(app, base_url="http://127.0.0.1:8765", headers={"X-GXR-Token": settings.token}) as client:
            lib = app.state.ctx.lib
            if not lib.list_shots():
                lib.rebuild()
            photo = client.get("/api/photos").raise_for_status().json()[0]
            _measure(client, f"/api/photos/{photo['id']}", args.case, args.runs)


if __name__ == "__main__":
    main()
