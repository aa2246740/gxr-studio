"""PR 5 移动端 13 项高风险缺陷回归单测（Node TS 驱动）。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "slop_pr5_mobile_unit.mjs"
MODULES = REPO / "mobile" / "node_modules" / "vite"


def test_slop_pr5_mobile_defects_unit() -> None:
    if shutil.which("node") is None:
        pytest.skip("node is required")
    if not MODULES.is_dir():
        pytest.skip("mobile/node_modules/vite is missing")
    proc = subprocess.run(
        ["node", "--test", str(DRIVER)],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
