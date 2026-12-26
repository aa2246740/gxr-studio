"""生成网格导入手动基准的两张合成渐变图。给没有照片的临时目录，基准驱动逐张改 EXIF 时间。"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image


def generate(dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    for width, height in ((640, 480), (4288, 2848)):
        pixels = np.empty((height, width, 3), dtype=np.uint8)
        pixels[:, :, 0] = np.arange(width, dtype=np.uint32)[None, :] * 255 // width
        pixels[:, :, 1] = np.arange(height, dtype=np.uint32)[:, None] * 255 // height
        pixels[:, :, 2] = pixels[:, :, 0] // 2 + pixels[:, :, 1] // 2
        exif = Image.Exif()
        exif[306] = "2026:05:06 13:00:00"
        exif[274] = 1
        with (dest / f"{width}.jpg").open("xb") as file:
            Image.fromarray(pixels).save(file, "JPEG", quality=85, exif=exif)


if __name__ == "__main__":
    generate(Path(sys.argv[1]))
