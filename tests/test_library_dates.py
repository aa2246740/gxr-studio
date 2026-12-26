"""图库日期、封面与半格 RAW 计数。"""

from __future__ import annotations

import random
from datetime import date, timedelta

import pytest

from gxr_studio.halfframe_pairs import PairDecision, make_pair_record

_INSERT = """INSERT INTO shots(shot_id, name, date, captured_at, has_raw, has_jpg, folder, added_at, orientation)
             VALUES (?, ?, ?, ?, ?, ?, '', '', 1)"""

# 保留旧查询的逐日全表扫描作小数据对照。
_REFERENCE = """WITH grouped AS (
                    SELECT COALESCE(date,'unknown') AS d, COUNT(*) AS n, SUM(has_raw) AS raws,
                           SUM(has_jpg) AS jpgs, MIN(shot_id) AS any_id
                    FROM shots GROUP BY d)
                SELECT g.d AS date, g.n AS count, g.raws AS raw_count, g.jpgs AS jpg_count,
                       COALESCE((SELECT s.shot_id FROM shots s WHERE COALESCE(s.date,'unknown')=g.d
                         ORDER BY s.captured_at DESC, s.name, s.shot_id LIMIT 1), g.any_id) AS cover_id
                FROM grouped g ORDER BY (g.d='unknown'), g.d DESC"""


@pytest.mark.parametrize("days", [0, 1, 50, 500])
def test_dates_match_old_query(lib, days):
    assert lib.dates() == []
    rng = random.Random(47)
    dates = [None, "unknown"] + [(date(2021, 1, 1) + timedelta(days=i)).isoformat() for i in range(days)]
    rows = [
        (str(i), rng.choice(["R2", "R1", "同名"]), rng.choice(dates), rng.choice([None, "09:00", "18:00"]), i % 2, int(i % 3 != 0))
        for i in range(500)
    ]
    rng.shuffle(rows)
    with lib.db:
        lib.db.execute("BEGIN")
        lib.db.executemany(_INSERT, rows)
    expected = [dict(r) for r in lib.db.execute(_REFERENCE)]
    assert lib.dates() == expected
    lib.db.execute("ANALYZE")
    assert lib.dates() == expected


def test_dates_break_ties_across_unknown_dates_and_correct_diptychs(lib):
    lib.db.executemany(
        _INSERT,
        [
            ("z", "R1", "2025-11-04", "18:00", 1, 1),
            ("b", "R1", "2025-11-04", "18:00", 1, 1),
            ("a", "R2", "2025-11-04", "18:00", 0, 1),
            ("c", "R0", "2025-11-04", None, 1, 0),
            ("y", "R1", None, "19:00", 1, 1),
            ("x", "R1", "unknown", "19:00", 1, 1),
        ],
    )
    shas = {sid: f"{ord(sid):064x}" for sid in ("z", "b", "y", "x")}
    lib.db.executemany(
        "INSERT INTO files(shot_id, kind, relpath, sha256, size, mtime_ns) VALUES (?, 'jpg', ?, ?, 1, 0)",
        [(sid, f"{sid}.JPG", sha) for sid, sha in shas.items()],
    )
    lib.record_halfframe_batch({shas["b"]: True, shas["x"]: True})
    pair = make_pair_record(shas["z"], shas["b"], PairDecision("left", False, (1, 18), (1, 0)))
    lib.record_halfframe_pairs_batch({}, {shas["b"]: pair})
    # 有两份 RAW 的配对保留，未配对双联扣除一份。
    assert lib.dates() == [
        {"date": "2025-11-04", "count": 4, "raw_count": 3, "jpg_count": 3, "cover_id": "b"},
        {"date": "unknown", "count": 2, "raw_count": 1, "jpg_count": 2, "cover_id": "x"},
    ]
    lib.db.execute("UPDATE shots SET captured_at='20:00' WHERE shot_id='y'")
    assert lib.dates()[-1]["cover_id"] == "y"


@pytest.mark.parametrize("stale_stats", [False, True])
def test_dates_does_not_rescan_the_library_for_every_day(lib, stale_stats):
    if stale_stats:
        # 上次收集统计信息时只有一天的照片，之后重建成多日图库。
        with lib.db:
            lib.db.execute("BEGIN")
            lib.db.executemany(_INSERT, ((str(i), "R1", "2021-01-01", None, 1, 1) for i in range(512)))
            lib.db.execute("ANALYZE")

    # 每天一张，四倍规模时 SQLite 虚拟机指令数应远低于逐日扫描的约 16 倍。
    def work(size):
        with lib.db:
            lib.db.execute("BEGIN")
            lib.db.execute("DELETE FROM shots")
            lib.db.executemany(_INSERT, ((str(i), "R1", (date(2021, 1, 1) + timedelta(days=i)).isoformat(), None, 1, 1) for i in range(size)))
        ticks = 0

        def progress():
            nonlocal ticks
            ticks += 1
            return 0

        lib.db.set_progress_handler(progress, 100)
        try:
            assert len(lib.dates()) == size
        finally:
            lib.db.set_progress_handler(None, 0)
        return ticks

    small = work(128)
    assert work(512) < 8 * small
