"""PR 1 回归测试：导入、修复、图库索引、侧车、缩略图缓存、隐私原语与半格配对数据完整性。

覆盖静态审计独立核实成立的 11 项高风险缺陷：
BX-01(+S6-68), BS-02, BS-03, S6-122, S6-123, S6-124, S6-147, S6-113, S6-67, S6-127, S6-154。
"""

from __future__ import annotations

import errno
import json
import os
import secrets
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image

from gxr_studio import osplat
from gxr_studio.cards.coverage import Identity, photo_coverage
from gxr_studio.cards.discovery import CardReader, find_cards, is_system_file, looks_like_media, scan_card_strict
from gxr_studio.cards.importer import ImportOptions, run_import
from gxr_studio.devtools.synthetic_card import SyntheticShot, _write_dng, _write_jpg
from gxr_studio.library import edits, thumbs
from gxr_studio.library import sidecar as sc
from gxr_studio.library.store import Library, sha256_file
from gxr_studio.privacy import PrivateDir
from gxr_studio.recipes.repository import RecipeError, RecipeRepository
from gxr_studio.render.service import RenderService
from test_halfframe_p1a import _make_g250_diptych_jpg, _make_g250_first_mpo, _textured_half

OPTS = dict(min_free_bytes=0)
DAY = datetime(2026, 10, 20, 12, 0, 0)


def _one_card(volumes: Path):
    (c,) = find_cards([volumes])
    return c


def _write_card_jpg(root: Path, rel: str, seed: int, when: datetime = DAY) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_jpg(path, seed, SyntheticShot("100RICOH", path.stem, ("jpg",), when))
    return path


def _write_card_dng(root: Path, rel: str, seed: int, when: datetime = DAY) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_dng(path, seed, SyntheticShot("100RICOH", path.stem, ("dng",), when))
    return path


def _write_card_avi(root: Path, rel: str, tag: bytes = b"01") -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = b"RIFF" + (100).to_bytes(4, "little") + b"AVI " + tag + b"\x00" * 94
    path.write_bytes(payload)
    ts = DAY.timestamp()
    os.utime(path, (ts, ts))
    return path


# ---- BX-01 (+ S6-68): 同日同主名不同扩展名的独立导入不得共用侧车 --------------------


def test_bx01_same_day_same_stem_different_ext_keeps_separate_sidecars_and_edits(tmp_path: Path, lib: Library) -> None:
    vol1 = tmp_path / "vol1"
    _write_card_jpg(vol1 / "CARD1", "DCIM/100RICOH/R0000101.JPG", seed=11)
    p1 = run_import(lib, _one_card(vol1), ImportOptions(**OPTS))
    assert p1.imported_shots == 1

    (shot1,) = lib.list_shots(limit=100)
    edits.write_crop(lib, shot1, preset="1:1", rect=None, angle_deg=0.0)
    assert edits.read_crop(lib, shot1)["preset"] == "1:1"
    sc1_path = lib.sidecar_path_for(shot1)

    # 另一张卡：同日同主名，只有 DNG，完全不同的照片
    vol2 = tmp_path / "vol2"
    _write_card_dng(vol2 / "CARD2", "DCIM/100RICOH/R0000101.DNG", seed=22)
    p2 = run_import(lib, _one_card(vol2), ImportOptions(**OPTS))
    assert p2.imported_shots == 1

    shots = lib.list_shots(limit=100)
    assert len(shots) == 2
    by_id = {s["shot_id"]: s for s in shots}
    s1 = by_id[shot1["shot_id"]]
    (s2,) = [s for s in shots if s["shot_id"] != shot1["shot_id"]]
    assert s1["name"] == "R0000101"
    assert s2["name"].startswith("R0000101_") and s2["name"] != s1["name"]
    assert lib.sidecar_path_for(s1) == sc1_path
    assert lib.sidecar_path_for(s2) != sc1_path
    assert edits.read_crop(lib, s1)["preset"] == "1:1"
    s2_crop = edits.read_crop(lib, s2)
    assert s2_crop["active"] is False and s2_crop["preset"] == "original"

    # 重建索引后两张照片仍各自独立且保留第一张裁切
    rep = lib.rebuild()
    assert rep.shots == 2
    s1_after = lib.get_shot(shot1["shot_id"])
    assert s1_after is not None and s1_after["crop"] is not None and s1_after["crop"]["preset"] == "1:1"


def test_bx01_same_run_two_subdirs_same_stem_different_ext_do_not_collide(tmp_path: Path, lib: Library) -> None:
    vol = tmp_path / "vol"
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0000201.JPG", seed=31)
    _write_card_dng(vol / "CARD", "DCIM/101RICOH/R0000201.DNG", seed=32)
    p = run_import(lib, _one_card(vol), ImportOptions(**OPTS))
    assert p.imported_shots == 2
    shots = lib.list_shots(limit=100)
    assert len(shots) == 2
    assert len({lib.sidecar_path_for(s) for s in shots}) == 2
    assert lib.rebuild().shots == 2


def test_bx01_negative_controls_pair_completion_and_crash_recovery(tmp_path: Path, lib: Library) -> None:
    # 1) 同一对分两次补全仍合并为一张并保留裁切
    vol = tmp_path / "vol_pair"
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0000301.JPG", seed=41)
    _write_card_dng(vol / "CARD", "DCIM/100RICOH/R0000301.DNG", seed=42)

    class FailDng(CardReader):
        def open_rb(self, path: Path, **kw: Any) -> Any:
            if Path(path).name == "R0000301.DNG":
                raise OSError(errno.EIO, "io")
            return super().open_rb(path, **kw)

    c = _one_card(vol)
    run_import(lib, c, ImportOptions(**OPTS), reader=FailDng())
    (half,) = lib.list_shots(limit=100)
    edits.write_crop(lib, half, preset="4:3", rect=[0.1, 0.1, 0.9, 0.9], angle_deg=0.0)
    p2 = run_import(lib, c, ImportOptions(**OPTS))
    assert p2.completed_shots == 1
    (merged,) = lib.list_shots(limit=100)
    assert set(merged["files"]) == {"dng", "jpg"} and merged["name"] == "R0000301"
    assert edits.read_crop(lib, merged)["preset"] == "4:3"

    # 2) 中断后文件已落盘但未入索引：重跑直接复用原主名不加冲突后缀
    vol_rec = tmp_path / "vol_rec"
    src_jpg = _write_card_jpg(vol_rec / "CARD_REC", "DCIM/100RICOH/R0000401.JPG", seed=51)
    target = lib.abspath("2026/2026-10-20/R0000401.JPG")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(src_jpg.read_bytes())
    p_rec = run_import(lib, _one_card(vol_rec), ImportOptions(**OPTS))
    assert p_rec.imported_shots == 1
    recovered = [s for s in lib.list_shots(limit=100) if s["name"].startswith("R0000401")]
    assert len(recovered) == 1 and recovered[0]["name"] == "R0000401"

    # 3) 不区分大小写卷上仅有大小写差别的同内容文件直接复用，不加冲突后缀
    vol_case = tmp_path / "vol_case"
    src_case = _write_card_jpg(vol_case / "CARD_CASE", "DCIM/100RICOH/R0000402.JPG", seed=52)
    low_target = lib.abspath("2026/2026-10-20/r0000402.jpg")
    low_target.write_bytes(src_case.read_bytes())
    if low_target.with_name("R0000402.JPG").exists():
        p_case = run_import(lib, _one_card(vol_case), ImportOptions(**OPTS))
        assert p_case.imported_shots == 1 and p_case.copied_files == 0
        got = [s for s in lib.list_shots(limit=100) if s["name"].lower().startswith("r0000402")]
        assert len(got) == 1 and got[0]["name"] == "R0000402"

    # 4) 指向图库内不存在目标的悬空链接会被新导入替换，不遗留给 rebuild
    vol_link = tmp_path / "vol_link"
    _write_card_jpg(vol_link / "CARD_LINK", "DCIM/100RICOH/R0000403.JPG", seed=53)
    dangling = lib.abspath("2026/2026-10-20/R0000403.JPG")
    dangling.symlink_to(lib.abspath("2026/2026-10-20/does-not-exist.JPG"))
    p_link = run_import(lib, _one_card(vol_link), ImportOptions(**OPTS))
    assert p_link.imported_shots == 1 and not dangling.is_symlink() and dangling.is_file()
    assert lib.rebuild().shots == lib.count()


# ---- BS-02: 修复后读回校验失败不得计为修好、不得写 restored 日志 ----------------------


def test_bs02_repair_post_verify_failure_not_counted_as_restored(tmp_path: Path, lib: Library, monkeypatch: pytest.MonkeyPatch) -> None:
    vol = tmp_path / "vol"
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0000501.JPG", seed=61)
    _write_card_avi(vol / "CARD", "DCIM/100RICOH/R0000502.AVI", tag=b"v1")
    c = _one_card(vol)
    p1 = run_import(lib, c, ImportOptions(**OPTS))
    assert p1.imported_shots == 1 and p1.imported_videos == 1

    # 破坏图库中的照片与录像副本
    photo_rel = lib.db.execute("SELECT relpath FROM files").fetchone()[0]
    video_rel = lib.db.execute("SELECT relpath FROM videos").fetchone()[0]
    lib.abspath(photo_rel).write_bytes(b"corrupted-photo")
    lib.abspath(video_rel).write_bytes(b"corrupted-video")

    # 模拟放回后落盘内容再次被篡改导致 note_verified 返回 False
    real_note = lib.note_verified

    def corrupt_after_place(rel: str, sha: str) -> bool:
        lib.abspath(rel).write_bytes(b"post-replace-corrupt")
        return real_note(rel, sha)

    monkeypatch.setattr(lib, "note_verified", corrupt_after_place)
    p2 = run_import(lib, c, ImportOptions(**OPTS))

    assert "DCIM/100RICOH/R0000501.JPG" in p2.verify_failed
    assert "DCIM/100RICOH/R0000502.AVI" in p2.verify_failed
    assert p2.completed_shots == 0
    assert p2.imported_videos == 0
    assert p2.duplicate_shots == 0
    assert p2.failed_shots == 2
    assert p2.coverage is not None and p2.coverage["all_imported"] is False
    assert not [e for e in lib.read_log() if e.get("type") == "restored"]

    # 负对照：恢复正常后重试可真正修好
    monkeypatch.setattr(lib, "note_verified", real_note)
    p3 = run_import(lib, c, ImportOptions(**OPTS))
    assert p3.verify_failed == [] and p3.failed_shots == 0
    assert p3.completed_shots == 1 and p3.imported_videos == 1
    assert len([e for e in lib.read_log() if e.get("type") == "restored"]) == 2
    assert p3.coverage is not None and p3.coverage["all_imported"] is True


# ---- BS-03: 放置后校验失败不得计为导入/补全成功或入库 ---------------------------------


def test_bs03_confirm_placed_failure_blocks_import_complete_and_video(tmp_path: Path, lib: Library, monkeypatch: pytest.MonkeyPatch) -> None:
    real_note = lib.note_verified

    # 1) 新照片导入放回后校验失败
    vol1 = tmp_path / "vol1"
    _write_card_jpg(vol1 / "CARD1", "DCIM/100RICOH/R0000601.JPG", seed=71)
    _write_card_avi(vol1 / "CARD1", "DCIM/100RICOH/R0000602.AVI", tag=b"v2")

    def fail_verify(rel: str, sha: str) -> bool:
        lib.abspath(rel).write_bytes(b"corrupt-on-disk")
        return real_note(rel, sha)

    monkeypatch.setattr(lib, "note_verified", fail_verify)
    p1 = run_import(lib, _one_card(vol1), ImportOptions(**OPTS))
    assert "DCIM/100RICOH/R0000601.JPG" in p1.verify_failed
    assert "DCIM/100RICOH/R0000602.AVI" in p1.verify_failed
    assert p1.imported_shots == 0 and p1.imported_videos == 0 and p1.failed_shots == 2 and p1.copied_files == 0
    assert lib.count() == 0 and lib.video_count() == 0
    assert not lib.abspath("2026/2026-10-20/R0000601.JPG").exists()
    assert not lib.abspath("2026/2026-10-20/R0000602.AVI").exists()
    assert lib.rebuild().shots == 0 and lib.video_count() == 0
    assert not [e for e in lib.read_log() if e.get("type") == "shot" and e.get("status") == "imported"]
    assert not [e for e in lib.read_log() if e.get("type") == "video" and e.get("status") == "imported"]

    # 2) 补全现有半张照片时放回后校验失败：清理新放的坏文件，rebuild 不混入且下次重试可成功补全
    monkeypatch.setattr(lib, "note_verified", real_note)
    vol2 = tmp_path / "vol2"
    _write_card_jpg(vol2 / "CARD2", "DCIM/100RICOH/R0000603.JPG", seed=72)
    _write_card_dng(vol2 / "CARD2", "DCIM/100RICOH/R0000603.DNG", seed=73)

    class HideDng(CardReader):
        def open_rb(self, path: Path, **kw: Any) -> Any:
            if Path(path).name == "R0000603.DNG":
                raise OSError(errno.EIO, "io")
            return super().open_rb(path, **kw)

    c2 = _one_card(vol2)
    run_import(lib, c2, ImportOptions(**OPTS), reader=HideDng())
    assert lib.count() == 1

    monkeypatch.setattr(lib, "note_verified", fail_verify)
    p2 = run_import(lib, c2, ImportOptions(**OPTS))
    assert p2.verify_failed == ["DCIM/100RICOH/R0000603.DNG"]
    assert p2.completed_shots == 0 and p2.failed_shots == 1 and p2.copied_files == 0
    assert not lib.abspath("2026/2026-10-20/R0000603.DNG").exists()
    (only_shot,) = lib.list_shots(limit=10)
    assert set(only_shot["files"]) == {"jpg"}
    assert not [e for e in lib.read_log() if e.get("type") == "shot" and e.get("status") == "completed"]
    # rebuild 不会收进已清理的坏 DNG，且恢复正常后重试能补全成 DNG+JPG
    assert lib.rebuild().shots == 1
    assert set(lib.list_shots(limit=10)[0]["files"]) == {"jpg"}
    monkeypatch.setattr(lib, "note_verified", real_note)
    p2_ok = run_import(lib, c2, ImportOptions(**OPTS))
    assert p2_ok.completed_shots == 1 and p2_ok.failed_shots == 0
    assert set(lib.list_shots(limit=10)[0]["files"]) == {"dng", "jpg"}

    # 3) 新建 DNG+JPG 一对时仅 DNG 校验失败：清理坏 DNG、只提交已校验的 JPG 并记 failed_shots=1
    vol3 = tmp_path / "vol3"
    _write_card_jpg(vol3 / "CARD3", "DCIM/100RICOH/R0000604.JPG", seed=74)
    _write_card_dng(vol3 / "CARD3", "DCIM/100RICOH/R0000604.DNG", seed=75)

    def fail_dng_only(rel: str, sha: str) -> bool:
        if rel.lower().endswith(".dng"):
            lib.abspath(rel).write_bytes(b"corrupt-dng")
        return real_note(rel, sha)

    monkeypatch.setattr(lib, "note_verified", fail_dng_only)
    p3 = run_import(lib, _one_card(vol3), ImportOptions(**OPTS))
    assert p3.verify_failed == ["DCIM/100RICOH/R0000604.DNG"]
    assert p3.failed_shots == 1 and p3.imported_shots == 1 and p3.copied_files == 1
    assert not lib.abspath("2026/2026-10-20/R0000604.DNG").exists()
    s4 = next(s for s in lib.list_shots(limit=10) if s["name"] == "R0000604")
    assert set(s4["files"]) == {"jpg"}

    # 4) 负对照：目标位原本已有同内容文件（same=True）时，即便 note_verified 失败也不得删除原有文件
    vol4 = tmp_path / "vol4"
    src4 = _write_card_jpg(vol4 / "CARD4", "DCIM/100RICOH/R0000605.JPG", seed=76)
    existing4 = lib.abspath("2026/2026-10-20/R0000605.JPG")
    existing4.parent.mkdir(parents=True, exist_ok=True)
    existing4.write_bytes(src4.read_bytes())
    monkeypatch.setattr(lib, "note_verified", lambda _rel, _sha: False)
    p4 = run_import(lib, _one_card(vol4), ImportOptions(**OPTS))
    assert p4.verify_failed == ["DCIM/100RICOH/R0000605.JPG"] and p4.failed_shots == 1 and p4.imported_shots == 0
    assert existing4.exists() and existing4.read_bytes() == src4.read_bytes()


# ---- S6-122: 空 frame / 异常 source/import / 未来 schema 不应中断整库重建 ------------


def test_s6_122_null_frame_corrupt_source_and_future_schema_do_not_crash_rebuild(tmp_path: Path, lib: Library) -> None:
    vol = tmp_path / "vol"
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0000701.JPG", seed=81)
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0000702.JPG", seed=82)
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0000703.JPG", seed=83)
    run_import(lib, _one_card(vol), ImportOptions(**OPTS))
    by_name = {s["name"]: s for s in lib.list_shots(limit=10)}

    # 1) frame 为 null：保留用户裁切且不中断重建
    edits.write_crop(lib, by_name["R0000701"], preset="1:1", rect=None, angle_deg=0.0)
    p1 = lib.sidecar_path_for(by_name["R0000701"])
    d1 = json.loads(p1.read_text(encoding="utf-8"))
    d1["frame"] = None
    p1.write_text(json.dumps(d1), encoding="utf-8")

    # 2) source / import 为 null：schema 1 走损坏备份路径并重建
    p2 = lib.sidecar_path_for(by_name["R0000702"])
    d2 = json.loads(p2.read_text(encoding="utf-8"))
    d2_imp = {**d2, "import": None}
    p2.write_text(json.dumps(d2_imp), encoding="utf-8")
    with pytest.raises(sc.SidecarCorrupt):
        sc.read(p2)
    d2["source"] = None
    p2.write_text(json.dumps(d2), encoding="utf-8")
    with pytest.raises(sc.SidecarCorrupt):
        sc.read(p2)

    # 3) 未来 schema 带 null 的 source/frame/import：只读保留不覆盖也不崩溃
    p3 = lib.sidecar_path_for(by_name["R0000703"])
    d3 = {"schema": "gxr-studio/edit/99", "rev": 2, "source": None, "frame": None, "import": None, "crop": "future"}
    raw3 = json.dumps(d3)
    p3.write_text(raw3, encoding="utf-8")

    rep = lib.rebuild()
    assert rep.shots == 3
    assert len(rep.corrupt_backups) == 1
    rebuilt = {s["name"]: s for s in lib.list_shots(limit=10)}
    assert rebuilt["R0000701"]["crop"] is not None and rebuilt["R0000701"]["crop"]["preset"] == "1:1"
    assert p3.read_text(encoding="utf-8") == raw3


# ---- S6-123: 重建新建侧车应记录文件大小，下次默认重建可发现同名换文件 -------------------


def test_s6_123_rebuild_created_sidecar_records_sizes_and_detects_replacement(tmp_path: Path, lib: Library) -> None:
    dst = lib.abspath("2026/2026-10-20/R0000801.JPG")
    dst.parent.mkdir(parents=True, exist_ok=True)
    _write_jpg(dst, 91, SyntheticShot("100RICOH", "R0000801", ("jpg",), DAY))
    orig_size = dst.stat().st_size

    rep1 = lib.rebuild(verify=False)
    assert rep1.sidecars_created == 1
    (s1,) = lib.list_shots(limit=10)
    side = sc.read(lib.sidecar_path_for(s1))
    assert side["import"]["sizes"] == {"jpg": orig_size}

    # 用不同尺寸的另一张图替换同名文件
    img2 = Image.new("RGB", (900, 600), (180, 90, 40))
    img2.save(dst, "JPEG", quality=95)
    assert dst.stat().st_size != orig_size

    rep2 = lib.rebuild(verify=False)
    assert rep2.hashed >= 1
    assert "2026/2026-10-20/R0000801.JPG" in rep2.mismatches
    (s2,) = lib.list_shots(limit=10)
    assert s2["shot_id"] != s1["shot_id"]


# ---- S6-124: 导入日志末行截在 UTF-8 多字节中间时不阻塞恢复前序有效行 --------------------


def test_s6_124_read_log_and_rebuild_survive_mid_utf8_truncation(tmp_path: Path, lib: Library) -> None:
    vol = tmp_path / "vol"
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0000901.JPG", seed=101)
    run_import(lib, _one_card(vol), ImportOptions(**OPTS))
    valid_before = len(lib.read_log())
    assert valid_before >= 2

    # 末行在中文 UTF-8 字符中间截断
    with open(lib.log_path, "ab") as fh:
        fh.write(b'{"type":"run","message":"\xe4\xb8')

    entries = lib.read_log()
    assert len(entries) == valid_before
    rep = lib.rebuild()
    assert rep.shots == 1 and rep.seen_restored >= 1


# ---- S6-147: PrivateDir.replace_file 撞名时不得删除原有文件 ---------------------------


def test_s6_147_replace_file_collision_does_not_delete_preexisting_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "priv"
    root.mkdir()
    token = "aabbccddeeff"
    preexisting = root / f".target.{token}.tmp"
    preexisting.write_bytes(b"keep-me")
    monkeypatch.setattr(secrets, "token_hex", lambda _n=6: token)

    with PrivateDir(root, "测试目录") as pdir:
        with pytest.raises(FileExistsError):
            pdir.replace_file("target", b"new-payload")
    assert preexisting.exists() and preexisting.read_bytes() == b"keep-me"

    # 负对照：若临时文件确实由本次创建，后续 rename 失败时仍会清理
    token2 = "112233445566"
    monkeypatch.setattr(secrets, "token_hex", lambda _n=6: token2)
    monkeypatch.setattr(osplat, "rename_at", lambda *_a, **_kw: (_ for _ in ()).throw(OSError(errno.EIO, "boom")))
    with PrivateDir(root, "测试目录") as pdir:
        with pytest.raises(OSError):
            pdir.replace_file("target", b"new-payload")
    assert not (root / f".target.{token2}.tmp").exists()


# ---- S6-113: 从首张补算半格配对也必须检查其他同编号首张候选 -----------------------------


def test_s6_113_halfframe_pair_from_first_respects_same_number_ambiguity(tmp_path: Path) -> None:
    strip1 = _textured_half(2848, 2088, seed=7)
    strip2 = _textured_half(2848, 2088, seed=19)
    strip_other = (255 - strip1).astype(np.uint8)

    def make_lib(name: str, *, second_first_matches: bool) -> tuple[Library, str, str]:
        lib_dir = tmp_path / name
        day_dir = lib_dir / "2026" / "2026-10-20"
        day_dir.mkdir(parents=True)
        _make_g250_first_mpo(day_dir / "R0010001.JPG", strip1, exif_orientation=1)
        p_b = _make_g250_first_mpo(
            day_dir / "R0010001_deadbeef.JPG",
            strip1 if second_first_matches else strip_other,
            exif_orientation=1,
        )
        # 在 B 末尾补一个注释字节让两份文件 SHA 不同但像素一致
        if second_first_matches:
            p_b.write_bytes(p_b.read_bytes() + b"\x00")
        _make_g250_diptych_jpg(day_dir / "R0010002.JPG", strip1, strip2, exif_orientation=1)

        inst = Library(lib_dir).open()
        inst.rebuild()
        # 预填 verdict，避免走额外回填；清空配对缓存测试按需补算顺序一致性
        by_name = {s["name"]: s for s in inst.list_shots(limit=10)}
        inst._pairs._pairs.clear()
        inst._pairs._by_first.clear()
        inst._pairs._rejected.clear()
        inst._pairs.forget_neighbors_checked()
        return inst, by_name["R0010001"]["shot_id"], by_name["R0010002"]["shot_id"]

    # 歧义场景：两个同编号首张都匹配，先查首张与先查双联必须同样拒绝配对
    lib_first, fid_a, sid_a = make_lib("ambig_first", second_first_matches=True)
    lib_second, fid_b, sid_b = make_lib("ambig_second", second_first_matches=True)
    try:
        s_first_then = lib_first.get_shot(fid_a, resolve=True)
        s_second_after_first = lib_first.get_shot(sid_a, resolve=True)
        s_second_then = lib_second.get_shot(sid_b, resolve=True)
        s_first_after_second = lib_second.get_shot(fid_b, resolve=True)
        assert s_first_then is not None and s_first_then.get("pair") is None
        assert s_second_after_first is not None and s_second_after_first.get("pair") is None
        assert s_second_then is not None and s_second_then.get("pair") is None
        assert s_first_after_second is not None and s_first_after_second.get("pair") is None
    finally:
        lib_first.close()
        lib_second.close()

    # 负对照：另一同号首张内容不匹配时，唯一匹配的 R0010001 从首张查询可正常配对
    lib_uniq, fid_u, sid_u = make_lib("unique_first", second_first_matches=False)
    try:
        su = lib_uniq.get_shot(fid_u, resolve=True)
        assert su is not None and su.get("pair") is not None
        assert su["pair"]["partner_id"] == sid_u
    finally:
        lib_uniq.close()


# ---- S6-67: 隐藏目录内的 MOV / ftyp 视频不应被当作系统元数据忽略 -----------------------


def test_s6_67_hidden_mov_and_ftyp_are_not_system_files(tmp_path: Path, lib: Library) -> None:
    mov_head = b"\x00\x00\x00\x14ftypqt  \x20\x05\x03\x00"
    mp4_head = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"
    assert looks_like_media(mov_head)
    assert looks_like_media(mp4_head)
    assert not is_system_file("DCIM/.Trashes/501/R0000200.MOV", mov_head)
    assert not is_system_file("DCIM/.Trashes/501/CLIP0001", mp4_head)
    # 负对照：真正 AppleDouble 仍被识别为系统文件
    assert is_system_file("DCIM/._R0000200.MOV", b"\x00\x05\x16\x07" + b"\x00" * 12)

    vol = tmp_path / "vol"
    card_root = vol / "CARD"
    _write_card_jpg(card_root, "DCIM/100RICOH/R0001001.JPG", seed=111)
    trash = card_root / "DCIM" / ".Trashes" / "501"
    trash.mkdir(parents=True)
    (trash / "R0000200.MOV").write_bytes(mov_head + b"\x00" * 64)
    (trash / "CLIP0001").write_bytes(mp4_head + b"\x00" * 64)

    c = _one_card(vol)
    run_import(lib, c, ImportOptions(**OPTS))
    st = card_root.lstat()
    scan = scan_card_strict(card_root, CardReader(), (st.st_dev, st.st_ino))
    sys_rels = {e.relpath for e in scan.system_files}
    other_rels = {e.relpath for e in scan.other_files}
    assert "DCIM/.Trashes/501/R0000200.MOV" in other_rels and "DCIM/.Trashes/501/R0000200.MOV" not in sys_rels
    assert "DCIM/.Trashes/501/CLIP0001" in other_rels and "DCIM/.Trashes/501/CLIP0001" not in sys_rels

    cov = photo_coverage(lib, card_root, Identity())
    assert cov.photos_imported is False and cov.all_imported is False


# ---- S6-127: 编辑缩略图缓存键必须与实际渲染的侧车版本/默认值快照一致 --------------------


def test_s6_127_edited_thumb_uses_sidecar_rev_and_single_snapshot(tmp_path: Path, lib: Library) -> None:
    vol = tmp_path / "vol"
    _write_card_jpg(vol / "CARD", "DCIM/100RICOH/R0001101.JPG", seed=121)
    run_import(lib, _one_card(vol), ImportOptions(**OPTS))
    (shot,) = lib.list_shots(limit=10)
    render = RenderService(tmp_path / "home", lib)

    # 保存 rev=1：提亮 +1.5 EV
    sc_path = lib.sidecar_path_for(shot)
    side1 = sc.read(sc_path)
    side1["adjust"] = {"exposure_ev": 1.5}
    sc.write_atomic(sc_path, side1, bump=True, tmp_dir=lib.tmp_dir)
    lib.set_edit_cache(shot["shot_id"], 1, None)
    shot_rev1 = lib.get_shot(shot["shot_id"])
    assert shot_rev1 is not None and shot_rev1["sidecar_rev"] == 1

    p1 = thumbs.ensure(lib, shot_rev1, thumbs.THUMB_SIZE, render)
    assert p1 is not None and "-e1d" in p1.name
    mean1 = float(np.asarray(Image.open(p1), dtype=np.float32).mean())

    # 直接在磁盘改侧车到 rev=2（压暗 -1.5 EV），索引仍为旧 rev=1
    side2 = sc.read(sc_path)
    side2["adjust"] = {"exposure_ev": -1.5}
    sc.write_atomic(sc_path, side2, bump=True, tmp_dir=lib.tmp_dir)
    assert sc.read(sc_path)["rev"] == 2
    assert shot_rev1["sidecar_rev"] == 1

    p2 = thumbs.ensure(lib, shot_rev1, thumbs.THUMB_SIZE, render)
    assert p2 is not None and "-e2d" in p2.name and p2 != p1
    mean2 = float(np.asarray(Image.open(p2), dtype=np.float32).mean())
    assert mean2 < mean1 - 15.0

    # 交错写盘：_edited_cache 读完 rev=3 后、edited_jpeg 渲染前磁盘被改成 rev=4，
    # 写入 e3 缓存的像素必须仍是 rev=3 快照（提亮 +2.0 EV），不能混入 rev=4（-2.0 EV）
    side3 = sc.read(sc_path)
    side3["adjust"] = {"exposure_ev": 2.0}
    sc.write_atomic(sc_path, side3, bump=True, tmp_dir=lib.tmp_dir)
    real_resolve = lib.resolve_diptych
    mutated = {"done": False}

    def mutate_before_render(s: dict[str, Any]) -> dict[str, Any]:
        if not mutated["done"]:
            mutated["done"] = True
            side4 = sc.read(sc_path)
            side4["adjust"] = {"exposure_ev": -2.0}
            sc.write_atomic(sc_path, side4, bump=True, tmp_dir=lib.tmp_dir)
        return real_resolve(s)

    lib.resolve_diptych = mutate_before_render  # type: ignore[method-assign]
    try:
        p3 = thumbs.ensure(lib, shot_rev1, thumbs.THUMB_SIZE, render)
    finally:
        lib.resolve_diptych = real_resolve  # type: ignore[method-assign]
    assert p3 is not None and "-e3d" in p3.name
    mean3 = float(np.asarray(Image.open(p3), dtype=np.float32).mean())
    assert mean3 > mean2 + 25.0


# ---- S6-154: 配方库抢锁失败时不得对未持有锁调用 unlock 且必须关闭 fd -------------------


def test_s6_154_recipe_repo_busy_lock_does_not_unlock_or_leak_fd(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = RecipeRepository(tmp_path / "home")
    unlock_calls: list[int] = []
    closed_fds: list[int] = []
    real_close = os.close

    def fail_lock(_fd: int) -> None:
        raise BlockingIOError(errno.EAGAIN, "busy")

    def fail_unlock(fd: int) -> None:
        unlock_calls.append(fd)
        raise OSError(errno.EACCES, "cannot unlock unheld lock")

    def track_close(fd: int) -> None:
        closed_fds.append(fd)
        real_close(fd)

    monkeypatch.setattr(osplat, "lock_exclusive_nb", fail_lock)
    monkeypatch.setattr(osplat, "unlock", fail_unlock)
    monkeypatch.setattr(os, "close", track_close)

    with pytest.raises(RecipeError) as ei:
        with repo._transaction(write=True):
            pass
    assert ei.value.code == "recipe_busy"
    assert unlock_calls == []
    assert len(closed_fds) >= 1


# ---- #269 R2 P2 闭合: restore_damaged 发布前核验、替换失败回滚与异常退出/重建对照 ----


def _seed_edited_damaged_photo(tmp_path: Path, lib: Library, *, stem: str = "R0000901", seed: int = 95) -> dict[str, Any]:
    vol = tmp_path / "vol"
    card_jpg = _write_card_jpg(vol / "CARD", f"DCIM/100RICOH/{stem}.JPG", seed=seed)
    orig_bytes = card_jpg.read_bytes()
    orig_sha = sha256_file(card_jpg)
    p1 = run_import(lib, _one_card(vol), ImportOptions(**OPTS))
    assert p1.imported_shots == 1
    shot = lib.list_shots(limit=10)[0]
    edits.write_crop(lib, shot, preset="1:1", rect=None, angle_deg=0.0)
    sc_path = lib.sidecar_path_for(shot)
    sd = sc.read(sc_path)
    sd["exposure"] = 0.75
    sc.write_atomic(sc_path, sd, tmp_dir=lib.tmp_dir)
    rel = shot["files"]["jpg"]["relpath"]
    user_mod = b"USER-MODIFIED-COPY-DO-NOT-LOSE"
    lib.abspath(rel).write_bytes(user_mod)
    return {
        "vol": vol,
        "card_jpg": card_jpg,
        "orig_bytes": orig_bytes,
        "orig_sha": orig_sha,
        "orig_shot_id": shot["shot_id"],
        "rel": rel,
        "user_mod": user_mod,
    }


def test_repair_prepublish_rejects_corrupt_staged_and_rolls_back_replace_error(
    tmp_path: Path,
    lib: Library,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """发布前在隐藏暂存区核验：坏暂存件不得触动目标位或制造 .modified-*；替换异常时回滚备份。"""
    from gxr_studio.cards import importer as imp_mod
    from gxr_studio.cards import repair as repair_mod

    ctx = _seed_edited_damaged_photo(tmp_path, lib)
    dest = lib.abspath(ctx["rel"])
    real_stage = imp_mod.stage_file

    # 1) 暂存完成后但在 restore_damaged 发布前暂存文件损坏：不得改名目标位、不得发布坏副本
    def stage_then_corrupt(*args: Any, **kwargs: Any) -> Any:
        staged = real_stage(*args, **kwargs)
        staged.path.write_bytes(b"corrupt-in-staging")
        return staged

    monkeypatch.setattr(imp_mod, "stage_file", stage_then_corrupt)
    p_bad = run_import(lib, _one_card(ctx["vol"]), ImportOptions(**OPTS))
    assert "DCIM/100RICOH/R0000901.JPG" in p_bad.verify_failed
    assert p_bad.completed_shots == 0 and p_bad.failed_shots == 1 and p_bad.copied_files == 0
    assert dest.read_bytes() == ctx["user_mod"]
    assert list(dest.parent.glob("R0000901.JPG.modified-*")) == []
    assert list(lib.staging_dir.iterdir()) == []

    # 2) os.replace(s.path, dest) 异常时，已改名的 .modified-* 自动回滚回 dest，且由 restore_damaged 自身清理 .part
    monkeypatch.setattr(imp_mod, "stage_file", real_stage)
    real_replace = repair_mod.os.replace
    real_clean = lib.clean_staging
    staging_before_clean: list[int] = []

    def spy_clean_staging() -> None:
        staging_before_clean.append(len(list(lib.staging_dir.iterdir())))
        real_clean()

    def fail_second_replace(src: Any, dst: Any) -> None:
        if Path(dst) == dest and Path(src).parent == lib.staging_dir:
            raise OSError(errno.EIO, "simulated replace failure")
        real_replace(src, dst)

    monkeypatch.setattr(lib, "clean_staging", spy_clean_staging)
    monkeypatch.setattr(repair_mod.os, "replace", fail_second_replace)
    with pytest.raises(OSError, match="simulated replace failure"):
        run_import(lib, _one_card(ctx["vol"]), ImportOptions(**OPTS))
    assert dest.exists() and dest.read_bytes() == ctx["user_mod"]
    assert list(dest.parent.glob("R0000901.JPG.modified-*")) == []
    assert staging_before_clean and staging_before_clean[-1] == 0, "restore_damaged 自身异常分支应已清掉 .part，而非依赖 clean_staging"
    monkeypatch.setattr(lib, "clean_staging", real_clean)

    # 3) 正对照：恢复正常后一次修复成功，保留用户修改副本与编辑记录
    monkeypatch.setattr(repair_mod.os, "replace", real_replace)
    p_ok = run_import(lib, _one_card(ctx["vol"]), ImportOptions(**OPTS))
    assert p_ok.completed_shots == 1 and p_ok.failed_shots == 0 and p_ok.verify_failed == []
    assert sha256_file(dest) == ctx["orig_sha"]
    mods = list(dest.parent.glob("R0000901.JPG.modified-*"))
    assert len(mods) == 1 and mods[0].read_bytes() == ctx["user_mod"]
    assert ctx["card_jpg"].read_bytes() == ctx["orig_bytes"]


@pytest.mark.parametrize("verify_rebuild", [False, True])
def test_repair_abrupt_exit_before_note_verified_and_post_tamper_recovery(
    tmp_path: Path,
    verify_rebuild: bool,
) -> None:
    """隔离临时图库实测：发布后、note_verified 前异常退出（os._exit）与发布后并发篡改在重启/rebuild 后的保全与恢复。"""
    # A) 正常修复在 os.replace(s.path, dest) 后、note_verified 前进程硬退出（os._exit）
    #    因为暂存件在发布前已完成字节哈希核验（不向目标位发布坏暂存件），进程退出后新进程与 rebuild(verify=False/True)
    #    直接看到完整原件，不产生重复照片与二次 .modified-*。（注：此用例验证的是进程退出可见性，不替代掉电层验证。）
    lib_root = tmp_path / f"lib_crash_{int(verify_rebuild)}"
    lib = Library(lib_root).open()
    try:
        ctx = _seed_edited_damaged_photo(tmp_path / f"case_{int(verify_rebuild)}", lib)
    finally:
        lib.close()

    child = (
        "import os\n"
        "from pathlib import Path\n"
        "from gxr_studio.cards.discovery import find_cards\n"
        "from gxr_studio.cards.importer import ImportOptions, run_import\n"
        "from gxr_studio.library.store import Library\n"
        f"lib = Library(Path({str(lib_root)!r})).open()\n"
        f"card = find_cards([Path({str(ctx['vol'])!r})])[0]\n"
        "lib.note_verified = lambda _rel, _sha: os._exit(99)\n"
        "run_import(lib, card, ImportOptions(fsync=False, make_thumbs=False, min_free_bytes=0))\n"
    )
    proc = subprocess.run([sys.executable, "-c", child], capture_output=True, text=True, check=False)
    assert proc.returncode == 99, proc.stderr

    lib2 = Library(lib_root).open()
    try:
        dest = lib2.abspath(ctx["rel"])
        assert dest.is_file() and sha256_file(dest) == ctx["orig_sha"]
        rep = lib2.rebuild(verify=verify_rebuild)
        assert rep.shots == 1 and rep.mismatches == []
        p_re = run_import(lib2, _one_card(ctx["vol"]), ImportOptions(**OPTS))
        assert p_re.failed_shots == 0 and p_re.imported_shots == 0 and p_re.coverage and p_re.coverage["all_imported"]
        shots = lib2.list_shots(limit=10)
        assert len(shots) == 1 and shots[0]["shot_id"] == ctx["orig_shot_id"]
        sd = sc.read(lib2.sidecar_path_for(shots[0]))
        assert sd.get("exposure") == 0.75 and (sd.get("crop") or {}).get("preset") == "1:1"
        mods = list(dest.parent.glob("R0000901.JPG.modified-*"))
        assert len(mods) == 1 and mods[0].read_bytes() == ctx["user_mod"]
        assert ctx["card_jpg"].read_bytes() == ctx["orig_bytes"]
    finally:
        lib2.close()

    # B) 负对照：发布后被外部并发篡改导致 note_verified 失败并正常撤回 dest，再经 rebuild + 重导可完整恢复编辑与原主名
    lib_root_b = tmp_path / f"lib_tamper_{int(verify_rebuild)}"
    lib_b = Library(lib_root_b).open()
    try:
        ctx_b = _seed_edited_damaged_photo(tmp_path / f"tamper_{int(verify_rebuild)}", lib_b, stem="R0000902", seed=96)
        real_note = lib_b.note_verified

        def tamper_after_publish(rel: str, sha: str) -> bool:
            lib_b.abspath(rel).write_bytes(b"external-concurrent-corrupt")
            return real_note(rel, sha)

        lib_b.note_verified = tamper_after_publish  # type: ignore[method-assign]
        p_fail = run_import(lib_b, _one_card(ctx_b["vol"]), ImportOptions(**OPTS))
        assert p_fail.completed_shots == 0 and "DCIM/100RICOH/R0000902.JPG" in p_fail.verify_failed
        dest_b = lib_b.abspath(ctx_b["rel"])
        assert not dest_b.exists()
        lib_b.note_verified = real_note  # type: ignore[method-assign]
        rep_b = lib_b.rebuild(verify=verify_rebuild)
        assert rep_b.shots == 0 and rep_b.mismatches == []
        p_ok_b = run_import(lib_b, _one_card(ctx_b["vol"]), ImportOptions(**OPTS))
        assert p_ok_b.failed_shots == 0 and p_ok_b.coverage and p_ok_b.coverage["all_imported"]
        shots_b = lib_b.list_shots(limit=10)
        assert len(shots_b) == 1 and shots_b[0]["name"] == "R0000902" and shots_b[0]["shot_id"] == ctx_b["orig_shot_id"]
        sd_b = sc.read(lib_b.sidecar_path_for(shots_b[0]))
        assert sd_b.get("exposure") == 0.75 and (sd_b.get("crop") or {}).get("preset") == "1:1"
        mods_b = list(dest_b.parent.glob("R0000902.JPG.modified-*"))
        assert len(mods_b) == 1 and mods_b[0].read_bytes() == ctx_b["user_mod"]
    finally:
        lib_b.close()
