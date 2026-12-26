"""半格双联 JPG 检测：认出相机拼接的双联（2088–2199 / 2120–2167 竖黑缝），供桌面把第 2 张按只有 JPG 处理。"""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import os
import sqlite3
import stat
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from .observe import log

FULL_WIDTH = 4288
FULL_HEIGHT = 2848
SCALE = 8
DRAFT_WIDTH = FULL_WIDTH // SCALE
DRAFT_HEIGHT = FULL_HEIGHT // SCALE
LUMA_THRESHOLD = 12
# g250 单侧紧邻暗景时，暗侧半幅至少 1/20（5%，约 4,646/92,916 像素）高于阈值，排掉近黑噪点与零星亮点。
DARK_HALF_MIN_DIVISOR = 20
HALFFRAME_VERSION = 1
VERDICT_RULE_VERSION = 2
HALFFRAME_FILE = "halfframe-v1.json"
HALFFRAME_REL = f".studio/{HALFFRAME_FILE}"
FLUSH_INTERVAL = 1.0

SEAM_G250 = "g250"
SEAM_LEGACY48 = "legacy48"

# 全分辨率下的双联黑缝列范围（含端点）：g250 为 112 px，早期测试固件 legacy48 为 48 px。
SEAM_SPECS: tuple[tuple[str, int, int], ...] = (
    (SEAM_G250, 2088, 2199),
    (SEAM_LEGACY48, 2120, 2167),
)
SEAMS: tuple[tuple[int, int], ...] = tuple((x0, x1) for _, x0, x1 in SEAM_SPECS)
# 只取完全落在黑缝内的 1/8 列；外侧紧邻的 1 列对应全分辨率下两边各 8 列。
_SEAM_SPEC_COLS: tuple[tuple[str, int, int], ...] = tuple(
    (kind, (x0 + SCALE - 1) // SCALE, (x1 - (SCALE - 1)) // SCALE) for kind, x0, x1 in SEAM_SPECS
)

_CACHE_LOCK = threading.Lock()
_CACHE: dict[str, bool] = {}


def _cache_get(key: str) -> bool | None:
    with _CACHE_LOCK:
        return _CACHE.get(key)


def _cache_put(key: str, value: bool) -> None:
    with _CACHE_LOCK:
        _CACHE[key] = value


def _file_sha256(path: Path) -> str | None:
    try:
        with path.open("rb") as fh:
            return hashlib.file_digest(fh, "sha256").hexdigest()
    except OSError:
        return None


def write_json_atomic(path: Path, doc: dict[str, Any], check_write: Callable[[], None] | None = None) -> None:
    """原子落盘 `.studio/*.json`；只建 `.studio` 这一层，图库根不在了就让保存失败。"""
    if check_write is not None:
        check_write()
    path.parent.mkdir(exist_ok=True)
    tmp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    payload = json.dumps(doc, ensure_ascii=False, sort_keys=True)
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def seam_kind_luma(luma: np.ndarray) -> str | None:
    """检查 1/8 尺度灰度图（未按 EXIF 转正，536×356）命中的黑缝类型：g250 / legacy48 / None。"""
    if luma.shape != (DRAFT_HEIGHT, DRAFT_WIDTH):
        return None
    for kind, c0, c1 in _SEAM_SPEC_COLS:
        if c0 <= 0 or c1 + 1 >= DRAFT_WIDTH:
            continue
        if int(luma[:, c0 : c1 + 1].max()) > LUMA_THRESHOLD:
            continue
        left_edge = int(luma[:, c0 - 1].max()) > LUMA_THRESHOLD
        right_edge = int(luma[:, c1 + 1].max()) > LUMA_THRESHOLD
        if left_edge and right_edge:
            return kind
        # g250 宽黑缝（112 px）紧挨暗景时，暗侧邻列可低于阈值；要求另一侧紧邻有画面且暗侧半幅至少 5% 像素高于阈值。
        if kind == SEAM_G250 and (left_edge or right_edge):
            dark_half = luma[:, c1 + 1 :] if left_edge else luma[:, :c0]
            if int(np.count_nonzero(dark_half > LUMA_THRESHOLD)) * DARK_HALF_MIN_DIVISOR >= dark_half.size:
                return kind
    return None


def is_diptych_luma(luma: np.ndarray) -> bool:
    """检查 1/8 尺度灰度图（未按 EXIF 转正，约 536×356）是否落在已知双联黑缝规则上。"""
    return seam_kind_luma(luma) is not None


@dataclass(frozen=True)
class IndexedJpeg(os.PathLike[str]):
    """按索引 SHA 补算时携带预期内容。原始检测和刚校验过的新照片仍可直接传路径。"""

    path: Path
    sha256: str

    def __fspath__(self) -> str:
        return os.fspath(self.path)


@contextmanager
def open_jpeg(source: str | os.PathLike[str]) -> Iterator[Image.Image]:
    if not isinstance(source, IndexedJpeg):
        with Image.open(source) as im:
            yield im
        return

    # 哈希和解码共用同一个句柄，防止文件被换掉。原地改写也按暂时读不到处理，不能记为拒配。
    before = source.path.lstat()
    if not stat.S_ISREG(before.st_mode):
        raise OSError("图库副本不是普通文件")
    with source.path.open("rb") as fh:
        if not os.path.samestat(before, os.fstat(fh.fileno())):
            raise OSError("图库副本有变动")
        if hashlib.file_digest(fh, "sha256").hexdigest() != source.sha256:
            raise OSError("图库副本与索引不一致")
        fh.seek(0)
        try:
            with Image.open(fh) as im:
                yield im
        finally:
            after = source.path.lstat()
            if (
                not os.path.samestat(before, after)
                or before.st_size != after.st_size
                or before.st_mtime_ns != after.st_mtime_ns
                or before.st_ctime_ns != after.st_ctime_ns
            ):
                raise OSError("读取期间图库副本有变动")


def decode_draft_luma(jpg_path: str | os.PathLike[str]) -> tuple[bool, np.ndarray | None]:
    """按 1/8 尺度解码 4288×2848 JPEG 灰度图：返回 `(可读, luma 或 None)`。"""
    try:
        with open_jpeg(jpg_path) as im:
            if im.format not in ("JPEG", "MPO") or im.size != (FULL_WIDTH, FULL_HEIGHT):
                return True, None
            im.draft("L", (DRAFT_WIDTH, DRAFT_HEIGHT))
            im.load()
            gray: Image.Image = im
            if gray.size != (DRAFT_WIDTH, DRAFT_HEIGHT):
                gray = gray.convert("L").resize((DRAFT_WIDTH, DRAFT_HEIGHT), Image.Resampling.BOX)
            elif gray.mode != "L":
                gray = gray.convert("L")
            luma = np.asarray(gray, dtype=np.uint8)
    except OSError:
        return False, None
    except (ValueError, SyntaxError):
        return True, None
    return True, luma


def detect_diptych(jpg_path: str | os.PathLike[str]) -> bool | None:
    """无全局缓存地检查一份 JPEG 是否为半格双联；文件不可读返回 None，其它情况返回 bool。"""
    ok, luma = decode_draft_luma(jpg_path)
    if not ok:
        return None
    if luma is None:
        return False
    return is_diptych_luma(luma)


def is_diptych(jpg_path: str | os.PathLike[str], *, sha256: str | None = None) -> bool:
    """判断一份 JPEG 是否是半格双联；结果按文件 SHA-256 无限期记在内存表里。读不到或不是目标 JPEG 返回 False。"""
    path = Path(jpg_path)
    key = sha256 or _file_sha256(path)
    if key is None:
        return False
    cached = _cache_get(key)
    if cached is not None:
        return cached
    result = detect_diptych(path)
    if result is None:
        return False
    _cache_put(key, result)
    return result


class CoalescedStore:
    """图库级 JSON 缓存基类：无上限内存镜像、合并落盘、版本号只读保护、请求路径静默保存。"""

    def __init__(
        self,
        path: Path,
        check_write: Callable[[], None] | None = None,
        *,
        flush_interval: float = FLUSH_INTERVAL,
        save_error_event: str = "halfframe_save_failed",
    ) -> None:
        self.path = Path(path)
        self._check_write = check_write
        self._flush_interval = flush_interval
        self._save_error_event = save_error_event
        self._lock = threading.Lock()
        self._save_lock = threading.Lock()
        self._dirty = False
        self._readonly = False
        self._read_failed = False
        self._save_warned = False
        self._future_warned = False
        self._closed = False
        self._last_flush: float | None = None
        self._timer: threading.Timer | None = None

    def _serialize_locked(self) -> tuple[dict[str, Any], Any]:
        raise NotImplementedError

    def _unchanged_locked(self, snapshot: Any) -> bool:
        raise NotImplementedError

    def _read_document(self) -> tuple[Any, bool]:
        try:
            return json.loads(self.path.read_text(encoding="utf-8")), False
        except (FileNotFoundError, ValueError):
            return None, False
        except OSError:
            # 暂时读不到不代表旧证据已消失，不能据此清除索引中的待办。
            return None, True

    def _finish_load_locked(self, future_version: int | None, read_failed: bool) -> tuple[threading.Timer | None, bool]:
        timer = self._timer
        self._timer = None
        self._closed = False
        self._dirty = False
        self._last_flush = None
        self._readonly = future_version is not None
        self._read_failed = read_failed
        self._save_warned = False
        already_future = self._future_warned
        if future_version is not None:
            self._future_warned = True
        return timer, already_future

    def _timer_cb(self) -> None:
        with self._lock:
            self._timer = None
            if self._closed or self._readonly or not self._dirty:
                return
            self._last_flush = time.monotonic()
        self._save_quietly()

    def _flush_coalesced(self, *, strict: bool = False) -> None:
        timer: threading.Timer | None = None
        due = False
        with self._lock:
            if self._closed or self._readonly or not self._dirty:
                return
            now = time.monotonic()
            if self._last_flush is None or (now - self._last_flush) >= self._flush_interval:
                due = True
                timer = self._timer
                self._timer = None
                self._last_flush = now
            elif self._timer is None:
                delay = max(0.01, self._flush_interval - (now - self._last_flush))
                t = threading.Timer(delay, self._timer_cb)
                t.daemon = True
                self._timer = t
                t.start()
        if timer is not None:
            timer.cancel()
        if due:
            self._flush(strict=strict)

    def flush(self, *, strict: bool = False, retry_no_space: bool = False) -> None:
        with self._lock:
            timer = self._timer
            self._timer = None
            dirty = self._dirty and not self._readonly
        if timer is not None:
            timer.cancel()
        if dirty:
            self._flush(strict=strict, retry_no_space=retry_no_space)

    def flush_invalidation(self) -> bool:
        """两份缓存各自尽力保存。仍有未写入的变更时，调用方需在索引中保留待清除的 SHA。"""
        self.flush(retry_no_space=True)
        with self._lock:
            return not self._dirty and not self._read_failed

    def close(self) -> None:
        with self._lock:
            self._closed = True
            timer = self._timer
            self._timer = None
            dirty = self._dirty and not self._readonly
        if timer is not None:
            timer.cancel()
        if dirty:
            self._save_quietly()

    def _flush(self, *, strict: bool = False, retry_no_space: bool = False) -> None:
        if strict:
            self.save()
        else:
            self._save_quietly(retry_no_space=retry_no_space)

    def flush_quietly(self) -> None:
        """Always write the current state (even when nothing is dirty), logging instead of raising."""
        self._save_quietly()

    def _save_quietly(self, *, retry_no_space: bool = False) -> None:
        from .library.store import LibraryPathRefused

        try:
            self.save()
        except (OSError, LibraryPathRefused) as exc:
            with self._lock:
                self._last_flush = time.monotonic()
                already = self._save_warned
                self._save_warned = True
            if not already:
                log.event(logging.WARNING, self._save_error_event, error=type(exc).__name__)
            if retry_no_space and isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
                self._save_quietly()

    def save(self) -> None:
        with self._save_lock:
            with self._lock:
                if self._readonly:
                    return
                doc, snapshot = self._serialize_locked()
            write_json_atomic(self.path, doc, check_write=self._check_write)
            with self._lock:
                self._read_failed = False
                if self._unchanged_locked(snapshot):
                    self._dirty = False
                self._last_flush = time.monotonic()
                self._save_warned = False


class ImportBatch:
    """一次导入只合并可补算的负判定。正判定和配对证据仍立即写，强退后不必等回填才能认出半格。"""

    def __init__(self) -> None:
        self._pending: dict[CoalescedStore, int] = {}

    def record_negative(self, store: CoalescedStore) -> None:
        # 与启动回填一样，每 32 条存一次。只借用同步 flush，不启动单张请求用的定时器。
        count = self._pending.get(store, 0) + 1
        if count >= 32:
            store.flush(retry_no_space=True)
            del self._pending[store]
        else:
            self._pending[store] = count

    def flush(self) -> None:
        for store in self._pending:
            store.flush(retry_no_space=True)
        self._pending.clear()


class VerdictStore(CoalescedStore):
    """图库级半格双联判定缓存（`.studio/halfframe-v1.json`）及其无上限内存镜像。"""

    def __init__(
        self,
        path: Path,
        check_write: Callable[[], None] | None = None,
        *,
        flush_interval: float = FLUSH_INTERVAL,
    ) -> None:
        super().__init__(path, check_write=check_write, flush_interval=flush_interval, save_error_event="halfframe_save_failed")
        self._verdicts: dict[str, bool] = {}
        self._positive_rev = 0

    @property
    def positive_rev(self) -> int:
        with self._lock:
            return self._positive_rev

    def _serialize_locked(self) -> tuple[dict[str, Any], Any]:
        snapshot = dict(self._verdicts)
        return {"version": HALFFRAME_VERSION, "rule": VERDICT_RULE_VERSION, "verdicts": snapshot}, snapshot

    def _unchanged_locked(self, snapshot: Any) -> bool:
        return bool(self._verdicts == snapshot)

    def load(self) -> None:
        loaded: dict[str, bool] = {}
        future_version: int | None = None
        dropped_stale = False
        data, read_failed = self._read_document()
        if isinstance(data, dict):
            ver = data.get("version")
            if isinstance(ver, int) and not isinstance(ver, bool) and ver > HALFFRAME_VERSION:
                future_version = ver
            elif ver == HALFFRAME_VERSION and isinstance(data.get("verdicts"), dict):
                raw_rule = data.get("rule")
                rule_current = isinstance(raw_rule, int) and not isinstance(raw_rule, bool) and raw_rule >= VERDICT_RULE_VERSION
                for k, v in data["verdicts"].items():
                    if isinstance(k, str) and isinstance(v, bool):
                        # 新接缝规则只放宽不收紧：旧正判定继续有效，旧负判定丢弃以便重查一次。
                        if v or rule_current:
                            loaded[k] = v
                        else:
                            dropped_stale = True
        with self._lock:
            self._verdicts = loaded
            if dropped_stale:
                self._positive_rev += 1
            timer, already_future = self._finish_load_locked(future_version, read_failed)
        if timer is not None:
            timer.cancel()
        if future_version is not None and not already_future:
            log.event(logging.WARNING, "halfframe_future_version", version=future_version, supported=HALFFRAME_VERSION)

    def get(self, sha: str | None) -> bool | None:
        if not sha:
            return None
        with self._lock:
            return self._verdicts.get(sha)

    def has(self, sha: str | None) -> bool:
        if not sha:
            return False
        with self._lock:
            return sha in self._verdicts

    def diptych_shas(self) -> set[str]:
        with self._lock:
            return {sha for sha, flag in self._verdicts.items() if flag}

    def discard(self, sha: str) -> None:
        with self._lock:
            if self._verdicts.pop(sha, None) is not None:
                self._dirty = True

    def put(self, sha: str, value: bool, *, save: bool = True, coalesce: bool = False, strict: bool = False) -> None:
        with self._lock:
            prev = self._verdicts.get(sha)
            changed = prev is not value
            self._verdicts[sha] = value
            if value and prev is not True:
                self._positive_rev += 1
            if changed:
                self._dirty = True
            writable = not self._readonly
            dirty = self._dirty
        if not writable:
            return
        if coalesce:
            if dirty:
                self._flush_coalesced(strict=strict)
        elif save and changed:
            self._flush(strict=strict)

    def put_many(self, items: dict[str, bool], *, replace: bool = False, save: bool = True, strict: bool = False) -> None:
        with self._lock:
            if replace:
                became_true = any(v and self._verdicts.get(k) is not True for k, v in items.items())
                changed = self._verdicts != items
                self._verdicts = dict(items)
            else:
                became_true = False
                changed = False
                for sha, value in items.items():
                    prev = self._verdicts.get(sha)
                    if prev is not value:
                        changed = True
                    if value and prev is not True:
                        became_true = True
                    self._verdicts[sha] = value
            if became_true:
                self._positive_rev += 1
            if changed:
                self._dirty = True
            writable = not self._readonly
        if writable and save and (changed or (replace and not self.path.exists())):
            self._flush(strict=strict)


@dataclass
class HalfframeProgress:
    state: str = "running"  # running done cancelled failed
    total: int = 0
    done: int = 0
    diptychs: int = 0
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)

    def advance(self, diptych: bool) -> None:
        with self._lock:
            self.done += 1
            if diptych:
                self.diptychs += 1

    def finish(self, state: str) -> None:
        with self._lock:
            self.state = state

    def to_dict(self) -> dict[str, Any]:
        with self._lock:
            return {"state": self.state, "total": self.total, "done": self.done, "diptychs": self.diptychs}


def run_backfill(
    lib: Any,
    todo: list[tuple[str, str]],
    progress: HalfframeProgress,
    cancel: threading.Event,
    *,
    batch_size: int = 32,
    pair_todo: list[dict[str, Any]] | None = None,
) -> HalfframeProgress:
    """在 `lib.lock` 外批量检测旧图库还没落盘的 4288×2848 JPG 与 g250 配对，分批写回 `.studio/halfframe*-v1.json`。"""
    started = time.monotonic()
    unreadable = 0
    found_diptych = False
    log.event(logging.INFO, "halfframe_backfill_started", total=progress.total)
    batch: dict[str, bool] = {}
    try:
        for relpath, sha in todo:
            if cancel.is_set():
                break
            verdict = detect_diptych(IndexedJpeg(lib.abspath(relpath), sha))
            if verdict is None:
                unreadable += 1
            else:
                batch[sha] = verdict
                if verdict:
                    found_diptych = True
            progress.advance(bool(verdict))
            if len(batch) >= batch_size:
                lib.record_halfframe_batch(batch)
                batch.clear()
        if batch:
            lib.record_halfframe_batch(batch)
        if not cancel.is_set() and (pair_todo or (pair_todo is not None and found_diptych)):
            from . import halfframe_library as hfl

            hfl.backfill_pairs(lib, pair_todo, progress, cancel, batch_size=batch_size)
    except Exception as exc:
        progress.finish("failed")
        log.event(
            logging.ERROR,
            "halfframe_backfill_failed",
            total=progress.total,
            done=progress.done,
            diptychs=progress.diptychs,
            unreadable=unreadable,
            error=type(exc).__name__,
            seconds=round(time.monotonic() - started, 1),
        )
        raise
    state = "cancelled" if cancel.is_set() else "done"
    progress.finish(state)
    log.event(
        logging.INFO,
        "halfframe_backfill_" + state,
        total=progress.total,
        done=progress.done,
        diptychs=progress.diptychs,
        unreadable=unreadable,
        seconds=round(time.monotonic() - started, 1),
    )
    return progress


def is_target_dims(width: int | None, height: int | None) -> bool:
    """只有 4288×2848（含竖拍存储维度）或尺寸未知时才可能是相机双联。"""
    return width is None or height is None or (width, height) in ((FULL_WIDTH, FULL_HEIGHT), (FULL_HEIGHT, FULL_WIDTH))


def annotate_shot(
    d: dict[Any, Any],
    raw_files: dict[str, dict[Any, Any]],
    store: VerdictStore,
    abspath: Callable[[str], Path],
    *,
    allow_decode: bool,
) -> dict[Any, Any]:
    """给单张 shot 字典写入 `all_files`、`files`、`diptych` 与 `has_raw`；`allow_decode` 只对单张读取打开。"""
    all_files = {k: dict(v) for k, v in raw_files.items()}
    files = {k: dict(v) for k, v in raw_files.items()}
    jpg_info = all_files.get("jpg")
    diptych = False
    if jpg_info and is_target_dims(d.get("width"), d.get("height")):
        jpg_sha = jpg_info.get("sha256")
        stored = store.get(jpg_sha)
        if stored is not None:
            diptych = stored
        elif allow_decode and jpg_info.get("relpath"):
            path = abspath(jpg_info["relpath"])
            detected = detect_diptych(IndexedJpeg(path, jpg_sha) if jpg_sha else path)
            if detected is not None:
                diptych = detected
                if jpg_sha:
                    store.put(jpg_sha, detected, coalesce=True, strict=False)
    if diptych:
        files.pop("dng", None)
        d["has_raw"] = 0
    d["diptych"] = diptych
    d["all_files"] = all_files
    d["files"] = files
    return d


def resolve_shot(shot: dict[Any, Any], store: VerdictStore, abspath: Callable[[str], Path]) -> dict[Any, Any]:
    """对列表路径跳过解码的条目，在 `lib.lock` 外补算并落盘明确的双联判定。"""
    all_files = shot.get("all_files") or shot.get("files") or {}
    jpg_info = all_files.get("jpg")
    if not isinstance(jpg_info, dict) or not jpg_info.get("relpath"):
        return shot
    if not is_target_dims(shot.get("width"), shot.get("height")):
        return shot
    jpg_sha = jpg_info.get("sha256")
    stored = store.get(jpg_sha)
    if stored is not None:
        diptych = stored
    else:
        path = abspath(jpg_info["relpath"])
        detected = detect_diptych(IndexedJpeg(path, jpg_sha) if jpg_sha else path)
        if detected is None:
            return shot
        diptych = detected
        if jpg_sha:
            store.put(jpg_sha, detected, coalesce=True, strict=False)
    if diptych == bool(shot.get("diptych")) and ("all_files" in shot):
        if not diptych or ("dng" not in shot.get("files", {}) and shot.get("has_raw") == 0):
            return shot
    updated = dict(shot)
    files = {k: dict(v) for k, v in all_files.items()}
    if diptych:
        files.pop("dng", None)
        updated["has_raw"] = 0
    updated["diptych"] = diptych
    updated["all_files"] = {k: dict(v) for k, v in all_files.items()}
    updated["files"] = files
    return updated


def ensure_verdict(
    relpath: str,
    sha256: str | None,
    dims: tuple[int | None, int | None],
    store: VerdictStore,
    abspath: Callable[[str], Path],
    *,
    batch: ImportBatch | None = None,
) -> bool:
    """导入或补全时计算一次 4288×2848 JPG 的双联判定。"""
    if not sha256 or not is_target_dims(dims[0], dims[1]):
        return False
    stored = store.get(sha256)
    if stored is not None:
        return stored
    path = abspath(relpath)
    verdict = detect_diptych(path if batch is not None else IndexedJpeg(path, sha256))
    if verdict is None:
        return False
    store.put(sha256, verdict, save=verdict or batch is None)
    if not verdict and batch is not None:
        batch.record_negative(store)
    return verdict


def rebuild_verdicts(
    items: list[tuple[str, str, int | None, int | None]],
    store: VerdictStore,
    abspath: Callable[[str], Path],
) -> None:
    """`Library.rebuild` 在释放 `lib.lock` 后重建所有 4288×2848 JPG 的判定文件；已存的直接复用，合并落盘。"""
    verdicts: dict[str, bool] = {}
    for relpath, sha, width, height in items:
        if not sha or not is_target_dims(width, height):
            continue
        known = store.get(sha)
        if known is not None:
            verdicts[sha] = known
            continue
        verdict = detect_diptych(IndexedJpeg(abspath(relpath), sha))
        if verdict is not None:
            verdicts[sha] = verdict
    store.put_many(verdicts, save=False)
    # 索引已经重建好了；判定文件写不进去只记日志，不让「重建索引」报错。
    store.flush_quietly()


def pending_verdicts(db: sqlite3.Connection, store: VerdictStore) -> list[tuple[str, str]]:
    """查出索引里还没有落盘判定的 4288×2848（或未知尺寸）JPG：[(relpath, sha256)]。"""
    rows = db.execute(
        """SELECT f.relpath, f.sha256
           FROM files f
           JOIN shots s ON s.shot_id = f.shot_id
           WHERE f.kind = 'jpg'
             AND (s.width IS NULL OR s.height IS NULL
                  OR (s.width = 4288 AND s.height = 2848)
                  OR (s.width = 2848 AND s.height = 4288))
           ORDER BY s.date DESC, s.captured_at DESC, s.name, s.shot_id"""
    ).fetchall()
    seen: set[str] = set()
    todo: list[tuple[str, str]] = []
    for r in rows:
        sha = r["sha256"]
        if not sha or sha in seen or store.has(sha):
            continue
        seen.add(sha)
        todo.append((r["relpath"], sha))
    return todo


def diptych_raw_counts(db: sqlite3.Connection, shas: set[str]) -> dict[str, int]:
    """按日期统计 `has_raw = 1` 但已判定为双联的照片数量，供 `Library.dates` 从 `raw_count` 扣除。"""
    if not shas:
        return {}
    counts: dict[str, int] = {}
    sha_list = sorted(shas)
    for start in range(0, len(sha_list), 500):
        chunk = sha_list[start : start + 500]
        marks = ",".join("?" * len(chunk))
        sql = (
            f"SELECT COALESCE(s.date, 'unknown') AS d, COUNT(*) AS n "  # nosec B608  marks 只是问号占位，值在参数里
            f"FROM files f JOIN shots s ON s.shot_id = f.shot_id "
            f"WHERE f.kind = 'jpg' AND s.has_raw = 1 AND f.sha256 IN ({marks}) GROUP BY d"
        )
        for r in db.execute(sql, chunk).fetchall():
            counts[r["d"]] = counts.get(r["d"], 0) + int(r["n"])
    return counts
