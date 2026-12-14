#!/usr/bin/env python3
"""并行运行全部静态检查（lint、type、security、架构边界、左移守卫）并输出分步耗时。

默认把互不依赖的静态检查分到多核并行执行：
- darwin 与 win32 两次 mypy 使用独立缓存目录，避免互相覆写缓存；
- 支持 ``--dist`` 顺带核验 ``mobile/dist``（当生产构建已就绪时）；
- 支持 ``--only <group>`` 只跑某一组（如 ``type``、``lint``、``security``）。
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class CheckSpec:
    name: str
    group: str
    cmd: tuple[str, ...]


def _mypy_cache_root() -> Path:
    base = os.environ.get("MYPY_CACHE_DIR")
    if base:
        return Path(base)
    return Path(tempfile.gettempdir()) / "gxr-studio-mypy-cache"


def _lint_imports_cmd(py: str) -> tuple[str, ...]:
    """解析真正执行契约检查的 lint-imports 可执行文件（禁止使用空跑的 python -m importlinter.cli）。"""
    py_path = Path(py)
    candidates = (
        [py_path.with_name("lint-imports.exe"), py_path.with_name("lint-imports")]
        if sys.platform == "win32"
        else [py_path.with_name("lint-imports")]
    )
    for cand in candidates:
        if cand.is_file():
            return (str(cand),)
    found = shutil.which("lint-imports")
    if found:
        return (found,)
    return (py, "-c", "import sys; from importlinter.cli import lint_imports_command; sys.exit(lint_imports_command())")


def build_specs(*, include_dist: bool = False) -> list[CheckSpec]:
    py = sys.executable
    mypy_root = _mypy_cache_root()
    darwin_cache = str(mypy_root / "darwin")
    win32_cache = str(mypy_root / "win32")
    specs = [
        CheckSpec("ruff-check", "lint", (py, "-m", "ruff", "check", "src", "tests", "scripts")),
        CheckSpec("ruff-format", "lint", (py, "-m", "ruff", "format", "--check", "src", "tests", "scripts")),
        CheckSpec("lint-redaction", "lint", (py, "scripts/lint_test_redaction.py")),
        CheckSpec("lint-guards", "lint", (py, "scripts/lint_static_guards.py")),
        CheckSpec("mypy-darwin", "type", (py, "-m", "mypy", "--cache-dir", darwin_cache)),
        CheckSpec("mypy-win32", "type", (py, "-m", "mypy", "--platform", "win32", "--cache-dir", win32_cache)),
        CheckSpec("scan-secrets", "security", (py, "scripts/scan_secrets.py")),
        CheckSpec("bandit", "security", (py, "-m", "bandit", "-q", "-r", "src/gxr_studio", "-c", "pyproject.toml")),
        CheckSpec("dead-flags", "repo", (py, "scripts/dead_flags.py")),
        CheckSpec("private-bytes", "repo", (py, "scripts/private_bytes.py", "--tracked")),
        CheckSpec("check-agents-md", "repo", (py, "scripts/check_agents_md.py")),
        CheckSpec("large-files", "repo", (py, "scripts/large_files.py")),
        CheckSpec("export-openapi", "repo", (py, "scripts/export_openapi.py", "--check")),
        CheckSpec("check-frontend", "repo", (py, "scripts/check_frontend.py")),
        CheckSpec("lint-imports", "arch", _lint_imports_cmd(py)),
        CheckSpec("deptry", "arch", (py, "-m", "deptry", "src")),
        CheckSpec("vulture", "arch", (py, "-m", "vulture", "src/gxr_studio")),
        CheckSpec(
            "pylint-dup",
            "arch",
            (py, "-m", "pylint", "--disable=all", "--enable=duplicate-code", "--ignore-patterns=.*\\.pyi", "src/gxr_studio"),
        ),
    ]
    if include_dist:
        specs.append(CheckSpec("mobile-dist", "dist", (py, "scripts/check_mobile_dist.py")))
        specs.append(CheckSpec("private-bytes-dist", "dist", (py, "scripts/private_bytes.py", "--dist")))
    return specs


def _run_one(spec: CheckSpec, root: Path = ROOT) -> tuple[CheckSpec, int, float, str]:
    t0 = time.perf_counter()
    env = dict(os.environ)
    src_dir = root / "src"
    if root.resolve() != ROOT.resolve() and src_dir.is_dir():
        existing = env.get("PYTHONPATH", "")
        env["PYTHONPATH"] = f"{src_dir}{os.pathsep}{existing}" if existing else str(src_dir)
    proc = subprocess.run(
        spec.cmd,
        cwd=root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    elapsed = time.perf_counter() - t0
    output = (proc.stdout or "") + (proc.stderr or "")
    return spec, proc.returncode, elapsed, output


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="并行运行 GXR Studio 全部静态检查")
    parser.add_argument("--root", type=Path, default=ROOT, help="待检查的仓库根目录（默认本仓库）")
    parser.add_argument("--workers", type=int, default=min(6, os.cpu_count() or 4), help="并发线程数")
    parser.add_argument("--dist", action="store_true", help="同时校验 mobile/dist 与其私有字节")
    parser.add_argument("--only", action="append", choices=("lint", "type", "security", "repo", "arch", "dist"), help="仅运行指定分组")
    args = parser.parse_args(argv)

    root = args.root.resolve()
    specs = build_specs(include_dist=args.dist)
    if args.only:
        allowed = set(args.only)
        specs = [s for s in specs if s.group in allowed]

    wall0 = time.perf_counter()
    results: list[tuple[CheckSpec, int, float, str]] = []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(_run_one, spec, root) for spec in specs]
        for fut in as_completed(futures):
            results.append(fut.result())
    wall = time.perf_counter() - wall0

    results.sort(key=lambda item: item[2], reverse=True)
    failed = [r for r in results if r[1] != 0]
    time_sum = sum(r[2] for r in results)
    top = ", ".join(f"{s.name}={dt:.2f}s" for s, _rc, dt, _out in results[:5])
    print(f"[static] {len(results)} 项检查完成：墙钟 {wall:.2f}s，分项耗时和 {time_sum:.2f}s，失败 {len(failed)}（最慢：{top}）", flush=True)
    for spec, rc, dt, output in failed:
        print(f"\n--- FAILED: {spec.name} (rc={rc}, {dt:.2f}s) ---", file=sys.stderr)
        if output.strip():
            print(output.rstrip(), file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
