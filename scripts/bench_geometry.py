"""合成 JPEG 的完整尺寸、成片框和收框请求。用 --root 指向另一个版本的 src、web 所在目录。"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import resource
import statistics
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

WIDTH, HEIGHT = 4288, 2848
CROP = {"preset": "free", "rect": [0, 0, 1, 1]}


def measure(client: TestClient, url: str, geometry: dict, runs: int) -> None:
    timings: dict[str, list[float]] = {}
    digest = hashlib.sha256()

    def request(label: str, method: str, endpoint: str, body: dict) -> dict:
        start = time.perf_counter()
        response = client.request(method, url + endpoint, json=body)
        ms = (time.perf_counter() - start) * 1000
        response.raise_for_status()
        timings.setdefault(label, []).append(round(ms, 3))
        digest.update(response.content)
        return response.json()

    for i in range(runs):
        if i:
            # 每轮从没有裁切、没有几何纠正的状态开始。清除上轮的写入不计时。
            client.delete(url + "crop").raise_for_status()
            client.delete(url + "edit").raise_for_status()
        assert not client.get(url + "crop").json()["active"]
        live = {"geometry": geometry, "crop": CROP}
        size = request("live-size", "POST", "output-size", live)
        box = request("live-box", "POST", "gpu/box", {**live, "width": WIDTH, "height": HEIGHT})
        assert box["box"][2:] == size["photo"]
        request("edit", "PUT", "edit", {"geometry": geometry})
        stored = client.get(url + "crop").json()
        assert stored["preset"] == "free" and stored["rect"] == [round(v, 6) for v in box["valid"]]
        written = request("full-crop", "PUT", "crop", CROP)
        assert [round(v, 6) for v in written["rect"]] == stored["rect"]
    # 保存后通常已经是局部框，下一次查询不再走整框分支。单独记录。
    assert written["rect"] != CROP["rect"]
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    request("stored-size", "POST", "output-size", {})
    print(
        json.dumps(
            {
                "geometry": geometry,
                "photo": size["photo"],
                "sha256": digest.hexdigest(),
                "peak_before_stored_mib": round(peak / (1024**2 if sys.platform == "darwin" else 1024), 1),
            }
        )
    )
    for label, values in timings.items():
        print(json.dumps({"case": label, "ms": values, "median_ms": statistics.median(values)}))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--case", choices=["dist", "persp", "lens"], default="dist")
    args = parser.parse_args()
    root = args.root.resolve()
    if args.runs < 1 or not (root / "src/gxr_studio/app.py").is_file():
        parser.error("需要有效的源码目录和正的运行次数")
    sys.path.insert(0, str(root / "src"))
    os.environ.pop("GXR_STUDIO_SENTRY_DSN", None)
    from gxr_studio.app import create_app
    from gxr_studio.config import Settings

    cases = {"dist": {"vertical": 30, "distortion": -20}, "persp": {"vertical": 30}, "lens": {"distortion": 25}}
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        cfg = Settings(base / "library", base / "home", base / "export", (), web_dir=root / "web")
        path = cfg.library_dir / "2026/2026-12-10/R0000001.JPG"
        path.parent.mkdir(parents=True)
        image = np.random.default_rng(17).integers(0, 256, (HEIGHT, WIDTH, 3), np.uint8)
        Image.fromarray(image).save(path, quality=91, subsampling=1)
        del image
        os.utime(path, (1796893200, 1796893200))
        app = create_app(cfg)
        with TestClient(app, base_url="http://127.0.0.1:8765", headers={"X-GXR-Token": cfg.token}) as client:
            lib = app.state.ctx.lib
            if not lib.list_shots():
                lib.rebuild()
            pid = client.get("/api/photos").json()[0]["id"]
            measure(client, f"/api/photos/{pid}/", cases[args.case], args.runs)


if __name__ == "__main__":
    main()
