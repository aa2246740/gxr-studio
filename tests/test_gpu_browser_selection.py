"""Ensure macOS test runs never silently fall back to `/Applications/Google Chrome.app`."""

from __future__ import annotations

from pathlib import Path

import pytest

import gpu_support


def _no_pin(tmp_path, monkeypatch):
    """没有 GXR_CHROME、没有运行时，PATH 和候选路径上都放一个“系统浏览器”。"""
    system_browser = tmp_path / "google-chrome"
    system_browser.write_text("#!/bin/sh\n")
    system_browser.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.delenv("GXR_CHROME", raising=False)
    monkeypatch.delenv("GXR_PLAYWRIGHT_RUNTIME", raising=False)
    monkeypatch.setattr(gpu_support, "_REAL_HOME", tmp_path / "home")
    monkeypatch.setattr(gpu_support, "_CANDIDATES", (str(system_browser),))
    gpu_support._pinned_executable.cache_clear()
    return system_browser


def test_macos_never_falls_back_to_the_system_browser(tmp_path, monkeypatch):
    # 本机的 Google Chrome 每次启动都在内置盘复制一份应用，被强杀就留下（2026-11 积了 432 份）。
    _no_pin(tmp_path, monkeypatch)
    monkeypatch.setattr(gpu_support, "_IS_MAC", True)
    assert gpu_support.find_chrome() is None
    monkeypatch.delenv("GXR_REQUIRE_GPU_TEST", raising=False)
    with pytest.raises(pytest.skip.Exception, match="固定版本"):
        gpu_support.require_chrome()
    monkeypatch.setenv("GXR_REQUIRE_GPU_TEST", "1")
    with pytest.raises(pytest.fail.Exception, match="GXR_CHROME"):
        gpu_support.require_chrome()


def test_the_pinned_runtime_is_asked_with_the_real_home(tmp_path, monkeypatch):
    # 真的 runtime.mjs 用 os.homedir() 拼浏览器路径；测试里 HOME 是临时目录（conftest），查询时要用导入时的 HOME。
    if gpu_support.shutil.which("node") is None:
        pytest.skip("没有 Node.js")
    node_dir = Path(gpu_support.shutil.which("node")).parent
    _no_pin(tmp_path, monkeypatch)
    monkeypatch.setenv("PATH", f"{tmp_path}:{node_dir}")
    monkeypatch.setattr(gpu_support, "_IS_MAC", True)
    real_home = tmp_path / "real-home"
    monkeypatch.setattr(gpu_support, "_REAL_HOME", real_home)
    monkeypatch.setenv("HOME", str(tmp_path / "pytest-home"))
    (real_home / "pinned-chromium").parent.mkdir(parents=True)
    (real_home / "pinned-chromium").write_text("#!/bin/sh\n")
    runtime = real_home / ".codex" / "playwright-runtime" / "runtime.mjs"
    runtime.parent.mkdir(parents=True)
    runtime.write_text(
        'import { homedir } from "node:os";\nimport path from "node:path";\n'
        'export const pinnedRuntime = Object.freeze({ executablePath: path.join(homedir(), "pinned-chromium") });\n'
    )
    try:
        assert gpu_support.find_chrome() == str(real_home / "pinned-chromium")
    finally:
        gpu_support._pinned_executable.cache_clear()
