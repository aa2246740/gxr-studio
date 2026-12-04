"""UX #3 相框快捷入口与隐私模式提示降级纯单元测试（frame_quick_ui.ts）。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from support.export_pipeline_cases import check

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_ux_frame_entry_unit.mjs"


def test_mobile_ux_frame_entry_units() -> None:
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
    check(result.returncode == 0, f"node:test mobile_ux_frame_entry_unit passed:\n{result.stdout}\n{result.stderr}")
