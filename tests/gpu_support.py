"""显卡一致性测试：默认用无头 Chrome 的软件适配器（SwiftShader）跑 web/assets/gpu/engine.js，读回像素给 Python 比。

不需要显卡，CI 上也能跑。浏览器用固定版本的 Playwright Chromium（GXR_CHROME 或运行时里的那份），
找不到时跳过；设了 `GXR_REQUIRE_GPU_TEST=1`（CI）时找不到就失败。
本机显式设 `GXR_GPU_BACKEND=dawn` 时可走零浏览器 Node + Dawn 真机快车道（可选依赖装在 `tools/dawn/`，
或由 `GXR_DAWN_MODULE` 指定已安装的 `webgpu/index.js`）；默认仍为 `chrome`。
页面和数据由这里起的本机 HTTP 服务提供，只听 127.0.0.1，测试结束就关。
"""

from __future__ import annotations

import functools
import io
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import numpy as np
import pytest
from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "web" / "assets" / "gpu" / "engine.js"
HARNESS = Path(__file__).resolve().parent / "support" / "gpu_harness.mjs"
DAWN_RUNNER = Path(__file__).resolve().parent / "support" / "dawn_runner.mjs"
DAWN_DEFAULT_MODULE = ROOT / "tools" / "dawn" / "node_modules" / "webgpu" / "index.js"
PAGE = b'<!doctype html><meta charset="utf-8"><script type="module" src="/harness.mjs"></script>'
TYPES = {".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png"}

# Linux 和 Windows 上的系统浏览器查找（Windows 适配暂停，代码保留）。macOS 不用，见 find_chrome。
_CANDIDATES = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
)
_PATH_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome")
# 导入时的 HOME，和 conftest.REAL_HOME 一样：测试里会把 HOME 换成临时目录。
_REAL_HOME = Path.home()
_IS_MAC = sys.platform == "darwin"
_PINNED_PATH_SCRIPT = "const m = await import(process.argv[1]); process.stdout.write(String(m.pinnedRuntime?.executablePath ?? ''));"


def pinned_runtime() -> Path:
    """固定版本的 Playwright 运行时（runtime.mjs）。GXR_PLAYWRIGHT_RUNTIME 优先。"""
    configured = os.environ.get("GXR_PLAYWRIGHT_RUNTIME")
    return Path(configured) if configured else _REAL_HOME / ".codex" / "playwright-runtime" / "runtime.mjs"


@functools.cache
def _pinned_executable(runtime: str) -> str | None:
    """问运行时它固定的 Chromium 在哪（pinnedRuntime.executablePath）；没有运行时或 Node 就是 None。

    runtime.mjs 按 os.homedir() 拼路径，而测试里 HOME 已换成临时目录，所以子进程用真的 HOME。
    运行时用 file:// 地址导入：它只在 argv[1] 等于自己的地址时才跑命令行入口，这样不会混进输出。
    """
    node = shutil.which("node")
    if node is None or not Path(runtime).is_file():
        return None
    env = {**os.environ, "HOME": str(_REAL_HOME)}
    if sys.platform == "win32":
        env["USERPROFILE"] = str(_REAL_HOME)
    try:
        result = subprocess.run(  # noqa: S603
            [node, "--input-type=module", "-e", _PINNED_PATH_SCRIPT, Path(runtime).as_uri()],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
            env=env,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    path = result.stdout.strip()
    return path if result.returncode == 0 and path and Path(path).is_file() else None


def find_chrome() -> str | None:
    """测试用的 Chrome：GXR_CHROME，否则固定版本 Playwright 运行时里的 Chromium。

    macOS 上不再退回本机装的 Google Chrome。它每次启动都会把整个应用复制到内置盘的系统临时目录
    （code_sign_clone，约 1.4 GB），进程没有正常退出时副本就留下（2026-11 积了 432 份）。
    Linux 和 Windows 仍按原来的顺序找系统浏览器（CI 的 Linux 任务靠它）。
    """
    env = os.environ.get("GXR_CHROME")
    if env:
        return env
    pinned = _pinned_executable(str(pinned_runtime()))
    if pinned:
        return pinned
    if _IS_MAC:
        return None
    for name in _PATH_NAMES:
        path = shutil.which(name)
        if path:
            return path
    for path in _CANDIDATES:
        if Path(path).is_file():
            return path
    return None


def require_chrome() -> str:
    if os.environ.get("GXR_PLAYWRIGHT_RUNTIME") and not os.environ.get("GXR_CHROME"):
        pytest.fail("设置 GXR_PLAYWRIGHT_RUNTIME 后必须显式设置 GXR_CHROME，禁止退回系统浏览器。")
    chrome = find_chrome()
    if chrome is None:
        if os.environ.get("GXR_REQUIRE_GPU_TEST") == "1":
            pytest.fail("GXR_REQUIRE_GPU_TEST=1，但找不到固定版本的 Chromium（设 GXR_CHROME）")
        pytest.skip("本机没有固定版本的 Chromium（设 GXR_CHROME 或装好 Playwright 运行时），跳过显卡一致性测试")
    return chrome


def gpu_backend() -> str:
    """选择显卡一致性测试后端：默认 chrome（SwiftShader），可选 dawn（零浏览器 Node + Dawn）。"""
    raw = os.environ.get("GXR_GPU_BACKEND", "").strip().lower()
    if not raw or raw == "chrome":
        return "chrome"
    if raw == "dawn":
        return "dawn"
    pytest.fail(f"未知的 GXR_GPU_BACKEND={raw!r}，只支持 chrome 或 dawn")


def _resolve_dawn_path(raw: str) -> Path | None:
    p = Path(raw).expanduser()
    if p.is_file():
        return p
    if p.is_dir():
        for cand in (p / "index.js", p / "node_modules" / "webgpu" / "index.js"):
            if cand.is_file():
                return cand
    return None


def find_dawn_module() -> Path | None:
    """定位可选的 webgpu（Dawn）入口文件：GXR_DAWN_MODULE 优先，其次仓库内 tools/dawn/。"""
    configured = os.environ.get("GXR_DAWN_MODULE", "").strip()
    if configured:
        return _resolve_dawn_path(configured)
    return DAWN_DEFAULT_MODULE if DAWN_DEFAULT_MODULE.is_file() else None


def require_dawn() -> tuple[str, Path]:
    """要求 Node.js 与 webgpu（Dawn）模块均就绪；显式指定无效 GXR_DAWN_MODULE 时直接失败。"""
    node = shutil.which("node")
    if node is None:
        if os.environ.get("GXR_REQUIRE_GPU_TEST") == "1":
            pytest.fail("GXR_GPU_BACKEND=dawn 且 GXR_REQUIRE_GPU_TEST=1，但找不到 node")
        pytest.skip("GXR_GPU_BACKEND=dawn，但本机没有 node，跳过显卡一致性测试")
    configured = os.environ.get("GXR_DAWN_MODULE", "").strip()
    mod = find_dawn_module()
    if mod is None:
        if configured:
            pytest.fail(f"GXR_DAWN_MODULE 指向的路径不存在有效 webgpu/index.js：{configured}")
        msg = "GXR_GPU_BACKEND=dawn，但未安装可选 Dawn 依赖（运行 `make dawn-setup` 或设置 GXR_DAWN_MODULE）"
        if os.environ.get("GXR_REQUIRE_GPU_TEST") == "1":
            pytest.fail(msg)
        pytest.skip(msg)
    return node, mod


def _decode_rgba(raw_bytes: bytes, orientation: str) -> tuple[int, int, bytes]:
    with Image.open(io.BytesIO(raw_bytes)) as img:
        if orientation == "from-image":
            img = ImageOps.exif_transpose(img)
        rgba = img.convert("RGBA")
        return rgba.width, rgba.height, rgba.tobytes()


class _Server:
    def __init__(self, files: dict[str, bytes], harness: Path = HARNESS, *, allow_decode: bool = False) -> None:
        self.files = {"/": PAGE, "/harness.mjs": harness.read_bytes(), "/engine.js": ENGINE.read_bytes(), **files}
        self.allow_decode = allow_decode
        self.results: dict[str, tuple[int, int, bytes]] = {}
        self.kinds: dict[str, str] = {}
        self.done = threading.Event()
        self.summary: dict[str, Any] = {}
        self.progress: dict[str, Any] = {}
        self.requests: list[str] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send_decoded(self, raw: bytes, orientation: str) -> None:
                w, h, rgba = _decode_rgba(raw, orientation)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("X-Image-Width", str(w))
                self.send_header("X-Image-Height", str(h))
                self.send_header("Content-Length", str(len(rgba)))
                self.end_headers()
                self.wfile.write(rgba)

            def do_GET(self) -> None:  # noqa: N802
                url = urlparse(self.path)
                path = url.path
                outer.requests.append(path)
                if outer.allow_decode and path == "/_decode":
                    q = parse_qs(url.query)
                    raw = outer.files.get(q.get("path", [""])[0])
                    if raw is None:
                        self.send_error(404)
                        return
                    self._send_decoded(raw, q.get("orientation", ["none"])[0])
                    return
                body = outer.files.get(path)
                if body is None:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", TYPES.get(Path(path).suffix, "text/html" if path == "/" else "application/octet-stream"))
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:  # noqa: N802
                url = urlparse(self.path)
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                if outer.allow_decode and url.path == "/_decode":
                    q = parse_qs(url.query)
                    self._send_decoded(body, q.get("orientation", ["none"])[0])
                    return
                if url.path.startswith("/result/"):
                    q = parse_qs(url.query)
                    key = url.path[len("/result/") :]
                    outer.results[key] = (int(q["w"][0]), int(q["h"][0]), body)
                    outer.kinds[key] = q.get("fmt", ["u8"])[0]
                elif url.path == "/progress":
                    outer.progress = json.loads(body)
                elif url.path == "/done":
                    outer.summary = json.loads(body or b"{}")
                    outer.done.set()
                self.send_response(204)
                self.end_headers()

        class Server(ThreadingHTTPServer):
            daemon_threads = True
            request_queue_size = 64

        self.httpd = Server(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self) -> _Server:
        self.thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.httpd.server_address[1]}/"


def _collect_results(srv: _Server) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    print(json.dumps(srv.summary))
    out: dict[str, np.ndarray] = {}
    for key, (w, h, body) in srv.results.items():
        if srv.kinds.get(key) == "f32":
            out[key] = np.frombuffer(body, np.float32).reshape(h, w, 4).copy()
        else:
            out[key] = np.frombuffer(body, np.uint8).reshape(h, w, 4)[..., :3].copy()
    return out, srv.summary


def _run_engine_dawn(
    tmp_path: Path, files: dict[str, bytes], cases: list[dict[str, Any]], timeout: float, harness: Path
) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    node, dawn_mod = require_dawn()
    files = {**files, "/cases.json": json.dumps(cases).encode()}
    log_path = tmp_path / "dawn.log"
    with _Server(files, harness, allow_decode=True) as srv, log_path.open("wb") as stderr:
        cmd = [node, str(DAWN_RUNNER), srv.url, str(harness), str(ENGINE), str(dawn_mod)]
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=stderr)  # noqa: S603
        try:
            deadline = time.monotonic() + timeout
            while not srv.done.wait(min(0.1, max(0.0, deadline - time.monotonic()))):
                if proc.poll() is not None or time.monotonic() >= deadline:
                    break
            finished, exit_code = srv.done.is_set(), proc.poll()
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=10)
        detail = log_path.read_text(encoding="utf-8", errors="replace")[-6000:]
        if not finished:
            context = {"phase": srv.progress, "completed": list(srv.results), "requests": srv.requests, "exit_code": exit_code}
            reason = "显卡一致性 Dawn 宿主提前退出" if exit_code is not None else "显卡一致性 Dawn 页面超时没有结束"
            pytest.fail(f"{reason}\n{json.dumps(context, ensure_ascii=False)}\n{detail}")
        if "error" in srv.summary:
            if os.environ.get("GXR_REQUIRE_GPU_TEST") != "1" and "no WebGPU adapter" in srv.summary["error"]:
                pytest.skip("这台机器的 Dawn 拿不到 WebGPU 适配器")
            pytest.fail(f"页面出错：{srv.summary['error']}\n{detail}")
        return _collect_results(srv)


def run_engine(
    tmp_path: Path, files: dict[str, bytes], cases: list[dict[str, Any]], timeout: float = 180.0, harness: Path = HARNESS
) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    """跑一组用例，返回 {用例 id: (h, w, 3) uint8} 和页面的总结（适配器信息或错误）。"""
    if gpu_backend() == "dawn":
        return _run_engine_dawn(tmp_path, files, cases, timeout, harness)
    chrome = require_chrome()
    files = {**files, "/cases.json": json.dumps(cases).encode()}
    args = [
        chrome,
        "--headless=new",
        f"--user-data-dir={tmp_path / 'chrome'}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        # 与现有浏览器驱动相同：临时 HOME 下不让 macOS Chrome 等待系统钥匙串。
        "--use-mock-keychain",
        "--password-store=basic",
        "--enable-unsafe-webgpu",
        "--enable-unsafe-swiftshader",
        "--use-angle=swiftshader",
        "--use-webgpu-adapter=swiftshader",
    ]
    if sys.platform.startswith("linux") and os.environ.get("CI"):
        args += ["--no-sandbox", "--disable-dev-shm-usage"]
    if sys.platform == "win32":
        # Windows 的 WebGPU 初始化先向 ANGLE 取 D3D11 设备；ANGLE 用 WARP，WebGPU 仍选 SwiftShader。
        args += [
            "--use-gl=angle",
            "--use-angle=d3d11-warp",
            "--enable-logging",
            f"--log-file={tmp_path / 'chrome-internal.log'}",
        ]
    with _Server(files, harness) as srv, (tmp_path / "chrome.log").open("wb") as stderr:
        proc = subprocess.Popen([*args, srv.url], stdout=subprocess.DEVNULL, stderr=stderr)  # noqa: S603
        try:
            deadline = time.monotonic() + timeout
            while not srv.done.wait(min(0.1, max(0.0, deadline - time.monotonic()))):
                if proc.poll() is not None or time.monotonic() >= deadline:
                    break
            finished, exit_code = srv.done.is_set(), proc.poll()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=10)
        detail = (tmp_path / "chrome.log").read_text(encoding="utf-8", errors="replace")[-6000:]
        internal = tmp_path / "chrome-internal.log"
        if internal.is_file():
            detail += internal.read_text(encoding="utf-8", errors="replace")[-10000:]
        if not finished:
            context = {"phase": srv.progress, "completed": list(srv.results), "requests": srv.requests, "exit_code": exit_code}
            reason = "显卡一致性浏览器提前退出" if exit_code is not None else "显卡一致性页面超时没有结束"
            pytest.fail(f"{reason}\n{json.dumps(context, ensure_ascii=False)}\n{detail}")
        if "error" in srv.summary:
            if os.environ.get("GXR_REQUIRE_GPU_TEST") != "1":
                if "no WebGPU adapter" in srv.summary["error"]:
                    pytest.skip("这台机器的 Chrome 拿不到 WebGPU 软件适配器")
                if (
                    sys.platform.startswith("linux")
                    and "WebGPUSwapBufferProvider" in detail
                    and ("SharedImageStub: Unable to create shared image" in detail or "Could not find SharedImageBackingFactory" in detail)
                ):
                    pytest.skip("Linux 无头 Chrome 无法为 WebGPU 画布建立 SharedImage，由 macOS/真显卡环境强制跑")
            pytest.fail(f"页面出错：{srv.summary['error']}\n{detail}")
        return _collect_results(srv)
