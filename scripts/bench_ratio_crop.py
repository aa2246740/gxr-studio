"""用临时图库测固定比例裁切的完整尺寸请求，并核对原尺寸导出。运行 uv run --frozen python scripts/bench_ratio_crop.py。"""

from __future__ import annotations

import hashlib
import os
import statistics
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from gxr_studio import audit
from gxr_studio.app import create_app
from gxr_studio.config import Settings


def measure(client: TestClient, url: str, label: str, body: dict[str, Any]) -> dict[str, Any]:
    # 预热一次，计时只包住完整请求。每次都核对整个响应。
    warmup = client.post(url, json=body).raise_for_status()
    expected = warmup.json()
    times = []
    for _ in range(5):
        start = time.perf_counter()
        response = client.post(url, json=body)
        times.append(round((time.perf_counter() - start) * 1000, 3))
        assert response.raise_for_status().content == warmup.content
    print(label, expected["photo"], "ms", times, "median", statistics.median(times), "SHA-256", hashlib.sha256(warmup.content).hexdigest())
    return expected


def check_export(client: TestClient, url: str, size: dict[str, Any]) -> None:
    out = client.post(url + "/export", json={"size": "original"}).raise_for_status().json()
    path = Path(out["path"])
    with Image.open(path) as image:
        assert list(image.size) == size["sizes"]["original"] == [out["width"], out["height"]]
        print("export", image.size, "RGB SHA-256", hashlib.sha256(image.convert("RGB").tobytes()).hexdigest())
    print("JPEG SHA-256", hashlib.sha256(path.read_bytes()).hexdigest())


def run(root: Path) -> None:
    settings = Settings(root / "library", root / "home", root / "export", ())
    photo = settings.library_dir / "2026/2026-12-10/R0000001.JPG"
    photo.parent.mkdir(parents=True)
    pixels = np.random.default_rng(17).integers(0, 256, (2848, 4288, 3), np.uint8)
    Image.fromarray(pixels).save(photo, quality=91, subsampling=1)
    os.utime(photo, (1796893200, 1796893200))
    app = create_app(settings)
    with TestClient(app, base_url="http://127.0.0.1:8765", headers={"X-GXR-Token": settings.token}) as client:
        app.state.ctx.lib.rebuild()
        pid = client.get("/api/photos").raise_for_status().json()[0]["id"]
        url = f"/api/photos/{pid}"
        crop = {"preset": "3:2", "rect": [0.1, 0.1, 0.8, 0.8]}
        client.put(url + "/crop", json={**crop, "angle_deg": 3.5}).raise_for_status()
        saved = client.get(url + "/crop").raise_for_status().json()
        assert saved["preset"] == "3:2" and saved["angle_deg"] == 3.5
        hit = measure(client, url + "/output-size", "saved", {})
        assert hit["photo"] == [saved["pixels"]["width"], saved["pixels"]["height"]] == [3417, 2278]
        # 只改拉直角度，沿用已保存的框。原大小放不下，必须走搜索。
        tilt = {"geometry": {"straighten": 20}}
        miss = measure(client, url + "/output-size", "steeper", tilt)
        assert miss["photo"][0] < hit["photo"][0]
        assert client.get(url + "/crop").raise_for_status().json() == saved
        check_export(client, url, hit)
        client.put(url + "/edit", json=tilt).raise_for_status()
        assert client.post(url + "/output-size", json={}).raise_for_status().json() == miss
        check_export(client, url, miss)


if __name__ == "__main__":
    os.environ.pop("GXR_STUDIO_SENTRY_DSN", None)
    audit.forbid_network(True)
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp))
