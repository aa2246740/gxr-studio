"""Detect whether this host's Pillow C extension contracts FMA (e.g. macOS arm64)."""

from __future__ import annotations

import platform
import sys
from functools import lru_cache

from PIL import Image, ImageDraw

IS_DARWIN_ARM64 = sys.platform == "darwin" and platform.machine() == "arm64"


@lru_cache(maxsize=1)
def pillow_uses_fma() -> bool:
    """Probe Pillow's compiled wide-line FMA contraction (always True on macOS arm64)."""
    canvas = Image.new("L", (16, 16), 0)
    ImageDraw.Draw(canvas).line([(2, 1), (416721299, 240594154)], fill=255, width=3)
    fused = canvas.getpixel((2, 0)) == 0
    if IS_DARWIN_ARM64:
        assert fused, "macOS arm64 Pillow must keep FMA contraction"
    return fused
