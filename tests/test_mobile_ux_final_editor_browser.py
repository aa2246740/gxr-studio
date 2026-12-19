"""ux-final-editor（2026-11-30，`browser_serial`）：电脑和 iPad 先「调整」，配方参数页挪到「裁剪」后面。

开发服务器（读 `__gxrEdits`）、SwiftShader、合成校准包、a12-50 样本照片和 g250 测试包的相机配方文件：
- 电脑 1512×982 和 iPad 1366×1024 打开照片在「调整」（曝光），顺序 调整 · 裁剪 · 配方参数 · 更多；下面那条在 LUT 时那一键叫「LUT 设置」，
  里面是 LUT 面板。手机照旧先「配方」。
- 「?」卡片：配方参数页第一次打开时自己弹一次，最宽 320；Esc、点外面、「知道了」关；以后只在点「?」时出来（换照片也不弹）。
- 「相机配方表」：彩色 9 行、原厂标准 8 行没有 Amt、黑白 Cont High Shad Fade Filt；相机的写法、中文名、大号等宽数字；改过的行有圆点和
  相机里的档位；表头、表尾和「复制文字」那一句。电脑居中最宽 460，手机是底部面板。
- 「还原」：改过才能点，点一次 rev 只加 1、档位回到打开时；双击一根旋钮回到打开时的档位；改过的数值是强调色。
- 饱和度（松手才换）：拖动时「松手生效」，松手以后「套用中…」直到新表换上。
- 手机：配方名旁边「参数」，点开是「配方参数 · <配方名>」，右头「相机配方表」和「?」，旋钮条末尾「还原」；再点选中的卡照样进去。
- 换工具时面板回到顶上；配方卡写「配方预览」，筛选表写「自定义配方」。

报告里没有文件名、拍摄时间或 EXIF。`GXR_UX_EDITOR_REPORT=<文件>` 把整份报告写下来；`GXR_UX_EDITOR_SHOTS=<目录>` 存截图。
"""

from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

import pytest

from gxr_studio.camdata import calib_export, store
from support import samples
from support.mobile_ui_calib import pack_files
from test_g250 import _need_g185_or_g250
from test_mobile_ui_browser import PKG, RUNTIME, _drive, _need, _pairs

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_ux_final_editor_browser.mjs"
COLOR_ROWS = ["Amt", "Cont", "High", "Shad", "Fade", "Sat", "Warm", "Tint", "Split"]
STOCK_ROWS = ["Cont", "High", "Shad", "Fade", "Sat", "Warm", "Tint", "Split"]
MONO_ROWS = ["Cont", "High", "Shad", "Fade", "Filt"]
CN = {
    "Amt": "强度",
    "Cont": "对比度",
    "High": "高光",
    "Shad": "阴影",
    "Fade": "褪色",
    "Sat": "饱和度",
    "Warm": "色温",
    "Tint": "色调",
    "Split": "分离色调",
    "Filt": "黑白滤镜",
}
HELP = (
    "两种调法 调整：修这张照片。曝光、对比度、颜色都在这里，只算进导出的照片。"
    " 配方参数：改配方本身。数字和相机菜单一样，点「相机配方表」可以在相机里照着设。"
    " GXR Studio 只读存储卡，不会改相机里的配方。 知道了"
)
FOOT = "GXR Studio 只读存储卡，请照表在相机里设置。"


def _redact(text: str) -> str:
    return re.sub(r"/(?:Volumes|Users|private|var/folders|tmp)/\S+", "[path]", text)[-800:]


def _run(tmp_path: Path) -> dict[str, Any]:
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    files = _pairs()[:4]
    if len(files) < 4:
        samples.missing("need two a12-50 DNG+JPG pairs")
    raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
    _parsed, entries = store.entries_from_dat(raw250, library=lib250)
    pack = pack_files({name: entries[(unit, 4)] for unit, name in enumerate(("jlaunch", "qlaunch", "l08firm"))})
    pack_zip = tmp_path / "calib.zip"
    pack_zip.write_bytes(calib_export.zip_bytes(pack, (2026, 11, 30, 9, 0, 0)))
    shots = os.environ.get("GXR_UX_EDITOR_SHOTS", "")
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps({"files": [str(p) for p in files] + [str(dat250), str(fx250)], "pack": str(pack_zip), "shotsDir": shots or None}),
        encoding="utf-8",
    )
    proc = _drive(DRIVER, manifest, tmp_path, "", timeout=600)
    raw = [line for line in proc.stdout.splitlines() if line.startswith("{")]
    assert raw, _redact((proc.stdout or "") + (proc.stderr or ""))
    got: dict[str, Any] = json.loads(raw[-1])
    dump = os.environ.get("GXR_UX_EDITOR_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(got, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return got


def _sheet_rows(sheet: dict[str, Any], want: list[str]) -> None:
    rows = sheet["rows"]
    assert [r["cam"] for r in rows] == want, rows
    assert [r["cn"] for r in rows] == [CN[c] for c in want]
    assert all(r["digits"] >= 20 and "tabular-nums" in r["tabular"] for r in rows), rows
    assert sheet["title"] == "相机配方表" and sheet["aria"] == "相机配方表" and sheet["foot"] == FOOT and sheet["copyBtn"] == "复制文字"
    assert sheet["entry"] == ["相机配方表"], sheet["entry"]


def test_editor_opens_on_adjust_with_knob_page_sheet_and_restore(tmp_path: Path) -> None:
    got = _run(tmp_path)
    # 1. 电脑先「调整」（曝光），顺序和名字（驱动一开头就记下，先看它）；LUT 时那一键叫「LUT 设置」。
    c = got.get("computer") or {}
    opened = c.get("opened")
    assert opened is not None, got["error"]
    assert opened["layout"] == "ipad-landscape"
    assert opened["selected"] == ["adjust"] and opened["band"] == "adjust" and opened["adjustKey"] == "exposure_ev", opened
    assert opened["order"] == ["adjust", "recipe", "crop", "frame", "more"], opened
    assert opened["labels"] == ["调整", "配方", "裁剪", "边框", "更多"], opened
    assert got["error"] is None, got["error"]

    # 复审 P2：停在「调整」时配方状态就在面板顶上那一行（整页只有这一个），点它开原来那张「配方状态」表。
    st = c["status"]
    assert st["tool"] == "adjust" and st["visible"] is True and st["count"] == 1, st
    assert st["text"] == "校准范围外（推算）" and st["state"] == "uncalibrated", st
    assert st["inBand"] is True and st["rowFits"] is True and st["textFits"] is True, st
    assert c["statusSheet"]["title"] == "配方状态" and "校准范围外（推算）：" in c["statusSheet"]["text"], c["statusSheet"]
    assert c["statusAfterSheet"]["selected"] == ["adjust"], c["statusAfterSheet"]
    assert c["lut"]["labels"][1] == "LUT" and c["lut"]["lutPanel"] is True, c["lut"]
    assert c["back"]["labels"][1] == "配方"
    assert got["secondPhoto"]["tabs"]["selected"] == ["adjust"]
    ip = got["ipad"]
    assert ip["opened"]["selected"] == ["adjust"] and ip["opened"]["order"] == ["adjust", "recipe", "crop", "frame", "more"], ip
    assert ip["panelW"] == 392, ip  # 有触摸的 iPad 尺寸不变
    ips = ip["statusOnAdjust"]
    assert ips["tool"] == "adjust" and ips["visible"] and ips["count"] == 1 and ips["rowFits"] and ips["textFits"], ips
    ph = got["phone"]
    assert ph["opened"]["layout"] == "phone-portrait" and ph["opened"]["selected"] == ["recipe"], ph["opened"]
    assert ph["opened"]["order"] == ["recipe", "adjust", "crop", "frame", "more"] and ph["opened"]["labels"][0] == "配方"

    # 2. 「?」：打开配方参数页之前没弹，第一次打开时弹（LUT 设置那一下不算），Esc 关；再来不弹；点开、「知道了」、点外面。
    assert c["beforeKnobs"]["open"] is False
    auto = c["autoOpen"]
    assert auto["open"] is True and auto["width"] <= 320 and auto["inView"] and auto["text"] == HELP, auto
    assert c["afterEsc"]["open"] is False and c["again"]["open"] is False
    assert c["clicked"]["open"] is True and c["done"]["open"] is False and c["outside"]["open"] is False
    assert got["secondPhoto"]["help"]["open"] is False
    assert ip["qInTop"] == 1 and ip["help"]["open"] is True  # iPad 也是这台设备第一次
    assert ph["autoOpen"]["open"] is True and ph["helpAgain"]["open"] is False

    # 3. 相机配方表：三种配方的行；表头；电脑居中最宽 460。
    sheets = got["sheets"]
    _sheet_rows(sheets["color"], COLOR_ROWS)
    _sheet_rows(sheets["stock"], STOCK_ROWS)
    _sheet_rows(sheets["mono"], MONO_ROWS)
    assert re.fullmatch(r"GR 正片 · 相机里 01 · (50mm|28mm|MOUNT)", sheets["color"]["header"]), sheets["color"]["header"]
    assert sheets["stock"]["header"].startswith("原厂标准 · 相机里 04 · ")
    box = sheets["color"]["box"]
    assert box["width"] <= 460 and abs(box["left"] - box["right"]) <= 1 and abs(box["top"] - box["bottom"]) <= 1, box
    assert not any(r["changed"] for r in sheets["color"]["rows"]) and sheets["color"]["copied"] == "GR 正片（相机里 · 01）：和相机里一样"

    # 4. 还原：没改不能点；改了对比度两格、褪色一格：强调色、相机配方表两行有圆点、复制那一句；点一次 rev +1，档位回去。
    r = got["restore"]
    assert r["r0"] == {"text": "还原", "disabled": True}
    assert r["plain"]["changed"] is False and r["changedVal"]["changed"] is True and r["changedVal"]["color"] != r["plain"]["color"]
    assert r["changedSheet"] == [["Cont", r["changedVal"]["text"], "相机里 0"], ["Fade", "+1", "相机里 0"]], r["changedSheet"]
    assert r["copied"] == f"GR 正片（相机里 · 01）：对比度 {r['changedVal']['text']} · 褪色 +1，其余不变", r["copied"]
    assert r["r1"]["disabled"] is False
    assert r["e2"]["rev"] == r["e1"]["rev"] + 1, (r["e1"], r["e2"])
    assert r["e2"]["choice"] == {"id": "builtin:1", "unit": r["e1"]["choice"]["unit"]}
    assert all(v == 0 for k, v in r["e2"]["levels"]["builtin:1"].items() if k != "amount"), r["e2"]
    assert r["r2"]["disabled"] is True and r["restoredVal"] == r["plain"]
    assert r["hiMoved"]["changed"] is True and r["hiBack"]["changed"] is False and r["hiBack"]["text"] == "0"

    # 6. 饱和度：拖动时「松手生效」，松手后「套用中…」，新表换上后收起。
    rel = got["release"]
    assert re.fullmatch(r"饱和度 [+-]?\d+ · 松手生效", rel["pill"]) and rel["cueTag"] == "松手生效" and rel["liveTag"] == "", rel
    assert rel["applying"]["flag"] == "1" and rel["applying"]["text"] == "套用中…" and float(rel["applying"]["opacity"]) < 1, rel
    assert rel["landed"]["flag"] == "0" and rel["landed"]["hidden"] is True and rel["keyChanged"] is True, rel

    # 5（一部分）。换工具时面板回到顶上。
    assert got["scrollReset"] == 0

    # 7. 手机「参数」胶囊和配方参数页。
    assert ph["cards"]["pill"] == "参数" and ph["cards"]["fine"] is False
    name = ph["cards"]["name"]
    assert ph["knobs"]["name"] == f"配方参数 · {name}" and ph["knobs"]["fine"] is True
    assert ph["knobs"]["sheetBtn"] == "相机配方表" and ph["knobs"]["q"] is True and ph["knobs"]["qRightOfSheet"] is True
    assert ph["knobs"]["fits"]["btn"] is True and ph["knobs"]["fits"]["nameW"] >= 60, ph["knobs"]["fits"]
    assert ph["knobs"]["chips"][-1] == "还原" and ph["knobs"]["lbl"] in ("中性转换", "配方预览")  # .lbl 照旧是舞台说明，可能刚好换成新表
    assert ph["viaCard"]["fine"] is True and ph["viaCard"]["name"] == "配方参数 · GR 正片" and ph["viaCard"]["chips"][-1] == "还原"
    sb = ph["sheetBox"]
    assert sb["bottom"] == 0 and sb["left"] == 0 and sb["right"] == 0 and ph["sheetRows"] >= 5, sb

    # 8. 配方面板的字。
    assert "配方预览" in got["cardSource"] and "电脑预测" not in got["cardSource"], got["cardSource"]
    assert "自定义配方" in got["filter"] and "我的配方" not in got["filter"], got["filter"]

    for key in ("computerErrors", "ipadErrors", "phoneErrors"):
        assert got[key] == [], (key, got[key])


WIDE_DRIVER = REPO / "tests" / "support" / "mobile_wide_panel_browser.mjs"
WIDE_DIST = Path(os.environ.get("GXR_WIDE_PANEL_DIST", "") or REPO / "mobile" / "dist")
# MacBook Pro 14″ / 16″ 全屏和放大的浏览器窗口（council R3 量过的那五种）。
WIDE_CASES = [(1440, 900), (1512, 982), (1728, 1117), (1512, 857), (1728, 992)]
# 宽不到 1440 的电脑窗口：13" 那一档直方图 104，11" 那一档照旧 84；旋钮一行 36，一列；面板能滚时底边淡出。
NARROW_CASES = {(1366, 900): ("13", 392, 104), (1280, 800): ("11", 360, 84)}


def test_wide_computer_panel_fits_all_knobs(tmp_path: Path) -> None:
    """第 5 项：生产 dist、Metal。面板约 512、旋钮两列、9 个旋钮和「全部重置」都看得见、3:2 照片最多窄 4 px（比原来的面板宽）。"""
    import subprocess

    from conftest import REAL_HOME

    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")
    _need((WIDE_DIST / "index.html").is_file(), "mobile/dist is missing; run make mobile-build")
    files = _pairs()[:2]
    if len(files) < 2:
        samples.missing("need one a12-50 DNG+JPG pair")
    _raw, _lib, dat250, fx250 = _need_g185_or_g250(250)
    out = tmp_path / "report.json"
    manifest = tmp_path / "manifest.json"
    shots = os.environ.get("GXR_UX_EDITOR_SHOTS", "")
    manifest.write_text(
        json.dumps(
            {
                "distDir": str(WIDE_DIST),
                "files": [str(p) for p in files] + [str(dat250), str(fx250)],
                "cases": [list(c) for c in [*WIDE_CASES, *NARROW_CASES]],
                "out": str(out),
                "shotsDir": shots or None,
            }
        ),
        encoding="utf-8",
    )
    proc = subprocess.run(
        ["node", str(WIDE_DRIVER), str(RUNTIME), str(manifest)],
        cwd=REPO,
        env={**os.environ, "HOME": str(REAL_HOME)},
        check=False,
        capture_output=True,
        text=True,
        timeout=600,
    )
    assert proc.returncode == 0, _redact(proc.stderr)
    report = json.loads(out.read_text(encoding="utf-8"))
    dump = os.environ.get("GXR_WIDE_PANEL_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    rows = {row["size"]: row for row in report["rows"]}
    for row in rows.values():
        assert "error" not in row, f"{row['size']}: {row.get('error')}"
        st = row["adjust"]["status"]
        assert st and st["visible"] and st["rowFits"] and st["textFits"] and st["text"] == "校准范围外（推算）", (row["size"], st)
        assert row["errors"] == [], (row["size"], row["errors"])
        assert row["layout"] == "ipad-landscape", row["size"]
    for (w, h), (klass, panel, hist) in NARROW_CASES.items():
        rec = rows[f"{w}x{h}"]["recipe"]
        assert rows[f"{w}x{h}"]["ipadSize"] == klass and rows[f"{w}x{h}"]["panelW"] == panel, rows[f"{w}x{h}"]
        assert rec["histH"] == hist and rec["rowH"] == 36 and rec["columns"] == 1, (w, h, rec)
        if rec["scroll"]:
            assert rec["fade"] == "1" and "gradient" in rec["mask"] and rec["fadeAtEnd"] == "0", (w, h, rec)
    assert any(rows[f"{w}x{h}"]["recipe"]["scroll"] for w, h in NARROW_CASES), "one narrow case scrolls (fade checked)"
    for w, h in WIDE_CASES:
        row = rows[f"{w}x{h}"]
        size = row["size"]
        assert 500 <= row["panelW"] <= 520, (size, row["panelW"])
        rec, adj = row["recipe"], row["adjust"]
        assert rec["knobs"] == 9 and rec["knobsVisible"] == 9 and rec["columns"] == 2, (size, rec)
        assert rec["target"] is True, (size, "相机配方表 visible", rec)
        # 980px+ 宽屏展开态免滚可见；较矮宽屏要么直接可见，要么滚到底部后完整落在面板内。
        if h >= 980:
            assert adj["target"] is True and adj["scroll"] is False, (size, "全部重置 visible without scroll", adj)
        else:
            assert adj["target"] is True or (adj["scroll"] is True and adj["targetAfterScroll"] is True), (
                size,
                "全部重置 visible or reachable by scroll",
                adj,
            )
        before, after = row["photo"]["before"], row["photo"]["after"]
        assert before and after and after["w"] >= before["w"] - 4 and after["h"] >= before["h"] - 4, (size, row["photo"])
