"""边框标志、尺寸与颜色模式跨照片/跨刷新记忆的浏览器回归测试（合成 JPG，不依赖真机样本）。"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from test_mobile_ui_browser import MODULES, PKG, RUNTIME, _drive, _need

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_frame_logo_pref_browser.mjs"


def _make_jpg(dest: Path, color: tuple[int, int, int], mtime: float) -> None:
    img = Image.new("RGB", (900, 600), color)
    ImageDraw.Draw(img).rectangle((180, 120, 720, 480), fill=(min(255, color[0] + 40), color[1], max(0, color[2] - 20)))
    img.save(dest, format="JPEG", quality=90)
    os.utime(dest, (mtime, mtime))


def _make_logo_png(dest: Path) -> None:
    img = Image.new("RGB", (240, 120), (255, 255, 255))
    ImageDraw.Draw(img).rounded_rectangle((12, 12, 228, 108), radius=18, fill=(255, 0, 255))
    img.save(dest, format="PNG")


def test_mobile_frame_logo_pref_persists_across_photos_and_reload(tmp_path: Path) -> None:
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")

    p1 = tmp_path / "R0009001.JPG"
    p2 = tmp_path / "R0009002.JPG"
    logo = tmp_path / "magenta-mark.png"
    _make_jpg(p1, (70, 95, 120), 1730000000)
    _make_jpg(p2, (90, 85, 70), 1730000010)
    _make_logo_png(logo)

    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"photos": [str(p1), str(p2)], "logoPng": str(logo)}), encoding="utf-8")

    result = _drive(DRIVER, manifest, tmp_path, "", timeout=300)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-3000:]
    report = json.loads(result.stdout.strip().splitlines()[-1])
    why = json.dumps(report, ensure_ascii=False, indent=1)
    assert report["ok"] is True and report["error"] is None, why
    assert report["pageErrors"] == [], why

    f = report["facts"]
    lid = f["logoId"]
    assert lid not in (None, "ricoh", "none"), why
    assert f["prefAfterPick"] == {"logo": lid, "logo_size": "large", "logo_mode": "orig"}, why

    # 照片 2：预览卡先出标志，gallery 不污染，hasselblad 继承，撤销/重做对称
    assert f["photo2CardMagenta"] >= 1, why
    assert f["photo2Gallery"] == {
        "style": "gallery",
        "logo": "ricoh",
        "show_logo": True,
        "logo_mode": "auto",
        "logo_size": "medium",
    }, why
    assert f["photo2Hasselblad"] == {
        "style": "hasselblad",
        "logo": lid,
        "show_logo": True,
        "logo_mode": "orig",
        "logo_size": "large",
    }, why
    assert f["photo2StageMagenta"] >= 30, why
    assert f["photo2AfterUndo"] == f["photo2Gallery"], why
    assert f["photo2AfterRedo"] == f["photo2Hasselblad"], why

    # 切到「不显示」保留尺寸与颜色；刷新后继承「不显示」，选回自定义标志带回「大 + 原色」
    assert f["prefAfterNone"] == {"logo": "none", "logo_size": "large", "logo_mode": "orig"}, why
    assert f["afterReloadNone"] == {
        "style": "leica",
        "logo": "none",
        "show_logo": False,
        "logo_mode": "auto",
        "logo_size": "medium",
    }, why
    assert f["afterRepickCustom"] == {
        "style": "leica",
        "logo": lid,
        "show_logo": True,
        "logo_mode": "orig",
        "logo_size": "large",
    }, why
    assert f["prefAfterRepick"] == {"logo": lid, "logo_size": "large", "logo_mode": "orig"}, why

    # 再次刷新保持自定义标志；删除后回退 ricoh + auto 且保留大尺寸
    assert f["reloadCardMagenta"] >= 1, why
    assert f["afterReloadCustom"] == {
        "style": "hasselblad",
        "logo": lid,
        "show_logo": True,
        "logo_mode": "orig",
        "logo_size": "large",
    }, why
    assert f["prefAfterDelete"] == {"logo": "ricoh", "logo_size": "large", "logo_mode": "auto"}, why

    # 残留失效标志 ID 静默回退，不弹缺失提示
    assert f["afterGhostBorder"] == {
        "style": "leica",
        "logo": "ricoh",
        "show_logo": True,
        "logo_mode": "auto",
        "logo_size": "medium",
    }, why
    assert f["prefAfterGhost"] == {"logo": "ricoh", "logo_size": "small", "logo_mode": "auto"}, why
    assert not any("标志" in msg and ("删" in msg or "找不到" in msg) for msg in f["ghostToasts"]), why

    # 竞态回归：logoStore 未加载完成时继承失效标志、改色、加载完成后静默回退并清理撤销/重做栈
    assert f["raceLoadedBeforeClick"] is False, why
    assert f["raceBorderBeforeLoad"] == {
        "style": "leica",
        "logo": "logo_ghost_race",
        "show_logo": True,
        "logo_mode": "orig",
        "logo_size": "large",
    }, why
    expected_healed = {
        "style": "leica",
        "logo": "ricoh",
        "show_logo": True,
        "logo_mode": "auto",
        "logo_size": "medium",
    }
    assert f["raceBorderAfterLoad"] == expected_healed, why
    assert f["raceHistoryCounts"] == {"undo": 2, "redo": 0}, why
    assert f["raceBorderAfterUndo"] == expected_healed, why
    assert f["raceBorderAfterRedo"] == expected_healed, why
    assert f["racePrefAfter"] == {"logo": "ricoh", "logo_size": "large", "logo_mode": "auto"}, why
    assert not any("标志" in msg and ("删" in msg or "找不到" in msg) for msg in f["raceToasts"]), why

    # IndexedDB 读取失败不误清偏好
    assert f["idbErrState"] == {"loaded": True, "loadedOk": False}, why
    assert f["prefAfterIdbErr"] == {"logo": "logo_keep_on_err", "logo_size": "large", "logo_mode": "orig"}, why
