#!/usr/bin/env python3
"""使用 Apple `container` CLI 在干净 Linux 容器中跑仓库检查（`make linux-check`）。"""

from __future__ import annotations

import argparse
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_IMAGE = "python:3.14-slim"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="通过 Apple container CLI 启动干净 Linux 环境运行检查")
    parser.add_argument("--image", default=os.environ.get("GXR_LINUX_IMAGE", DEFAULT_IMAGE), help=f"容器镜像（默认 {DEFAULT_IMAGE}）")
    default_cmd = (
        "apt-get update -qq && apt-get install -y -qq git util-linux >/dev/null "
        "&& pip install -q uv && uv sync --frozen "
        "&& uv run --frozen ruff check src tests scripts "
        "&& uv run --frozen pytest -q tests/test_run_tests.py tests/test_verify_infra.py"
    )
    parser.add_argument("--cmd", default=default_cmd, help="容器内执行的 shell 命令")
    parser.add_argument("--cpus", type=int, default=4)
    parser.add_argument("--memory", default="4g")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    binary = shutil.which("container")
    if not binary:
        print("找不到 Apple container CLI（macOS 可通过 Homebrew 安装 container）。", file=sys.stderr)
        return 2

    status = subprocess.run([binary, "system", "status"], capture_output=True, text=True, check=False)  # noqa: S603
    if status.returncode != 0 and not args.dry_run:
        print("Apple container 服务未启动，请先运行 `container system start`。", file=sys.stderr)
        return 2

    # 仅只读挂载仓库并复制到容器临时目录，避免 Linux `.venv` 污染宿主机 macOS 工作树。
    excludes = "--exclude=.venv --exclude=node_modules --exclude=core/target --exclude=mobile/dist"
    inner = (
        f"rm -rf /tmp/gxr-work && mkdir -p /tmp/gxr-work "
        f"&& tar -C /src {excludes} -cf - . | tar -C /tmp/gxr-work -xf - "
        f"&& cd /tmp/gxr-work && {args.cmd}"
    )
    cmd = [
        binary,
        "run",
        "--rm",
        "--cpus",
        str(args.cpus),
        "--memory",
        args.memory,
        "--volume",
        f"{ROOT}:/src:ro",
        args.image,
        "sh",
        "-lc",
        inner,
    ]
    if args.dry_run:
        print(shlex.join(cmd))
        return 0
    return subprocess.run(cmd, check=False).returncode  # noqa: S603


if __name__ == "__main__":
    sys.exit(main())
