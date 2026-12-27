"""PR 5 移动端 13 项高风险缺陷回归单测（Node TS 驱动）。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
DRIVER_CORE = REPO / "tests" / "support" / "slop_pr5_mobile_unit.mjs"
DRIVER_EXPORT = REPO / "tests" / "support" / "slop_pr5_mobile_export_unit.mjs"
MODULES = REPO / "mobile" / "node_modules" / "vite"


def _run_driver(driver: Path) -> None:
    if shutil.which("node") is None:
        pytest.skip("node is required")
    if not MODULES.is_dir():
        pytest.skip("mobile/node_modules/vite is missing")
    proc = subprocess.run(
        ["node", "--test", str(driver)],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"


def test_slop_pr5_mobile_defects_unit() -> None:
    _run_driver(DRIVER_CORE)


def test_slop_pr5_mobile_export_defects_unit() -> None:
    _run_driver(DRIVER_EXPORT)
