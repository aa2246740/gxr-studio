"""Node 导入 .ts 的版本门槛。类型剥离从 Node 22.18 起可用。"""

from __future__ import annotations

import subprocess


def node_can_strip_types(node: str) -> bool:
    out = subprocess.run([node, "-p", "process.versions.node"], capture_output=True, text=True, check=True).stdout
    major, minor = (int(part) for part in out.split(".")[:2])
    return (major, minor) >= (22, 18)
