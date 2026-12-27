"""会话异常重载面包屑纯函数的 Node 单元测试。"""

from __future__ import annotations

from pathlib import Path

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
UNIT = REPO / "tests" / "support" / "mobile_session_note_unit.mjs"


def test_mobile_session_note_unit() -> None:
    result = run_node_ts_or_skip(REPO, (UNIT,), timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "ℹ fail 0" in result.stdout or "# fail 0" in result.stdout, result.stdout
