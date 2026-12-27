"""HDR 预览的条件、生命周期和拖动时不重算。Node 跑 TypeScript，合成数据。"""

from __future__ import annotations

from pathlib import Path

import pytest

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_ui_hdr_preview_unit.mjs"


def test_mobile_ui_hdr_preview_units() -> None:
    result = run_node_ts_or_skip(REPO, (UNIT,), timeout=120)
    if result.returncode != 0 or ("ℹ fail 0" not in result.stdout and "# fail 0" not in result.stdout):
        pytest.fail(result.stdout + result.stderr, pytrace=False)
