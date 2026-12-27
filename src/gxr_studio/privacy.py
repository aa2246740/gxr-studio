"""私有字节的目标目录守卫（设计 §5.6 第一道）。

理光字节（相机配方文件、标定包、将来的 blob / 快照 / .gxrkit）只能写到用户自己的应用数据或导出目录。
默认目录都在仓库外面，但 `GXR_STUDIO_HOME`、`GXR_STUDIO_EXPORT` 可以改到任何地方，所以每个会产出私有字节的
入口在写之前都要核对真实目标目录：

1. 取 realpath，逐级往上找 `.git`（目录或文件都算）。找到就拒绝：覆盖主仓库、studio 子仓库和任何 Git 工作区，
   经符号链接进入的也一样；
2. 不能在任何卷根（`GXR_STUDIO_VOLUMES`）、任何当前卡根（含 DCIM）或图库目录之下；登记了写保护的目录
   （发现到的卡根，`audit.protect`）不管调用方传没传，一律算在内；
3. 写的时候（`PrivateDir`）逐级不跟随链接地打开目标目录（`osplat.open_dir_at`：POSIX 的 O_DIRECTORY|O_NOFOLLOW，
   Windows 以父目录句柄为根的相对打开 + 拒绝重解析点），之后的创建、读回、删除、改名、整体替换全部相对这个目录句柄进行，
   删除和改名按句柄做；每次改动之前再核对句柄的真实路径：检查之后有人把目录换成链接，也写不进去；
4. 拒绝时不写半个文件，报"无法导出到这个文件夹。请选择其他文件夹。"，`detail` 写原因。

忽略规则和提交前检查（`scripts/private_bytes.py`）只是辅助，这里才是防线。
"""

from __future__ import annotations

import ctypes
import os
import secrets
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterable, Iterator

from . import audit, osplat
from .observe import log

MESSAGE = "无法导出到这个文件夹。请选择其他文件夹。"
_HOST_IS_DARWIN = osplat.HOST_IS_DARWIN  # 真实宿主；不看运行中可能被改动的 sys.platform


class PrivatePathError(Exception):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code, self.message, self.detail = code, MESSAGE, detail


def _real(path: str | os.PathLike[Any]) -> Path:
    return Path(os.path.realpath(os.path.abspath(os.fspath(path))))


def _within(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def git_worktree_of(path: str | os.PathLike[Any]) -> Path | None:
    """`path`（取 realpath 以后）或它的任何一级上级里有 `.git`（目录或文件）就返回那一级。"""
    real = _real(path)
    for d in (real, *real.parents):
        if os.path.lexists(d / ".git"):
            return d
    return None


def forbidden_for(settings: Any, card_roots: Iterable[str | os.PathLike[Any]] = ()) -> list[Path]:
    """卷根、当前卡根和图库目录：私有字节不能落在这些目录下面。"""
    out = [Path(p) for p in settings.volumes_roots]
    out += [Path(p) for p in card_roots]
    out.append(Path(settings.library_dir))
    return out


def check_private_dir(path: str | os.PathLike[Any], purpose: str, forbidden: Iterable[str | os.PathLike[Any]] = ()) -> Path:
    """核对 `path` 能不能放私有字节；能就返回它的 realpath，不能抛 `PrivatePathError`。目录不存在也可以检查。"""
    real = _real(path)
    repo = git_worktree_of(real)
    if repo is not None:
        raise PrivatePathError("private_path_in_repository", f"{purpose}: {real} 在 Git 工作区 {repo} 里")
    for root in [*forbidden, *audit.protected_roots()]:
        froot = _real(root)
        if _within(real, froot):
            raise PrivatePathError("private_path_forbidden", f"{purpose}: {real} 在受保护的目录 {froot} 下")
    return real


def fd_path(fd: int) -> str | None:
    """目录 fd 现在的真实路径（见 `osplat.fd_path`）。拿不到返回 None。"""
    return osplat.fd_path(fd)


def _open_dir_nofollow(real: Path) -> int:
    """从根开始逐级不跟随链接打开（不存在就排他创建那一级）。任何一级是链接都失败。"""
    fd = osplat.open_dir(real.anchor)
    try:
        for part in real.parts[1:]:
            try:
                nfd = osplat.open_dir_at(fd, part)
            except FileNotFoundError:
                osplat.mkdir_at(fd, part)
                nfd = osplat.open_dir_at(fd, part)
            os.close(fd)
            fd = nfd
    except BaseException:
        os.close(fd)
        raise
    return fd


def _rmtree_at(dfd: int, name: str, check: Any = None) -> None:
    """相对目录 fd 删掉一项（是目录就整棵删）；不跟随任何链接，链接本身被删掉。
    `check(fd)` 在每次删除之前核对实际使用的父目录 fd 还在允许的位置（被移走就停下）。"""
    if check is not None:
        check(dfd)
    st = osplat.lstat_at(dfd, name)
    if not osplat.is_real_dir(st):  # 文件和链接（包括 Windows 的目录联接）：删它本身，按句柄，不跟随
        osplat.unlink_at(dfd, name)
        return
    with audit.relative_to(dfd):
        fd = osplat.open_dir_at(dfd, name)
    try:
        for child in osplat.listdir_fd(fd):
            _rmtree_at(fd, child, check)
    finally:
        os.close(fd)
    if check is not None:
        check(dfd)
    osplat.rmdir_at(dfd, name)


def _exchange_at(dfd: int, a: str, b: str) -> bool:
    """macOS：renameatx_np(RENAME_SWAP) 在同一个目录 fd 下一次对调两个名字。不支持返回 False。"""
    if not _HOST_IS_DARWIN:
        return False
    try:
        fn = ctypes.CDLL(None, use_errno=True).renameatx_np
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
    except (OSError, AttributeError):
        return False
    return bool(fn(dfd, os.fsencode(a), dfd, os.fsencode(b), 2) == 0)


def _parts(rel: str) -> list[str]:
    parts = rel.split("/")
    if not rel or rel.startswith("/") or any(p in ("", ".", "..") for p in parts):
        raise PrivatePathError("private_name_invalid", f"文件名不合法：{rel}")
    return parts


class PrivateDir:
    """已经核对过的私有目录能力（设计 §5.6）。两个平台同一套实现：目录句柄和逐级不跟随链接的打开都来自 `osplat`
    （POSIX 是 `dir_fd` + `O_NOFOLLOW`，Windows 是以父目录句柄为根的 `NtCreateFile` + 拒绝重解析点，删除和改名按句柄）。

    打开时：`check_private_dir` 核对，再按 realpath 从根逐级 O_DIRECTORY|O_NOFOLLOW 打开（核对之后被换成链接就打不开）。
    之后的所有读写都相对持有的目录 fd；每次改动之前 `verify()`：fd 的真实路径必须还是核对过的那个，而且仍然合格。
    """

    def __init__(self, path: str | os.PathLike[Any], purpose: str, forbidden: Iterable[str | os.PathLike[Any]] = ()) -> None:
        self.purpose = purpose
        self.forbidden = [Path(f) for f in forbidden]
        self.real = check_private_dir(path, purpose, self.forbidden)
        try:
            self.fd = _open_dir_nofollow(self.real)
        except OSError as exc:
            raise PrivatePathError("private_path_changed", f"{purpose}: 无法按不跟随链接的方式打开 {self.real}（{exc.strerror}）") from exc
        try:
            self.verify()
        except BaseException:
            os.close(self.fd)
            raise

    def __enter__(self) -> "PrivateDir":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1

    @contextmanager
    def child(self, name: str) -> Iterator[PrivateDir]:
        """固定子目录的句柄能力。子目录不解析为另一条根路径，也不跟随链接。"""
        _parts(name)
        if "/" in name:
            raise PrivatePathError("private_name_invalid", "私有子目录名称不能带路径")
        self.verify()
        with self._at(f"{name}/.guard", create=True) as (dfd, _leaf):
            self.check_fd(dfd)
            child = object.__new__(PrivateDir)
            child.purpose, child.forbidden = self.purpose, self.forbidden
            child.real, child.fd = self.real / name, os.dup(dfd)
            try:
                child.verify()
                yield child
            finally:
                child.close()

    def verify(self) -> None:
        now = fd_path(self.fd)
        if now is None or _real(now) != self.real:
            raise PrivatePathError("private_path_changed", f"{self.purpose}: 目录在检查之后变了（{now}）")
        check_private_dir(now, self.purpose, self.forbidden)

    def check_fd(self, fd: int) -> None:
        """核对实际要用的那个目录 fd（不只是最外层）：它现在的真实位置必须还在核对过的目录里面，而且仍然合格
        （不在任何 Git 工作区、卡根或其他禁止目录下）。子目录在打开之后被整个移走，也在这里拦下。"""
        now = fd_path(fd)
        if now is None:
            raise PrivatePathError("private_path_changed", f"{self.purpose}: 拿不到目录的真实位置")
        real = _real(now)
        if not _within(real, self.real):
            raise PrivatePathError("private_path_changed", f"{self.purpose}: 目录在检查之后被移到了 {real}")
        check_private_dir(real, self.purpose, self.forbidden)

    @contextmanager
    def _at(self, rel: str, create: bool = False) -> Iterator[tuple[int, str]]:
        """相对路径 → (父目录 fd, 最后一级名字)。中间每一级都不跟随链接；`create` 时缺的目录排他创建。"""
        parts = _parts(rel)
        opened: list[int] = []
        fd = self.fd
        try:
            for part in parts[:-1]:
                with audit.relative_to(fd):
                    try:
                        nfd = osplat.open_dir_at(fd, part)
                    except FileNotFoundError:
                        if not create:
                            raise
                        self.check_fd(fd)  # 建目录之前：这一级父目录还在原处
                        osplat.mkdir_at(fd, part)
                        nfd = osplat.open_dir_at(fd, part)
                opened.append(nfd)
                fd = nfd
            # 审计钩子的 open 事件不带 dir_fd：把 fd 本身交给它，事件发生时再解析真实目录（不用早先存下的路径字符串）
            with audit.relative_to(fd):
                yield fd, parts[-1]
        finally:
            for o in reversed(opened):
                os.close(o)

    def exists(self, rel: str) -> bool:
        try:
            with self._at(rel) as (dfd, name):
                osplat.lstat_at(dfd, name)
            return True
        except FileNotFoundError:
            return False

    def names(self, rel: str) -> list[str]:
        """按实际目录句柄列名字，不跟随中间目录的链接。"""
        with self._at(f"{rel}/.entries") as (dfd, _name):
            self.check_fd(dfd)
            return osplat.listdir_fd(dfd)

    def read(self, rel: str) -> bytes:
        with self._at(rel) as (dfd, name):
            self.check_fd(dfd)
            fd = osplat.open_file_at(dfd, name)
            with os.fdopen(fd, "rb") as fh:
                return fh.read()

    def write(self, rel: str, data: bytes) -> None:
        """排他创建一个新文件（已存在就失败，不覆盖），写完 fsync。"""
        self._write_exclusive(rel, data)

    def _write_exclusive(self, rel: str, data: bytes, created_flag: list[bool] | None = None) -> None:
        self.verify()
        with self._at(rel, create=True) as (dfd, name):
            self.check_fd(dfd)  # 创建之前核对最终要用的父目录 fd
            fd = osplat.open_file_at(dfd, name, create=True)
            if created_flag is not None:
                created_flag[0] = True
            try:
                try:
                    view = memoryview(data)
                    while view:
                        self.check_fd(dfd)  # 每次写字节之前（复审 A1a R3-P2-01）
                        n = os.write(fd, view)
                        if n <= 0:
                            raise OSError("write returned 0")
                        view = view[n:]
                        self.check_fd(dfd)  # 每次写完：写的同时目录被移走也拦得住
                    _full_sync(fd)
                    self.check_fd(dfd)
                except PrivatePathError as exc:
                    raise self._moved_while_writing(fd, exc) from exc
            finally:
                os.close(fd)

    def _moved_while_writing(self, fd: int, exc: PrivatePathError) -> PrivatePathError:
        """文件已经创建、父目录在写的过程中被移到了别处：把这个文件里已经写进去的字节清空（只动自己打开的文件，
        不再对已经移走的那个目录做删除、改名等目录操作），在错误里写清楚留下了什么。"""
        where = fd_path(fd) or "（拿不到位置）"
        try:
            os.ftruncate(fd, 0)
            _full_sync(fd)
            left = f"已把写进去的字节清空，那里留下一个 0 字节的文件：{where}"
        except OSError as err:
            left = f"没能清空写进去的字节（{err.strerror}），文件：{where}"
        return PrivatePathError("private_path_changed", f"{exc.detail}；{left}（不再对已移走的目录做删除等操作）")

    def replace_file(self, rel: str, data: bytes) -> None:
        """原子替换一个文件：同目录写临时文件、fsync、改名、同步目录。失败不留本次创建的临时文件。"""
        parts = _parts(rel)
        tmp = "/".join([*parts[:-1], f".{parts[-1]}.{secrets.token_hex(6)}.tmp"])
        created = [False]
        try:
            self._write_exclusive(tmp, data, created)
            self.verify()
            with self._at(rel) as (dfd, name):
                self.check_fd(dfd)
                osplat.rename_at(dfd, tmp.rsplit("/", 1)[-1], name)
                osplat.sync_dir(dfd)
        except BaseException as exc:
            if created[0] and not (isinstance(exc, PrivatePathError) and exc.code == "private_path_changed"):
                self.remove(tmp)
            raise

    def remove(self, rel: str) -> None:
        """删掉一项（目录整棵删）；不存在就什么都不做。"""
        self.verify()
        try:
            with self._at(rel) as (dfd, name):
                _rmtree_at(dfd, name, self.check_fd)
        except FileNotFoundError:
            pass

    def rename(self, old: str, new: str) -> None:
        """本目录这一层里改名（两个名字都不带 /）。"""
        _parts(old), _parts(new)
        if "/" in old or "/" in new:
            raise PrivatePathError("private_name_invalid", f"只能在这一层改名：{old} → {new}")
        self.verify()
        self.check_fd(self.fd)
        osplat.rename_at(self.fd, old, new)

    def swap_in(self, new: str, root: str) -> None:
        """用 `new` 整体换掉 `root`（两者都在本目录这一层）。优先原子对调；不支持时退回 root→root.old、new→root，
        两步之间被打断由 `store.recover_interrupted_swaps` 恢复。"""
        _parts(new), _parts(root)
        self.verify()
        self.check_fd(self.fd)
        if not self.exists(root):
            osplat.rename_at(self.fd, new, root)
        elif _exchange_at(self.fd, new, root):
            self.remove(new)  # 对调之后 new 这个名字下是旧的那份
        else:
            old = root + ".old"
            self.remove(old)
            osplat.rename_at(self.fd, root, old)
            osplat.rename_at(self.fd, new, root)
            self.remove(old)
        osplat.sync_dir(self.fd)


def private_write(
    directory: str | os.PathLike[Any], name: str, data: bytes, purpose: str, forbidden: Iterable[str | os.PathLike[Any]] = ()
) -> Path:
    """把私有字节原子写进 `directory/name`（按已核对的目录 fd）。检查之后目录被换成链接或换了位置：拒绝，不留半个文件。"""
    if not name or "/" in name or name in (".", ".."):
        raise PrivatePathError("private_name_invalid", f"{purpose}: 文件名不合法")
    with PrivateDir(directory, purpose, forbidden) as d:
        d.replace_file(name, data)
        return d.real / name


def _full_sync(fd: int) -> None:
    osplat.full_fsync(fd)


def startup_check(settings: Any) -> dict[str, str | None]:
    """启动时核对应用数据和导出目录。不挡启动（JPEG 导出不是私有字节），只记日志；真正的拒绝在每次写私有字节之前。"""
    out: dict[str, str | None] = {}
    for purpose, path in (("home_dir", settings.home_dir), ("export_dir", settings.export_dir)):
        try:
            check_private_dir(path, purpose, forbidden_for(settings))
            out[purpose] = None
        except PrivatePathError as exc:
            out[purpose] = exc.code
            log.event(30, "private_dir_rejected", purpose=purpose, code=exc.code)
    return out
