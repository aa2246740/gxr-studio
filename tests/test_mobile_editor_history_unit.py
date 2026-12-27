"""UX #6 单张照片撤销 / 重做引擎纯单元测试（editor_history.ts）。"""

from __future__ import annotations

import shutil
from pathlib import Path

from support.export_pipeline_cases import check
from support.node_test import run_node_ts_test

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_editor_history_unit.mjs"


def test_mobile_editor_history_units() -> None:
    node = shutil.which("node")
    check(node is not None, "node is required")
    assert node is not None
    result = run_node_ts_test(node, REPO, (UNIT,), timeout=60)
    check(result.returncode == 0, f"node:test mobile_editor_history_unit passed:\n{result.stdout}\n{result.stderr}")
