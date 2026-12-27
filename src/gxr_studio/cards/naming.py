"""导入落盘时的目标主名与冲突检查（从 importer 拆出，保持源文件不超过 800 行）。

同目录同主名（不同扩展名、不同大小写或已有不同来源的 `.gxrs.json`）不能共用侧车，必须整对加 `_<sha8>` 改名；
但上次中断后留下的同内容文件与匹配来源的侧车仍直接复用，保持续传幂等。
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, cast

from ..library import sidecar as sc


def stem_key(name: str) -> str | None:
    low = name.lower()
    if low.endswith(sc.SUFFIX):
        return low[: -len(sc.SUFFIX)]
    if os.path.splitext(low)[1] in (".dng", ".jpg"):
        return os.path.splitext(low)[0]
    return None


def folder_stems(lib: Any, folder: str, run: Any = None) -> dict[str, set[str]]:
    if run is not None and folder in run.folder_stems:
        return cast(dict[str, set[str]], run.folder_stems[folder])
    stems: dict[str, set[str]] = {}
    dir_path = lib.abspath(folder)
    if dir_path.is_dir():
        try:
            with os.scandir(dir_path) as it:
                for entry in it:
                    key = stem_key(entry.name)
                    if key is not None:
                        stems.setdefault(key, set()).add(entry.name)
        except OSError:
            pass
    if run is not None:
        run.folder_stems[folder] = stems
    return stems


def _sidecar_matches_shot(lib: Any, sc_path: Path, items: list[Any]) -> bool:
    if not lib.is_local(sc_path):
        return False
    want_dng = next((s.sha256 for s in items if s.card_file.kind == "dng"), None)
    want_jpg = next((s.sha256 for s in items if s.card_file.kind == "jpg"), None)
    try:
        old = sc.read(sc_path)
    except sc.SidecarCorrupt:
        return False
    src = old.get("source")
    return isinstance(src, dict) and src.get("dng_sha256") == want_dng and src.get("jpg_sha256") == want_jpg


def _same_entry(a: Path, b: Path) -> bool:
    try:
        return a.samefile(b)
    except OSError:
        return False


def conflicts(lib: Any, folder: str, stem: str, items: list[Any], stems: dict[str, set[str]] | None = None) -> tuple[bool, dict[str, bool]]:
    same: dict[str, bool] = {}
    conflict = False
    incoming: dict[str, Path] = {}
    for s in items:
        ext = Path(s.card_file.relpath).suffix
        fname = f"{stem}{ext}"
        rel = f"{folder}/{fname}"
        dest = lib.abspath(rel)
        incoming[fname.lower()] = dest
        if not dest.exists():
            same[s.card_file.kind] = False
            continue
        existing = lib.current_sha(rel)  # 按磁盘上现在的内容；不在图库里的（链接到卡上）、读不准的都不算"同内容"
        if existing == s.sha256:
            same[s.card_file.kind] = True
        else:
            conflict = True
    if conflict:
        return True, same
    want_sc = f"{stem}{sc.SUFFIX}"
    want_sc_path = lib.abspath(f"{folder}/{want_sc}")
    existing_names = set((stems or {}).get(stem.lower(), ()))
    if want_sc_path.exists():
        existing_names.add(want_sc)
    for name in existing_names:
        entry_path = lib.abspath(f"{folder}/{name}")
        if not entry_path.exists():
            continue  # 悬空链接交给目标路径 check_write / os.replace 处理，不留在目录里拖垮重建
        low = name.lower()
        if low.endswith(sc.SUFFIX):
            same_sc = name == want_sc or (low == want_sc.lower() and _same_entry(entry_path, want_sc_path))
            if not same_sc or not _sidecar_matches_shot(lib, entry_path, items):
                return True, same
        else:
            inc_path = incoming.get(low)
            if inc_path is None or (name != inc_path.name and not _same_entry(entry_path, inc_path)):
                return True, same
    return False, same


def resolve_destination(lib: Any, folder: str, stem: str, items: list[Any], main_sha: str, run: Any = None) -> tuple[str, dict[str, bool]]:
    """-> (最终主名, {kind: 目标位置上已经是同内容文件})。冲突时整对一起加 _<sha8>。"""
    stems = folder_stems(lib, folder, run)
    conflict, same = conflicts(lib, folder, stem, items, stems)
    if not conflict:
        return stem, same
    for width in (8, 12, 16, 64):
        candidate = f"{stem}_{main_sha[:width]}"
        conflict, same = conflicts(lib, folder, candidate, items, stems)
        if not conflict:
            return candidate, same
    raise RuntimeError(f"找不到可用的文件名：{folder}/{stem}")
