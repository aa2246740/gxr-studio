"""原 LUT 进入既有成片管线，预览和导出共用颜色步骤。"""

from __future__ import annotations

import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from dataclasses import replace
from threading import Lock
from typing import Any, cast

import numpy as np

from ..raw import NEUTRAL, Renderer, open_dng, render_full, render_half
from ..render.cancel import checkpoint
from ..render.params import Adjust, EditError, EditState
from ..render.service import RenderUnavailable
from .errors import LutError
from .scene import SceneError, scene_colour
from .spaces import DISPLAY

_BLOCK = 65536
_cpu_count = getattr(os, "process_cpu_count", os.cpu_count)  # Python 3.12 没有 process_cpu_count
_EXPORT_HELPER = Lock()  # 整个进程最多额外算一块。其他导出不等待，算完一块后可再试。


def color_image(
    render: Any,
    lib: Any,
    shot: dict[str, Any],
    edit: EditState,
    *,
    max_edge: int | None,
    quality: int,
    base: str,
    full: bool,
    parallel_lut: bool = False,
) -> tuple[np.ndarray, bool, dict[str, str]]:
    from ..finish.serve import _fit
    from ..finish.serve import color_image as base_image
    from ..halfframe_pairs import has_pair_raw

    try:
        target, item = render.luts.target(edit.lut)
        if target.input_space in DISPLAY:
            stripped = replace(edit, lut=None, adjust=Adjust(), curve=None)
            try:
                rgb, _from_raw, _labels = base_image(render, shot, stripped, max_edge=max_edge, quality=quality, lib=lib, base=base, full=full)
            except RenderUnavailable:
                if edit.recipe is not None:
                    raise
                if has_pair_raw(shot):
                    from ..halfframe_compose import render_pair_rgb

                    rgb, _ = render_pair_rgb(render, lib, shot, EditState(), full=full, neutral=True)
                else:
                    with_dng = open_dng(lib.abspath(shot["files"]["dng"]["relpath"]))
                    try:
                        rgb = render_full(with_dng) if full else render_half(with_dng)
                    finally:
                        with_dng.release()
            rgb = _apply(target, rgb, parallel=full and parallel_lut)
        elif has_pair_raw(shot):
            from ..halfframe_compose import render_pair_lut_scene

            rgb = render_pair_lut_scene(lib, shot, target, _apply, full=full, gr4_bridge=edit.lut_gr4_bridge)
        else:
            if "dng" not in shot["files"]:
                raise EditError("lut_needs_raw", "这个 LUT 需要 RAW 文件")
            dng = open_dng(lib.abspath(shot["files"]["dng"]["relpath"]))
            try:
                colour = scene_colour(dng, gr4_bridge=edit.lut_gr4_bridge, unit=render.photo_unit(shot))

                def display(codes: np.ndarray) -> np.ndarray:
                    return _apply(target, NEUTRAL.display(codes), colour.xyz(codes))

                renderer = Renderer("lut-prediction", "电脑预测", "", False, display)
                rgb = render_full(dng, renderer) if full else render_half(dng, renderer)
            finally:
                dng.release()
    except LutError as exc:
        raise EditError(exc.code, exc.message) from exc
    except SceneError as exc:
        raise EditError(exc.code, "无法换算输入色彩空间。请检查 RAW 文件。") from exc
    # 所有照片调整均在 LUT 后执行，交给 finish_array 完成。
    return (
        _fit(rgb, None if full else max_edge),
        False,
        {
            "kind": "prediction",
            "label": "prediction",
            "text": "电脑预测",
            "id": "lut-prediction",
            "tag": "",
            "description": f"GXR Studio computer prediction: LUT {edit.lut}, {item['input_space']} to {item['output_space']}",
            "detail": "",
            "key": "",
            "cache": "miss",
            "calibrated": "0",
        },
    )


def _with_helper(starts: range, block: Callable[[int], None]) -> bool:
    """调用线程算前一块，唯一的辅助线程算后一块。只有启动失败且尚未算图时才回退。"""
    pool = ThreadPoolExecutor(1, thread_name_prefix="gxr-lut-export")
    try:
        try:
            # submit 先入队才启动线程。先用空任务探测，线程资源不足时不会留下半算的块。
            pool.submit(lambda: None).result()
        except (RuntimeError, OSError):
            return False
        remaining = iter(starts)
        for first in remaining:
            second = next(remaining, None)
            if second is None:
                block(first)
                checkpoint()
                break
            later = pool.submit(copy_context().run, block, second)
            block(first)
            checkpoint()  # 取消只在调用线程检查；两块都失败时先报前一块。
            later.result()
            checkpoint()
        return True
    finally:
        pool.shutdown(wait=True, cancel_futures=True)


def _apply(target: Any, rgb: np.ndarray, xyz: np.ndarray | None = None, *, parallel: bool = False) -> np.ndarray:
    shape = rgb.shape
    flat = rgb.reshape(-1, 3)
    scene = None if xyz is None else xyz.reshape(-1, 3)
    result = np.empty(flat.shape, np.uint8)

    def block(start: int) -> None:
        end = start + _BLOCK
        out = target.render(flat[start:end], None if scene is None else scene[start:end])
        if not np.isfinite(out).all():
            raise EditError("lut_nonfinite", "无法套用 LUT。请检查输入色彩空间。")
        result[start:end] = np.floor(np.clip(out, 0, 255) + 0.5).astype(np.uint8)

    starts = range(0, len(flat), _BLOCK)
    # 按同时导出两张图估算，少于四核或核数未知时不增加线程。
    can_help = parallel and scene is None and (_cpu_count() or 1) >= 4
    for i, start in enumerate(starts):
        checkpoint()
        if can_help and i + 1 < len(starts) and _EXPORT_HELPER.acquire(blocking=False):
            try:
                if _with_helper(starts[i:], block):
                    break
                can_help = False
            finally:
                _EXPORT_HELPER.release()
        block(start)
    return cast(np.ndarray, result.reshape(shape))
