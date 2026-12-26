"""整框的尺寸查询与首次纠正写入必须与全尺寸有效蒙版逐点一致。"""

from __future__ import annotations

import os
import random

import numpy as np
import pytest
from PIL import Image

from gxr_studio.finish import geometry
from gxr_studio.finish.spec import Geometry
from gxr_studio.gpu.box import FULL, final_box
from test_api import find
from test_finish_routes import client as client


def test_sample_matches_full_mask_after_rotation_and_flip(monkeypatch):
    rng = random.Random(128774)
    coverage = geometry._coverage
    for i in range(max(24, int(os.getenv("GXR_GEOMETRY_CASES", "24")))):
        w, h = rng.randint(241, 523), rng.randint(1, 359)
        angle = rng.choice([-45, 0.5, 45, round(rng.uniform(-45, 45), 4)])
        geom = Geometry(
            straighten=angle,
            vertical=rng.randint(-100, 100) if i % 3 else 0,
            horizontal=rng.randint(-100, 100) if i % 3 else 0,
            distortion=rng.choice([-100, 0, 100, rng.randint(-100, 100)]) if i % 3 else 0,
            rotate90=i % 4,
            flip=bool(i // 4 % 2),
        )
        valid = geometry.warp_valid(w, h, geom)
        vh, vw = valid.shape
        scale = 240 / max(vw, vh)
        ys = np.linspace(0, vh - 1, max(2, round(vh * scale))).astype(np.int32)
        xs = np.linspace(0, vw - 1, max(2, round(vw * scale))).astype(np.int32)
        expected = geometry.normalized_valid_rect(valid)
        sampled = []

        def record(*args):
            mask = coverage(*args)
            sampled.append(mask)
            return mask

        with monkeypatch.context() as patch:
            patch.setattr(geometry, "_coverage", record)
            box, rect = final_box(w, h, geom, None, None)
        assert (box, rect) == (geometry.crop_box(vw, vh, expected), expected), (i, w, h, geom)
        if max(vw, vh) > 240:
            np.testing.assert_array_equal(sampled[0], valid[ys][:, xs], err_msg=str((i, w, h, geom)))
        assert geometry.fitted_crop(geom, FULL, preset="free", width=w, height=h) == expected


@pytest.mark.parametrize("hole", [False, True])
def test_all_sampled_pixels_valid_still_checks_full_mask(monkeypatch, hole):
    # 481×321 缩到 240×160 时不会取到 (1, 1)。仅这一个点无效也要走收进一像素的分支。
    def almost_full(width, height, sx, sy):
        valid = np.ones(sx.shape, dtype=bool)
        if hole and valid.shape == (height, width):
            valid[1, 1] = False
        return valid

    monkeypatch.setattr(geometry, "_coverage", almost_full)
    geom = Geometry(straighten=0.0001)
    expected = (1, 1, 479, 319) if hole else (0, 0, 481, 321)
    assert final_box(481, 321, geom, FULL, "free")[0] == expected
    rect = geometry.fitted_crop(geom, None, width=481, height=321)
    assert geometry.crop_box(481, 321, rect) == expected


def test_threshold_uses_the_real_output_canvas():
    assert geometry.sampled_valid_rect(240, 160, Geometry(straighten=5)) is None
    assert geometry.sampled_valid_rect(241, 160, Geometry(straighten=5)) is not None
    geom = Geometry(distortion=-100, rotate90=3, flip=True)
    valid = geometry.warp_valid(220, 131, geom)
    assert max(valid.shape) > 240
    assert geometry.sampled_valid_rect(220, 131, geom) == geometry.normalized_valid_rect(valid)


def test_large_frames_do_not_build_full_grids(monkeypatch):
    def no_grid(*args):
        pytest.fail("整框只需采样点，不应生成完整的像素坐标")

    monkeypatch.setattr(geometry, "_expanded_coords", no_grid)
    geom = Geometry(vertical=30, distortion=-20)
    assert final_box(4288, 2848, geom, FULL, "free")[0] == (200, 80, 4385, 2895)
    # 只有一行的照片可能一个点也采不到。和原路径一样回到整张扩展画布。
    narrow = Geometry(straighten=40, distortion=-100)
    assert final_box(4288, 1, narrow, None, None) == ((0, 0, 4436, 3724), FULL)


def test_full_frame_then_stored_crop_and_export(client, monkeypatch):
    photo = find(client, "R0000102")
    url = f"/api/photos/{photo['id']}/"
    initial = client.get(url + "crop").json()
    assert not initial["active"] and initial["preset"] == "original"
    w, h = photo["width"], photo["height"]
    geom = Geometry(vertical=30, distortion=-20, rotate90=1, flip=True)
    valid = geometry.warp_valid(w, h, geom)
    vh, vw = valid.shape
    expected = geometry.normalized_valid_rect(valid)
    box = geometry.crop_box(vw, vh, expected)
    body = {"geometry": geom.to_json(), "crop": {"preset": "original", "rect": list(FULL)}}
    coverage = geometry._coverage
    shapes = []

    def record(*args):
        mask = coverage(*args)
        shapes.append(mask.shape)
        return mask

    monkeypatch.setattr(geometry, "_coverage", record)
    live = client.post(url + "output-size", json=body).json()
    assert live["photo"] == list(box[2:])
    info = client.post(url + "gpu/box", json={**body, "width": w, "height": h}).json()
    assert info == {"box": list(box), "valid": [round(v, 6) for v in expected]}
    assert client.get(url + "crop").json() == initial
    assert client.put(url + "edit", json={"geometry": geom.to_json()}).status_code == 200
    stored = client.get(url + "crop").json()
    assert stored["preset"] == "free" and stored["rect"] == info["valid"]
    assert client.put(url + "edit", json={"geometry": {}, "expected_rev": initial["rev"]}).status_code == 409
    assert client.put(url + "crop", json={"preset": "free", "rect": [0, 0, 2, 1]}).status_code == 422
    assert client.get(url + "crop").json() == stored
    written = client.put(url + "crop", json={"preset": "free", "rect": list(FULL)}).json()
    assert written["rect"] == list(expected)
    assert shapes and all(max(shape) == 240 for shape in shapes)

    # 读回来的局部框要检查整窗。尺寸应与文件一致，即使收框又移动过。
    saved = client.post(url + "output-size", json={}).json()
    assert shapes[-1] == (vw, vh)  # 完整路径先算覆盖，再旋转 90°。
    clamped = geometry.clamp_norm_rect(valid, expected)
    assert saved["photo"] == list(geometry.crop_box(vw, vh, clamped)[2:])
    out = client.post(url + "export", json={"size": "original"}).json()
    with Image.open(out["path"]) as image:
        assert list(image.size) == saved["photo"] == saved["sizes"]["original"]
