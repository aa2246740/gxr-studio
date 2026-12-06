#!/usr/bin/env python3
"""核对线上或预览静态站点部署状态（`make verify-live`）。

优先读取 `/version.json` 核对 version / build / entry / css / chunks；
旧版站点未包含 `/version.json` 时回退解析 `index.html` 与 `editor_chunk`，并检查 `favicon.ico` 与默认校准包。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_URLS = (
    "https://gxr.pmwu.top",
    "https://gxr-studio.cptsheldon-orca.workers.dev",
)
USER_AGENT = "curl/8.7.1 gxr-verify-live"
SCRIPT_RE = re.compile(r'<script[^>]+src="/(assets/main-[^"]+\.js)"')
CSS_RE = re.compile(r'<link[^>]+href="/(assets/main-[^"]+\.css)"')
EDITOR_CHUNK_RE = re.compile(r"editor_chunk-[A-Za-z0-9_-]+\.js")
CALIB_SHA_RE = re.compile(r'DEFAULT_CALIB_SHA256\s*=\s*["\']([0-9a-f]{64})["\']')
CALIB_PATH = "calib/gxr-default-calib.zip"


@dataclass(frozen=True)
class HttpResult:
    status: int
    body: bytes
    content_type: str = ""
    error: str = ""


Fetcher = Callable[[str, str, float], HttpResult]


def _curl_fetch(curl: str, url: str, method: str, timeout: float) -> HttpResult:
    marker = b"\n__GXR_HTTP_STATUS__:"
    cmd = [
        curl,
        "-sS",
        "-L",
        "--retry",
        "2",
        "--retry-delay",
        "1",
        "--max-time",
        str(max(1, int(timeout))),
        "-A",
        USER_AGENT,
        "-H",
        "Cache-Control: no-cache",
    ]
    if method == "HEAD":
        cmd.extend(["-I", "-o", "/dev/null", "-w", "%{http_code}"])
    else:
        cmd.extend(["-w", "\n__GXR_HTTP_STATUS__:%{http_code}"])
    cmd.append(url)
    try:
        proc = subprocess.run(cmd, capture_output=True, check=False, timeout=timeout + 5.0)  # noqa: S603
    except (subprocess.TimeoutExpired, OSError) as exc:
        return HttpResult(0, b"", error=str(exc))
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip() or f"curl exit {proc.returncode}"
        return HttpResult(0, b"", error=err)
    if method == "HEAD":
        code_txt = proc.stdout.decode("ascii", errors="replace").strip()
        return HttpResult(int(code_txt) if code_txt.isdigit() else 0, b"")
    idx = proc.stdout.rfind(marker)
    if idx < 0:
        return HttpResult(0, b"", error="missing status marker")
    code_txt = proc.stdout[idx + len(marker) :].decode("ascii", errors="replace").strip()
    return HttpResult(int(code_txt) if code_txt.isdigit() else 0, proc.stdout[:idx])


def default_fetch(url: str, method: str = "GET", timeout: float = 15.0) -> HttpResult:
    if curl := shutil.which("curl"):
        return _curl_fetch(curl, url, method, timeout)
    req = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT, "Cache-Control": "no-cache"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
            return HttpResult(resp.status, resp.read() if method == "GET" else b"", resp.headers.get("Content-Type", ""))
    except urllib.error.HTTPError as err:
        return HttpResult(err.code, b"", err.headers.get("Content-Type", "") if err.headers else "")
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return HttpResult(0, b"", error=str(exc))


def read_expected_calib_sha(root: Path = ROOT) -> str | None:
    target = root / "mobile" / "src" / "lib" / "default_calib.ts"
    if not target.is_file():
        return None
    match = CALIB_SHA_RE.search(target.read_text(encoding="utf-8"))
    return match.group(1) if match else None


def parse_index_assets(html: str) -> tuple[str | None, str | None]:
    script = SCRIPT_RE.search(html)
    css = CSS_RE.search(html)
    return (script.group(1) if script else None, css.group(1) if css else None)


def _check_version_json(
    base: str,
    fetcher: Fetcher,
    timeout: float,
    *,
    entry: str | None,
    css: str | None,
    expect_version: str | None,
    expect_build: str | None,
    require_version_json: bool,
) -> tuple[dict[str, object] | None, list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    ver_obj: dict[str, object] | None = None
    ver_resp = fetcher(f"{base}/version.json", "GET", timeout)
    if ver_resp.status == 200:
        try:
            parsed = json.loads(ver_resp.body.decode("utf-8"))
            if isinstance(parsed, dict):
                ver_obj = parsed
            else:
                errors.append(f"{base}/version.json 不是 JSON 对象")
        except json.JSONDecodeError as exc:
            errors.append(f"{base}/version.json JSON 解析失败：{exc}")
    elif ver_resp.status == 0:
        detail = f"（{ver_resp.error}）" if ver_resp.error else ""
        errors.append(f"{base}/version.json 请求失败{detail}")
    elif require_version_json:
        errors.append(f"{base}/version.json 返回 HTTP {ver_resp.status}")
    else:
        warnings.append(f"{base}/version.json 返回 HTTP {ver_resp.status}（旧版构建未内置探针）")

    if ver_obj is not None:
        if entry and ver_obj.get("entry") and ver_obj.get("entry") != entry:
            errors.append(f"{base} version.json entry={ver_obj.get('entry')} 与 index.html {entry} 不一致")
        if css and ver_obj.get("css") and ver_obj.get("css") != css:
            errors.append(f"{base} version.json css={ver_obj.get('css')} 与 index.html {css} 不一致")
        if expect_version and ver_obj.get("version") != expect_version:
            errors.append(f"{base} version={ver_obj.get('version')} != 期望 {expect_version}")
        if expect_build and not str(ver_obj.get("build", "")).startswith(expect_build):
            errors.append(f"{base} build={ver_obj.get('build')} 不匹配期望 {expect_build}")
    elif expect_version or expect_build:
        errors.append(f"{base} 缺少 version.json，无法验证期望版本/提交")
    return (ver_obj, errors, warnings)


def _check_editor_text(
    base: str,
    fetcher: Fetcher,
    timeout: float,
    *,
    entry: str | None,
    ver_obj: dict[str, object] | None,
    expect_text: list[str] | None,
) -> tuple[str | None, list[str]]:
    errors: list[str] = []
    editor_chunk: str | None = None
    if ver_obj and isinstance(ver_obj.get("chunks"), dict):
        raw_editor = ver_obj["chunks"].get("editor")
        if isinstance(raw_editor, str):
            editor_chunk = raw_editor
    if not expect_text:
        return (editor_chunk, errors)
    if not editor_chunk and entry:
        main_js = fetcher(f"{base}/{entry}", "GET", timeout)
        if main_js.status == 200:
            hit = EDITOR_CHUNK_RE.search(main_js.body.decode("utf-8", errors="replace"))
            if hit:
                editor_chunk = f"assets/{hit.group(0)}"
    if not editor_chunk:
        return (None, [f"{base} 未找到 editor_chunk，无法核对文本"])
    chunk_resp = fetcher(f"{base}/{editor_chunk}", "GET", timeout)
    if chunk_resp.status != 200:
        return (editor_chunk, [f"{base}/{editor_chunk} 返回 HTTP {chunk_resp.status}"])
    chunk_text = chunk_resp.body.decode("utf-8", errors="replace")
    for needle in expect_text:
        if needle not in chunk_text:
            errors.append(f"{base}/{editor_chunk} 未包含期望文案：{needle}")
    return (editor_chunk, errors)


def inspect_site(
    base_url: str,
    fetcher: Fetcher = default_fetch,
    *,
    expect_version: str | None = None,
    expect_build: str | None = None,
    expect_text: list[str] | None = None,
    require_version_json: bool = False,
    strict_favicon: bool = False,
    expected_calib_sha: str | None = None,
    timeout: float = 15.0,
) -> tuple[dict[str, object], list[str], list[str]]:
    """探测单个站点，返回 (摘要字典, 错误列表, 警告列表)。"""
    base = base_url.rstrip("/")
    errors: list[str] = []
    warnings: list[str] = []

    home = fetcher(f"{base}/", "GET", timeout)
    if home.status != 200:
        detail = f"（{home.error}）" if home.error else ""
        return ({"url": base, "status": home.status}, [f"{base}/ 返回 HTTP {home.status}{detail}"], warnings)

    entry, css = parse_index_assets(home.body.decode("utf-8", errors="replace"))
    if not entry or not css:
        errors.append(f"{base}/ 缺少 main JS 或 CSS 引用")

    ver_obj, v_errs, v_warns = _check_version_json(
        base,
        fetcher,
        timeout,
        entry=entry,
        css=css,
        expect_version=expect_version,
        expect_build=expect_build,
        require_version_json=require_version_json,
    )
    errors.extend(v_errs)
    warnings.extend(v_warns)

    fav = fetcher(f"{base}/favicon.ico", "HEAD", timeout)
    if fav.status != 200:
        (errors if strict_favicon else warnings).append(f"{base}/favicon.ico 返回 HTTP {fav.status}")

    calib = fetcher(f"{base}/{CALIB_PATH}", "GET" if expected_calib_sha else "HEAD", timeout)
    if calib.status != 200:
        errors.append(f"{base}/{CALIB_PATH} 返回 HTTP {calib.status}")
    elif expected_calib_sha:
        actual_sha = hashlib.sha256(calib.body).hexdigest()
        if actual_sha != expected_calib_sha:
            errors.append(f"{base}/{CALIB_PATH} SHA-256 不匹配：{actual_sha[:12]} != {expected_calib_sha[:12]}")

    editor_chunk, t_errs = _check_editor_text(base, fetcher, timeout, entry=entry, ver_obj=ver_obj, expect_text=expect_text)
    errors.extend(t_errs)

    summary: dict[str, object] = {
        "url": base,
        "status": home.status,
        "version": ver_obj.get("version") if ver_obj else None,
        "build": ver_obj.get("build") if ver_obj else None,
        "entry": entry,
        "css": css,
        "editor_chunk": editor_chunk,
        "favicon_status": fav.status,
        "calib_status": calib.status,
    }
    return (summary, errors, warnings)


def check_parity(summaries: list[dict[str, object]]) -> list[str]:
    """确认所有目标域名提供同一份构建产物。"""
    if len(summaries) < 2:
        return []
    errors: list[str] = []
    ref = summaries[0]
    for key in ("version", "build", "entry", "css"):
        ref_val = ref.get(key)
        for other in summaries[1:]:
            if other.get(key) != ref_val:
                errors.append(f"站点不一致（{key}）：{ref['url']}={ref_val} vs {other['url']}={other.get(key)}")
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="核对 GXR Studio 线上/预览站点构建一致性")
    parser.add_argument("--url", action="append", help="目标站点根 URL（可重复传入；默认检查正式双域名）")
    parser.add_argument("--expect-version", help="期望 version.json 中的 version（如 1.3.0）")
    parser.add_argument("--expect-build", help="期望 version.json 中的短提交前缀")
    parser.add_argument("--expect-text", action="append", default=[], help="期望 editor_chunk 包含的文案（可重复）")
    parser.add_argument("--require-version-json", action="store_true", help="缺少 version.json 视为失败")
    parser.add_argument("--strict", action="store_true", help="等同于要求 version.json 与 favicon.ico 均返回 200")
    parser.add_argument("--check-calib-sha", action="store_true", help="下载默认校准包并核对 SHA-256")
    parser.add_argument("--timeout", type=float, default=15.0, help="单次 HTTP 超时秒数")
    parser.add_argument("--json", action="store_true", dest="as_json", help="以 JSON 输出摘要")
    args = parser.parse_args(argv)

    urls = args.url if args.url else list(DEFAULT_URLS)
    calib_sha = read_expected_calib_sha(ROOT) if args.check_calib_sha else None
    summaries: list[dict[str, object]] = []
    all_errors: list[str] = []
    all_warnings: list[str] = []

    for url in urls:
        summary, errs, warns = inspect_site(
            url,
            expect_version=args.expect_version,
            expect_build=args.expect_build,
            expect_text=args.expect_text,
            require_version_json=args.require_version_json or args.strict,
            strict_favicon=args.strict,
            expected_calib_sha=calib_sha,
            timeout=args.timeout,
        )
        summaries.append(summary)
        all_errors.extend(errs)
        all_warnings.extend(warns)

    all_errors.extend(check_parity(summaries))

    if args.as_json:
        print(json.dumps({"sites": summaries, "warnings": all_warnings, "errors": all_errors}, ensure_ascii=False, indent=2))
    else:
        for s in summaries:
            ver = f"v{s['version']} ({s['build']})" if s.get("version") else "legacy"
            print(
                f"[{'OK' if s.get('status') == 200 else 'ERR'}] {s['url']}  {ver}  "
                f"entry={s.get('entry')}  css={s.get('css')}  favicon={s.get('favicon_status')}  calib={s.get('calib_status')}"
            )
        for w in all_warnings:
            print(f"WARN: {w}")
        for e in all_errors:
            print(f"FAIL: {e}", file=sys.stderr)

    return 1 if all_errors else 0


if __name__ == "__main__":
    sys.exit(main())
