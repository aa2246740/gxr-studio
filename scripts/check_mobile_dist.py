#!/usr/bin/env python3
"""静态核验 mobile 生产构建产物（mobile/dist）。

左移自 Makefile 零散 shell 校验与 tests/test_mobile_dev_guard.py：
- M001：禁止 __dev 端点与 __devTrace/installDevTrace 调试钩子进入生产包；
- M002：禁止文件名或目录名含 ricoh（不区分大小写）或内容含 ricoh.png / Ricoh_logo；
- M003：12 个内置字体及 OFL/LICENSE 许可文件必须齐全；
- M004：favicon.ico 必须存在且为合法 ICO 头（00 00 01 00，长度 > 22）；
- M005：version.json 必须存在、版本号与 pyproject.toml 一致、entry/css/chunks 均指向实际文件。

支持 --dist 指向任意临时目录，测试无需再修改仓库里的 mobile/dist 或重跑 4 遍 tsc。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

REQUIRED_FONT_STEMS: tuple[str, ...] = (
    "AtkinsonHyperlegible-Regular",
    "AtkinsonHyperlegible-OFL",
    "CourierPrime-Regular",
    "CourierPrime-OFL",
    "DSEG7Classic-Regular",
    "DSEG-LICENSE",
    "Inter-Regular",
    "Inter-OFL",
    "Inter-SemiBold",
    "PatrickHand-Regular",
    "PatrickHand-OFL",
)

FORBIDDEN_DEV_TOKENS: tuple[bytes, ...] = (b"__dev", b"__devTrace", b"installDevTrace")
FORBIDDEN_RICOH_CONTENT: tuple[bytes, ...] = (b"ricoh.png", b"Ricoh_logo")
ICO_MAGIC = b"\x00\x00\x01\x00"


def _pyproject_version(pyproject: Path) -> str | None:
    if not pyproject.is_file():
        return None
    text = pyproject.read_text(encoding="utf-8")
    match = re.search(r'^version\s*=\s*"([^"]+)"', text, re.M)
    return match.group(1) if match else None


def _check_version_json(dist: Path, pyproject: Path) -> list[str]:
    ver_path = dist / "version.json"
    if not ver_path.is_file():
        return ["M005 version.json: missing mobile/dist/version.json"]
    try:
        ver = json.loads(ver_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"M005 version.json: invalid JSON ({exc})"]
    errors: list[str] = []
    expected_ver = _pyproject_version(pyproject)
    if not isinstance(ver.get("version"), str) or ver["version"] == "unknown":
        errors.append(f"M005 version.json: invalid version {ver.get('version')!r}")
    elif expected_ver is not None and ver["version"] != expected_ver:
        errors.append(f"M005 version.json: version {ver['version']!r} != pyproject.toml {expected_ver!r}")
    if not isinstance(ver.get("build"), str) or not ver["build"]:
        errors.append(f"M005 version.json: missing build id ({ver.get('build')!r})")
    for field_name in ("entry", "css"):
        val = ver.get(field_name)
        if not isinstance(val, str) or not (dist / val).is_file():
            errors.append(f"M005 version.json: {field_name} missing ({val!r})")
    chunks = ver.get("chunks")
    if not isinstance(chunks, dict) or set(chunks.keys()) != {"grid", "editor"}:
        errors.append(f"M005 version.json: chunks must be grid/editor ({chunks!r})")
    else:
        for key, rel_chunk in chunks.items():
            if not isinstance(rel_chunk, str) or not (dist / rel_chunk).is_file():
                errors.append(f"M005 version.json: chunk {key!r} missing ({rel_chunk!r})")
    return errors


def check_dist(dist: Path, pyproject: Path = ROOT / "pyproject.toml") -> list[str]:
    """核验 dist 目录，返回违规条目列表（空列表代表通过）。"""
    errors: list[str] = []
    if not dist.is_dir():
        return [f"M000 {dist}: dist directory is missing"]

    for entry in sorted(dist.rglob("*")):
        rel = entry.relative_to(dist).as_posix()
        if entry.is_dir():
            if "ricoh" in entry.name.lower():
                errors.append(f"M002 {rel}: Ricoh asset directory name leaked into mobile/dist")
            continue
        if not entry.is_file():
            continue
        if "ricoh" in entry.name.lower():
            errors.append(f"M002 {rel}: Ricoh asset filename leaked into mobile/dist")
        raw = entry.read_bytes()
        for token in FORBIDDEN_DEV_TOKENS:
            if token in raw:
                errors.append(f"M001 {rel}: dev token {token.decode('ascii')!r} leaked into mobile/dist")
        for needle in FORBIDDEN_RICOH_CONTENT:
            if needle in raw:
                errors.append(f"M002 {rel}: Ricoh asset content {needle.decode('ascii')!r} leaked into mobile/dist")

    assets_dir = dist / "assets"
    asset_names = [p.name for p in assets_dir.iterdir() if p.is_file()] if assets_dir.is_dir() else []
    for stem in REQUIRED_FONT_STEMS:
        if not any(name.startswith(stem) for name in asset_names):
            errors.append(f"M003 assets/{stem}*: missing font or licence in mobile/dist/assets")

    favicon = dist / "favicon.ico"
    if not favicon.is_file():
        errors.append("M004 favicon.ico: missing mobile/dist/favicon.ico")
    else:
        fav_bytes = favicon.read_bytes()
        if len(fav_bytes) <= 22 or fav_bytes[:4] != ICO_MAGIC:
            errors.append("M004 favicon.ico: invalid or empty favicon.ico header")

    errors.extend(_check_version_json(dist, pyproject))
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="静态核验 mobile/dist 生产产物")
    parser.add_argument("--dist", type=Path, default=ROOT / "mobile" / "dist", help="待检查的 dist 目录")
    parser.add_argument("--pyproject", type=Path, default=ROOT / "pyproject.toml", help="核对版本号用的 pyproject.toml")
    args = parser.parse_args(argv)
    errors = check_dist(args.dist, args.pyproject)
    if errors:
        for line in errors:
            print(line, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
