"""合成图库里，列表的 LUT 标识要与逐张读取一致，读取范围只限本页。"""

from __future__ import annotations

import io
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import pytest
from PIL import Image

from gxr_studio import audit
from gxr_studio.lut.errors import LutError
from gxr_studio.lut.library import LutLibrary
from test_api import import_all
from test_lut_library import _photo_files, cube_bytes, upload
from test_lut_library import client as client


@pytest.fixture
def page(client, card):
    import_all(client)
    ctx = client.app.state.ctx
    # 导入另起的 HDR 任务会改变列表中的状态，等它写完再逐字节比对。
    for job in ctx.jobs.all():
        if job.kind == "hdr":
            job.thread.join(timeout=10)
            assert not job.running and job.error is None
    shots = ctx.lib.list_shots()
    paths = [ctx.lib.sidecar_path_for(s) for s in shots]
    return ctx.lib, ctx.render.luts, paths


def apply_luts(paths, *keys):
    for path, key in zip(paths, keys):
        # 手改 sidecar，故意不改索引里的 rev。
        side = json.loads(path.read_bytes())
        side["lut"] = key
        path.write_text(json.dumps(side), encoding="utf-8")


def single_responses(client, lib, limit, offset=0):
    shots = lib.list_shots(limit=limit, offset=offset)
    return b"[" + b",".join(client.get(f"/api/photos/{s['shot_id']}").raise_for_status().content for s in shots) + b"]"


def test_page_reads_once_and_matches_individual_photos(client, page):
    lib, luts, paths = page
    raw = cube_bytes(size=2, comments="# Input: sRGB\n")
    first = luts.add(raw, "first.cube")["cube_id"]
    second = luts.add(cube_bytes(title="second", size=2), "second.cube")["cube_id"]
    apply_luts(paths[1:], first, first, second, "0" * 64, "bad-id", "")
    url = "/api/photos?offset=1&limit=6"

    def check():
        expected = single_responses(client, lib, 6, offset=1)
        with (
            patch.object(luts, "_read", wraps=luts._read) as read,
            patch.object(lib, "read_sidecar_or_default", wraps=lib.read_sidecar_or_default) as side,
        ):
            result = client.get(url).raise_for_status()
        assert result.content == expected and len(result.json()) == 6
        assert read.call_count == 1 and side.call_count == 6
        return result.content

    original = check()
    luts.patch(first, {"output_gamut": "rec2020"})
    changed = check()
    assert changed != original
    luts.delete(first)
    deleted = check()
    assert deleted not in (original, changed)
    luts.add(raw, "first.cube")
    assert check() == original


def test_page_skips_lut_library_for_unedited_or_bad_sidecars(client, page):
    lib, luts, paths = page
    paths[0].write_bytes(b"{")
    paths[1].unlink()
    apply_luts(paths[2:], 42, "0" * 64)
    with patch.object(luts, "private", side_effect=AssertionError("unexpected LUT access")):
        assert client.get("/api/photos?limit=3").content == single_responses(client, lib, 3)
        assert client.get("/api/photos?offset=5000").json() == []
    assert paths[0].read_bytes() == b"{" and not paths[1].exists()


def test_page_preserves_private_dir_and_validates_unreferenced_items(client, page):
    _, luts, paths = page
    key = luts.add(cube_bytes(size=2), "first.cube")["cube_id"]
    other = luts.add(cube_bytes(title="other", size=2), "other.cube")["cube_id"]
    apply_luts(paths, key)
    client.get("/api/photos").raise_for_status()
    audit.protect(luts.home)
    try:
        result = client.get("/api/photos")
        assert result.status_code == 422 and result.json()["error"] == "private_path_forbidden"
    finally:
        audit.unprotect(luts.home)
    path = luts.home / "luts/library.json"
    doc = json.loads(path.read_bytes())
    doc["items"][other]["version"] = False
    path.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(LutError) as error:
        client.get("/api/photos")
    assert error.value.code == "lut_library_unreadable"


def test_read_holds_only_lut_lock_and_propagates_io_errors(client, page):
    lib, luts, paths = page
    apply_luts(paths, "0" * 64)

    def available(lock):
        if not lock.acquire(blocking=False):
            return False
        lock.release()
        return True

    def fail(directory, *, persist=True):
        assert persist and directory.fd >= 0
        assert not pool.submit(available, luts.lock).result()
        assert pool.submit(available, lib.lock).result()
        raise OSError("synthetic read failure")

    with ThreadPoolExecutor(max_workers=1) as pool, patch.object(luts, "_read", side_effect=fail):
        with pytest.raises(OSError, match="synthetic read failure"):
            client.get("/api/photos")
    assert client.get("/api/photos?limit=1").content == single_responses(client, lib, 1)


def test_legacy_upgrade_missing_cube_and_pending_deletion(client, page):
    lib, luts, paths = page
    first = luts.add(cube_bytes(size=2), "first.cube")["cube_id"]
    other = luts.add(cube_bytes(title="other", size=2), "other.cube")["cube_id"]
    apply_luts(paths, first, other)
    path = luts.home / "luts/library.json"
    path.unlink()
    url = "/api/photos?limit=2"
    actual = client.get(url).raise_for_status().content
    assert path.exists() and actual == single_responses(client, lib, 2)
    doc = json.loads(path.read_bytes())
    doc["items"][other].pop("attribution_version")
    path.write_text(json.dumps(doc), encoding="utf-8")
    cube = path.with_name(f"{other}.cube")
    raw = cube.read_bytes()
    cube.unlink()
    with patch.object(luts, "_read", wraps=luts._read) as read:
        missing = client.get(url).raise_for_status().content
    assert missing != actual and missing == single_responses(client, lib, 2)
    assert read.call_count == 1
    cube.write_bytes(b"changed")
    with pytest.raises(LutError) as error:
        client.get(url)
    assert error.value.code == "cube_changed"
    cube.write_bytes(raw)
    del doc["items"][other]
    doc["pending_deletes"] = [other]
    path.write_text(json.dumps(doc), encoding="utf-8")
    client.get(url).raise_for_status()
    assert not cube.exists() and json.loads(path.read_bytes())["pending_deletes"] == []


@pytest.mark.parametrize("same_lut", [True, False])
def test_page_uses_changes_to_shared_lut_library_until_last_sidecar(client, page, monkeypatch, same_lut):
    lib, luts, paths = page
    first = luts.add(cube_bytes(size=2), "first.cube")["cube_id"]
    second = luts.add(cube_bytes(title="second", size=2), "second.cube")["cube_id"]
    apply_luts(paths, second if same_lut else first, second)
    before = single_responses(client, lib, 2)
    original = lib.read_sidecar_or_default
    # 另一图库共用应用数据目录，有独立的库实例和锁。
    writer = LutLibrary(luts.home)

    def change():
        assert luts.lock.acquire(blocking=False), "读下一张 sidecar 时还持有 LUT 锁"
        luts.lock.release()
        writer.patch(second, {"input_range": "legal"})

    def read(shot):
        result = original(shot)
        if lib.sidecar_path_for(shot) == paths[1]:
            pool.submit(change).result(timeout=10)
        return result

    with ThreadPoolExecutor(max_workers=1) as pool, monkeypatch.context() as mp, patch.object(luts, "_read", wraps=luts._read) as lookup:
        mp.setattr(lib, "read_sidecar_or_default", read)
        during = client.get("/api/photos?limit=2").raise_for_status().content
        assert lookup.call_count == 1
    after = client.get("/api/photos?limit=2").content
    assert after != before and during == after == single_responses(client, lib, 2)


@pytest.fixture
def edited_pair(client, volumes):
    folder = volumes / "SYNTHETIC/DCIM/100RICOH"
    folder.mkdir(parents=True)
    for i in (1, 2):
        Image.new("RGB", (64, 40), (5, 200, 40 + 10 * i)).save(folder / f"R{i:07}.JPG", quality=95)
    import_all(client)
    first, second = client.get("/api/photos").raise_for_status().json()
    header = "# Input: sRGB\n# Output: sRGB\n"
    raw = cube_bytes(lambda x: x * [0.5, 0.6, 0.5] + [0.18, 0.15, 0.12], size=2, comments=header)

    def edit(row, data):
        key = upload(client, data).raise_for_status().json()["cube_id"]
        client.put(f"/api/photos/{row['id']}/edit", json={"lut": key}).raise_for_status()
        return key

    edit(first, cube_bytes(size=2, comments=header))
    key = edit(second, raw)
    return first, second, key, raw


def image_urls(row):
    return row["thumb_url"], row["preview_url"]


@pytest.mark.parametrize("change", ["delete", "slog3", "gamma24"])
def test_inflight_lut_urls_separate_changed_and_restored_images(client, edited_pair, change):
    _, second, key, raw = edited_pair

    def urls():
        rows = client.get("/api/photos?limit=2").raise_for_status().json()
        assert rows[1]["id"] == second["id"]
        return image_urls(rows[1])

    before = urls()
    lib = client.app.state.ctx.lib
    read = lib.read_sidecar_or_default
    paused, resume = threading.Event(), threading.Event()

    def pause_before_second(shot):
        if shot["shot_id"] == second["id"]:
            paused.set()
            assert resume.wait(timeout=10)
        return read(shot)

    endpoint = f"/api/luts/{key}"
    with ThreadPoolExecutor(max_workers=1) as pool, patch.object(lib, "read_sidecar_or_default", side_effect=pause_before_second):
        future = pool.submit(urls)
        try:
            assert paused.wait(timeout=10)
            if change == "delete":
                client.delete(endpoint).raise_for_status()
            else:
                client.patch(endpoint, json={"input_space": change}).raise_for_status()
        finally:
            resume.set()
        during = future.result(timeout=10)
    assert during == urls() and all(old != new for old, new in zip(before, during, strict=True))
    # 即使响应标为 no-store，浏览器也会在同页复用同一链接上已解码的图片。
    changed = [client.get(url).raise_for_status() for url in during]
    if change == "delete":
        assert upload(client, raw).raise_for_status().json()["cube_id"] == key
    else:
        client.patch(endpoint, json={"input_space": "srgb"}).raise_for_status()
    assert urls() == before
    for url, old in zip(before, changed, strict=True):
        restored = client.get(url).raise_for_status()
        with Image.open(io.BytesIO(old.content)) as original, Image.open(io.BytesIO(restored.content)) as edited:
            expected = (55, 160) if change == "gamma24" else (5, 200)
            assert original.getpixel((10, 10))[:2] == pytest.approx(expected, abs=3)
            assert edited.getpixel((10, 10))[:2] == pytest.approx((48, 158), abs=3)
        assert old.headers["cache-control"] == ("private, no-cache" if change == "gamma24" else "private, no-store")
        assert restored.headers["cache-control"] == "private, no-cache"


@pytest.mark.parametrize("change", ["delete", "slog3", "gamma24"])
def test_late_fetch_after_page_delivery_retires_only_the_mismatched_photo_links(client, edited_pair, change):
    first, second, key, raw = edited_pair
    endpoint = f"/api/luts/{key}"

    def urls():
        rows = client.get("/api/photos?limit=2").raise_for_status().json()
        assert [row["id"] for row in rows] == [first["id"], second["id"]]
        assert image_urls(rows[1]) == image_urls(client.get(f"/api/photos/{second['id']}").raise_for_status().json())
        return list(map(image_urls, rows))

    other, links = urls()
    for _ in range(2):
        if change == "delete":
            client.delete(endpoint).raise_for_status()
        else:
            client.patch(endpoint, json={"input_space": change}).raise_for_status()
        # 列表早已送到，浏览器这时才用旧链接取图。迟到的另一个尺寸和重试都不能再次改动链接。
        stale = client.get(links[0]).raise_for_status()
        assert stale.headers["cache-control"] == "private, no-store"
        current = urls()
        client.get(links[1]).raise_for_status()
        client.get(links[0]).raise_for_status()
        assert urls() == current
        if change == "delete":
            assert upload(client, raw).raise_for_status().json()["cube_id"] == key
        else:
            client.patch(endpoint, json={"input_space": "srgb"}).raise_for_status()
        unchanged, restored = urls()
        assert unchanged == other and all(old != new for old, new in zip(links, restored, strict=True))
        assert client.get(restored[0]).raise_for_status().content != stale.content
        assert urls() == [other, restored]
        links = restored


def test_only_lut_query_changes_original_image_caching(client, volumes):
    _photo_files(volumes)
    import_all(client)
    (photo,) = client.get("/api/photos").raise_for_status().json()
    for field in ("thumb_url", "preview_url"):
        url = photo[field]
        original = client.get(url).raise_for_status()
        assert original.headers["cache-control"] == "private, max-age=31536000, immutable"
        assert client.get(url, params={"v": "1"}).headers["cache-control"] == original.headers["cache-control"]
        for params in ({"l": ""}, {"l": "stale"}):
            response = client.get(url, params=params).raise_for_status()
            assert response.content == original.content
            assert response.headers["cache-control"] == "private, no-store"
