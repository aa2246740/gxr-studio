"""图库里的副本坏了，用卡上原件修好（复审 A1a P1-03、P2-01）。

索引说某个位置存的是这份内容，但那个文件不在了、被等长替换、被截断或被改写：这次从卡上读到、核对过的
同一份内容，放回索引记着的原位置。原位置上被改过的文件不删，改名成 `<原名>.modified-<时间>` 留在旁边。
索引不用改（SHA 本来就对），照片的编辑记录和照片 id 都不变。

发布前在隐藏暂存区再次核验普通文件属性与 SHA-256（拒绝坏暂存件，避免把坏字节发布到目标位），并设时间戳与
`os.fsync(fd)`（面向掉电场景，避免重命名后的目录项指向未落盘数据块）；发布后由 `lib.note_verified` 复核并写入
`filecheck`，通过后再对目录执行 `_sync_dir`。
"""

from __future__ import annotations

import hashlib
import os
import stat
from datetime import datetime
from pathlib import Path
from typing import Any


def _prepare_staged(path: Path, expected_sha: str, mtime_ns: int) -> bool:
    """在替换目标位之前，确认暂存路径是普通文件、字节哈希相符、设好时间戳并刷盘。"""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return False
        digest = hashlib.sha256()
        total = 0
        while True:
            block = os.read(fd, 1 << 20)
            if not block:
                break
            digest.update(block)
            total += len(block)
        if total != st.st_size or digest.hexdigest() != expected_sha:
            return False
        if os.utime in os.supports_fd:
            os.utime(fd, ns=(mtime_ns, mtime_ns))
        else:
            os.utime(path, ns=(mtime_ns, mtime_ns))
        os.fsync(fd)
        st_after = os.fstat(fd)
        st_path = os.lstat(path)
        return (
            (st_after.st_dev, st_after.st_ino, st_after.st_size) == (st.st_dev, st.st_ino, st.st_size)
            and stat.S_ISREG(st_path.st_mode)
            and (
                st_path.st_dev,
                st_path.st_ino,
                st_path.st_size,
                st_path.st_mtime_ns,
                st_path.st_ctime_ns,
            )
            == (st_after.st_dev, st_after.st_ino, st_after.st_size, st_after.st_mtime_ns, st_after.st_ctime_ns)
        )
    except OSError:
        return False
    finally:
        os.close(fd)


def restore_damaged(lib: Any, staged: list[Any], known: dict[str, str], progress: Any, log: dict[str, Any]) -> int:
    """`staged` 里内容在索引中有记录、但图库里没有一份完好副本的，放回原位置；从 `staged` 移到 `known`。
    返回修好的文件数。`log` 是导入日志里这次的公共字段。"""
    fixed = 0
    for s in list(staged):
        damaged = lib.damaged_paths(s.sha256)
        if not damaged or lib.sha_in_library(s.sha256, s.size):
            continue  # 索引里没有这份内容（是新照片），或者另有一份完好的（是重复）
        rel = damaged[0]
        lib.check_write(rel)  # 按真实路径核对：原位置经链接指到卡上时不修（调用方记成没导入）
        if not _prepare_staged(s.path, s.sha256, s.card_file.mtime_ns):
            try:
                s.path.unlink(missing_ok=True)
            except OSError:
                pass
            staged.remove(s)
            progress.verify_failed.append(s.card_file.relpath)
            continue
        dest = lib.abspath(rel)
        dest.parent.mkdir(parents=True, exist_ok=True)
        kept = None
        if os.path.lexists(dest):
            kept = dest.with_name(f"{dest.name}.modified-{datetime.now().strftime('%Y%m%dT%H%M%S%f')}")
            os.replace(dest, kept)
        try:
            os.replace(s.path, dest)
        except BaseException:
            if kept is not None and not os.path.lexists(dest):
                try:
                    os.replace(kept, dest)
                except OSError:
                    pass
            try:
                s.path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        staged.remove(s)
        if not lib.note_verified(rel, s.sha256):  # 放回去以后读回来不是原件（如并发篡改）：立刻撤回，不算修好
            try:
                dest.unlink(missing_ok=True)
            except OSError:
                pass
            _sync_dir(dest.parent)
            progress.verify_failed.append(s.card_file.relpath)
            continue
        _sync_dir(dest.parent)
        progress.add(copied_files=1, bytes_copied=s.size)
        lib.log(
            {
                **log,
                "type": "restored",
                "card_relpath": s.card_file.relpath,
                "sha256": s.sha256,
                "dest": rel,
                "kept_modified": kept.name if kept else None,
            }
        )
        known[s.card_file.relpath] = s.sha256
        fixed += 1
    return fixed


def _sync_dir(path: Any) -> None:
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)
