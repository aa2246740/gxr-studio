"""手机端拍摄配方与「全部重置」的纯逻辑单元测试（Node 直接跑 TypeScript）。"""

from __future__ import annotations

from pathlib import Path

import pytest

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
RESET_UNIT = REPO / "tests" / "support" / "mobile_camera_recipe_reset_unit.mjs"
LOGIC_UNIT = REPO / "tests" / "support" / "mobile_camera_recipe_logic_unit.mjs"
R1_UNIT = REPO / "tests" / "support" / "mobile_camera_recipe_r1_unit.mjs"
R2_UNIT = REPO / "tests" / "support" / "mobile_camera_recipe_r2_unit.mjs"


def _run_node_test(path: Path) -> None:
    result = run_node_ts_or_skip(REPO, (path,), timeout=120)
    if result.returncode != 0 or ("ℹ fail 0" not in result.stdout and "# fail 0" not in result.stdout):
        pytest.fail(result.stdout + result.stderr, pytrace=False)


def test_mobile_adjust_reset_clears_curve_and_knobs() -> None:
    _run_node_test(RESET_UNIT)


def test_mobile_camera_recipe_logic() -> None:
    _run_node_test(LOGIC_UNIT)


def test_mobile_camera_recipe_r1_fixes() -> None:
    _run_node_test(R1_UNIT)


def test_mobile_camera_recipe_r2_fallback() -> None:
    _run_node_test(R2_UNIT)
