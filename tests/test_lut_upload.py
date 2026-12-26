"""合成 LUT 的上传、缓存和落盘复核。"""

from __future__ import annotations

import hashlib
from unittest.mock import patch

import numpy as np
import pytest

from gxr_studio import audit
from gxr_studio.lut.cube import Cube
from gxr_studio.privacy import PrivateDir
from test_lut_library import client as client
from test_lut_library import cube_bytes, upload


def test_skipped_entry_and_metadata_only_add_leave_cache_empty(client):
    service = client.app.state.ctx.lut
    assert service.add_cube(b"not a cube", "__MACOSX/._sample.cube") == {"skipped": True, "filename": "._sample.cube"}
    raw = b"LUT_1D_SIZE 2\nLUT_3D_SIZE 2\n0 0 0\n1 1 1\n" + b"0.1 0.2 0.3\n" * 8
    item = service.library.add(raw, "shaper.cube")
    assert not service.library._cubes
    repeated = upload(client, raw).json()
    assert repeated["duplicate"] and repeated["kind"] == "1D+3D"
    stored = Cube.read(service.library.home / "luts" / item["file"])
    cached = service.cube(item["cube_id"])
    assert np.array_equal(cached.table1, stored.table1) and np.array_equal(cached.table3, stored.table3)


def test_upload_parses_once_per_request_and_repairs_duplicates(client):
    raw = b"\xef\xbb\xbfDOMAIN_MIN -1 0 0.2\nDOMAIN_MAX 1 2 3\nLUT_1D_SIZE 2\n0 0 0\n1 1 1\n"
    digest = hashlib.sha256(raw).hexdigest()
    library = client.app.state.ctx.lut.library
    path = library.home / "luts" / f"{digest}.cube"
    with patch.object(Cube, "parse", wraps=Cube.parse) as parse:
        item = upload(client, raw).json()
        assert item["cube_id"] == digest and not item["duplicate"]
        assert item["kind"] == "1D" and item["size_1d"] == 2
        assert item["domain_min"] == [-1, 0, 0.2] and item["domain_max"] == [1, 2, 3]
        assert library.load(digest).source_sha256 == digest
        assert parse.call_count == 1
        library.patch(digest, {"name": "保留", "starred": True})
        for count, state in enumerate(("intact", "changed", "missing"), start=2):
            if state == "changed":
                path.write_bytes(b"changed")
            elif state == "missing":
                path.unlink()
            duplicate = upload(client, raw, "renamed.cube").json()
            assert duplicate["duplicate"] and duplicate["name"] == "保留" and duplicate["starred"]
            assert path.read_bytes() == raw and parse.call_count == count


def test_upload_cache_eviction_reimport_and_delete(client):
    library = client.app.state.ctx.lut.library
    raws = [cube_bytes(size=2, title=f"test {i}") for i in range(5)]
    ids = [upload(client, raw).json()["cube_id"] for raw in raws]
    assert list(library._cubes) == ids[1:]
    with patch.object(Cube, "parse", wraps=Cube.parse) as parse:
        assert upload(client, raws[0]).json()["duplicate"]
        assert library.load(ids[0]).title == "test 0" and parse.call_count == 1
    assert list(library._cubes) == [*ids[2:], ids[0]]
    assert client.delete(f"/api/luts/{ids[0]}").status_code == 200
    assert ids[0] not in library._cubes
    assert not upload(client, raws[0]).json()["duplicate"]


def test_duplicate_only_refreshes_lru_after_verifying_repair(client, monkeypatch):
    library = client.app.state.ctx.lut.library
    raw = cube_bytes(size=2, title="first")
    first = upload(client, raw).json()["cube_id"]
    cached = library.load(first)
    second = upload(client, cube_bytes(size=2, title="second")).json()["cube_id"]
    (library.home / "luts" / f"{first}.cube").unlink()
    replace = PrivateDir.replace_file

    def corrupt_repair(self, relative, data):
        replace(self, relative, b"changed" if relative == f"luts/{first}.cube" else data)

    with monkeypatch.context() as scoped:
        scoped.setattr(PrivateDir, "replace_file", corrupt_repair)
        response = upload(client, raw)
    assert response.status_code == 409 and response.json()["error"] == "cube_changed"
    assert list(library._cubes) == [first, second]
    assert upload(client, raw).json()["duplicate"]
    assert list(library._cubes) == [second, first] and library._cubes[first] is cached


def test_mismatched_parse_result_is_never_cached(client):
    library = client.app.state.ctx.lut.library
    raw = cube_bytes(size=2, title="stored")
    item = library.add(raw, "stored.cube")
    wrong = Cube.parse(cube_bytes(size=2, title="other").decode())
    with patch.object(library, "_add", return_value=(item, wrong)):
        _, cube = library.add_and_load(raw, "stored.cube")
    assert cube.title == "stored" and cube.source_sha256 == item["cube_id"]
    assert library.load(item["cube_id"]) is cube


@pytest.mark.parametrize(
    "damage,status,code",
    [
        ("cube", 409, "cube_changed"),
        ("missing", 404, "cube_not_found"),
        ("index", 422, "lut_library_unreadable"),
        ("protected", 422, "private_path_forbidden"),
    ],
)
def test_upload_rechecks_disk_before_caching(client, monkeypatch, damage, status, code):
    library = client.app.state.ctx.lut.library
    raw = cube_bytes(size=2)
    digest = hashlib.sha256(raw).hexdigest()
    replace = PrivateDir.replace_file

    def damage_after_save(self, relative, data):
        replace(self, relative, data)
        if relative == "luts/library.json":
            if damage == "missing":
                self.remove(f"luts/{digest}.cube")
            elif damage == "protected":
                audit.protect(library.home)
            else:
                replace(self, relative if damage == "index" else f"luts/{digest}.cube", b"broken")

    monkeypatch.setattr(PrivateDir, "replace_file", damage_after_save)
    try:
        response = upload(client, raw)
    finally:
        if damage == "protected":
            audit.unprotect(library.home)
    assert response.status_code == status and response.json()["error"] == code
    assert digest not in library._cubes
