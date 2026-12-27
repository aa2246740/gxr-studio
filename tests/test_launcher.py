"""新手启动方式和设置里的开发用标定入口：文件在、能执行、内容对。

真正双击、点按钮的效果在浏览器走查里核对（research/studio_integration/）。
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

STUDIO = Path(__file__).resolve().parents[1]
COMMAND = STUDIO / "GXR Studio.command"


def test_command_file_is_double_clickable():
    text = COMMAND.read_text(encoding="utf-8")
    assert text.startswith("#!/bin/bash\n")
    assert os.access(COMMAND, os.X_OK), "双击要能执行：chmod +x"
    bash = "bash"
    if os.name == "nt":
        git = shutil.which("git")
        assert git is not None, "Windows 的启动脚本语法检查需要 Git for Windows"
        bash = str(Path(git).resolve().parents[1] / "bin" / "bash.exe")
        assert Path(bash).is_file(), bash
    checked = subprocess.run([bash, "-n", COMMAND.as_posix()], capture_output=True, timeout=30)
    assert checked.returncode == 0, checked.stdout + checked.stderr
    assert text.index("uv sync --frozen") < text.index("uv run --frozen gxr-studio")  # 先装依赖，再启动
    assert 'cd "$(dirname "$0")"' in text  # 从任意位置双击都在 studio/ 里干活
    assert '"$@"' in text  # 终端里可以加 --no-browser 等参数
