"""PR 2 回归测试：桌面 Web 编辑器保存/放弃、同步、竞态、快捷键、胶片版面与 WGSL 越界修复。

覆盖静态审计独立核实成立的 14 项高风险缺陷：
S3-111, S3-106, S3-108, S3-112, S3-113, S3-17, S3-18, S3-19, S3-25, S3-67, S3-69, S3-74, S3-82, S3-02。
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from gxr_studio.finish.fonts import FontMetrics
from gxr_studio.finish.layout import frame_layout
from gxr_studio.finish.spec import FrameSpec
from test_edit_route import SUPPORT, prepare

ROOT = Path(__file__).resolve().parents[1]
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="本机没有 node，跳过前端状态测试")


def _run_js(tmp_path: Path, scenario: str, real: tuple[str, ...] = ()) -> dict:
    folder = prepare(tmp_path, real)
    shutil.copy(SUPPORT / "slop_pr2_desktop.mjs", tmp_path / "slop_pr2_desktop.mjs")
    res = subprocess.run(  # noqa: S603
        ["node", str(tmp_path / "slop_pr2_desktop.mjs"), str(folder), scenario],  # noqa: S607
        capture_output=True,
        text=True,
        timeout=6 if scenario == "s3-25" else 30,
        encoding="utf-8",
    )
    assert res.returncode == 0, f"{scenario} failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    return json.loads(res.stdout.strip().splitlines()[-1])  # type: ignore[no-any-return]


@needs_node
@pytest.mark.parametrize(
    ("scenario", "real"),
    [
        ("s3-111", ()),
        ("s3-106", ()),
        ("s3-108", ()),
        ("s3-112", ()),
        ("s3-113", ()),
        ("s3-17", ("adjust.js",)),
        ("s3-18", ()),
        ("s3-19", ("crop.js",)),
        ("s3-25", ()),
        ("s3-67", ()),
        ("s3-69", ()),
        ("s3-74", ()),
        ("s3-82", ("lut_library.js",)),
    ],
)
def test_slop_pr2_desktop_web_scenario(tmp_path: Path, scenario: str, real: tuple[str, ...]) -> None:
    out = _run_js(tmp_path, scenario, real)
    assert out["ok"] is True


def test_s3_25_film_135_narrow_image_no_zero_division() -> None:
    metrics = FontMetrics()
    spec = FrameSpec(style="film", fmt="135", table="light")
    layout = frame_layout(100, 2, spec, {"date": "2026-10-20"}, metrics)
    assert layout.width > 0 and layout.height > 0
    assert not any(obj.get("k") == "hole" for obj in layout.items)
    # 负对照：正常尺寸仍有打孔对象
    normal = frame_layout(1200, 800, spec, {"date": "2026-10-20"}, metrics)
    assert any(obj.get("k") == "hole" for obj in normal.items)


def test_s3_25_film_135_narrow_image_rust_parity(tmp_path: Path) -> None:
    from support.core_cli import error_of, run_json
    from support.frame_cases import font_args, frame_case, same, write_json

    spec = FrameSpec(style="film", fmt="135", table="light")
    narrow_case, narrow_want = frame_case(100, 2, spec, {"date": "2026-10-20"})
    normal_case, normal_want = frame_case(1200, 800, spec, {"date": "2026-10-20"})
    assert "error" not in narrow_want
    cases_path = write_json(tmp_path / "cases.json", {"frames": [narrow_case, normal_case], "stamps": []})
    code, got = run_json(["frame-batch", "--cases", str(cases_path), *font_args(cjk=False)])
    assert error_of(code, got) is None, got
    same(narrow_want, got["frames"][0], "film-135 100x2")
    same(normal_want, got["frames"][1], "film-135 1200x800")


def test_s3_02_common_wgsl_mode4_does_not_evaluate_recipe_chain_in_select() -> None:
    wgsl = (ROOT / "frontend" / "src" / "shaders" / "common.wgsl").read_text(encoding="utf-8")
    assert "select(recipeChain(" not in wgsl, "mode 4 JPG+显示LUT 不得经 select 无条件求值 recipeChain 导致 recipeBuf 越界"
    assert re.search(r"if\s*\(\s*mode\s*==\s*4u\s*\)\s*\{\s*base\s*=\s*jpg;", wgsl)
    bundle = (ROOT / "web" / "assets" / "gpu" / "engine.js").read_text(encoding="utf-8")
    assert "select(recipeChain(" not in bundle, "已提交的 web/assets/gpu/engine.js 必须同步重建"
