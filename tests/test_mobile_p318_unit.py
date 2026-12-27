"""编辑器 P3-18（2026-11-29 backlog-4b）：顶栏「配方 + LUT 名」、未写明输入色彩空间的 LUT 面板先标默认（sRGB）。

Node --experimental-strip-types + mini_dom，见 `tests/support/mobile_p318_unit.mjs`。
"""

from __future__ import annotations

from pathlib import Path

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_p318_unit.mjs"


def test_mobile_p318_units() -> None:
    result = run_node_ts_or_skip(REPO, (UNIT,), timeout=120)
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
