"""裁剪页视图（2026-12-03 变体 A：框居中尽量大，移动照片）的纯数学：mobile/src/lib/crop_view.ts 的 node:test 单元测试。"""

from __future__ import annotations

from pathlib import Path

import pytest

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_crop_view_unit.mjs"


def test_mobile_crop_view_unit() -> None:
    result = run_node_ts_or_skip(REPO, (UNIT,), timeout=60)
    if result.returncode != 0 or ("ℹ fail 0" not in result.stdout and "# fail 0" not in result.stdout):
        pytest.fail("node:test crop view units failed; run tests/support/mobile_crop_view_unit.mjs with node --test", pytrace=False)
