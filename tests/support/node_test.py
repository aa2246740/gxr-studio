"""移动 Node TypeScript 单元测试的共用子进程启动辅助。"""

from __future__ import annotations

import shutil
import subprocess
from collections.abc import Sequence
from pathlib import Path

import pytest


def run_node_ts_test(
    node: str,
    cwd: Path,
    scripts: Sequence[Path],
    *,
    timeout: int = 60,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [node, "--experimental-strip-types", "--test", *(str(p) for p in scripts)],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
        timeout=timeout,
    )


def run_node_ts_or_skip(
    cwd: Path,
    scripts: Sequence[Path],
    *,
    timeout: int = 60,
) -> subprocess.CompletedProcess[str]:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is required")
    return run_node_ts_test(node, cwd, scripts, timeout=timeout)
