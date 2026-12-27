"""双片作品和两段式导出。所有输入照片都由测试现场生成。"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from datetime import datetime, timedelta

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageCms

from conftest import PORT
from gxr_studio.app import create_app
from gxr_studio.finish.compose import encode_jpeg
from gxr_studio.finish.creative import Dual, apply_creative_rgb, compose_dual_rgb
from gxr_studio.finish.dual_compose import align_second, compose_aligned, render_dual, render_slot
from gxr_studio.finish.logo_math import LogoInfo
from gxr_studio.finish.meta_text import photo_meta
from gxr_studio.finish.spec import FRAME_STYLES, FrameSpec, StampSpec
from gxr_studio.library import sidecar
from gxr_studio.library.composites import SCHEMA, CompositeStore, source_status
from gxr_studio.library.edits import RevisionConflict
from gxr_studio.render.params import Creative, EditError
from support.core_cli import REPO, run_json
from support.dng_writer import write_dng
from support.frame_cases import desktop_mark
from support.ink_text_cases import dehinted_font_paths, patched_pil_fonts

MODES = ("dblx_avg", "dblx_bright", "dblx_dark", "dblx_screen", "wide_diptych", "clone_shot")
API = "/api/composites"


def _scene(w, h, seed):
    rgb = np.random.default_rng(seed).integers(0, 256, (h, w, 3), dtype=np.uint8)
    rgb[: h // 5, : w // 4] = 255
    return rgb


def _photo(path, w, h, seed):
    exif = Image.Exif()
    sub = exif.get_ifd(0x8769)
    sub.update({34855: 800, 33434: 0.01, 37500: b"synthetic", 36867: f"2026:01:0{seed} 12:00:00"})
    Image.fromarray(_scene(w, h, seed)).save(path, quality=96, exif=exif)


@pytest.fixture
def studio(settings):
    app = create_app(settings)
    c = app.state.ctx
    folder = c.lib.root / "2026-01-01"
    folder.mkdir()
    _photo(folder / "First.JPG", 321, 213, 1)
    _photo(folder / "Second.JPG", 193, 305, 2)
    c.lib.rebuild()
    a, b = sorted(c.lib.list_shots(), key=lambda item: item["name"])
    with TestClient(app, base_url=f"http://127.0.0.1:{PORT}", headers={"X-GXR-Token": settings.token}) as client:
        yield c, client, a, b


def _create(studio, **extra):
    _, client, a, b = studio
    response = client.post(API, json={"source_a": a["shot_id"], "source_b": b["shot_id"], **extra})
    assert response.status_code == 201, response.text
    return response.json()


def _path(c, record):
    return c.lib.studio / "composites" / (record["id"] + ".gxrc.json")


def _write_side(lib, shot, **edit):
    path = lib.sidecar_path_for(shot)
    sidecar.write_atomic(path, {**sidecar.read(path), **edit})


def test_persistence_atomicity_and_concurrent_writes(studio, monkeypatch):
    c, _, a, b = studio
    store = c.composites
    record = store.create(a["shot_id"], b["shot_id"], title="  two  ")
    path = _path(c, record)
    assert re.fullmatch("[a-f0-9]{16}", record["id"])
    assert record["schema"] == SCHEMA and record["title"] == "two"
    assert record["dual"] == asdict(Dual("dblx_avg"))
    assert record["rev"] == 1 and record["created_at"] == record["modified"]
    assert datetime.fromisoformat(record["modified"]).utcoffset() == timedelta(0)
    assert json.loads(path.read_bytes()) == record
    assert c.lib.rebuild().shots == 2
    assert CompositeStore(c.lib).get(record["id"]) == record
    original = path.read_bytes()

    def interrupt(*args, **kwargs):
        raise OSError("interrupted rename")

    with monkeypatch.context() as m:
        m.setattr(os, "replace", interrupt)
        with pytest.raises(OSError, match="interrupted"):
            store.update(record["id"], {"title": "lost"})
    assert path.read_bytes() == original and list(path.parent.iterdir()) == [path]

    def update(title):
        try:
            return store.update(record["id"], {"title": title, "expected_rev": 1})["title"]
        except RevisionConflict as exc:
            assert exc.current == 2
            return None

    with ThreadPoolExecutor(2) as pool:
        winners = [value for value in pool.map(update, ("first", "second")) if value]
    assert winners == [store.get(record["id"])["title"]]
    assert store.get(record["id"])["rev"] == 2


def test_path_and_symlink_rejection(studio, tmp_path):
    c, client, a, b = studio
    store = c.composites
    record = _create(studio)
    path = _path(c, record)
    for invalid in ("../other", "A" * 16, "a" * 15, "0" * 17, "0" * 16 + "\n"):
        for action in (store.get, store.delete):
            with pytest.raises(EditError):
                action(invalid)
    outside = tmp_path / "outside"
    outside.mkdir()
    saved = outside / path.name
    path.rename(saved)
    path.symlink_to(saved)
    previous = saved.read_bytes()
    url = f"{API}/{record['id']}"
    assert client.get(url).status_code == client.delete(url).status_code == 422
    assert client.put(url, json={"title": "change"}).status_code == 422
    assert not store.list()
    assert path.is_symlink() and saved.read_bytes() == previous
    path.unlink()
    path.parent.rmdir()
    path.parent.symlink_to(outside, target_is_directory=True)
    for action in (store.get, store.delete):
        with pytest.raises((OSError, EditError)):
            action(record["id"])
    with pytest.raises((OSError, EditError)):
        store.create(a["shot_id"], b["shot_id"])
    assert list(outside.iterdir()) == [saved] and saved.read_bytes() == previous


def test_crud_snapshot_sync_and_delete_safety(studio):
    c, client, a, b = studio
    assert client.get(API).json() == {"composites": []}
    assert client.post(API, json={"source_a": "absent", "source_b": b["shot_id"]}).status_code == 404
    _write_side(c.lib, a, adjust={"contrast": 19}, stamp={"enabled": True}, border={"style": "camera_film"}, creative={"kind": "hdf"})
    record = _create(studio, title="  both  ")
    url = f"{API}/{record['id']}"
    assert record["title"] == "both" and record["sources"][1]["edit"] == {}
    for slot in record["sources"]:
        assert slot["status"] == "ok" and slot["capabilities"] == {"raw": False, "jpg": True}
        assert client.get(slot["thumb_url"]).status_code == 200
    assert set(record["sources"][0]["edit"]) == {"adjust"}
    assert record["sources"][0]["edit"]["adjust"]["contrast"] == 19
    clone = _create(studio, source_b=a["shot_id"], mode="clone_shot")
    assert clone["sources"][0]["edit"] == clone["sources"][1]["edit"]
    assert client.get(API).json()["composites"][0]["id"] == clone["id"]
    assert client.get(url).json() == record
    patch = {
        "expected_rev": 1,
        "title": "  ",
        "dual": {"swap": True, "mode": "clone_shot", "split": 0.3},
        "slot_a": {"geometry": {"rotate90": 1}},
        "slot_b": {"edit": {"adjust": {"contrast": 8}}},
        "frame": {"style": "camera_white"},
        "creative": {"kind": "halation"},
        "stamp": {"enabled": True},
    }
    updated = client.put(url, json=patch).json()
    assert updated["rev"] == 2 and updated["dual"]["swap"] is True and "title" not in updated
    assert updated["border"]["style"] == "camera_white" and "frame" not in updated
    assert updated["sources"][0]["edit"]["adjust"]["contrast"] == 19
    assert updated["sources"][1]["edit"]["adjust"]["contrast"] == 8
    assert client.get(API).json()["composites"][0]["id"] == record["id"]
    conflict = client.put(url, json=patch)
    assert conflict.status_code == 409 and conflict.json()["error"] == "rev_conflict" and conflict.json()["rev"] == 2
    _write_side(c.lib, a, adjust={"contrast": 27})
    _write_side(c.lib, b, geometry={"flip": True})
    assert client.get(url).json() == updated
    synced = client.put(url, json={"sync_from_source": "a"}).json()
    assert synced["sources"][0]["edit"]["adjust"]["contrast"] == 27
    assert {k: v for k, v in synced["sources"][1].items() if k != "thumb_url"} == {
        k: v for k, v in updated["sources"][1].items() if k != "thumb_url"
    }
    assert "&rev=3" in synced["thumb_url"] and "&rev=3" in synced["sources"][1]["thumb_url"]
    both = client.put(url, json={"sync_from_source": "both", "stamp": None, "border": None, "creative": {"kind": "none"}}).json()
    assert both["sources"][1]["edit"]["geometry"]["flip"]
    assert not {"stamp", "border", "creative"} & set(both)
    originals = {path: path.read_bytes() for path in (c.lib.root / "2026-01-01").iterdir()}
    assert client.delete(url).json() == {"deleted": True, "id": record["id"]}
    assert client.get(url).status_code == 404 and not _path(c, record).exists()
    assert all(p.read_bytes() == data for p, data in originals.items())
    assert client.get(f"{API}/{clone['id']}").status_code == 200


def test_invalid_updates_leave_no_revision(studio):
    c, client, _, _ = studio
    record = _create(studio)
    url = f"{API}/{record['id']}"
    path = _path(c, record)
    previous = path.read_bytes()
    bad = [
        {"title": "a" * 121},
        {"expected_rev": True},
        {"extra": 1},
        {"sync_from_source": "c"},
        {"creative": {"seed": 0}},
        {"stamp": {"content": []}},
        {"frame": {"style": "invalid"}},
        {"border": {}, "frame": {}},
        {"slot_a": {"adjust": {"exposure_ev": 9}}},
        {"slot_b": {"crop": {"rect": [-1, 0, 1, 1]}}},
        {"slot_b": {"crop": {"rect": [0, 0, 0.001, 1]}}},
        {"slot_b": {"geometry": {"rotate90": 4}}},
        {"slot_a": {"lut": "bad"}},
    ]
    bad.extend({"slot_b": {key: {}}} for key in ("creative", "stamp", "border", "frame"))
    bad.extend(
        {"dual": {key: val}}
        for key, val in (
            ("mode", "unknown"),
            ("swap", 1),
            ("offset_a", True),
            ("offset_b", 1.1),
            ("split", 0.05),
            ("feather", 0.29),
            ("other", 0),
        )
    )
    for patch in bad:
        assert client.put(url, json=patch).status_code == 422, patch
        assert client.post(url + "/render", json=patch).status_code == 422, patch
    assert path.read_bytes() == previous


def test_slot_preview_overrides_and_source_status(studio):
    c, client, a, b = studio
    record = _create(studio)
    url = f"{API}/{record['id']}"
    path = _path(c, record)
    saved = path.read_bytes()
    for stage, size in (("slot_a", (321, 213)), ("slot_b", (193, 305)), ("final", (321, 213))):
        result = client.get(url + "/render", params={"stage": stage, "size": "full", "quality": 92})
        assert result.status_code == 200 and result.headers["cache-control"] == "private, no-store"
        assert result.headers["x-gxr-dual-mode"] == "dblx_avg" and result.headers["content-type"] == "image/jpeg"
        assert Image.open(io.BytesIO(result.content)).size == size
    assert max(Image.open(io.BytesIO(client.get(record["thumb_url"]).content)).size) == 240
    for query in ("size=small", "stage=bad", "quality=0", "quality=101"):
        assert client.get(url + "/render?" + query).status_code == 422
    patch = {"dual": {"mode": "wide_diptych", "swap": True}, "slot_b": {"geometry": {"flip": True}}}
    preview = client.post(url + "/render?quality=98", json=patch)
    assert preview.status_code == 200 and preview.headers["x-gxr-dual-mode"] == "wide_diptych"
    assert Image.open(io.BytesIO(preview.content)).size == (193, 305)
    assert path.read_bytes() == saved and client.get(url).json() == record
    assert client.put(url, json=patch).status_code == 200
    assert client.get(url + "/render?quality=98").content == preview.content
    source = c.lib.abspath(b["files"]["jpg"]["relpath"])
    slot = record["sources"][1]
    assert source_status(c.lib, slot) == "ok"
    _photo(source, 193, 305, 3)
    assert source_status(c.lib, slot) == "changed"
    assert client.get(url).json()["sources"][1]["status"] == "changed"
    assert client.put(url, json={"sync_from_source": "b"}).json()["sources"][1]["status"] == "ok"
    source.unlink()
    assert source_status(c.lib, slot) == "missing"
    assert client.get(url + "/render?stage=slot_a").status_code == 200
    for response in (client.get(url + "/render"), client.post(url + "/export", json={}), client.get(url + "/render?stage=slot_b")):
        assert response.status_code == 422 and response.json()["error"] == "source_missing"
    c.lib.rebuild()
    assert client.get(url).json()["sources"][1]["status"] == "missing"
    assert client.delete(url).status_code == 200 and c.lib.get_shot(a["shot_id"])


def _exif(path, mode, dimensions):
    with Image.open(path) as image:
        image.load()
        exif = image.getexif()
        sub = exif.get_ifd(0x8769)
        assert image.size == dimensions == (sub[40962], sub[40963])
        assert exif[274] == 1 and exif[305] == "GXR Studio"
        assert exif[270] == f"GXR Studio dual composite ({mode})"
        assert not {33434, 33437, 34855, 37500, 37377, 37378} & (set(exif) | set(sub))
        profile = ImageCms.ImageCmsProfile(io.BytesIO(image.info["icc_profile"]))
        assert "srgb" in ImageCms.getProfileDescription(profile).lower()


@pytest.mark.parametrize("fmt", ["jpeg", "png"])
def test_export_metadata_ledger_and_destination(studio, fmt, monkeypatch):
    c, client, a, _ = studio
    record = _create(studio, mode="dblx_screen")
    url = f"{API}/{record['id']}"
    with Image.open(c.lib.abspath(a["files"]["jpg"]["relpath"])) as original:
        assert 37500 in original.getexif().get_ifd(0x8769)
    assert client.put(url, json={"dual": {"swap": True}}).status_code == 200
    for bad in ({"dest_dir": str(c.lib.root)}, {"dest_dir": "relative"}, {"quality": -1}, {"format": "gif"}, {"long_edge": 12}):
        assert client.post(url + "/export", json=bad).status_code == 422
    files = []
    for _ in range(2):
        response = client.post(url + "/export", json={"long_edge": 171, "format": fmt})
        assert response.status_code == 200, response.text
        item = response.json()
        assert item["format"] == fmt and item["mode"] == record["dual"]["mode"]
        assert item["filename"].startswith("Second_First_dblx_screen_gxr")
        root, path, _ident = c.exports.first(item["export_id"])
        assert root == c.settings.export_dir and path.name == item["filename"]
        assert item["bytes"] == path.stat().st_size and item["height"] == 171
        _exif(path, "dblx_screen", (item["width"], item["height"]))
        files.append(path)
    assert files[0] != files[1]
    monkeypatch.setattr("gxr_studio.api.routes.reveal_export", lambda root, path, ident: path)
    assert client.post(f"/api/exports/{item['export_id']}/reveal").json()["path"] == str(files[1])


def test_failed_export_cleans_up_claimed_file(studio, tmp_path, monkeypatch):
    c, client, _, _ = studio
    record = _create(studio)
    dest = tmp_path / "custom"
    url = f"{API}/{record['id']}/export"
    options = {"dest_dir": str(dest), "size": "original", "long_edge": 64}
    saved = client.post(url, json=options).json()
    path = dest / saved["filename"]
    assert saved["width"] == 321
    original = path.read_bytes()

    def fail_sync(_fd):
        raise OSError("sync interrupted")

    monkeypatch.setattr(os, "fsync", fail_sync)
    failed = client.post(url, json=options)
    assert failed.status_code == 422 and failed.json()["error"] == "dest_unwritable"
    assert list(dest.iterdir()) == [path] and path.read_bytes() == original
    assert c.exports.first(saved["export_id"])[1] == path


def test_quality_tiers_corrupt_listing_and_desktop_dng_dual(studio, tmp_path):
    c, client, _, _ = studio
    good = _create(studio)
    export_url = f"{API}/{good['id']}/export"
    low_str = client.post(export_url, json={"dest_dir": str(tmp_path), "quality": "low"}).json()
    low_num = client.post(export_url, json={"dest_dir": str(tmp_path), "quality": 70}).json()
    tier_high = client.post(export_url, json={"dest_dir": str(tmp_path), "quality": 70, "quality_tier": "high"}).json()
    assert (tmp_path / low_str["filename"]).read_bytes() == (tmp_path / low_num["filename"]).read_bytes()
    assert tier_high["bytes"] > low_num["bytes"]
    # 损坏单份作品文件不应拖垮其余可读作品的列表查询。
    (c.composites.root / "deadbeef00000001.gxrc.json").write_text("{broken", encoding="utf-8")
    listed = client.get(API).json()["composites"]
    assert [item["id"] for item in listed] == [good["id"]]
    # 桌面端纯 DNG 合成：新建、渲染与导出均可正常走中性解码链。
    folder = c.lib.root / "2026-01-03"
    folder.mkdir()
    for name, seed in (("RawA", 11), ("RawB", 12)):
        mosaic = np.random.default_rng(seed).integers(250, 3600, (128, 192), dtype=np.uint16)
        (folder / f"{name}.DNG").write_bytes(write_dng(mosaic, white=4095, orientation=1))
    c.lib.rebuild()
    raw_shots = [s for s in c.lib.list_shots() if s["name"] in ("RawA", "RawB")]
    assert len(raw_shots) == 2
    dng_comp = client.post(API, json={"source_a": raw_shots[0]["shot_id"], "source_b": raw_shots[1]["shot_id"], "mode": "wide_diptych"})
    assert dng_comp.status_code == 201, dng_comp.text
    cid = dng_comp.json()["id"]
    assert all(slot["capabilities"] == {"raw": True, "jpg": False} for slot in dng_comp.json()["sources"])
    rendered = client.get(f"{API}/{cid}/render?size=preview")
    assert rendered.status_code == 200 and rendered.headers["content-type"] == "image/jpeg"
    exported = client.post(f"{API}/{cid}/export", json={"dest_dir": str(tmp_path)})
    assert exported.status_code == 200, exported.text
    _exif(tmp_path / exported.json()["filename"], "wide_diptych", (exported.json()["width"], exported.json()["height"]))


def _json(tmp_path, name, value):
    path = tmp_path / f"{name}.json"
    path.write_text(json.dumps(value))
    return str(path)


def _run(*args):
    code, report = run_json(list(map(str, args)))
    assert code == 0, report
    return report


def _native_slot(tmp_path, name, rgb, side):
    src = tmp_path / f"input-{name}.npy"
    dest = tmp_path / f"slot-{name}.npy"
    np.save(src, rgb)
    h, w = rgb.shape[:2]
    shot = {"name": name, "width": w, "height": h, "files": {"jpg": {"relpath": f"{name}.jpg"}}}
    meta = _run(
        "dual-render-slot",
        "--shot",
        _json(tmp_path, name, shot),
        "--side",
        _json(tmp_path, f"side-{name}", side),
        "--jpg",
        src,
        "--out",
        dest,
    )
    data = np.load(dest)
    assert (meta["height"], meta["width"], 3) == data.shape and data.dtype == np.uint8
    return dest, data, meta


def _native_finish(tmp_path, a, b, dual, shared, *, layout=None, font_args=(), logos=(), long_edge=None):
    canvas = tmp_path / "canvas.npy"
    inked = tmp_path / "inked.npy"
    jpg = tmp_path / "result.jpg"
    args = ("--long-edge", long_edge) if long_edge else ()
    wrapper = _run(
        "dual-compose-prepare",
        "--slot-a",
        a,
        "--slot-b",
        b,
        "--dual",
        _json(tmp_path, "dual", asdict(dual)),
        "--side",
        _json(tmp_path, "shared", shared),
        "--layout",
        _json(tmp_path, "layout", layout or {}),
        "--name",
        "both",
        "--out",
        canvas,
        *font_args,
        *args,
    )
    assert wrapper["original"] is False
    prepared = wrapper["prepared"]
    assert set(prepared) == {"canvas", "frame", "stamp", "stamp_on", "photo", "labels", "state"}
    assert prepared["state"]["hdr"] is None and not prepared["state"]["source"]
    ink = _run(
        "export-ink",
        "--canvas",
        canvas,
        "--prepared",
        _json(tmp_path, "prepared", wrapper),
        *font_args,
        *logos,
        "--out",
        inked,
    )
    assert ink["exact"] and ink["mask_height"] == ink["mask_width"] == 0
    completed = _run("export-complete", "--canvas", inked, "--state", _json(tmp_path, "state", prepared["state"]), "--out", jpg)
    result = completed["result"]
    assert result["bytes"] == jpg.stat().st_size
    _exif(jpg, dual.mode, (result["width"], result["height"]))
    actual = np.load(inked)
    assert actual.shape == (ink["height"], ink["width"], 3)
    if long_edge is None:
        assert (result["width"], result["height"]) == (ink["width"], ink["height"])
    else:
        assert max(result["width"], result["height"]) == long_edge
    return actual, prepared


def _parity(actual, expected, limit):
    assert actual.shape == expected.shape
    delta = np.abs(actual.astype(np.int16) - expected.astype(np.int16))
    assert delta.max() <= limit, (int(delta.max()), float(delta.mean()))
    print(f"dual parity max={delta.max()} mean={delta.mean():.9f} bytes={delta.size}")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("kind", ["hdf", "halation", "light_leak"])
@pytest.mark.parametrize("mismatch", [False, True])
def test_two_stage_parity(tmp_path, mode, kind, mismatch):
    first = _scene(181, 119, 3)
    second = _scene(133, 229, 4) if mismatch else _scene(181, 119, 4)
    creative = Creative(kind, level=3, seed=247)
    shared = {"creative": creative.to_json()}
    # Even a complete sidecar must not bake these shared operations into a slot.
    side = {**shared, "border": {"style": "instant"}, "stamp": {"enabled": True}}
    a, rgb_a, meta_a = _native_slot(tmp_path, "a", first, side)
    b, rgb_b, meta_b = _native_slot(tmp_path, "b", second, {})
    assert meta_a["original"] and meta_b["original"]
    np.testing.assert_array_equal(rgb_a, first)
    np.testing.assert_array_equal(rgb_b, second)
    for swap in (False, True):
        dual = Dual(mode, swap, -0.65, 0.33, 0.41, 0.17)
        actual, _ = _native_finish(tmp_path, a, b, dual, shared)
        expected = apply_creative_rgb(compose_aligned(first, second, dual), creative)
        _parity(actual, expected, 0)
        assert actual.shape == (second if swap else first).shape


@pytest.mark.parametrize("shape", [(128, 80), (11, 7), (83, 241), (321, 53), (53, 64), (1, 1), (1, 201), (245, 13), (19, 427)])
def test_cover_and_center_rounding(tmp_path, shape):
    source = _scene(*shape, 5)
    reference = _scene(53, 37, 7)
    first, _, _ = _native_slot(tmp_path, "a", reference, {})
    second, _, _ = _native_slot(tmp_path, "b", source, {})
    dual = Dual("clone_shot", split=0.1, feather=0)
    actual, _ = _native_finish(tmp_path, first, second, dual, {})
    w, h = shape
    scale = max(53 / w, 37 / h)
    nw, nh = int(w * scale + 0.5), int(h * scale + 0.5)
    image = Image.fromarray(source).resize((nw, nh), Image.Resampling.LANCZOS)
    x, y = (nw - 53) // 2, (nh - 37) // 2
    expected = np.asarray(image.crop((x, y, x + 53, y + 37)))
    np.testing.assert_array_equal(align_second(source, 53, 37), expected)
    _parity(actual, compose_dual_rgb(reference, expected, dual), 0)


def test_edited_slots_and_final_parity(studio, tmp_path):
    c, client, a, b = studio
    record = _create(studio)
    url = f"{API}/{record['id']}"
    patch = {
        "slot_a": {
            "geometry": {"rotate90": 1},
            "adjust": {"contrast": 7, "exposure_ev": 0.25},
            "curve": {"r": [[0, 0], [193, 174], [255, 255]]},
            "crop": {"preset": "free", "rect": [0.1, 0.2, 0.75, 0.6]},
        },
        "slot_b": {"geometry": {"flip": True}, "adjust": {"wb": {"warm": 12}}},
        "dual": {"mode": "wide_diptych", "swap": True, "offset_a": -0.4, "offset_b": 0.7},
        "creative": {"kind": "hdf", "level": 3},
    }
    result = client.put(url, json=patch)
    assert result.status_code == 200, result.text
    record = result.json()
    files = []
    for i, shot in enumerate((a, b)):
        with Image.open(c.lib.abspath(shot["files"]["jpg"]["relpath"])) as image:
            rgb = np.asarray(image)
        slot = record["sources"][i]
        side = {**slot["edit"], "creative": {"kind": "light_leak"}, "frame": {"style": "camera_film"}}
        path, actual, meta = _native_slot(tmp_path, shot["name"], rgb, side)
        assert not meta["original"]
        expected, _ = render_slot(c.render, c.lib, slot, max_edge=None, quality=95)
        _parity(actual, expected, 0)
        files.append(path)
    actual, _ = _native_finish(tmp_path, *files, Dual(**record["dual"]), {"creative": record["creative"]}, long_edge=127)
    _parity(actual, render_dual(c.render, c.lib, record), 0)


@pytest.mark.parametrize("style", sorted(FRAME_STYLES - {"none"}))
def test_shared_frames_and_stamp(studio, style):
    c, client, _, _ = studio
    record = _create(studio)
    url = f"{API}/{record['id']}"
    patch = {
        "dual": {"swap": True},
        "frame": {"style": style},
        "creative": {"kind": "light_leak"},
        "stamp": {"enabled": True, "placement": "border" if style == "instant" else "photo"},
    }
    response = client.post(url + "/render?size=full&quality=91", json=patch)
    assert response.status_code == 200, response.text if response.status_code != 200 else ""
    edited = c.composites.update(record["id"], patch, save=False)
    actual = render_dual(c.render, c.lib, edited)
    assert response.content == encode_jpeg(actual, 91)
    assert not np.array_equal(actual, render_dual(c.render, c.lib, {**edited, "stamp": None}))
    assert not np.array_equal(actual, render_dual(c.render, c.lib, {**edited, "border": None}))


@pytest.mark.parametrize("style", ["camera_white", "camera_film", "blur_fill", "instant", "leica"])
def test_ink_and_custom_logo_parity(studio, tmp_path, monkeypatch, style):
    c, _, _, _ = studio
    record = _create(studio)
    fonts = dehinted_font_paths(tmp_path)
    font_args = [arg for key, path in fonts.items() for arg in ("--font", f"{key}={path}")]
    dual = Dual("dblx_avg", swap=True)
    shared = {
        "creative": Creative("light_leak", seed=9).to_json(),
        "border": FrameSpec(style=style, logo="custom1" if style == "leica" else "none").to_json(),
        "stamp": StampSpec(enabled=True, placement="border" if style == "instant" else "photo").to_json(),
    }
    updated = c.composites.update(record["id"], {"dual": asdict(dual), **shared})
    slot_files = []
    for slot in updated["sources"]:
        rgb, shot = render_slot(c.render, c.lib, slot, max_edge=None, quality=95)
        path = tmp_path / f"{slot['name']}.npy"
        np.save(path, rgb)
        slot_files.append(path)
    meta, taken, file_time = photo_meta(c.lib, shot)
    assert taken.day == 2
    layout = {"meta": meta, "mark": desktop_mark(), "taken": list(taken.timetuple()[:5]), "file_time": list(file_time.timetuple()[:5])}
    logos = []
    if style == "leica":
        info = LogoInfo("custom1", "Custom", 96, 72, 0.5, False, 110.0)
        logo = np.zeros((72, 96, 4), dtype=np.uint8)
        logo[8:64, 10:86] = (186, 40, 10, 255)
        layout["logos"] = [asdict(info)]
        monkeypatch.setattr(c.render.logos, "info_map", lambda: {info.id: info})
        monkeypatch.setattr(c.render.logos, "image_map", lambda key: {key: Image.fromarray(logo)})
        np.save(tmp_path / "logo.npy", logo)
        logos = ["--logo", f"custom1={tmp_path / 'logo.npy'}"]
    actual, prepared = _native_finish(tmp_path, *slot_files, dual, shared, layout=layout, font_args=font_args, logos=logos)
    assert prepared["stamp_on"] == ("canvas" if style == "instant" else "photo")
    if style == "blur_fill":
        assert prepared["canvas"] == "photo"
    with patched_pil_fonts(fonts):
        _parity(actual, render_dual(c.render, c.lib, updated), 0)


def test_wasm_sequential_full_resolution_dng_export(tmp_path):
    """WASM memory grows monotonically. Sample it after every stage, including the final encode."""
    wasm = REPO / "mobile/src/wasm-pkg/gxr_wasm_bg.wasm"
    if not wasm.exists() or not shutil.which("node"):
        if os.environ.get("GXR_REQUIRE_CORE") == "1":
            pytest.fail("make core-wasm and Node are required")
        pytest.skip("requires make core-wasm and Node")
    for index in (1, 2):
        mosaic = np.random.default_rng(index).integers(200, 3800, (2848, 4288), dtype=np.uint16)
        (tmp_path / f"{index}.dng").write_bytes(write_dng(mosaic, white=4095, orientation=1 if index == 1 else 6))
    fonts = dehinted_font_paths(tmp_path)
    (tmp_path / "fonts.json").write_text(json.dumps([[name, path.stat().st_size] for name, path in fonts.items()]))
    (tmp_path / "fonts.pack").write_bytes(b"".join(path.read_bytes() for path in fonts.values()))
    js = """
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import * as wasm from './mobile/src/wasm-pkg/gxr_wasm.js';
        const base = process.argv[1];
        const instance = await wasm.default({module_or_path: fs.readFileSync('./mobile/src/wasm-pkg/gxr_wasm_bg.wasm')});
        const empty = new Uint8Array();
        const watermarks = [];
        const sample = () => watermarks.push(instance.memory.buffer.byteLength);
        function decode(index) {
            const shot = JSON.stringify({name:'raw', files:{dng:{relpath:index+'.dng'}}, width:4288, height:2848});
            const handle = wasm.dual_export_render_slot(shot, '{}', 'neutral', empty, empty, empty, '', empty, '',
                fs.readFileSync(base+'/'+index+'.dng'), empty, empty, '', empty, 0, 0, empty, 0, 0);
            const {width, height} = handle;
            const pixels = handle.data();
            assert.equal(pixels.length, width*height*3);
            assert.equal(handle.data().length, 0);
            assert.equal(JSON.parse(handle.json()).original, false);
            handle.free();
            sample();
            return [pixels, width, height];
        }
        const a = decode(1);
        const b = decode(2);
        assert.deepEqual(a.slice(1), [4288,2848]);
        assert.deepEqual(b.slice(1), [2848,4288]);
        const fontIndex = fs.readFileSync(base+'/fonts.json', 'utf8');
        const fonts = fs.readFileSync(base+'/fonts.pack');
        const shared = {creative:{kind:'hdf'}, frame:{style:'blur_fill',show_logo:false,show_params:false},
            stamp:{enabled:true,date_override:'2026-01-02'}};
        const prep = wasm.dual_export_compose_prepare(...a, ...b, '{"mode":"dblx_screen"}',
            JSON.stringify(shared), '{}', '{}', 'test', 92, undefined, fontIndex, fonts);
        a[0] = b[0] = null;
        const json = prep.json();
        const {prepared, original} = JSON.parse(json);
        assert.equal(original, false);
        assert.equal(prepared.state.hdr, null);
        assert.equal(prep.hdr_layer().length, 0);
        let canvas = prep.canvas();
        const {width, height} = prep;
        prep.free();
        sample();
        assert.equal(prepared.canvas, 'photo');
        assert.equal(prepared.stamp_on, 'photo');
        const ink = wasm.export_ink(canvas, width, height, json, fontIndex, fonts, '[]', empty);
        const dims = [ink.width, ink.height];
        canvas = ink.canvas();
        ink.free();
        sample();
        const done = wasm.export_complete(canvas, ...dims, JSON.stringify(prepared.state),
            empty, new Float32Array(), empty, 0, 0);
        fs.writeFileSync(base+'/dual.jpg', done.file());
        done.free();
        sample();
        console.log(JSON.stringify({watermarks, dims}));
    """
    proc = subprocess.run(["node", "--input-type=module", "-e", js, str(tmp_path)], cwd=REPO, text=True, capture_output=True, timeout=180)
    assert proc.returncode == 0, proc.stderr
    result = json.loads(proc.stdout)
    watermarks = result["watermarks"]
    print("WASM linear memory bytes", result)
    assert len(watermarks) == 5 and max(watermarks) <= 512 * 1024**2
    # A second decode must reuse memory, without growing by another 16-bit mosaic.
    assert watermarks[1] - watermarks[0] < 4288 * 2848 * 2
    assert result["dims"] == [4875, 6500]
    _exif(tmp_path / "dual.jpg", "dblx_screen", tuple(result["dims"]))
