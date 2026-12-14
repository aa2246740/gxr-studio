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
