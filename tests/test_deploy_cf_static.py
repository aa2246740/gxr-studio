"""Cloudflare Workers 纯静态资产部署脚本（scripts/deploy_cf_static.py）单元测试。"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import pytest

REPO = Path(__file__).resolve().parents[1]
VALID_ACCOUNT_ID = "0123456789abcdef0123456789abcdef"


def _load_module() -> Any:
    spec = importlib.util.spec_from_file_location("deploy_cf_static", REPO / "scripts" / "deploy_cf_static.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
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


def test_asset_hash_matches_cloudflare_base64_ext_golden_vectors() -> None:
    mod = _load_module()
    sample = b"hello world"
    expected = hashlib.sha256(base64.b64encode(sample) + b"txt").hexdigest()[:32]
    assert mod.asset_hash_for(sample, Path("note.TXT")) == expected
    # 与线上 gxr.pmwu.top ETag 一致性黄金向量（mobile/public/favicon.ico）
    favicon = REPO / "mobile" / "public" / "favicon.ico"
    assert mod.asset_hash_for(favicon.read_bytes(), favicon) == "5cf6db163c6c552b4a0c97cf28db7697"
    calib = REPO / "mobile" / "public" / "calib" / "gxr-default-calib.zip"
    assert mod.asset_hash_for(calib.read_bytes(), calib) == "b918303a67ce069d415f317e822475f0"


def test_collect_assets_excludes_dev_and_dotfiles_and_sets_mime(tmp_path: Path) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    entries, excluded = mod.collect_assets(dist)
    paths = {e.web_path: e for e in entries}
    assert "/dev.html" in excluded
    assert "/.DS_Store" in excluded
    assert "/dev.html" not in paths
    assert "/.DS_Store" not in paths
    assert all(p.startswith("/") for p in paths)
    assert paths["/assets/app.wasm"].content_type == "application/wasm"
    assert paths["/assets/main.js"].content_type == "application/javascript; charset=utf-8"
    assert paths["/version.json"].content_type == "application/json; charset=utf-8"
    assert paths["/calib/gxr-default-calib.zip"].content_type == "application/zip"
    for entry in entries:
        assert len(entry.asset_hash) == 32
        assert entry.asset_hash == entry.asset_hash.lower()
        assert int(entry.asset_hash, 16) >= 0


@pytest.mark.parametrize("rel", ["index.html", "favicon.ico", "version.json", "calib/gxr-default-calib.zip"])
def test_collect_assets_rejects_missing_each_required_file(tmp_path: Path, rel: str) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    (dist / rel).unlink()
    with pytest.raises(ValueError, match=rel):
        mod.collect_assets(dist)


def test_collect_assets_refuses_symlinks(tmp_path: Path) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    outside = tmp_path / "secret.txt"
    outside.write_text("nope", encoding="utf-8")
    (dist / "assets" / "link.txt").symlink_to(outside)
    with pytest.raises(ValueError, match="symlink"):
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
    headers_txt = meta["assets"]["config"]["_headers"]
    assert "/assets/*\n  Cache-Control: public, max-age=31536000, immutable" in headers_txt
    assert "/\n  Cache-Control: no-cache" in headers_txt
    assert "/index.html\n  Cache-Control: no-cache" in headers_txt
    assert "/version.json\n  Cache-Control: no-cache" in headers_txt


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
            assert all(k.startswith("/") for k in payload["manifest"])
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
            return mod.ApiResponse(200, {"success": True, "result": {"id": "ver-123", "has_modules": False}})
        raise AssertionError(f"unexpected call: {method} {url}")

    result = mod.deploy_static(
        dist,
        account_id=VALID_ACCOUNT_ID,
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
    serialized = json.dumps(result)
    assert "secret-tok" not in serialized and "upload-jwt-1" not in serialized and "complete-jwt-9" not in serialized
    wasm_entry = next(e for e in entries if e.web_path == "/assets/app.wasm")
    expected_b64 = base64.b64encode((dist / "assets" / "app.wasm").read_bytes())
    expected_disp = f'name="{wasm_entry.asset_hash}"'.encode()
    assert any(
        expected_disp in body and expected_b64 in body and b"application/wasm" in body for _, url, _, body in calls if "assets/upload" in url
    )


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
            return mod.ApiResponse(200, {"success": True, "result": {"id": "ver-cached", "has_modules": False}})
        raise AssertionError(f"unexpected call: {method} {url}")

    result = mod.deploy_static(dist, account_id=VALID_ACCOUNT_ID, api_token="secret-tok", transport=fake_transport)
    assert len(calls) == 2
    assert result["buckets_uploaded"] == 0
    assert result["files_uploaded"] == 0
    assert result["deployment_id"] == "ver-cached"


def test_deploy_static_error_paths_and_input_validation(tmp_path: Path) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)

    with pytest.raises(ValueError, match="CLOUDFLARE_ACCOUNT_ID"):
        mod.deploy_static(dist, account_id="bad/../../id", api_token="tok")

    with pytest.raises(ValueError, match="worker name"):
        mod.deploy_static(dist, account_id=VALID_ACCOUNT_ID, api_token="tok", worker_name="../evil")

    with pytest.raises(ValueError, match="non-Cloudflare API URL"):
        mod.default_transport("GET", "https://example.com/client/v4/x", {}, b"", 5.0)

    def fail_session(method: str, url: str, headers: dict[str, str], body: bytes, timeout: float) -> Any:
        return mod.ApiResponse(403, {"success": False, "errors": [{"code": 9109, "message": "Unauthorized"}]})

    with pytest.raises(RuntimeError, match="HTTP 403"):
        mod.deploy_static(dist, account_id=VALID_ACCOUNT_ID, api_token="secret-tok", transport=fail_session)

    entries, _ = mod.collect_assets(dist)

    def missing_completion_jwt(method: str, url: str, headers: dict[str, str], body: bytes, timeout: float) -> Any:
        if url.endswith("/assets-upload-session"):
            return mod.ApiResponse(200, {"success": True, "result": {"jwt": "up-jwt", "buckets": [[entries[0].asset_hash]]}})
        return mod.ApiResponse(202, {"success": True, "result": {}})

    with pytest.raises(RuntimeError, match="without completion jwt"):
        mod.deploy_static(dist, account_id=VALID_ACCOUNT_ID, api_token="secret-tok", transport=missing_completion_jwt)


def test_main_requires_credentials_when_not_dry_run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    mod = _load_module()
    dist = _make_dist(tmp_path)
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.delenv("CLOUDFLARE_ACCOUNT_ID", raising=False)
    assert mod.main(["--dist", str(dist)]) == 2
