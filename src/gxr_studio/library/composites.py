"""双片作品只存快照和编辑意图。保存、同步和删除作品都不写照片的 sidecar。"""

from __future__ import annotations

import json
import math
import os
import re
import stat
import threading
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal

from .. import osplat
from ..crop import MAX_ANGLE, PRESETS, validate_crop
from ..finish.creative import Dual
from ..finish.geometry import output_size
from ..finish.spec import Geometry, StampSpec, parse_frame, parse_geometry, parse_stamp
from ..render.params import EditError, parse_creative, parse_edit
from .edits import RevisionConflict
from .media import MediaRefused, open_media
from .store import Library

SCHEMA = "gxr-studio/composite/1"
SUFFIX = ".gxrc.json"
ID = re.compile(r"[a-f0-9]{16}")
SLOT_FIELDS = {"recipe", "lut", "lut_gr4_bridge", "adjust", "curve", "geometry", "crop"}
SHARED = {"creative", "border", "stamp"}
RECORD_FIELDS = {"schema", "id", "rev", "created_at", "modified", "title", "dual", "sources", *SHARED}
PATCH_FIELDS = {"expected_rev", "title", "dual", "slot_a", "slot_b", "sync_from_source", "frame", *SHARED}
Record = dict[str, Any]


class SourceMissing(Exception):
    """照片已删除或文件不可读。"""


def _bad() -> EditError:
    return EditError("bad_composite", "双片作品的字段或数值无效。")


def _name(composite_id: str) -> str:
    if not ID.fullmatch(composite_id):
        raise _bad()
    return composite_id + SUFFIX


def _dual(raw: Any) -> Record:
    if not isinstance(raw, dict):
        raise _bad()
    for key in ("offset_a", "offset_b", "split", "feather"):
        if key in raw and type(raw[key]) not in (int, float):
            raise _bad()
    try:
        return asdict(Dual(**raw))
    except (TypeError, ValueError) as exc:
        raise _bad() from exc


def _set_title(record: Record, title: Any) -> None:
    record.pop("title", None)
    if title is None:
        return
    if not isinstance(title, str) or len(title.strip()) > 120:
        raise _bad()
    if title.strip():
        record["title"] = title.strip()


def _shared(record: Record, patch: Record) -> None:
    if "frame" in patch and "border" in patch:
        raise _bad()
    if "creative" in patch:
        creative = parse_creative(patch["creative"])
        record.pop("creative", None)
        if not creative.is_identity:
            record["creative"] = creative.to_json()
    if "border" in patch or "frame" in patch:
        frame = parse_frame(patch.get("border", patch.get("frame")))
        record.pop("border", None)
        if frame and frame.style != "none":
            record["border"] = frame.to_json()
    if "stamp" in patch:
        raw = patch["stamp"]
        if isinstance(raw, dict) and set(raw) - set(StampSpec.__dataclass_fields__):
            raise _bad()
        stamp = parse_stamp(raw)
        record.pop("stamp", None)
        if stamp and stamp.enabled:
            record["stamp"] = stamp.to_json()


def _crop(raw: Any, geometry: Geometry, shot: Record | None) -> Record | None:
    if not isinstance(raw, dict) or set(raw) - {"preset", "rect", "angle_deg"}:
        raise _bad()
    preset, rect, angle = raw.get("preset", "free"), raw.get("rect"), raw.get("angle_deg", 0)
    if not isinstance(preset, str) or preset not in PRESETS or not isinstance(rect, list) or len(rect) != 4:
        raise _bad()
    if any(type(v) not in (int, float) or not math.isfinite(v) for v in (*rect, angle)):
        raise _bad()
    if shot is None:
        # 打开已存作品不依赖源片。实际画布上的比例、最小尺寸在新建和编辑时验证。
        x, y, w, h = rect
        if w <= 0 or h <= 0 or min(x, y) < -1e-9 or max(x + w, y + h) > 1 + 1e-9 or abs(angle) > MAX_ANGLE + 1e-9:
            raise _bad()
        return raw
    if not shot.get("width") or not shot.get("height"):
        raise EditError("no_frame_size", "无法裁剪。这张照片的尺寸未知。")
    w, h = output_size(shot["width"], shot["height"], geometry)
    crop = validate_crop(preset, rect, angle, w, h, mirrored=geometry.flip, check_region=not geometry.expands())
    if crop.rect == (0, 0, 1, 1) and not crop.angle_deg and preset in ("free", "original"):
        return None
    return crop.to_json()


def _slot_edit(raw: Any, shot: Record | None) -> Record:
    if not isinstance(raw, dict) or set(raw) - SLOT_FIELDS:
        raise _bad()
    geometry = parse_geometry(raw.get("geometry"))
    crop = _crop(raw["crop"], geometry, shot) if raw.get("crop") is not None else None
    edit = parse_edit({**raw, "crop": crop})
    out = {k: v for k, v in edit.to_json().items() if v is not None}
    if edit.adjust.is_identity:
        out.pop("adjust", None)
    if not geometry.is_identity():
        out["geometry"] = geometry.to_json()
    if crop is not None:
        out["crop"] = crop
    return out


def _hashes(lib: Library, shot: Record) -> dict[str, str]:
    hashes = {}
    for kind in ("dng", "jpg"):
        if info := shot["files"].get(kind):
            rel = info["relpath"]
            try:
                os.close(open_media(lib, rel))
            except (OSError, MediaRefused) as exc:
                raise SourceMissing from exc
            digest = lib.current_sha(rel)
            if digest is None:
                raise SourceMissing
            hashes[kind + "_sha256"] = digest
    if not hashes:
        raise SourceMissing
    return hashes


def source_status(lib: Library, slot: Record) -> Literal["ok", "changed", "missing"]:
    shot = lib.get_shot(slot["shot_id"], resolve=False)
    if not shot:
        return "missing"
    try:
        current = _hashes(lib, shot)
    except SourceMissing:
        return "missing"
    saved = {k: slot[k] for k in ("dng_sha256", "jpg_sha256") if slot.get(k)}
    return "changed" if saved != current else "ok"


def _snapshot(lib: Library, shot_id: str) -> Record:
    shot = lib.get_shot(shot_id, resolve=False)
    if not shot:
        raise SourceMissing
    hashes = _hashes(lib, shot)
    path = lib.sidecar_path_for(shot)
    if path.is_symlink() or not lib.is_local(path):
        raise SourceMissing
    side, _ = lib.read_sidecar_or_default(shot)
    edit = _slot_edit({k: v for k, v in side.items() if k in SLOT_FIELDS}, shot)
    return {"shot_id": shot_id, "name": shot["name"], **hashes, "edit": edit}


def _checked_slot(slot: Any) -> Record:
    if not isinstance(slot, dict) or set(slot) - {"shot_id", "name", "dng_sha256", "jpg_sha256", "edit"}:
        raise _bad()
    if not all(isinstance(slot.get(k), str) and slot[k] for k in ("name", "shot_id")):
        raise _bad()
    if Path(slot["name"]).name != slot["name"] or "\x00" in slot["name"]:
        raise _bad()
    for key in ("jpg_sha256", "dng_sha256"):
        if key in slot and not isinstance(slot[key], str):
            raise _bad()
    return {**slot, "edit": _slot_edit(slot.get("edit"), None)}


def _checked_record(data: Any, composite_id: str) -> Record:
    if not isinstance(data, dict) or set(data) - RECORD_FIELDS or data.get("schema") != SCHEMA or data.get("id") != composite_id:
        raise _bad()
    if type(data.get("rev")) is not int or data["rev"] < 1:
        raise _bad()
    for key in ("created_at", "modified"):
        if not isinstance(data.get(key), str) or datetime.fromisoformat(data[key]).utcoffset() != timedelta(0):
            raise _bad()
    sources = data.get("sources")
    if not isinstance(sources, list) or len(sources) != 2:
        raise _bad()
    record = {**data, "sources": [_checked_slot(slot) for slot in sources], "dual": _dual(data.get("dual"))}
    _set_title(record, data.get("title"))
    _shared(record, data)
    return record


def _patch_slot(lib: Library, slot: Record, raw: Any) -> Record:
    if raw is None:
        return {**slot, "edit": {}}
    if not isinstance(raw, dict):
        raise _bad()
    if "edit" in raw:
        if set(raw) != {"edit"} or not isinstance(raw["edit"], dict):
            raise _bad()
        raw = raw["edit"]
    shot = lib.get_shot(slot["shot_id"], resolve=False)
    if not shot:
        raise SourceMissing
    return {**slot, "edit": _slot_edit({**slot["edit"], **raw}, shot)}


def _patch(lib: Library, record: Record, patch: Record) -> None:
    if set(patch) - PATCH_FIELDS:
        raise _bad()
    expected = patch.get("expected_rev")
    if expected is not None:
        if type(expected) is not int or expected < 1:
            raise _bad()
        if expected != record["rev"]:
            raise RevisionConflict(record["rev"])
    if "title" in patch:
        _set_title(record, patch["title"])
    if "dual" in patch:
        if not isinstance(patch["dual"], dict):
            raise _bad()
        record["dual"] = _dual({**record["dual"], **patch["dual"]})
    sync = patch.get("sync_from_source")
    if sync not in (None, "a", "b", "both"):
        raise _bad()
    for index, letter in enumerate(("a", "b")):
        slot = record["sources"][index]
        if sync in (letter, "both"):
            slot = _snapshot(lib, slot["shot_id"])
        if "slot_" + letter in patch:
            slot = _patch_slot(lib, slot, patch["slot_" + letter])
        record["sources"][index] = slot
    _shared(record, patch)


class CompositeStore:
    def __init__(self, lib: Library) -> None:
        self.lib = lib
        self.root = lib.studio / "composites"
        self.lock = threading.RLock()
        self._library = lib.root.resolve()
        self._directory_path = self._library / ".studio" / "composites"

    def _verify(self, fd: int, expected: Path) -> None:
        actual = osplat.fd_path(fd)
        if actual is None or Path(actual).resolve() != expected or not self.lib.is_local(expected):
            raise _bad()
        expected.relative_to(self._library)

    @contextmanager
    def _directory(self, *, create: bool = False) -> Iterator[int]:
        studio = self._directory_path.parent
        parent = osplat.open_dir(studio)
        try:
            self._verify(parent, studio)
            if create:
                try:
                    osplat.mkdir_at(parent, "composites")
                except FileExistsError:
                    pass
            fd = osplat.open_dir_at(parent, "composites")
            try:
                self._verify(fd, self._directory_path)
                yield fd
            finally:
                os.close(fd)
        finally:
            os.close(parent)

    @staticmethod
    def _regular(fd: int, name: str) -> None:
        if not stat.S_ISREG(osplat.lstat_at(fd, name).st_mode):
            raise _bad()

    def _read(self, fd: int, composite_id: str) -> Record:
        name = _name(composite_id)
        self._regular(fd, name)
        with os.fdopen(osplat.open_file_at(fd, name), "rb") as fh:
            return _checked_record(json.load(fh), composite_id)

    def _write(self, fd: int, record: Record) -> None:
        name = _name(record["id"])
        tmp = f".{uuid.uuid4().hex}.tmp"
        payload = json.dumps(record, ensure_ascii=False, allow_nan=False, indent=2).encode("utf-8")
        self._verify(fd, self._directory_path)
        handle = osplat.open_file_at(fd, tmp, create=True)
        try:
            with os.fdopen(handle, "wb") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            self._verify(fd, self._directory_path)
            if record["rev"] > 1:
                self._regular(fd, name)
            os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
            os.fsync(fd)
        except BaseException:
            try:
                osplat.unlink_at(fd, tmp)
            except FileNotFoundError:
                pass
            raise

    def create(self, source_a: str, source_b: str, mode: str = "dblx_avg", title: str | None = None) -> Record:
        with self.lock:
            now = datetime.now(UTC).isoformat()
            record: Record = {
                "schema": SCHEMA,
                "rev": 1,
                "created_at": now,
                "modified": now,
                "dual": _dual({"mode": mode}),
                "sources": [_snapshot(self.lib, sid) for sid in (source_a, source_b)],
            }
            _set_title(record, title)
            with self._directory(create=True) as fd:
                while True:
                    record["id"] = uuid.uuid4().hex[:16]
                    try:
                        self._regular(fd, _name(record["id"]))
                    except FileNotFoundError:
                        break
                self._write(fd, record)
            return record

    def get(self, composite_id: str) -> Record:
        _name(composite_id)
        with self.lock, self._directory() as fd:
            return self._read(fd, composite_id)

    def list(self) -> list[Record]:
        items = []
        try:
            with self.lock, self._directory() as fd:
                for name in osplat.listdir_fd(fd):
                    if not name.endswith(SUFFIX) or not ID.fullmatch(name.removesuffix(SUFFIX)):
                        continue
                    try:
                        items.append(self._read(fd, name.removesuffix(SUFFIX)))
                    except (OSError, ValueError, TypeError, OverflowError):
                        # 单份作品损坏时，仍然列出其余可读作品。
                        continue
        except FileNotFoundError:
            return []
        return sorted(items, key=lambda item: item["modified"], reverse=True)

    def update(self, composite_id: str, patch: Record, *, save: bool = True) -> Record:
        _name(composite_id)
        with self.lock, self._directory() as fd:
            record = self._read(fd, composite_id)
            _patch(self.lib, record, patch)
            if save:
                record["rev"] += 1
                record["modified"] = datetime.now(UTC).isoformat()
                self._write(fd, record)
            return record

    def delete(self, composite_id: str) -> None:
        name = _name(composite_id)
        with self.lock, self._directory() as fd:
            self._regular(fd, name)
            osplat.unlink_at(fd, name)
            os.fsync(fd)
