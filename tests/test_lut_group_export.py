"""分组导出只复用未变化的索引，每份合成原件仍单独校验、原子写入。"""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

import pytest

from gxr_studio import osplat, privacy
from gxr_studio.lut.errors import LutError
from gxr_studio.lut.library import LutLibrary
from gxr_studio.lut.metadata import export_cube, read_header
from gxr_studio.privacy import PrivateDir, PrivatePathError
from test_lut_library import cube_bytes
from test_lut_library import library as library


def test_exports_read_one_index_per_request_and_each_selected_original_once(library, monkeypatch):
    raw = b"\xef\xbb\xbf" + cube_bytes(size=2).replace(b"\n", b"\r\n").rstrip()
    first = library.add(raw, "Folder/a.cube")
    library.add(cube_bytes(title="other", size=2), "other.cube")
    second = library.add(cube_bytes(title="second", size=2), "Folder/b.cube")
    folder = library.home / "luts"
    read = PrivateDir.read
    reads = []

    def track(directory, name):
        reads.append(Path(name).name)
        return read(directory, name)

    with monkeypatch.context() as patch:
        patch.setattr(PrivateDir, "read", track)
        exports = library.export_group(first["group"])
        assert reads == ["library.json", first["file"], second["file"]]
        assert [row["cube_id"] for row in exports] == [first["cube_id"], second["cube_id"]]
        assert Path(exports[0]["path"]).read_bytes() == raw
        reads.clear()
        assert library.export(second["cube_id"]) == exports[1]
        assert reads == ["library.json", second["file"]]

    fields = {"author": "新作者\n第二行", "source": "本地", "license": "测试"}
    library.patch(first["cube_id"], fields)
    library.delete(second["cube_id"])
    (updated,) = library.export_group(first["group"])
    saved = Path(updated["path"]).read_bytes()
    assert saved.startswith(b"\xef\xbb\xbf# Source: ") and raw[3:] in saved
    assert read_header(saved.decode("utf-8-sig"))[0] == fields
    assert updated["sha256"] == hashlib.sha256(saved).hexdigest() and updated["bytes"] == len(saved)
    assert (folder / first["file"]).read_bytes() == raw


def test_group_export_revalidates_even_unselected_metadata_before_writing(library):
    item = library.add(cube_bytes(size=2), "Folder/a.cube")
    other = library.add(cube_bytes(title="other", size=2), "other.cube")
    (exported,) = library.export_group(item["group"])
    output = Path(exported["path"])
    output.unlink()
    path = library.home / "luts/library.json"
    doc = json.loads(path.read_bytes())
    doc["items"][other["cube_id"]]["version"] = False
    path.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(LutError) as error:
        library.export_group(item["group"])
    assert error.value.code == "lut_library_unreadable" and not output.exists()


@pytest.mark.parametrize("failure", ["changed", "missing", "link", "sync"])
def test_group_export_stops_at_first_failure_even_with_cached_cubes(library, tmp_path, monkeypatch, failure):
    items = [library.add(cube_bytes(title=name, size=2), f"Group/{name}.cube") for name in ("first", "second", "last")]
    for item in items:
        library.load(item["cube_id"])
    first, second, last = items
    folder = library.home / "luts"
    dest = folder / "exports"
    dest.mkdir()
    prior = dest / second["file"]
    prior.write_bytes(b"previous export")
    source = folder / second["file"]
    outside = tmp_path / "outside.cube"
    outside.write_bytes(source.read_bytes())
    replace = PrivateDir.replace_file

    def fail_sync(_fd):
        raise OSError("sync failed")

    def after_first(directory, name, data):
        replace(directory, name, data)
        if Path(name).name == first["file"]:
            if failure == "sync":
                monkeypatch.setattr(privacy, "_full_sync", fail_sync)
            elif failure == "changed":
                source.write_bytes(cube_bytes(title="changed", size=2))
            else:
                source.unlink()
                if failure == "link":
                    source.symlink_to(outside)

    monkeypatch.setattr(PrivateDir, "replace_file", after_first)
    if failure in {"changed", "missing"}:
        with pytest.raises(LutError) as error:
            library.export_group(first["group"])
        assert error.value.code == ("cube_changed" if failure == "changed" else "cube_not_found")
    else:
        with pytest.raises(OSError):
            library.export_group(first["group"])
    assert (dest / first["file"]).read_bytes() == (folder / first["file"]).read_bytes()
    assert prior.read_bytes() == b"previous export"
    assert not (dest / last["file"]).exists() and not list(dest.glob("*.tmp"))


@pytest.mark.parametrize("moved", ["home", "luts"])
def test_group_export_rejects_directory_replacement_between_items(library, monkeypatch, moved):
    first = library.add(cube_bytes(size=2), "Folder/a.cube")
    second = library.add(cube_bytes(title="second", size=2), "Folder/b.cube")
    folder = library.home / "luts"
    root = library.home if moved == "home" else folder
    saved = root.with_name("moved")
    replace = PrivateDir.replace_file

    def swap(directory, name, data):
        replace(directory, name, data)
        if Path(name).name == first["file"]:
            root.rename(saved)
            shutil.copytree(saved, root)

    monkeypatch.setattr(PrivateDir, "replace_file", swap)
    with pytest.raises(PrivatePathError, match="目录"):
        library.export_group(first["group"])
    assert not (folder / "exports" / second["file"]).exists()
    assert not list(saved.rglob(f"exports/{second['file']}"))


def _after_export(monkeypatch, item, action):
    replace = PrivateDir.replace_file

    def intercept(directory, name, data):
        replace(directory, name, data)
        if Path(name).name == item["file"]:
            action()

    monkeypatch.setattr(PrivateDir, "replace_file", intercept)


@pytest.mark.parametrize("change", ["patch", "reimport"])
def test_peer_export_keeps_its_latest_attribution_and_bytes(library, monkeypatch, change):
    peer = LutLibrary(library.home)
    first = library.add(cube_bytes(size=2), "G/first.cube")
    raw = cube_bytes(title="second", size=2)
    second = library.add(raw, "G/second.cube")
    last = library.add(cube_bytes(title="last", size=2), "G/last.cube")
    cid = second["cube_id"]
    library.patch(cid, {"author": "旧作者", "license": "旧许可"})
    library.load(cid)
    receipt = {}

    def update():
        if change == "patch":
            peer.patch(cid, {"author": "新作者", "license": "新许可"})
        else:
            peer.delete(cid)
            assert peer.add(raw, "clean.cube")["group"] is None
        receipt.update(peer.export(cid))

    _after_export(monkeypatch, first, update)
    rows = library.export_group(first["group"])
    assert [row["cube_id"] for row in rows] == [first["cube_id"], cid, last["cube_id"]]
    assert rows[1] == receipt
    saved = Path(receipt["path"]).read_bytes()
    assert hashlib.sha256(saved).hexdigest() == receipt["sha256"]
    assert read_header(saved.decode())[0] == {
        "source": "",
        "author": "新作者" if change == "patch" else "",
        "license": "新许可" if change == "patch" else "",
    }
    if change == "reimport":
        assert saved == raw


def test_peer_interrupted_delete_recovers_before_exporting_next_item(library, monkeypatch):
    peer = LutLibrary(library.home)
    first, second, _ = [library.add(cube_bytes(title=name, size=2), f"G/{name}.cube") for name in ("a", "b", "c")]
    folder = library.home / "luts"
    index = folder / "library.json"

    def interrupt(_directory, _name):
        raise OSError("unlink failed")

    def delete():
        with monkeypatch.context() as patch:
            patch.setattr(PrivateDir, "remove", interrupt)
            with pytest.raises(OSError, match="unlink failed"):
                peer.delete(second["cube_id"])
        assert json.loads(index.read_bytes())["pending_deletes"] == [second["cube_id"]]
        assert (folder / second["file"]).exists()

    _after_export(monkeypatch, first, delete)
    with pytest.raises(LutError) as error:
        library.export_group(first["group"])
    assert (error.value.status, error.value.code) == (404, "cube_not_found")
    assert json.loads(index.read_bytes())["pending_deletes"] == []
    assert not (folder / second["file"]).exists()
    assert [p.name for p in (folder / "exports").iterdir()] == [first["file"]]


@pytest.mark.parametrize("fault", ["corrupt", "link", "removed", "denied"])
def test_index_failure_between_exports_never_falls_back_to_previous_records(library, monkeypatch, fault):
    first = library.add(cube_bytes(size=2), "G/a.cube")
    second = library.add(cube_bytes(title="second", size=2), "G/b.cube")
    index = library.home / "luts/library.json"
    stat = osplat.lstat_at

    def denied(fd, name):
        if name == "library.json":
            raise PermissionError("stat denied")
        return stat(fd, name)

    def damage():
        if fault == "corrupt":
            index.write_bytes(b"{")
        elif fault == "link":
            saved = index.rename(index.with_suffix(".bak"))
            index.symlink_to(saved)
        elif fault == "removed":
            index.unlink()
        else:
            monkeypatch.setattr(osplat, "lstat_at", denied)

    _after_export(monkeypatch, first, damage)
    if fault == "corrupt":
        with pytest.raises(LutError) as error:
            library.export_group(first["group"])
        assert error.value.code == "lut_library_unreadable" and index.read_bytes() == b"{"
    else:
        with pytest.raises({"link": OSError, "removed": FileNotFoundError, "denied": PermissionError}[fault]):
            library.export_group(first["group"])
    assert not (index.parent / "exports" / second["file"]).exists()


@pytest.mark.parametrize("unstable", [False, True])
def test_index_replaced_during_read_is_not_paired_with_old_records(library, monkeypatch, unstable):
    peer = LutLibrary(library.home)
    item = library.add(cube_bytes(size=2), "G/a.cube")
    read = library._read
    calls = 0

    def read_then_patch(directory):
        nonlocal calls
        doc = read(directory)
        calls += 1
        if calls == 1 or unstable:
            peer.patch(item["cube_id"], {"author": f"作者 {calls}"})
        return doc

    monkeypatch.setattr(library, "_read", read_then_patch)
    if unstable:
        with pytest.raises(LutError) as error:
            library.export_group(item["group"])
        assert error.value.code == "lut_library_changed"
        assert not (library.home / "luts/exports").exists()
    else:
        (row,) = library.export_group(item["group"])
        assert read_header(Path(row["path"]).read_text())[0]["author"] == "作者 1"
        assert calls == 2


def test_change_during_serialization_does_not_publish_stale_bytes(library, monkeypatch):
    peer = LutLibrary(library.home)
    item = library.add(cube_bytes(size=2), "G/a.cube")
    cid = item["cube_id"]
    old = library.export(cid)

    def serialize_then_patch(*args, **kwargs):
        data = export_cube(*args, **kwargs)
        peer.patch(cid, {"license": "新许可"})
        return data

    library.patch(cid, {"license": "中间版本"})
    monkeypatch.setattr("gxr_studio.lut.library.export_cube", serialize_then_patch)
    with pytest.raises(LutError) as error:
        library.export_group(item["group"])
    assert (error.value.status, error.value.code) == (409, "lut_library_changed")
    assert hashlib.sha256(Path(old["path"]).read_bytes()).hexdigest() == old["sha256"]
