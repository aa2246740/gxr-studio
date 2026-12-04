"""UX #5「同上一张」纯资格判定、分组边界、裁剪排除与右键菜单坐标夹紧单元测试。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from support.export_pipeline_cases import check

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_same_as_prev_unit.mjs"


def test_mobile_same_as_prev_units() -> None:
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
    check(result.returncode == 0, f"node:test mobile_same_as_prev_unit passed:\n{result.stdout}\n{result.stderr}")
