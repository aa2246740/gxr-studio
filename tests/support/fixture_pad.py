"""Lightweight synthetic and cloned photo helpers so UI grid tests do not require gigabytes of real captures."""

from __future__ import annotations

import shutil
from collections.abc import Sequence
from pathlib import Path

import numpy as np
from PIL import Image

from support.dng_writer import write_dng


def _write_camera_jpeg(dest: Path, index: int, *, size: tuple[int, int] = (320, 240), day_offset: int = 0) -> Path:
    w, h = size
    yy, xx = np.mgrid[0:h, 0:w]
    r = ((xx * 255) // max(1, w - 1) + index * 17) % 256
    g = ((yy * 255) // max(1, h - 1) + index * 31) % 256
    b = ((xx + yy + index * 53) * 3) % 256
    rgb = np.stack([r, g, b], axis=-1).astype(np.uint8)
    im = Image.fromarray(rgb, "RGB")
    exif = im.getexif()
    exif[271] = "RICOH"
    exif[272] = "GXR A12"
    exif[274] = 1
    sec = index % 60
    minute = (index // 60) % 60
    day = max(1, 18 - day_offset)
    exif[306] = f"2026:11:{day:02d} 10:{minute:02d}:{sec:02d}"
    im.save(dest, format="JPEG", quality=85, exif=exif.tobytes())
    return dest


def synth_jpegs(dest: Path, count: int, *, prefix: str = "R900") -> list[Path]:
    """Generate ``count`` lightweight camera-named JPEGs with distinct pixels and timestamps."""
    dest.mkdir(parents=True, exist_ok=True)
    out: list[Path] = []
    for idx in range(count):
        path = dest / f"{prefix}{idx + 1:04d}.JPG"
        out.append(_write_camera_jpeg(path, idx))
    return out


def synth_pairs(dest: Path, count: int, *, prefix: str = "R910", group_sizes: Sequence[int] | None = None) -> list[tuple[Path, Path]]:
    """Generate ``count`` lightweight valid DNG+JPG pairs for grid/keyboard UI tests."""
    dest.mkdir(parents=True, exist_ok=True)
    base_mosaic = np.full((24, 32), 1024, dtype=np.uint16)
    day_for: list[int] = []
    if group_sizes:
        for d, size in enumerate(group_sizes):
            day_for.extend([d] * size)
    out: list[tuple[Path, Path]] = []
    for idx in range(count):
        stem = f"{prefix}{idx + 1:04d}"
        dng = dest / f"{stem}.DNG"
        jpg = dest / f"{stem}.JPG"
        mosaic = base_mosaic.copy()
        mosaic[0, 0] = (1024 + idx * 13) % 4095
        dng.write_bytes(write_dng(mosaic, bps=12, white=4095))
        day_offset = day_for[idx] if idx < len(day_for) else (day_for[-1] + 1 if day_for else 0)
        _write_camera_jpeg(jpg, idx, day_offset=day_offset)
        out.append((dng, jpg))
    return out


def pad_pairs_by_clone(
    seed_pairs: Sequence[tuple[Path, Path]],
    count: int,
    dest: Path,
    *,
    prefix: str = "R920",
) -> list[tuple[Path, Path]]:
    """Return ``count`` pairs, keeping all ``seed_pairs`` and cloning extras under fresh camera stems."""
    if not seed_pairs or len(seed_pairs) >= count:
        return list(seed_pairs[:count])
    dest.mkdir(parents=True, exist_ok=True)
    out: list[tuple[Path, Path]] = list(seed_pairs)
    idx = 0
    while len(out) < count:
        src_dng, src_jpg = seed_pairs[idx % len(seed_pairs)]
        stem = f"{prefix}{idx + 1:04d}"
        dst_dng = dest / f"{stem}.DNG"
        dst_jpg = dest / f"{stem}.JPG"
        shutil.copyfile(src_dng, dst_dng)
        shutil.copyfile(src_jpg, dst_jpg)
        out.append((dst_dng, dst_jpg))
        idx += 1
    return out
