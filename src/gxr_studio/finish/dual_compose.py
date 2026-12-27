"""双片成片。两张照片各自完成调色和裁剪，合成后只做一次共享装饰。"""

from __future__ import annotations

import math
import os
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from ..export import FORMATS, ExportError, ExportOptions, ExportResult, _finish, check_destination, claim_path
from ..library.composites import Record, SourceMissing, source_status
from ..library.store import Library
from ..render.params import Creative, EditState, parse_creative, parse_edit
from ..render.service import RenderService, RenderUnavailable
from .compose import finish_array, finish_unframed
from .creative import Dual, compose_dual_rgb
from .meta_text import photo_meta
from .serve import _custom_logo, _fit, color_image
from .spec import FrameSpec, StampSpec, parse_frame, parse_stamp


def _sinc(x: float) -> float:
    return math.sin(math.pi * x) / (math.pi * x) if x else 1.0


def _visible_rows(rgb: np.ndarray, scaled: int, visible: int) -> np.ndarray:
    """极窄裁剪放大时只采样最终可见的行，避免分配整幅铺满图。

    与 Pillow 和 gxr-finish 相同的 Lanczos3 中心、六个采样点和 22 位定点舍入。
    仅用于放大，不涉及缩小时加宽滤波核的情况。
    """
    rows = rgb.shape[0]
    scale = rows / scaled
    offset = (scaled - visible) // 2
    out = np.empty((visible, *rgb.shape[1:]), dtype=np.uint8)
    for index in range(visible):
        center = (index + offset + 0.5) * scale
        start, end = max(0, int(center - 2.5)), min(rows, int(center + 3.5))
        distances = (i - center + 0.5 for i in range(start, end))
        taps = [_sinc(x) * _sinc(x / 3) if -3 <= x < 3 else 0.0 for x in distances]
        total = sum(taps)
        coeffs = np.array([int(t / total * (1 << 22) + math.copysign(0.5, t)) for t in taps], dtype=np.int32)
        values = np.einsum("i,ijk->jk", coeffs, rgb[start:end], dtype=np.int32)
        out[index] = ((values + (1 << 21)) >> 22).clip(0, 255)
    return out


def align_second(rgb: np.ndarray, tw: int, th: int) -> np.ndarray:
    """与 Rust cover_rgb 共用的规则：铺满尺寸四舍五入，居中裁切起点向下取整。"""
    h, w = rgb.shape[:2]
    if (w, h) == (tw, th):
        return rgb
    if w * th >= h * tw:
        nw, nh = max(tw, (w * th + h // 2) // h), th
    else:
        nw, nh = tw, max(th, (h * tw + w // 2) // w)
    x, y = (nw - tw) // 2, (nh - th) // 2
    # 保持 Pillow 先横后纵的量化顺序。将丢掉超过 3/4 的放大图时，按可见窗口计算。
    if nw > 4 * tw and nw > w:
        cropped = np.ascontiguousarray(_visible_rows(rgb.swapaxes(0, 1), nw, tw).swapaxes(0, 1))
        return np.asarray(Image.fromarray(cropped).resize((tw, th), Image.Resampling.LANCZOS))
    image = Image.fromarray(rgb)
    if nh > 4 * th and nh > h:
        horizontal = image.resize((tw, h), Image.Resampling.LANCZOS)
        return _visible_rows(np.asarray(horizontal), nh, th)
    if (w, h) != (nw, nh):
        image = image.resize((nw, nh), Image.Resampling.LANCZOS)
    return np.asarray(image.crop((x, y, x + tw, y + th)))


def compose_aligned(rgb_a: np.ndarray, rgb_b: np.ndarray, dual: Dual) -> np.ndarray:
    first, second = (rgb_b, rgb_a) if dual.swap else (rgb_a, rgb_b)
    height, width = first.shape[:2]
    return compose_dual_rgb(first, align_second(second, width, height), replace(dual, swap=False))


def render_slot(render: RenderService, lib: Library, slot: Record, *, max_edge: int | None, quality: int) -> tuple[np.ndarray, dict[str, Any]]:
    if source_status(lib, slot) == "missing":
        raise SourceMissing
    shot = lib.get_shot(slot["shot_id"])
    if not shot:
        raise SourceMissing
    edit = replace(parse_edit(slot["edit"]), creative=Creative(), stamp=None, frame=None)
    crop = slot["edit"].get("crop") or {}
    try:
        try:
            rgb, from_raw, _labels = color_image(render, shot, edit, lib=lib, max_edge=max_edge, quality=quality, full=max_edge is None)
        except RenderUnavailable:
            if edit.recipe is not None or edit.lut is not None:
                raise
            rgb, from_raw, _labels = color_image(
                render, shot, edit, lib=lib, max_edge=max_edge, quality=quality, base="neutral", full=max_edge is None
            )
    except OSError as exc:
        raise SourceMissing from exc
    photo, _ = finish_unframed(
        rgb,
        edit,
        stage="final",
        stamp=StampSpec(enabled=False),
        crop_rect=tuple(crop["rect"]) if "rect" in crop else None,
        crop_preset=crop.get("preset"),
        taken=None,
        file_time=None,
        from_raw=from_raw,
    )
    return _fit(photo, max_edge), shot


def render_dual(
    render: RenderService,
    lib: Library,
    record: Record,
    *,
    stage: str = "final",
    max_edge: int | None = None,
    quality: int = 95,
) -> np.ndarray:
    def slot(index: int) -> tuple[np.ndarray, Record]:
        return render_slot(render, lib, record["sources"][index], max_edge=max_edge, quality=quality)

    if stage in ("slot_a", "slot_b"):
        return slot(0 if stage == "slot_a" else 1)[0]
    if stage != "final":
        raise ExportError("bad_stage", "无法识别双片预览阶段。")
    dual = Dual(**record["dual"])
    a, shot_a = slot(0)
    b, shot_b = slot(1)
    composed = compose_aligned(a, b, dual)
    del a, b

    # 只给 finish_array 共享创意。它负责照片日期戳、边框和拍立得边框上的日期戳的先后次序。
    meta, taken, file_time = photo_meta(lib, shot_b if dual.swap else shot_a)
    frame = parse_frame(record.get("border")) or FrameSpec()
    custom = _custom_logo("final", frame)
    final, _ = finish_array(
        composed,
        EditState(creative=parse_creative(record.get("creative"))),
        stage="final",
        frame=frame,
        stamp=parse_stamp(record.get("stamp")) or StampSpec(),
        crop_rect=None,
        meta=meta,
        taken=taken,
        file_time=file_time,
        from_raw=False,
        logos=render.logos.info_map() if custom else None,
        logo_images=render.logos.image_map(frame.logo) if custom else None,
    )
    return _fit(final, max_edge)


def export_dual(
    render: RenderService,
    lib: Library,
    record: Record,
    dest_dir: Path,
    forbidden: list[Path],
    *,
    long_edge: int | None = None,
    quality: int = 95,
    fmt: str = "jpeg",
) -> ExportResult:
    opts = ExportOptions(long_edge, quality, fmt).validate()
    dest = check_destination(dest_dir, [*forbidden, lib.root])
    dual = Dual(**record["dual"])
    first, second = record["sources"]
    if dual.swap:
        first, second = second, first
    stem = f"{first['name']}_{second['name']}_{dual.mode}"
    if Path(stem).name != stem or "\x00" in stem:
        raise ExportError("bad_name", "照片名称无效。")
    rgb = _fit(render_dual(render, lib, record, quality=quality), long_edge)
    # 复用单图编码器，只传作品说明，不继承任何一张原片的拍摄参数。
    note = f"GXR Studio dual composite ({dual.mode})"
    payload, (width, height) = _finish(Image.fromarray(rgb), {270: note}, {}, None, replace(opts, long_edge=None))
    try:
        dest.mkdir(parents=True, exist_ok=True)
        path, fd = claim_path(dest, stem, FORMATS[fmt][1])
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
        except BaseException:
            path.unlink(missing_ok=True)
            raise
    except OSError as exc:
        raise ExportError("dest_unwritable", "无法导出到这个位置。请换一个文件夹。") from exc
    return ExportResult(path, width, height, len(payload), render=dual.mode, render_label=note, render_kind="dual", format=fmt)
