"""UX #1 底部细栏自动收起与全屏开关纯单元测试（dock_state.ts）。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from support.export_pipeline_cases import check

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_ux_dock_fullscreen_unit.mjs"


def test_mobile_ux_dock_fullscreen_units() -> None:
    node = shutil.which("node")
    check(node is not None, "node is required")
    assert node is not None
    result = subprocess.run(
        [node, "--experimental-strip-types", "--test", str(UNIT)],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    check(result.returncode == 0, f"node:test mobile_ux_dock_fullscreen_unit passed:\n{result.stdout}\n{result.stderr}")
