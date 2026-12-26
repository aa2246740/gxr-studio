"""g280 (r7) 日常引擎与 DR r2 (6bc10fc11e) 配方库解码、导入、拒收、真机样例标签与三端对拍。"""

from __future__ import annotations

import hashlib
import struct
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from gxr_studio.camdata import datcodec as dc
from gxr_studio.camdata import intake, knob_table, store
from gxr_studio.camdata.catalog_names import (
    CATALOG_DESCRIPTORS,
    CATALOG_GENERATIONS,
    CATALOG_NAMES,
    recipe_name,
    resolve_descriptors,
)
from gxr_studio.camdata.engine_bindings import BOUND_ENGINES, R6_BINDING, R7_BINDING, R7_MAX_BYTES
from gxr_studio.camdata.recipe_tags import parse_recipe_tag, recipe_payload
from gxr_studio.engine import menu as py_menu
from gxr_studio.render.camera_recipe import recipe_tag_payload, recorded_recipe
from gxr_studio.render.params import EditError
from gxr_studio.render.recipes import CameraData
from support import samples
from support.core_cli import error_of, require_cli, run_json, run_npy
from support.export_pipeline_cases import same_redacted
from support.wasm_check import run_area
from test_core_parity_camdata import _assert_parse_matches_python_error, _expected_parse_summary
from test_core_parity_camera_recipe import _cli_actual, _desktop_expected, _normalize_wasm, _run_wasm_cases
from test_datcodec import reseal
from test_g250 import KUBIK_LIB_SHA256, _read_fx_descriptors
from test_g256 import _stage_bundle
from test_g260 import _fresh_client
from test_g267 import FORTE_CATALOG_ID, FORTE_LIB_SHA256, _need_g267, _need_g267_forte

G280_DAT_SHA256 = "13966c14b82ec0032beee60cf807844c0332fa7508079b2495800d80c7efe025"
G280_REL_DIR = "firmware/package_creative_r7/local/test280-REVIEW_PENDING"
G280_ENGINE_SHA256 = "3a48c9ded849854dccb4ea16860b9af5ff157637d776198fd93ec217fe9985a1"
G280_XDATA_SHA256 = "472754a728ce6502259877e50b9edf7478b244c7c595adc1544ce4cc0c4defd2"
G280_RELOCATIONS = [(121192, 126675), (121196, 126671), (121200, 138637), (121220, 89784)]

DR_R2_LIB_SHA256 = "71c0f6435b75ba6969c0d39878fb4d77103755f583e3e0fc457b405fccc15059"
DR_R2_CATALOG_ID = "6bc10fc11e"
DR_R2_REL_DIR = "firmware/package_dr_lib_r1/local/test-dr1r2-REVIEW_PENDING"
DR_R2_LIB_BYTES = 55548
DR_R2_LOOK_NAMES = ("Forte DR1", "F-CN DR1", "2 GRNeg DR1", "4 Std DR1", "Forte DR2")

GEN2_R1_LIB_SHA256 = "8a9abbdfa82bda924e01b548d3feceb6690da0f41a14d26106de7f9df4961e24"
GEN2_R1_CATALOG_ID = "b3f1ae9a05"
GEN2_R1_REL_DIR = "firmware/package_gen2_lut_lib_r1/local/test-gen2-r1-REVIEW_PENDING"
GEN2_R1_LIB_BYTES = 40316

# Gen2 r1 关键新增与移位记录抽样（unit, mask, pos, name, slot, record_sha256）
GEN2_R1_SPOT_SPECS = (
    ("50", 1, 26, "Leica Spctra", 6, "16fa903f89da2610e189a2b3602ec76a72d8298e28c8c0d68580adb764ca5973"),
    ("28", 2, 27, "Leica Spctra", 6, "9b9886b2b3db5a0d67e25861b7e8c0ce6e446980a0134afa54d23f493e70008e"),
    ("MT", 4, 28, "Leica Spctra", 6, "df16b4e798e9d15f0f357e516aa09bd9f27c053de726493ff58bc692be2d17b5"),
    ("50", 1, 29, "K64", 5, "11c380fd8937bb4ef98c547f2a757a909c8e9d225a5942716fdf8e554984ed82"),
    ("28", 2, 30, "K64", 5, "7e66d19db30f39e3d275bf8a748c8368237e650c2900961e664078c497172d66"),
    ("MT", 4, 31, "K64", 5, "dcd6da9c1d674b44af01f8e59cb5b844ea701c79f6ad639aeee32002432cb4e7"),
    ("50", 1, 68, "Forte Chrm", 6, "e0806b4c7af3c13f9eddbf48f3664bd417ba7ac5fc16780711f8b2889e7878b0"),
    ("28", 2, 69, "Forte Chrm", 6, "ff4c29347f495352a9c0b29f96d248bba2c949f11e5d02cee51b69ef3651c1e0"),
    ("MT", 4, 70, "Forte Chrm", 6, "52c9663f6a0b46f3f7a00979837088949bf90e8c8ee5cfa5ee9b9f0a759a504d"),
    ("50", 1, 71, "Forte DR1", 6, "6f060d59224e752e3dd5748de3ab7930b2c03270495ff56cfe1e88e8c1e4d836"),
    ("28", 2, 72, "Forte DR1", 6, "d43dcaae1068c1390816c613a6fba788b3fd4235b5be8272c3eb15137bd52bb8"),
    ("MT", 4, 73, "Forte DR1", 6, "06445c5d86ef3838f5b89fb3ee2de1a3f330eda80103d3a9d3e8d9087a6e934f"),
    ("50", 1, 83, "Forte DR2", 6, "050c2ddc21565abb41e32ae9e5c44a505ac731f824f2371ec1ba6aa2a0a9e691"),
    ("28", 2, 84, "Forte DR2", 6, "372d4cb2cb651edb06142e4cef405b0e80c799d3df53129e24ce4ed7a6890083"),
    ("MT", 4, 85, "Forte DR2", 6, "c115b35cd166bd7ff51b30e18c0d9fd05564141249bc76d2e379c509a62f59b1"),
)

# 5 条 DR 档 × 3 单元（pos 74..88），顺序与 STUDIO_HANDOFF.json 一致
DR_R2_RECORD_SPECS = (
    ("50", 1, 74, "Forte DR1", "86b4556c7268bf3e50677bb547cd61cf94c10ff3f7fca513fa006ca73db83882"),
    ("28", 2, 75, "Forte DR1", "86b4556c7268bf3e50677bb547cd61cf94c10ff3f7fca513fa006ca73db83882"),
    ("MT", 4, 76, "Forte DR1", "60961be08344106c7fb05656bb45f6d02ca6327bb0e25cb363de6152cf8528c1"),
    ("50", 1, 77, "F-CN DR1", "bda212639cc717d55a3de4f791c4cf7a41678795b8c1058f5c17f232fcc4a6ce"),
    ("28", 2, 78, "F-CN DR1", "b60c219fb095c5f76026a654d2d52eb2c6d0f14ee54cc2bf9a6965bc53a46d9f"),
    ("MT", 4, 79, "F-CN DR1", "c63861cb301caac2283eccc4f1011bc78fbd24fce0bdf3f4338b24214b0cb66f"),
    ("50", 1, 80, "2 GRNeg DR1", "9dbce6658c50c2057813c72f1cf44d2b82fbdc1b005037f736fd3692c05bec14"),
    ("28", 2, 81, "2 GRNeg DR1", "9dbce6658c50c2057813c72f1cf44d2b82fbdc1b005037f736fd3692c05bec14"),
    ("MT", 4, 82, "2 GRNeg DR1", "9dbce6658c50c2057813c72f1cf44d2b82fbdc1b005037f736fd3692c05bec14"),
    ("50", 1, 83, "4 Std DR1", "790d27f10dff555a6a127b522d2d41d05168332c60143a0f842dbfbeb4a7bb08"),
    ("28", 2, 84, "4 Std DR1", "c552df2085dc9616160dbafa07b382793466e6b125a1d03544c528a3a9f4c2d8"),
    ("MT", 4, 85, "4 Std DR1", "b62f3ea065be07f2181e5d33ea134f43f83f41bc0a780bb6ccc976cf83967cb3"),
    ("50", 1, 86, "Forte DR2", "338abc7d5837009b310df2e9edb7fbf1d7d1a80a17eb669e75c3cd88950eae40"),
    ("28", 2, 87, "Forte DR2", "338abc7d5837009b310df2e9edb7fbf1d7d1a80a17eb669e75c3cd88950eae40"),
    ("MT", 4, 88, "Forte DR2", "1fb20431d950422c614bd4324be07f4fe737946ff614b8d0d636165463054e2f"),
)


def _need_g280_dr_r2() -> tuple[bytes, bytes, Path, Path]:
    parent = samples.sample_parent()
    dat_path = parent / G280_REL_DIR / "GXRCE.DAT"
    fx_path = parent / DR_R2_REL_DIR / "GXRFX.BIN"
    if not dat_path.is_file():
        samples.missing("g280 本地 DAT 不在本机")
    if not fx_path.is_file():
        samples.missing("DR r2 本地测试库不在本机")
    raw, library = dat_path.read_bytes(), fx_path.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == G280_DAT_SHA256, "g280 DAT 摘要已变化"
    assert len(library) == DR_R2_LIB_BYTES, "DR r2 库字节数已变化"
    assert hashlib.sha256(library).hexdigest() == DR_R2_LIB_SHA256, "DR r2 库摘要已变化"
    return raw, library, dat_path, fx_path


def _need_g280_gen2_r1() -> tuple[bytes, bytes, Path, Path]:
    parent = samples.sample_parent()
    dat_path = parent / G280_REL_DIR / "GXRCE.DAT"
    fx_path = parent / GEN2_R1_REL_DIR / "GXRFX.BIN"
    if not dat_path.is_file():
        samples.missing("g280 本地 DAT 不在本机")
    if not fx_path.is_file():
        samples.missing("Gen2 r1 本地测试库不在本机")
    raw, library = dat_path.read_bytes(), fx_path.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == G280_DAT_SHA256, "g280 DAT 摘要已变化"
    assert len(library) == GEN2_R1_LIB_BYTES, "Gen2 r1 库字节数已变化"
    assert hashlib.sha256(library).hexdigest() == GEN2_R1_LIB_SHA256, "Gen2 r1 库摘要已变化"
    return raw, library, dat_path, fx_path


def test_g280_profile_and_engine_binding_keep_r6_bounds_tight() -> None:
    p280, p267 = dc.PROFILES[280], dc.PROFILES[267]
    assert p280.max_file == R7_MAX_BYTES == 393216
    assert p280.max_engine == R7_MAX_BYTES == 393216
    assert p280.max_ram == R7_MAX_BYTES == 393216
    assert p280.xdata is True and p280.library_generation == 178
    assert p280.dat_binding == R7_BINDING
    assert p280.library_binding == R6_BINDING
    assert p280.library_sha256 == (KUBIK_LIB_SHA256, FORTE_LIB_SHA256, DR_R2_LIB_SHA256, GEN2_R1_LIB_SHA256)
    # r6 仍钉死在 98,304 / 114,688，且不放开未登记的新库
    assert p267.max_file == 98304 and p267.max_engine == 98304 and p267.max_ram == dc.MAX_RAM == 114688
    assert p267.dat_binding is None and p267.library_binding is None
    assert p267.library_sha256 == (KUBIK_LIB_SHA256, FORTE_LIB_SHA256)
    assert intake.MAX_DAT_BYTES == R7_MAX_BYTES
    (desc,) = BOUND_ENGINES[280]
    assert desc.engine_sha256 == G280_ENGINE_SHA256
    assert desc.xdata_sha256 == G280_XDATA_SHA256
    assert desc.entry == 111984 and desc.bss_bytes == 15760 and desc.linked_data_end == 127260
    assert desc.relocations == tuple(G280_RELOCATIONS)


def test_g280_dr_r2_decode_compat_import_and_rejects(tmp_path: Path, volumes: Path) -> None:
    raw, dr_lib, _, _ = _need_g280_dr_r2()
    raw267, kubik_lib, _, _ = _need_g267()
    _, forte_lib, _, _ = _need_g267_forte()

    assert dr_lib[84:89].hex() == DR_R2_CATALOG_ID
    assert dc.u32(dr_lib, 36) == 178
    assert CATALOG_GENERATIONS[DR_R2_CATALOG_ID] == 178

    info = intake.inspect_dat(raw, dr_lib)
    assert info.generation == 280 and info.size == 127260 == len(raw) and info.sha256 == G280_DAT_SHA256
    assert info.library_sha256 == DR_R2_LIB_SHA256

    dat = dc.parse(raw, dr_lib)
    assert dat.generation == 280 and dc.pack(dat) == raw and dat.library == dr_lib
    assert dat.relocations == G280_RELOCATIONS
    assert dat.entry == 111984 and dat.bss == 15760 and len(dat.engine) == 121128 and len(dat.xdata) == 5844
    assert (dat.resident_id, dat.abi_id) == R7_BINDING
    assert len(dat.recipes) == 84

    descriptors = tuple(_read_fx_descriptors(dr_lib))
    assert len(descriptors) == 84
    assert descriptors == CATALOG_DESCRIPTORS[DR_R2_CATALOG_ID]
    assert descriptors[:69] == CATALOG_DESCRIPTORS[FORTE_CATALOG_ID]

    for rec, (_unit, mask, _pos, want_name, want_sha) in zip(dat.recipes[-15:], DR_R2_RECORD_SPECS, strict=True):
        assert rec.name == want_name
        assert rec.unit_mask == mask
        assert rec.base == 6
        assert len(rec.entry) == 552
        assert hashlib.sha256(rec.entry).hexdigest() == want_sha

    for index, code in enumerate(("50", "28", "MT")):
        native = tuple(record[4:36].split(b"\0")[0].decode("ascii")[3:] for record in dat.modules[index].records[:4])
        extras = tuple(record.name for record in dat.recipes if record.unit_mask >> index & 1)
        assert CATALOG_NAMES[DR_R2_CATALOG_ID][code] == native + extras
        assert len(CATALOG_NAMES[DR_R2_CATALOG_ID][code]) == 32
        assert CATALOG_NAMES[DR_R2_CATALOG_ID][code][-6:] == ("Forte Chrm", *DR_R2_LOOK_NAMES)

    # 向后兼容：g280 同样解码 forte_lib_r6 (69) 与 KUBIK (66)
    dat_forte = dc.parse(raw, forte_lib)
    assert dat_forte.generation == 280 and len(dat_forte.recipes) == 69 and dc.pack(dat_forte) == raw
    dat_kubik = dc.parse(raw, kubik_lib)
    assert dat_kubik.generation == 280 and len(dat_kubik.recipes) == 66 and dc.pack(dat_kubik) == raw

    home = tmp_path / "home-280-dr-r2"
    store.import_from_dat(raw, home, library=dr_lib)
    cam = CameraData(home)
    for unit_listing in cam.listing():
        recipes = unit_listing["recipes"]
        assert len(recipes) == 32
        assert [r["name"] for r in recipes[-6:]] == ["Forte Chrm", *DR_R2_LOOK_NAMES]

    dat_forte_copy, _ = _stage_bundle(tmp_path, "bundle-280-forte", raw, forte_lib)
    dat_dr_copy, _ = _stage_bundle(tmp_path, "bundle-280-dr-r2", raw, dr_lib)
    with _fresh_client(tmp_path, "file-280-dr-r2", volumes) as file_client:
        r1 = file_client.post("/api/camdata/import-file", json={"path": str(dat_forte_copy)}).json()
        assert r1["imported"] is True and "28mm 27 条" in r1["message"]
        r2 = file_client.post("/api/camdata/import-file", json={"path": str(dat_dr_copy)}).json()
        assert r2["imported"] is True and r2["unchanged"] is False and r2["invalidated"]["render_cache"] is True
        assert "28mm 32 条" in r2["message"]
        r2_dup = file_client.post("/api/camdata/import-file", json={"path": str(dat_dr_copy)}).json()
        assert r2_dup["imported"] is False and r2_dup["unchanged"] is True
    with _fresh_client(tmp_path, "upload-280-dr-r2", volumes) as upload_client:
        resp = upload_client.post("/api/camdata/import-upload", content=raw + dr_lib, headers={"X-GXR-Dat-Bytes": str(len(raw))})
        assert resp.status_code == 200 and resp.json()["imported"] is True and "28mm 32 条" in resp.json()["message"]

    # 安全拒收：篡改 r7 resident_id / abi_id、超过 R7_MAX_RAM、篡改 DR r2、旧 g267 混用 DR r2
    bad_res = bytearray(raw)
    bad_res[80] ^= 0x01
    bad_abi = bytearray(raw)
    bad_abi[212] ^= 0x01
    bad_ram = bytearray(raw)
    struct.pack_into(">I", bad_ram, 116, R7_MAX_BYTES - len(raw) + 4)
    tampered_lib = bytearray(dr_lib)
    tampered_lib[-1] ^= 0x01
    for label, bad_raw, bad_lib in (
        ("g280-bad-resident", reseal(bytes(bad_res)), dr_lib),
        ("g280-bad-abi", reseal(bytes(bad_abi)), dr_lib),
        ("g280-bad-ram", reseal(bytes(bad_ram)), dr_lib),
        ("g280-tampered-dr-r2", raw, bytes(tampered_lib)),
        ("g267-with-dr-r2", raw267, dr_lib),
    ):
        with pytest.raises(intake.IntakeError) as exc_info:
            intake.inspect_dat(bad_raw, bad_lib)
        assert exc_info.value.code == "dat_invalid", label
        require_cli()
        bad_dat_path, bad_fx_path = _stage_bundle(tmp_path, label, bad_raw, bad_lib)
        _assert_parse_matches_python_error(bad_dat_path, bad_raw, bad_fx_path)


def test_g280_dr_r2_cli_wasm_tag_and_field_capture_parity(tmp_path: Path) -> None:
    require_cli()
    raw, dr_lib, _, _ = _need_g280_dr_r2()
    dat_path, fx_path = _stage_bundle(tmp_path, "parity-280-dr-r2", raw, dr_lib)

    expected, entries = _expected_parse_summary(raw, dr_lib)
    code, payload = run_json(
        ["camdata-parse", "--dat", str(dat_path), "--library", str(fx_path), "--out-dir", str(tmp_path / "entries-280-dr-r2")]
    )
    assert error_of(code, payload) is None and payload == expected and len(payload["recipes"]) == 84

    arr = run_npy(["camdata-entries", "--dat", str(dat_path), "--library", str(fx_path)], tmp_path / "entries-280-dr-r2.npy")
    expected_arr = np.frombuffer(b"".join(entries[(u, s)] for u in range(3) for s in store.SLOTS), dtype=np.uint8).reshape(24, 552)
    assert np.array_equal(arr, expected_arr)

    dat = dc.parse(raw, dr_lib)
    assert dat.kv2_block is not None
    expected_menu = knob_table.read(dat.kv2_block, py_menu.load(), mount_knobs_from_50mm=dc.PROFILES[280].mount_knobs_from_50mm)
    mcode, mpayload = run_json(["camdata-menu", "--dat", str(dat_path), "--library", str(fx_path)])
    assert error_of(mcode, mpayload) is None and mpayload == expected_menu

    wasm_dir = tmp_path / "wasm-280-dr-r2"
    wasm_dir.mkdir()
    proc = run_area("camdata", [dat_path], wasm_dir)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    descriptors = _read_fx_descriptors(dr_lib)
    for unit, _mask, pos, want_name, _sha in DR_R2_RECORD_SPECS:
        hit = resolve_descriptors(descriptors, unit, pos)
        assert hit is not None and hit.name == want_name and hit.effect == pos - 4
        assert recipe_name(DR_R2_CATALOG_ID, unit, pos) == want_name

    home = tmp_path / "home-280-dr-r2-tags"
    store.import_from_dat(raw, home, library=dr_lib)
    cam = CameraData(home)
    tag_cases = [
        ("dr_28_forte_chrm", f"GXR1 {DR_R2_CATALOG_ID} 28 72 A99999999-", "Forte Chrm", 0),
        ("dr_50_forte_dr1", f"GXR1 {DR_R2_CATALOG_ID} 50 74 A99999999-", "Forte DR1", 0),
        ("dr_28_forte_dr1_c1", f"GXR1 {DR_R2_CATALOG_ID} 28 75 AA9999999-", "Forte DR1", 1),
        ("dr_mt_forte_dr1", f"GXR1 {DR_R2_CATALOG_ID} MT 76 A99999999-", "Forte DR1", 0),
        ("dr_28_fcn_dr1", f"GXR1 {DR_R2_CATALOG_ID} 28 78 A99999999-", "F-CN DR1", 0),
        ("dr_50_grneg_dr1", f"GXR1 {DR_R2_CATALOG_ID} 50 80 A99999999-", "2 GRNeg DR1", 0),
        ("dr_mt_std_dr1", f"GXR1 {DR_R2_CATALOG_ID} MT 85 A99999999-", "4 Std DR1", 0),
        ("dr_50_forte_dr2", f"GXR1 {DR_R2_CATALOG_ID} 50 86 A99999999-", "Forte DR2", 0),
        ("dr_mt_forte_dr2", f"GXR1 {DR_R2_CATALOG_ID} MT 88 A99999999-", "Forte DR2", 0),
        ("dr_cross_50_75", f"GXR1 {DR_R2_CATALOG_ID} 50 75 A99999999-", None, None),
        ("dr_oob_50_89", f"GXR1 {DR_R2_CATALOG_ID} 50 89 A99999999-", None, None),
    ]
    wasm_outputs = _run_wasm_cases(tmp_path, [{"tag": t, "dat": str(dat_path), "library": str(fx_path)} for _, t, _, _ in tag_cases])
    for (label, tag_text, want_name, want_contrast), wasm_raw in zip(tag_cases, wasm_outputs, strict=True):
        parsed = parse_recipe_tag(tag_text)
        assert parsed is not None, label
        sel = recorded_recipe(parsed, cam)
        if want_name is None:
            assert recipe_payload(parsed)["name"] is None and sel is None, label
        else:
            assert recipe_payload(parsed)["catalogued"] is True and recipe_tag_payload(parsed, cam)["name"] == want_name, label
            assert sel is not None and sel.kind == "record" and sel.levels_dict()["contrast"] == want_contrast, label
            resolved = cam.resolve(sel)
            assert len(resolved.entry) == 552, label
            if want_contrast != 0:
                assert resolved.entry != cam.resolve(replace(sel, levels=())).entry, label
        desk = _desktop_expected(tag_text, cam)
        same_redacted(_cli_actual(tag_text, dat_path, fx_path), desk, f"{label} cli vs desktop")
        same_redacted(_normalize_wasm(wasm_raw), desk, f"{label} wasm vs desktop")

    # 真机实拍样例：R8053111 (Forte Chrm, 28 72)、R8053112/R8053113 (Forte DR1, 28 75)
    card = samples.sample_parent() / "captures/g280-field-20261217/card"
    if card.is_dir():
        for stem, want_pos, want_name in (
            ("R8053111", 72, "Forte Chrm"),
            ("R8053112", 75, "Forte DR1"),
            ("R8053113", 75, "Forte DR1"),
        ):
            jpg = card / f"{stem}.JPG"
            if not jpg.is_file():
                continue
            cp = Image.open(jpg).getexif().get(33432)
            parsed = parse_recipe_tag(cp)
            assert parsed is not None and parsed["catalog_identity"] == DR_R2_CATALOG_ID
            assert parsed["unit"] == "28" and parsed["position"] == want_pos
            assert recipe_payload(parsed)["name"] == want_name
            sel = recorded_recipe(parsed, cam)
            assert sel is not None and sel.kind == "record" and len(cam.resolve(sel).entry) == 552
            desk = _desktop_expected(cp, cam)
            same_redacted(_cli_actual(cp, dat_path, fx_path), desk, f"{stem} cli vs desktop")


def test_g280_gen2_r1_decode_coexistence_import_rejects_and_parity(tmp_path: Path, volumes: Path) -> None:
    """Gen2 全量校准库 b3f1ae9a05（81 描述符 / 每单元 31 款）与 DR r2 共存解码、导入切换、拒收与三端对拍。"""
    require_cli()
    raw, gen2_lib, _, _ = _need_g280_gen2_r1()
    _, dr_lib, _, _ = _need_g280_dr_r2()
    raw267, _, _, _ = _need_g267()

    assert gen2_lib[84:89].hex() == GEN2_R1_CATALOG_ID
    assert dc.u32(gen2_lib, 36) == 178
    assert CATALOG_GENERATIONS[GEN2_R1_CATALOG_ID] == 178

    info = intake.inspect_dat(raw, gen2_lib)
    assert info.generation == 280 and info.size == len(raw) and info.sha256 == G280_DAT_SHA256
    assert info.library_sha256 == GEN2_R1_LIB_SHA256

    dat = dc.parse(raw, gen2_lib)
    assert dat.generation == 280 and dc.pack(dat) == raw and dat.library == gen2_lib
    assert len(dat.recipes) == 81

    descriptors = tuple(_read_fx_descriptors(gen2_lib))
    assert len(descriptors) == 81
    assert descriptors == CATALOG_DESCRIPTORS[GEN2_R1_CATALOG_ID]

    for unit, mask, pos, want_name, want_slot, want_sha in GEN2_R1_SPOT_SPECS:
        rec = dat.recipes[pos - 5]
        assert rec.name == want_name and rec.unit_mask == mask and rec.base == want_slot
        assert len(rec.entry) == 552 and hashlib.sha256(rec.entry).hexdigest() == want_sha
        hit = resolve_descriptors(descriptors, unit, pos)
        assert hit is not None and hit.name == want_name and hit.effect == pos - 4
        assert recipe_name(GEN2_R1_CATALOG_ID, unit, pos) == want_name

    for index, code in enumerate(("50", "28", "MT")):
        native = tuple(record[4:36].split(b"\0")[0].decode("ascii")[3:] for record in dat.modules[index].records[:4])
        extras = tuple(record.name for record in dat.recipes if record.unit_mask >> index & 1)
        assert CATALOG_NAMES[GEN2_R1_CATALOG_ID][code] == native + extras
        assert len(CATALOG_NAMES[GEN2_R1_CATALOG_ID][code]) == 31
        assert CATALOG_NAMES[GEN2_R1_CATALOG_ID][code][11] == "Leica Spctra"
        assert "HNCS LowSat" not in CATALOG_NAMES[GEN2_R1_CATALOG_ID][code]
        assert "K-PACIFIC" not in CATALOG_NAMES[GEN2_R1_CATALOG_ID][code]

    # DR r2 与 Gen2 r1 切换导入并触发渲染缓存失效，各自独立识别
    dat_dr_copy, _ = _stage_bundle(tmp_path, "bundle-280-dr-switch", raw, dr_lib)
    dat_gen2_copy, _ = _stage_bundle(tmp_path, "bundle-280-gen2-switch", raw, gen2_lib)
    with _fresh_client(tmp_path, "file-280-gen2", volumes) as file_client:
        r1 = file_client.post("/api/camdata/import-file", json={"path": str(dat_dr_copy)}).json()
        assert r1["imported"] is True and "28mm 32 条" in r1["message"]
        r2 = file_client.post("/api/camdata/import-file", json={"path": str(dat_gen2_copy)}).json()
        assert r2["imported"] is True and r2["unchanged"] is False and r2["invalidated"]["render_cache"] is True
        assert "28mm 31 条" in r2["message"]
        r2_dup = file_client.post("/api/camdata/import-file", json={"path": str(dat_gen2_copy)}).json()
        assert r2_dup["imported"] is False and r2_dup["unchanged"] is True

    with _fresh_client(tmp_path, "upload-280-gen2", volumes) as upload_client:
        resp = upload_client.post("/api/camdata/import-upload", content=raw + gen2_lib, headers={"X-GXR-Dat-Bytes": str(len(raw))})
        assert resp.status_code == 200 and resp.json()["imported"] is True and "28mm 31 条" in resp.json()["message"]

    # 安全拒收：篡改 Gen2 r1 或旧 g267 混用 Gen2 r1
    tampered = bytearray(gen2_lib)
    tampered[-1] ^= 0x01
    for label, bad_raw, bad_lib in (
        ("g280-tampered-gen2-r1", raw, bytes(tampered)),
        ("g267-with-gen2-r1", raw267, gen2_lib),
    ):
        with pytest.raises(intake.IntakeError) as exc_info:
            intake.inspect_dat(bad_raw, bad_lib)
        assert exc_info.value.code == "dat_invalid", label
        bad_dat_path, bad_fx_path = _stage_bundle(tmp_path, label, bad_raw, bad_lib)
        _assert_parse_matches_python_error(bad_dat_path, bad_raw, bad_fx_path)

    # CLI / WASM / Desktop 全量解析与标签三端对拍（含跨库不串旧号验证）
    dat_path, fx_path = _stage_bundle(tmp_path, "parity-280-gen2-r1", raw, gen2_lib)
    expected, entries = _expected_parse_summary(raw, gen2_lib)
    code, payload = run_json(
        ["camdata-parse", "--dat", str(dat_path), "--library", str(fx_path), "--out-dir", str(tmp_path / "entries-280-gen2-r1")]
    )
    assert error_of(code, payload) is None and payload == expected and len(payload["recipes"]) == 81

    arr = run_npy(["camdata-entries", "--dat", str(dat_path), "--library", str(fx_path)], tmp_path / "entries-280-gen2-r1.npy")
    expected_arr = np.frombuffer(b"".join(entries[(u, s)] for u in range(3) for s in store.SLOTS), dtype=np.uint8).reshape(24, 552)
    assert np.array_equal(arr, expected_arr)

    wasm_dir = tmp_path / "wasm-280-gen2-r1"
    wasm_dir.mkdir()
    proc = run_area("camdata", [dat_path], wasm_dir)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    home = tmp_path / "home-280-gen2-tags"
    store.import_from_dat(raw, home, library=gen2_lib)
    cam = CameraData(home)
    tag_cases = [
        ("gen2_50_spctra", f"GXR1 {GEN2_R1_CATALOG_ID} 50 26 A99999999-", "Leica Spctra", 0),
        ("gen2_28_spctra_c1", f"GXR1 {GEN2_R1_CATALOG_ID} 28 27 AA9999999-", "Leica Spctra", 1),
        ("gen2_mt_spctra", f"GXR1 {GEN2_R1_CATALOG_ID} MT 28 A99999999-", "Leica Spctra", 0),
        ("gen2_50_k64", f"GXR1 {GEN2_R1_CATALOG_ID} 50 29 A99999999-", "K64", 0),
        ("gen2_28_forte_chrm", f"GXR1 {GEN2_R1_CATALOG_ID} 28 69 A99999999-", "Forte Chrm", 0),
        ("gen2_50_forte_dr1", f"GXR1 {GEN2_R1_CATALOG_ID} 50 71 A99999999-", "Forte DR1", 0),
        ("gen2_28_forte_dr1", f"GXR1 {GEN2_R1_CATALOG_ID} 28 72 A99999999-", "Forte DR1", 0),
        ("gen2_mt_forte_dr2", f"GXR1 {GEN2_R1_CATALOG_ID} MT 85 A99999999-", "Forte DR2", 0),
        ("gen2_cross_50_27", f"GXR1 {GEN2_R1_CATALOG_ID} 50 27 A99999999-", None, None),
        ("gen2_oob_50_86", f"GXR1 {GEN2_R1_CATALOG_ID} 50 86 A99999999-", None, None),
        # 旧 DR r2 标签（含原生 01 与移位 75）面对已导入 Gen2 库必须报目录缺失，绝不按同名借用新参数
        ("dr_tag_against_gen2_lib", f"GXR1 {DR_R2_CATALOG_ID} 28 75 A99999999-", "Forte DR1", "missing"),
        ("dr_native01_against_gen2_lib", f"GXR1 {DR_R2_CATALOG_ID} 28 01 A99999999-", "GRPos", "missing"),
    ]
    wasm_outputs = _run_wasm_cases(tmp_path, [{"tag": t, "dat": str(dat_path), "library": str(fx_path)} for _, t, _, _ in tag_cases])
    for (label, tag_text, want_name, want_contrast), wasm_raw in zip(tag_cases, wasm_outputs, strict=True):
        parsed = parse_recipe_tag(tag_text)
        assert parsed is not None, label
        if want_contrast == "missing":
            # 信息面板仍按旧目录解出名称，但预测绑定必须报 camera_recipe_catalog_missing
            assert recipe_payload(parsed)["name"] == want_name, label
            assert recipe_tag_payload(parsed, cam)["name"] == want_name, label
            with pytest.raises(EditError) as exc_info:
                recorded_recipe(parsed, cam)
            assert exc_info.value.code == "camera_recipe_catalog_missing", label
        elif want_contrast is None:
            assert recipe_payload(parsed)["name"] is None and recorded_recipe(parsed, cam) is None, label
        else:
            sel = recorded_recipe(parsed, cam)
            assert recipe_payload(parsed)["catalogued"] is True and recipe_tag_payload(parsed, cam)["name"] == want_name, label
            assert sel is not None and sel.kind == "record" and sel.levels_dict()["contrast"] == want_contrast, label
            resolved = cam.resolve(sel)
            assert len(resolved.entry) == 552, label
            if want_contrast != 0:
                assert resolved.entry != cam.resolve(replace(sel, levels=())).entry, label
        desk = _desktop_expected(tag_text, cam)
        same_redacted(_cli_actual(tag_text, dat_path, fx_path), desk, f"{label} cli vs desktop")
        same_redacted(_normalize_wasm(wasm_raw), desk, f"{label} wasm vs desktop")

    # 反向隔离：导入 DR r2 库时，Gen2 标签（Leica Spctra、Forte DR1、原生 01）同样报 camera_recipe_catalog_missing
    dr_home = tmp_path / "home-280-dr-vs-gen2-tags"
    store.import_from_dat(raw, dr_home, library=dr_lib)
    dr_cam = CameraData(dr_home)
    dr_dat_path, dr_fx_path = _stage_bundle(tmp_path, "parity-280-dr-vs-gen2", raw, dr_lib)
    reverse_tags = [
        ("gen2_spctra_against_dr_lib", f"GXR1 {GEN2_R1_CATALOG_ID} 28 27 A99999999-", "Leica Spctra"),
        ("gen2_dr1_against_dr_lib", f"GXR1 {GEN2_R1_CATALOG_ID} 28 72 A99999999-", "Forte DR1"),
        ("gen2_native01_against_dr_lib", f"GXR1 {GEN2_R1_CATALOG_ID} 28 01 A99999999-", "GRPos"),
    ]
    rev_wasm = _run_wasm_cases(tmp_path, [{"tag": t, "dat": str(dr_dat_path), "library": str(dr_fx_path)} for _, t, _ in reverse_tags])
    for (label, tag_text, want_name), wasm_raw in zip(reverse_tags, rev_wasm, strict=True):
        parsed = parse_recipe_tag(tag_text)
        assert parsed is not None and recipe_payload(parsed)["name"] == want_name, label
        desk = _desktop_expected(tag_text, dr_cam)
        assert desk[0] is False and desk[1]["error"]["kind"] == "camera_recipe_catalog_missing", label
        same_redacted(_cli_actual(tag_text, dr_dat_path, dr_fx_path), desk, f"{label} cli vs desktop")
        same_redacted(_normalize_wasm(wasm_raw), desk, f"{label} wasm vs desktop")
