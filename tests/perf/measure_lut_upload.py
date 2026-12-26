"""在仓库根目录运行 uv run --frozen python tests/perf/measure_lut_upload.py --rounds 6。

只计 TestClient 完整 POST。每轮用新库首次导入，接着在同一个客户端重复导入。
输入、响应和索引的摘要可用于对照两个版本。所有数据现场合成。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import statistics
import tempfile
import time
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from gxr_studio import audit
from gxr_studio.app import create_app
from gxr_studio.config import Settings
from gxr_studio.lut.cube import write_cube


def measure(root: Path, size: int, rounds: int) -> dict:
    path = root / "srgb.cube"
    write_cube(path, lambda rgb: rgb * np.array([0.94, 0.87, 0.99]) + np.array([0.02, 0.05, 0.001]), size=size, title="srgb")
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    samples: dict[str, list[float]] = {"first": [], "duplicate": []}
    hashes: dict[str, str] = {}
    for i in range(rounds):
        folder = root / str(i)
        cfg = Settings(folder / "photos", folder / "data", folder / "output", (), web_dir=Path("web"))
        with TestClient(create_app(cfg), base_url=f"http://127.0.0.1:{cfg.port}", headers={"X-GXR-Token": cfg.token}) as client:
            for case, times in samples.items():
                start = time.perf_counter()
                response = client.post("/api/lut/upload", content=raw, headers={"X-GXR-Filename": path.name})
                times.append((time.perf_counter() - start) * 1000)
                assert response.status_code == 200, response.text
                item = response.json()
                assert item["cube_id"] == digest and item["size_3d"] == size and item["input_space"] == "srgb"
                assert item["duplicate"] == (case == "duplicate")
                result = hashlib.sha256(response.content).hexdigest()
                assert hashes.setdefault(case, result) == result
            stored = cfg.home_dir / "luts"
            assert (stored / f"{digest}.cube").read_bytes() == raw
            index = hashlib.sha256((stored / "library.json").read_bytes()).hexdigest()
            assert hashes.setdefault("index", index) == index
    return {
        "size": size,
        "bytes": len(raw),
        "sha256": digest,
        "result_sha256": hashes,
        "samples_ms": samples,
        "median_ms": {case: statistics.median(times) for case, times in samples.items()},
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=6)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("--rounds must be positive")
    os.environ.pop("GXR_STUDIO_SENTRY_DSN", None)
    audit.forbid_network(True)
    for size in (2, 33, 65):
        with tempfile.TemporaryDirectory() as directory:
            print(json.dumps(measure(Path(directory), size, args.rounds)), flush=True)


if __name__ == "__main__":
    main()
