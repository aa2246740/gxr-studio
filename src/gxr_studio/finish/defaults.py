"""边框与日期戳的全局默认配置读写（从 finish/serve.py 拆出，保持行预算）。"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

from ..render.params import EditError


def defaults_path(home: Path) -> Path:
    return Path(home) / "finish-defaults.json"


def time_ns() -> int:
    return int(datetime.now().timestamp() * 1_000_000_000)


def load_defaults_snapshot(home: Path) -> tuple[Any, Any, str]:
    """一次读取默认装饰配置与版本号，供缓存键和渲染共享同一快照。"""
    from .spec import factory_frame, factory_stamp, parse_stamp, stored_frame

    path = defaults_path(home)
    if not path.is_file():
        return factory_frame(), factory_stamp(), "0"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return factory_frame(), factory_stamp(), "0"
    if not isinstance(raw, dict):
        return factory_frame(), factory_stamp(), "0"
    frame = stored_frame(raw.get("frame")) or factory_frame()
    try:
        stamp = parse_stamp(raw.get("stamp")) or factory_stamp()
    except EditError:
        stamp = factory_stamp()
    try:
        ver = str(int(raw.get("rev") or 0))
    except (ValueError, TypeError):
        ver = "0"
    return frame, stamp, ver


def load_defaults(home: Path) -> tuple[Any, Any]:
    return load_defaults_snapshot(home)[:2]


def save_defaults(home: Path, frame: Any, stamp: Any) -> dict[str, Any]:
    path = defaults_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"frame": frame, "stamp": stamp, "rev": int(time_ns())}
    if path.is_file():
        try:
            old = json.loads(path.read_text(encoding="utf-8"))
            payload["rev"] = int(old.get("rev") or 0) + 1
        except (OSError, ValueError, TypeError):
            payload["rev"] = 1
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return payload


def defaults_token(home: Path) -> str:
    """默认装饰的版本。列表链接和图像缓存都带上它，改默认值后旧图失效。"""
    return load_defaults_snapshot(home)[2]
