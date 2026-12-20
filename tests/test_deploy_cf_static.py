"""Cloudflare Workers 纯静态资产部署脚本（scripts/deploy_cf_static.py）单元测试。"""

from __future__ import annotations

import base64
import importlib.util
import json
from pathlib import Path
from typing import Any

import pytest

REPO = Path(__file__).resolve().parents[1]


def _load_module() -> Any:
    spec = importlib.util.spec_from_file_location("deploy_cf_static", REPO / "scripts" / "deploy_cf_static.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    import sys

    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _make_dist(root: Path, *, with_dev: bool = True) -> Path:
    dist = root / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "calib").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><script src='/assets/main.js'></script>", encoding="utf-8")
    (dist / "favicon.ico").write_bytes(b"\x00\x00\x01\x00")
    (dist / "version.json").write_text(
        json.dumps({"version": "2.0.0", "build": "49eebd94", "entry": "assets/main.js", "css": "assets/main.css"}),
        encoding="utf-8",
    )
    (dist / "assets" / "main.js").write_text("console.log('ok');", encoding="utf-8")
    (dist / "assets" / "main.css").write_text("body{}", encoding="utf-8")
    (dist / "assets" / "app.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")
    (dist / "calib" / "gxr-default-calib.zip").write_bytes(b"PK\x03\x04test")
    (dist / ".DS_Store").write_bytes(b"junk")
    if with_dev:
        (dist / "dev.html").write_text("dev only", encoding="utf-8")
    return dist


def test_collect_assets_excludes_dev_and_dotfiles_and_sets_mime(tmp_path: Path) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    entries, excluded = mod.collect_assets(dist)
    paths = {e.web_path: e for e in entries}
    assert "/dev.html" in excluded
    assert "/.DS_Store" in excluded
    assert "/dev.html" not in paths
    assert "/.DS_Store" not in paths
    assert paths["/assets/app.wasm"].content_type == "application/wasm"
    assert paths["/assets/main.js"].content_type == "application/javascript; charset=utf-8"
    assert paths["/version.json"].content_type == "application/json; charset=utf-8"
    assert paths["/calib/gxr-default-calib.zip"].content_type == "application/zip"
    for entry in entries:
        assert len(entry.asset_hash) == 32
        assert entry.asset_hash == entry.asset_hash.lower()
        assert int(entry.asset_hash, 16) >= 0


def test_collect_assets_rejects_missing_required_files(tmp_path: Path) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    (dist / "version.json").unlink()
    with pytest.raises(ValueError, match="version.json"):
        mod.collect_assets(dist)


def test_dry_run_needs_no_credentials_and_enforces_static_only_metadata(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.delenv("CLOUDFLARE_ACCOUNT_ID", raising=False)
    code = mod.main(["--dist", str(dist), "--dry-run"])
    assert code == 0
    out = json.loads(capsys.readouterr().out)
    assert out["dry_run"] is True
    assert out["version"] == "2.0.0"
    assert out["build"] == "49eebd94"
    assert "/dev.html" in out["excluded_assets"]
    meta = out["metadata_preview"]
    assert "main_module" not in meta
    assert meta["bindings"] == []
    assert meta["assets"]["config"]["run_worker_first"] is False
    assert "/version.json" in meta["assets"]["config"]["_headers"]
    assert "/assets/*" in meta["assets"]["config"]["_headers"]


def test_deploy_static_multi_bucket_upload_and_attach(tmp_path: Path) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    entries, _ = mod.collect_assets(dist)
    hashes = [e.asset_hash for e in entries]
    calls: list[tuple[str, str, dict[str, str], bytes]] = []

    def fake_transport(method: str, url: str, headers: dict[str, str], body: bytes, timeout: float) -> Any:
        assert timeout == 30.0
        calls.append((method, url, headers, body))
        if url.endswith("/assets-upload-session"):
            assert headers["Authorization"] == "Bearer secret-tok"
            payload = json.loads(body.decode("utf-8"))
            assert "/dev.html" not in payload["manifest"]
            return mod.ApiResponse(200, {"success": True, "result": {"jwt": "upload-jwt-1", "buckets": [hashes[:2], hashes[2:]]}})
        if "/workers/assets/upload?base64=true" in url:
            assert headers["Authorization"] == "Bearer upload-jwt-1"
            if len(calls) == 2:
                return mod.ApiResponse(202, {"success": True, "result": {}})
            return mod.ApiResponse(201, {"success": True, "result": {"jwt": "complete-jwt-9"}})
        if url.endswith("/workers/scripts/gxr-studio"):
            assert method == "PUT"
            assert headers["Authorization"] == "Bearer secret-tok"
            assert b'"jwt": "complete-jwt-9"' in body
            assert b'"main_module"' not in body
            assert b'"bindings": []' in body
            return mod.ApiResponse(200, {"success": True, "result": {"id": "ver-123"}})
        raise AssertionError(f"unexpected call: {method} {url}")

    result = mod.deploy_static(
        dist,
        account_id="acct123",
        api_token="secret-tok",
        worker_name="gxr-studio",
        timeout=30.0,
        transport=fake_transport,
    )
    assert len(calls) == 4
    assert result["buckets_uploaded"] == 2
    assert result["files_uploaded"] == len(hashes)
    assert result["has_modules"] is False
    assert result["deployment_id"] == "ver-123"
    # 确认上传包里包含正确的 base64 内容与 MIME 类型
    expected_b64 = base64.b64encode((dist / "assets" / "app.wasm").read_bytes())
    assert any(expected_b64 in body and b"application/wasm" in body for _, url, _, body in calls if "assets/upload" in url)


def test_deploy_static_zero_buckets_reuses_session_jwt(tmp_path: Path) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    calls: list[str] = []

    def fake_transport(method: str, url: str, headers: dict[str, str], body: bytes, timeout: float) -> Any:
        calls.append(f"{method} {url}")
        if url.endswith("/assets-upload-session"):
            return mod.ApiResponse(200, {"success": True, "result": {"jwt": "cached-jwt", "buckets": []}})
        if url.endswith("/workers/scripts/gxr-studio"):
            assert b'"jwt": "cached-jwt"' in body
            return mod.ApiResponse(200, {"success": True, "result": {"id": "ver-cached"}})
        raise AssertionError(f"unexpected call: {method} {url}")

    result = mod.deploy_static(dist, account_id="acct123", api_token="secret-tok", transport=fake_transport)
    assert len(calls) == 2
    assert result["buckets_uploaded"] == 0
    assert result["files_uploaded"] == 0
    assert result["deployment_id"] == "ver-cached"


def test_main_requires_credentials_when_not_dry_run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.delenv("CLOUDFLARE_ACCOUNT_ID", raising=False)
    assert mod.main(["--dist", str(dist)]) == 2
