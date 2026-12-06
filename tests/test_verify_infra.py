"""验证基础设施单测：smoke.py、verify_live.py 与 run_tests_plan.exclusive_lock_cmd（全离线）。"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import run_tests_plan  # noqa: E402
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
