"""导入后在后台给 RAW+JPG 的照片生成 HDR 版本，作为派生文件放在图库的 `.studio/hdr/` 里。

    <图库>/.studio/hdr/<shot_id 前两位>/<shot_id>-v<版本>.jpg         单图 HDR JPG（主图 = 相机 JPG 原样，加增益图）
    <图库>/.studio/hdr/<shot_id 前两位>/<shot_id>-v<版本>.json        单图做不了时的原因（对不齐、RAW 读不出来…）
    <图库>/.studio/hdr/<shot_id 前两位>/<shot_id>-pair-v<版本>.jpg    半格一对第 2 张的 HDR JPG
    <图库>/.studio/hdr/<shot_id 前两位>/<shot_id>-pair-v<版本>.json   半格一对第 2 张做不了时的原因

和缩略图同一种约定：按内容哈希（shot_id）命名、只是缓存、删掉会重新生成。不放在日期文件夹里：那里的每个 JPG
重建索引时都会被当成一张照片。原 JPG 和 DNG 只以 `rb` 读，不改名、不改时间。

写入走和私有字节一样的路径：先按真实路径核对图库位置（`Library.check_write`），再用 `privacy.PrivateDir`
按不跟随链接的方式打开 `.studio/hdr`，之后的创建、改名都相对这个目录句柄，每次之前再核对一次；卡根一律禁止。
任何一步失败只记日志，不影响导入，也不影响"这张卡上的照片都已导入"的判断（这个任务在导入结束之后才开始）。
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .. import privacy
from ..library.store import Library, LibraryPathRefused
from ..observe import log
from ..raw import RawDecodeError, open_dng
from .container import ContainerError
from .gain import HdrUnsupported, Params, RawLuma, hdr_from_camera_jpeg, pair_raw_luma, raw_luma

VERSION = 2  # 重新核对旧缓存的拍摄信息和局部对应关系
PAIR_VERSION = 1  # 半格一对使用独立键，忽略 P0 前旧版写下的单图 `-v2.json`
DIR = ".studio/hdr"
PURPOSE = "hdr"

READY = "ready"
UNSUPPORTED = "unsupported"
PENDING = "pending"
NONE = "none"


def _rel(shot_id: str, ext: str, *, pair: bool = False) -> str:
    suffix = f"pair-v{PAIR_VERSION}" if pair else f"v{VERSION}"
    return f"{shot_id[:2]}/{shot_id}-{suffix}{ext}"


def hdr_path(lib: Library, shot_id: str, *, pair: bool = False) -> Path:
    return lib.abspath(DIR) / _rel(shot_id, ".jpg", pair=pair)


def status_path(lib: Library, shot_id: str, *, pair: bool = False) -> Path:
    return lib.abspath(DIR) / _rel(shot_id, ".json", pair=pair)


def eligible(shot: dict[str, Any]) -> bool:
    from ..halfframe_pairs import has_pair_raw, is_pair_second

    files = shot.get("files") or {}
    if is_pair_second(shot):
        return "jpg" in files and has_pair_raw(shot)
    if shot.get("diptych"):
        return False
    return "jpg" in files and "dng" in files


def status_of(lib: Library, shot: dict[str, Any]) -> str:
    """ready / unsupported / pending（有 RAW+JPG，还没做）/ none（没有 RAW 或没有 JPG）。"""
    from ..halfframe_pairs import is_pair_second

    if not eligible(shot):
        return NONE
    sid = str(shot["shot_id"])
    pair = is_pair_second(shot)
    if hdr_path(lib, sid, pair=pair).is_file():
        return READY
    if status_path(lib, sid, pair=pair).is_file():
        return UNSUPPORTED
    return PENDING


def _open_dir(lib: Library) -> privacy.PrivateDir:
    lib.check_write(f"{DIR}/x")
    return privacy.PrivateDir(lib.abspath(DIR), PURPOSE, lib.card_roots)


def _store(lib: Library, shot_id: str, ext: str, data: bytes, *, pair: bool = False) -> None:
    with _open_dir(lib) as d:
        d.replace_file(_rel(shot_id, ext, pair=pair), data)


def _load_raw(lib: Library, shot: dict[str, Any]) -> RawLuma:
    from ..halfframe_compose import pair_half_shots, pair_orientation_and_half
    from ..halfframe_pairs import has_pair_raw, is_pair_second

    if is_pair_second(shot):
        if not has_pair_raw(shot):
            raise HdrUnsupported("no_raw", "半格一对缺少源 RAW 文件")
        ori, first_half = pair_orientation_and_half(shot)
        s1, s2 = pair_half_shots(shot)
        first_jpg_rec = s1["files"].get("jpg")
        first_jpeg = lib.abspath(first_jpg_rec["relpath"]).read_bytes() if isinstance(first_jpg_rec, dict) else None
        dng1 = open_dng(lib.abspath(s1["files"]["dng"]["relpath"]))
        try:
            dng2 = open_dng(lib.abspath(s2["files"]["dng"]["relpath"]))
        except BaseException:
            dng1.release()
            raise
        return pair_raw_luma(dng1, dng2, first_half=first_half, orientation=ori, first_jpeg=first_jpeg)
    return raw_luma(open_dng(lib.abspath(shot["files"]["dng"]["relpath"])))


def generate(lib: Library, shot: dict[str, Any], params: Params | None = None) -> str:
    """给一张照片生成 HDR 版本，返回状态。做不了的（对不齐、RAW 读不出来）记一个原因文件，下次不再试。"""
    from ..halfframe_pairs import is_pair_second

    sid = str(shot["shot_id"])
    pair = is_pair_second(shot)
    files = shot["files"]
    try:
        jpeg = lib.abspath(files["jpg"]["relpath"]).read_bytes()
        raw = _load_raw(lib, shot)
        out, stats = hdr_from_camera_jpeg(jpeg, raw, params)
    except (HdrUnsupported, RawDecodeError, ContainerError) as exc:
        reason = exc.reason if isinstance(exc, HdrUnsupported) else ("raw_unreadable" if isinstance(exc, RawDecodeError) else "jpeg_unreadable")
        status: dict[str, Any] = {"status": UNSUPPORTED, "reason": reason, "version": PAIR_VERSION if pair else VERSION}
        if pair:
            status["pair"] = True
        if isinstance(exc, HdrUnsupported) and exc.reason == "capture_mismatch":
            status["detail"] = exc.detail
        _store(lib, sid, ".json", json.dumps(status, ensure_ascii=False).encode(), pair=pair)
        log.event(logging.INFO, "hdr_unsupported", shot_id=sid, reason=reason)
        return UNSUPPORTED
    _store(lib, sid, ".jpg", out, pair=pair)
    log.event(logging.INFO, "hdr_ready", shot_id=sid, gain_max_stops=stats.get("gain_max_stops"), bytes=len(out))
    return READY


@dataclass
class HdrProgress:
    state: str = "running"  # running done cancelled failed
    done: int = 0
    ready: int = 0
    unsupported: int = 0
    failed: int = 0
    _rescan: bool = field(default=False, init=False, repr=False, compare=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)

    def add(self, key: str) -> None:
        with self._lock:
            setattr(self, key, getattr(self, key) + 1)
            self.done += 1

    def to_dict(self) -> dict[str, Any]:
        with self._lock:
            return {k: v for k, v in self.__dict__.items() if not k.startswith("_")}

    def finish(self, state: str) -> None:
        with self._lock:
            self.state = state

    def request_rescan(self) -> bool:
        """和最后一次空扫的收尾互斥。已经交还执行权时，调用者另起任务。"""
        with self._lock:
            if self.state != "running":
                return False
            self._rescan = True
            return True

    def begin_scan(self) -> None:
        with self._lock:
            self._rescan = False  # 已提交的导入会出现在接下来这轮扫描里

    def finish_if_idle(self) -> bool:
        with self._lock:
            if self._rescan:
                return False
            self.state = "done"
            return True


def _stale_single_status(lib: Library, shot: dict[str, Any]) -> bool:
    """命中单图 `-v2.json` 时，仅对尺寸符合双联且双联判定未知或为真、尚无 `-pair-v1` 结果的照片放行一次补算。"""
    from .. import halfframe as hf
    from ..halfframe_pairs import is_pair_second

    if is_pair_second(shot) or shot.get("diptych"):
        return False
    if not hf.is_target_dims(shot.get("width"), shot.get("height")):
        return False
    jpg = (shot.get("files") or {}).get("jpg")
    jpg_sha = str(jpg["sha256"]) if isinstance(jpg, dict) and jpg.get("sha256") else None
    if lib._halfframe.get(jpg_sha) is False:
        return False
    sid = str(shot["shot_id"])
    return not hdr_path(lib, sid, pair=True).is_file() and not status_path(lib, sid, pair=True).is_file()


def pending(lib: Library, shots: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for s in shots:
        st = status_of(lib, s)
        if st != PENDING and not (st == UNSUPPORTED and _stale_single_status(lib, s)):
            continue
        resolved = lib.resolve_diptych(s)
        if status_of(lib, resolved) == PENDING:
            out.append(resolved)
    return out


def _all_shots(lib: Library, cancel: threading.Event, page: int = 500) -> Iterator[dict[str, Any]]:
    offset = 0
    while not cancel.is_set():
        batch = lib.list_shots(limit=page, offset=offset, hdr_scan=True)
        if not batch:
            break
        for shot in batch:
            if cancel.is_set():
                return
            yield shot
        offset += page


def run_pending(lib: Library, progress: HdrProgress, cancel: threading.Event, params: Params | None = None) -> HdrProgress:
    """把图库里所有还没做的 RAW+JPG 照片做一遍，新的在前。做完一轮再看一次（这期间又有导入进来的）。"""
    try:
        return _run_pending(lib, progress, cancel, params)
    except Exception as exc:
        progress.finish("failed")
        log.event(logging.ERROR, "hdr_enumeration_failed", error=type(exc).__name__)
        raise  # 枚举和生成前再次解析的失败都交给任务表的 on_job_failed


def _run_pending(lib: Library, progress: HdrProgress, cancel: threading.Event, params: Params | None) -> HdrProgress:
    tried: set[str] = set()
    while not cancel.is_set():
        progress.begin_scan()
        todo = [s for s in pending(lib, _all_shots(lib, cancel)) if s["shot_id"] not in tried]
        if not todo:
            if cancel.is_set():
                break
            if progress.finish_if_idle():
                return progress
            continue
        for shot in reversed(todo):
            if cancel.is_set():
                break
            shot = lib.resolve_diptych(shot)
            if not eligible(shot):
                continue
            tried.add(shot["shot_id"])
            started = time.monotonic()
            try:
                progress.add(generate(lib, shot, params))
            except (OSError, privacy.PrivatePathError, LibraryPathRefused) as exc:
                # 写不进去、图库被移走：只记日志，下次导入后再试
                log.event(logging.WARNING, "hdr_failed", shot_id=shot["shot_id"], error=type(exc).__name__)
                progress.add("failed")
            except Exception as exc:  # noqa: BLE001  一张出问题不拖垮整批，也不影响导入
                log.event(logging.ERROR, "hdr_failed", shot_id=shot["shot_id"], error=type(exc).__name__)
                progress.add("failed")
            log.event(logging.DEBUG, "hdr_timing", shot_id=shot["shot_id"], seconds=round(time.monotonic() - started, 2))
    progress.finish("cancelled")
    return progress
