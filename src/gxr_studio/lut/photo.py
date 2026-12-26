"""原 LUT 进入既有成片管线，预览和导出共用颜色步骤。"""

from __future__ import annotations

import os
from collections import deque
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from contextvars import copy_context
from dataclasses import replace
from threading import BoundedSemaphore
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
_EXPORT_WORKERS = min(3, os.cpu_count() or 1)
_EXPORT_SLOTS = BoundedSemaphore(2)  # 最多两张图各多算两块；抢不到的仍在调用线程串行算。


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


def _parallel_blocks(starts: range, block: Callable[[int], None]) -> None:
    # 独立于配方和显卡烘焙的池，避免在同一池里等子任务。按原顺序取结果，先报靠前块的错误。
    pending: deque[Future[None]] = deque()
    pool = ThreadPoolExecutor(_EXPORT_WORKERS, thread_name_prefix="gxr-lut-export")
    try:
        for start in starts:
            if len(pending) == _EXPORT_WORKERS:
                pending.popleft().result()
            checkpoint()  # 只在调用线程检查取消；每块单独复制上下文，保留 NumPy 的 errstate。
            pending.append(pool.submit(copy_context().run, block, start))
        for future in pending:
            future.result()
            checkpoint()  # 最后一批可能已全部提交，仍要检查计算期间发出的取消。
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
    if parallel and scene is None and len(starts) > 1 and _EXPORT_WORKERS > 1 and _EXPORT_SLOTS.acquire(blocking=False):
        try:
            _parallel_blocks(starts, block)
        finally:
            _EXPORT_SLOTS.release()
    else:
        for start in starts:
            checkpoint()
            block(start)
    return cast(np.ndarray, result.reshape(shape))
