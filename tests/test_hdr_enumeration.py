"""导入后的 HDR 扫描与普通图库分页对照。只使用合成索引。"""

from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from gxr_studio import halfframe, halfframe_pairs
from gxr_studio.api.routes import start_hdr_job
from gxr_studio.hdr import derived
from gxr_studio.jobs import JobRegistry
from gxr_studio.library.store import FileRecord, ShotRecord


def _record(i, kinds=("jpg",), *, full=False):
    name = f"R{i:07}"
    files = [FileRecord(k, f"{name}.{k}", f"{k}-{i}", 100, 0) for k in kinds]
    w, h = (4288, 2848) if full else (576, 384)
    return ShotRecord(f"{i:016x}", name, "", None, "unknown", None, None, None, None, 1, w, h, "2026-01-01", files)


def _run(lib):
    return derived.run_pending(lib, derived.HdrProgress(), threading.Event())


def test_jpg_scan_keeps_page_order_and_does_not_cache_an_empty_result(lib):
    assert _run(lib) == derived.HdrProgress(state="done")
    with lib.db:
        lib.db.execute("BEGIN")
        for i in range(1002):
            lib._insert_shot(_record(i, full=True))
    lib.db.execute("UPDATE shots SET has_raw=1")
    page = list(derived._all_shots(lib, threading.Event()))
    assert [s["shot_id"] for s in page] == [s["shot_id"] for s in lib.list_shots(limit=1002)]
    assert all(set(s) == {"shot_id", "files"} for s in page)
    assert _run(lib) == derived.HdrProgress(state="done")
    assert len(lib.list_shots(offset=1000)) == 2
    lib.commit_shot(_record(1002, ("jpg", "dng")))
    lib.db.execute("UPDATE shots SET has_raw=0, has_jpg=0")
    # 源文件不存在时仍应尝试生成，并沿用单张失败计数。
    assert _run(lib) == derived.HdrProgress(state="done", done=1, failed=1)


def test_mixed_scan_preserves_order_and_rescans_after_an_import(lib, monkeypatch):
    for i in range(4):
        lib.commit_shot(_record(i, ("jpg", "dng") if i % 2 else ("dng",)))
    lib.commit_shot(_record(4))
    lib.db.execute("UPDATE shots SET has_raw=0, has_jpg=0")
    calls = []

    def generate(lib, shot, params):
        calls.append(shot["name"])
        if len(calls) == 1:
            lib.commit_shot(_record(5, ("jpg", "dng")))
        return derived.READY

    monkeypatch.setattr(derived, "generate", generate)
    assert _run(lib) == derived.HdrProgress(state="done", done=3, ready=3)
    assert calls == ["R0000003", "R0000001", "R0000005"]


@pytest.mark.parametrize("first_raw", [True, False])
def test_pair_scan_matches_unfiltered_pages_with_an_unresolved_second(lib, monkeypatch, first_raw):
    both = ("jpg", "dng")
    lib.commit_shot(_record(1, both if first_raw else ("jpg",), full=True))
    second = _record(2, both, full=True)
    lib.commit_shot(second)
    lib.db.execute("UPDATE shots SET has_raw=0")
    decision = halfframe_pairs.PairDecision("left", False, (0, 0), (1, 1))
    lib._pairs.put_pair(halfframe_pairs.make_pair_record("jpg-1", "jpg-2", decision), save=False)
    lib._pairs.put_first_like("jpg-1", True, save=False)
    lib._halfframe.put("jpg-1", False, save=False)
    stale = derived.status_path(lib, second.shot_id)
    stale.parent.mkdir(parents=True, exist_ok=True)
    stale.write_text('{"status":"unsupported"}')
    monkeypatch.setattr(halfframe, "detect_diptych", lambda path: Path(path).name == "R0000002.jpg")
    scan = derived.pending(lib, derived._all_shots(lib, threading.Event(), page=1))
    assert lib._halfframe.get("jpg-2") is True
    reference = derived.pending(lib, lib.list_shots())
    assert scan == reference
    assert [s["name"] for s in scan] == (["R0000001", "R0000002"] if first_raw else [])
    if first_raw:
        assert "dng" not in scan[-1]["files"] and halfframe_pairs.has_pair_raw(scan[-1])


@pytest.mark.parametrize("damage", ["UPDATE shots SET recipe_tag='{'", "UPDATE edits SET crop_json='{'"])
def test_jpg_scan_still_reports_invalid_json(lib, damage):
    lib.commit_shot(_record(1))
    lib.db.execute(damage)
    progress = derived.HdrProgress()
    with pytest.raises(json.JSONDecodeError):
        derived.run_pending(lib, progress, threading.Event())
    assert progress.state == "failed"


@pytest.mark.parametrize(
    "damage",
    [
        "DROP TABLE files",
        "UPDATE shots SET name=CAST(x'80' AS TEXT)",
        "UPDATE files SET relpath=CAST(x'ff' AS TEXT)",
        "ALTER TABLE edits RENAME COLUMN sidecar_rev TO old_rev",
    ],
)
def test_database_failure_reaches_the_job_handler(lib, damage):
    lib.commit_shot(_record(1))
    lib.db.execute(damage)
    progress = derived.HdrProgress()
    registry = JobRegistry()
    alerts = []
    registry.set_alert_handler(alerts.append)
    job = registry.start("hdr", progress, lambda job: derived.run_pending(lib, progress, job.cancel))
    job.thread.join(timeout=5)
    assert not job.running and job.error and job.error.startswith(sqlite3.OperationalError.__name__)
    assert progress.state == "failed" and alerts == [job]


def test_cancel_during_jpg_scan(lib):
    lib.commit_shot(_record(1))
    cancel = threading.Event()

    def request_stop():
        cancel.set()
        return 0

    lib.db.set_progress_handler(request_stop, 1)
    try:
        result = derived.run_pending(lib, derived.HdrProgress(), cancel)
    finally:
        lib.db.set_progress_handler(None, 0)
    assert result == derived.HdrProgress(state="cancelled")


def _context(settings, lib):
    return SimpleNamespace(settings=settings, lib=lib, jobs=JobRegistry(), hdr_lock=threading.Lock(), hdr_stopping=False)


@pytest.mark.parametrize("count", [499, 500, 501])
def test_import_signal_after_first_page_is_not_lost(lib, settings, monkeypatch, count):
    with lib.db:
        lib.db.execute("BEGIN")
        for i in range(count):
            lib._insert_shot(_record(i))
    ctx = _context(settings, lib)
    first, resume = threading.Event(), threading.Event()
    original = lib.list_shots
    generated = []

    def pause_after_page(**kwargs):
        result = original(**kwargs)
        if not first.is_set():
            first.set()
            assert resume.wait(5)
        return result

    def generate(lib, shot, params):
        generated.append(shot["name"])
        return derived.READY

    monkeypatch.setattr(lib, "list_shots", pause_after_page)
    monkeypatch.setattr(derived, "generate", generate)
    start_hdr_job(ctx)
    try:
        assert first.wait(5)
        added = _record(count, ("jpg", "dng"))
        lib.commit_shot(added)
        start_hdr_job(ctx)
    finally:
        resume.set()
    (job,) = ctx.jobs.all()
    job.thread.join(5)
    assert not job.running and not job.error
    assert job.progress == derived.HdrProgress(state="done", done=1, ready=1)
    assert generated == [added.name]


def test_import_after_done_before_thread_exit_starts_one_successor(lib, settings, monkeypatch):
    ctx = _context(settings, lib)
    finished, generating, resume = threading.Event(), threading.Event(), threading.Event()
    run = derived.run_pending

    def hold_thread(*args):
        progress = run(*args)
        if not finished.is_set():
            finished.set()
            assert resume.wait(5)
        return progress

    def generate(*args):
        generating.set()
        assert resume.wait(5)
        return derived.READY

    monkeypatch.setattr(derived, "run_pending", hold_thread)
    monkeypatch.setattr(derived, "generate", generate)
    start_hdr_job(ctx)
    try:
        assert finished.wait(5)
        (first,) = ctx.jobs.all()
        lib.commit_shot(_record(1, ("jpg", "dng")))
        start_hdr_job(ctx)
        assert generating.wait(5)
        start_hdr_job(ctx)
    finally:
        resume.set()
        for job in ctx.jobs.all():
            job.thread.join(5)
    (second,) = [job for job in ctx.jobs.all() if job is not first]
    assert all(not j.running and not j.error for j in (first, second))
    assert first.progress == derived.HdrProgress(state="done")
    assert second.progress == derived.HdrProgress(state="done", done=1, ready=1)
