"""验证基础设施单测：smoke.py、verify_live.py 与 run_tests_plan.exclusive_lock_cmd（全离线）。"""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import check_mobile_dist  # noqa: E402
import run_static_checks  # noqa: E402
import run_tests_plan  # noqa: E402
import run_tests_timing  # noqa: E402
import safari_smoke  # noqa: E402
import smoke  # noqa: E402
import verify_live  # noqa: E402


def test_lock_cmd_macos_and_linux_fallback() -> None:
    # macOS 有 lockf 用 lockf，无 lockf 时绝不回退 flock
    assert run_tests_plan.lock_cmd("darwin", lambda name: "/usr/bin/lockf" if name == "lockf" else None, "/tmp/x.lock") == [
        "/usr/bin/lockf",
        "-t",
        "3600",
        "-k",
        "/tmp/x.lock",
    ]
    assert run_tests_plan.lock_cmd("darwin", lambda name: "/usr/bin/flock" if name == "flock" else None, "/tmp/x.lock") is None
    # Linux 优先 lockf，缺 lockf 时回退 util-linux flock，两者皆缺返回 None
    assert run_tests_plan.lock_cmd("linux", lambda name: "/usr/bin/flock" if name == "flock" else None, "/tmp/x.lock") == [
        "/usr/bin/flock",
        "-w",
        "3600",
        "/tmp/x.lock",
    ]
    assert run_tests_plan.lock_cmd("linux", lambda _name: None, "/tmp/x.lock") is None


def test_smoke_dotenv_respects_existing_env(tmp_path: Path) -> None:
    dotenv = tmp_path / ".env.local"
    dotenv.write_text(
        '# comment\nGXR_STUDIO_TEST_PARENT="/tmp/from-dotenv"\nexport GXR_LOADGATE=/tmp/gate.py\n',
        encoding="utf-8",
    )
    env = {"GXR_STUDIO_TEST_PARENT": "/tmp/already-set"}
    added = smoke.apply_dotenv_local(env, dotenv)
    assert added == ["GXR_LOADGATE"]
    assert env["GXR_STUDIO_TEST_PARENT"] == "/tmp/already-set"
    assert env["GXR_LOADGATE"] == "/tmp/gate.py"


def test_smoke_plan_checks_maps_mobile_and_fast_flag() -> None:
    full = smoke.plan_checks(["mobile/src/lib/save_mode.ts"], ROOT, fast=False)
    assert full["run_mobile_check"] is True
    assert "tests/test_mobile_device_copy_unit.py" in full["pytest_unit"]  # type: ignore[operator]
    assert "tests/test_mobile_desktop_download_browser.py" in full["pytest_browser"]  # type: ignore[operator]

    fast = smoke.plan_checks(["mobile/src/lib/save_mode.ts"], ROOT, fast=True)
    assert fast["pytest_browser"] == []
    assert "tests/test_mobile_device_copy_unit.py" in fast["pytest_unit"]  # type: ignore[operator]


def test_verify_live_with_version_json_and_parity() -> None:
    calib_bytes = b"demo-calib"
    calib_sha = hashlib.sha256(calib_bytes).hexdigest()
    html = (
        '<html><head><script type="module" src="/assets/main-AAA.js"></script><link rel="stylesheet" href="/assets/main-BBB.css"></head></html>'
    ).encode("utf-8")
    ver = json.dumps(
        {
            "version": "1.3.0",
            "build": "c38e21a5",
            "entry": "assets/main-AAA.js",
            "css": "assets/main-BBB.css",
            "chunks": {"grid": "assets/grid-CCC.js", "editor": "assets/editor_chunk-DDD.js"},
        }
    ).encode("utf-8")

    routes = {
        ("https://a.test/", "GET"): verify_live.HttpResult(200, html),
        ("https://a.test/version.json", "GET"): verify_live.HttpResult(200, ver),
        ("https://a.test/favicon.ico", "HEAD"): verify_live.HttpResult(200, b""),
        (f"https://a.test/{verify_live.CALIB_PATH}", "GET"): verify_live.HttpResult(200, calib_bytes),
        ("https://a.test/assets/editor_chunk-DDD.js", "GET"): verify_live.HttpResult(200, "配方墙 出片样式".encode("utf-8")),
    }

    def fake_fetch(url: str, method: str, _timeout: float) -> verify_live.HttpResult:
        return routes.get((url, method), verify_live.HttpResult(404, b""))

    summary, errs, warns = verify_live.inspect_site(
        "https://a.test",
        fake_fetch,
        expect_version="1.3.0",
        expect_build="c38e21a5",
        expect_text=["配方墙", "出片样式"],
        require_version_json=True,
        strict_favicon=True,
        expected_calib_sha=calib_sha,
    )
    assert not errs and not warns
    assert summary["version"] == "1.3.0"

    # 不一致检测
    mismatch = verify_live.check_parity([summary, {**summary, "url": "https://b.test", "build": "deadbeef"}])
    assert any("build" in msg for msg in mismatch)


def test_verify_live_legacy_fallback_without_version_json() -> None:
    html = ('<script type="module" src="/assets/main-OLD.js"></script><link rel="stylesheet" href="/assets/main-OLD.css">').encode("utf-8")
    routes = {
        ("https://old.test/", "GET"): verify_live.HttpResult(200, html),
        ("https://old.test/assets/main-OLD.js", "GET"): verify_live.HttpResult(200, b'import("./editor_chunk-XYZ.js")'),
        ("https://old.test/assets/editor_chunk-XYZ.js", "GET"): verify_live.HttpResult(200, "同上一张".encode("utf-8")),
        (f"https://old.test/{verify_live.CALIB_PATH}", "HEAD"): verify_live.HttpResult(200, b""),
    }

    def fake_fetch(url: str, method: str, _timeout: float) -> verify_live.HttpResult:
        return routes.get((url, method), verify_live.HttpResult(404, b""))

    summary, errs, warns = verify_live.inspect_site("https://old.test", fake_fetch, expect_text=["同上一张"])
    assert not errs
    assert len(warns) == 2  # 缺 version.json 与 favicon.ico
    assert summary["editor_chunk"] == "assets/editor_chunk-XYZ.js"


def test_verify_live_handles_network_error_without_traceback() -> None:
    def broken(_url: str, _method: str, _timeout: float) -> verify_live.HttpResult:
        return verify_live.HttpResult(0, b"", error="timed out")

    summary, errs, _warns = verify_live.inspect_site("https://down.test", broken)
    assert summary["status"] == 0
    assert errs and "timed out" in errs[0]


def test_safari_smoke_upload_redacts_missing_or_unreadable_path(tmp_path: Path) -> None:
    secret_photo = tmp_path / "R9999999_SECRET_NAME.JPG"
    client = safari_smoke._SafariClient("http://127.0.0.1:1", 1440, 900)
    client.sid = "fake"
    calls: list[bool] = []

    def fake_call(
        _method: str,
        _path: str,
        _body: dict[str, object] | None = None,
        timeout: float = 180.0,
        *,
        redact_message: bool = False,
    ) -> object:
        calls.append(redact_message)
        return True

    client._call = fake_call  # type: ignore[method-assign]
    try:
        client.upload("input.filepick", [secret_photo])
    except RuntimeError as exc:
        assert "SECRET_NAME" not in str(exc)
        assert str(tmp_path) not in str(exc)
    else:
        raise AssertionError("expected RuntimeError for missing sample")
    assert calls and all(calls)


def test_smoke_plan_checks_review_scenarios_and_no_silent_truncation() -> None:
    # 1. mobile/src/app/filmstrip.ts 必须经传递导入选中 grid_format 与 perf_interact 单测
    film = smoke.plan_checks(["mobile/src/app/filmstrip.ts"], ROOT, fast=True)
    film_units = set(film["pytest_unit"])  # type: ignore[arg-type]
    assert "tests/test_mobile_grid_format_unit.py" in film_units
    assert "tests/test_mobile_perf_interact_unit.py" in film_units
    assert film["incomplete"] is False

    # 2. web/assets/editor.js 必须选中核心桌面 web 单测，不能空跑
    web = smoke.plan_checks(["web/assets/editor.js"], ROOT, fast=True)
    web_units = set(web["pytest_unit"])  # type: ignore[arg-type]
    assert {"tests/test_web_smoke.py", "tests/test_edit_route.py"} <= web_units

    # 3. 传递导入且默认无 12 文件静默截断（fonts.py 命中远超 12 个）
    fonts_full = smoke.plan_checks(["src/gxr_studio/finish/fonts.py"], ROOT, fast=True)
    fonts_units = list(fonts_full["pytest_unit"])  # type: ignore[arg-type]
    assert len(fonts_units) > 30
    assert fonts_full["incomplete"] is False
    assert fonts_full["truncated_unit"] == []

    # 4. 显式 --max-files 截断时必须记录被截断清单并标 incomplete=True
    fonts_capped = smoke.plan_checks(["src/gxr_studio/finish/fonts.py"], ROOT, fast=True, max_files=5)
    assert fonts_capped["incomplete"] is True
    assert len(fonts_capped["truncated_unit"]) > 20  # type: ignore[arg-type]

    # 5. engine/colour.py 必须传递选中 test_core_parity_color.py 等下游测试
    col = smoke.plan_checks(["src/gxr_studio/engine/colour.py"], ROOT, fast=True)
    assert "tests/test_core_parity_color.py" in col["pytest_unit"]  # type: ignore[operator]
    assert len(col["pytest_unit"]) > 20  # type: ignore[arg-type]


def test_run_static_checks_arch_catches_illegal_engine_import(tmp_path: Path) -> None:
    """P1-1 阴性回归：往副本 engine/__init__.py 注入违规导入，run_static_checks.py --only arch 必须非零并报 BROKEN。"""
    copy_root = tmp_path / "repo"
    shutil.copytree(ROOT / "src", copy_root / "src")
    shutil.copy2(ROOT / "pyproject.toml", copy_root / "pyproject.toml")
    engine_init = copy_root / "src" / "gxr_studio" / "engine" / "__init__.py"
    engine_init.write_text(engine_init.read_text(encoding="utf-8") + "\nfrom gxr_studio import library  # noqa: F401\n", encoding="utf-8")

    # 仅验证 lint-imports 走的是真实可执行路径且在 --only arch 下报错
    spec = next(s for s in run_static_checks.build_specs() if s.name == "lint-imports")
    assert spec.cmd != (sys.executable, "-m", "importlinter.cli")
    proc = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "run_static_checks.py"), "--root", str(copy_root), "--only", "arch"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
        timeout=120,
    )
    out = proc.stdout + proc.stderr
    assert proc.returncode != 0, out
    assert "FAILED: lint-imports" in out and "BROKEN" in out, out


def test_check_mobile_dist_m002_blocks_ricoh_directory_name(tmp_path: Path) -> None:
    """P2-12：M002 必须同时拦截名为 ricoh 的子目录。"""
    dist = tmp_path / "dist"
    (dist / "assets" / "RicohSecretDir").mkdir(parents=True)
    errs = check_mobile_dist.check_dist(dist, ROOT / "pyproject.toml")
    assert any(e.startswith("M002 ") and "RicohSecretDir" in e for e in errs), errs


def test_timing_redlines_support_full_tier_and_parallel_efficiency() -> None:
    """P2-9：full 档红线、并行效率红线与 case_time_sum_s 字段均生效。"""
    eff = run_tests_timing.compute_parallel_efficiency(
        {"compute": 100.0, "browser": 50.0},
        {"compute": 200.0, "browser": 80.0},
        workers=6,
        browser_lanes=4,
    )
    assert eff == {"compute": 2.0, "browser": 1.6, "overall": 1.87}
    warns = run_tests_timing.check_redlines(
        {"compute": 100.0, "browser": 50.0, "total": 150.0},
        [],
        kind="test",
        tier="gate",
        parallel_efficiency=eff,
        workers=6,
        browser_lanes=4,
    )
    assert any("compute 并行效率" in w for w in warns), warns
    assert any("browser 并行效率" in w for w in warns), warns
    full_limits = run_tests_timing.load_redlines(tier="full")
    assert full_limits["make_check_wall"] >= 3600.0


def test_macos_ci_gpu_files_discriminates_gpu_signals_from_false_positives(tmp_path: Path) -> None:
    """macos_ci_gpu_files 只收真显卡/GPU 门控文件，不把配置检查、关预览或纯剪贴板 Chrome 测试扫进去。"""
    if str(ROOT / "scripts") not in sys.path:
        sys.path.insert(0, str(ROOT / "scripts"))
    import run_tests_plan as plan_mod

    tests_dir = tmp_path / "tests"
    support_dir = tests_dir / "support"
    support_dir.mkdir(parents=True)
    (support_dir / "probe_driver.mjs").write_text(
        "import { canPresentWebGpuCanvas } from './webgpu_canvas_probe.mjs';\n",
        encoding="utf-8",
    )
    (support_dir / "plain_driver.mjs").write_text("export const ok = true;\n", encoding="utf-8")
    (tests_dir / "test_pos_env_get.py").write_text(
        'import os\ndef test_a(): assert os.environ.get("GXR_REQUIRE_GPU_TEST") != "x"\n',
        encoding="utf-8",
    )
    (tests_dir / "test_pos_env_sub.py").write_text(
        'import os\ndef test_a(): assert os.environ["GXR_REQUIRE_GPU_TEST"]\n',
        encoding="utf-8",
    )
    (tests_dir / "test_pos_run_engine.py").write_text(
        "from gpu_support import run_engine\ndef test_a(): run_engine()\n",
        encoding="utf-8",
    )
    (tests_dir / "test_pos_mapasync_browser.py").write_text(
        'def test_a(): assert "mapAsync" in "mapAsync"\n',
        encoding="utf-8",
    )
    (tests_dir / "test_pos_mjs_probe_browser.py").write_text(
        'DRIVER = "tests/support/probe_driver.mjs"\ndef test_a(): assert DRIVER.endswith(".mjs")\n',
        encoding="utf-8",
    )
    (tests_dir / "test_neg_step_env_check.py").write_text(
        '"""Checks GXR_REQUIRE_GPU_TEST and WebGPU workflow config."""\n'
        'def test_a(step): assert step.get("env", {}).get("GXR_REQUIRE_GPU_TEST") == "1"\n',
        encoding="utf-8",
    )
    (tests_dir / "test_neg_meta_string.py").write_text(
        'def test_a(): assert "WebGPU" in "WebGPU" and "mapAsync" in "mapAsync"\n',
        encoding="utf-8",
    )
    (tests_dir / "test_neg_gpu_disabled.py").write_text(
        'def test_a(): cfg = {"gpu_preview": False}; assert not cfg["gpu_preview"]\n',
        encoding="utf-8",
    )
    (tests_dir / "test_neg_clipboard_chrome.py").write_text(
        'from gpu_support import require_chrome\nDRIVER = "plain_driver.mjs"\ndef test_a(): require_chrome()\n',
        encoding="utf-8",
    )

    got = plan_mod.macos_ci_gpu_files(tmp_path)
    assert got == {
        "tests/test_pos_env_get.py",
        "tests/test_pos_env_sub.py",
        "tests/test_pos_run_engine.py",
        "tests/test_pos_mapasync_browser.py",
        "tests/test_pos_mjs_probe_browser.py",
    }


def _check_ci_workflow_contract(ci: dict[str, object]) -> None:
    from typing import Any

    triggers: Any = ci.get(True) if True in ci else ci.get("on")
    assert isinstance(triggers, dict) and set(triggers.keys()) == {"workflow_dispatch"}, (
        f"ci.yml must remain workflow_dispatch-only, got {triggers!r}"
    )

    jobs: Any = ci["jobs"]
    assert isinstance(jobs, dict)
    core_steps = jobs["core-and-mobile"]["steps"]
    assert any(
        step.get("with", {}).get("name") == "mobile-wasm-dist"
        and "mobile/src/wasm-pkg" in str(step.get("with", {}).get("path", ""))
        and "mobile/dist" in str(step.get("with", {}).get("path", ""))
        for step in core_steps
    ), "core-and-mobile must upload platform-independent mobile-wasm-dist"

    compute_text = "\n".join(str(step) for step in jobs["test-compute"]["steps"])
    assert "NODEID normal " in compute_text and "shard_plan" in compute_text
    browser_text = "\n".join(str(step) for step in jobs["test-browser"]["steps"])
    assert "NODEID browser " in browser_text and "NODEID alone " in browser_text and "lane_plan" in browser_text

    mac = jobs["macos-gpu-verify"]
    assert mac.get("needs") == "core-and-mobile" or "core-and-mobile" in (mac.get("needs") or [])
    mac_timeout = mac.get("timeout-minutes")
    assert isinstance(mac_timeout, int) and not isinstance(mac_timeout, bool) and 1 <= mac_timeout <= 20, (
        f"macos-gpu-verify must declare timeout-minutes in 1..20, got {mac_timeout!r}"
    )
    assert any(
        step.get("with", {}).get("name") == "mobile-wasm-dist" and step.get("with", {}).get("path") == "mobile" for step in mac["steps"]
    ), "mobile-wasm-dist download must extract into path: mobile (upload-artifact strips shared mobile/ prefix)"
    mac_text = "\n".join(str(step) for step in mac["steps"])
    assert "test -f mobile/src/wasm-pkg/gxr_wasm.js" in mac_text
    assert "test -f mobile/dist/index.html" in mac_text
    assert "test -d mobile/node_modules" in mac_text
    assert "pnpm -C mobile install --frozen-lockfile" in mac_text
    assert "macos_ci_files" in mac_text and "*files" in mac_text
    assert any(step.get("env", {}).get("GXR_REQUIRE_GPU_TEST") == "1" for step in mac["steps"])


def test_ci_channels_cover_all_exclusive_and_gpu_tests_in_gate_and_full() -> None:
    """防漏收与防误扫守护：gate/full 两档的 exclusive 与必跑 WebGPU 用例全部有可执行 CI 通道且不误扫非显卡文件。"""
    import os

    import yaml

    if str(ROOT / "scripts") not in sys.path:
        sys.path.insert(0, str(ROOT / "scripts"))
    import run_tests_plan as plan_mod

    ci = yaml.safe_load((ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8"))
    _check_ci_workflow_contract(ci)

    required_gpu_files = {
        "tests/test_mobile_crop_fill_browser.py",
        "tests/test_mobile_edited_thumb_browser.py",
        "tests/test_mobile_grid_paste_browser.py",
        "tests/test_mobile_perf_interact_browser.py",
        "tests/test_mobile_shell_browser.py",
        "tests/test_mobile_ui_browser.py",
        "tests/test_mobile_gpu_device_loss_browser.py",
        "tests/test_crop_handles_browser.py",
        "tests/test_lut_scene_bridge.py",
        "tests/test_g258.py",
        "tests/test_viewer_browser.py",
        "tests/test_histogram_browser.py",
        "tests/test_frame_navigation_browser.py",
    }
    forbidden_non_gpu_files = {
        "tests/test_verify_infra.py",
        "tests/test_off_image_desktop_browser.py",
        "tests/test_halfframe_p1b_ui_browser.py",
        "tests/test_paste_browser.py",
    }
    probe_mjs = {
        mjs.name
        for mjs in (ROOT / "tests" / "support").glob("*.mjs")
        if mjs.name not in {"webgpu_canvas_probe.mjs", "gpu_diag.mjs"}
        and any(tok in mjs.read_text(encoding="utf-8") for tok in ("webgpu_canvas_probe.mjs", "gpu_diag.mjs", "gpuSectionSkipped"))
    }
    assert probe_mjs, "expected WebGPU probe/diag .mjs drivers under tests/support/"
    for tier in ("gate", "full"):
        env = {**os.environ, "GXR_TEST_TIER": tier}
        col = subprocess.check_output(
            [sys.executable, "-I", str(ROOT / "scripts" / "run_tests.py"), "--collect-ids", "--collect-only", "-p", "no:cacheprovider"],
            cwd=ROOT,
            text=True,
            env=env,
            timeout=120,
        )
        by_kind: dict[str, list[str]] = {"normal": [], "browser": [], "alone": [], "exclusive": []}
        for line in col.splitlines():
            if line.startswith("NODEID "):
                _, kind, nid = line.split(" ", 2)
                by_kind[kind].append(nid)
        all_ids = [nid for ids in by_kind.values() for nid in ids]
        excl_ids = by_kind["exclusive"]
        assert excl_ids, f"{tier}: expected non-empty exclusive tests"

        shards = plan_mod.shard_plan(by_kind["normal"], 4, ROOT, {})
        lanes, solo = plan_mod.lane_plan(by_kind["browser"] + by_kind["alone"], by_kind["alone"], 2, ROOT, {})
        mac_files = plan_mod.macos_ci_files(ROOT, all_ids, excl_ids)
        mac_set = set(mac_files)
        assert all("::" not in rel and (ROOT / rel).is_file() for rel in mac_files), f"{tier}: macos_ci_files must return plain file paths"
        assert mac_set.isdisjoint(forbidden_non_gpu_files), f"{tier}: false positives in macos_ci_files: {mac_set & forbidden_non_gpu_files}"

        for nid in excl_ids:
            assert nid.split("::", 1)[0] in mac_set, f"{tier}: exclusive test {nid} missing from macos-gpu-verify"
        collected_files = {nid.split("::", 1)[0] for nid in all_ids}
        for req in required_gpu_files & collected_files:
            assert req in mac_set, f"{tier}: required GPU/mobile file {req} missing from macos-gpu-verify"

        # 动态反漏收：凡含真实 pytest.skip(...) 且原因为 Linux 无头 Chrome 无法呈现 WebGPU 画布、
        # 或调用了带 webgpu_canvas_probe/gpu_diag/gpuSectionSkipped 驱动脚本的测试文件，都必须落在 macos-gpu-verify 中
        for rel in sorted(collected_files):
            if rel == "tests/test_verify_infra.py":
                continue
            body = (ROOT / rel).read_text(encoding="utf-8")
            has_py_skip = any("pytest.skip(" in line and ("WebGPU 画布" in line or "WebGPU canvas" in line) for line in body.splitlines())
            has_mjs_probe = any(name in body for name in probe_mjs)
            if has_py_skip or has_mjs_probe:
                assert rel in mac_set, f"{tier}: Linux-degraded WebGPU file {rel} missing from macos-gpu-verify"

        planned_compute = {nid for shard in shards for nid in shard}
        planned_browser = {nid for lane in lanes for nid in lane} | set(solo)
        planned_macos = {nid for nid in all_ids if nid.split("::", 1)[0] in mac_set}
        covered = planned_compute | planned_browser | planned_macos
        assert covered == set(all_ids), f"{tier}: orphaned tests not covered by any CI channel: {set(all_ids) - covered}"
