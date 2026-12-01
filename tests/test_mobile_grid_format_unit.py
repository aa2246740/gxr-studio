"""grid-format-badge 单元测试：每张照片算 DNG 还是只有 JPG、半格第 2 张跟着第 1 张、两种都有才给筛选（Node 直接跑 TypeScript）。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from support.export_pipeline_cases import check

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_grid_format_unit.mjs"


def test_mobile_grid_format_units() -> None:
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
    check(result.returncode == 0, f"node:test mobile_grid_format_unit passed:\n{result.stdout}\n{result.stderr}")
