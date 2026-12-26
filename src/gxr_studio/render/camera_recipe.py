"""拍摄标签提供初始配方；只认同一封存目录，用户的显式选择（含关闭）优先。"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from ..camdata.catalog_names import CAMERA_UNITS, CATALOG_GENERATIONS, ISOLATED_CATALOGS, resolve_catalog_position
from ..camdata.datcodec import PROFILES
from ..camdata.engine_bindings import LIBRARY_CATALOG_IDENTITIES
from ..camdata.recipe_tags import RecipeTag, decoded_levels, recipe_payload
from .params import EditError, EditState, RecipeSel, parse_edit
from .recipes import CameraData, Menu


def _loaded_catalog_identity(menu: CameraData) -> str | None:
    lib = (menu.manifest.get("source") or {}).get("library")
    if not isinstance(lib, dict):
        return None
    sha = lib.get("sha256")
    return LIBRARY_CATALOG_IDENTITIES.get(sha) if isinstance(sha, str) else None


def _catalog_recipe(tag: RecipeTag | None, menu: Menu | None) -> tuple[str, dict[Any, Any]] | None:
    if tag is None:
        return None
    tag_id = tag["catalog_identity"]
    target = resolve_catalog_position(tag_id, tag["unit"], tag["position"])
    if target is None:
        return None
    if not isinstance(menu, CameraData) or CATALOG_GENERATIONS.get(tag_id) != PROFILES[menu.manifest["generation"]].library_generation:
        raise EditError("camera_recipe_catalog_missing", "请先导入拍摄时使用的相机配方文件。")
    loaded_id = _loaded_catalog_identity(menu)
    if loaded_id is not None and loaded_id != tag_id and (tag_id in ISOLATED_CATALOGS or loaded_id in ISOLATED_CATALOGS):
        raise EditError("camera_recipe_catalog_missing", "请先导入拍摄时使用的相机配方文件。")
    unit = CAMERA_UNITS[tag["unit"]]
    recipes = next(row["recipes"] for row in menu.listing() if row["id"] == unit)
    if target.kind == "builtin":
        info = next((row for row in recipes if row.get("kind", "builtin") == "builtin" and row["slot"] == target.slot), None)
    else:
        info = next((row for row in recipes if row.get("kind") == "record" and row["name"] == target.name), None)
    return None if info is None else (unit, info)


def _amount_levels(info: dict[Any, Any]) -> list[int] | None:
    control = next((item for item in info["controls"] if item["name"] == "amount"), None)
    if control is None:
        return None
    return list(control["levels"][1 if control["cap_lower"] else 0 : -1 if control["cap_upper"] else None])


def recipe_tag_payload(tag: RecipeTag | None, menu: Menu | None = None) -> dict[str, Any] | None:
    try:
        hit = _catalog_recipe(tag, menu)
    except EditError:
        hit = None
    return recipe_payload(tag, amount_levels=_amount_levels(hit[1]) if hit else None)


def recorded_recipe(tag: RecipeTag | None, menu: Menu) -> RecipeSel | None:
    hit = _catalog_recipe(tag, menu)
    if hit is None or tag is None:
        return None
    unit, info = hit
    stored_levels = decoded_levels(tag, _amount_levels(info))
    if tag["knob_code"] and tag["knob_code"][0] != "-" and stored_levels is not None and stored_levels["amount"] is None:
        raise EditError("camera_amount_unknown", "强度未知，无法生成拍摄配方预测。请核对拍摄时使用的相机配方文件。")
    levels = {name: value for name, value in (stored_levels or {}).items() if value is not None}
    if stored_levels is not None and any(stored_levels.get(control["name"]) is None for control in info["controls"]):
        raise EditError("camera_knobs_mismatch", "相机记录的旋钮与配方目录不匹配。", "缺少可调旋钮的值")
    selection = RecipeSel(unit, info["slot"], tuple(sorted(levels.items())), info.get("kind", "builtin"), info.get("id"))
    menu.request_for(selection)  # 不钳位，也不把目录不支持的非零旋钮吞掉。
    return selection


def photo_edit(side: dict[Any, Any], shot: dict[Any, Any], menu: Menu) -> EditState:
    edit = parse_edit(side)
    # JPEG 已含机内配方颜色；只有 RAW 能重算拍摄旋钮。显式用户选择仍优先。
    if "recipe" in side or "dng" not in shot.get("files", {}):
        return edit
    selection = recorded_recipe(shot.get("recipe_tag"), menu)
    return replace(edit, recipe=selection)


def editor_edit(side: dict[Any, Any], shot: dict[Any, Any], menu: Menu) -> tuple[EditState, EditError | None]:
    """存储状态必须有效；拍摄配方不可预测时，电脑编辑仍可读写。"""
    stored = parse_edit(side)
    try:
        return photo_edit(side, shot, menu), None
    except EditError as problem:
        return stored, problem
