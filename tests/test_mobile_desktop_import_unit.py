"""desktop-import 的 Node 单测（2026-11-26）：拖进文件夹的展开（嵌套、点开头、层数和文件数上限），没用上的文件怎么数、怎么说，
只选 GXRFX.BIN 的提示。驱动在 ``tests/support/mobile_desktop_import_unit.mjs``，不读照片。"""

from __future__ import annotations

from pathlib import Path

from support.node_test import run_node_ts_or_skip

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_desktop_import_unit.mjs"


def test_mobile_desktop_import_unit() -> None:
    result = run_node_ts_or_skip(REPO, (DRIVER,), timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "ℹ fail 0" in result.stdout or "# fail 0" in result.stdout, result.stdout
    assert "ℹ pass 13" in result.stdout or "# pass 13" in result.stdout, result.stdout
