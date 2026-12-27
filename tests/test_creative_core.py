"""合成图对拍：创意滤镜、双片合成、机内边框和编辑的完整读写路径。"""

from __future__ import annotations

import io
import json
from dataclasses import asdict, replace
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from conftest import PORT
from gxr_studio.app import create_app
from gxr_studio.finish.compose import finish_unframed
from gxr_studio.finish.creative import Dual, apply_creative_rgb, apply_creative_ycc422, compose_dual_rgb, compose_dual_ycc422
from gxr_studio.finish.fonts import FontMetrics
from gxr_studio.finish.frame import apply_frame
from gxr_studio.finish.hdr_export import HdrTrack
from gxr_studio.finish.layout import frame_layout
from gxr_studio.finish.spec import FrameSpec, StampSpec
from gxr_studio.render.params import Creative, EditError, EditState, parse_creative, parse_edit
from support.core_cli import run_json, run_npy
from test_api import import_all

FILTERS = ("hdf", "halation", "light_leak")
MODES = ("dblx_avg", "dblx_bright", "dblx_dark", "dblx_screen", "wide_diptych", "clone_shot")


def _scene(w: int, h: int, seed: int = 42) -> np.ndarray:
    rgb = np.random.default_rng(seed).integers(0, 140, (h, w, 3), dtype=np.uint8)
    rgb[: h // 8, : w // 8] = (255, 226, 195)
    rgb[h // 3 : h // 2, w // 3 : w // 2] = 255
    return rgb


def _cli(tmp_path: Path, first: np.ndarray, spec: Creative | Dual, second: np.ndarray | None = None) -> np.ndarray:
    source = tmp_path / "first.npy"
    np.save(source, first)
    args = ["creative", "--in", str(source), "--spec-json", json.dumps(asdict(spec))]
    if first.ndim == 2:
        args.extend(["--format", "ycc422"])
    if second is not None:
        path = tmp_path / "second.npy"
        np.save(path, second)
        args.extend(["--second", str(path)])
    return run_npy(args, tmp_path / "out.npy")


@pytest.mark.parametrize("kind", FILTERS)
@pytest.mark.parametrize("size", [(1, 1), (16, 16), (75, 123), (199, 51), (801, 531)])
def test_rgb_matches_native_at_arbitrary_resolutions(tmp_path: Path, kind: str, size: tuple[int, int]) -> None:
    first = _scene(*size)
    saved = first.copy()
    for strength in (None, 0.0, 18.75, 55.5, 88.25, 100.0):
        spec = Creative(kind, level=3, strength=strength, seed=65535)
        actual = apply_creative_rgb(first, spec)
        np.testing.assert_array_equal(actual, _cli(tmp_path, first, spec))
        if strength == 0:
            assert actual is first
    np.testing.assert_array_equal(first, saved)


@pytest.mark.parametrize("kind", FILTERS)
def test_exact_native_packed_grid_and_raw_byte_order(tmp_path: Path, kind: str) -> None:
    words = np.full((2848, 2144), 0x15278080, dtype=">u4")
    words[464:560, 480:536] = 0xEFEF62A0
    words[490:540, 500:528] = 0xFFFC8080
    words[1200:1328, 1632:1696] = 0xFDFE8080
    spec = Creative(kind, level=2, seed=301)
    expected = apply_creative_ycc422(words, spec)
    assert np.count_nonzero(expected != words) > 0
    np.testing.assert_array_equal(_cli(tmp_path, words, spec), expected)
    source = tmp_path / "packed.raw"
    output = tmp_path / "out.raw"
    spec_path = tmp_path / "spec.json"
    words.tofile(source)
    spec_path.write_text(json.dumps(spec.to_json()))
    args = ["creative", "--in", str(source), "--spec", str(spec_path), "--format", "ycc422", "--width", "4288", "--height", "2848"]
    code, report = run_json([*args, "--out", str(output)])
    assert code == 0 and report["shape"] == [2848, 2144]
    np.testing.assert_array_equal(np.fromfile(output, dtype=">u4").reshape(words.shape), expected)


@pytest.mark.parametrize("kind", FILTERS)
def test_strength_knots_and_colour_preservation(tmp_path: Path, kind: str) -> None:
    words = np.full((255, 191), 0x20446792, dtype=np.uint32)
    words[:18, :12] = 0xFBFE8080
    for level in (1, 2, 3):
        spec = Creative(kind, level, seed=7)
        expected = apply_creative_ycc422(words, spec)
        np.testing.assert_array_equal(expected, _cli(tmp_path, words, spec))
        np.testing.assert_array_equal(expected, apply_creative_ycc422(words, replace(spec, strength=level * 100 / 3)))
    rgb = _scene(701, 389)
    result = apply_creative_rgb(rgb, Creative(kind))
    assert np.any(result != rgb)
    if kind != "light_leak":
        np.testing.assert_array_equal(result[-15:], rgb[-15:])
    else:
        assert np.count_nonzero(np.all(result == rgb, axis=2)) > 0.6 * rgb.shape[0] * rgb.shape[1]


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("size", [(1, 1), (16, 16), (133, 277), (711, 97)])
def test_dual_rgb_and_packed_parity(tmp_path: Path, mode: str, size: tuple[int, int]) -> None:
    w, h = size
    first, second = _scene(w, h), _scene(w, h, 43)
    words_a, words_b = np.random.default_rng(13).integers(0, 2**32, (2, h, (w + 1) // 2), dtype=np.uint32)
    for swap in (False, True):
        spec = Dual(mode, swap, -0.72, 0.5, 0.38, 0.17 if swap else 0)
        np.testing.assert_array_equal(compose_dual_rgb(first, second, spec), _cli(tmp_path, first, spec, second))
        np.testing.assert_array_equal(compose_dual_ycc422(words_a, words_b, spec), _cli(tmp_path, words_a, spec, words_b))
        if swap:
            np.testing.assert_array_equal(compose_dual_rgb(first, second, spec), compose_dual_rgb(second, first, replace(spec, swap=False)))


def test_screen_preserves_untouched_rgb_detail(tmp_path: Path) -> None:
    pixels = np.array([[[255, 0, 0], [0, 255, 255], [30, 90, 150]]], dtype=np.uint8)
    black = np.zeros_like(pixels)
    for swap in (False, True):
        spec = Dual("dblx_screen", swap=swap)
        np.testing.assert_array_equal(compose_dual_rgb(pixels, black, spec), pixels)
        np.testing.assert_array_equal(_cli(tmp_path, pixels, spec, black), pixels)


def test_native_diptych_and_clone_geometry(tmp_path: Path) -> None:
    first = np.full((2848, 2144), 0, dtype=np.uint32)
    second = np.full_like(first, 0xFFFFFFFF)
    diptych = compose_dual_ycc422(first, second, Dual("wide_diptych"))
    np.testing.assert_array_equal(diptych, _cli(tmp_path, first, Dual("wide_diptych"), second))
    assert np.all(diptych[:128] == 0x8080) and np.all(diptych[2720:] == 0x8080)
    assert np.all(diptych[:, :201] == 0x8080) and np.all(diptych[:, 1943:] == 0x8080)
    assert np.all(diptych[128:1415, 201:1943] == 0) and np.all(diptych[1415:1433] == 0x8080)
    assert np.all(diptych[1433:2720, 201:1943] == 0xFFFFFFFF)
    clone = compose_dual_ycc422(first, second, Dual("clone_shot"))
    np.testing.assert_array_equal(clone, _cli(tmp_path, first, Dual("clone_shot"), second))
    assert np.all(clone[:, :1056] == 0) and np.all(clone[:, 1088:] == 0xFFFFFFFF)
    for index in range(32):
        value = (255 * (index + 1) + 16) >> 5
        assert np.all(clone[:, 1056 + index] == value * 0x01010101)


@pytest.mark.parametrize("style", ["camera_white", "camera_film"])
@pytest.mark.parametrize("size", [(17, 16), (240, 381), (768, 317), (4288, 2848), (2848, 4288)])
def test_camera_layout_and_raster(tmp_path: Path, style: str, size: tuple[int, int]) -> None:
    w, h = size
    spec = FrameSpec(style=style, output_ratio="1:1")
    assert spec.output_ratio == "original"
    layout = frame_layout(w, h, spec, {}, FontMetrics())
    assert layout and layout.fixed and (layout.width, layout.height, layout.photo) == (w, h, (0, 0))
    assert len(layout.items) == (5 if style == "camera_white" else 59)
    request = tmp_path / "request.json"
    request.write_text(json.dumps({"w": w, "h": h}))
    params = tmp_path / "frame.json"
    params.write_text(json.dumps({"style": style, "output_ratio": "16:9"}))
    code, actual = run_json(["frame-layout", "--meta", str(request), "--spec", str(params)])
    assert code == 0 and actual == layout.to_json()
    if min(size) == 2848:
        edge = actual["items"][1]
        if style == "camera_white":
            assert edge["h"] == 64 and edge["fill"] == [248] * 3
        else:
            assert min(edge["w"], edge["h"]) == 128 and edge["fill"] == [0] * 3
            hole = actual["items"][2]
            assert (hole["x"], hole["y"], hole["w"], hole["h"]) == ((60, 16, 64, 96) if w > h else (16, 60, 96, 64))
            assert hole["radius"] == 8 and hole["fill"] == [208] * 3
    else:
        rgb = _scene(w, h)
        path = tmp_path / "input.npy"
        np.save(path, rgb)
        result = run_npy(["inktext-frame", "--in", str(path), "--layout-json", json.dumps(actual)], tmp_path / "framed.npy")
        np.testing.assert_array_equal(result, apply_frame(rgb, spec, {}))
        np.testing.assert_array_equal(result[h // 2, w // 2], rgb[h // 2, w // 2])
        track = HdrTrack(None, layer=np.ones((h, w, 2), dtype=np.float32))
        track.frame(spec, {})
        assert track.active and track.layer is not None
        # 两种覆盖边框都不应给被盖住的像素增加 HDR 亮度。
        marked = apply_frame(np.full_like(rgb, 37), spec, {})
        np.testing.assert_array_equal(np.isnan(track.layer[..., 0]), marked[..., 0] != 37)


@pytest.mark.parametrize(
    "raw",
    [
        False,
        [],
        "hdf",
        {"kind": "unknown"},
        {"kind": []},
        {"level": True},
        {"level": 1.0},
        {"level": 0},
        {"level": 4},
        {"strength": False},
        {"strength": -1},
        {"strength": 100.01},
        {"strength": float("nan")},
        {"strength": float("inf")},
        {"strength": "50"},
        {"seed": 0},
        {"seed": 65536},
        {"seed": True},
        {"seed": 1.0},
        {"unknown": 1},
    ],
)
def test_invalid_creative(raw: object) -> None:
    with pytest.raises(EditError) as caught:
        parse_creative(raw)
    assert caught.value.code == "bad_creative"


def test_rgb_raw_and_native_validation(tmp_path: Path) -> None:
    rgb = _scene(57, 89)
    source, output = tmp_path / "input.raw", tmp_path / "out.raw"
    rgb.tofile(source)
    args = ["creative", "--in", str(source), "--width", "57", "--height", "89", "--out", str(output), "--spec-json"]
    for bad in ({"level": False}, {"strength": 101}, {"seed": 0}, {"kind": "hdf", "other": 1}):
        code, result = run_json([*args, json.dumps(bad)])
        assert code == 2 and result["error"]["kind"] == "bad_creative"
        assert not output.exists()
    spec = Creative("light_leak", seed=87)
    code, result = run_json([*args, json.dumps(spec.to_json())])
    assert code == 0 and result["shape"] == list(rgb.shape)
    np.testing.assert_array_equal(np.fromfile(output, dtype=np.uint8).reshape(rgb.shape), apply_creative_rgb(rgb, spec))


def test_identity_has_no_sidecar_or_digest_cost() -> None:
    before = EditState()
    assert "creative" not in before.to_json()
    for raw in (None, {}, {"kind": "none"}, {"kind": "light_leak", "seed": 299, "strength": 0}):
        edit = parse_edit({"creative": raw})
        assert edit.creative.is_identity
        assert edit.canonical() == before.canonical() and edit.digest() == before.digest()
    active = parse_edit({"creative": {"kind": "hdf"}})
    assert active.creative == Creative("hdf", 2, None, 1)
    assert parse_edit(active.to_json()) == active
    assert active.digest() != before.digest()


def test_creative_after_crop_matches_rust_export(tmp_path: Path) -> None:
    rgb = _scene(166, 120)
    spec = Creative("light_leak", strength=58, seed=73)
    rect = (0.1, 0.2, 0.6, 0.7)
    kwargs = dict(stamp=StampSpec(), crop_rect=rect, taken=None, file_time=None, from_raw=False)
    cropped, _ = finish_unframed(rgb, EditState(), stage="final", **kwargs)
    expected = apply_creative_rgb(cropped, spec)
    result, _ = finish_unframed(rgb, EditState(creative=spec), stage="final", **kwargs)
    np.testing.assert_array_equal(result, expected)
    shot = tmp_path / "shot.json"
    shot.write_text(json.dumps({"name": "synthetic", "width": 166, "height": 120, "files": {"jpg": {}}}))
    side = tmp_path / "side.json"
    side.write_text(json.dumps({"creative": spec.to_json(), "crop": {"rect": rect, "preset": "free"}}))
    image = tmp_path / "image.npy"
    np.save(image, rgb)
    args = ["export-run-prepare", "--shot", str(shot), "--side", str(side), "--jpg", str(image)]
    np.testing.assert_array_equal(run_npy(args, tmp_path / "export.npy"), expected)


@pytest.fixture
def editor(settings, card):
    with TestClient(create_app(settings), base_url=f"http://127.0.0.1:{PORT}", headers={"X-GXR-Token": settings.token}) as client:
        import_all(client)
        photos = [photo["id"] for photo in client.get("/api/photos").json() if photo["has_jpg"]]
        yield client, photos


def test_sidecar_preview_and_export(editor) -> None:
    client, photos = editor
    photo = photos[0]
    url = f"/api/photos/{photo}"
    original = client.get(f"{url}/render?stage=original&size=full")
    assert original.status_code == 200
    spec = Creative("light_leak", strength=84.0, seed=37).to_json()
    for bad in (False, {"seed": True}, {"level": 9}, {"kind": "unknown"}):
        invalid = client.put(f"{url}/edit", json={"creative": bad})
        assert invalid.status_code == 422 and invalid.json()["error"] == "bad_creative"
        assert client.post(f"{url}/render", json={"creative": bad}).json()["error"] == "bad_creative"
    saved = client.put(f"{url}/edit", json={"creative": spec})
    assert saved.status_code == 200 and saved.json()["creative"] == spec
    assert "creative" in saved.json()["scope"]["computer_only"]
    assert client.get(f"{url}/edit").json()["creative"] == spec
    assert client.get(f"{url}/render?stage=original&size=full").content == original.content
    for stage in ("final", "uncropped"):
        target = f"{url}/render?stage={stage}&size=full"
        preview = client.get(target)
        cleared = client.post(target, json={"creative": None})
        assert cleared.status_code == preview.status_code == 200
        assert cleared.content == original.content and preview.content != original.content
        assert client.post(target, json={"creative": spec}).content == preview.content
    exported = client.post(f"{url}/export", json={"quality": 95})
    assert exported.status_code == 200, exported.text
    with Image.open(exported.json()["path"]) as result, Image.open(io.BytesIO(original.content)) as source:
        assert result.size == source.size
        assert not np.array_equal(np.asarray(result), np.asarray(source))
    assert client.put(f"{url}/edit", json={"creative": {"kind": "hdf", "strength": 0}}).json()["creative"] is None
    context = client.app.state.ctx
    side, _ = context.lib.read_sidecar_or_default(context.lib.get_shot(photo))
    assert "creative" not in side
    assert client.put(f"{url}/edit", json={"creative": spec}).json()["creative"] == spec
    assert client.delete(f"{url}/edit").json()["creative"] is None


def test_selective_paste_and_undo(editor) -> None:
    client, photos = editor
    first, second = photos[:2]
    source = Creative("halation", 1).to_json()
    previous = Creative("light_leak", seed=267).to_json()
    target = f"/api/photos/{second}/edit"
    assert client.put(f"/api/photos/{first}/edit", json={"creative": source, "adjust": {"contrast": 35}}).status_code == 200
    assert client.put(target, json={"creative": previous, "adjust": {"contrast": 15}}).status_code == 200
    body = {"source_id": first, "targets": [{"id": second}], "groups": ["creative"]}
    pasted = client.post("/api/edits/paste", json=body)
    assert pasted.status_code == 200
    current = client.get(target).json()
    assert current["creative"] == source and current["adjust"]["contrast"] == 15
    assert client.post("/api/edits/paste/undo", json={"batch_id": pasted.json()["batch_id"]}).status_code == 200
    assert client.get(target).json()["creative"] == previous
    body.pop("source_id")
    assert client.post("/api/edits/paste", json={**body, "source": {"creative": {"seed": 0}}}).status_code == 422
    assert client.post("/api/edits/paste", json={**body, "source": {"creative": None}}).status_code == 200
    assert client.get(target).json()["creative"] is None


def test_halfframe_singles_and_both_export_keep_creative(settings, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from gxr_studio import halfframe_export as hfe
    from gxr_studio.library.store import Library
    from gxr_studio.render.service import RenderService

    lib = Library(settings.library_dir)
    lib.open()
    try:
        render = RenderService(settings.home_dir, lib)
        s1_rgb = np.full((120, 80, 3), 24, dtype=np.uint8)
        s2_rgb = np.full((120, 80, 3), 40, dtype=np.uint8)
        dip_rgb = np.full((120, 166, 3), 32, dtype=np.uint8)
        day_dir = settings.library_dir / "2026-01-01"
        day_dir.mkdir(parents=True, exist_ok=True)
        for name, arr in (("R0000001.JPG", s1_rgb), ("R0000002.JPG", dip_rgb)):
            Image.fromarray(arr, "RGB").save(day_dir / name, format="JPEG", quality=95)
        labels = {"kind": "original", "label": "original", "text": "原图", "id": "camera-jpg", "tag": "", "description": "pair", "detail": ""}
        parts = hfe.PairExportParts(
            diptych=dip_rgb,
            single1=s1_rgb,
            single2=s2_rgb,
            from_raw=False,
            labels=labels,
            first_labels=labels,
            second_labels=labels,
        )
        fake_h1 = {"shot_id": "pair-1", "name": "R0000001", "files": {"jpg": {"relpath": "2026-01-01/R0000001.JPG"}}}
        fake_shot = {"shot_id": "pair-2", "name": "R0000002", "files": {"jpg": {"relpath": "2026-01-01/R0000002.JPG"}}}
        monkeypatch.setattr(hfe, "render_pair_export_parts", lambda *a, **kw: parts)
        monkeypatch.setattr(hfe, "pair_half_shots", lambda _shot: (fake_h1, fake_shot))
        spec = Creative("light_leak", level=3, seed=77)
        edit = EditState(creative=spec)
        expected1 = apply_creative_rgb(s1_rgb, spec)
        expected2 = apply_creative_rgb(s2_rgb, spec)
        expected_dip = apply_creative_rgb(dip_rgb, spec)
        assert not np.array_equal(expected1, s1_rgb)
        assert not np.array_equal(expected2, s2_rgb)

        for mode in ("singles", "both"):
            dest = tmp_path / f"out_{mode}"
            entries = hfe.export_pair_finish(
                render,
                lib,
                fake_shot,
                edit,
                {},
                dest,
                [],
                quality=95,
                long_edge=None,
                fmt="png",
                mode=mode,
            )
            by_role = {role: result for _sid, role, result in entries}
            with Image.open(by_role["first"].path) as im1, Image.open(by_role["second"].path) as im2:
                np.testing.assert_array_equal(np.asarray(im1), expected1)
                np.testing.assert_array_equal(np.asarray(im2), expected2)
            if mode == "both":
                with Image.open(by_role["diptych"].path) as imd:
                    np.testing.assert_array_equal(np.asarray(imd), expected_dip)
    finally:
        lib.close()


def test_mobile_creative_draft_paste_history_thumb_and_wasm_finish() -> None:
    import subprocess
    import textwrap

    node_script = textwrap.dedent(
        """
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import { registerHooks } from 'node:module';
        import path from 'node:path';
        import { pathToFileURL } from 'node:url';

        registerHooks({
          resolve(spec, ctx, next) {
            try { return next(spec, ctx); } catch (err) {
              if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) return next(`${spec}.ts`, ctx);
              throw err;
            }
          },
        });

        const root = process.cwd();
        const lib = (name) => pathToFileURL(path.join(root, 'mobile/src/lib', name)).href;
        const { normalizeCreative } = await import(lib('creative_spec.ts'));
        const { hasVisualEdits, visualEditSignature } = await import(lib('edited_thumb_key.ts'));
        const { buildDraftEntry, applyDraftToPhoto } = await import(lib('edit_drafts.ts'));
        const { copyFrom, pasteOne, restore } = await import(lib('paste.ts'));
        const { EditorHistory } = await import(lib('editor_history.ts'));
        const wasmMod = await import(pathToFileURL(path.join(root, 'mobile/src/wasm-pkg/gxr_wasm.js')).href);
        await wasmMod.default({ module_or_path: fs.readFileSync(path.join(root, 'mobile/src/wasm-pkg/gxr_wasm_bg.wasm')) });

        const zeroKnobs = () => ({
          exposure_ev: 0, contrast: 0, highlight: 0, shadow: 0, whites: 0, black_point: 0,
          warm: 0, tint: 0, saturation: 0, vibrance: 0, texture: 0, clarity: 0, dehaze: 0,
          denoise_luma: 0, denoise_chroma: 0, vignette: 0,
        });
        const mkPhoto = (id, creative = null) => ({
          id, stem: id, version: 1, rev: 0,
          jpg: { size: 10, lastModified: 1 }, dng: null,
          choice: null, levels: new Map(), memory: new Map(), lut: null,
          knobs: zeroKnobs(), curve: null, creative,
          geometry: { straighten: 0 }, crop: null,
          border: { style: 'none' }, stamp: { enabled: false },
        });

        const spec = normalizeCreative({ kind: 'light_leak', level: 3, seed: 42 });
        assert.deepEqual(spec, { kind: 'light_leak', level: 3, seed: 42 });
        assert.equal(normalizeCreative({ kind: 'hdf', strength: 0 }), null);

        // 1) Thumb signature & hasVisualEdits
        const pPlain = mkPhoto('p1', null);
        const pLeak = mkPhoto('p1', spec);
        assert.equal(hasVisualEdits(pPlain), false);
        assert.equal(hasVisualEdits(pLeak), true);
        assert.notEqual(visualEditSignature(pPlain, 1), visualEditSignature(pLeak, 1));

        // 2) Draft round-trip
        const draft = buildDraftEntry(pLeak, 1000);
        assert.deepEqual(draft.creative, spec);
        const restored = mkPhoto('p1', null);
        assert.equal(applyDraftToPhoto(restored, draft), true);
        assert.deepEqual(restored.creative, spec);

        // 3) Selective paste + undo
        const { clip, copied } = copyFrom(pLeak, 'p1', ['creative']);
        assert.deepEqual(copied, ['creative']);
        const target = mkPhoto('p2', null);
        const env = { listed: () => true, recipeWithoutRaw: false };
        const { outcome, before } = pasteOne({ photo: target, raw: false, unit: null }, clip, ['creative'], env);
        assert.equal(outcome.status, 'applied');
        assert.deepEqual(target.creative, spec);
        assert.equal(restore(target, { rev: outcome.rev, before }), 'restored');
        assert.equal(target.creative, null);

        // 4) History stack tracks creative
        const hist = new EditorHistory();
        const hPhoto = mkPhoto('p3', null);
        hist.ensureBase(1, hPhoto);
        hPhoto.creative = spec;
        assert.equal(hist.record(1, hPhoto), true);
        assert.equal(hist.undo(1, hPhoto).changed, true);
        assert.equal(hPhoto.creative, null);
        assert.equal(hist.redo(1, hPhoto).changed, true);
        assert.deepEqual(hPhoto.creative, spec);

        // 5) WASM finish_array applies creative on final/uncropped and skips original
        const w = 64, h = 48;
        const rgb = new Uint8Array(w * h * 3).fill(28);
        const orig = wasmMod.finish_array(rgb, w, h, JSON.stringify({ creative: spec }), JSON.stringify({ stage: 'original' })).rgb();
        const fin = wasmMod.finish_array(rgb, w, h, JSON.stringify({ creative: spec }), JSON.stringify({ stage: 'final' })).rgb();
        const direct = wasmMod.apply_creative_rgb(rgb, w, h, JSON.stringify(spec));
        assert.deepEqual(Array.from(orig), Array.from(rgb));
        assert.deepEqual(Array.from(fin), Array.from(direct));
        assert.notDeepEqual(Array.from(fin), Array.from(rgb));
        """
    )
    res = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", node_script],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stdout + res.stderr
