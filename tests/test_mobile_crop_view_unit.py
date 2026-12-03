"""裁剪页视图（2026-12-03 变体 A：框居中尽量大，移动照片）的纯数学：mobile/src/lib/crop_view.ts 的 node:test 单元测试。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_crop_view_unit.mjs"


def test_mobile_crop_view_unit() -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is required")
    result = subprocess.run(
        [node, "--experimental-strip-types", "--test", str(UNIT)],
        cwd=REPO,
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )
    if result.returncode != 0 or ("ℹ fail 0" not in result.stdout and "# fail 0" not in result.stdout):
        pytest.fail("node:test crop view units failed; run tests/support/mobile_crop_view_unit.mjs with node --test", pytrace=False)
