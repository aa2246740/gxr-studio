"""合成卡导入时，只合并普通照片可重算的半格负判定。"""

from __future__ import annotations

import errno
import hashlib
import io
import json
import logging
import os
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from gxr_studio import audit
from gxr_studio import halfframe as hf
from gxr_studio import halfframe_compose as hfc
from gxr_studio import halfframe_pairs as hfp
from gxr_studio.app import create_app
from gxr_studio.cards import importer
from gxr_studio.cards.discovery import Card, find_cards
from gxr_studio.cards.importer import ImportOptions, ImportProgress, run_import
from gxr_studio.config import Settings
from gxr_studio.library.store import Library
from test_halfframe_p1a import _make_g250_diptych_jpg, _make_g250_first_mpo, _textured_half


def _ordinary(volumes: Path, count: int = 2, *, start: int = 1) -> Card:
    dcim = volumes / "CARD/DCIM/100RICOH"
    dcim.mkdir(parents=True, exist_ok=True)
    buf = io.BytesIO()
    Image.new("L", (hf.FULL_WIDTH, hf.FULL_HEIGHT), 128).save(buf, "JPEG")
    for i in range(count):
        (dcim / f"R{i + start:07}.JPG").write_bytes(buf.getvalue() + bytes([i]))
    (card,) = find_cards((volumes,))
    return card


def _cached(lib: Library) -> tuple[dict[str, bool], dict[str, bool]]:
    return json.loads(lib.halfframe_path.read_bytes())["verdicts"], json.loads(lib.halfframe_pairs_path.read_bytes())["first_like"]


def test_batches_checkpoint_then_flush_before_coverage(lib: Library, volumes: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    card = _ordinary(volumes, 33)
    old = {"a" * 64: False}
    lib.record_halfframe_batch(old)
    lib.record_halfframe_pairs_batch(old, {})
    writes = []
    write = hf.write_json_atomic
    coverage = importer.coverage.photo_coverage

    def record(path: Path, *args: Any, **kwargs: Any) -> None:
        assert threading.current_thread() is threading.main_thread()
        writes.append(path)
        write(path, *args, **kwargs)

    def check_coverage(*args: Any, **kwargs: Any) -> Any:
        expected = {**old, **{row["sha256"]: False for row in lib.db.execute("SELECT sha256 FROM files")}}
        assert _cached(lib) == (expected, expected)
        return coverage(*args, **kwargs)

    def check_progress(_key: str) -> None:
        assert lib.halfframe_pending() == [] and lib.halfframe_pair_pending() == []
        assert len(writes) == (0 if lib.count() < 32 else 2)

    monkeypatch.setattr(hf, "write_json_atomic", record)
    monkeypatch.setattr(importer.coverage, "photo_coverage", check_coverage)
    monkeypatch.setattr(threading.Timer, "start", lambda _: pytest.fail("导入不应启动定时器"))
    first = run_import(lib, card, ImportOptions(after_shot=check_progress))
    assert first.state == "done" and first.imported_shots == 33
    assert first.coverage and first.coverage["covered"] == 33
    lib.close()
    lib.open()
    again = run_import(lib, card)
    assert again.state == "done" and again.copied_files == 0 and again.duplicate_shots == 33
    assert writes == [lib.halfframe_path, lib.halfframe_pairs_path] * 2


@pytest.mark.parametrize("state", ["cancelled", "interrupted", "paused_no_space", "failed", "verify"])
def test_partial_import_flushes_then_resumes(lib: Library, volumes: Path, state: str) -> None:
    card = _ordinary(volumes)

    class Progress(ImportProgress):
        def update(self, **kw: Any) -> None:
            if kw.get("state") in {"cancelled", "interrupted", "paused_no_space", "failed", "done"}:
                assert all(len(entries) == 1 for entries in _cached(lib))
            super().update(**kw)

    progress = Progress()
    cancel = threading.Event()

    def after(_key: str) -> None:
        if state == "cancelled":
            cancel.set()
        if state == "interrupted":
            raise importer.CardRemoved
        if state == "failed":
            raise RuntimeError("stop")

    def verify(path: Path, _file: Any) -> None:
        if state == "verify" and lib.count():
            path.write_bytes(b"broken")

    opts = ImportOptions(
        after_shot=after, before_verify=verify, free_space=lambda _: 0 if state == "paused_no_space" and lib.count() else 10**10
    )
    if state == "failed":
        with pytest.raises(RuntimeError, match="stop"):
            run_import(lib, card, opts, progress, cancel)
    else:
        run_import(lib, card, opts, progress, cancel)
    if state == "verify":
        assert progress.state == "done" and len(progress.verify_failed) == 1
        assert progress.coverage and not progress.coverage["all_imported"]
    else:
        assert progress.state == state
    assert progress.current is None and progress.imported_shots == 1
    assert not list(lib.staging_dir.iterdir())
    assert lib.read_log()[-1]["state"] == progress.state
    (shot,) = lib.list_shots()
    side = lib.sidecar_path_for(shot).read_bytes()
    saved = {shot["files"]["jpg"]["sha256"]: False}
    assert _cached(lib) == (saved, saved)  # close 之前
    lib.close()
    lib.open()
    assert not lib.halfframe_pending() and not lib.halfframe_pair_pending()
    resumed = run_import(lib, card)
    assert resumed.state == "done" and resumed.copied_files == 1 and resumed.imported_shots == 1
    assert resumed.coverage and resumed.coverage["all_imported"]
    assert lib.sidecar_path_for(shot).read_bytes() == side
    assert all(len(entries) == 2 for entries in _cached(lib))


def _stop_after(library: Path, volumes: Path, count: int) -> None:
    driver = """
import os, sys
from pathlib import Path
from gxr_studio import audit
from gxr_studio.cards.discovery import find_cards
from gxr_studio.cards.importer import ImportOptions, run_import
from gxr_studio.library.store import Library
audit.forbid_network()
audit.forbid_volumes()
lib = Library(Path(sys.argv[1])).open()
(card,) = find_cards((Path(sys.argv[2]),))
def stop(key):
    if lib.count() == int(sys.argv[3]):
        os._exit(42)
run_import(lib, card, ImportOptions(after_shot=stop))
"""
    child = subprocess.run([sys.executable, "-I", "-B", "-c", driver, str(library), str(volumes), str(count)], timeout=60)
    assert child.returncode == 42


def test_abrupt_exit_keeps_pair_and_backfills_ordinary(volumes: Path, tmp_path: Path) -> None:
    dcim = volumes / "CARD/DCIM/100RICOH"
    dcim.mkdir(parents=True)
    a, b = (_textured_half(hfc.FULL_HEIGHT, hfc.FULL_HALF_W, seed=i) for i in (8, 9))
    first = _make_g250_first_mpo(dcim / "R0000002.JPG", a)
    second = _make_g250_diptych_jpg(dcim / "R0000003.JPG", a, b)
    card = _ordinary(volumes, 1, start=4)
    library = tmp_path / "restart"
    _stop_after(library, volumes, 3)
    lib = Library(library).open()
    try:
        first_sha, second_sha = (hashlib.sha256(p.read_bytes()).hexdigest() for p in (first, second))
        assert lib._halfframe.get(second_sha) is True
        pair = lib._pairs.pair_for_second(second_sha)
        assert pair and pair["first_sha"] == first_sha
        assert {s["pair"]["role"] for s in lib.list_shots() if "pair" in s} == {"first", "second"}
        todo, pairs = lib.halfframe_pending(), lib.halfframe_pair_pending()
        assert len(todo) == len(pairs) == 1 and todo[0][1] == pairs[0]["sha256"]
        hf.run_backfill(lib, todo, hf.HalfframeProgress(), threading.Event(), pair_todo=pairs)
        assert not lib.halfframe_pending() and not lib.halfframe_pair_pending()
        assert run_import(lib, card).copied_files == 0
    finally:
        lib.close()


@pytest.mark.parametrize("replace", ["directory", "symlink"])
def test_changed_studio_is_untouched_even_on_close(lib: Library, volumes: Path, tmp_path: Path, replace: str) -> None:
    card = _ordinary(volumes)
    target = lib.studio if replace == "directory" else tmp_path / "outside"

    def swap(_key: str) -> None:
        lib.studio.rename(tmp_path / "original")
        target.mkdir()
        if replace == "symlink":
            lib.studio.symlink_to(target, target_is_directory=True)

    with audit.AuditRecorder() as rec:
        result = run_import(lib, card, ImportOptions(after_shot=swap))
        lib.close()
    assert result.state == "failed" and result.message == importer.LAYOUT_REFUSED
    assert list(target.iterdir()) == [] and not rec.writes_under(card.root)


def test_cache_write_warnings_are_private_and_independent(
    lib: Library, volumes: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    card = _ordinary(volumes)
    outside = tmp_path / "outside.json"
    outside.write_text("keep", encoding="utf-8")
    logger = logging.getLogger("gxr_studio")
    monkeypatch.setattr(logger, "handlers", [caplog.handler])
    monkeypatch.setattr(logger, "propagate", False)
    caplog.set_level(logging.WARNING, logger="gxr_studio")

    def block(_key: str) -> None:
        if lib.count() == 2:
            lib.halfframe_path.symlink_to(outside)
            lib.halfframe_pairs_path.mkdir()

    result = run_import(lib, card, ImportOptions(after_shot=block))
    assert result.state == "done" and result.imported_shots == 2
    assert result.coverage and result.coverage["all_imported"]
    assert lib.read_log()[-1]["state"] == "done"
    assert not lib.halfframe_pending() and not lib.halfframe_pair_pending()
    assert len(caplog.records) == 2
    lib.close()
    assert lib.halfframe_path.is_symlink() and outside.read_text(encoding="utf-8") == "keep"
    assert lib.halfframe_pairs_path.is_dir()
    events = [json.loads(rec.message) for rec in caplog.records]
    assert [(e["event"], e["error"]) for e in events] == [
        ("halfframe_save_failed", "LibraryPathRefused"),
        ("halfframe_pairs_save_failed", "IsADirectoryError"),
    ]
    assert str(tmp_path) not in caplog.text


def test_import_never_overwrites_newer_cache_files(lib: Library, volumes: Path) -> None:
    card = _ordinary(volumes)
    lib.close()
    future = b'{"version": 99, "other": [1, 2]}'
    paths = (lib.halfframe_path, lib.halfframe_pairs_path)
    for path in paths:
        path.write_bytes(future)
    lib.open()
    assert run_import(lib, card).imported_shots == 2
    assert not lib.halfframe_pending() and not lib.halfframe_pair_pending()
    lib.close()
    assert all(path.read_bytes() == future for path in paths)


@pytest.mark.parametrize("count", [2, 32])
@pytest.mark.parametrize("cache", ["halfframe_path", "halfframe_pairs_path"])
def test_one_enospc_does_not_lose_the_batch(lib: Library, volumes: Path, monkeypatch: pytest.MonkeyPatch, count: int, cache: str) -> None:
    card = _ordinary(volumes, count)
    path = getattr(lib, cache)
    write = hf.write_json_atomic
    attempts = 0
    warnings = []

    def fail_once(target: Path, *args: Any, **kwargs: Any) -> None:
        nonlocal attempts
        if target == path:
            attempts += 1
            if attempts == 1:
                raise OSError(errno.ENOSPC, "full")
        write(target, *args, **kwargs)

    def log(level: int, event: str, **kw: Any) -> None:
        if level == logging.WARNING:
            warnings.append((event, kw["error"]))

    monkeypatch.setattr(hf, "write_json_atomic", fail_once)
    monkeypatch.setattr(hf.log, "event", log)
    assert run_import(lib, card, ImportOptions(make_thumbs=False)).state == "done"
    assert all(len(entries) == count for entries in _cached(lib))
    lib.close()
    assert attempts == 2
    assert warnings == [(cache.removesuffix("_path") + "_save_failed", "OSError")]
    lib.open()
    assert not lib.halfframe_pending() and not lib.halfframe_pair_pending()


def _recovery_jpegs() -> tuple[bytes, bytes, bytes]:
    """第 1 张可与双联图配对。普通图和双联图、首张 MPO 都做成相同字节数。"""

    def encode(im: Image.Image, fmt: str = "JPEG", **kw: Any) -> bytes:
        buf = io.BytesIO()
        im.save(buf, fmt, quality=96, **kw)
        return buf.getvalue()

    im = Image.new("L", (hf.FULL_WIDTH, hf.FULL_HEIGHT), 83)
    preview = Image.new("L", (640, 424), 0)
    preview.paste(132, (184, 0, 456, 424))
    first = encode(im, "MPO", save_all=True, append_images=[preview])
    im.paste(0, (2088, 0, 2200, hf.FULL_HEIGHT))
    im.paste(198, (2200, 0, hf.FULL_WIDTH, hf.FULL_HEIGHT))
    second = encode(im)
    im.paste(143, (0, 0, hf.FULL_WIDTH, hf.FULL_HEIGHT))
    plain = encode(im)
    width = max(map(len, (first, second, plain)))
    return first.ljust(width, b"\0"), second.ljust(width, b"\0"), plain.ljust(width, b"\0")


@pytest.mark.parametrize("replacement", ["diptych", "first_like"])
def test_changed_copy_after_crash_cannot_poison_repaired_export(settings: Settings, volumes: Path, replacement: str) -> None:
    first, second, plain = _recovery_jpegs()
    dcim = volumes / "CARD/DCIM/100RICOH"
    dcim.mkdir(parents=True)
    (dcim / "R0000001.JPG").write_bytes(first)
    (dcim / "R0000002.JPG").write_bytes(plain)
    Image.new("L", (10, 10), 71).save(dcim / "R0000002.DNG", "TIFF")
    _stop_after(settings.library_dir, volumes, 2)
    (card,) = find_cards((volumes,))
    lib = Library(settings.library_dir).open()
    try:
        (target,) = lib.root.rglob("R0000002.JPG")
        before = target.stat()
        target.write_bytes(second if replacement == "diptych" else first)
        os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
        assert (target.stat().st_size, target.stat().st_mtime_ns) == (before.st_size, before.st_mtime_ns)
        detect = hf.detect_diptych if replacement == "diptych" else hfp.detect_first_like
        assert detect(target) is True
        sha = hashlib.sha256(plain).hexdigest()
        todo, pairs = lib.halfframe_pending(), lib.halfframe_pair_pending()
        assert sha in {key for _, key in todo} and sha in {p["sha256"] for p in pairs}
        hf.run_backfill(lib, todo, hf.HalfframeProgress(), threading.Event(), pair_todo=pairs)
        for shot in lib.list_shots():
            assert "pair" not in (lib.get_shot(shot["shot_id"]) or {})
        assert lib._halfframe.get(sha) is None and lib._pairs.get_first_like(sha) is None
        assert not lib._pairs.is_rejected(hashlib.sha256(first).hexdigest(), sha)
        repair = run_import(lib, card)
        assert repair.completed_shots == 1 and repair.coverage and repair.coverage["all_imported"]
        assert target.read_bytes() == plain
        assert all(cache[sha] is False for cache in _cached(lib))
        assert run_import(lib, card).copied_files == 0
    finally:
        lib.close()

    app = create_app(settings)
    with TestClient(app, base_url="http://127.0.0.1:8765", headers={"X-GXR-Token": settings.token}) as client:
        ctx = app.state.ctx
        shots = sorted(ctx.lib.list_shots(), key=lambda s: s["name"])
        assert len(shots) == 2 and all("pair" not in s for s in shots)
        assert shots[1]["has_raw"] and "dng" in shots[1]["files"]
        res = client.post("/api/export", json={"ids": [s["shot_id"] for s in shots], "size": "small", "source": "camera-jpg"})
        assert res.status_code == 202
        job = ctx.jobs.get(res.json()["id"])
        job.thread.join(45)
        assert not job.running and not job.error
        result = job.progress.to_dict()
        assert result["state"] == "done" and result["pairs"] == 0
        levels = []
        for item in result["results"]:
            with Image.open(item["path"]) as im:
                levels.append(im.convert("L").getpixel((50, 50)))
        assert sorted(levels) == [83, 143]


@pytest.mark.parametrize("changed", ["first", "second"])
def test_unverified_pair_is_neither_matched_nor_rejected(lib: Library, volumes: Path, changed: str) -> None:
    first, second, plain = _recovery_jpegs()
    dcim = volumes / "CARD/DCIM/100RICOH"
    dcim.mkdir(parents=True)
    (dcim / "R0000001.JPG").write_bytes(first)
    (dcim / "R0000002.JPG").write_bytes(second)
    (card,) = find_cards((volumes,))
    assert run_import(lib, card).imported_shots == 2
    a, b = (hashlib.sha256(data).hexdigest() for data in (first, second))
    assert lib._pairs.pair_for_second(b)
    lib._pairs.put_batch({a: True, b: False}, {}, replace=True)
    (target,) = lib.root.rglob("R0000001.JPG" if changed == "first" else "R0000002.JPG")
    target.write_bytes(plain)
    hf.run_backfill(lib, [], hf.HalfframeProgress(), threading.Event(), pair_todo=lib.halfframe_pair_pending())
    assert not lib._pairs.has_pairs() and not lib._pairs.is_rejected(a, b)
    # 模拟旧版本错误留下的拒配。修复后要能重新识别真实的一对。
    lib._pairs.mark_rejected(a, b, save=True)
    assert run_import(lib, card).completed_shots == 1
    lib.close()
    lib.open()
    assert {s["pair"]["role"] for s in lib.list_shots()} == {"first", "second"}
    assert not lib._pairs.is_rejected(a, b)


def test_repair_removes_stale_pair_both_ways(lib: Library, volumes: Path) -> None:
    first, second, plain = _recovery_jpegs()
    dcim = volumes / "CARD/DCIM/100RICOH"
    dcim.mkdir(parents=True)
    (dcim / "R0000001.JPG").write_bytes(first)
    (dcim / "R0000002.JPG").write_bytes(plain)
    (card,) = find_cards((volumes,))
    assert run_import(lib, card).imported_shots == 2
    (target,) = lib.root.rglob("R0000002.JPG")
    target.write_bytes(second)
    a, b = (hashlib.sha256(data).hexdigest() for data in (first, plain))
    decision = hfp.evaluate_candidate(dcim / "R0000001.JPG", target, orientation_a=1, orientation_b=1)
    assert decision is not None
    lib._halfframe.put(b, True)
    lib._pairs.put_pair(hfp.make_pair_record(a, b, decision))
    assert {s["pair"]["role"] for s in lib.list_shots()} == {"first", "second"}
    assert run_import(lib, card).completed_shots == 1
    lib.close()
    lib.open()
    assert lib._halfframe.get(b) is False and lib._pairs.get_first_like(b) is False
    assert lib._pairs.pair_for_first(a) is None and lib._pairs.pair_for_second(b) is None
    assert all("pair" not in s for s in lib.list_shots())


def test_changed_during_decode_is_unknown(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    first, second, plain = _recovery_jpegs()
    path = tmp_path / "frame.JPG"
    source = hf.IndexedJpeg(path, hashlib.sha256(plain).hexdigest())
    real_open = Image.open

    def change(*args: Any, **kwargs: Any) -> Image.Image:
        path.write_bytes(replacement)
        return real_open(*args, **kwargs)

    monkeypatch.setattr(Image, "open", change)
    for detect, replacement in [(hf.detect_diptych, second), (hfp.detect_first_like, first)]:
        path.write_bytes(plain)
        assert detect(source) is None
