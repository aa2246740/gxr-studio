"""合成 500 张照片，计时完整列表请求。可传入新目录保存每组响应，供两个版本逐字节比较。"""

from __future__ import annotations

import hashlib
import json
import os
import statistics
import sys
import tempfile
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

from fastapi.testclient import TestClient

from gxr_studio import audit
from gxr_studio.app import create_app
from gxr_studio.config import Settings
from gxr_studio.library.store import FileRecord, ShotRecord


def seed(ctx, size, edited, distinct):
    luts, lib = ctx.render.luts, ctx.lib
    grid = "".join(f"{r} {g} {b}\n" for b in range(2) for g in range(2) for r in range(2))
    keys = []
    for i in range(size):
        raw = f'# Input: sRGB\nTITLE "srgb-{i:04}"\nLUT_3D_SIZE 2\n{grid}'.encode()
        keys.append(luts.add(raw, f"srgb-{i:04}.cube")["cube_id"])
    assert len(luts.listing()["luts"]) == size
    if not keys:
        keys = ["0" * 64]  # 空库里仍有引用已删除 LUT 的照片
    day, stamp = "2021-01-01", "2021-01-01T12:00:00"
    folder = f"2021/{day}"
    with lib.lock, lib.db:
        lib.db.execute("BEGIN")
        for i in range(500):
            name = f"R{i:07}"
            digest = hashlib.sha256(name.encode()).hexdigest()
            jpg = FileRecord("jpg", f"{folder}/{name}.JPG", digest, 1000, 0)
            rec = ShotRecord(digest[:16], name, folder, day, "exif", stamp, "A12", "50mm", 200, 1, 4288, 2848, stamp, [jpg], int(i < edited))
            lib._insert_shot(rec)
    for i, shot in enumerate(lib.list_shots()):
        side = lib.fresh_sidecar(shot)
        if i < edited:
            side.update(lut=keys[i % distinct], rev=1)
        path = lib.sidecar_path_for(shot)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(side), encoding="utf-8")


def measure(client, size, edited, distinct, broken, output):
    ctx = client.app.state.ctx
    seed(ctx, size, edited, distinct)
    if broken:
        (ctx.settings.home_dir / "luts/library.json").write_bytes(b"{")
    url = "/api/photos?limit=500&offset=0"
    first = client.get(url)
    assert first.status_code == (500 if broken else 200)
    if not broken:
        rows = first.json()
        assert len(rows) == 500
        for field in ("thumb_url", "preview_url"):
            assert sum("&l=" in r[field] for r in rows) == edited
    case = f"library-{size}-edited-{edited}-distinct-{distinct}" + ("-broken" if broken else "")
    if output:
        (output / case).write_bytes(first.content)
    times = []
    for _ in range(5):
        start = perf_counter()
        response = client.get(url)
        times.append(round(1000 * (perf_counter() - start), 3))
        assert response.status_code == first.status_code and response.content == first.content
    luts = ctx.render.luts
    with patch.object(luts, "_read", wraps=luts._read) as read:
        assert client.get(url).content == first.content
    print(
        json.dumps(dict(case=case, status=first.status_code, reads=read.call_count, ms=times, median_ms=statistics.median(times))), flush=True
    )


def main():
    audit.forbid_volumes()
    audit.forbid_network()
    for key in tuple(os.environ):
        if key.startswith("GXR_STUDIO_"):
            del os.environ[key]
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    if output:
        output.mkdir()
    for size, edited, distinct, broken in (
        (128, 0, 0, False),
        (1, 500, 1, False),
        (64, 100, 8, False),
        (128, 500, 1, False),
        (128, 500, 128, False),
        (0, 500, 1, False),
        (1, 500, 1, True),
    ):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            os.environ["HOME"] = tmp
            (root / "volumes").mkdir()
            settings = Settings(root / "library", root / "app", root / "export", (root / "volumes",), min_free_bytes=0)
            with TestClient(
                create_app(settings), base_url="http://127.0.0.1:8765", headers={"X-GXR-Token": settings.token}, raise_server_exceptions=False
            ) as client:
                measure(client, size, edited, distinct, broken, output)


if __name__ == "__main__":
    main()
