#!/usr/bin/env python3
"""真实 Safari.app（带 WebGPU）一键冒烟脚本（`make safari-smoke`）。

前置条件：macOS Safari 已启用「允许远程自动化」。
隐私约束：绝不打印任何照片文件名、路径、拍摄时间或 EXIF；上传错误一律脱敏；
导出通过拦截 `<a download>.click()` 读取 blob 字节，绝不写入 `~/Downloads`。
"""

from __future__ import annotations

import argparse
import base64
import functools
import http.server
import json
import mimetypes
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DIST = ROOT / "mobile" / "dist"
FORBIDDEN_PORTS = {60887, 18772, 18801, 18802, 18803, 5290}
CHUNK_BYTES = 3 * 1024 * 1024


def _free_port() -> int:
    for _ in range(30):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = int(sock.getsockname()[1])
        if port not in FORBIDDEN_PORTS:
            return port
    raise RuntimeError("找不到可用本地端口")


def _world_readable(paths: list[Path]) -> bool:
    for path in paths:
        try:
            mode = path.stat().st_mode
        except OSError:
            return False
        if not (mode & stat.S_IROTH):
            return False
    return True


def _write_synthetic_jpegs(directory: Path) -> list[Path]:
    """用 Pillow 生成两张可公开的合成 1200x800 JPEG（带 world-readable 权限）。"""
    from PIL import Image, ImageDraw  # 延迟导入，便于 --help 在无 venv 下运行

    out: list[Path] = []
    for idx, bg in enumerate(((42, 68, 96), (92, 58, 48))):
        img = Image.new("RGB", (1200, 800), bg)
        draw = ImageDraw.Draw(img)
        draw.rectangle((140 + idx * 90, 120, 620 + idx * 90, 560), fill=(220, 185, 120))
        draw.ellipse((640 - idx * 60, 220, 1020 - idx * 60, 600), fill=(110, 190, 150))
        target = directory / f"R000920{idx + 1}.JPG"
        img.save(target, format="JPEG", quality=92)
        os.chmod(target, 0o644)
        out.append(target)
    return out


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".wasm": "application/wasm",
        ".json": "application/json; charset=utf-8",
        ".ico": "image/x-icon",
        ".svg": "image/svg+xml",
        ".ttf": "font/ttf",
    }

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return


class _DistServer:
    def __init__(self, dist_dir: Path) -> None:
        self.port = _free_port()
        handler = functools.partial(_QuietHandler, directory=str(dist_dir))
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", self.port), handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"

    def __enter__(self) -> _DistServer:
        self.thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class _SafariClient:
    def __init__(self, base: str, width: int, height: int) -> None:
        self.base = base.rstrip("/")
        self.width = width
        self.height = height
        self.sid: str | None = None
        self.browser_version = "unknown"

    def _call(
        self,
        method: str,
        path: str,
        body: dict[str, object] | None = None,
        timeout: float = 180.0,
        *,
        redact_message: bool = False,
    ) -> object:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
                return json.load(resp).get("value")
        except urllib.error.HTTPError as err:
            try:
                val = json.load(err).get("value", {})
                err_name = str(val.get("error", err.code))
                detail = "" if redact_message else str(val.get("message", ""))[:200]
            except Exception:
                err_name = f"http-{err.code}"
                detail = ""
            suffix = f": {detail}" if detail else ""
            raise RuntimeError(f"webdriver error: {err_name}{suffix}") from None

    def open(self) -> None:
        val = self._call("POST", "/session", {"capabilities": {"alwaysMatch": {"browserName": "safari"}}}, timeout=60.0)
        assert isinstance(val, dict)
        self.sid = str(val["sessionId"])
        caps = val.get("capabilities")
        if isinstance(caps, dict):
            self.browser_version = str(caps.get("browserVersion", "unknown"))
        self._call("POST", f"/session/{self.sid}/timeouts", {"script": 170000})
        self._call("POST", f"/session/{self.sid}/window/rect", {"width": self.width, "height": self.height, "x": 40, "y": 40})

    def close(self) -> None:
        if not self.sid:
            return
        try:
            self._call("DELETE", f"/session/{self.sid}", timeout=15.0)
        except Exception:
            pass
        self.sid = None

    def go(self, url: str) -> None:
        self._call("POST", f"/session/{self.sid}/url", {"url": url}, timeout=60.0)

    def js(
        self,
        script: str,
        args: list[object] | None = None,
        *,
        is_async: bool = False,
        timeout: float = 170.0,
        redact_message: bool = False,
    ) -> object:
        kind = "async" if is_async else "sync"
        return self._call(
            "POST",
            f"/session/{self.sid}/execute/{kind}",
            {"script": script, "args": args or []},
            timeout=timeout,
            redact_message=redact_message,
        )

    def upload(self, selector: str, paths: list[Path]) -> str:
        """world-readable 文件优先走原生 element/value，否则自动回退 base64 DataTransfer（错误全脱敏）。"""
        if _world_readable(paths):
            el = self._call("POST", f"/session/{self.sid}/element", {"using": "css selector", "value": selector}, redact_message=True)
            assert isinstance(el, dict)
            eid = str(next(iter(el.values())))
            try:
                self._call(
                    "POST",
                    f"/session/{self.sid}/element/{eid}/value",
                    {"text": "\n".join(str(p) for p in paths)},
                    timeout=300.0,
                    redact_message=True,
                )
                return f"native ({len(paths)} files)"
            except RuntimeError:
                pass
        self.js("window.__gxrUp = {}; return true;", redact_message=True)
        meta: list[list[object]] = []
        for idx, path in enumerate(paths):
            try:
                mtime_ms = int(path.stat().st_mtime * 1000)
                with path.open("rb") as handle:
                    while buf := handle.read(CHUNK_BYTES):
                        self.js(
                            "(window.__gxrUp[arguments[0]] ||= []).push(arguments[1]); return true;",
                            [idx, base64.b64encode(buf).decode("ascii")],
                            redact_message=True,
                        )
            except OSError:
                raise RuntimeError("读取样本失败（已省略路径）") from None
            meta.append([path.name, mimetypes.guess_type(path.name)[0] or "application/octet-stream", mtime_ms])
        self.js(
            """
            const [sel, meta] = arguments;
            const input = document.querySelector(sel);
            if (!input) throw new Error('missing file input');
            const dt = new DataTransfer();
            meta.forEach(([name, type, mtime], i) => {
              const parts = (window.__gxrUp[i] || []).map((b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
              dt.items.add(new File(parts, name, { type, lastModified: mtime }));
            });
            delete window.__gxrUp;
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return dt.files.length;
            """,
            [selector, meta],
            redact_message=True,
        )
        return f"datatransfer ({len(paths)} files)"


def _start_safaridriver(port: int) -> subprocess.Popen[str]:
    binary = shutil.which("safaridriver")
    if not binary:
        raise RuntimeError("找不到 safaridriver（仅支持 macOS）")
    # 注意：不要传 start_new_session=True（脱离 Aqua 图形会话会导致 safaridriver 无法连上 Safari.app）。
    proc = subprocess.Popen(  # noqa: S603
        [binary, "-p", str(port)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    deadline = time.monotonic() + 15.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"safaridriver 提前退出（{proc.returncode}），请确认 Safari 已开启「允许远程自动化」")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/status", timeout=1.5) as resp:  # noqa: S310
                if resp.status == 200:
                    return proc
        except Exception:
            time.sleep(0.2)
    _stop_proc(proc)
    raise RuntimeError("等待 safaridriver 就绪超时")


def _stop_proc(proc: subprocess.Popen[str] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=10)
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=5)
        except Exception:
            pass


def _load_list_file(spec: str) -> list[Path]:
    try:
        target = Path(spec[1:] if spec.startswith("@") else spec).expanduser().resolve()
        paths = [Path(line.strip()).expanduser().resolve() for line in target.read_text(encoding="utf-8").splitlines() if line.strip()]
    except OSError:
        raise RuntimeError("无法读取样本清单（已省略路径）") from None
    if not paths or not all(p.is_file() for p in paths):
        raise RuntimeError("样本清单为空或包含不存在的文件（已省略路径）")
    return paths


def _run_smoke(client: _SafariClient, url: str, files: list[Path], *, check_export: bool) -> dict[str, object]:
    client.go(url)
    boot = client.js(
        """
        const done = arguments[arguments.length - 1];
        window.__gxrSmokeErrors = [];
        window.addEventListener('error', (e) => window.__gxrSmokeErrors.push('error'));
        window.addEventListener('unhandledrejection', () => window.__gxrSmokeErrors.push('rejection'));
        const deadline = Date.now() + 30000;
        (async () => {
          while (Date.now() < deadline) {
            const app = document.querySelector('.app');
            if (app && app.dataset.core === '1') {
              let gpu = { available: false, f16: false, fallback: null };
              if (navigator.gpu) {
                try {
                  const adapter = await navigator.gpu.requestAdapter();
                  if (adapter) gpu = { available: true, f16: adapter.features.has('shader-f16'), fallback: Boolean(adapter.isFallbackAdapter) };
                } catch {}
              }
              let favStatus = 0;
              try { favStatus = (await fetch('/favicon.ico', { method: 'HEAD' })).status; } catch {}
              let verStatus = 0;
              try { verStatus = (await fetch('/version.json')).status; } catch {}
              return done({ ok: true, gpu, favStatus, verStatus, maxTouch: navigator.maxTouchPoints });
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          done({ ok: false, reason: 'data-core timeout' });
        })();
        """,
        is_async=True,
    )
    assert isinstance(boot, dict)
    if not boot.get("ok"):
        raise RuntimeError(f"Safari 启动失败：{boot.get('reason')}")

    upload_mode = client.upload("input.filepick:not(.calibpick)", files)

    editor = client.js(
        """
        const done = arguments[arguments.length - 1];
        const deadline = Date.now() + 90000;
        (async () => {
          while (Date.now() < deadline) {
            const tile = document.querySelector('.gscroll .cell');
            const app = document.querySelector('.app');
            if (app && app.dataset.screen === 'editor') break;
            if (tile) { tile.click(); await new Promise((r) => setTimeout(r, 250)); }
            await new Promise((r) => setTimeout(r, 200));
          }
          while (Date.now() < deadline) {
            const app = document.querySelector('.app');
            if (app && app.dataset.screen === 'editor' && app.dataset.frame === '1') {
              return done({ ok: true, gpu: app.dataset.gpu || '', screen: app.dataset.screen });
            }
            await new Promise((r) => setTimeout(r, 200));
          }
          const app = document.querySelector('.app');
          done({ ok: false, screen: app?.dataset.screen || '', frame: app?.dataset.frame || '' });
        })();
        """,
        is_async=True,
    )
    assert isinstance(editor, dict)
    if not editor.get("ok"):
        raise RuntimeError(f"未能进入编辑器首帧：{editor}")

    export_info: dict[str, object] | None = None
    if check_export:
        exp = client.js(
            """
            const done = arguments[arguments.length - 1];
            const origClick = HTMLAnchorElement.prototype.click;
            let captured = null;
            HTMLAnchorElement.prototype.click = function() {
              if (this.hasAttribute('download') && this.href && this.href.startsWith('blob:')) {
                captured = this.href;
                return;
              }
              return origClick.apply(this, arguments);
            };
            (async () => {
              try {
                const expBtn =
                  document.querySelector('button.save-btn[data-act="export"]') ||
                  Array.from(document.querySelectorAll('button')).find(
                    (b) => b.offsetParent !== null && (b.textContent || '').trim() === '导出'
                  );
                if (!expBtn) return done({ ok: false, reason: 'no export button' });
                expBtn.click();
                const deadline = Date.now() + 120000;
                while (Date.now() < deadline && !captured) {
                  const dlBtn = Array.from(document.querySelectorAll('button')).find(
                    (b) => b.offsetParent !== null && /下载/.test((b.textContent || '').trim())
                  );
                  if (dlBtn) dlBtn.click();
                  await new Promise((r) => setTimeout(r, 250));
                }
                if (!captured) return done({ ok: false, reason: 'download timeout' });
                const blob = await (await fetch(captured)).blob();
                const buf = new Uint8Array(await blob.arrayBuffer());
                const soi = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8;
                const eoi = buf.length >= 2 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
                const bmp = await createImageBitmap(blob);
                const dims = { w: bmp.width, h: bmp.height };
                bmp.close();
                done({ ok: soi && eoi, bytes: buf.length, type: blob.type, ...dims, soi, eoi });
              } finally {
                HTMLAnchorElement.prototype.click = origClick;
              }
            })();
            """,
            is_async=True,
        )
        assert isinstance(exp, dict)
        export_info = exp
        if not exp.get("ok"):
            raise RuntimeError(f"Safari 导出校验失败：{exp}")

    errors = client.js("return window.__gxrSmokeErrors || [];")
    return {
        "safari_version": client.browser_version,
        "boot": boot,
        "upload_mode": upload_mode,
        "editor": editor,
        "export": export_info,
        "errors": errors,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="真实 Safari.app（WebGPU）一键冒烟校验")
    parser.add_argument("--url", help="目标 URL；省略时自动托管 mobile/dist")
    parser.add_argument("--dist", type=Path, default=DEFAULT_DIST, help="本地静态构建目录（默认 mobile/dist）")
    parser.add_argument("--files", help="样本清单文件路径（每行一个绝对路径，支持 @path）")
    parser.add_argument("--driver-port", type=int, default=0, help="复用已有 safaridriver 端口；0 表示自动拉起并在结束时关闭")
    parser.add_argument("--width", type=int, default=1440)
    parser.add_argument("--height", type=int, default=900)
    parser.add_argument("--no-export", action="store_true", help="跳过导出 blob 校验")
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(argv)

    if sys.platform != "darwin":
        print("safari-smoke 仅支持 macOS。", file=sys.stderr)
        return 2

    driver_proc: subprocess.Popen[str] | None = None
    tmp_dir = tempfile.TemporaryDirectory(prefix="gxr-safari-smoke-")
    os.chmod(tmp_dir.name, 0o755)
    try:
        files = _load_list_file(args.files) if args.files else _write_synthetic_jpegs(Path(tmp_dir.name))
        port = args.driver_port or _free_port()
        if not args.driver_port:
            driver_proc = _start_safaridriver(port)
        client = _SafariClient(f"http://127.0.0.1:{port}", args.width, args.height)
        try:
            if args.url:
                client.open()
                result = _run_smoke(client, args.url, files, check_export=not args.no_export)
            else:
                if not (args.dist / "index.html").is_file():
                    raise RuntimeError("mobile/dist 不存在，请先运行 make mobile-build")
                with _DistServer(args.dist) as server:
                    client.open()
                    result = _run_smoke(client, server.url, files, check_export=not args.no_export)
        finally:
            client.close()
        if args.as_json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            gpu = result["boot"]["gpu"]  # type: ignore[index]
            print(
                f"Safari {result['safari_version']} OK | WebGPU={gpu} | upload={result['upload_mode']} | "
                f"editor={result['editor']} | export={result['export']} | errors={result['errors']}"
            )
        return 1 if result.get("errors") else 0
    except Exception as exc:
        print(f"safari-smoke 失败：{exc}", file=sys.stderr)
        return 1
    finally:
        _stop_proc(driver_proc)
        tmp_dir.cleanup()


if __name__ == "__main__":
    sys.exit(main())
