"""按 pytest worker 复用的 Vite 开发服务器池与 Chromium launchServer 代理管理。

避免每个浏览器用例重复冷启动 Vite（加循环 node -e 探测）和冷启动 Chrome 进程；
所有共享进程均在 atexit 时按进程组优雅关闭。
"""

from __future__ import annotations

import atexit
import json
import os
import signal
import socket
import subprocess
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SHARED_RUNTIME = Path(__file__).resolve().parent / "shared_runtime.mjs"
BROKER_SCRIPT = Path(__file__).resolve().parent / "chromium_broker.mjs"

_VITE_POOL: dict[tuple[str, str], tuple[subprocess.Popen[str], int, Path]] = {}
_BROKER: tuple[subprocess.Popen[str], str] | None = None
_ATEXIT_REGISTERED = False


FORBIDDEN_PORTS = {60887, 18772, 18801, 18802, 18803, 5290}


def _free_port() -> int:
    for _ in range(30):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = int(sock.getsockname()[1])
        if port not in FORBIDDEN_PORTS:
            return port
    raise RuntimeError("no free port outside forbidden set")


def _stop_group(proc: subprocess.Popen[str] | None, *, wait_s: float = 10.0) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        proc.wait(timeout=wait_s)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            return
        proc.wait(timeout=5)


def _cleanup_all() -> None:
    global _BROKER
    if _BROKER is not None:
        proc, _url = _BROKER
        _BROKER = None
        if proc.stdin is not None:
            try:
                proc.stdin.close()
            except OSError:
                pass
        _stop_group(proc, wait_s=8.0)
    for _key, (proc, _port, _log) in list(_VITE_POOL.items()):
        _stop_group(proc, wait_s=8.0)
    _VITE_POOL.clear()


def _register_cleanup() -> None:
    global _ATEXIT_REGISTERED
    if not _ATEXIT_REGISTERED:
        atexit.register(_cleanup_all)
        _ATEXIT_REGISTERED = True


def _wait_http_ready(url: str, timeout_s: float = 60.0) -> bool:
    """用单个 node 子进程循环轮询 Vite 端口就绪（遵守 pytest 离线进程约定，同时避免多次拉起 node）。"""
    script = (
        "const [url, limitMs] = process.argv.slice(1);"
        "const deadline = Date.now() + Number(limitMs);"
        "(async () => {"
        "  while (Date.now() < deadline) {"
        "    try { const r = await fetch(url); if (r.ok) process.exit(0); } catch {}"
        "    await new Promise((r) => setTimeout(r, 120));"
        "  }"
        "  process.exit(1);"
        "})();"
    )
    proc = subprocess.run(
        ["node", "-e", script, url, str(int(timeout_s * 1000))],
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout_s + 10,
    )
    return proc.returncode == 0


def get_vite(samples_dir: Path | None, *, default_calib: str | None = None) -> tuple[str, Path]:
    """返回可复用的 Vite 基址与日志路径，按 (samples_dir, GXR_MOBILE_DEFAULT_CALIB) 分桶。"""
    _register_cleanup()
    calib_mode = os.environ.get("GXR_MOBILE_DEFAULT_CALIB", "") if default_calib is None else default_calib
    key = (str(samples_dir) if samples_dir is not None else "", calib_mode)
    existing = _VITE_POOL.get(key)
    if existing is not None:
        proc, port, log = existing
        if proc.poll() is None:
            return f"http://127.0.0.1:{port}", log
        _VITE_POOL.pop(key, None)

    port = _free_port()
    env = os.environ.copy()
    if samples_dir is not None:
        env["GXR_MOBILE_SAMPLES"] = str(samples_dir)
    if default_calib is not None:
        env["GXR_MOBILE_DEFAULT_CALIB"] = default_calib
    log_dir = Path(tempfile.gettempdir()) / "gxr-shared-vite"
    log_dir.mkdir(parents=True, exist_ok=True)
    log = log_dir / f"vite-{os.getpid()}-{port}.log"
    vite_bin = REPO / "mobile" / "node_modules" / "vite" / "bin" / "vite.js"
    with log.open("w", encoding="utf-8") as stream:
        proc = subprocess.Popen(
            ["node", str(vite_bin), "--host", "127.0.0.1", "--port", str(port), "--strictPort"],
            cwd=REPO / "mobile",
            env=env,
            stdout=stream,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    base_url = f"http://127.0.0.1:{port}"
    if not _wait_http_ready(f"{base_url}/", timeout_s=60.0):
        tail = log.read_text(encoding="utf-8", errors="replace")[-2000:] if log.is_file() else ""
        _stop_group(proc)
        raise RuntimeError(f"shared vite did not answer on {base_url}\n{tail}")
    _VITE_POOL[key] = (proc, port, log)
    return base_url, log


def get_chromium_broker(real_runtime: Path, real_home: Path) -> str | None:
    """按需启动当前 worker 的共享 Chromium launchServer 代理，返回 HTTP 地址。"""
    global _BROKER
    if os.environ.get("GXR_SHARED_CHROMIUM") == "0":
        return None
    _register_cleanup()
    if _BROKER is not None:
        proc, url = _BROKER
        if proc.poll() is None:
            return url
        _BROKER = None

    env = {**os.environ, "HOME": str(real_home)}
    proc = subprocess.Popen(
        ["node", str(BROKER_SCRIPT), str(real_runtime)],
        cwd=REPO,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        start_new_session=True,
    )
    assert proc.stdout is not None
    line = proc.stdout.readline().strip()
    if not line:
        _stop_group(proc)
        return None
    try:
        port = int(json.loads(line)["port"])
    except (ValueError, KeyError, json.JSONDecodeError):
        _stop_group(proc)
        return None
    if port <= 0:
        _stop_group(proc)
        return None
    url = f"http://127.0.0.1:{port}"
    _BROKER = (proc, url)
    return url


def runtime_for_driver(real_runtime: Path, real_home: Path, *, shared: bool = True) -> tuple[Path, dict[str, str]]:
    """返回传给节点驱动的 runtime 路径与附带环境变量。"""
    env = {**os.environ, "HOME": str(real_home)}
    if not shared or os.environ.get("GXR_SHARED_CHROMIUM") == "0":
        return real_runtime, env
    broker_url = get_chromium_broker(real_runtime, real_home)
    if broker_url is None:
        return real_runtime, env
    env["GXR_REAL_PLAYWRIGHT_RUNTIME"] = str(real_runtime)
    env["GXR_CHROMIUM_BROKER_URL"] = broker_url
    return SHARED_RUNTIME, env
