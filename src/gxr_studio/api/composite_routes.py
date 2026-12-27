"""独立双片作品。预览覆盖项与保存走同一套校验，唯一区别是预览不写回。"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Literal, NotRequired, TypedDict

from fastapi import APIRouter, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from ..crop import CropError
from ..export import ExportError, ExportOptions
from ..finish.compose import encode_jpeg
from ..finish.creative import Dual
from ..finish.dual_compose import export_dual, render_dual
from ..finish.logo_store import LogoError
from ..finish.serve import SIZE_EDGE
from ..halfframe_pairs import has_pair_raw
from ..library.composites import Record, SourceMissing, source_status
from ..library.edits import RevisionConflict
from ..lut.errors import LutError
from ..raw.dng import RawDecodeError
from ..render.params import EditError
from ..render.service import NoRaw, RenderUnavailable
from .errors import ApiError
from .routes import _forbidden_roots, ctx

if TYPE_CHECKING:
    from ..app import Context

router = APIRouter(prefix="/api/composites")
Size = Literal["thumb", "preview", "full"]
Stage = Literal["final", "slot_a", "slot_b"]
Quality = Annotated[int, Query(ge=1, le=100)]
Mode = Literal["dblx_avg", "dblx_bright", "dblx_dark", "dblx_screen", "wide_diptych", "clone_shot"]
JPEG: dict[int | str, dict[str, Any]] = {
    200: {"content": {"image/jpeg": {"schema": {"type": "string", "format": "binary"}}}},
    404: {"description": "作品不存在"},
    409: {"description": "版本冲突或渲染不可用"},
}
ITEM_ERRORS: dict[int | str, dict[str, Any]] = {404: {"description": "作品不存在"}}
MUTATE_ERRORS: dict[int | str, dict[str, Any]] = {
    404: {"description": "作品不存在"},
    409: {"description": "版本冲突或渲染不可用"},
}


class CompositeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CreateComposite(CompositeRequest):
    source_a: str
    source_b: str
    mode: Mode = "dblx_avg"
    title: str | None = None


class CompositePatch(CompositeRequest):
    """只修改提供的字段。slot_a、slot_b 直接接受单片编辑字段，null 清除该片编辑。先同步源片，再应用本次修改。"""

    expected_rev: int | None = Field(default=None, ge=1)
    title: str | None = None
    dual: dict[str, Any] | None = None
    slot_a: dict[str, Any] | None = None
    slot_b: dict[str, Any] | None = None
    creative: dict[str, Any] | None = None
    border: dict[str, Any] | None = None
    frame: dict[str, Any] | None = None
    stamp: dict[str, Any] | None = None
    sync_from_source: Literal["a", "b", "both"] | None = None


class CompositeExport(CompositeRequest):
    dest_dir: str | None = None
    size: Literal["original", "large", "medium", "small"] | None = None
    long_edge: int | None = Field(default=None, ge=64, le=30000)
    quality: Annotated[int, Field(ge=1, le=100)] | Literal["high", "medium", "low"] = 95
    quality_tier: Literal["high", "medium", "low"] | None = None
    format: Literal["jpeg", "png"] = "jpeg"


class SlotView(TypedDict):
    shot_id: str
    name: str
    jpg_sha256: NotRequired[str]
    dng_sha256: NotRequired[str]
    edit: Record
    status: Literal["ok", "changed", "missing"]
    capabilities: dict[str, bool]
    thumb_url: str


class CompositeView(TypedDict):
    schema: Literal["gxr-studio/composite/1"]
    id: str
    rev: int
    created_at: str
    modified: str
    title: NotRequired[str]
    dual: Dual
    sources: tuple[SlotView, SlotView]
    creative: NotRequired[Record]
    border: NotRequired[Record]
    stamp: NotRequired[Record]
    thumb_url: str


class CompositeFile(TypedDict):
    export_id: str
    filename: str
    width: int
    height: int
    bytes: int
    format: Literal["jpeg", "png"]
    mode: Mode


@contextmanager
def _errors(*, creating: bool = False) -> Iterator[None]:
    try:
        yield
    except RevisionConflict as exc:
        raise ApiError(409, "rev_conflict", "作品已更新，请重新载入。", {"rev": exc.current}) from exc
    except SourceMissing as exc:
        raise ApiError(404 if creating else 422, "source_missing", "找不到原照片，或原照片无法读取。") from exc
    except FileNotFoundError as exc:
        raise ApiError(404, "composite_not_found", "找不到这幅双片作品。") from exc
    except (EditError, CropError, ExportError) as exc:
        raise ApiError(422, exc.code, exc.message) from exc
    except RenderUnavailable as exc:
        raise ApiError(409, exc.code, exc.message) from exc
    except NoRaw as exc:
        raise ApiError(409, "no_raw", "配方需要 RAW 文件。") from exc
    except RawDecodeError as exc:
        raise ApiError(422, "source_missing", "无法读取原照片。") from exc
    except (LutError, LogoError) as exc:
        raise ApiError(exc.status, exc.code, exc.message, exc.extra) from exc
    except (OSError, ValueError, TypeError, OverflowError) as exc:
        raise ApiError(422, "bad_composite", "无法读写这幅双片作品。") from exc


def _describe(c: Context, record: Record) -> Record:
    url = f"/api/composites/{record['id']}/render?size=thumb&rev={record['rev']}"
    sources = []
    for slot, stage in zip(record["sources"], ("slot_a", "slot_b"), strict=True):
        status = source_status(c.lib, slot)
        shot = c.lib.get_shot(slot["shot_id"], resolve=False) if status != "missing" else None
        files = shot["files"] if shot else {}
        capabilities = {"jpg": "jpg" in files, "raw": "dng" in files or bool(shot and has_pair_raw(shot))}
        sources.append({**slot, "status": status, "capabilities": capabilities, "thumb_url": f"{url}&stage={stage}"})
    return {**record, "sources": sources, "thumb_url": url}


@router.get("", response_model=dict[str, list[CompositeView]])
def list_composites(request: Request) -> Record:
    c = ctx(request)
    with _errors():
        return {"composites": [_describe(c, record) for record in c.composites.list()]}


@router.post("", status_code=201, response_model=CompositeView, responses={404: {"description": "原照片不存在"}})
def create_composite(request: Request, body: CreateComposite) -> Record:
    c = ctx(request)
    with _errors(creating=True):
        return _describe(c, c.composites.create(body.source_a, body.source_b, body.mode, body.title))


@router.get("/{composite_id}", response_model=CompositeView, responses=ITEM_ERRORS)
def get_composite(request: Request, composite_id: str) -> Record:
    c = ctx(request)
    with _errors():
        return _describe(c, c.composites.get(composite_id))


@router.put("/{composite_id}", response_model=CompositeView, responses=MUTATE_ERRORS)
def update_composite(request: Request, composite_id: str, body: CompositePatch) -> Record:
    c = ctx(request)
    with _errors():
        return _describe(c, c.composites.update(composite_id, body.model_dump(exclude_unset=True)))


@router.delete("/{composite_id}", responses=ITEM_ERRORS)
def delete_composite(request: Request, composite_id: str) -> Record:
    with _errors():
        ctx(request).composites.delete(composite_id)
        return {"deleted": True, "id": composite_id}


def _render(c: Context, record: Record, size: Size, stage: Stage, quality: int) -> Response:
    rgb = render_dual(c.render, c.lib, record, stage=stage, max_edge=SIZE_EDGE[size], quality=quality)
    return Response(
        encode_jpeg(rgb, quality),
        media_type="image/jpeg",
        headers={"Cache-Control": "private, no-store", "X-GXR-Dual-Mode": record["dual"]["mode"]},
    )


@router.get("/{composite_id}/render", response_class=Response, responses=JPEG)
def render_composite(
    request: Request,
    composite_id: str,
    size: Size = "preview",
    stage: Stage = "final",
    quality: Quality = 90,
    rev: int | None = Query(default=None, ge=1),
) -> Response:
    del rev  # 仅作浏览器缩略图缓存键。
    c = ctx(request)
    with _errors():
        return _render(c, c.composites.get(composite_id), size, stage, quality)


@router.post("/{composite_id}/render", response_class=Response, responses=JPEG)
def preview_composite(
    request: Request,
    composite_id: str,
    body: CompositePatch = CompositePatch(),
    size: Size = "preview",
    stage: Stage = "final",
    quality: Quality = 90,
) -> Response:
    c = ctx(request)
    with _errors():
        record = c.composites.update(composite_id, body.model_dump(exclude_unset=True), save=False)
        return _render(c, record, size, stage, quality)


@router.post("/{composite_id}/export", response_model=CompositeFile, responses=MUTATE_ERRORS)
def export_composite(request: Request, composite_id: str, body: CompositeExport = CompositeExport()) -> Record:
    c = ctx(request)
    with _errors():
        record = c.composites.get(composite_id)
        dest = Path(body.dest_dir).expanduser() if body.dest_dir else c.settings.export_dir
        if not dest.is_absolute():
            raise ApiError(422, "bad_destination", "请填写导出到的完整路径。")
        edge = ExportOptions.from_tiers(body.size).long_edge if body.size else body.long_edge
        tier = body.quality_tier or (body.quality if isinstance(body.quality, str) else None)
        quality = ExportOptions.from_tiers(quality=tier).quality if tier else int(body.quality)
        result = export_dual(c.render, c.lib, record, dest, _forbidden_roots(c), long_edge=edge, quality=quality, fmt=body.format)
        return {
            "export_id": c.exports.note_new(result.path.parent, result.path),
            "filename": result.path.name,
            "width": result.width,
            "height": result.height,
            "bytes": result.bytes,
            "format": result.format,
            "mode": record["dual"]["mode"],
        }
