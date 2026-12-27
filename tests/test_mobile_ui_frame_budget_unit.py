"""Sol final-r2 P2-05: the export page budget is checked before each photo starts (real ``ExportBatch``, synthetic results).

The regressions live in ``tests/support/mobile_ui_frame_budget_unit.mjs``; Node runs the TypeScript directly.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_ui_frame_budget_unit.mjs"


def test_mobile_ui_frame_export_budget_preflight() -> None:
    result = run_node_ts_or_skip(REPO, (UNIT,), timeout=120)
    if result.returncode != 0 or ("ℹ fail 0" not in result.stdout and "# fail 0" not in result.stdout):
        pytest.fail("node:test budget units failed; run tests/support/mobile_ui_frame_budget_unit.mjs with node --test", pytrace=False)
