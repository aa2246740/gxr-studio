"""PR #271 回归测试：测试可信度、Python 3.12–3.14 兼容与 runner 安全清理的行为反例锁。

PR #271 全部 17 项改动的真实回归锁分布（逐项核对，无虚报）：
- 本文件 Python 单测直接锁住 10 项（gate/full 均运行）：
  S6-27, S6-23, S1a-139, S1a-86, S1b-140, S1b-10, S1b-93, S1a-16, S1b-85, S1b-124；
- 本文件经 Node 行为反例单测（tests/support/slop_pr3_helpers_unit.mjs）直接锁住 4 项（gate/full 均运行）：
  S2a-152, S2a-161, S2a-163, S2b-81（同时对该文件测 S2a-188 辅助的位移计算与 null 缺省分支）；
- 其余 3 项由各自真实浏览器回归用例行为断言直接锁住调用处（位于 FULL_ONLY_BROWSER_FILES，full 档或按 nodeid 指定运行）：
  S2a-168（tests/test_mobile_desktop_stage_browser.py::test_desktop_curves_delete_with_mouse 断言 dragBack offMark/backMark）、
  S2a-126（tests/test_mobile_crop_fill_browser.py::test_mobile_crop_fill_no_gpu_gesture_photo_swap 无 WebGPU 手势换图）、
  S2a-188（tests/test_mobile_editor_band_browser.py::test_mobile_editor_band_photo_rect_reachability_and_behaviour
  断言两视口实测 toolDeltas.crop > 1.0）。
"""

from __future__ import annotations

import importlib.util
import json
import re
import signal
import subprocess
import sys
import threading
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

import pytest

from support.node_test import run_node_ts_or_skip

ROOT = Path(__file__).resolve().parents[1]


def _load_script(name: str, rel: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_s6_27_quiet_speed_failure_not_masked_by_sibling_noisy_test(tmp_path: Path) -> None:
    """S6-27：同批重试中一条在安静环境下失败、一条在繁忙环境下失败，不得把安静那条一起改成 inconclusive 并返回 0。"""
    q = _load_script("run_tests_quiet_pr3_s627", "scripts/run_tests_quiet.py")
    work = tmp_path / "work"
    quiet_id = "tests/test_speed.py::test_quiet_fail"
    noisy_id = "tests/test_speed.py::test_noisy_fail"

    def quiet_probe(_limit: float) -> tuple[bool, str]:
        return True, "loadgate quiet"

    def launch(prefix: str, ids: list[str], _budget: float, _extra: tuple[str, ...]) -> int:
        slot = work / prefix
        slot.mkdir(parents=True, exist_ok=True)
        (slot / "ids.txt").write_text("\n".join(ids) + "\n", encoding="utf-8")
        quiet_before = {quiet_id: True, noisy_id: False}
        outcomes = {quiet_id: "speed", noisy_id: "speed"}
        (slot / "ids.outcomes.json").write_text(
            json.dumps(
                {
                    "outcomes": outcomes,
                    "quiet_before": quiet_before,
                    "last_seen": "loadgate busy",
                    "junit": {},
                    "quiet_waited_s": 0.0,
                }
            ),
            encoding="utf-8",
        )
        (slot / "junit.xml").write_text(
            '<testsuites><testsuite name="pytest" tests="2" failures="2" errors="0" skipped="0" time="2">'
            '<testcase classname="tests.test_speed" name="test_quiet_fail"><failure message="slow"/></testcase>'
            '<testcase classname="tests.test_speed" name="test_noisy_fail"><failure message="slow"/></testcase>'
            "</testsuite></testsuites>",
            encoding="utf-8",
        )
        return 1

    gate = q.QuietGate(quiet_probe, quiet_probe, budget=6.0, poll=1.0)
    code = q.run_exclusive(gate, work, [quiet_id, noisy_id], launch, lambda _s: True, lambda: None)
    assert code == 1, "已确认安静的用例仍失败时，整阶段必须返回失败而非 0"
    tree = ET.parse(work / "exclusive-retry" / "junit.xml")
    cases = {c.attrib["name"]: c for c in tree.iter("testcase")}
    assert cases["test_quiet_fail"].find("failure") is not None, "安静失败的用例必须保留 failure"
    assert cases["test_quiet_fail"].find("skipped") is None
    assert cases["test_noisy_fail"].find("skipped") is not None, "繁忙失败的用例可标记为 inconclusive skipped"


def test_s6_27_nonzero_crash_exit_code_is_never_turned_into_zero(tmp_path: Path) -> None:
    """S6-27：重试进程以非 1 异常退出（如 2 / 崩溃）时，即使机器繁忙也不得返回 0。"""
    q = _load_script("run_tests_quiet_pr3_s627_code2", "scripts/run_tests_quiet.py")
    work = tmp_path / "work"
    nodeid = "tests/test_speed.py::test_budget"

    def busy(_limit: float) -> tuple[bool, str]:
        return False, "loadgate busy"

    def launch(prefix: str, ids: list[str], _budget: float, _extra: tuple[str, ...]) -> int:
        slot = work / prefix
        slot.mkdir(parents=True, exist_ok=True)
        (slot / "ids.txt").write_text("\n".join(ids) + "\n", encoding="utf-8")
        (slot / "ids.outcomes.json").write_text(
            json.dumps(
                {
                    "outcomes": {nodeid: "speed"},
                    "quiet_before": {nodeid: False},
                    "last_seen": "loadgate busy",
                    "junit": {},
                    "quiet_waited_s": 0.0,
                }
            ),
            encoding="utf-8",
        )
        (slot / "junit.xml").write_text(
            '<testsuites><testsuite name="pytest" tests="1" failures="1" errors="0" skipped="0" time="1">'
            '<testcase classname="tests.test_speed" name="test_budget"><failure message="slow"/></testcase>'
            "</testsuite></testsuites>",
            encoding="utf-8",
        )
        return 1 if prefix == "exclusive" else 2

    gate = q.QuietGate(busy, busy, budget=6.0, poll=1.0)
    code = q.run_exclusive(gate, work, [nodeid], launch, lambda _s: True, lambda: None)
    assert code == 2, f"非正常退出码 2 不得被吞成 0，实际={code}"


def test_s6_23_reap_does_not_signal_already_reaped_pid_or_pgid(monkeypatch: pytest.MonkeyPatch) -> None:
    """S6-23：已被 poll 回收的历史子进程不得被 _reap 直接发 TERM 或盲目 killpg，活跃子进程照常清理。"""
    rt = _load_script("run_tests_pr3_s623", "scripts/run_tests.py")

    class FakeProc:
        def __init__(self, pid: int, exited: bool) -> None:
            self.pid = pid
            self._exited = exited

        def poll(self) -> int | None:
            return 0 if self._exited else None

        def wait(self, timeout: float | None = None) -> int:
            self._exited = True
            return 0

    reaped = rt.Running("reaped", FakeProc(40001, exited=True), 40001)
    live = rt.Running("live", FakeProc(40002, exited=False), 40002)
    killed: list[tuple[int, int]] = []
    killed_pg: list[tuple[int, int]] = []

    monkeypatch.setattr(rt, "_children", [reaped, live])
    monkeypatch.setattr(rt, "_GRACE_S", 0.01)
    monkeypatch.setattr(
        rt,
        "_ps_table",
        lambda: {
            40001: (1, "S", "unrelated_daemon"),
            40002: (1, "S", "python3"),
            40003: (1, "S", "node"),
        },
    )
    monkeypatch.setattr(
        rt,
        "_comm",
        lambda pid: {40001: "unrelated_daemon", 40002: "python3", 40003: "node"}.get(pid),
    )
    monkeypatch.setattr(rt, "_kill", lambda pid, sig: killed.append((pid, sig)))
    monkeypatch.setattr(rt, "_killpg", lambda pgid, sig: killed_pg.append((pgid, sig)))
    monkeypatch.setattr(rt.os, "getpgid", lambda pid: 40001 if pid == 40003 else pid)

    rt._reap()
    assert all(pid != 40001 for pid, _ in killed), f"已回收 PID 40001 不得收到任何信号: {killed}"
    assert all(pgid != 40001 for pgid, _ in killed_pg), f"已回收 PGID 40001 不得被盲目 killpg: {killed_pg}"
    assert (40002, signal.SIGTERM) in killed or (40002, signal.SIGTERM) in killed_pg
    assert (40003, signal.SIGTERM) in killed, f"已回收进程组内受控存活后代 40003 仍应被单独清理: {killed}"


def test_s1a_139_edit_fuzz_run_all_rejects_empty_photos(tmp_path: Path) -> None:
    """S1a-139：photos 为空时 run_all 应立即报错，而不是阻塞在空 Queue.get()。"""
    import test_edit_fuzz

    with pytest.raises(AssertionError):
        test_edit_fuzz.run_all(tmp_path, {"port": 1, "token": "t", "photos": []}, 0, 1, 1, 1)


def test_s1a_86_run_rust_batch_verifies_requested_identities(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """S1a-86：run_rust_batch 必须核对返回的 (px, cp) 身份与请求逐项一致，防止重复码点顶替漏测字符。"""
    from support import ink_text_cases

    def fake_run_json(cmd: list[str], **_kw: Any) -> tuple[int, dict[str, Any]]:
        out_bin = Path(cmd[cmd.index("--out-bin") + 1])
        out_bin.write_bytes(b"\xff\xff")
        # 请求了 ('A', 'B')，但返回了两次 ('A')
        return 0, {"items": [[12, ord("A"), 1, 1, 0, 0, 1], [12, ord("A"), 1, 1, 0, 0, 1]]}

    monkeypatch.setattr(ink_text_cases, "run_json", fake_run_json)
    with pytest.raises(AssertionError):
        ink_text_cases.run_rust_batch(tmp_path / "f.ttf", [12], ("A", "B"), tmp_path, tag="dup")


def test_s1b_140_ux_build_fixture_propagates_non_skip_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """S1b-140：四个 UX 浏览器测试的 _build_fixture 只应捕获 pytest.skip.Exception，不得用 BaseException 吞掉真实异常。"""
    import test_g250
    import test_mobile_ux_dock_fullscreen_browser as m1
    import test_mobile_ux_frame_entry_browser as m2
    import test_mobile_ux_same_as_prev_browser as m3
    import test_mobile_ux_undo_compare_browser as m4

    def boom(_gen: int) -> Any:
        raise RuntimeError("real bug must not be swallowed")

    monkeypatch.setattr(test_g250, "_need_g185_or_g250", boom)
    for idx, mod in enumerate((m1, m2, m3, m4)):
        sub = tmp_path / f"m{idx}"
        sub.mkdir()
        with pytest.raises(RuntimeError, match="real bug must not be swallowed"):
            mod._build_fixture(sub)


def test_s1b_10_rlock_probe_works_without_locked_method() -> None:
    """S1b-10：halfframe 锁外检查辅助在缺少 RLock.locked()（Python 3.12/3.13）时同样准确。"""
    import test_halfframe_p0_store as mod

    assert hasattr(mod, "_is_rlock_held"), "缺少兼容 3.12/3.13 的 _is_rlock_held 辅助"
    real = threading.RLock()

    class LegacyRLock:
        def acquire(self, blocking: bool = True) -> bool:
            return real.acquire(blocking=blocking)

        def release(self) -> None:
            real.release()

    legacy = LegacyRLock()
    assert not hasattr(legacy, "locked")
    assert mod._is_rlock_held(legacy) is False
    real.acquire()
    try:
        assert mod._is_rlock_held(legacy) is True
    finally:
        real.release()
    assert mod._is_rlock_held(legacy) is False


def test_s1b_93_halfframe_run_driver_redacts_photo_stems_on_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """S1b-93：半格导出驱动失败时，pytest.fail 不得把含照片文件名的整份报告原文暴露出去。"""
    import test_mobile_halfframe_export_browser as mod

    def fake_drive(_driver: Path, manifest_path: Path, _tmp: Path, _extra: str, *, timeout: int = 600) -> Any:
        man = json.loads(manifest_path.read_text(encoding="utf-8"))
        Path(man["out"]).write_text(
            json.dumps(
                {
                    "error": "timeout near /Users/alice/R8053111.JPG",
                    "singles": {"files": [{"files": [{"name": "R8053111_gxr_half.jpg"}]}]},
                }
            ),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(["node"], 1, stdout="", stderr="")

    monkeypatch.setattr(mod, "_drive", fake_drive)
    with pytest.raises(pytest.fail.Exception) as exc:
        mod._run_driver(tmp_path, {"mode": "modes"})
    msg = str(exc.value)
    assert "R8053111" not in msg, f"失败输出泄露了真实照片主名: {msg}"
    assert "/Users/alice" not in msg, f"失败输出泄露了本机路径: {msg}"


def test_s1a_16_zstd_missing_skips_on_py313_fails_on_py314_and_keeps_other_cases(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """S1a-16：缺 compression.zstd 时，Python 3.12/3.13 仅跳过 *_zstd 且非 zstd 照常跑，3.14+ 必须失败。"""
    import test_a1a_review_r3 as mod

    monkeypatch.setattr(mod, "_has_zstd", lambda: False)
    monkeypatch.setattr(mod.sys, "version_info", (3, 13, 7, "final", 0))
    # 非 zstd 用例在 3.13 缺 zstd 时必须照常运行且通过
    ok_dir = tmp_path / "ok"
    ok_dir.mkdir()
    mod.test_r3_every_segment_and_trailing_byte_is_checked(ok_dir, "tar_with_trailing_bytes")
    with pytest.raises(pytest.skip.Exception):
        mod.test_r3_every_segment_and_trailing_byte_is_checked(ok_dir, "tar_then_stream_zstd")

    monkeypatch.setattr(mod.sys, "version_info", (3, 14, 0, "final", 0))
    with pytest.raises(pytest.fail.Exception):
        mod.test_r3_every_segment_and_trailing_byte_is_checked(ok_dir, "tar_then_stream_zstd")


def test_s1b_85_dev_guard_token_unique_and_cleanup_only_removes_owned_symlinks(tmp_path: Path) -> None:
    """S1b-85：dev-guard 使用唯一 token，清理只删自己创建且目标未变的符号链接，不碰既有 guard.* 或无关目标。"""
    import test_mobile_dev_guard as mod

    tok1, tok2 = mod._report_token(), mod._report_token()
    assert tok1 != tok2 and tok1 != "guard"
    assert re.fullmatch(r"[A-Za-z0-9_-]+", tok1)

    existing_regular = tmp_path / "guard.json"
    existing_regular.write_text("keep-me", encoding="utf-8")
    expected = tmp_path / "expected.json"
    other = tmp_path / "other.json"
    expected.write_text("a", encoding="utf-8")
    other.write_text("b", encoding="utf-8")

    owned_link = tmp_path / f"{tok1}.json"
    owned_link.symlink_to(expected)
    repointed_link = tmp_path / f"{tok2}.json"
    repointed_link.symlink_to(other)

    mod._cleanup_created_links([(existing_regular, expected), (owned_link, expected), (repointed_link, expected)])
    assert not owned_link.exists() and not owned_link.is_symlink()
    assert existing_regular.read_text(encoding="utf-8") == "keep-me"
    assert repointed_link.is_symlink() and repointed_link.readlink() == other


def test_s1b_124_group_parity_table_uses_role_keys_without_photo_stems() -> None:
    """S1b-124：分组对拍摘要表与 stdout 序列化绝不包含真实 R+数字 照片主名。"""
    import test_mobile_ui_group_parity_browser as mod

    targets = ["R8053111", "R8053112", "R8053113"]
    table = mod._parity_table(
        targets,
        [
            {"id": "R8053111", "status": "applied", "applied": ["exposure"], "skipped": []},
            {"id": "R8053112", "status": "partial", "applied": ["exposure"], "skipped": ["recipe"]},
            {"id": "R8053113", "status": "partial", "applied": ["exposure"], "skipped": ["recipe"]},
        ],
        [{"id": t, "status": "restored"} for t in targets],
        [{"id": t, "status": "restored"} for t in targets],
        {"pasteLines": ["已套用到 3 张"]},
        ["exposure"],
    )
    dumped = json.dumps(table, ensure_ascii=False)
    for stem in targets:
        assert stem not in dumped
    assert set(table["targets"]) == {"target_1_same_unit_raw_jpg", "target_2_jpg_only", "target_3_other_unit"}


def test_s2_browser_driver_helpers_behavioral_counterexamples() -> None:
    """S2a-152/161/163/188 与 S2b-81：移动端浏览器驱动辅助的行为反例（Node 单测）。"""
    script = ROOT / "tests" / "support" / "slop_pr3_helpers_unit.mjs"
    proc = run_node_ts_or_skip(ROOT, [script])
    assert proc.returncode == 0, proc.stdout + proc.stderr
