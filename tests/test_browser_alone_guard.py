"""browser_alone 守门：委托给 scripts/lint_static_guards.py（规则 G001）。

mobile/dist 生产包已改为全测试只读（test_mobile_dev_guard 在临时副本中校验），
只有修改共享 mobile/dist 或引用 gxr-heavy.lock 的浏览器测试才必须标 browser_alone。
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT / "tests"
SUPPORT = TESTS / "support"


def _guards() -> Any:
    spec = importlib.util.spec_from_file_location("gxr_lint_static_guards", ROOT / "scripts" / "lint_static_guards.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_browser_tests_that_touch_shared_resources_run_alone() -> None:
    errors = _guards().check_g001(ROOT)
    assert not errors, "G001 静态守卫发现未标 browser_alone 的共享资源修改者：\n" + "\n".join(errors)


def test_browser_alone_is_only_used_next_to_browser_serial() -> None:
    texts = {p.name: p.read_text(encoding="utf-8") for p in TESTS.glob("test_*.py")}
    stray = [name for name, text in texts.items() if "mark.browser_alone" in text and "browser_serial" not in text]
    assert not stray, stray


def test_the_guard_sees_the_known_shared_users() -> None:
    guards = _guards()
    mutator_sample = (
        "import pytest\npytestmark = pytest.mark.browser_serial\n"
        "def test_bad():\n    dist = REPO / 'mobile' / 'dist'\n    (dist / 'bait.js').write_text('x')\n"
    )
    lock_sample = "import pytest\npytestmark = pytest.mark.browser_serial\nLOCK = '/tmp/gxr-heavy.lock'\n"
    readonly_sample = "import pytest\npytestmark = pytest.mark.browser_serial\nDIST = REPO / 'mobile' / 'dist'\n"
    assert guards.browser_shared_mutators(mutator_sample, "mut.py", SUPPORT)
    assert guards.browser_shared_mutators(lock_sample, "lock.py", SUPPORT)
    assert not guards.browser_shared_mutators(readonly_sample, "ro.py", SUPPORT)
