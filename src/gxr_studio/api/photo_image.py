"""照片缩略图和预览图共用的取图、缓存策略和画面来源响应头。"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote

from fastapi import Request
from fastapi.responses import Response

from ..library import thumbs
from .errors import ApiError


def image_response(request: Request, shot_id: str, size: int, *, c: Any, shot: dict[Any, Any]) -> Response:
    # 导入相机数据/标定包会 purge_variants 删缓存；ensure 返回路径后文件可能马上被删，所以立刻把字节读进内存
    # （不用 FileResponse：它到发送时才打开文件），读不到就重画一次。
    path = data = None
    requested = request.query_params.get("l", "")
    link = thumbs.LutLink(requested) if re.fullmatch(r"[0-9a-f]{16}", requested) else None
    for _ in range(4):
        if link is None:
            path = thumbs.ensure(c.lib, shot, size, c.render)
        else:
            link.actual = None
            path = thumbs.ensure(c.lib, shot, size, c.render, link=link)
        if path is None:
            break
        try:
            data = path.read_bytes()
            break
        except FileNotFoundError:
            continue
    if path is None or data is None:
        raise ApiError(404, "no_image", "无法读取这张照片。文件可能已损坏。")
    tail = path.stem.rsplit("-", 1)[-1]
    edited = tail.startswith("e") and any(ch.isdigit() for ch in tail)
    if "l" in request.query_params:
        # 发出链接后才发生的改色和删除：同页新建的 img 也会复用旧链接上的像素。
        if link is not None and link.actual is not None and link.actual != link.requested:
            c.render.lut_link_versions.invalidate(shot_id, request.query_params.get("lg", ""))
        cache_control = "private, no-cache" if edited and link is not None and link.actual == link.requested else "private, no-store"
    elif edited:
        cache_control = "private, no-cache"
    else:
        cache_control = "private, max-age=31536000, immutable"
    headers = {"Cache-Control": cache_control}
    if path.stem.endswith("-" + thumbs.EMBEDDED_VARIANT):
        headers.update({"X-GXR-Look": "embedded", "X-GXR-Label": quote(thumbs.EMBEDDED_LABEL)})
    else:
        look = thumbs.look_of(shot, c.render)  # 这张图不是内嵌的，所以不传 lib
        if look["kind"] != "camera-jpg":
            headers.update({"X-GXR-Look": look["kind"], "X-GXR-Label": quote(look["label"])})
        if look["prediction"]:
            headers["X-GXR-Prediction"] = "1"
    return Response(data, media_type="image/jpeg", headers=headers)
