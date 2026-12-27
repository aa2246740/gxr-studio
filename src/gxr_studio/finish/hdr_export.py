"""导出 HDR：照片有编辑时，按成片重新算增益（research/hdr_gainmap/REPORT.md §6）。

底图（转正后的 SDR，相机 JPG 或 RAW 渲染）一定下来，就把同一张 DNG 的 RAW 亮度对齐到底图的全尺寸，作为一个浮点
数据层，跟着成片走同样的几何步骤：

- 裁剪、拉直、透视、畸变、旋转、翻转：对数据层做同样的变换（`geometry.warp_float`、同一个裁剪框）；
- 日期戳和边框：那里不是照片，数据层记为 NaN，增益为 0；
- 曝光、曲线、配方：不需要单独处理。增益按最终成片的"RAW → SDR"关系重新拟合，本来就会适应。

最后在编码之前的成片像素（转正、已经缩到导出尺寸）上算增益图，和导出文件封装在一起；主图就是本来要写出的那份 JPEG，字节不变。
导出只编码一次，所以增益拟合的就是用户编辑出来的那份像素，不是解码回来的 JPEG。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy import ndimage

from ..hdr.container import ContainerError
from ..hdr.gain import (
    HdrUnsupported,
    Params,
    align,
    block_mean,
    check_alignment,
    check_capture,
    compute_gain,
    package,
    pair_raw_luma,
    raw_luma,
    register,
    sdr_luma_grid,
)
from ..raw import RawDecodeError, open_dng
from .frame import apply_frame
from .frame_new import camera_overlay
from .geometry import crop_valid, warp_float
from .spec import FrameSpec, Geometry, StampSpec
from .stamp import apply_stamp

NO_RAW = "no_raw"
NOT_JPEG = "not_jpeg"
_SOLIDS = (0, 255)


def _solid(shape: tuple[int, ...], value: int) -> np.ndarray:
    return np.full((shape[0], shape[1], 3), value, np.uint8)


@dataclass(frozen=True)
class PairHdrSource:
    """半格一对的 RAW 亮度来源（两张 DNG + 共享几何 + 各自原始配对 JPG）。"""

    dng1: Path
    dng2: Path
    first_half: str
    orientation: int
    jpeg1: Path | None = None
    jpeg2: Path | None = None


@dataclass
class HdrTrack:
    """跟着成片走的 RAW 亮度层：(H, W, 2) float32，[RAW 亮度, 过曝]；NaN = 这里不是照片。做不了时 `problem` 是原因。"""

    dng: Path | None
    params: Params = Params()
    layer: np.ndarray | None = None
    problem: str | None = None
    jpeg: Path | None = None  # 原始配对 JPG，不能拿编辑后重写的 EXIF 核对拍摄信息
    pair: PairHdrSource | None = None

    @classmethod
    def for_shot(cls, lib: Any, shot: dict[str, Any], params: Params = Params()) -> HdrTrack:
        """为单张或半格一对构造 `HdrTrack`。半格一对缺任一张 DNG 时退化为无 RAW（`NO_RAW`）。"""
        from ..halfframe_compose import pair_half_shots, pair_orientation_and_half
        from ..halfframe_pairs import has_pair_raw, is_pair_second

        if is_pair_second(shot):
            if not has_pair_raw(shot):
                return cls(None, params=params)
            ori, first_half = pair_orientation_and_half(shot)
            s1, s2 = pair_half_shots(shot)
            f1, f2 = s1["files"], s2["files"]
            return cls(
                None,
                params=params,
                pair=PairHdrSource(
                    dng1=lib.abspath(f1["dng"]["relpath"]),
                    dng2=lib.abspath(f2["dng"]["relpath"]),
                    first_half=first_half,
                    orientation=ori,
                    jpeg1=lib.abspath(f1["jpg"]["relpath"]) if "jpg" in f1 else None,
                    jpeg2=lib.abspath(f2["jpg"]["relpath"]) if "jpg" in f2 else None,
                ),
            )
        files = shot.get("files") or {}
        return cls(
            lib.abspath(files["dng"]["relpath"]) if "dng" in files else None,
            params=params,
            jpeg=lib.abspath(files["jpg"]["relpath"]) if "jpg" in files else None,
        )

    @property
    def active(self) -> bool:
        return self.layer is not None

    def begin(self, base: np.ndarray) -> None:
        """底图定下来以后：读 DNG，对齐到底图，按底图全尺寸重采样。对不齐、读不出来就记下原因，导出照常（不带 HDR）。"""
        if self.pair is None and self.dng is None:
            self.problem = NO_RAW
            return
        try:
            if self.pair is not None:
                p = self.pair
                dng1 = open_dng(p.dng1)
                try:
                    dng2 = open_dng(p.dng2)
                except BaseException:
                    dng1.release()
                    raise
                raw = pair_raw_luma(
                    dng1,
                    dng2,
                    first_half=p.first_half,
                    orientation=p.orientation,
                    first_jpeg=p.jpeg1.read_bytes() if p.jpeg1 is not None else None,
                    second_jpeg=p.jpeg2.read_bytes() if p.jpeg2 is not None else None,
                )
            else:
                assert self.dng is not None  # nosec B101
                raw = raw_luma(open_dng(self.dng))
                if self.jpeg is not None:
                    check_capture(self.jpeg.read_bytes(), raw)
            grid = sdr_luma_grid(base, self.params.map_factor)
            al = align(grid, raw.y)
            check_alignment(al)
            y, clip = register(raw, base.shape[:2], al, grid.shape)
        except HdrUnsupported as exc:
            self.problem = exc.reason
            return
        except RawDecodeError:
            self.problem = "raw_unreadable"
            return
        self.layer = np.dstack([y, clip.astype(np.float32)])

    def split_pair(self, *, first_half: str, orientation: int) -> tuple[HdrTrack, HdrTrack]:
        """从已对齐的双联数据层切出两张单格各自的 `HdrTrack`，复用唯一半格几何。"""
        if self.layer is None:
            prob = self.problem or NO_RAW
            return HdrTrack(None, params=self.params, problem=prob), HdrTrack(None, params=self.params, problem=prob)
        from ..halfframe_compose import split_diptych_halves

        h1, h2 = split_diptych_halves(self.layer, first_half=first_half, orientation=orientation)
        return HdrTrack(None, params=self.params, layer=h1), HdrTrack(None, params=self.params, layer=h2)

    def warp(self, geom: Geometry) -> None:
        if self.layer is not None:
            self.layer = warp_float(self.layer, geom)

    def box(self, x: int, y: int, w: int, h: int) -> None:
        if self.layer is not None:
            self.layer = self.layer[y : y + h, x : x + w]

    def crop(self, rect: tuple[float, float, float, float]) -> None:
        if self.layer is not None:
            self.layer = crop_valid(self.layer, rect)

    def stamp(self, spec: StampSpec, taken: datetime | None, file_time: datetime | None) -> None:
        """日期戳盖住的地方（含发光和抗锯齿边，再外扩 2 像素）不提亮。两张纯色图上各画一次，变了的像素就是日期戳。"""
        if self.layer is None or not spec.enabled:
            return
        mask = np.zeros(self.layer.shape[:2], bool)
        for value in _SOLIDS:
            solid = _solid(self.layer.shape, value)
            mask |= (apply_stamp(solid, spec, taken, file_time) != solid).any(axis=2)
        if mask.any():
            self.layer = self.layer.copy()
            self.layer[ndimage.binary_dilation(mask, iterations=2)] = np.nan

    def frame(
        self,
        spec: FrameSpec,
        meta: dict[str, str],
        logos: dict[str, Any] | None = None,
        logo_images: dict[str, Any] | None = None,
    ) -> None:
        """边框把照片原样贴在画布里：两张纯色图各加一次边框，不一样的那块就是照片的位置，其余记为 NaN。"""
        if self.layer is None or spec.style == "none":
            return
        h, w = self.layer.shape[:2]
        if spec.style in {"camera_white", "camera_film"}:
            # 齿孔完全在黑条内。只遮掉不透明的边条，保留照片原有的 HDR 数据和坐标。
            self.layer = self.layer.copy()
            for item in camera_overlay(w, h, spec.style)["items"]:
                if item["k"] == "rect" and item["radius"] == 0:
                    x, y = item["x"], item["y"]
                    self.layer[y : y + item["h"], x : x + item["w"]] = np.nan
            return
        outs = [apply_frame(_solid(self.layer.shape, v), spec, meta, logos=logos, logo_images=logo_images) for v in _SOLIDS]
        diff = (outs[0] != outs[1]).any(axis=2)
        ys, xs = np.nonzero(diff)
        if ys.size == 0 or (ys.max() - ys.min() + 1, xs.max() - xs.min() + 1) != (h, w):
            self.layer, self.problem = None, "frame_layout"
            return
        canvas = np.full((*outs[0].shape[:2], 2), np.nan, np.float32)
        canvas[ys.min() : ys.min() + h, xs.min() : xs.min() + w] = self.layer
        self.layer = canvas


def _to_grid(layer: np.ndarray, size: tuple[int, int], factor: int) -> tuple[np.ndarray, np.ndarray]:
    """数据层 → 导出尺寸 `size`（宽, 高）→ 增益图网格。块里有一点不是照片，整块算 NaN；有一点过曝就算过曝。"""
    weight = np.isfinite(layer[..., 0]).astype(np.float32)
    planes = [np.where(weight > 0, layer[..., k], 0.0).astype(np.float32) for k in range(2)] + [weight]
    if (layer.shape[1], layer.shape[0]) != size:
        planes = [np.asarray(Image.fromarray(p, "F").resize(size, Image.Resampling.BOX)) for p in planes]
    y, clip, w = (block_mean(p, factor) for p in planes)
    photo = w > 0.999
    raw_y = np.where(photo, y / np.maximum(w, 1e-6), np.nan).astype(np.float32)
    return raw_y, (clip / np.maximum(w, 1e-6)) > 0.01


def finish(payload: bytes, track: HdrTrack, fmt: str, rgb: np.ndarray) -> tuple[bytes, dict[str, Any]]:
    """导出文件 + 编码之前的成片像素 + 跟到最后的数据层 → (HDR JPEG, 说明)。做不了就原样返回 `payload`，说明里写原因。

    `rgb` 是 `payload` 编码之前的那份 uint8 数组（转正、已经缩到导出尺寸）。增益在它上面拟合，不解码 `payload`。"""
    if fmt != "jpeg":
        return payload, {"hdr": False, "reason": NOT_JPEG}
    if track.layer is None:
        return payload, {"hdr": False, "reason": track.problem or NO_RAW}
    p = track.params
    raw_y, clip = _to_grid(track.layer, (rgb.shape[1], rgb.shape[0]), p.map_factor)
    try:
        result = compute_gain(sdr_luma_grid(rgb, p.map_factor), raw_y, clip, p)
        out = package(payload, result, p)
    except HdrUnsupported as exc:
        return payload, {"hdr": False, "reason": exc.reason}
    except ContainerError:
        return payload, {"hdr": False, "reason": "container"}
    return out, {"hdr": True, "gain_max_stops": result.stats["gain_max_stops"]}
