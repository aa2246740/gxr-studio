"""The dev server must not follow a symlink out of the sample or report directory."""

from __future__ import annotations

import base64
import json
import os
import shutil
import signal
import socket
import subprocess
import time
import uuid
from pathlib import Path

import numpy as np
import pytest

from support.dng_writer import write_dng

pytestmark = [pytest.mark.browser_serial]

REPO = Path(__file__).resolve().parents[1]


def _need(ok: bool, message: str) -> None:
    if ok:
        return
    if os.environ.get("GXR_REQUIRE_CORE") == "1":
        pytest.fail(message)
    pytest.skip(message)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _stop(proc: subprocess.Popen[str] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    os.killpg(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=10)


def _http(
    port: int,
    path: str,
    *,
    method: str = "GET",
    body: bytes | None = None,
    content_type: str = "application/json",
) -> tuple[int, bytes]:
    """Talk to Vite from a child process. The pytest process itself stays offline."""
    script = """
const [url, method, payload, contentType] = process.argv.slice(1);
const headers = payload ? { 'content-type': contentType } : {};
const body = payload ? Buffer.from(payload, 'base64') : undefined;
fetch(url, { method, body, headers })
  .then(async (response) => {
    const text = Buffer.from(await response.arrayBuffer()).toString('base64');
    process.stdout.write(JSON.stringify({ status: response.status, body: text }));
  })
  .catch((err) => {
    process.stdout.write(JSON.stringify({ status: 0, body: '', error: String(err) }));
    process.exitCode = 1;
  });
"""
    proc = subprocess.run(
        [
            "node",
            "-e",
            script,
            f"http://127.0.0.1:{port}{path}",
            method,
            "" if body is None else base64.b64encode(body).decode("ascii"),
            content_type,
        ],
        check=False,
        capture_output=True,
        timeout=15,
    )
    if not proc.stdout:
        return 0, proc.stderr
    payload = json.loads(proc.stdout)
    return int(payload["status"]), base64.b64decode(payload["body"])


def _report_token() -> str:
    """为 dev-guard 符号链接测试生成进程内唯一前缀，避免碰撞或误删既有 guard.* 报告。"""
    return f"guard_{os.getpid()}_{uuid.uuid4().hex[:8]}"


def _cleanup_created_links(created_links: list[tuple[Path, Path]]) -> None:
    """只删除本次测试创建且仍指向预期目标的符号链接，不动普通文件或已改指他处的链接。"""
    for p, expected_target in created_links:
        if p.is_symlink() and os.readlink(p) == str(expected_target):
            p.unlink()


def test_dev_samples_and_reports_do_not_follow_symlinks(tmp_path: Path) -> None:
    node_modules = REPO / "mobile" / "node_modules"
    _need(node_modules.is_dir(), "mobile/node_modules is missing")
    vite_bin = REPO / "mobile" / "node_modules" / ".bin" / "vite"
    _need(vite_bin.is_file() and shutil.which("node") is not None, "vite and node are required")
    samples = tmp_path / "samples"
    samples.mkdir()
    real = samples / "plain.dng"
    real.write_bytes(write_dng(np.zeros((4, 6), dtype=np.uint16)))
    outside = tmp_path / "outside.txt"
    outside.write_bytes(b"secret-bytes")
    (samples / "escape.dng").symlink_to(outside)
    linked = tmp_path / "linked-dir"
    linked.mkdir()
    (linked / "hidden.dng").write_bytes(b"hidden")
    (samples / "alias").symlink_to(linked, target_is_directory=True)

    reports = REPO / "mobile" / ".reports"
    reports.mkdir(exist_ok=True)
    token = _report_token()
    secret = tmp_path / "secret.json"
    secret.write_text("untouched", encoding="utf-8")
    link = reports / f"{token}.json"
    secret_bin = tmp_path / "secret.bin"
    secret_bin.write_bytes(b"untouched-bin")
    link_bin = reports / f"{token}.bin"
    assert not link.exists() and not link.is_symlink()
    assert not link_bin.exists() and not link_bin.is_symlink()

    created_links: list[tuple[Path, Path]] = []
    port = _free_port()
    env = os.environ.copy()
    env["GXR_MOBILE_SAMPLES"] = str(samples)
    log = tmp_path / "vite.log"
    vite: subprocess.Popen[str] | None = None
    try:
        link.symlink_to(secret)
        created_links.append((link, secret))
        link_bin.symlink_to(secret_bin)
        created_links.append((link_bin, secret_bin))
        with log.open("w", encoding="utf-8") as stream:
            vite = subprocess.Popen(
                [str(vite_bin), "--host", "127.0.0.1", "--port", str(port), "--strictPort"],
                cwd=REPO / "mobile",
                env=env,
                stdout=stream,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        deadline = time.monotonic() + 60
        ready = False
        while time.monotonic() < deadline:
            if vite.poll() is not None:
                pytest.fail(f"vite exited {vite.returncode}\n{log.read_text(encoding='utf-8', errors='replace')[-2000:]}")
            status, _body = _http(port, "/")
            if status == 200:
                ready = True
                break
            time.sleep(0.4)
        if not ready:
            pytest.fail("vite did not answer")

        status, body = _http(port, "/__dev/samples")
        assert status == 200
        assert json.loads(body) == ["plain.dng"]
        status, escaped = _http(port, "/__dev/sample/escape.dng")
        assert status == 404
        assert escaped != b"secret-bytes"
        status, _body = _http(port, "/__dev/sample/..%2Foutside.txt")
        assert status == 404
        status, _body = _http(port, "/__dev/sample/%2Fetc%2Fpasswd.dng")
        assert status == 404
        posted, _body = _http(port, f"/__dev/report/{token}", method="POST", body=b'{"ok":true}')
        assert posted == 400
        assert secret.read_text(encoding="utf-8") == "untouched"
        posted_bin, _body = _http(
            port,
            f"/__dev/report/{token}",
            method="POST",
            body=b"\x01\x00\x00\x00\x01\x00\x00\x00\xff\x00\x00",
            content_type="application/octet-stream",
        )
        assert posted_bin == 400
        assert secret_bin.read_bytes() == b"untouched-bin"
    finally:
        _stop(vite)
        _cleanup_created_links(created_links)


def test_mobile_check_rejects_leaked_ricoh_content_in_ordinary_file(tmp_path: Path) -> None:
    """用独立脚本 check_mobile_dist 在临时副本里核验 M001–M005，不改动仓库内 mobile/dist。"""
    import importlib.util

    dist = REPO / "mobile" / "dist"
    dist_assets = dist / "assets"
    _need(dist_assets.is_dir(), "mobile/dist/assets is missing; run make mobile-check first")
    spec = importlib.util.spec_from_file_location("gxr_check_mobile_dist", REPO / "scripts" / "check_mobile_dist.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    clean = mod.check_dist(dist, REPO / "pyproject.toml")
    assert clean == [], clean

    sandbox = tmp_path / "dist"
    shutil.copytree(dist, sandbox)
    for payload in ("Ricoh_logo_2005.svg", "ricoh.png"):
        bait = sandbox / "assets" / "ordinary-bundle-chunk.js"
        try:
            bait.write_text(f'const x = "{payload}";\n', encoding="utf-8")
            bad = mod.check_dist(sandbox, REPO / "pyproject.toml")
            assert any("M002" in msg for msg in bad), f"check_mobile_dist missed {payload!r}: {bad}"
        finally:
            if bait.exists():
                bait.unlink()

    after = mod.check_dist(sandbox, REPO / "pyproject.toml")
    assert after == [], after


def test_mobile_dist_version_favicon_and_no_dev_trace() -> None:
    """生产 mobile/dist 包含合法 version.json 与 favicon.ico，且不泄露 __devTrace/dev_trace。"""
    dist = REPO / "mobile" / "dist"
    _need((dist / "index.html").is_file(), "mobile/dist is missing; run make mobile-build first")

    fav = dist / "favicon.ico"
    assert fav.is_file() and fav.stat().st_size > 22, "mobile/dist/favicon.ico missing or empty"
    assert fav.read_bytes()[:4] == b"\x00\x00\x01\x00", "favicon.ico header invalid"

    ver_path = dist / "version.json"
    assert ver_path.is_file(), "mobile/dist/version.json missing"
    ver = json.loads(ver_path.read_text(encoding="utf-8"))
    assert isinstance(ver.get("version"), str) and ver["version"] != "unknown"
    assert isinstance(ver.get("build"), str) and ver["build"]
    assert (dist / ver["entry"]).is_file(), ver
    assert ver.get("css") and (dist / ver["css"]).is_file(), ver
    assert set(ver["chunks"].keys()) == {"grid", "editor"}
    for chunk_rel in ver["chunks"].values():
        assert (dist / chunk_rel).is_file(), chunk_rel

    for asset in (dist / "assets").glob("*.js"):
        body = asset.read_text(encoding="utf-8", errors="ignore")
        assert "__devTrace" not in body and "installDevTrace" not in body, f"dev_trace leaked into {asset.name}"
