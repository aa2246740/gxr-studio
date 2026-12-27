"""M2 的 HTTP 接口：配方列表、sidecar 里的配方、调整、曲线和创意效果、电脑预测的预览图。业务逻辑在 render/ 里。

所有颜色结果都是"电脑预测"：响应头 `X-GXR-Prediction: 1`，`X-GXR-Label`（百分号编码的中文标签）说明是否已标定。
没有导入相机数据时，预览返回 409 加完整状态（`status`），而不是一张不对的图。
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import replace
from typing import Annotated, Any, Literal, TypedDict
from urllib.parse import quote

from anyio import from_thread
from fastapi import APIRouter, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, SkipValidation, with_config

from ..crop import Crop, CropError
from ..halfframe_compose import half_edit_for, pair_half_shots
from ..halfframe_pairs import has_pair_raw, is_pair_second
from ..library import sidecar as sc
from ..library.edits import RevisionConflict
from ..lut.errors import LutError
from ..lut.spaces import DISPLAY
from ..observe import log
from ..raw.dng import RawDecodeError
from ..render import edits as render_edits
from ..render.camera_recipe import editor_edit
from ..render.cancel import RenderCancelled, cancel_when
from ..render.params import (
    EditError,
    EditState,
    parse_adjust,
    parse_creative,
    parse_curve,
    parse_lut,
    parse_lut_gr4_bridge,
    parse_recipe,
    same_recipe_entries,
)
from ..render.service import NoRaw, RenderUnavailable
from .errors import ApiError
from .routes import _shot_or_404, ctx

router = APIRouter()

MAX_EDGE_LIMIT = 4096
# 正常情况下编辑记录坏了会自动退回"没有编辑"（见 Library.read_sidecar_*）；真读写不了（权限、磁盘）才到这里


def _sidecar_unreadable() -> ApiError:
    return ApiError(422, "sidecar_unreadable", "这张照片的编辑记录读写不了。请检查图库文件夹的权限后再试。")


@with_config(ConfigDict(extra="forbid"))
class CreativeRequest(TypedDict, total=False):
    """创意滤镜。省略强度时使用整数档位，强度为零时清除效果。"""

    kind: Annotated[Literal["none", "hdf", "halation", "light_leak"], Field(default="none")]
    level: Annotated[Literal[1, 2, 3], Field(default=2)]
    strength: Annotated[float, Field(ge=0, le=100)] | None
    seed: Annotated[int, Field(default=1, ge=1, le=65535)]


# 请求保留原始字段类型，统一交给 parse_creative 校验，错误码和 sidecar、粘贴一致。
class EditRequest(BaseModel):
    """出现在请求体里的块才会被改；值为 null = 还原这一块。"""

    recipe: dict[Any, Any] | None = None
    lut: str | None = None
    lut_gr4_bridge: bool | None = None
    adjust: dict[Any, Any] | None = None
    curve: dict[Any, Any] | None = None
    creative: SkipValidation[CreativeRequest | None] = None
    geometry: dict[Any, Any] | None = None
    frame: dict[Any, Any] | None = None
    stamp: dict[Any, Any] | None = None
    expected_rev: int | None = None


class RenderRequest(BaseModel):
    """不落盘的实时预览：出现的块盖过 sidecar 里的，没出现的用 sidecar 的。"""

    recipe: dict[Any, Any] | None = None
    lut: str | None = None
    lut_gr4_bridge: bool | None = None
    adjust: dict[Any, Any] | None = None
    curve: dict[Any, Any] | None = None
    creative: SkipValidation[CreativeRequest | None] = None
    geometry: dict[Any, Any] | None = None
    crop: dict[Any, Any] | None = None
    frame: dict[Any, Any] | None = None
    stamp: dict[Any, Any] | None = None


# ---- 小工具 -----------------------------------------------------------------


def _edit_error(exc: EditError) -> ApiError:
    extra = {"detail": exc.detail} if exc.detail else None
    return ApiError(422, exc.code, exc.message, extra)


def _unavailable(c: Any, exc: RenderUnavailable) -> ApiError:
    return ApiError(409, exc.code, exc.message, {"status": c.render.status()})


def _read_edit(c: Any, shot: dict[Any, Any], *, inherit_recipe: bool = True) -> tuple[EditState, dict[Any, Any]]:
    try:
        return render_edits.read(c.lib, shot, c.render.recipe_menu() if inherit_recipe else None)
    except sc.SidecarCorrupt as exc:
        raise _sidecar_unreadable() from exc
    except EditError as exc:
        raise _edit_error(exc) from exc


def _payload(
    c: Any,
    shot: dict[Any, Any],
    side: dict[Any, Any],
    warning: str | None = None,
) -> dict[Any, Any]:
    edit, problem = editor_edit(side, shot, c.render.recipe_menu())
    out = render_edits.describe(side, edit)
    if edit.recipe is not None and edit.recipe.kind == "local":
        try:
            out["local_recipe"] = c.render.recipes.get(edit.recipe.id or "")
        except ValueError:
            out["local_recipe"] = None
    out["render"] = (
        {"available": False, "reason": problem.code, "message": f"{problem.message} 照片调整仍可保存，暂不生成拍摄配方预测。"}
        if problem is not None
        else _render_info(c, shot, edit)
    )
    if warning:
        out["warning"] = warning
    return out


def _same_plan_recipe(p1: Any, p2: Any) -> bool:
    return same_recipe_entries(p1.entry_sha256, p2.entry_sha256)


def _plan_fields(plan: Any) -> dict[str, Any]:
    return {
        "label": plan.label,
        "calibrated": plan.calibrated,
        "reasons": list(plan.reasons),
        "unit": plan.unit,
        "slot": plan.slot,
        "defaulted": plan.defaulted,
        "effective_levels": plan.levels,
        "entry_sha256": plan.entry_sha256,
        "record_sha256": plan.record_sha256,
        "binding_sha256": plan.binding_sha256,
        "quality": plan.quality,
        "model_iso": plan.model_iso,
    }


def _render_info(c: Any, shot: dict[Any, Any], edit: EditState) -> dict[Any, Any]:
    svc = c.render
    pair_raw = has_pair_raw(shot)
    if "dng" not in shot["files"] and not pair_raw:
        if shot.get("recipe_tag"):
            return {"available": True, "reason": "no_raw", "recipe": "none", "message": "拍摄配方预测需要 RAW 文件；当前显示相机 JPG"}
        from ..finish.approx import ENABLED

        approx = ENABLED and svc.available()
        return {
            "available": True,
            "reason": None if approx else "no_raw",
            "recipe": "approx" if approx else "none",
            "message": "" if approx else "配方需要 RAW 文件。拍摄时将画质设为 RAW+JPEG。",
        }
    halves: tuple[Any, Any] | None = None
    try:
        if pair_raw:
            from ..halfframe_compose import combined_plan, pair_plans

            p1, p2, *_ = pair_plans(svc, shot, edit)
            plan = combined_plan(p1, p2)
            if not _same_plan_recipe(p1, p2):
                halves = (p1, p2)
        else:
            plan = svc.plan(shot, edit)
    except RenderUnavailable as exc:
        return {"available": False, "reason": exc.code, "message": exc.message, "status": svc.status()}
    except EditError as exc:
        return {"available": False, "reason": exc.code, "message": exc.message}
    if halves is not None:
        return {
            "available": True,
            "prediction": True,
            "label": plan.label,
            "calibrated": plan.calibrated,
            "reasons": list(plan.reasons),
            "unit": None,
            "slot": None,
            "defaulted": None,
            "effective_levels": None,
            "entry_sha256": None,
            "record_sha256": None,
            "binding_sha256": None,
            "quality": None,
            "model_iso": None,
            "halves": [_plan_fields(halves[0]), _plan_fields(halves[1])],
        }
    return {
        "available": True,
        "prediction": True,
        **_plan_fields(plan),
    }


def _merge(edit: EditState, body: RenderRequest | None) -> EditState:
    if body is None:
        return edit
    from ..finish.spec import parse_frame, parse_geometry, parse_stamp

    given = body.model_fields_set
    try:
        return EditState(
            recipe=parse_recipe(body.recipe) if "recipe" in given else edit.recipe,
            adjust=parse_adjust(body.adjust) if "adjust" in given else edit.adjust,
            creative=parse_creative(body.creative) if "creative" in given else edit.creative,
            curve=parse_curve(body.curve) if "curve" in given else edit.curve,
            geometry=parse_geometry(body.geometry) if "geometry" in given else edit.geometry,
            frame=parse_frame(body.frame) if "frame" in given else edit.frame,
            stamp=parse_stamp(body.stamp) if "stamp" in given else edit.stamp,
            lut=parse_lut(body.lut) if "lut" in given else edit.lut,
            lut_gr4_bridge=parse_lut_gr4_bridge(body.lut_gr4_bridge) if "lut_gr4_bridge" in given else edit.lut_gr4_bridge,
        )
    except EditError as exc:
        raise _edit_error(exc) from exc


def _crop_of(side: dict[Any, Any]) -> Crop | None:
    raw = side.get("crop")
    return Crop(raw["preset"], tuple(raw["rect"]), float(raw.get("angle_deg", 0.0))) if raw else None


def _prepare_render_target(
    c: Any,
    shot: dict[Any, Any],
    body: RenderRequest | None,
    stage: str | None,
    view: str | None,
) -> tuple[dict[Any, Any], EditState, dict[Any, Any], str | None]:
    if view in ("first", "second"):
        if not is_pair_second(shot):
            raise ApiError(422, "bad_view", "这张照片不是半格一对，不能切换单张视图。")
        try:
            s1, s2 = pair_half_shots(shot)
        except ValueError as exc:
            raise ApiError(422, "bad_view", "找不到配对照片的源文件。") from exc
        half = s1 if view == "first" else s2
        edit, _side = _read_edit(c, shot, inherit_recipe=False)
        merged = _merge(edit, body)
        if "dng" in half["files"]:
            half = {**half, "files": {k: v for k, v in half["files"].items() if k != "jpg"}}
            edit = half_edit_for(c.render, half, merged)
        else:
            edit = replace(merged, recipe=None)
        return half, replace(edit, geometry=None, frame=None, stamp=None), {}, stage or "final"

    inherit = stage != "original" and not (body is not None and "recipe" in body.model_fields_set)
    edit, side = _read_edit(c, shot, inherit_recipe=inherit)
    edit = _merge(edit, body)
    if body is not None and "crop" in body.model_fields_set:
        side = {**side, "crop": body.crop}
    use_stage = stage or ("final" if "dng" not in shot["files"] or edit.lut is not None or not edit.creative.is_identity else None)
    return shot, edit, side, use_stage


def _client_gone(request: Request) -> Callable[[], bool]:
    """出图在线程池里跑：回事件循环问一下这个请求的连接断了没有。页面刷新、换照片或中止 fetch 时浏览器会断开。"""

    def gone() -> bool:
        try:
            return bool(from_thread.run(request.is_disconnected))
        except RuntimeError:  # 不在 AnyIO 工作线程里（直接调用）：当作还有人等
            return False

    return gone


def _stage_response(
    request: Request,
    c: Any,
    shot: dict[Any, Any],
    edit: EditState,
    side: dict[Any, Any],
    use_stage: str,
    *,
    max_edge: int | None,
    quality: int,
    size: str | None,
    cache: bool,
) -> Response:
    from ..finish.serve import render_stage

    done: tuple[bytes, dict[str, str]] | None = None
    try:
        with cancel_when(_client_gone(request)):
            done = render_stage(c.render, c.lib, shot, edit, side, stage=use_stage, max_edge=max_edge, quality=quality, cache=cache)
    except RenderCancelled:
        pass  # 出了 except 再报错：不让异常链拉住算到一半的大数组
    except RenderUnavailable as exc:
        raise _unavailable(c, exc) from exc
    except NoRaw as exc:
        raise ApiError(409, "no_raw", str(exc) or "配方需要 RAW 文件。拍摄时将画质设为 RAW+JPEG。") from exc
    except EditError as exc:
        raise _edit_error(exc) from exc
    except RawDecodeError as exc:
        raise ApiError(422, "raw_unreadable", "这份 RAW 暂时读不出来。请换一张照片或重新导入后再试。") from exc
    if done is None:  # 请求方已经走了，这个回应没人收；不会给出半张图
        log.event(logging.INFO, "render_cancelled", stage=use_stage, size=size or "")
        raise ApiError(409, "render_cancelled", "这次出图已取消。")
    jpeg, labels = done
    headers = {"Cache-Control": "private, no-cache", "X-GXR-Cache": labels.get("cache") or "miss"}
    if use_stage == "uncropped" and labels.get("valid"):
        headers["X-GXR-Valid-Rect"] = labels["valid"]
    if use_stage == "final":
        machine = labels.get("label") if labels.get("label") in {"prediction", "approx", "original"} else "original"
        if machine == "original" and labels.get("id") == "camera-jpg":
            machine = "camera-jpg"
        headers["X-GXR-Label"] = quote(str(machine))
        headers["X-GXR-Calibrated"] = "1" if labels.get("calibrated") == "1" else "0"
        if labels.get("scale"):
            headers["X-GXR-Scale"] = labels["scale"]
        if machine == "prediction":
            headers["X-GXR-Prediction"] = "1"
        elif machine == "approx":
            headers["X-GXR-Look"] = "approx"
    return Response(jpeg, media_type="image/jpeg", headers=headers)


def _render(
    request: Request,
    shot_id: str,
    body: RenderRequest | None,
    max_edge: int | None,
    exact: bool,
    apply_crop: bool,
    quality: int,
    stage: str | None = None,
    size: str | None = None,
    view: str | None = None,
) -> Response:
    from ..finish.serve import SIZE_EDGE

    c = ctx(request)
    shot = _shot_or_404(c, shot_id)
    if stage not in (None, "final", "uncropped", "original"):
        raise ApiError(422, "bad_stage", "请求无效。请刷新页面后重试。")
    if view not in (None, "diptych", "first", "second"):
        raise ApiError(422, "bad_view", "请求无效。请刷新页面后重试。")
    if size not in (None, "thumb", "preview", "full"):
        raise ApiError(422, "bad_size", "请求无效。请刷新页面后重试。", {"detail": "尺寸只能是 thumb、preview 或 full"})
    if max_edge is None and size in SIZE_EDGE:
        max_edge = SIZE_EDGE[size]
    if max_edge is not None and not 64 <= max_edge <= MAX_EDGE_LIMIT:
        raise ApiError(422, "bad_size", "请求无效。请刷新页面后重试。", {"detail": f"max_edge 要在 64 到 {MAX_EDGE_LIMIT} 之间"})
    if not 30 <= quality <= 100:
        raise ApiError(422, "bad_quality", "请求无效。请刷新页面后重试。", {"detail": "品质要在 30 到 100 之间。"})
    # 成片按编辑缓存（finish.serve._stage_key）：半格一对（含单张视图）每档尺寸都存，单张照片只存全尺寸
    cache = is_pair_second(shot) or max_edge is None
    shot, edit, side, use_stage = _prepare_render_target(c, shot, body, stage, view)
    if use_stage:
        return _stage_response(request, c, shot, edit, side, use_stage, max_edge=max_edge, quality=quality, size=size, cache=cache)
    try:
        crop = _crop_of(side) if apply_crop else None
        out = c.render.render_preview(shot, edit, max_edge=max_edge, exact=exact, crop=crop, quality=quality)
    except RenderUnavailable as exc:
        raise _unavailable(c, exc) from exc
    except NoRaw as exc:
        raise ApiError(409, "no_raw", "配方需要 RAW 文件。拍摄时将画质设为 RAW+JPEG。") from exc
    except EditError as exc:
        raise _edit_error(exc) from exc
    except RawDecodeError as exc:
        raise ApiError(422, "raw_unreadable", "无法读取 RAW 文件。文件可能已损坏。", {"detail": str(exc)}) from exc
    except CropError as exc:
        raise ApiError(422, exc.code, exc.message) from exc
    except ValueError as exc:  # 例如色表行不对称：冻结模型不能预测这个条目
        raise ApiError(422, "cannot_predict", "无法生成电脑预测。请重试。", {"detail": str(exc)}) from exc
    etag = f'"{out.key}"'
    headers = {
        "ETag": etag,
        "Cache-Control": "private, no-cache",
        "X-GXR-Prediction": "1",
        "X-GXR-Calibrated": "1" if out.plan.calibrated else "0",
        "X-GXR-Label": "prediction",
        "X-GXR-Render-Key": out.key,
        "X-GXR-Cache": "hit" if out.cache_hit else "miss",
        "X-GXR-Timing": ";".join(f"{k}={v:.1f}" for k, v in out.ms.items()),
    }
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(out.jpeg, media_type="image/jpeg", headers=headers)


# ---- 状态与配方列表 ------------------------------------------------------------


@router.get("/api/render/status", response_model=None)
def render_status(request: Request) -> Any:
    return ctx(request).render.status()


@router.get("/api/recipes", response_model=None)
def list_recipes(request: Request) -> dict[Any, Any]:
    """3 个单元 × 8 个底子，以及每个底子有哪些旋钮、每个旋钮能取哪些档位（含到顶标记）。没导入相机数据也能列。"""
    svc = ctx(request).render
    status = svc.status()
    return {
        "status": status,
        "units": svc.catalog(),
        "note": "",
    }


# ---- sidecar 里的编辑 -----------------------------------------------------------


@router.get("/api/photos/{shot_id}/edit", response_model=None)
def get_edit(shot_id: str, request: Request) -> Any:
    c = ctx(request)
    shot = _shot_or_404(c, shot_id)
    _edit, side = _read_edit(c, shot, inherit_recipe=False)
    return _payload(c, shot, side, c.lib.sidecar_problem(shot))


@router.put("/api/photos/{shot_id}/edit", response_model=None)
def put_edit(shot_id: str, body: EditRequest, request: Request) -> Any:
    c = ctx(request)
    shot = _shot_or_404(c, shot_id)
    changes = {
        k: getattr(body, k)
        for k in ("recipe", "lut", "lut_gr4_bridge", "adjust", "curve", "geometry", "frame", "stamp", "creative")
        if k in body.model_fields_set
    }
    warning = c.lib.sidecar_problem(shot)
    try:
        if changes.get("lut") is not None:
            try:
                target, _item = c.render.luts.target(changes["lut"])
            except LutError as exc:
                raise ApiError(exc.status, exc.code, exc.message, exc.extra) from exc
            if target.input_space not in DISPLAY and "dng" not in shot["files"] and not has_pair_raw(shot):
                raise EditError("lut_needs_raw", "这个 LUT 需要 RAW 文件")
        _edit, side = render_edits.write(c.lib, shot, changes, c.render.recipe_menu(), expected_rev=body.expected_rev, recipes=c.render.recipes)
    except EditError as exc:
        raise _edit_error(exc) from exc
    except RevisionConflict as exc:
        raise ApiError(409, "rev_conflict", "这张照片已在别处修改。请刷新后重试。", {"detail": f"现在是第 {exc.current} 版"}) from exc
    except sc.SidecarTooNew as exc:
        raise ApiError(409, "sidecar_too_new", "这张照片的编辑来自更新的版本。请更新 GXR Studio。") from exc
    except sc.SidecarCorrupt as exc:
        raise _sidecar_unreadable() from exc
    return _payload(c, shot, side, warning)


@router.delete("/api/photos/{shot_id}/edit", response_model=None)
def delete_edit(shot_id: str, request: Request) -> Any:
    c = ctx(request)
    shot = _shot_or_404(c, shot_id)
    warning = c.lib.sidecar_problem(shot)
    try:
        _edit, side = render_edits.write(
            c.lib,
            shot,
            {
                "recipe": None,
                "lut": None,
                "lut_gr4_bridge": None,
                "adjust": None,
                "curve": None,
                "creative": None,
                "geometry": None,
                "frame": None,
                "stamp": None,
            },
            c.render.menu,
        )
    except sc.SidecarTooNew as exc:
        raise ApiError(409, "sidecar_too_new", "这张照片的编辑来自更新的版本。请更新 GXR Studio。") from exc
    except sc.SidecarCorrupt as exc:
        raise _sidecar_unreadable() from exc
    return _payload(c, shot, side, warning)


# ---- 预览图 ---------------------------------------------------------------------


@router.get("/api/photos/{shot_id}/render", response_model=None)
def get_render(
    shot_id: str,
    request: Request,
    max_edge: int | None = None,
    exact: bool = False,
    crop: bool = False,
    quality: int = 88,
    stage: str | None = None,
    size: str | None = None,
    view: str | None = None,
) -> Any:
    """按 sidecar 里的编辑渲染。`stage=final` 是成片，`uncropped` 是裁剪页的整幅画面，`view=first|second` 预览半格单张整幅。"""
    return _render(request, shot_id, None, max_edge, exact, crop, quality, stage, size, view)


@router.post("/api/photos/{shot_id}/render", response_model=None)
def post_render(
    shot_id: str,
    body: RenderRequest,
    request: Request,
    max_edge: int | None = None,
    exact: bool = False,
    crop: bool = False,
    quality: int = 88,
    stage: str | None = None,
    size: str | None = None,
    view: str | None = None,
) -> Any:
    """请求体里出现的块盖过 sidecar，不落盘。拖动滑块时用这个。"""
    return _render(request, shot_id, body, max_edge, exact, crop, quality, stage, size, view)
