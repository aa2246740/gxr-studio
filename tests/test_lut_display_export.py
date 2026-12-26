"""全尺寸导出的显示 LUT。只用合成图和合成表，对照原来的逐块串行计算。"""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event, current_thread

import numpy as np
import pytest
from PIL import Image

from gxr_studio import export
from gxr_studio.finish.serve import export_finish, render_stage, render_stage_rgb
from gxr_studio.lut import photo
from gxr_studio.lut.cube import Cube, write_cube
from gxr_studio.lut.spaces import Target
from gxr_studio.render.cancel import RenderCancelled, cancel_when
from gxr_studio.render.params import Adjust, EditError, EditState
from gxr_studio.render.service import RenderService

BLOCK = 65536


@pytest.fixture(autouse=True)
def _three_workers(monkeypatch):
    # 在只报告一个 CPU 的测试环境里也覆盖并行分支。
    monkeypatch.setattr(photo, "_EXPORT_WORKERS", 3)


def _serial(target, rgb):
    flat = rgb.reshape(-1, 3)
    out = np.empty_like(flat)
    for start in range(0, len(flat), BLOCK):
        block = slice(start, start + BLOCK)
        out[block] = np.floor(np.clip(target.render(flat[block]), 0, 255) + 0.5).astype(np.uint8)
    return out.reshape(rgb.shape)


@pytest.mark.parametrize("space", ["srgb", "rec709", "gamma24"])
def test_display_export_keeps_original_blocks_and_quantization(space):
    rng = np.random.default_rng(431)
    table1 = None if space == "srgb" else rng.random((17, 3))
    table3 = None if space == "rec709" else rng.uniform(-0.1, 1.2, (9, 9, 9, 3))
    cube = Cube(table1, table3, np.zeros(3), np.ones(3))
    target = Target(cube, space, "gamma24", "rec2020", "rec709", "legal", "legal")
    rgb = rng.integers(0, 256, (513, 513, 3), dtype=np.uint8)[:, ::-1]
    rgb[::3] = [0, 128, 255]
    rgb.setflags(write=False)
    assert np.array_equal(photo._apply(target, rgb, parallel=True), _serial(target, rgb))


@pytest.mark.parametrize("fmt", ["jpeg", "png"])
def test_only_full_export_parallelizes_and_keeps_file_bytes(lib, settings, tmp_path, monkeypatch, fmt):
    image = np.random.default_rng(31).integers(0, 256, (401, 605, 3), dtype=np.uint8)
    src = lib.root / "sample.JPG"
    exif = Image.Exif()
    exif[271], exif[274] = "Synthetic", 6
    Image.fromarray(image).save(src, quality=95, exif=exif)
    shot = {"name": "sample", "shot_id": "sample", "files": {"jpg": {"relpath": src.name}}, "width": 401, "height": 605}
    render = RenderService(settings.home_dir, lib)
    cube = tmp_path / "srgb.cube"
    write_cube(cube, lambda x: x * [0.7, 0.9, 1.0], size=5, title="srgb")
    item = render.luts.add(cube.read_bytes(), cube.name)
    edit = EditState(lut=item["cube_id"], adjust=Adjust(contrast=8))
    calls = set()
    original = Target.render

    def record(self, *args, **kwargs):
        calls.add(current_thread())
        return original(self, *args, **kwargs)

    monkeypatch.setattr(Target, "render", record)
    args = render, lib, shot, edit, {}
    rgb, labels = render_stage_rgb(*args, stage="final", max_edge=None, quality=95)
    expected = export.write_rgb_with_exif(rgb, src, labels["description"], quality=95, fmt=fmt)
    for edge in (None, 400):
        render_stage(*args, stage="final", max_edge=edge, quality=95)
    export_finish(*args, settings.export_dir, [], long_edge=400, quality=95, fmt=fmt)
    assert calls == {current_thread()}
    calls.clear()
    result = export_finish(*args, settings.export_dir, [], long_edge=None, quality=95, fmt=fmt)
    assert calls and current_thread() not in calls
    assert result.path.read_bytes() == expected
    assert (result.render, result.render_kind, result.detail) == ("lut-prediction", "prediction", "")
    with Image.open(result.path) as im:
        saved = im.getexif()
        sub = saved.get_ifd(0x8769)
        assert im.size == (result.width, result.height) == (sub[40962], sub[40963]) == (401, 605)
        assert (saved[270], saved[271], saved[274], saved[305]) == (labels["description"], "Synthetic", 1, "GXR Studio")
        assert im.info["icc_profile"] == export.srgb_icc()


def _blocks(count):
    return np.broadcast_to(np.arange(count, dtype=np.uint8)[:, None, None], (count, BLOCK, 3)).copy()


@pytest.mark.parametrize(("failure", "blocks"), [("nonfinite", 12), ("raise", 12), ("cancel", 12), ("cancel", 3)])
def test_exit_drains_workers_and_keeps_checkpoints_on_caller(failure, blocks):
    caller = current_thread()
    started = Event()
    release = Event()
    finished = Event()
    threads = set()
    checkpoints = []

    class Probe:
        def render(self, block, xyz):
            threads.add(current_thread())
            assert np.geterr()["invalid"] == "raise"
            index = int(block[0, 0])
            if index == 0:
                assert started.wait(5)
                if failure == "nonfinite":
                    release.set()
                    return np.full(block.shape, np.nan)
                if failure == "raise":
                    release.set()
                    raise RuntimeError("first block")
            if index == 1:
                started.set()
                assert release.wait(5)
                finished.set()
                if failure == "raise":
                    raise ValueError("second block")
            return block * 1.0

    def gone():
        checkpoints.append(current_thread())
        if failure == "cancel" and len(checkpoints) == photo._EXPORT_WORKERS + 1:
            release.set()
            return True
        return False

    error = {"nonfinite": EditError, "raise": RuntimeError, "cancel": RenderCancelled}[failure]
    with cancel_when(gone) as ticket, np.errstate(invalid="raise"), pytest.raises(error) as exc:
        ticket._every = 0
        photo._apply(Probe(), _blocks(blocks), parallel=True)
    if failure == "nonfinite":
        assert exc.value.code == "lut_nonfinite"
    if failure == "raise":
        assert str(exc.value) == "first block"
    assert set(checkpoints) == {caller}
    assert len(checkpoints) == photo._EXPORT_WORKERS + (failure == "cancel")
    assert finished.is_set() and threads and all(not t.is_alive() for t in threads)


def test_pre_cancelled_export_never_starts_a_block():
    started = Event()

    class Unreachable:
        def render(self, block, xyz):
            started.set()
            return block.astype(float)

    with cancel_when(lambda: True), pytest.raises(RenderCancelled):
        photo._apply(Unreachable(), _blocks(4), parallel=True)
    assert not started.is_set()


def test_single_block_and_scene_stay_serial():
    caller = current_thread()

    class Probe:
        def render(self, block, xyz):
            assert current_thread() is caller
            return (xyz if xyz is not None else block).astype(float)

    rgb = _blocks(3)
    assert np.array_equal(photo._apply(Probe(), rgb[:1], parallel=True), rgb[:1])
    assert np.array_equal(photo._apply(Probe(), rgb), rgb)
    assert np.array_equal(photo._apply(Probe(), rgb, rgb[::-1], parallel=True), rgb[::-1])


def test_two_simultaneous_exports_leave_excess_and_nested_work_serial():
    barrier = Barrier(3, timeout=10)
    rgb = _blocks(4)

    class Identity:
        def __init__(self):
            self.caller = current_thread()

        def render(self, block, xyz):
            assert current_thread() is self.caller
            return block.astype(float)

    class Holding:
        def render(self, block, xyz):
            if block[0, 0] == 0:
                barrier.wait()
                assert np.array_equal(photo._apply(Identity(), rgb, parallel=True), rgb)
                barrier.wait()
            return block.astype(float)

    with ThreadPoolExecutor(2) as clients:
        exports = [clients.submit(photo._apply, Holding(), rgb, parallel=True) for _ in range(2)]
        barrier.wait()
        try:
            assert np.array_equal(photo._apply(Identity(), rgb, parallel=True), rgb)
        finally:
            barrier.wait()
        for result in exports:
            assert np.array_equal(result.result(), rgb)
