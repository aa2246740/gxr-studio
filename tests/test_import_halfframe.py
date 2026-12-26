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


@pytest.mark.parametrize("swap", ["destination", "staging"])
def test_repair_rechecks_paths_after_cache_write(
    lib: Library, volumes: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, swap: str
) -> None:
    card = _ordinary(volumes, 1)
    assert run_import(lib, card).imported_shots == 1
    (target,) = lib.root.rglob("R0000001.JPG")
    target.write_bytes(b"damaged")
    folder = target.parent if swap == "destination" else lib.staging_dir
    original = tmp_path / "original"
    outside = tmp_path / "outside"
    outside.mkdir()
    write = hf.write_json_atomic

    def replace(path: Path, *args: Any, **kwargs: Any) -> None:
        write(path, *args, **kwargs)
        if path == lib.halfframe_path and not original.exists():
            folder.rename(original)
            folder.symlink_to(outside, target_is_directory=True)

    monkeypatch.setattr(hf, "write_json_atomic", replace)
    result = run_import(lib, card)
    assert original.exists() and result.write_refused and not result.completed_shots
    assert not list(outside.iterdir())
    damaged = original / target.name if swap == "destination" else target
    assert damaged.read_bytes() == b"damaged"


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


def _recovery_jpegs(*, edge: int = 83) -> tuple[bytes, bytes, bytes]:
    """第 1 张可与双联图配对。普通图和双联图、首张 MPO 都做成相同字节数。"""

    def encode(im: Image.Image, fmt: str = "JPEG", **kw: Any) -> bytes:
        buf = io.BytesIO()
        im.save(buf, fmt, quality=96, **kw)
        return buf.getvalue()

    im = Image.new("L", (hf.FULL_WIDTH, hf.FULL_HEIGHT), 83)
    preview = Image.new("L", (640, 424), 0)
    preview.paste(132, (184, 0, 456, 424))
    im.paste(edge, (0, 0, 920, hf.FULL_HEIGHT))
    first = encode(im, "MPO", save_all=True, append_images=[preview])
    im.paste(83, (0, 0, 920, hf.FULL_HEIGHT))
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


@pytest.mark.parametrize("failure", ["none", "read_1", "read_2", "log", "cache"])
def test_repair_removes_stale_pair_both_ways(lib: Library, volumes: Path, monkeypatch: pytest.MonkeyPatch, failure: str) -> None:
    first, second, plain = _recovery_jpegs()
    dcim = volumes / "CARD/DCIM/100RICOH"
    dcim.mkdir(parents=True)
    (dcim / "R0000001.JPG").write_bytes(first)
    (dcim / "R0000002.JPG").write_bytes(plain)
    Image.new("L", (10, 10), 71).save(dcim / "R0000002.DNG", "TIFF")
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

    note, log, open_file = lib.note_verified, lib.log, Path.open
    armed = False
    reads = 0

    def after_verify(rel: str, sha: str) -> bool:
        nonlocal armed
        armed = note(rel, sha) and sha == b
        return armed

    def read(path: Path, *args: Any, **kwargs: Any) -> Any:
        nonlocal reads
        if armed and path == target and args and args[0] == "rb":
            reads += 1
            if failure == f"read_{reads}":
                raise OSError(errno.EIO, "read")
        return open_file(path, *args, **kwargs)

    def restored(record: dict[str, Any]) -> None:
        if failure == "log" and record["type"] == "restored":
            raise OSError(errno.EIO, "log")
        log(record)

    def full(*args: Any, **kwargs: Any) -> None:
        raise OSError(errno.ENOSPC, "cache")

    with monkeypatch.context() as patch:
        patch.setattr(lib, "note_verified", after_verify)
        patch.setattr(Path, "open", read)
        patch.setattr(lib, "log", restored)
        if failure == "cache":
            patch.setattr(hf, "write_json_atomic", full)
        if failure == "log":
            with pytest.raises(OSError, match="log"):
                run_import(lib, card)
        else:
            assert run_import(lib, card).completed_shots == 1
        assert target.read_bytes() == plain
        if failure.startswith("read_"):
            assert reads == int(failure[-1])
        assert not lib._pairs.has_pairs() and lib._halfframe.get(b) is not True
        assert run_import(lib, card, ImportOptions(force_verify=True)).coverage["all_imported"]
        lib.close()
        lib.open()
        shots = sorted(lib.list_shots(), key=lambda shot: shot["name"])
        assert shots[1]["has_raw"] and "dng" in shots[1]["files"]
        assert all("pair" not in shot for shot in shots)
        lib.close()
        if failure == "cache":
            read_text = Path.read_text

            def unreadable(path: Path, *args: Any, **kwargs: Any) -> str:
                if path in (lib.halfframe_path, lib.halfframe_pairs_path):
                    raise OSError(errno.EIO, "temporary")
                return read_text(path, *args, **kwargs)

            patch.setattr(Path, "read_text", unreadable)
            lib.open()
            assert lib.db.execute("SELECT sha256 FROM halfframe_invalid").fetchone()[0] == b
            lib.close()
    lib.open()
    hf.run_backfill(lib, lib.halfframe_pending(), hf.HalfframeProgress(), threading.Event(), pair_todo=lib.halfframe_pair_pending())
    assert not lib.halfframe_pending() and not lib.halfframe_pair_pending()
    assert not lib.db.execute("SELECT * FROM halfframe_invalid").fetchall()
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


def _ambiguous_import(lib: Library, volumes: Path, order: str = "ACB") -> dict[str, tuple[Card, Path]]:
    first, second, _ = _recovery_jpegs(edge=20)
    other = _recovery_jpegs(edge=230)[0]
    originals = {"A": first, "B": second, "C": other}
    items = {}
    for key in order:
        root = volumes / key
        directory = root / "CARD/DCIM/100RICOH"
        directory.mkdir(parents=True)
        source = directory / ("R0000002.JPG" if key == "B" else "R0000001.JPG")
        source.write_bytes(originals[key])
        os.utime(source, (1781020800, 1781020800))
        (card,) = find_cards((root,))
        assert run_import(lib, card).imported_shots == 1
        sha = hashlib.sha256(originals[key]).hexdigest()
        rel = lib.db.execute("SELECT relpath FROM files WHERE sha256 = ?", (sha,)).fetchone()[0]
        items[key] = card, lib.abspath(rel)
    return items


@pytest.mark.parametrize("restored", ["A", "C", "B", "late", "late_read"])
def test_ambiguous_first_frames_remain_separate_on_repeated_date_export(settings: Settings, volumes: Path, restored: str) -> None:
    lib = Library(settings.library_dir).open()
    try:
        late = restored.startswith("late")
        with pytest.MonkeyPatch.context() as patch:
            if restored == "late_read":
                detect = hfp.detect_first_like
                patch.setattr(hfp, "detect_first_like", lambda p: None if "_" in Path(p).stem else detect(p))
            items = _ambiguous_import(lib, volumes, "ABC" if late else "ACB")
        if restored == "late_read":
            assert not lib._pairs.has_first_like(hashlib.sha256(items["C"][1].read_bytes()).hexdigest())
        for key in "AC":
            assert hfp.evaluate_candidate(items[key][1], items["B"][1], orientation_a=1, orientation_b=1)
        assert not lib._pairs.has_pairs()
        if not late:
            card, target = items[restored]
            st = target.stat()
            target.write_bytes(b"X" * st.st_size)
            os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns))
            assert run_import(lib, card).completed_shots == 1
        assert not lib._pairs.has_pairs()
    finally:
        lib.close()
    for _ in range(2):
        app = create_app(settings)
        with TestClient(app, base_url="http://127.0.0.1:8765", headers={"X-GXR-Token": settings.token}) as client:
            ctx = app.state.ctx
            for job in ctx.jobs.all():
                job.thread.join(30)
                assert not job.running and not job.error
            shots = ctx.lib.list_shots()
            assert len(shots) == 3 and all("pair" not in shot for shot in shots)
            response = client.post("/api/export", json={"date": shots[0]["date"], "size": "small", "source": "camera-jpg"})
            assert response.status_code == 202
            job = ctx.jobs.get(response.json()["id"])
            job.thread.join(30)
            assert not job.running and not job.error
            result = job.progress.to_dict()
            assert result["state"] == "done" and result["pairs"] == 0
            pixels = []
            for item in result["results"]:
                with Image.open(item["path"]) as im:
                    gray = im.convert("L")
                    pixels.append((gray.getpixel((15, 15)), gray.getpixel((gray.width - 15, 15))))
            assert sorted(pixels) == [(20, 83), (83, 198), (230, 83)]
            assert not ctx.lib._pairs.has_pairs()


@pytest.mark.parametrize("mode", ["interrupted", "backfill", "rebuild"])
def test_recheck_pair_if_another_candidate_arrived(lib: Library, volumes: Path, mode: str) -> None:
    items = _ambiguous_import(lib, volumes)
    shas = {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, (_, path) in items.items()}
    # 模拟旧版已有的配对，另一张同编号首图在提交后还没有检查邻居。
    decision = hfp.evaluate_candidate(items["A"][1], items["B"][1], orientation_a=1, orientation_b=1)
    assert decision
    if mode == "interrupted":
        lib._pairs.discard(shas["C"])
    lib._pairs.put_pair(hfp.make_pair_record(shas["A"], shas["B"], decision))
    lib.close()
    lib.open()
    todo = lib.halfframe_pair_pending()
    assert any(shot["sha256"] == shas["B"] for shot in todo)
    if mode == "rebuild":
        lib.rebuild()
    else:
        hf.run_backfill(lib, [], hf.HalfframeProgress(), threading.Event(), pair_todo=todo)
    lib.close()
    lib.open()
    assert not lib._pairs.has_pairs()
    assert not any(lib._pairs.is_rejected(shas[k], shas["B"]) for k in "AC")


@pytest.mark.parametrize("known_first_like", [False, True])
def test_unreadable_other_candidate_cannot_make_a_match_unique(lib: Library, volumes: Path, known_first_like: bool) -> None:
    items = _ambiguous_import(lib, volumes)
    shas = {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, (_, path) in items.items()}
    if not known_first_like:
        lib._pairs.discard(shas["C"])
    items["C"][1].write_bytes(b"temporary")
    hf.run_backfill(lib, [], hf.HalfframeProgress(), threading.Event(), pair_todo=lib.halfframe_pair_pending())
    for shot in lib.list_shots():
        assert "pair" not in (lib.get_shot(shot["shot_id"]) or {})
    assert lib.halfframe_pair_pending()
    assert not lib._pairs.has_pairs()
    assert not any(lib._pairs.is_rejected(shas[k], shas["B"]) for k in "AC")
