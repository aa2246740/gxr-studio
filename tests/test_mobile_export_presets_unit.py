"""UX #8 出片样式（Export Presets，安全导出层覆盖版）纯逻辑单元测试。Node 直接跑 TypeScript，全是合成数据。"""

from __future__ import annotations

from pathlib import Path

import pytest

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_export_presets_unit.mjs"


def test_mobile_export_presets_units() -> None:
    result = run_node_ts_or_skip(REPO, (UNIT,), timeout=120)
    if result.returncode != 0 or ("ℹ fail 0" not in result.stdout and "# fail 0" not in result.stdout):
        pytest.fail(
            f"node:test export presets units failed:\n{result.stdout[-1500:]}\n{result.stderr[-1500:]}",
            pytrace=False,
        )
