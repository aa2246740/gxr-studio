"""前端第二阶段的纯函数测试（geom.js、finish.js）和 COPY.md 的几条硬规则。

纯函数用 node 直接跑（和 test_import_summary.py 一样，不碰页面）；文案规则只读源文件。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ASSETS = Path(__file__).resolve().parents[1] / "web" / "assets"

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="本机没有 node，跳过前端纯函数测试")


def run_node(tmp_path: Path, body: str) -> object:
    """把 geom.js、finish.js 放进临时目录里的 .mjs 副本运行，只读取结果，不在源目录里执行任何东西。"""
    for name in ("geom.js", "finish.js"):
        (tmp_path / name).write_text((ASSETS / name).read_text(encoding="utf-8"), encoding="utf-8")
    script = tmp_path / "check.mjs"
    script.write_text(
        "import * as G from './geom.js';\nimport * as F from './finish.js';\n"
        f"const out = (() => {{\n{body}\n}})();\nconsole.log(JSON.stringify(out));\n",
        encoding="utf-8",
    )
    res = subprocess.run(["node", str(script)], capture_output=True, text=True, cwd=tmp_path, encoding="utf-8")
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


@pytest.mark.parametrize(
    ("scenario", "expected"),
    [
        ("previous-photo-after-import", {"before": "none", "current": "full", "revisited": "full", "requests": 2, "metaRequests": 1}),
        ("data-change-pending-caps", {"resolved": "full", "cached": "full", "requests": 2}),
        ("data-change-pending-catalog", {"resolved": 10, "cached": 10, "requests": 2}),
        ("data-change-pending-caps-error", {"resolved": "full", "cached": "full", "requests": 2}),
        ("data-change-pending-catalog-error", {"resolved": 10, "cached": 10, "requests": 2}),
    ],
    ids=lambda value: value if isinstance(value, str) else None,
)
def test_recipe_cache_after_data_change(tmp_path, scenario, expected):
    """运行实际缓存模块，用延迟完成的请求检查旧视图拿到的结果。"""
    modules = tmp_path / "modules"
    modules.mkdir()
    for path in ASSETS.glob("*.js"):
        shutil.copyfile(path, modules / path.name)
    (modules / "package.json").write_text('{"type":"module"}\n', encoding="utf-8")
    (modules / "api.js").write_text(
        "export class ApiError extends Error {}\n"
        "export const api = (...args) => globalThis.cacheApi(...args);\n"
        "export async function apiBlob() { throw new Error('本场景不读取图片'); }\n",
        encoding="utf-8",
    )
    script = Path(__file__).parent / "support/recipe_cache.mjs"
    result = subprocess.run(["node", str(script), str(modules), scenario], capture_output=True, text=True, timeout=30, encoding="utf-8")
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == expected


# ---- 裁切框的几何（geom.js） ------------------------------------------------------


def test_fit_into_keeps_a_rect_that_is_already_inside(tmp_path):
    out = run_node(tmp_path, "const v={x:0.1,y:0.1,w:0.8,h:0.8}; return G.fitInto({x:0.2,y:0.2,w:0.5,h:0.5}, v);")
    assert out["changed"] is False
    assert out["rect"] == {"x": 0.2, "y": 0.2, "w": 0.5, "h": 0.5}


def test_fit_into_moves_a_rect_that_only_crosses_the_edge(tmp_path):
    out = run_node(tmp_path, "const v={x:0,y:0,w:1,h:1}; return G.fitInto({x:0.8,y:0.2,w:0.4,h:0.4}, v);")
    assert out["changed"] is True
    assert out["rect"]["w"] == pytest.approx(0.4) and out["rect"]["x"] + out["rect"]["w"] <= 1 + 1e-9


def test_fit_into_shrinks_a_rect_bigger_than_the_valid_area(tmp_path):
    out = run_node(tmp_path, "const v={x:0.2,y:0.2,w:0.6,h:0.6}; return G.fitInto({x:0,y:0,w:1,h:1}, v);")
    r = out["rect"]
    assert out["changed"] is True
    assert r["w"] == pytest.approx(0.6) and r["h"] == pytest.approx(0.6)
    assert r["x"] >= 0.2 - 1e-9 and r["x"] + r["w"] <= 0.8 + 1e-9


def test_rotate_four_times_and_flip_twice_are_identity(tmp_path):
    out = run_node(
        tmp_path,
        "let r={x:0.1,y:0.2,w:0.5,h:0.3}; for(let i=0;i<4;i++) r=G.rotateRect90(r);"
        "const f=G.flipRect(G.flipRect({x:0.1,y:0.2,w:0.5,h:0.3}));"
        "return {r, f};",
    )
    original = {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.3}
    assert all(abs(out["r"][k] - v) < 1e-9 for k, v in original.items())
    assert all(abs(out["f"][k] - v) < 1e-9 for k, v in original.items())


def test_rotate90_maps_the_rect_the_way_the_picture_turns(tmp_path):
    # 逆时针转 90°：左上角那块跑到左下角（y 变成 1 - x - w）
    out = run_node(tmp_path, "return G.rotateRect90({x:0,y:0,w:0.25,h:0.5});")
    assert out == {"x": 0, "y": 0.75, "w": 0.5, "h": 0.25}


def test_legacy_valid_region_is_the_full_picture_when_straight_and_shrinks_when_tilted(tmp_path):
    out = run_node(
        tmp_path,
        "const c={w:4288,h:2848}; const a=G.legacyValid(0,c); const b=G.legacyValid(8,c);return {a, b};",
    )
    assert out["a"] == {"x": 0, "y": 0, "w": 1, "h": 1}
    # 8° 拉直后，同比例的有效画面约为画布的 83%（4288 × 2848 的 3:2 画布，与 crop.py 的 box_inside 一致）
    assert 0.8 < out["b"]["w"] < 0.9 and out["b"]["w"] == pytest.approx(out["b"]["h"])


def test_max_rect_keeps_the_ratio_and_stays_centred(tmp_path):
    out = run_node(
        tmp_path,
        "const c={w:4288,h:2848}; const v={x:0,y:0,w:1,h:1};return G.maxRectFor(v, c, 1);",
    )
    # 1:1 的最大框：高是 2848，宽也是 2848（归一化后宽 = 2848 / 4288）
    assert out["h"] == pytest.approx(1.0)
    assert out["w"] == pytest.approx(2848 / 4288)
    assert out["x"] == pytest.approx((1 - out["w"]) / 2)


def test_inside_straightened_is_the_server_check(tmp_path):
    """前端收框的判断和后端校验框的 crop.box_inside 一样（在画布内，四角按拉直反转回去也在原画面内）。"""
    import random

    from gxr_studio.crop import box_inside

    rng = random.Random(3)
    cases = []
    for _ in range(400):
        w_px, h_px = rng.choice([(4288, 2848), (2848, 4288), (3000, 3000)])
        angle = rng.uniform(-15, 15)
        w, h = rng.uniform(0.2, 1.0), rng.uniform(0.2, 1.0)
        x, y = rng.uniform(-0.05, 1.05 - w), rng.uniform(-0.05, 1.05 - h)
        cases.append([w_px, h_px, angle, x, y, w, h])
    body = "([W, H, a, x, y, w, h]) => G.insideStraightened({x, y, w, h}, {w: W, h: H}, a)"
    got = run_node(tmp_path, f"return {json.dumps(cases)}.map({body});")
    assert isinstance(got, list)
    for case, inside in zip(cases, got, strict=True):
        w_px, h_px, angle, x, y, w, h = case
        on_canvas = x >= -1e-9 and y >= -1e-9 and x + w <= 1 + 1e-9 and y + h <= 1 + 1e-9
        assert inside == (on_canvas and box_inside((x * w_px, y * h_px, w * w_px, h * h_px), w_px, h_px, angle, 1e-6)), case
    assert 50 < sum(got) < 350  # 两种结果都有足够多


def test_fit_straightened_moves_first_then_shrinks(tmp_path):
    out = run_node(
        tmp_path,
        "const c = {w: 4288, h: 2848};"
        "const best = G.centeredMaxRect(c, 1, 4);"
        "const moved = G.fitStraightened({...best, x: best.x + 0.05}, c, 4);"
        "const whole = G.fitStraightened({x: 0, y: 0, w: 1, h: 1}, c, 4);"
        "const small = G.fitStraightened({x: 0.4, y: 0.4, w: 0.1, h: 0.1}, c, 4);"
        "return {best, moved, whole, small, canvasBox: G.centeredMaxRect(c, null, 4),"
        " ok: [moved.rect, whole.rect].map((r) => G.insideStraightened(r, c, 4))};",
    )
    assert isinstance(out, dict)
    assert out["small"]["changed"] is False
    assert out["ok"] == [True, True]
    # 最大的 1:1 只能放在中心：挪回中心，大小不变
    assert out["moved"]["changed"] is True
    assert out["moved"]["rect"]["w"] == pytest.approx(out["best"]["w"])
    assert out["moved"]["rect"]["x"] == pytest.approx(out["best"]["x"], abs=1e-6)
    # 整张画布挪不进去：在中心等比缩小到拉直以后最大的同比例框
    for k in ("x", "y", "w", "h"):
        assert out["whole"]["rect"][k] == pytest.approx(out["canvasBox"][k], abs=1e-6)


def test_fit_straightened_keeps_the_ratio_of_a_box_bigger_than_the_canvas(tmp_path):
    """PR #39 复审（Grok 第三轮）：角拉出画面、框比画布还宽时，宽高按同一个比例缩（原来各自截到 1，16:9 变成 1.65）。"""
    out = run_node(
        tmp_path,
        "const c = {w: 4288, h: 2848};"
        "const wide = {x: 0, y: 0.1, w: 1.08, h: 1.08 * 4288 / 16 * 9 / 2848};"
        "return [0, 4, -8].map((a) => { const f = G.fitStraightened(wide, c, a); "
        "return {ratio: (f.rect.w * c.w) / (f.rect.h * c.h), ok: G.insideStraightened(f.rect, c, a), w: f.rect.w}; });",
    )
    assert isinstance(out, list)
    for case in out:
        assert case["ratio"] == pytest.approx(16 / 9, rel=1e-9) and case["ok"] is True and case["w"] <= 1 + 1e-12, case


def test_crop_tilt_turns_around_when_the_picture_is_mirrored(tmp_path):
    geos = "[{straighten: 8}, {straighten: 8, flip: true}, {straighten: 8, rotate90: 1}, null]"
    out = run_node(tmp_path, f"return {geos}.map((g) => G.cropTilt(g));")
    assert out == [8, -8, 8, 0]


def test_resize_with_ratio_lock_keeps_the_pixel_ratio(tmp_path):
    out = run_node(
        tmp_path,
        "const c={w:4000,h:3000}; const r=G.resizeRect({x:0.1,y:0.1,w:0.4,h:0.4},'br',{x:0.7,y:0.5},c,4/3);return {w:r.w*c.w, h:r.h*c.h};",
    )
    assert out["w"] / out["h"] == pytest.approx(4 / 3, rel=1e-6)


def test_array_and_object_rects_round_trip(tmp_path):
    out = run_node(tmp_path, "return {back: G.toArray(G.fromArray([0.1,0.2,0.3,0.4]))};")
    assert out["back"] == [0.1, 0.2, 0.3, 0.4]


def test_fmt_deg_writes_one_decimal_with_sign(tmp_path):
    out = run_node(tmp_path, "return {a: G.fmtDeg(1.23), b: G.fmtDeg(-3), c: G.fmtDeg(0)};")
    assert out == {"a": "+1.2°", "b": "-3.0°", "c": "0.0°"}


# ---- 默认值和优先级（finish.js） ------------------------------------------------


def test_photo_own_frame_wins_over_the_default(tmp_path):
    out = run_node(
        tmp_path,
        "const d={frame:{version:2,style:'gallery'}, stamp:{enabled:true}};"
        "const own=F.resolveFinish({frame:{version:2,style:'leica'}}, d);"
        "const dflt=F.resolveFinish({}, d);"
        "return {own:[own.frame.style, own.frameFrom], dflt:[dflt.frame.style, dflt.frameFrom, dflt.stamp.enabled]};",
    )
    assert out["own"] == ["leica", "photo"]
    assert out["dflt"] == ["gallery", "default", True]


def test_no_default_means_no_frame_and_stamp_off(tmp_path):
    out = run_node(tmp_path, "const r=F.resolveFinish({}, null); return {s:r.frame.style, e:r.stamp.enabled};")
    assert out == {"s": "none", "e": False}


def test_null_style_is_read_as_none(tmp_path):
    out = run_node(tmp_path, "return F.normalizeFrame({style:null}).style;")
    assert out == "none"


def test_text_is_capped_at_24_characters(tmp_path):
    out = run_node(tmp_path, "return F.clipText('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十').length;")
    assert out == 24


def test_only_real_dates_are_accepted(tmp_path):
    out = run_node(tmp_path, "return ['2026-10-23','2026-02-30','2026-1-3','abc'].map(F.isDateString);")
    assert out == [True, False, False, False]


@pytest.mark.parametrize(
    ("fmt", "expect"),
    [
        ("'yy mm dd", "'26 10 23"),
        ("yy mm dd", "26 10 23"),
        ("yyyy.mm.dd", "2026.10.23"),
        ("mm dd 'yy", "10 23 '26"),
    ],
)
def test_stamp_date_formats_match_the_four_options(tmp_path, fmt, expect):
    out = run_node(tmp_path, f"return F.stampDateText({json.dumps(fmt)}, '2026-10-23', '14:05', false);")
    assert out == expect


def test_stamp_line_adds_time_and_text_and_skips_empty_parts(tmp_path):
    out = run_node(
        tmp_path,
        "const p={date:'2026-10-23', time:'14:05'};"
        "return {a: F.stampLine({content:'date+text', date_format:'yy mm dd', show_time:true, text:'TOKYO', date_override:null}, p),"
        " b: F.stampLine({content:'text', date_format:'yy mm dd', text:'GXR', date_override:null}, p)};",
    )
    assert out == {"a": "26 10 23 14:05  TOKYO", "b": "GXR"}


def test_frame_body_never_sends_a_frame_number_switch(tmp_path):
    # 胶片的帧号由样式自带，不单独做开关（COPY.md 3.9），所以 frame 里不发 show_frame_no
    out = run_node(
        tmp_path,
        "const f=F.normalizeFrame({style:'film'});return Object.keys(F.frameBody(f)).includes('show_frame_no');",
    )
    assert out is False
