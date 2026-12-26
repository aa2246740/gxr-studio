"""合成图库的首批接口，仓库根目录运行 uv run --frozen python tests/perf/measure_dates.py。

在两版代码下分别运行同一脚本，比较每种分布的 sha256 和耗时（毫秒）。
first 是建库、写好第一页 sidecar、请求健康检查后的首次并发，不清磁盘缓存。
只测 TestClient 收齐响应体，后续翻页、缩略图和浏览器绘制不计入。
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import sqlite3
import statistics
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path
from time import perf_counter

from fastapi.testclient import TestClient

from gxr_studio import audit
from gxr_studio.app import create_app
from gxr_studio.config import Settings
from gxr_studio.library.store import FileRecord, Library, ShotRecord

DATES = "/api/dates"
PHOTOS = "/api/photos?limit=500&offset=0"


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def seed(lib: Library, count: int, days: int) -> None:
    epoch = date(2021, 1, 1)
    lib.db.execute("BEGIN")
    for i in range(count):
        if days == 0:  # 两种未知日期混在一起
            day = "unknown" if i % 2 else None
        elif days == 1 or days == count or i % 79:
            day = (epoch + timedelta(days=i * days // count)).isoformat()
        else:
            day = None
        captured = f"{day}T14:{i // 60 % 60:02}:{i // 2 % 60:02}" if day and days else None
        folder = f"{day[:4]}/{day}" if day and days else "未知日期"
        name = f"R{i:07}"
        if days <= 1:  # 单组里每张同名、同刻，只能靠 shot_id 决胜
            name, folder = "R0000001", f"{folder}/{i}"
            captured = f"{day}T14:00:00" if days else None
        files = [FileRecord("jpg", f"{folder}/{name}.JPG", digest(f"jpg-{i}"), 4900011, 0)]
        if i % 3:
            files.append(FileRecord("dng", f"{folder}/{name}.DNG", digest(f"dng-{i}"), 18800011, 0))
        lib._insert_shot(
            ShotRecord(
                digest(str(i))[:16], name, folder, day, "exif", captured, "A12", "50mm", 200, 1, 4288, 2848, "2026-01-01T00:00:00", files
            )
        )
    lib.db.execute("COMMIT")
    for shot in lib.list_shots(limit=500):
        path = lib.sidecar_path_for(shot)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(lib.fresh_sidecar(shot)), encoding="utf-8")


def measure(client: TestClient, lib: Library, count: int, days: int) -> dict:
    bodies = {}

    def request(url):
        response = client.get(url)
        end = perf_counter()
        response.raise_for_status()
        return end, response.content

    def verify(url, body):
        assert bodies.setdefault(url, body) == body

    def together():
        # gallery.js 的 loadAll 并发取日期和第一页。两者各自的完成时刻都从发起并发算起。
        start = perf_counter()
        dates = pool.submit(request, DATES)
        photos = pool.submit(request, PHOTOS)
        dates_end, dates_body = dates.result()
        photos_end, photos_body = photos.result()
        verify(DATES, dates_body)
        verify(PHOTOS, photos_body)
        return [round((end - start) * 1000, 3) for end in (max(dates_end, photos_end), dates_end, photos_end)]

    def single(url):
        start = perf_counter()
        end, body = request(url)
        verify(url, body)
        return round((end - start) * 1000, 3)

    warm = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = together()
        dates = json.loads(bodies[DATES])
        assert sum(row["count"] for row in dates) == count
        assert len(json.loads(bodies[PHOTOS])) == min(count, 500)
        for _ in range(5):
            sample = [*together(), single(DATES), single(PHOTOS)]
            start = perf_counter()
            rows = lib.dates()
            sample.append(round((perf_counter() - start) * 1000, 3))
            assert rows == dates
            warm.append(sample)

    queries = lib.trace_queries()
    try:
        assert lib.dates() == dates
    finally:
        lib.db.set_trace_callback(None)
    assert len(queries) == 1
    return {
        "shots": count,
        "days": days,
        "groups": len(dates),
        "columns_ms": ["both", "parallel_dates", "parallel_photos", "dates", "photos", "store"],
        "first": first,
        "warm": warm,
        "warm_median": [statistics.median(column) for column in zip(*warm, strict=True)],
        "sha256": {url: hashlib.sha256(body).hexdigest() for url, body in bodies.items()},
        "plan": [row[3] for row in lib.db.execute("EXPLAIN QUERY PLAN " + queries[0])],
    }


def main() -> None:
    for key in list(os.environ):
        if key.startswith("GXR_STUDIO_"):
            del os.environ[key]
    audit.forbid_volumes()
    audit.forbid_network()
    print(json.dumps({"python": platform.python_version(), "sqlite": sqlite3.sqlite_version}))
    for count, days in [(15000, 1000), (1500, 100), (3000, 3000), (15000, 1), (15000, 0)]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            os.environ["HOME"] = tmp
            (root / "volumes").mkdir()
            settings = Settings(root / "lib", root / "app", root / "export", (root / "volumes",), min_free_bytes=0)
            app = create_app(settings)
            with TestClient(app, base_url="http://127.0.0.1:8765", headers={"X-GXR-Token": settings.token}) as client:
                lib = app.state.ctx.lib
                seed(lib, count, days)
                client.get("/api/health").raise_for_status()
                print(json.dumps(measure(client, lib, count, days)), flush=True)
    assert not audit.network_attempts()


if __name__ == "__main__":
    main()
