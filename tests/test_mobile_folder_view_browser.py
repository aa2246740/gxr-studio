"""「选文件夹」走 showDirectoryPicker({ mode: 'read' })（folder-pick-view，机主 2026-12-01，`browser_serial`）。

机主：Chromium 给 ``<input webkitdirectory>`` 弹「将 854 个文件上传到此网站？」，误导性极强。有 showDirectoryPicker 时改走目录句柄，
浏览器问的是能否查看这个文件夹。Chromium 1280×800，页面里的 showDirectoryPicker 换成假的一棵目录句柄树：

- 开始页和网格「更多」的小字换成「查看」那句（一行）；调用时带 ``{mode: 'read'}``；不弹选择框，也不建目录选择框。
- 第一个文件夹：一对照片、它的 ._ 文件、.Trashes 里的一张、另一张只有 JPG 的。进来两张（一张 DNG、一张 JPG），不说「没用上」。
- 第二个文件夹（同名的文件夹里一个和那张 JPG 同名的 DNG，拍摄时间不同）：按文件夹配上那张 JPG，不另外留一张。
  这一步要靠记下的相对文件夹（句柄给的 File 没有 webkitRelativePath），只看拍摄时间是配不上的。
- 同样两个文件夹走 ``<input webkitdirectory>``（去掉 showDirectoryPicker）：格子和角标一模一样，小字是「上传」那句。
- 取消：不说话、照片不变、不弹选择框。不允许查看：说一句。SecurityError：退回选择框，以后小字换回「上传」那句。

只用 a12-50 的样本；报告里没有文件名、拍摄时间或 EXIF。截图只在设了 ``GXR_FOLDER_VIEW_SHOTS`` 时拍。
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

import pytest

from support import samples
from support.export_pipeline_cases import check
from test_mobile_camera_recipe_browser import _prereq
from test_mobile_ui_browser import _drive

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_folder_view_browser.mjs"
VIEW_NOTE = "浏览器会问能否查看这个文件夹；照片只在这台电脑上读取，不会上传。"
PICK_NOTE = "浏览器可能会问是否“上传”，其实文件只在这台电脑上读取，不会传出去。"
DENIED = "浏览器没有允许查看这个文件夹"
# 合成的 AppleDouble 头（magic 0x00051607、版本 2），不是哪张照片的元数据。
APPLEDOUBLE = b"\x00\x05\x16\x07\x00\x02\x00\x00" + b"\x00" * 120


def _pairs() -> list[tuple[Path, Path]]:
    folder = samples.a12_50_samples()
    if not folder.is_dir():
        samples.missing("captures/a12-50 样本不在本机")
    out: list[tuple[Path, Path]] = []
    for stem in sorted({p.stem for p in folder.iterdir() if p.suffix.upper() in (".DNG", ".JPG")}):
        dng = next((p for p in folder.iterdir() if p.stem == stem and p.suffix.upper() == ".DNG"), None)
        jpg = next((p for p in folder.iterdir() if p.stem == stem and p.suffix.upper() == ".JPG"), None)
        if dng is not None and jpg is not None:
            out.append((dng, jpg))
    if len(out) < 3:
        samples.missing(f"a12-50: need 3 RAW+JPG pairs, found {len(out)}")
    return out[:3]


def _tree(root: Path, files: list[str]) -> dict[str, Any]:
    """真的目录 → 假句柄树（按名字排）。文件给下标，内容由驱动的 page.route 从 ``files`` 里发。"""
    children: list[dict[str, Any]] = []
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if entry.is_dir():
            children.append(_tree(entry, files))
        else:
            files.append(str(entry))
            children.append({"name": entry.name, "idx": len(files) - 1, "mtime": int(entry.stat().st_mtime * 1000)})
    return {"name": root.name, "children": children}


@pytest.fixture(scope="module")
def steps(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    _prereq()
    tmp = tmp_path_factory.mktemp("folder_view")
    (p1_dng, p1_jpg), (p2_dng, p2_jpg), (p3_dng, p3_jpg) = _pairs()
    del p2_dng
    first = tmp / "pick1" / "CARD"
    dcim = first / "DCIM" / "100RICOH"
    dcim.mkdir(parents=True)
    for src in (p1_dng, p1_jpg, p2_jpg):
        shutil.copy2(src, dcim / src.name)
    (dcim / f"._{p1_jpg.name}").write_bytes(APPLEDOUBLE)
    (first / ".Trashes" / "501").mkdir(parents=True)
    shutil.copy2(p3_jpg, first / ".Trashes" / "501" / p3_jpg.name)
    # 第二个文件夹：同一个相对文件夹里，和只有 JPG 的那张同名的 DNG（另一张照片的，拍摄时间不同）。
    second = tmp / "pick2" / "CARD"
    (second / "DCIM" / "100RICOH").mkdir(parents=True)
    shutil.copy2(p3_dng, second / "DCIM" / "100RICOH" / f"{p2_jpg.stem}{p3_dng.suffix}")
    files: list[str] = []
    trees = [_tree(first, files), _tree(second, files)]
    shots = os.environ.get("GXR_FOLDER_VIEW_SHOTS", "")
    if shots:
        Path(shots).mkdir(parents=True, exist_ok=True)
    report_path = tmp / "report.json"
    manifest = {
        "trees": trees,
        "files": files,
        "dirs": [str(first), str(second)],
        "firstCells": 2,
        "shotsDir": shots,
        "reportPath": str(report_path),
    }
    manifest_path = tmp / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    result = _drive(DRIVER, manifest_path, tmp, "", timeout=600)
    check(report_path.is_file(), "driver wrote its report")
    report = json.loads(report_path.read_text(encoding="utf-8"))
    check(result.returncode == 0 and report.get("error") is None, f"driver completed without error: {report.get('error')}")
    check(report["pageErrors"] == [], f"no page errors: {report['pageErrors']}")
    # 报告里不留照片名：格子的 id 换成「pair」（那一对）、「jpg-only」（只有 JPG 的那张）或「other」。
    names = {p1_dng.stem.lower(): "pair", p2_jpg.stem.lower(): "jpg-only"}
    for flow in report["steps"].values():
        for key in ("first", "second"):
            if isinstance(flow, dict) and isinstance(flow.get(key), list):
                flow[key] = sorted(({**c, "id": names.get(c["id"], "other")} for c in flow[key]), key=lambda c: c["id"])
    return {**report["steps"], "flowErrors": report["flowErrors"]}


def test_mobile_folder_view_uses_the_directory_picker(steps: dict[str, Any]) -> None:
    check(not steps["flowErrors"].get("view"), f"picker flow completed: {steps['flowErrors']}")
    view = steps["view"]
    check(view["note"] == {"text": VIEW_NOTE, "lines": 1}, f"start: one-line 「查看」 note, not the 「上传」 one: {view['note']}")
    titles = [row["title"] for row in view["gridRows"]]
    check("选文件夹" in titles, f"更多 has 「选文件夹」: {titles}")
    check(view["gridRows"][titles.index("选文件夹")]["detail"] == VIEW_NOTE, "更多: the row carries the 「查看」 note")
    check(view["calls"][:2] == ['{"mode":"read"}'] * 2, f"showDirectoryPicker called read-only for both picks: {view['calls']}")
    check(view["firstChooser"] is False and view["secondChooser"] is False, "no file chooser (no 「上传」 dialog) on the picker path")
    want_first = [{"id": "jpg-only", "fmt": "JPG"}, {"id": "pair", "fmt": "DNG"}]
    check(view["first"] == want_first, f"first folder: the pair and the JPG-only photo, no ._ or .Trashes copy: {view['first']}")
    check(view["firstToast"] is None, f"first folder: nothing reported as unused: {view['firstToast']}")
    want_second = [{"id": "jpg-only", "fmt": "DNG"}, {"id": "pair", "fmt": "DNG"}]
    check(view["second"] == want_second, f"second folder: the DNG joins the JPG in the same folder: {view['second']}")


def test_mobile_folder_view_pairs_like_the_input_path(steps: dict[str, Any]) -> None:
    check(not steps["flowErrors"].get("input") and not steps["flowErrors"].get("view"), f"both flows completed: {steps['flowErrors']}")
    view, inp = steps["view"], steps["input"]
    check(inp["note"] == {"text": PICK_NOTE, "lines": 1}, f"input path keeps the 「上传」 note: {inp['note']}")
    titles = [row["title"] for row in inp["gridRows"]]
    check(inp["gridRows"][titles.index("选文件夹")]["detail"] == PICK_NOTE, "input path: 更多 row keeps the 「上传」 note")
    check(inp["firstChooser"] is True and inp["secondChooser"] is True, "input path opens the chooser")
    check(inp["first"] == view["first"], f"first folder: same photos and badges on both paths: {inp['first']} vs {view['first']}")
    check(inp["second"] == view["second"], f"second folder: same pairing on both paths: {inp['second']} vs {view['second']}")


def test_mobile_folder_view_cancel_deny_and_fallback(steps: dict[str, Any]) -> None:
    check(not steps["flowErrors"].get("view"), f"picker flow completed: {steps['flowErrors']}")
    view = steps["view"]
    check(view["cancelToast"] is None and view["cancelChooser"] is False, f"cancel: no toast, no chooser: {view['cancelToast']}")
    check(view["cancelCells"] == 2, f"cancel: photos unchanged: {view['cancelCells']}")
    check(view["denyToast"] == DENIED and view["denyChooser"] is False, f"permission denied: one short note: {view['denyToast']}")
    check(view["securityChooser"] is True, "SecurityError: falls back to the folder chooser")
    titles = [row["title"] for row in view["securityRows"]]
    check(view["securityRows"][titles.index("选文件夹")]["detail"] == PICK_NOTE, "after the fallback the row shows the 「上传」 note")
    check(view["dirInputs"] == 1, f"only the fallback created a folder input: {view['dirInputs']}")
    check(view["startSecurityChooser"] is True, "start page SecurityError: falls back to the folder chooser")
    start_note = view["startSecurityNote"]
    check(start_note == {"text": PICK_NOTE, "lines": 1}, f"start page: after the fallback the note says 「上传」 at once: {start_note}")
