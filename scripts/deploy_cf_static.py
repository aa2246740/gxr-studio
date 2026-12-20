#!/usr/bin/env python3
"""将 mobile/dist 纯静态产物直接部署到 Cloudflare Workers Static Assets（零 Worker 脚本、零绑定）。

使用 Cloudflare 官方三步 Direct Upload API：
1. POST /accounts/{account_id}/workers/scripts/{worker}/assets-upload-session
2. POST /accounts/{account_id}/workers/assets/upload?base64=true
3. PUT  /accounts/{account_id}/workers/scripts/{worker}（仅 metadata，不含 main_module）

最小权限：仅需 Account -> Workers Scripts: Edit，不触碰自定义域名或 DNS 记录。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import mimetypes
import os
import re
import secrets
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[1]
API_BASE = "https://api.cloudflare.com/client/v4"
USER_AGENT = "gxr-studio-static-deploy/1.0"
COMPATIBILITY_DATE = "2025-10-01"
DEFAULT_WORKER = "gxr-studio"
ACCOUNT_ID_RE = re.compile(r"^[0-9a-fA-F]{32}$")
WORKER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
EXCLUDED_PATHS = frozenset({"/dev.html"})
REQUIRED_PATHS = frozenset({"/index.html", "/favicon.ico", "/version.json", "/calib/gxr-default-calib.zip"})

STATIC_HEADERS = (
    "/assets/*\n"
    "  Cache-Control: public, max-age=31536000, immutable\n"
    "\n"
    "/\n"
    "  Cache-Control: no-cache\n"
    "\n"
    "/index.html\n"
    "  Cache-Control: no-cache\n"
    "\n"
    "/version.json\n"
    "  Cache-Control: no-cache\n"
)

MIME_OVERRIDES: dict[str, str] = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".zip": "application/zip",
}


@dataclass(frozen=True)
class AssetEntry:
    web_path: str
    file_path: Path
    asset_hash: str
    size: int
    content_type: str


@dataclass(frozen=True)
class ApiResponse:
    status: int
    body: dict[str, Any]


Transport = Callable[[str, str, dict[str, str], bytes, float], ApiResponse]


def content_type_for(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in MIME_OVERRIDES:
        return MIME_OVERRIDES[ext]
    guessed, _ = mimetypes.guess_type(path.name)
    return guessed or "application/octet-stream"


def asset_hash_for(data: bytes, path: Path) -> str:
    """与 Cloudflare Direct Upload 示例及本站点线上 ETag 一致：sha256(base64(bytes) + ext)[:32]。"""
    ext = path.suffix.lstrip(".").lower().encode("utf-8")
    return hashlib.sha256(base64.b64encode(data) + ext).hexdigest()[:32]


def collect_assets(dist: Path) -> tuple[list[AssetEntry], list[str]]:
    """扫描 dist 目录生成静态资产清单；排除 dev.html 与隐藏文件，拒绝符号链接，并校验必需入口存在。"""
    if not dist.is_dir():
        raise ValueError(f"dist directory missing: {dist}")
    entries: list[AssetEntry] = []
    excluded: list[str] = []
    for file_path in sorted(dist.rglob("*")):
        if file_path.is_symlink():
            raise ValueError(f"refusing symlink in dist: {file_path.relative_to(dist)}")
        if not file_path.is_file():
            continue
        rel = file_path.relative_to(dist)
        web_path = "/" + rel.as_posix()
        if any(part.startswith(".") for part in rel.parts) or web_path in EXCLUDED_PATHS:
            excluded.append(web_path)
            continue
        data = file_path.read_bytes()
        entries.append(
            AssetEntry(
                web_path=web_path,
                file_path=file_path,
                asset_hash=asset_hash_for(data, file_path),
                size=len(data),
                content_type=content_type_for(file_path),
            )
        )
    present = {e.web_path for e in entries}
    missing = sorted(REQUIRED_PATHS - present)
    if missing:
        raise ValueError(f"dist missing required files: {', '.join(missing)}")
    return entries, excluded


def read_version_probe(dist: Path) -> dict[str, Any]:
    ver_path = dist / "version.json"
    if not ver_path.is_file():
        raise ValueError(f"missing {ver_path}")
    raw = json.loads(ver_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or not raw.get("version") or not raw.get("build"):
        raise ValueError(f"invalid version.json: {ver_path}")
    return raw


def build_manifest(entries: list[AssetEntry]) -> dict[str, dict[str, Any]]:
    return {e.web_path: {"hash": e.asset_hash, "size": e.size} for e in entries}


def build_metadata(completion_jwt: str, *, compatibility_date: str = COMPATIBILITY_DATE) -> dict[str, Any]:
    """构造纯静态部署 metadata：严禁包含 main_module 或绑定，保持 Workers Free 零脚本模式。"""
    return {
        "compatibility_date": compatibility_date,
        "bindings": [],
        "assets": {
            "jwt": completion_jwt,
            "config": {
                "html_handling": "auto-trailing-slash",
                "not_found_handling": "none",
                "run_worker_first": False,
                "_headers": STATIC_HEADERS,
            },
        },
    }


def encode_multipart(parts: list[tuple[str, str | None, str, bytes]]) -> tuple[bytes, str]:
    """编码 RFC 2046 multipart/form-data，每项为 (name, filename, content_type, payload)。"""
    boundary = f"----gxrStaticBoundary{secrets.token_hex(12)}"
    chunks: list[bytes] = []
    for name, filename, ctype, payload in parts:
        disp = f'form-data; name="{name}"'
        if filename is not None:
            disp += f'; filename="{filename}"'
        header = f"--{boundary}\r\nContent-Disposition: {disp}\r\nContent-Type: {ctype}\r\n\r\n".encode("utf-8")
        chunks.append(header)
        chunks.append(payload)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        raise urllib.error.HTTPError(req.full_url, code, f"refusing redirect ({code})", headers, fp)


def default_transport(method: str, url: str, headers: dict[str, str], body: bytes, timeout: float) -> ApiResponse:
    if not url.startswith(API_BASE + "/"):
        raise ValueError(f"refusing non-Cloudflare API URL: {url}")
    req = urllib.request.Request(url, data=body, method=method, headers={"User-Agent": USER_AGENT, **headers})
    opener = urllib.request.build_opener(_NoRedirectHandler())
    try:
        with opener.open(req, timeout=timeout) as resp:  # noqa: S310
            raw = resp.read().decode("utf-8", errors="replace")
            return ApiResponse(resp.status, json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {"success": False, "errors": [{"code": err.code, "message": raw[:400]}]}
        return ApiResponse(err.code, parsed)


def _require_ok(step: str, resp: ApiResponse) -> dict[str, Any]:
    if resp.status < 200 or resp.status >= 300 or resp.body.get("success") is False:
        errors = resp.body.get("errors") or []
        raise RuntimeError(f"Cloudflare API {step} failed (HTTP {resp.status}): {errors}")
    result = resp.body.get("result")
    return result if isinstance(result, dict) else {}


def _validate_target(account_id: str, worker_name: str) -> None:
    if not ACCOUNT_ID_RE.match(account_id):
        raise ValueError("invalid CLOUDFLARE_ACCOUNT_ID format (expected 32 hex chars)")
    if not WORKER_NAME_RE.match(worker_name):
        raise ValueError(f"invalid Cloudflare worker name: {worker_name!r}")


def deploy_static(
    dist: Path,
    *,
    account_id: str,
    api_token: str,
    worker_name: str = DEFAULT_WORKER,
    timeout: float = 60.0,
    transport: Transport = default_transport,
) -> dict[str, Any]:
    """执行三步纯静态部署并返回摘要（不含任何密钥或 JWT）。"""
    _validate_target(account_id, worker_name)
    entries, excluded = collect_assets(dist)
    probe = read_version_probe(dist)
    manifest = build_manifest(entries)
    by_hash: dict[str, AssetEntry] = {}
    for entry in entries:
        by_hash.setdefault(entry.asset_hash, entry)

    auth_api = {"Authorization": f"Bearer {api_token}"}

    # 1. 注册静态资产清单，获取需要上传的分桶与上传 JWT
    session_url = f"{API_BASE}/accounts/{account_id}/workers/scripts/{worker_name}/assets-upload-session"
    session_body = json.dumps({"manifest": manifest}).encode("utf-8")
    session_res = _require_ok(
        "assets-upload-session",
        transport("POST", session_url, {**auth_api, "Content-Type": "application/json"}, session_body, timeout),
    )
    upload_jwt = str(session_res.get("jwt") or "")
    buckets: list[list[str]] = session_res.get("buckets") or []
    if not upload_jwt:
        raise RuntimeError("Cloudflare assets-upload-session returned empty jwt")

    # 2. 按桶上传缺失文件（若全部命中缓存则 buckets 为空，直接使用 session jwt）
    completion_jwt = upload_jwt
    uploaded_files = 0
    if buckets:
        upload_url = f"{API_BASE}/accounts/{account_id}/workers/assets/upload?base64=true"
        auth_upload = {"Authorization": f"Bearer {upload_jwt}"}
        completion_jwt = ""
        for idx, bucket in enumerate(buckets, start=1):
            parts: list[tuple[str, str | None, str, bytes]] = []
            for file_hash in bucket:
                entry = by_hash.get(file_hash)
                if entry is None:
                    raise RuntimeError(f"Cloudflare requested unknown asset hash: {file_hash}")
                b64 = base64.b64encode(entry.file_path.read_bytes())
                parts.append((file_hash, file_hash, entry.content_type, b64))
            payload, ctype = encode_multipart(parts)
            up_res = _require_ok(
                f"assets-upload bucket {idx}/{len(buckets)}",
                transport("POST", upload_url, {**auth_upload, "Content-Type": ctype}, payload, timeout),
            )
            uploaded_files += len(bucket)
            if up_res.get("jwt"):
                completion_jwt = str(up_res["jwt"])
        if not completion_jwt:
            raise RuntimeError("Cloudflare assets upload finished without completion jwt")

    # 3. 挂载纯静态资产到 Worker（无 main_module，保持零脚本免费层，不动自定义域名）
    metadata = build_metadata(completion_jwt)
    meta_bytes = json.dumps(metadata).encode("utf-8")
    deploy_payload, deploy_ctype = encode_multipart([("metadata", None, "application/json", meta_bytes)])
    script_url = f"{API_BASE}/accounts/{account_id}/workers/scripts/{worker_name}"
    deploy_res = _require_ok(
        "workers-script-upload",
        transport("PUT", script_url, {**auth_api, "Content-Type": deploy_ctype}, deploy_payload, timeout),
    )

    has_modules = bool(deploy_res.get("has_modules", False))
    return {
        "worker": worker_name,
        "version": probe["version"],
        "build": probe["build"],
        "total_assets": len(entries),
        "excluded_assets": excluded,
        "buckets_uploaded": len(buckets),
        "files_uploaded": uploaded_files,
        "deployment_id": deploy_res.get("id") or deploy_res.get("etag") or "",
        "has_modules": has_modules,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="将 mobile/dist 纯静态产物部署到 Cloudflare Workers Static Assets")
    parser.add_argument("--dist", type=Path, default=ROOT / "mobile" / "dist", help="构建产物目录（默认 mobile/dist）")
    parser.add_argument("--worker", default=os.environ.get("CLOUDFLARE_WORKER_NAME", DEFAULT_WORKER), help="目标 Worker 名称")
    parser.add_argument("--timeout", type=float, default=60.0, help="单次 API 请求超时秒数")
    parser.add_argument("--dry-run", action="store_true", help="仅校验产物与构造清单，不发网络请求")
    args = parser.parse_args(argv)

    entries, excluded = collect_assets(args.dist)
    probe = read_version_probe(args.dist)
    total_bytes = sum(e.size for e in entries)

    if args.dry_run:
        summary = {
            "dry_run": True,
            "worker": args.worker,
            "version": probe["version"],
            "build": probe["build"],
            "total_assets": len(entries),
            "total_bytes": total_bytes,
            "excluded_assets": excluded,
            "metadata_preview": build_metadata("<redacted-jwt>"),
        }
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0

    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    api_token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if not account_id or not api_token:
        print("缺少 CLOUDFLARE_ACCOUNT_ID 或 CLOUDFLARE_API_TOKEN 环境变量。", file=sys.stderr)
        return 2

    result = deploy_static(
        args.dist,
        account_id=account_id,
        api_token=api_token,
        worker_name=args.worker,
        timeout=args.timeout,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
