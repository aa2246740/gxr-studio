"""phone-landscape-parity（2026-12-01，`browser_serial`）：手机横屏 844×390 和竖屏一样摸得到配方参数、LUT 色彩空间和裁剪手柄。

parity 审计（41 项 × 8 种版式）只在手机横屏找到缺口：
- 「参数」→ 配方参数页、相机配方表、「?」两种调法：带头在手机横屏整个藏着，入口都在里面。
- LUT 输入色彩空间面板：390 高时选项那一块被挤成一条线，选项叠在下面的分段键底下。
- 裁剪：照片贴着视口上沿，上面的手柄有 8 px 在视口外。

每个控件先滚进视口，再在中心点 `elementFromPoint`，打到的必须是它自己。开发服务器、SwiftShader、合成校准包、a12-50 样本照片、
g250 测试包的相机配方文件和合成 `.cube`；报告里没有文件名、拍摄时间或 EXIF。`GXR_PHONE_L_SHOTS=<目录>` 存截图，
`GXR_PHONE_L_REPORT=<文件>` 把整份报告写下来。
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
DRIVER = REPO / "tests" / "support" / "mobile_phone_landscape_parity_browser.mjs"


def _redact(text: str) -> str:
    return re.sub(r"/(?:Volumes|Users|private|var/folders|tmp)/\S+", "[path]", text)[-800:]


def _cube() -> str:
    lines = ['TITLE "phone-l identity"', "# Input: sRGB", "LUT_3D_SIZE 2"]  # 写明输入空间：点卡直接选上，再从「色彩空间」进面板
    lines += [f"{r:.1f} {g:.1f} {b:.1f}" for b in (0, 1) for g in (0, 1) for r in (0, 1)]
    return "\n".join(lines) + "\n"


def _run(tmp_path: Path) -> dict[str, Any]:
    _need(shutil.which("node") is not None, "node is required")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    files = _pairs()[:2]
    if len(files) < 2:
        samples.missing("need one a12-50 DNG+JPG pair")
    raw250, lib250, dat250, fx250 = _need_g185_or_g250(250)
    _parsed, entries = store.entries_from_dat(raw250, library=lib250)
    pack = pack_files({name: entries[(unit, 4)] for unit, name in enumerate(("jlaunch", "qlaunch", "l08firm"))})
    pack_zip = tmp_path / "calib.zip"
    pack_zip.write_bytes(calib_export.zip_bytes(pack, (2026, 12, 1, 9, 0, 0)))
    cube = tmp_path / "identity.cube"
    cube.write_text(_cube(), encoding="utf-8")
    shots = os.environ.get("GXR_PHONE_L_SHOTS", "")
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "files": [str(p) for p in files] + [str(dat250), str(fx250)],
                "pack": str(pack_zip),
                "cube": str(cube),
                "shotsDir": shots or None,
            }
        ),
        encoding="utf-8",
    )
    proc = _drive(DRIVER, manifest, tmp_path, "", timeout=300)
    raw = [line for line in proc.stdout.splitlines() if line.startswith("{")]
    assert raw, _redact((proc.stdout or "") + (proc.stderr or ""))
    got: dict[str, Any] = json.loads(raw[-1])
    dump = os.environ.get("GXR_PHONE_L_REPORT", "")
    if dump:
        Path(dump).write_text(json.dumps(got, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return got


def test_phone_landscape_reaches_knobs_lut_spaces_and_crop_handles(tmp_path: Path) -> None:
    got = _run(tmp_path)
    assert got["error"] is None, got["error"]
    assert got["layout"] == "phone-landscape" and got["tool"] == "recipe", got

    # 1. 「参数」→ 配方参数页：入口没被盖住，进去以后旋钮和「‹ 配方」也摸得到。
    assert got["pill"]["ok"], got["pill"]
    assert got["fine"]["title"].startswith("配方参数 · ") and got["fine"]["rows"] >= 1, got["fine"]
    assert got["fine"]["nameW"] >= 60, got["fine"]  # 和竖屏一样，标题至少露出 60 px
    assert got["fine"]["knobsBox"] and got["fine"]["knobsBox"]["inView"], got["fine"]  # 滑块那一行不用滚就看得见
    assert got["knob"]["ok"] and got["back"]["ok"], (got["knob"], got["back"])
    # 旋钮一行两行排：名字和档位在上，滑块在下占满整列（一行排开时只有 64 px）。调整的滑块同样。
    assert got["knobRow"]["twoLine"] and got["knobRow"]["trackW"] >= 180, got["knobRow"]
    assert got["adjust"]["ok"] and got["adjust"]["trackW"] >= 180, got["adjust"]
    # 第一次进配方参数页时自己弹的「?」卡片放在照片上，不盖住旋钮和「?」。
    assert got["autoHelp"] is True, got
    assert got["knobUnderHelp"]["ok"] and got["qUnderHelp"]["ok"], (got["knobUnderHelp"], got["qUnderHelp"])
    # 2. 「?」两种调法。
    assert got["q"]["ok"] and got["helpOpen"] is True, got["q"]
    assert got["helpDone"] is None or got["helpDone"]["ok"], got["helpDone"]
    # 3. 相机配方表：每一行和「复制文字」都滚得到。
    assert got["sheetBtn"]["ok"], got["sheetBtn"]
    assert len(got["sheetRows"]) >= 5 and all(r["ok"] for r in got["sheetRows"]), got["sheetRows"]
    assert got["sheetCopy"]["ok"], got["sheetCopy"]
    # 照片不因为带头变小（带头在右边那一列里）。
    assert got["stageAfterKnobs"] == got["stageOnRecipe"], (got["stageOnRecipe"], got["stageAfterKnobs"])

    # 4. LUT 输入色彩空间：每个选项都点得到，点了就选上；下面的分段键和「完成」也没被盖住。
    space = got["space"]
    assert len(space) >= 6, space
    bad = [s for s in space if not (s["ok"] and s["selected"])]
    assert not bad, bad
    assert got["spaceSegs"] and all(s["ok"] for s in got["spaceSegs"]), got["spaceSegs"]
    assert got["spaceDone"]["ok"], got["spaceDone"]

    # 5. 裁剪：每个手柄整个在视口里，四个角的中心点打到角手柄自己；离开裁剪后照片回到原来大小。
    handles = got["handles"]
    assert len(handles) == 8 and all(h["inView"] for h in handles), handles
    assert len(got["corners"]) == 4 and all(c["ok"] for c in got["corners"]), got["corners"]
    # 上下两条边手柄点得到，拖了那条边就跟着走（往里拖 40 px，松手前至少走 20 px），松手后裁剪真的变了。
    for h in ("t", "b"):
        assert got["edges"][h]["ok"] and got["edges"][h]["moved"] >= 20 and got["edges"][h]["committed"], (h, got["edges"][h])
    # 进裁剪、拖边、出裁剪，照片框（.pv）的位置和大小一点不变（不重排，和 ipad_a 同一条规矩）。
    assert got["stageOnRecipe"] is not None, "photo box (.pv) found"
    box = got["stageOnRecipe"]
    assert got["stageOnCrop"] == box and got["stageAfterDrag"] == box and got["stageBack"] == box, (
        box,
        got["stageOnCrop"],
        got["stageAfterDrag"],
        got["stageBack"],
    )

    assert got["errors"] == [], got["errors"]
