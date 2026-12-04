"""电脑浏览器上的文案不提 iPhone、相册、共享面板、隔空投送、「文件」或触摸手势（desktop-copy，2026-11-26，`browser_serial`）。

- Chromium 1440×900，没有触摸点、指针精确：起始页、帮助、相机配方文件记住以后的起始页、网格 ⋯、拔卡表、编辑器的校准说明、
  调整提示、LUT、编辑器 ⋯、导出选项（HDR 那句和「下载」按钮的图标）、关机图说明、标志表。每屏的可见文字和
  aria-label / title / placeholder 都不含禁词；起始页的图不画手机；「下载」按钮不用共享图标。
- WebKit 手机（390×844）和 iPad（1032×1376，Mac UA + 5 个触摸点）：同样这些屏，文字和属性与基线逐字相同
  （`support/mobile_desktop_copy_baseline.json`，3b5b535d 上抓的，2026-11-30 ux-final-export 只改了帮助、编辑器 ⋯ 那几句后重抓；
  同一天 ux-final-editor 复审 P2 把配方状态挪到 iPad 面板顶上，编辑器那屏多了它的 aria-label 和 title，又重抓一次；
  日期和钟点换成 #；2026-12-01 computer-logo 跟进：标志表「我的标志」下面多了「标志只保存在这台…的浏览器里…再加一次」，
  「添加标志」页脚只剩「透明背景的 PNG 效果最好。」，只这两处，又重抓一次）。
- ux-final-export：三种设备上帮助那句、首次打开的起始页、编辑器 ⋯「这张照片」「复制配方和调整」、时间戳那行的「关」、
  套用前确认框的宽度（电脑和 iPad 最宽 460px、居中）。

默认校准由开发服务器 404（未校准那几句才出来）。只用本地 card250 实拍照片和 g250 相机配方文件；报告里没有文件名、拍摄时间或 EXIF。
重抓基线：`GXR_DESKTOP_COPY_CAPTURE=<文件>`（只在旧提交上用），这时只写文件、不断言。
"""

from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

import pytest

from support.export_pipeline_cases import check
from test_g250 import _need_g185_or_g250
from test_mobile_camera_recipe_browser import _card250_pair, _prereq
from test_mobile_ui_browser import _drive

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_desktop_copy_browser.mjs"
BASELINE = REPO / "tests" / "support" / "mobile_desktop_copy_baseline.json"
SHARE_GLYPH = "M12 15V3M7.5 7.5 12 3l4.5 4.5M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"
FORBIDDEN = re.compile(r"iPhone|iPad|相册|共享面板|隔空投送|AirDrop|「文件」|“文件”|轻点|长按|滑动|捏合|双指|点两下")
# 电脑上每一屏都要走到（拔卡表除外的那几屏缺一不可）。
COMPUTER_SCREENS = (
    "start",
    "help",
    "gridMore",
    "calib",
    "askDat",
    "editor",
    "recipeStatus",
    "adjust",
    "lut",
    "editorMore",
    "exportOptions",
    "offImage",
    "logo",
    "editorPage",
    "remembered",
    "rememberedHelp",
    "rememberedCalib",
    "pulled",
)
COMPARED = tuple(name for name in COMPUTER_SCREENS if name != "editorPage")
# ux-final-export（2026-11-30）的文案。
HELP_PULL = "拔卡前，先确认照片已经{}。GXR Studio 只读存储卡，不会改动卡上的任何文件。"
FIRST_RUN_COMPUTER = "先选一次相机配方文件（存储卡最外层的 GXRCE.DAT 和 GXRFX.BIN），以后每次只选照片。"
FIRST_RUN_TOUCH = "先选一次相机配方文件（存储卡最外层的 GXRCE.DAT 和 GXRFX.BIN），以后每次只选照片。"
CALIB_COMPUTER = "也可以用自己的校准：在 Mac 的 GXR Studio 桌面版里导出校准数据，再点下面的按钮选这个文件。"
LOGO_NOTE = "标志只保存在{}的浏览器里，不会上传；在{}上加的标志要在这里再加一次。"
EXPORT_LEAD_COMPUTER = "「导出」每次都按这里的设置做。做好后点「下载 JPG」，文件存到浏览器的下载文件夹。"


def _card_copy(tmp_path: Path, label: str, pairs: list[tuple[Path, Path]]) -> dict[str, Any]:
    folder = tmp_path / f"card-{label}"
    folder.mkdir()
    files = []
    for pair in pairs:
        for src in pair:
            dst = folder / src.name
            shutil.copyfile(src, dst)
            files.append(str(dst))
    return {"dir": str(folder), "files": files, "count": len(pairs)}


def _run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, only: list[str]) -> dict[str, Any]:
    _prereq()
    _raw, _lib, dat250, fx250 = _need_g185_or_g250(250)
    pairs = [_card250_pair(i) for i in (1, 3, 5)]
    monkeypatch.setenv("GXR_MOBILE_DEFAULT_CALIB", "off")
    report_path = tmp_path / "report.json"
    manifest = {
        "only": only,
        "photos": [str(p) for pair in pairs for p in pair],
        "count": len(pairs),
        "dat": [str(dat250), str(fx250)],
        "cards": {label: _card_copy(tmp_path, label, pairs) for label in only},
        "shareGlyph": SHARE_GLYPH,
        "reportPath": str(report_path),
        "debugDir": os.environ.get("GXR_DESKTOP_COPY_DEBUG"),
        "shotDir": os.environ.get("GXR_DESKTOP_COPY_SHOTS"),
    }
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    try:
        result = _drive(DRIVER, manifest_path, tmp_path, "", timeout=1800)
    finally:
        for card in manifest["cards"].values():
            shutil.rmtree(card["dir"], ignore_errors=True)
    check(report_path.is_file(), "driver wrote its report")
    report: dict[str, Any] = json.loads(report_path.read_text(encoding="utf-8"))
    check(result.returncode == 0 and report.get("error") is None, f"driver completed without error: {report.get('error')}")
    return report


def _final_copy(label: str, screens: dict[str, Any], computer: bool) -> None:
    """帮助、编辑器 ⋯（「这张照片」「复制配方和调整」）、时间戳那行的「关」、确认框宽度（ux-final-export）。"""
    for name in ("help", "rememberedHelp"):
        want = HELP_PULL.format("导出好" if computer else "存到相册")
        check(want in screens[name]["text"], f"{label}: {name} says the card is read only")
        check("写入存储卡" not in screens[name]["text"], f"{label}: {name} no longer mentions writing the card")
    start = screens["start"]["text"]
    check((FIRST_RUN_COMPUTER if computer else FIRST_RUN_TOUCH) in start, f"{label}: first-run lead")
    if not computer:
        check("选文件夹" not in start, f"{label}: no folder hint on touch devices")
    more = screens["editorMore"]
    check(more["text"].startswith("这张照片\n"), f"{label}: the editor ⋯ sheet is titled 这张照片")
    check("复制配方和调整" in more["text"] and "复制调整\n" not in more["text"], f"{label}: 复制配方和调整 entry")
    check(screens["stampRow"]["sub"] == "关", f"{label}: 时间戳 row says 关 while off: {screens['stampRow']['sub']!r}")
    dlg = screens["confirmDlg"]
    check(dlg["closed"] is True, f"{label}: confirm dialog closes with 取消")
    if label == "phone":
        check(abs(dlg["left"] - 24) <= 1 and abs(dlg["right"] - 24) <= 1, f"{label}: confirm dialog keeps its 24 px margins: {dlg}")
    else:
        check(dlg["width"] <= 460.5, f"{label}: confirm dialog at most 460 px wide: {dlg}")
        check(abs(dlg["left"] - dlg["right"]) <= 1, f"{label}: confirm dialog centred: {dlg}")


def _hits(seen: dict[str, Any]) -> list[str]:
    found = FORBIDDEN.findall(seen.get("text") or "")
    for attr in seen.get("attrs") or []:
        found += FORBIDDEN.findall(attr)
    return found


def test_mobile_desktop_copy_computer_has_no_phone_words(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _run(tmp_path, monkeypatch, ["computer"])
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    run = report["runs"]["computer"]
    screens, fails = run["screens"], run["fails"]
    env = screens["env"]
    check(env["touch"] == 0 and env["fine"] is True, "computer context has no touch points and a fine pointer")
    check(fails == {}, f"every computer screen was reached: {sorted(fails)}")
    for name in COMPUTER_SCREENS:
        check(screens.get(name) is not None, f"computer: {name} collected")
        hits = _hits(screens[name])
        check(hits == [], f"computer: {name} has no phone-only words: {sorted(set(hits))}")
    start = screens["start"]
    check(start["hero"]["phone"] is False and start["hero"]["device"] == "computer", "computer: the start picture draws no phone")
    check("选照片，换配方，导出" in start["text"], "computer: heading says 导出")
    check("这台电脑" in start["text"], "computer: privacy line says 这台电脑")
    check("怎么把存储卡接到电脑" in start["text"], "computer: help link wording")
    help_text = screens["help"]["text"]
    for line in (
        "把存储卡插进电脑的 SD 卡槽，或用读卡器接上",
        "在弹出的窗口里打开存储卡的 DCIM 文件夹",
        "第一次用时，再选存储卡最外层的 GXRCE.DAT 和 GXRFX.BIN",
    ):
        check(line in help_text, f"computer help sheet: {line}")
    check("把存储卡接到这台电脑，在弹出的窗口里选照片。" in screens["remembered"]["text"], "computer: remembered lead text")
    check("怎么把存储卡接到电脑" in screens["gridMore"]["text"], "computer: grid ⋯ help row")
    check("换配方、导出" in screens["pulled"]["text"], "computer: pulled-card sheet says 导出")
    check(CALIB_COMPUTER in screens["calib"]["text"], "computer: calibration sheet names the Mac desktop app")
    check(EXPORT_LEAD_COMPUTER in screens["exportOptions"]["text"], "computer: export options lead explains 下载 JPG")
    check(any(a == "aria-label=这张照片" for a in screens["editorPage"]["attrs"]), "computer: editor ⋯ aria-label 这张照片")
    _final_copy("computer", screens, computer=True)
    calib_line = "在 Mac 的 GXR Studio 桌面版里导出校准数据，再点上面的按钮选这个文件"
    check(calib_line in screens["recipeStatus"]["text"], "computer: calibration line has no AirDrop")
    check("选择 GXRCE.DAT 和 GXRFX.BIN" in screens["askDat"]["text"], "computer: camera-files button has no 「文件」")
    adj_text = screens["adjust"]["text"]
    check("双击圆点回到 0" not in adj_text and "点两下圆点回到 0" not in adj_text, "computer: no permanent slider reset caption")
    adj_toast = screens["adjust"].get("toast")
    check(adj_toast == "双击滑块圆点可回到 0", f"computer: one-time slider reset toast says 双击: {adj_toast!r}")
    check(screens["lut"]["dom"] == "LUT 只存在这台电脑上，直接套在照片上，不写入相机。", "computer: LUT footnote")
    check("在支持 HDR 的屏幕上看" in screens["exportOptions"]["text"], "computer: HDR line")
    off_text = screens["offImage"]["text"]
    check("改回 GXROFF.JPG" in off_text and off_text.count("拷到存储卡最外层") == 1, "computer: off-image note, copy step said once")
    check(screens.get("offImageGo") == "下载", f"computer: off-image button says 下载 (F4): {screens.get('offImageGo')!r}")
    # computer-logo 跟进（2026-12-01）：「我的标志」下面说清标志只在这台设备上，手机上加的要再加一次；「添加标志」页脚不再重复
    check(LOGO_NOTE.format("这台电脑", "手机") in screens["logo"]["text"], "computer: logo device note")
    check(screens["logo"]["text"].count("标志只保存在") == 1, "computer: logo storage said once")
    glyphs = screens["exportOptions"]["glyphs"]
    check(any(g["text"] == "导出" for g in glyphs), f"computer: export options has an 导出 button: {glyphs}")
    check(all(g["share"] is False for g in glyphs), f"computer: no share glyph on download buttons: {glyphs}")


def test_mobile_desktop_copy_phone_and_ipad_unchanged(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = _run(tmp_path, monkeypatch, ["phone", "ipad"])
    if report.get("webkitMissing"):
        pytest.skip("Playwright WebKit is not installed")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    got = {label: {name: report["runs"][label]["screens"].get(name) for name in ("env", *COMPARED)} for label in ("phone", "ipad")}
    for label in ("phone", "ipad"):
        check(report["runs"][label]["fails"] == {}, f"{label}: every screen was reached: {report['runs'][label]['fails']}")
        _final_copy(label, report["runs"][label]["screens"], computer=False)
    capture = os.environ.get("GXR_DESKTOP_COPY_CAPTURE")
    if capture:
        Path(capture).write_text(json.dumps(got, ensure_ascii=False, indent=1, sort_keys=True) + "\n", encoding="utf-8")
        pytest.skip("baseline captured")
    want = json.loads(BASELINE.read_text(encoding="utf-8"))
    check(got["phone"]["env"]["touch"] == 1 and got["ipad"]["env"]["touch"] == 5, "phone has 1 touch point, iPad 5")
    for label in ("phone", "ipad"):
        for name in COMPARED:
            check(got[label][name] == want[label][name], f"{label}: {name} text and attributes equal the baseline")
        logo_text = report["runs"][label]["screens"]["logo"]["text"]
        # thisDevice() 在拉丁字和中文之间留一个空格：「这台 iPhone 的浏览器里」
        device, other = ("这台 iPhone ", "电脑") if label == "phone" else ("这台 iPad ", "手机或电脑")
        check(LOGO_NOTE.format(device, other) in logo_text, f"{label}: logo device note")
        go = report["runs"][label]["screens"].get("offImageGo")
        check(go == "导出", f"{label}: off-image button still says 导出: {go!r}")
