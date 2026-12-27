"""perf-interact 单元测试（Node --experimental-strip-types，覆盖 6 项改动并在旧基线 a112f60 上必败）。"""

from __future__ import annotations

from pathlib import Path

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_perf_interact_unit.mjs"
UNIT_R2 = REPO / "tests" / "support" / "mobile_perf_interact_r2_unit.mjs"
UNIT_N5 = REPO / "tests" / "support" / "mobile_perf_interact_n5_unit.mjs"
UNIT_N5_BOOK = REPO / "tests" / "support" / "mobile_perf_interact_n5_book_unit.mjs"
UNIT_POOL = REPO / "tests" / "support" / "mobile_pool_recovery_unit.mjs"


def test_perf_interact_units() -> None:
    result = run_node_ts_or_skip(REPO, (UNIT, UNIT_R2, UNIT_N5, UNIT_N5_BOOK, UNIT_POOL), timeout=60)
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
