"""scripts/run_tests_quiet.py 的进程内部分（安静门、JUnit 计数）、tests/support/speed.py，以及「速度预算必须标 exclusive」的守卫。

和 tests/test_run_tests.py 分开放，是因为那个文件加上这些会超过 scripts/large_files.py 的 800 行上限。
"""

from __future__ import annotations

import importlib.util
import os
import signal
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from functools import cache
from pathlib import Path
from typing import Any

import pytest

from test_run_tests import scratch as scratch  # 夹具

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "scripts" / "run_tests.py"


def _quiet_module() -> object:

    sys.path.insert(0, str(RUNNER.parent))
    spec = importlib.util.spec_from_file_location("gxr_run_tests_quiet_mod", RUNNER.parent / "run_tests_quiet.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_quiet_gate_counts_checks_and_shares_one_budget(capsys: pytest.CaptureFixture[str]) -> None:
    """假时钟、假负载：安静前问了几次、预算用完后每次只问一次、loadgate 出错改用回退、load1 回退的门槛。"""
    q: Any = _quiet_module()
    now = [0.0]
    loads = iter([9.0, 8.0, 3.0])
    fallback = q.loadavg_probe(lambda: (next(loads), 0.0, 0.0), ncpu=10)

    def nap(seconds: float) -> bool:
        now[0] += seconds
        return True

    gate = q.QuietGate(None, fallback, budget=100.0, poll=10.0)
    assert gate.wait("phase", nap, clock=lambda: now[0]) is True
    out = capsys.readouterr().out
    assert "等机器安静（phase）：等了 20 秒，问了 3 次，安静了，公开回退 load1=3.00，要 < 5" in out
    assert gate.remaining == 80.0
    busy = q.QuietGate(lambda _limit: (False, "loadgate busy"), fallback, budget=25.0, poll=10.0)
    busy.wait("a", nap, clock=lambda: now[0])
    busy.wait("b", nap, clock=lambda: now[0])
    out = capsys.readouterr().out
    assert "机器一直没安静下来（a）：等了 20 秒，问了 3 次，最后一次 loadgate busy" in out
    assert "机器一直没安静下来（b）：等了 0 秒，问了 1 次" in out and busy.remaining == 5.0  # 剩下不够再等一轮

    def broken(_limit: float) -> tuple[bool, str]:
        raise OSError("iostat missing")

    fixed = q.QuietGate(broken, lambda _limit: (True, "fallback ok"), budget=5.0, poll=1.0)
    assert fixed.wait("c", nap, clock=lambda: now[0]) is True and fixed.primary is None
    assert "fallback ok" in capsys.readouterr().out
    stopped = q.QuietGate(None, lambda _limit: (False, "busy"), budget=100.0, poll=1.0)
    assert stopped.wait("d", lambda _s: False, clock=lambda: now[0]) is False


def test_speed_budgets_report_functional_failures_first() -> None:
    from support.speed import SpeedBudgetExceeded, assert_fast, speed_budgets

    assert getattr(SpeedBudgetExceeded, "gxr_speed_budget", False) is True and issubclass(SpeedBudgetExceeded, AssertionError)
    assert_fast(0.5, 1.0, "fast enough")
    with pytest.raises(SpeedBudgetExceeded, match="要 < 1000"):
        assert_fast(7194, 1000, "visibleMs")
    with pytest.raises(SpeedBudgetExceeded, match="没有在等待窗口内出现"), speed_budgets() as speed:
        speed.below(None, 1000, "visibleMs")
    with pytest.raises(SpeedBudgetExceeded):
        assert_fast(float("nan"), 1000, "nan never passes")
    with pytest.raises(AssertionError) as caught, speed_budgets() as speed:
        speed.at_least(0.4, 1.5, "直方图每秒次数")
        raise AssertionError("box did not move")
    assert type(caught.value) is AssertionError and "直方图每秒次数" in "".join(caught.value.__notes__)
    with speed_budgets() as speed:
        speed.at_most(100, 100, "median")
        speed.at_least(2, 2, "rate")


def test_drop_junit_cases_keeps_the_suite_totals_consistent(tmp_path: Path) -> None:
    q: Any = _quiet_module()
    path = tmp_path / "junit.xml"
    path.write_text(
        '<testsuites><testsuite name="pytest" tests="3" failures="1" errors="0" skipped="0" time="1">'
        '<testcase classname="tests.test_viewer_browser" name="test_slow[a b]"><failure message="x"/></testcase>'
        '<testcase classname="tests.test_viewer_browser" name="test_other"/>'
        '<testcase classname="tests.test_lut.TestCase" name="test_slow[a b]"/>'
        "</testsuite></testsuites>",
        encoding="utf-8",
    )
    original = path.read_text(encoding="utf-8")
    assert q.drop_junit_cases(path, ["tests/test_viewer_browser.py::test_slow[a b]"], {}) == 1
    suite = ET.parse(path).getroot().find("testsuite")
    assert suite is not None and suite.attrib["tests"] == "2" and suite.attrib["failures"] == "0"
    assert [case.attrib["name"] for case in suite.iter("testcase")] == ["test_other", "test_slow[a b]"]
    # 子进程记下的贡献优先：一个元素装着 subtest 和主 call 两个失败报告时扣 2（Sol r1 P2）
    path.write_text(original.replace('tests="3" failures="1"', 'tests="4" failures="2"'), encoding="utf-8")
    counts = {"tests/test_viewer_browser.py::test_slow[a b]": {"tests": 2, "failures": 2, "errors": 0, "skipped": 0}}
    assert q.drop_junit_cases(path, ["tests/test_viewer_browser.py::test_slow[a b]"], counts) == 1
    suite = ET.parse(path).getroot().find("testsuite")
    assert suite is not None and (suite.attrib["tests"], suite.attrib["failures"]) == ("2", "0")


@cache
def _guards_module() -> Any:
    spec = importlib.util.spec_from_file_location("gxr_lint_static_guards_mod", ROOT / "scripts" / "lint_static_guards.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def speed_guard_problems(source: str, filename: str = "<src>") -> tuple[int, list[str]]:
    """委托给静态左移脚本 scripts/lint_static_guards.py（规则 G005）。"""
    users, issues = _guards_module().speed_guard_problems(source, filename)
    return int(users), list(issues)


def test_every_speed_budget_runs_in_the_exclusive_phase() -> None:
    """速度预算只在 exclusive 阶段量（安静门和安静重试只在那里）。新加的速度断言忘了标 exclusive、或者写成裸计时，就在这里失败。"""
    users, problems = 0, []
    for path in sorted((ROOT / "tests").glob("test_*.py")):
        if path.name == Path(__file__).name:
            continue  # 这里只测助手本身，不量时间
        found, issues = speed_guard_problems(path.read_text(encoding="utf-8"), path.name)
        users += found
        problems += issues
    assert users >= 9 and not problems, (users, problems)


# Sol r1 P3：原来的检查放过的三种写法（不标 exclusive），各自要被抓到；标上以后不再报。
_BARE = "import time\n\ndef test_bare():\n    started = time.perf_counter()\n    assert time.perf_counter() - started < 3.0\n"
_BARE_DERIVED = "from time import time as now\n\ndef test_derived():\n    t = now()\n    dt = now() - t\n    assert dt < 15\n"
_ALIAS = "from support.speed import assert_fast as fast\n\n{mark}def test_alias():\n    fast(2, 1, 'latency')\n"
_METHOD = (
    "from support.speed import assert_fast\n\nclass TestSpeed:\n    {mark}def test_method(self):\n        self._check()\n\n"
    "    def _check(self):\n        assert_fast(2, 1, 'latency')\n"
)
_ASYNC = "import support.speed as sp\n\n{mark}async def test_async():\n    sp.assert_fast(2, 1, 'latency')\n"
_MARK = "@pytest.mark.exclusive\n"


@pytest.mark.parametrize(
    "source", [_BARE, _BARE_DERIVED, _BARE.replace("def test_bare", _MARK + "def test_bare")], ids=["bare", "derived", "bare-even-if-marked"]
)
def test_the_guard_rejects_bare_timing_asserts(source: str) -> None:
    _users, problems = speed_guard_problems(source)
    assert problems and "裸计时断言" in problems[0], problems


@pytest.mark.parametrize("template", [_ALIAS, _METHOD, _ASYNC], ids=["helper-alias", "class-method", "async-module-alias"])
def test_the_guard_follows_aliases_methods_and_async_tests(template: str) -> None:
    clock_reference = "import time\n\ndef test_ctime(stat):\n    assert abs(stat.st_ctime_ns - time.time_ns()) < 10_000_000_000\n"
    assert speed_guard_problems(clock_reference) == (0, [])  # 拿时钟当参照，不是耗时
    indent = "    " if "class TestSpeed" in template else ""
    users, problems = speed_guard_problems(template.format(mark=""))
    assert users == 1 and len(problems) == 1 and "没标 exclusive" in problems[0], problems
    users, problems = speed_guard_problems(template.format(mark=_MARK.replace("\n", "\n" + indent)))
    assert users == 1 and not problems, problems
    class_marked = "import pytest\n\npytestmark = pytest.mark.exclusive\n" + template.format(mark="")
    assert speed_guard_problems(class_marked) == (1, [])


@pytest.mark.parametrize(
    ("budget", "cost", "tests"),
    [(600.0, 5.0, 10), (600.0, 5.1, 10), (5.0, 5.25, 0)],
    ids=["r1-5s-samples", "r2-5.1s-samples", "r2-5s-budget-5.25s-probe"],
)
def test_sampling_time_counts_against_the_whole_wait_budget(capsys: pytest.CaptureFixture[str], budget: float, cost: float, tests: int) -> None:
    """Sol r1/r2 P2：每 10 秒问一次、一直不安静，每次探针调用耗 cost 秒（loadgate 的 5 秒窗口加上 vm_stat、sysctl 的开销），
    阶段前 + tests 个 exclusive 用例 + 重试前。父进程、子进程、重试前共用一份预算。

    r1 时每个用例前还各采一次（655 秒）；r2 时窗口钉在 5 秒但整次调用没有期限（600.1 秒、5.25 秒）。
    现在每次探针调用的期限是剩下的预算，超时就按不安静算（真探针在子进程里，连进程组收掉），合计不超过预算。
    """
    q: Any = _quiet_module()
    now = [0.0]

    def busy(limit: float) -> tuple[bool, str] | None:
        if cost > limit:  # 期限到了：真探针的子进程在这里被杀掉
            now[0] += max(0.0, limit)
            return None
        now[0] += cost
        return False, f"busy at {now[0]:.1f}"

    def nap(seconds: float) -> bool:
        now[0] += seconds
        return True

    parent = q.QuietGate(busy, busy, budget=budget, poll=10.0)
    parent.wait("exclusive 阶段开始前", nap, clock=lambda: now[0])
    child = q.QuietGate(busy, busy, budget=parent.remaining, poll=10.0)  # 父进程把剩下的交给子进程
    for index in range(tests):
        child.wait(f"exclusive 用例之前：case {index}", nap, clock=lambda: now[0])
    used_by_child = parent.remaining - child.remaining  # 子进程写进结果文件，父进程扣掉
    parent.remaining -= used_by_child
    parent.wait("速度预算重试之前", nap, clock=lambda: now[0])
    out = capsys.readouterr().out
    assert now[0] <= budget, (now[0], out)
    assert out.count("不再采样") == tests + 1, out


def test_a_probe_without_seconds_is_stopped_at_the_deadline(tmp_path: Path) -> None:
    """Sol r2 P2：不收 seconds 的 loadgate 函数也有期限。探针挂住 30 秒，期限 3 秒：期限一到就回来，子进程已经收掉。"""
    q: Any = _quiet_module()
    pidfile = tmp_path / "probe.pid"
    gate_file = tmp_path / "slow_gate.py"
    gate_file.write_text(
        "import os, time\n\n"
        "def quiet_for_timing():\n"
        f"    tmp = {str(pidfile)!r} + '.tmp'\n"
        "    with open(tmp, 'w') as fh:\n"
        "        fh.write(str(os.getpid()))\n"
        f"    os.replace(tmp, {str(pidfile)!r})\n"
        "    time.sleep(30)\n"
        "    return True, {}\n",
        encoding="utf-8",
    )
    probe = q.gate_probe(q.load_gate(str(gate_file)))
    assert probe(3.0) is None  # 正常跑完会返回 (True, …)；None 只能是期限到了
    pid = int(pidfile.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)  # 子进程连进程组已经杀掉、回收


_HANGING_GATE = """import os, subprocess, time

def workers():
    return 1, {'fake': True}

def quiet_for_timing():
    count = os.environ['PROBE_READY'] + '.calls'
    calls = (int(open(count).read()) if os.path.exists(count) else 0) + 1
    open(count, 'w').write(str(calls))
    if calls <= int(os.environ['HANG_AFTER']):
        return True, {'idle_cores': 9.0}
    kid = subprocess.Popen(['/bin/sleep', '30'])
    ready = os.environ['PROBE_READY']
    with open(ready + '.tmp', 'w') as handle:
        handle.write(f'{os.getpid()} {kid.pid} {os.getppid()}')
    os.replace(ready + '.tmp', ready)
    time.sleep(30)
    return True, {}
"""


@pytest.mark.skipif(os.environ.get("GXR_RUN_TESTS_INNER") == "1", reason="inner runner")
@pytest.mark.parametrize(("signum", "expected"), [(signal.SIGINT, 130), (signal.SIGTERM, 143)], ids=["SIGINT", "SIGTERM"])
@pytest.mark.parametrize("hang_after", [0, 1], ids=["parent-phase", "exclusive-child"])
def test_a_signal_during_a_hanging_probe_exits_at_once_and_leaves_no_process(
    tmp_path: Path,
    scratch: Path,  # noqa: F811
    signum: int,
    expected: int,
    hang_after: int,
) -> None:
    """Sol r3 / r4 P2：探针挂 30 秒（不收 seconds，还另起一个同进程组的 sleep 孙进程），预算 600 秒，这时给 runner 发 SIGINT / SIGTERM。

    parent-phase：exclusive 阶段开始前父进程自己的探针挂住（r3）。exclusive-child：第一次问安静了，exclusive 子进程在用例之前的探针挂住（r4：
    原来 _reap 要等僵尸的 lockf 等满 1 秒 grace，约 1.3–1.4 秒才退出）。两种都要 1 秒内退出 130 / 143，记下的进程（探针、孙进程、
    调探针的进程）都不在了，exclusive 测试体没有开始。"""
    from test_run_tests import _alive, _base_opts, _hits, _rcfile, _runner_env, _stop_pid, _write_tree

    tree = scratch / "tree"
    _write_tree(tree)
    _rcfile(tmp_path / "coveragerc")
    env = _runner_env(tmp_path, _base_opts(tree, tmp_path / "junit.xml"), workers=1)
    gate = tmp_path / "hanging_gate.py"
    gate.write_text(_HANGING_GATE, encoding="utf-8")
    ready = tmp_path / "probe.ready"
    env.update({"GXR_LOADGATE": str(gate), "GXR_QUIET_MAX_WAIT_S": "600", "PROBE_READY": str(ready), "HANG_AFTER": str(hang_after)})
    proc = subprocess.Popen([sys.executable, "-I", str(RUNNER)], cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    pids: list[int] = []
    try:
        deadline = time.monotonic() + 60
        while not ready.is_file() and proc.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        assert ready.is_file(), proc.stdout.read() if proc.poll() is not None and proc.stdout else "探针没有起来"
        pids = [int(pid) for pid in ready.read_text(encoding="utf-8").split()]
        proc.send_signal(signum)
        out, _err = proc.communicate(timeout=1.0)  # 1 秒内退出；慢了这里抛 TimeoutExpired
        assert proc.returncode == expected, out
        gone = time.monotonic() + 1.0
        while any(_alive(pid) for pid in pids) and time.monotonic() < gone:  # 孙进程交给 launchd 回收要一点时间
            time.sleep(0.05)
        assert not any(_alive(pid) for pid in pids), (pids, out)
        assert "exclusive" not in _hits(tmp_path)
        if hang_after:
            assert "[exclusive] 等机器安静（exclusive 阶段开始前）" not in out and "等机器安静（exclusive 阶段开始前）" in out
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
        for pid in pids:
            _stop_pid(pid)


def test_call_with_deadline_stops_and_reaps_the_probe_group_when_told_to(tmp_path: Path) -> None:
    """停止状态变真以后（≤ 0.2 秒一看），探针和它的孙进程马上被杀掉回收，抛 ProbeStopped，不等 30 秒的探针也不等期限。"""
    from test_run_tests import _alive

    q: Any = _quiet_module()
    ready = tmp_path / "pids"
    script = (
        "import os, subprocess, sys, time\n"
        "kid = subprocess.Popen(['/bin/sleep', '30'])\n"
        f"open({str(ready)!r}, 'w').write(f'{{os.getpid()}} {{kid.pid}}')\n"
        "time.sleep(30)\n"
    )
    asked = []

    def stopped() -> bool:
        asked.append(1)
        return ready.is_file() and len(asked) > 3

    with pytest.raises(q.ProbeStopped):
        q.call_with_deadline([sys.executable, "-I", "-c", script], 600.0, stopped)
    pids = [int(pid) for pid in ready.read_text(encoding="utf-8").split()]
    gone = time.monotonic() + 1.0
    while any(_alive(pid) for pid in pids) and time.monotonic() < gone:
        time.sleep(0.05)
    assert not any(_alive(pid) for pid in pids), pids


def test_noisy_speed_failure_is_marked_inconclusive_when_host_stays_busy(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """P2-10：机器经真实采样确认始终不安静且仅速度预算失败（无功能失败）时，判为 inconclusive 不判失败，JUnit 同步转为 skipped。"""
    q: Any = _quiet_module()
    work = tmp_path / "work"
    nodeid = "tests/test_speed.py::test_budget"
    calls: list[str] = []
    probes = 0

    def busy(_limit: float) -> tuple[bool, str]:
        nonlocal probes
        probes += 1
        return False, "loadgate busy idle_cores=1.0"

    def launch(prefix: str, ids: list[str], _budget: float, _extra: tuple[str, ...]) -> int:
        calls.append(prefix)
        slot = work / prefix
        slot.mkdir(parents=True, exist_ok=True)
        (slot / "ids.txt").write_text("\n".join(ids) + "\n", encoding="utf-8")
        (slot / "ids.outcomes.json").write_text(
            '{"outcomes": {"'
            + nodeid
            + '": "speed"}, "quiet_before": {"'
            + nodeid
            + '": false}, "last_seen": "loadgate busy", "junit": {}, "quiet_waited_s": 0.0}',
            encoding="utf-8",
        )
        (slot / "junit.xml").write_text(
            '<testsuites><testsuite name="pytest" tests="1" failures="1" errors="0" skipped="0" time="1">'
            '<testcase classname="tests.test_speed" name="test_budget"><failure message="slow"/></testcase>'
            "</testsuite></testsuites>",
            encoding="utf-8",
        )
        return 1

    gate = q.QuietGate(busy, busy, budget=6.0, poll=1.0)
    code = q.run_exclusive(gate, work, [nodeid], launch, lambda _s: True, lambda: None)
    out = capsys.readouterr().out
    assert probes >= 2, probes
    assert code == 0, out
    assert calls == ["exclusive", "exclusive-retry"]
    assert "速度预算不确定（inconclusive）" in out
    retry_suite = ET.parse(work / "exclusive-retry" / "junit.xml").getroot().find("testsuite")
    assert retry_suite is not None
    assert (retry_suite.attrib["failures"], retry_suite.attrib["skipped"]) == ("0", "1")
    skipped = retry_suite.find("testcase/skipped")
    assert skipped is not None and skipped.attrib.get("type") == "inconclusive"


def test_quiet_speed_failure_on_retry_still_fails(tmp_path: Path) -> None:
    """P2-10 反向护栏：机器安静了但重试仍速度超限（或从未采样），必须继续判失败（绝不误判为不确定）。"""
    q: Any = _quiet_module()
    work = tmp_path / "work"
    nodeid = "tests/test_speed.py::test_budget"
    checks = iter([(False, "busy"), (True, "quiet")])
    probes = 0

    def probe(_limit: float) -> tuple[bool, str]:
        nonlocal probes
        probes += 1
        return next(checks, (True, "quiet"))

    def launch(prefix: str, ids: list[str], _budget: float, _extra: tuple[str, ...]) -> int:
        slot = work / prefix
        slot.mkdir(parents=True, exist_ok=True)
        (slot / "ids.txt").write_text("\n".join(ids) + "\n", encoding="utf-8")
        quiet_flag = "true" if prefix == "exclusive-retry" else "false"
        (slot / "ids.outcomes.json").write_text(
            '{"outcomes": {"'
            + nodeid
            + '": "speed"}, "quiet_before": {"'
            + nodeid
            + '": '
            + quiet_flag
            + '}, "last_seen": "quiet", "junit": {}, "quiet_waited_s": 0.0}',
            encoding="utf-8",
        )
        (slot / "junit.xml").write_text(
            '<testsuites><testsuite name="pytest" tests="1" failures="1" errors="0" skipped="0" time="1">'
            '<testcase classname="tests.test_speed" name="test_budget"><failure message="slow"/></testcase>'
            "</testsuite></testsuites>",
            encoding="utf-8",
        )
        return 1

    gate = q.QuietGate(probe, probe, budget=10.0, poll=0.05)
    assert q.run_exclusive(gate, work, [nodeid], launch, lambda _s: True, lambda: None) == 1
    assert probes >= 2, probes

    # budget=0 从未采样时，不得因未采样误判为 inconclusive
    no_sample_work = tmp_path / "work-zero"
    zero_gate = q.QuietGate(probe, probe, budget=0.0, poll=0.05)
    assert (
        q.run_exclusive(
            zero_gate,
            no_sample_work,
            [nodeid],
            lambda p, ids, _b, _e: _write_zero_slot(no_sample_work, p, ids, nodeid),
            lambda _s: True,
            lambda: None,
        )
        == 1
    )


def _write_zero_slot(work: Path, prefix: str, ids: list[str], nodeid: str) -> int:
    slot = work / prefix
    slot.mkdir(parents=True, exist_ok=True)
    (slot / "ids.txt").write_text("\n".join(ids) + "\n", encoding="utf-8")
    (slot / "ids.outcomes.json").write_text(
        '{"outcomes": {"' + nodeid + '": "speed"}, "quiet_before": {}, "last_seen": "", "junit": {}, "quiet_waited_s": 0.0}',
        encoding="utf-8",
    )
    (slot / "junit.xml").write_text(
        '<testsuites><testsuite name="pytest" tests="1" failures="1" errors="0" skipped="0" time="1">'
        '<testcase classname="tests.test_speed" name="test_budget"><failure message="slow"/></testcase>'
        "</testsuite></testsuites>",
        encoding="utf-8",
    )
    return 1


@pytest.mark.parametrize(
    "source",
    [
        "def test_nested():\n    try: pass\n    except ValueError:\n        import time as t\n        assert t.time() - t.time() < 1\n",
        "def test_case(value):\n    match value:\n        case 1:\n            from time import time as now\n"
        "            assert now() - now() < 1\n",
        "import ｔｉｍｅ as t\ndef test_clock():\n    assert t.monotonic() - t.monotonic() < 1\n",
    ],
)
def test_speed_guard_keeps_nested_and_normalized_timer_imports(source: str) -> None:
    users, issues = speed_guard_problems(source)
    assert users == 0
    assert len(issues) == 1 and "裸计时断言" in issues[0]


def test_speed_guard_keeps_normalized_helper_names() -> None:
    users, issues = speed_guard_problems("def test_budget():\n    ａｓｓｅｒｔ_fast(1, 2, 'budget')\n")
    assert users == 1
    assert len(issues) == 1 and "没标 exclusive" in issues[0]
