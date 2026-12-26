"""GXR1：合成 JPEG / CFA DNG，导入缓存、相机顺序、信息面板与导出。没有真机照片。"""

from __future__ import annotations

import io
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from conftest import PORT
from gxr_studio import meta
from gxr_studio.api.routes import photo_json
from gxr_studio.app import create_app
from gxr_studio.camdata import datcodec
from gxr_studio.camdata.catalog_names import CAMERA_UNITS, CATALOG_NAMES, recipe_name
from gxr_studio.camdata.recipe_tags import KNOB_ORDER, copyright_text, decoded_levels, parse_recipe_tag, recipe_payload
from gxr_studio.cards.discovery import CardReader, find_cards
from gxr_studio.cards.importer import ImportOptions, run_import
from gxr_studio.export import ExportOptions, render, render_raw, write_with_exif
from gxr_studio.library.store import sha256_file
from raw_support import build_dng

TAG = "GXR1 6a3a5a3c02 28 06 A8999B999-"
UNKNOWN = "GXR1 0123456789 MT 99 9999C99999"
LEGACY = "GXR1 6a3a5a3c02 28 06"
ROOT = Path(__file__).resolve().parents[1]


def sample(path: Path, copyright: str | None) -> Path:
    """测试时生成最小 JPEG 或带 CFA 的 DNG，不保存二进制夹具。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.suffix == ".DNG":
        extra = [(33432, "ASCII", copyright)] if copyright is not None else []
        path.write_bytes(build_dng(np.full((16, 24), 1000, dtype=np.uint16), root_extra=extra))
    else:
        exif = Image.Exif()
        exif[306] = "2026:10:16 18:51:53"
        if copyright is not None:
            exif[33432] = copyright
        Image.new("RGB", (24, 16), (90, 110, 120)).save(path, "JPEG", exif=exif)
    return path


@pytest.mark.parametrize(
    ("text", "identity", "unit", "position", "code"),
    [
        (TAG, "6a3a5a3c02", "28", 6, "A8999B999-"),
        (UNKNOWN, "0123456789", "MT", 99, "9999C99999"),
        ("GXR1 d25d2f0a68 50 01", "d25d2f0a68", "50", 1, None),
        ("GXR1 6A3A5A3C02 MT 01 ----------", "6a3a5a3c02", "MT", 1, "----------"),
    ],
)
def test_strict_parser_accepts_knob_fields_and_old_four_fields(text, identity, unit, position, code):
    # Pillow 会去掉结尾 NUL；原始字节没有 NUL 时也安全地按有界文本解析。
    for value in (text, text + "\0", text.encode(), (text + "\0").encode()):
        parsed = parse_recipe_tag(value)
        assert {key: parsed[key] for key in ("catalog_identity", "unit", "position", "knob_code")} == {
            "catalog_identity": identity,
            "unit": unit,
            "position": position,
            "knob_code": code,
        }
        if code is None:
            assert parsed["levels"] is None


def test_decoded_knobs_are_actual_values_and_hyphens_are_not_zeros():
    assert parse_recipe_tag(TAG)["levels"] == {
        "amount": None,
        "contrast": -1,
        "highlight": 0,
        "shadow": 0,
        "fade": 0,
        "saturation": 2,
        "warmth": 0,
        "tint": 0,
        "split": 0,
        "filter": None,
    }
    levels = decoded_levels(parse_recipe_tag("GXR1 6a3a5a3c02 28 06 F0I999999-"), (0, 150))
    assert levels["amount"] == 150 and levels["contrast"] == -9 and levels["highlight"] == 9
    assert decoded_levels(parse_recipe_tag("GXR1 6a3a5a3c02 28 06 09A999999-"), (0,))["amount"] == 0
    assert parse_recipe_tag(LEGACY)["levels"] is None
    assert KNOB_ORDER == ("amount", "contrast", "highlight", "shadow", "fade", "saturation", "warmth", "tint", "split", "filter")


def test_g181_uses_the_confirmed_knob_order():
    tag = parse_recipe_tag("GXR1 6a3a5a3c02 28 06 9999C9999-")
    assert tag["levels"] == {
        "amount": None,
        "contrast": 0,
        "highlight": 0,
        "shadow": 0,
        "fade": 3,
        "saturation": 0,
        "warmth": 0,
        "tint": 0,
        "split": 0,
        "filter": None,
    }
    assert recipe_payload(tag)["changes"] == {"fade": 3}
    assert recipe_payload(tag)["amount_unknown"] is True
    assert recipe_payload(tag, amount_levels=range(0, 151, 10))["changes"] == {"amount": 90, "fade": 3}


@pytest.mark.parametrize(
    "text",
    [
        None,
        33432,
        [],
        "",
        "Alice, 2026",
        "GXR1",
        "GXR1 ",
        "GXR1 6a3a5a3c02 28",
        "GXR1 6a3a5a3c0 28 06",
        "GXR1 6a3a5a3c020 28 06",
        "GXR1 6a3a5a3c0z 28 06",
        "GXR1 6a3a5a3c02 29 06",
        "GXR1 6a3a5a3c02 mt 06",
        "GXR1 6a3a5a3c02 28 00",
        "GXR1 6a3a5a3c02 28 100",
        "GXR1 6a3a5a3c02 28 6",
        "GXR1  6a3a5a3c02 28 06",
        " " + TAG,
        TAG + " ",
        TAG + "\n",
        TAG.replace("28 ", "28\t"),
        TAG + "é",
        TAG + "\x00junk",
        TAG + "\0\0",
        TAG + "*",
        TAG + " **",
        TAG + " * *",
        TAG + "\x01",
        b"GXR1 0123456789 28 01 \xff",
        "GXR1 0123456789 28 01 " + "x" * 26,
        "GXR1 6a3a5a3c02 28 06 Classic Neg",
        "GXR1 6a3a5a3c02 28 06 A99999999",
        "GXR1 6a3a5a3c02 28 06 A9999999999",
        "GXR1 6a3a5a3c02 28 06 A9999Z999-",
        "GXR1 6a3a5a3c02 28 06 a99999999-",
        "GXR1 6a3a5a3c02 28 06 J99999999-",
        "GXR1 6a3a5a3c02 28 06 A99999999- *",
    ],
)
def test_malformed_or_ordinary_copyright_is_not_a_recipe(text):
    assert parse_recipe_tag(text) is None


def test_limit_counts_the_terminator_and_does_not_hide_non_ascii():
    text = TAG
    assert parse_recipe_tag(text + "\0") is not None
    assert parse_recipe_tag((text + "\0").encode()) is not None
    assert parse_recipe_tag(text + "x" * 48) is None
    assert parse_recipe_tag(text + "x" * 48 + "\0") is None
    assert copyright_text("  Alice © 2026  \0") == "  Alice © 2026  "
    assert copyright_text(b"Alice\0") == "Alice"
    assert copyright_text(123) is None


@pytest.mark.parametrize("kind", ("JPG", "DNG"))
@pytest.mark.parametrize("text", (TAG, UNKNOWN, TAG[:-4], LEGACY, TAG + " *", "  Alice 2026  ", None, "GXR1 bad"))
def test_jpeg_and_dng_use_the_existing_exif_read_once(tmp_path, monkeypatch, kind, text):
    path = sample(tmp_path / f"photo.{kind}", text)
    opened = []
    original = Image.open

    def open_once(*args, **kwargs):
        opened.append(args[0])
        return original(*args, **kwargs)

    monkeypatch.setattr(Image, "open", open_once)
    parsed = meta.read_jpeg_meta(path) if kind == "JPG" else meta.read_dng_meta(path)
    assert parsed.error is None
    assert parsed.copyright == text
    assert parsed.recipe_tag == parse_recipe_tag(text)
    assert opened == [path]


def test_lookup_is_bound_to_identity_unit_and_camera_position():
    assert CAMERA_UNITS == {"28": "qlaunch", "50": "jlaunch", "MT": "l08firm"}
    # root 规则 + 现场标签 R8052696-698：28 06 对应 effect=2 的 28mm F-CC（旧按菜单序误作 F-CN）
    assert recipe_name("6a3a5a3c02", "28", 6) == "F-CC"
    # root 规则：d25d2f0a68 位置 19 (effect=15) 仅在 50mm 存在且为 Ektachrm 100；28mm F-CC 在 29 (eff=25)，MT Vision3 500T 在 27 (eff=23)
    assert recipe_name("d25d2f0a68", "50", 19) == "Ektachrm 100"
    # root 规则：50mm Vision3 500T 为 effect=22，pos=26；保留原菜单序号 19 用例的同一配方检查。
    assert recipe_name("d25d2f0a68", "50", 26) == "Vision3 500T"
    assert recipe_name("d25d2f0a68", "28", 19) is None
    assert recipe_name("d25d2f0a68", "28", 29) == "F-CC"
    assert recipe_name("d25d2f0a68", "MT", 19) is None
    assert recipe_name("d25d2f0a68", "MT", 27) == "Vision3 500T"
    # root 规则：28 24 为 28mm Leica F1，改测 28 25 (MT 描述符单元不匹配) 与 28 62 (越界) 返回 None
    for identity, unit, position in (("0123456789", "28", 6), ("6a3a5a3c02", "28", 25), ("6a3a5a3c02", "28", 62), ("6a3a5a3c02", "XX", 1)):
        assert recipe_name(identity, unit, position) is None
    # KUBIK 日常库 0ccc86c19b：在 _G178 后追加 K-0815 / K-PACIFIC / K-KINO（effect+4：50/28/MT = 62/63/64, 65/66/67, 68/69/70）
    assert recipe_name("0ccc86c19b", "50", 62) == "K-0815"
    assert recipe_name("0ccc86c19b", "28", 63) == "K-0815"
    assert recipe_name("0ccc86c19b", "MT", 64) == "K-0815"
    assert recipe_name("0ccc86c19b", "50", 65) == "K-PACIFIC"
    assert recipe_name("0ccc86c19b", "28", 66) == "K-PACIFIC"
    assert recipe_name("0ccc86c19b", "MT", 67) == "K-PACIFIC"
    assert recipe_name("0ccc86c19b", "50", 68) == "K-KINO"
    assert recipe_name("0ccc86c19b", "28", 69) == "K-KINO"
    assert recipe_name("0ccc86c19b", "MT", 70) == "K-KINO"
    assert recipe_name("0ccc86c19b", "50", 63) is None
    assert recipe_name("0ccc86c19b", "28", 71) is None
    # FORTE 日常库 e401e454a6：在 KUBIK 后追加 Forte Chrm（effect+4：50/28/MT = 71/72/73）
    assert recipe_name("e401e454a6", "50", 68) == "K-KINO"
    assert recipe_name("e401e454a6", "50", 71) == "Forte Chrm"
    assert recipe_name("e401e454a6", "28", 72) == "Forte Chrm"
    assert recipe_name("e401e454a6", "MT", 73) == "Forte Chrm"
    assert recipe_name("e401e454a6", "50", 72) is None
    assert recipe_name("e401e454a6", "28", 73) is None
    assert recipe_name("e401e454a6", "MT", 71) is None
    assert recipe_name("e401e454a6", "50", 74) is None
    # DR r2 日常库 6bc10fc11e：在 FORTE 后追加 5 条 DR 档（effect+4：74..88）
    assert recipe_name("6bc10fc11e", "28", 72) == "Forte Chrm"
    assert recipe_name("6bc10fc11e", "50", 74) == "Forte DR1"
    assert recipe_name("6bc10fc11e", "28", 75) == "Forte DR1"
    assert recipe_name("6bc10fc11e", "MT", 76) == "Forte DR1"
    assert recipe_name("6bc10fc11e", "50", 77) == "F-CN DR1"
    assert recipe_name("6bc10fc11e", "28", 78) == "F-CN DR1"
    assert recipe_name("6bc10fc11e", "MT", 79) == "F-CN DR1"
    assert recipe_name("6bc10fc11e", "50", 80) == "2 GRNeg DR1"
    assert recipe_name("6bc10fc11e", "28", 81) == "2 GRNeg DR1"
    assert recipe_name("6bc10fc11e", "MT", 82) == "2 GRNeg DR1"
    assert recipe_name("6bc10fc11e", "50", 83) == "4 Std DR1"
    assert recipe_name("6bc10fc11e", "28", 84) == "4 Std DR1"
    assert recipe_name("6bc10fc11e", "MT", 85) == "4 Std DR1"
    assert recipe_name("6bc10fc11e", "50", 86) == "Forte DR2"
    assert recipe_name("6bc10fc11e", "28", 87) == "Forte DR2"
    assert recipe_name("6bc10fc11e", "MT", 88) == "Forte DR2"
    assert recipe_name("6bc10fc11e", "50", 75) is None
    assert recipe_name("6bc10fc11e", "28", 76) is None
    assert recipe_name("6bc10fc11e", "MT", 74) is None
    assert recipe_name("6bc10fc11e", "50", 89) is None
    # Gen2 r1 全量校准库 b3f1ae9a05：在 Leica F1 后新增 Leica Spctra，移除 HNCS LowSat 与 K-PACIFIC（81 描述符，pos 5..85）
    assert recipe_name("b3f1ae9a05", "50", 23) == "Leica F1"
    assert recipe_name("b3f1ae9a05", "50", 26) == "Leica Spctra"
    assert recipe_name("b3f1ae9a05", "28", 27) == "Leica Spctra"
    assert recipe_name("b3f1ae9a05", "MT", 28) == "Leica Spctra"
    assert recipe_name("b3f1ae9a05", "50", 29) == "K64"
    assert recipe_name("b3f1ae9a05", "28", 30) == "K64"
    assert recipe_name("b3f1ae9a05", "MT", 31) == "K64"
    assert recipe_name("b3f1ae9a05", "50", 32) == "K25"
    assert recipe_name("b3f1ae9a05", "50", 35) == "Portra160"
    assert recipe_name("b3f1ae9a05", "50", 38) == "Gold200"
    assert recipe_name("b3f1ae9a05", "50", 41) == "Ektachrm100"
    assert recipe_name("b3f1ae9a05", "50", 44) == "HNCS HiCon"
    assert recipe_name("b3f1ae9a05", "50", 47) == "Teal Orange"
    assert recipe_name("b3f1ae9a05", "50", 62) == "K-0815"
    assert recipe_name("b3f1ae9a05", "50", 65) == "K-KINO"
    assert recipe_name("b3f1ae9a05", "28", 66) == "K-KINO"
    assert recipe_name("b3f1ae9a05", "MT", 67) == "K-KINO"
    assert recipe_name("b3f1ae9a05", "50", 68) == "Forte Chrm"
    assert recipe_name("b3f1ae9a05", "28", 69) == "Forte Chrm"
    assert recipe_name("b3f1ae9a05", "MT", 70) == "Forte Chrm"
    assert recipe_name("b3f1ae9a05", "50", 71) == "Forte DR1"
    assert recipe_name("b3f1ae9a05", "28", 72) == "Forte DR1"
    assert recipe_name("b3f1ae9a05", "MT", 73) == "Forte DR1"
    assert recipe_name("b3f1ae9a05", "50", 74) == "F-CN DR1"
    assert recipe_name("b3f1ae9a05", "50", 77) == "2 GRNeg DR1"
    assert recipe_name("b3f1ae9a05", "50", 80) == "4 Std DR1"
    assert recipe_name("b3f1ae9a05", "50", 83) == "Forte DR2"
    assert recipe_name("b3f1ae9a05", "28", 84) == "Forte DR2"
    assert recipe_name("b3f1ae9a05", "MT", 85) == "Forte DR2"
    assert recipe_name("b3f1ae9a05", "50", 27) is None
    assert recipe_name("b3f1ae9a05", "28", 28) is None
    assert recipe_name("b3f1ae9a05", "MT", 26) is None
    assert recipe_name("b3f1ae9a05", "50", 86) is None
    # 确认移除项与 DR r2 旧号不互串
    assert recipe_name("6bc10fc11e", "50", 26) == "K64"
    assert recipe_name("6bc10fc11e", "50", 74) == "Forte DR1"
    assert "HNCS LowSat" not in CATALOG_NAMES["b3f1ae9a05"]["50"]
    assert "K-PACIFIC" not in CATALOG_NAMES["b3f1ae9a05"]["50"]
    assert recipe_payload(None) is None
    assert recipe_payload(parse_recipe_tag(TAG))["name"] == "F-CC"  # root 规则 + 现场标签 R8052696-698：28 06 为 F-CC
    assert recipe_payload(parse_recipe_tag(UNKNOWN))["name"] is None
    assert recipe_payload(parse_recipe_tag(TAG))["changes"] == {"contrast": -1, "saturation": 2}
    assert recipe_payload(parse_recipe_tag("GXR1 6a3a5a3c02 28 99 A99999999-"))["name"] is None


@pytest.mark.parametrize(
    "generation,identity",
    (
        (176, "d25d2f0a68"),
        (178, "6a3a5a3c02"),
        (181, "6a3a5a3c02"),
        (182, "6a3a5a3c02"),
        (250, "6adf847602"),
        (250, "0ccc86c19b"),
        (267, "e401e454a6"),
        (280, "6bc10fc11e"),
        (280, "b3f1ae9a05"),
    ),
)
def test_all_registered_names_match_the_sealed_catalog(generation, identity):
    if generation == 250:
        from test_g250 import _need_g185_or_g250, _need_kubik_bundle

        raw, library, _, _ = _need_kubik_bundle() if identity == "0ccc86c19b" else _need_g185_or_g250(250)
    elif generation == 267:
        from test_g267 import _need_g267_forte

        raw, library, _, _ = _need_g267_forte()
    elif generation == 280:
        from test_g280 import _need_g280_dr_r2, _need_g280_gen2_r1

        raw, library, _, _ = _need_g280_gen2_r1() if identity == "b3f1ae9a05" else _need_g280_dr_r2()
    else:
        from g178_support import need_bundle

        raw, library = need_bundle(generation)
    assert library[84:89].hex() == identity
    dat = datcodec.parse(raw, library)
    count = 8 if generation == 176 else 4
    for index, code in enumerate(("50", "28", "MT")):
        native = tuple(record[4:36].split(b"\0")[0].decode("ascii")[3:] for record in dat.modules[index].records[:count])
        extras = tuple(record.name for record in dat.recipes if record.unit_mask >> index & 1)
        assert CATALOG_NAMES[identity][code] == native + extras


@pytest.mark.parametrize("kind", ("JPG", "DNG"))
def test_import_rebuild_and_reopen_cache_the_tag_without_reading_again(lib, volumes, monkeypatch, kind):
    sample(volumes / "TEST" / "DCIM" / "100RICOH" / f"R0000001.{kind}", TAG)
    (card,) = find_cards([volumes])
    result = run_import(lib, card, ImportOptions(min_free_bytes=0, make_thumbs=False))
    assert result.imported_shots == 1
    (shot,) = lib.list_shots()
    assert shot["recipe_tag"] == parse_recipe_tag(TAG)
    assert lib.rebuild().shots == 1
    assert lib.get_shot(shot["shot_id"])["copyright"] == TAG
    lib.close()
    lib.open()

    def unexpected_read(*_args, **_kwargs):
        pytest.fail("列出照片不应重读 EXIF")

    monkeypatch.setattr(meta, "read_jpeg_meta", unexpected_read)
    monkeypatch.setattr(meta, "read_dng_meta", unexpected_read)
    (cached,) = lib.list_shots()
    assert lib.get_shot(shot["shot_id"])["recipe_tag"] == parse_recipe_tag(TAG)
    assert photo_json(cached)["recipe_tag"]["name"] == "F-CC"  # root 规则 + 现场标签 R8052696-698：28 06 为 F-CC


def test_migration_keeps_old_shots_and_requires_no_photo_read(lib, monkeypatch):
    path = sample(lib.root / "2026/2026-10-16/R0000001.JPG", TAG)
    lib.rebuild()
    (shot,) = lib.list_shots()
    for column in ("copyright", "recipe_tag"):
        lib.db.execute(f"ALTER TABLE shots DROP COLUMN {column}")
    lib.close()
    monkeypatch.setattr(Image, "open", lambda *_a, **_kw: pytest.fail("迁移不应重读照片"))
    lib.open()
    (old,) = lib.list_shots()
    assert old["shot_id"] == shot["shot_id"] and old["files"] == shot["files"]
    assert old["copyright"] is None and old["recipe_tag"] is None and path.is_file()


@pytest.mark.parametrize("text", (LEGACY, "GXR1 6a3a5a3c02 28 06 Classic Neg"))
def test_previous_cached_tag_shape_is_updated_from_copyright_without_reading_photos(lib, monkeypatch, text):
    sample(lib.root / "2026/2026-10-16/R0000001.JPG", text)
    lib.rebuild()
    old = {"catalog_identity": "6a3a5a3c02", "unit": "28", "position": 6, "short_name": None, "tweaked": False}
    lib.db.execute("UPDATE shots SET recipe_tag=?", (json.dumps(old),))
    monkeypatch.setattr(Image, "open", lambda *_a, **_kw: pytest.fail("缓存升级不应重读照片"))
    (shot,) = lib.list_shots()
    assert shot["recipe_tag"] == parse_recipe_tag(text)
    if text == LEGACY:
        assert shot["recipe_tag"]["levels"] is None


@pytest.mark.parametrize(
    ("first_kind", "first_text", "new_text", "expected"),
    [("DNG", TAG, "Alice", "Alice"), ("JPG", "Alice", TAG, "Alice"), ("JPG", None, TAG, TAG)],
)
def test_completing_a_pair_keeps_jpeg_copyright_precedence(lib, volumes, first_kind, first_text, new_text, expected):
    directory = volumes / "TEST" / "DCIM" / "100RICOH"
    sample(directory / f"R0000001.{first_kind}", first_text)
    new_kind = "JPG" if first_kind == "DNG" else "DNG"
    sample(directory / f"R0000001.{new_kind}", new_text)

    class FirstHalfOnly(CardReader):
        def open_rb(self, path, **kwargs):
            if Path(path).suffix == f".{new_kind}":
                raise OSError("synthetic unreadable second half")
            return super().open_rb(path, **kwargs)

    (card,) = find_cards([volumes])
    options = ImportOptions(min_free_bytes=0, make_thumbs=False)
    assert run_import(lib, card, options, reader=FirstHalfOnly()).imported_shots == 1
    assert run_import(lib, card, options).completed_shots == 1
    (shot,) = lib.list_shots()
    assert shot["copyright"] == expected and shot["recipe_tag"] == parse_recipe_tag(expected)


def test_photo_api_returns_the_cached_recipe(settings, volumes):
    sample(volumes / "TEST/DCIM/100RICOH/R0000001.JPG", TAG)
    with TestClient(create_app(settings), base_url=f"http://127.0.0.1:{PORT}", headers={"X-GXR-Token": settings.token}) as client:
        from test_api import import_all

        import_all(client)
        (photo,) = client.get("/api/photos").json()
        assert photo["copyright"] == TAG
        tag = client.get(f"/api/photos/{photo['id']}").json()["recipe_tag"]
        assert tag["catalog_identity"] == "6a3a5a3c02" and tag["unit"] == "28" and tag["position"] == 6
        # root 规则 + 现场标签 R8052696-698：28 06 为 F-CC (effect=2)
        assert tag["name"] == "F-CC" and tag["catalogued"] is True and tag["levels"]["saturation"] == 2
        caps = client.get(f"/api/photos/{photo['id']}/capabilities").json()
        assert caps["recipe"] == "none" and "相机 JPG" in caps["reason"]


@pytest.mark.parametrize("kind", ("JPG", "DNG"))
@pytest.mark.parametrize("fmt", ("jpeg", "png"))
@pytest.mark.parametrize("text", (TAG, LEGACY, "  Alice 2026  ", "GXR1 malformed", None))
def test_all_export_paths_preserve_original_copyright(tmp_path, kind, fmt, text):
    path = sample(tmp_path / f"photo.{kind}", text)
    before = sha256_file(path)
    with Image.open(path) as source:
        original = source.getexif().get(33432)
    options = ExportOptions(None, 90, fmt)
    data, _ = render(path, None, options) if kind == "JPG" else render_raw(path, None, options)
    with Image.open(io.BytesIO(data)) as exported:
        assert exported.getexif().get(33432) == original
    finished = write_with_exif(data, path, "GXR Studio edited", quality=90, fmt=fmt)
    with Image.open(io.BytesIO(finished)) as exported:
        assert exported.getexif().get(33432) == original
    assert sha256_file(path) == before


@pytest.mark.parametrize("kind", ("JPG", "DNG"))
def test_export_does_not_replace_non_ascii_copyright_bytes(tmp_path, kind):
    path = sample(tmp_path / f"photo.{kind}", "Owner X 2026")
    path.write_bytes(path.read_bytes().replace(b"Owner X 2026", b"Owner \xe9 2026"))
    with Image.open(path) as source:
        original = source.getexif()[33432]
    assert original == "Owner é 2026"
    parsed = meta.read_jpeg_meta(path) if kind == "JPG" else meta.read_dng_meta(path)
    assert parsed.copyright == original and parsed.recipe_tag is None
    options = ExportOptions(None, 90)
    data, _ = render(path, None, options) if kind == "JPG" else render_raw(path, None, options)
    with Image.open(io.BytesIO(data)) as exported:
        assert exported.getexif()[33432] == original
    finished = write_with_exif(data, path, "edited", quality=90, fmt="jpeg")
    with Image.open(io.BytesIO(finished)) as exported:
        assert exported.getexif()[33432] == original


def test_copyright_survives_the_reduced_exif_fallback(tmp_path, monkeypatch):
    path = sample(tmp_path / "photo.JPG", TAG)
    save = Image.Image.save
    attempts = []

    def fail_full(self, fp, *args, **kwargs):
        attempts.append(33432 in kwargs["exif"])
        if len(attempts) == 1:
            raise ValueError("synthetic full EXIF encoder failure")
        return save(self, fp, *args, **kwargs)

    monkeypatch.setattr(Image.Image, "save", fail_full)
    data, _ = render(path, None, ExportOptions(None, 90))
    with Image.open(io.BytesIO(data)) as exported:
        assert exported.getexif()[33432] == TAG
    assert attempts == [True, True]


@pytest.mark.skipif(shutil.which("node") is None, reason="没有 node")
def test_info_panel_displays_recipe_fallback_copyright_and_tweaks(tmp_path):
    modules = tmp_path / "modules"
    modules.mkdir()
    for name in ("info_panel.js", "dom.js", "halfframe.js"):
        shutil.copyfile(ROOT / "web/assets" / name, modules / name)
    (modules / "package.json").write_text('{"type":"module"}\n')
    # 只有半格一对才去读第 1 张；这里没有一对，api 不该被叫到
    (modules / "api.js").write_text("export const api = () => Promise.reject(new Error('api not expected'));\n")
    (modules / "caps.js").write_text("export const loadMeta = () => Promise.resolve({state:'ok', data:{lens:'A12'}});\n")
    (modules / "preview.js").write_text(
        "export const slotName=()=>'电脑配方'; export const recipeInfo=()=>null;\n"
        "export const KNOB_NAMES={contrast:'对比度',saturation:'饱和度',amount:'强度',fade:'褪色'};\n"
    )
    (modules / "controls.js").write_text("export const fmtSigned=v=>v>0?'+'+v:String(v);\n")
    (modules / "state.js").write_text("export const state={}; export const on=()=>{};\n")
    # root 规则：MT Acros 为 effect=54 (pos=58)，MT 22 为 L-Contemp（旧按菜单序误作 Acros）
    tags = [
        TAG,
        LEGACY,
        UNKNOWN,
        "GXR1 0123456789 50 01",
        "GXR1 6a3a5a3c02 MT 58 -9999----9",
        "Alice <b>copyright</b>",
        None,
        "GXR1 bad",
        TAG,
        "GXR1 6a3a5a3c02 MT 10 ----------",
    ]
    photos = [
        {
            "id": str(i),
            "name": "R0000001",
            "has_jpg": True,
            "recipe_tag": recipe_payload(parse_recipe_tag(t), amount_levels=range(0, 151, 10) if i == 0 else None),
            "copyright": t,
        }
        for i, t in enumerate(tags)
    ]
    data = tmp_path / "photos.json"
    data.write_text(json.dumps(photos))
    driver = ROOT / "tests/support/recipe_tags.mjs"
    result = subprocess.run(["node", str(driver), str(modules), str(data)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    rows = json.loads(result.stdout)
    # root 规则 + 现场标签 R8052696-698：28 06 为 F-CC；现场 MT 10 为 F-CN
    assert rows[0]["recipe"] == "配方F-CC（28mm · 06） · 对比度 -1 · 饱和度 +2"
    assert rows[1]["recipe"] == "配方F-CC（28mm · 06） · 微调未知"
    assert rows[2]["recipe"] == "配方GXR1 0123456789 MT 99 · 褪色 +3 · 强度未知（相机记录，Studio 目录里没有）"
    assert rows[3]["recipe"] == "配方GXR1 0123456789 50 01 · 微调未知（相机记录，Studio 目录里没有）"
    assert rows[4]["recipe"] == "配方Acros（MOUNT · 58）"
    assert rows[8]["recipe"] == "配方F-CC（28mm · 06） · 对比度 -1 · 饱和度 +2 · 强度未知"
    assert rows[9]["recipe"] == "配方F-CN（MOUNT · 10）"
    for i in (5, 6, 7):
        assert rows[i]["recipe"] == "配方未标记"
    assert "版权Alice <b>copyright</b>" in rows[5]["shot"]
    assert rows[5]["htmlElements"] == 0
    assert "版权" not in rows[6]["shot"] and "版权GXR1 bad" in rows[7]["shot"]
    assert all(row["stable"] for row in rows)


@pytest.mark.skipif(shutil.which("node") is None, reason="没有 node")
def test_preview_never_replaces_recorded_knobs_with_defaults(tmp_path):
    for path in (ROOT / "web/assets").glob("*.js"):
        shutil.copyfile(path, tmp_path / path.name)
    (tmp_path / "package.json").write_text('{"type":"module"}\n')
    (tmp_path / "api.js").write_text(
        "export class ApiError extends Error {}\nexport const api=async()=>{throw new Error('本场景不请求接口');}; export const apiBlob=api;\n"
    )
    result = subprocess.run(
        ["node", str(ROOT / "tests/support/recipe_tag_preview.mjs"), str(tmp_path)], capture_output=True, text=True, timeout=30
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {"actualKnobsKept": True, "unsupportedPredictionDisabled": True, "legacyApproxUnchanged": True}


@pytest.mark.skipif(shutil.which("node") is None, reason="没有 node")
def test_info_panel_amount_percent_and_phone_amount_unknown_without_dat(tmp_path):
    """不依赖任何本机 DAT，用合成数据验证桌面信息面板「强度 N% / 0%」与手机端「强度 N% / 强度未知」。"""
    modules = tmp_path / "modules"
    modules.mkdir()
    for name in ("info_panel.js", "dom.js", "halfframe.js"):
        shutil.copyfile(ROOT / "web/assets" / name, modules / name)
    (modules / "package.json").write_text('{"type":"module"}\n')
    (modules / "api.js").write_text("export const api = () => Promise.reject(new Error('api not expected'));\n")
    (modules / "caps.js").write_text("export const loadMeta = () => Promise.resolve({state:'ok', data:{lens:'A12'}});\n")
    (modules / "preview.js").write_text(
        "export const slotName=(_u, s)=>s===1?'01 GR 正片':'电脑配方';\n"
        "export const recipeInfo=(_v, r)=>r && r.kind==='record' ? {name:'K-KINO'} : null;\n"
        "export const KNOB_NAMES={amount:'强度',contrast:'对比度',highlight:'高光',shadow:'阴影',"
        "fade:'褪色',saturation:'饱和度',warmth:'色温',tint:'色调',split:'分离色调',filter:'黑白滤镜'};\n"
    )
    (modules / "controls.js").write_text("export const fmtSigned=v=>v>0?'+'+v:String(v);\n")
    (modules / "state.js").write_text("export const state={}; export const on=()=>{};\n")

    tag_80 = "GXR1 0ccc86c19b 50 68 879999999-"
    tag_0 = "GXR1 0ccc86c19b 50 68 079999999-"
    tag_100 = "GXR1 0ccc86c19b 50 68 A99999999-"
    amount_levels = list(range(0, 151, 10))
    photos = [
        {
            "id": "kino-80",
            "name": "R0000101",
            "has_raw": True,
            "has_jpg": True,
            "recipe_tag": recipe_payload(parse_recipe_tag(tag_80), amount_levels=amount_levels),
            "copyright": tag_80,
            "_ed": {
                "adj": {},
                "recipe": {"kind": "record", "unit": "jlaunch", "slot": 6, "id": "k-kino", "levels": {"amount": 80, "contrast": -2}},
            },
        },
        {
            "id": "kino-0",
            "name": "R0000102",
            "has_raw": True,
            "has_jpg": True,
            "recipe_tag": recipe_payload(parse_recipe_tag(tag_0), amount_levels=amount_levels),
            "copyright": tag_0,
            "_ed": {
                "adj": {},
                "recipe": {"kind": "record", "unit": "jlaunch", "slot": 6, "id": "k-kino", "levels": {"amount": 0, "contrast": -2}},
            },
        },
        {
            "id": "kino-100-nodat",
            "name": "R0000103",
            "has_raw": True,
            "has_jpg": True,
            "recipe_tag": recipe_payload(parse_recipe_tag(tag_80), amount_levels=None),
            "copyright": tag_80,
            "_ed": {
                "adj": {},
                "recipe": {"kind": "record", "unit": "jlaunch", "slot": 6, "id": "k-kino", "levels": {"amount": 100, "contrast": 0}},
            },
        },
        {
            "id": "grpos-75",
            "name": "R0000104",
            "has_raw": True,
            "has_jpg": True,
            "recipe_tag": recipe_payload(parse_recipe_tag(tag_100), amount_levels=amount_levels),
            "copyright": tag_100,
            "_ed": {
                "adj": {},
                "recipe": {"kind": "builtin", "unit": "jlaunch", "slot": 1, "levels": {"amount": 75, "contrast": 2}},
            },
        },
    ]
    data = tmp_path / "synthetic-ui-photos.json"
    data.write_text(json.dumps(photos, ensure_ascii=False), encoding="utf-8")
    result = subprocess.run(
        ["node", str(ROOT / "tests/support/recipe_tags.mjs"), str(modules), str(data)],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    rows = json.loads(result.stdout)

    assert rows[0]["recipe"] == "配方K-KINO（50mm · 68） · 强度 80% · 对比度 -2"
    assert "配方K-KINO · 强度 80% · 对比度 -2" in rows[0]["edit"]
    assert rows[1]["recipe"] == "配方K-KINO（50mm · 68） · 强度 0% · 对比度 -2"
    assert "配方K-KINO · 强度 0% · 对比度 -2" in rows[1]["edit"]
    assert rows[2]["recipe"] == "配方K-KINO（50mm · 68） · 对比度 -2 · 强度未知"
    assert "配方K-KINOLUT无" in rows[2]["edit"]
    assert rows[3]["recipe"] == "配方K-KINO（50mm · 68）"
    assert "配方01 GR 正片 · 强度 75% · 对比度 +2" in rows[3]["edit"]

    # 手机端不依赖 DAT：合成目录解析出强度 N%，无 DAT / 错代 DAT 输出「强度未知」。
    mobile_js = "\n".join(
        [
            "import assert from 'node:assert/strict';",
            "import { formatShootingRecipeTag, parseRecipeTag } from './mobile/src/lib/recipe_tags.ts';",
            "import { tagAmountLevels } from './mobile/src/lib/recipes.ts';",
            "const levels = [0,10,20,30,40,50,60,70,80,90,100,110,120,130,140,150];",
            "const ctrl = { name: 'amount', label: '强度', min: 0, max: 150, default: 100,",
            "  cap_lower: false, cap_upper: false, amount_step: 10, levels };",
            "const rec = { kind: 'record', id: 'k-kino', name: 'K-KINO', slot: 6, controls: [ctrl] };",
            "const listing = { units: [{ id: 'jlaunch', recipes: [rec] }] };",
            "const dat = { generation: 262, listing };",
            "const wrongDat = { generation: 176, listing };",
            "const fmt = (tag, d) => formatShootingRecipeTag(tag, tagAmountLevels(parseRecipeTag(tag), d));",
            "const tag80 = 'GXR1 0ccc86c19b 50 68 879999999-';",
            "const tag0 = 'GXR1 0ccc86c19b 50 68 079999999-';",
            "const tag100 = 'GXR1 0ccc86c19b 50 68 A99999999-';",
            "assert.equal(fmt(tag80, dat), 'K-KINO（50mm · 68） · 强度 80% · 对比度 -2');",
            "assert.equal(fmt(tag0, dat), 'K-KINO（50mm · 68） · 强度 0% · 对比度 -2');",
            "assert.equal(fmt(tag100, dat), 'K-KINO（50mm · 68）');",
            "assert.equal(fmt(tag80, null), 'K-KINO（50mm · 68） · 对比度 -2 · 强度未知');",
            "assert.equal(fmt(tag80, wrongDat), 'K-KINO（50mm · 68） · 对比度 -2 · 强度未知');",
            "assert.equal(formatShootingRecipeTag(tag100), 'K-KINO（50mm · 68） · 强度未知');",
        ]
    )
    mobile_check = subprocess.run(
        ["node", "--experimental-strip-types", "-e", mobile_js],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert mobile_check.returncode == 0, mobile_check.stdout + mobile_check.stderr
