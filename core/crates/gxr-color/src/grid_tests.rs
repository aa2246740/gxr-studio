//! The gain-grid key and grid reuse (unit tone-knob-fast).
//!
//! - Synthetic: a reused grid gives the same table, and every field of the key matters.
//! - Real DATs (`GXR_STUDIO_TEST_PARENT`, read only): for every recipe and every level of each
//!   of its knobs, two bakes have the same gain-grid bytes exactly when their keys agree, and a
//!   bake that reuses the grid gives the whole table byte for byte. From that, the knobs whose
//!   levels never change the key: 对比度, 高光, 阴影, 褪色, 色温, 色调, 分离色调, 黑白滤镜
//!   (not 强度 or 饱和度).

use std::collections::{BTreeMap, BTreeSet};

use super::{HEAD_FLOATS, STEP, bake_bytes, bake_chroma, bake_table_keyed, grid_inputs, grid_key};
use crate::api::{Baked, bake_reusing, bake_with_params};
use crate::calib::unit_model;
use crate::json_in::{Value, parse};
use crate::npz;
use crate::resolve::DatCatalog;

/// The public default calibration pack (fitted parameters only), the phone's default.
const CALIB_ZIP: &[u8] = include_bytes!("../../../../mobile/public/calib/gxr-default-calib.zip");

/// What the real-DAT test proves: these knobs never change the gain-grid key. They write only
/// curve bytes (contrast, highlight, shadow, fade, split) or the entry's own matrix row
/// (warmth, tint, filter, split with tone method 1); the grid reads the factory's lookup row.
/// `amount` and `saturation` rewrite the sector words and do change it.
const TONE_ONLY: [&str; 8] = [
    "contrast",
    "fade",
    "filter",
    "highlight",
    "shadow",
    "split",
    "tint",
    "warmth",
];

fn pack(unit: &str, iso: i64) -> (Vec<u8>, Vec<u8>) {
    let zip = npz::load(CALIB_ZIP).expect("default calibration zip");
    let ctx = zip.read(&format!("ctx_{unit}_{iso}.npz")).expect("ctx");
    let ring = zip.read(&format!("ring_{unit}_{iso}.json")).expect("ring");
    (ctx, ring)
}

fn params(step: f64) -> Vec<u8> {
    format!("{{\"step\": {step:?}}}").into_bytes()
}

/// A made-up 04 entry: rising knots and curve, symmetric sector words, the BT.601 matrix.
fn synthetic_entry() -> Vec<u8> {
    let mut e = vec![0u8; 552];
    e[0] = 4;
    for i in 0..31u16 {
        let at = 20 + 2 * usize::from(i);
        e[at..at + 2].copy_from_slice(&(128 * (i + 1)).to_be_bytes());
    }
    for j in 0..33usize {
        e[82 + j] = u8::try_from(j * 255 / 32).unwrap();
    }
    for s in 0..24u8 {
        let (a, b) = (40 + s, 5 + s % 7);
        let at = 115 + 4 * usize::from(s);
        e[at..at + 4].copy_from_slice(&[a, b, b ^ 0x80, a]);
    }
    let coef: [i32; 9] = [306, 601, 117, -173, -339, 512, 512, -429, -83];
    let mut words: Vec<u16> = coef
        .iter()
        .map(|&c| {
            let m = u16::try_from(c.unsigned_abs()).unwrap();
            if c < 0 { m | 0x800 } else { m }
        })
        .collect();
    words.extend([0, 128, 128, 0, 0]);
    for (i, w) in words.iter().enumerate() {
        e[216 + 2 * i..218 + 2 * i].copy_from_slice(&w.to_be_bytes());
    }
    e
}

fn bake(entry: &[u8], stock: &[u8], ctx: &[u8], ring: &[u8], step: f64) -> Baked {
    bake_reusing(entry, stock, None, ctx, ring, &params(step), None).expect("bake")
}

#[test]
fn reused_grid_is_taken_and_gives_the_same_table() {
    let (ctx, ring) = pack("jlaunch", 200);
    let stock = synthetic_entry();
    let first = bake(&stock, &stock, &ctx, &ring, 6.0);
    assert!(!first.reused);
    assert_eq!(
        bake_with_params(&stock, &stock, None, &ctx, &ring, &params(6.0)).unwrap(),
        (first.bytes.clone(), first.meta.clone())
    );
    let prior = Some((first.grid_key.as_str(), first.bytes.as_slice()));

    // A tone curve byte: same key, the grid is copied, the table is a full bake's.
    let mut tone = stock.clone();
    tone[82 + 10] += 3;
    let full = bake(&tone, &stock, &ctx, &ring, 6.0);
    let again = bake_reusing(&tone, &stock, None, &ctx, &ring, &params(6.0), prior).unwrap();
    assert!(again.reused, "the reused-grid path must be taken");
    assert_eq!(again.grid_key, first.grid_key);
    assert_eq!(
        again,
        Baked {
            reused: true,
            ..full.clone()
        }
    );
    assert_ne!(
        again.bytes, first.bytes,
        "the tone change shows in the table"
    );

    // A sector word: another key, the grid is computed.
    let mut colour = stock.clone();
    colour[115 + 12] += 1;
    colour[115 + 15] += 1;
    let full = bake(&colour, &stock, &ctx, &ring, 6.0);
    let again = bake_reusing(&colour, &stock, None, &ctx, &ring, &params(6.0), prior).unwrap();
    assert!(!again.reused);
    assert_ne!(again.grid_key, first.grid_key);
    assert_eq!(again, full);
    assert_ne!(
        full.bytes[HEAD_FLOATS * 4..],
        first.bytes[HEAD_FLOATS * 4..]
    );

    // A wrong key or a table of the wrong size is never used.
    let wrong = Some(("0".repeat(64)).as_str().to_owned());
    let made = bake_reusing(
        &tone,
        &stock,
        None,
        &ctx,
        &ring,
        &params(6.0),
        wrong.as_deref().zip(Some(first.bytes.as_slice())),
    )
    .unwrap();
    assert!(!made.reused);
    let short = &first.bytes[..first.bytes.len() - 8];
    let made = bake_reusing(
        &tone,
        &stock,
        None,
        &ctx,
        &ring,
        &params(6.0),
        Some((first.grid_key.as_str(), short)),
    )
    .unwrap();
    assert!(!made.reused);
    assert_eq!(made.bytes, bake(&tone, &stock, &ctx, &ring, 6.0).bytes);
}

#[test]
fn every_grid_input_is_in_the_key() {
    let (ctx, ring) = pack("jlaunch", 200);
    let stock = synthetic_entry();
    let model = unit_model(&stock, &ctx, &ring).unwrap();
    let key = |entry: &[u8], step: f64, src: [&[u8]; 3]| {
        grid_key(src, &grid_inputs(&model, entry, step).unwrap())
    };
    let base = key(&stock, STEP, [&stock, &ctx, &ring]);
    let mut seen = BTreeSet::from([base.clone()]);
    let mut differs = |k: String| assert!(seen.insert(k), "a grid input is missing from the key");
    let mut kind = stock.clone();
    kind[0] = 3;
    differs(key(&kind, STEP, [&stock, &ctx, &ring]));
    let mut sector = stock.clone();
    sector[210] += 1;
    differs(key(&sector, STEP, [&stock, &ctx, &ring]));
    differs(key(&stock, 0.75, [&stock, &ctx, &ring]));
    let mut ctx2 = ctx.clone();
    let mid = ctx2.len() / 2;
    ctx2[mid] ^= 1;
    differs(key(&stock, STEP, [&stock, &ctx2, &ring]));
    differs(key(&stock, STEP, [&stock, &ctx, &ring[..ring.len() - 1]]));
    let mut factory = stock.clone();
    factory[230] ^= 1;
    let other = unit_model(&factory, &ctx, &ring).unwrap();
    differs(grid_key(
        [&factory, &ctx, &ring],
        &grid_inputs(&other, &stock, STEP).unwrap(),
    ));
    // Bytes the grid does not read leave the key alone.
    let mut tone = stock.clone();
    for at in [1usize, 20, 82, 114, 211, 216, 243, 346, 379, 412, 518, 551] {
        tone[at] ^= 0x5a;
    }
    assert_eq!(key(&tone, STEP, [&stock, &ctx, &ring]), base);
}

// ------------------------------------------------------------------------------- real DATs

/// `(label, DAT, GXRFX.BIN)` under the test parent: the newest card firmware by default (the
/// owner follows only the newest firmware); every known DAT with `GXR_COLOR_DAT_SWEEP=1`.
fn real_dats(parent: &std::path::Path) -> Vec<(String, Vec<u8>, Option<Vec<u8>>)> {
    let sweep = std::env::var("GXR_COLOR_DAT_SWEEP").as_deref() == Ok("1");
    let kubik = "firmware/package_v310b_kubik_lib_r6/local/test-REVIEW_PENDING/GXRFX.BIN";
    let mut list: Vec<(&str, String, Option<String>)> = vec![(
        "g267",
        "firmware/package_v310b_clut_static_r1/local/test267-REVIEW_PENDING/GXRCE.DAT".into(),
        Some(kubik.into()),
    )];
    if sweep {
        list.push((
            "g250",
            "firmware/package_v310b_hf10_r1/local/daily250-REVIEW_PENDING/GXRCE.DAT".into(),
            Some("firmware/package_v310b_hf10_r1/local/daily250-REVIEW_PENDING/GXRFX.BIN".into()),
        ));
        for (label, rel) in [
            ("g127", "firmware/package_v36_g127/local/SD_ROOT"),
            ("g129", "firmware/package_v36_g129/local/SD_ROOT"),
            ("g131", "firmware/package_v36_g131/local/SD_ROOT"),
            ("g135", "firmware/package_v37_g135/local/SD_ROOT"),
            ("g137", "firmware/package_v38_g137/local/SD_ROOT"),
            ("g138", "firmware/package_v38_g138/SD_ROOT"),
            ("g150", "firmware/package_v38_g150/local/SD_ROOT"),
            ("g152", "firmware/package_v38_g152/local/SD_ROOT"),
            ("g153", "firmware/package_v39_g153/local/SD_ROOT"),
            ("g154", "firmware/package_v39_g154/local/SD_ROOT"),
            ("g155", "firmware/package_v310_g155"),
            ("g156", "firmware/package_v310_g156"),
            ("g158", "firmware/package_v310_g158/local/SD_ROOT"),
        ] {
            list.push((label, format!("{rel}/GXRCE.DAT"), None));
        }
        for (label, rel) in [
            ("g178", "research/build_g178_r1/local/model"),
            ("g181", "firmware/package_v310b_g181/local/g181-daily"),
            ("g182", "firmware/package_v310b_g182/local/g182-daily-r2"),
        ] {
            list.push((
                label,
                format!("{rel}/GXRCE.DAT"),
                Some(format!("{rel}/GXRFX.BIN")),
            ));
        }
        list.push((
            "g266",
            "firmware/package_v310b_tweak_store_r4/local/test266-REVIEW_PENDING/GXRCE.DAT".into(),
            Some(kubik.into()),
        ));
    }
    let mut out = Vec::new();
    for (label, dat, lib) in list {
        let Ok(raw) = std::fs::read(parent.join(&dat)) else {
            continue;
        };
        let library = match lib {
            Some(rel) => match std::fs::read(parent.join(rel)) {
                Ok(b) => Some(b),
                Err(_) => continue,
            },
            None => None,
        };
        out.push((label.to_string(), raw, library));
    }
    out
}

fn text_of(v: &Value) -> String {
    match v {
        Value::Str(s) => s.clone(),
        other => panic!("not a string: {other:?}"),
    }
}

fn json_str(s: &str) -> String {
    let mut out = String::from("\"");
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if u32::from(c) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// One recipe card as the phone builds it from the listing (`mobile/src/lib/recipes.ts`).
struct Card {
    kind: String,
    slot: i64,
    id: Option<String>,
    controls: Vec<(String, i64, Vec<i64>)>,
}

impl Card {
    /// `selection(card, unit, levels)`: every knob at its default, `knob` at `level`.
    fn selection(&self, unit: &str, knob: Option<(&str, i64)>) -> String {
        let levels: Vec<String> = self
            .controls
            .iter()
            .map(|(name, default, _)| {
                let v = match knob {
                    Some((k, level)) if k == name => level,
                    _ => *default,
                };
                format!("{}: {v}", json_str(name))
            })
            .collect();
        let id = self
            .id
            .as_ref()
            .map(|id| format!(", \"id\": {}", json_str(id)))
            .unwrap_or_default();
        format!(
            "{{\"kind\": {}, \"unit\": {}, \"slot\": {}, \"levels\": {{{}}}{id}}}",
            json_str(&self.kind),
            json_str(unit),
            self.slot,
            levels.join(", ")
        )
    }
}

fn cards_of(unit: &Value) -> Vec<Card> {
    let mut out = Vec::new();
    for (list, default_kind) in [("recipes", "builtin"), ("looks", ""), ("users", "")] {
        let Some(Value::Array(items)) = unit.get(list) else {
            continue;
        };
        for item in items {
            let kind = item.get("kind").map_or(default_kind.to_string(), text_of);
            let id = if kind == "builtin" {
                None
            } else {
                item.get("id").map(text_of)
            };
            let Some(Value::Array(controls)) = item.get("controls") else {
                continue;
            };
            let controls: Vec<(String, i64, Vec<i64>)> = controls
                .iter()
                .map(|c| {
                    let levels = match c.get("levels") {
                        Some(Value::Array(v)) => v.iter().filter_map(Value::as_int).collect(),
                        _ => Vec::new(),
                    };
                    (
                        text_of(c.get("name").unwrap()),
                        c.get("default").and_then(Value::as_int).unwrap(),
                        levels,
                    )
                })
                .collect();
            if controls.is_empty() {
                continue;
            }
            out.push(Card {
                kind,
                slot: item.get("slot").and_then(Value::as_int).unwrap(),
                id,
                controls,
            });
        }
    }
    out
}

/// The sweep's step. Every step runs the same code (`step` is a parameter and part of the
/// key). A debug build (`make core-test`) sweeps at a coarse step to stay within a minute or
/// two; `cargo test --release` sweeps at 6 (47 x 47 cells). The phone's own step (0.375) is
/// checked through `bake_reusing` below.
const SWEEP_STEP: f64 = if cfg!(debug_assertions) { 24.0 } else { 6.0 };

#[derive(Default)]
struct Tally {
    variants: usize,
    baked: usize,
    reused: usize,
    /// Per knob: some level gave another key than the recipe's defaults.
    moved: BTreeMap<String, bool>,
}

/// One unit of one DAT: its catalog, stock 04 entry, and calibration.
struct Unit<'a> {
    label: &'a str,
    name: String,
    catalog: &'a DatCatalog,
    stock: &'a [u8],
    ctx: Vec<u8>,
    ring: Vec<u8>,
}

impl Unit<'_> {
    /// `color_resolve`: the entry for `card` with `knob` at `level`.
    fn entry(&self, card: &Card, knob: Option<(&str, i64)>) -> Vec<u8> {
        let sel = card.selection(&self.name, knob);
        let json = crate::resolve::parse_py_json(sel.as_bytes()).unwrap();
        let sel = crate::resolve::parse_recipe(Some(&json)).unwrap().unwrap();
        let got = self
            .catalog
            .resolve(&sel)
            .unwrap_or_else(|e| panic!("{} {}: {}", self.label, self.name, e.to_json()));
        got.entry.to_vec()
    }

    fn source(&self) -> [&[u8]; 3] {
        [self.stock, &self.ctx, &self.ring]
    }
}

/// `bake_reusing` on a prebuilt model: the table bytes, the grid key, and whether it reused.
fn bake_on(
    model: &crate::model::UnitModel,
    unit: &Unit<'_>,
    entry: &[u8],
    step: f64,
    prior: Option<(&str, &[u8])>,
) -> (Vec<u8>, String, bool) {
    let (bytes, _, key, reused) =
        bake_table_keyed(model, entry, step, unit.source(), prior).unwrap();
    (bytes, key, reused)
}

fn sweep_unit(unit: &Unit<'_>, cards: &[Card], tally: &mut Tally) {
    let model = unit_model(unit.stock, &unit.ctx, &unit.ring).unwrap();
    let (label, name) = (unit.label, unit.name.as_str());
    // key -> sha256 of the grid bytes, and back: equal keys exactly when equal grids.
    let mut grid_of: BTreeMap<String, String> = BTreeMap::new();
    let mut key_of: BTreeMap<String, String> = BTreeMap::new();
    let mut check = |bytes: &[u8], key: &str| {
        let grid = gxr_raw::sha256::sha256_hex(&bytes[HEAD_FLOATS * 4..]);
        let g = grid_of.entry(key.to_string()).or_insert(grid.clone());
        assert_eq!(*g, grid, "{label} {name}: one key, two grids");
        let k = key_of.entry(grid).or_insert(key.to_string());
        assert_eq!(*k, key, "{label} {name}: one grid, two keys");
    };
    let mut done: BTreeMap<Vec<u8>, String> = BTreeMap::new();
    for card in cards {
        let base_entry = unit.entry(card, None);
        let (base, base_key, _) = bake_on(&model, unit, &base_entry, SWEEP_STEP, None);
        check(&base, &base_key);
        for (knob, _, levels) in &card.controls {
            for &level in levels {
                tally.variants += 1;
                let entry = unit.entry(card, Some((knob, level)));
                let key = match done.get(&entry) {
                    // The same entry again: same bytes in, same bytes out.
                    Some(key) => key.clone(),
                    None => {
                        let (full, key, _) = bake_on(&model, unit, &entry, SWEEP_STEP, None);
                        check(&full, &key);
                        let prior = Some((base_key.as_str(), base.as_slice()));
                        let (again, again_key, reused) =
                            bake_on(&model, unit, &entry, SWEEP_STEP, prior);
                        assert_eq!(again_key, key);
                        assert_eq!(reused, key == base_key);
                        assert!(
                            again == full,
                            "{label} {name} {knob}={level}: reused table differs"
                        );
                        tally.baked += 1;
                        tally.reused += usize::from(reused);
                        done.insert(entry, key.clone());
                        key
                    }
                };
                *tally.moved.entry(knob.clone()).or_default() |= key != base_key;
            }
        }
    }
}

/// At the phone's step, through the API the worker calls (`bake_reusing`): one tone knob of
/// the first recipe at its far level, from the default level's table. The reused table equals
/// `bake_chroma`'s, the bake the export path makes.
fn phone_step(unit: &Unit<'_>, card: &Card) {
    let Some((knob, _, levels)) = card
        .controls
        .iter()
        .find(|(n, _, l)| TONE_ONLY.contains(&n.as_str()) && l.len() > 1)
    else {
        panic!(
            "{} {}: the first recipe has no tone knob",
            unit.label, unit.name
        );
    };
    let step = params(STEP);
    let base_entry = unit.entry(card, None);
    let base = bake_reusing(
        &base_entry,
        unit.stock,
        None,
        &unit.ctx,
        &unit.ring,
        &step,
        None,
    )
    .unwrap();
    let level = *levels.last().unwrap();
    let entry = unit.entry(card, Some((knob, level)));
    let prior = Some((base.grid_key.as_str(), base.bytes.as_slice()));
    let again = bake_reusing(
        &entry, unit.stock, None, &unit.ctx, &unit.ring, &step, prior,
    )
    .unwrap();
    assert!(
        again.reused,
        "{} {knob}={level} at the phone step",
        unit.name
    );
    let model = unit_model(unit.stock, &unit.ctx, &unit.ring).unwrap();
    let full = bake_bytes(&bake_chroma(&model, &entry, STEP).unwrap());
    assert!(
        again.bytes == full,
        "{} {knob}={level} at the phone step",
        unit.name
    );
    assert!(again.bytes != base.bytes);
}

#[test]
fn tone_knobs_keep_the_grid_on_real_dats() {
    let required = ["GXR_REQUIRE_CORE", "GXR_REQUIRE_SAMPLES"]
        .iter()
        .any(|k| std::env::var(k).as_deref() == Ok("1"));
    let Some(parent) = std::env::var_os("GXR_STUDIO_TEST_PARENT") else {
        assert!(!required, "GXR_STUDIO_TEST_PARENT is not set");
        eprintln!("skip: GXR_STUDIO_TEST_PARENT is not set");
        return;
    };
    let dats = real_dats(std::path::Path::new(&parent));
    if dats.is_empty() {
        assert!(!required, "no real DAT under GXR_STUDIO_TEST_PARENT");
        eprintln!("skip: no real DAT under GXR_STUDIO_TEST_PARENT");
        return;
    }
    let sweep = std::env::var("GXR_COLOR_DAT_SWEEP").as_deref() == Ok("1");
    let mut tally = Tally::default();
    for (label, raw, library) in &dats {
        let library = library.as_deref();
        let (_, entries) = gxr_camdata::entries_from_dat(raw, library).expect("DAT");
        let catalog = DatCatalog::from_bytes(raw, library).expect("DAT");
        let listing = parse(catalog.listing_json().unwrap().render().as_bytes()).unwrap();
        let Some(Value::Array(units)) = listing.get("units") else {
            panic!("{label}: no units");
        };
        // One thread per unit (three).
        let tallies: Vec<Tally> = std::thread::scope(|scope| {
            let jobs: Vec<_> = units
                .iter()
                .enumerate()
                .map(|(u, row)| {
                    let (catalog, entries) = (&catalog, &entries);
                    scope.spawn(move || {
                        let name = text_of(row.get("id").unwrap());
                        let (ctx, ring) = pack(&name, 200);
                        let unit = Unit {
                            label,
                            name,
                            catalog,
                            stock: &entries[u * 8 + 3],
                            ctx,
                            ring,
                        };
                        let cards = cards_of(row);
                        assert!(!cards.is_empty(), "{label} {}: no recipes", unit.name);
                        let mut tally = Tally::default();
                        sweep_unit(&unit, &cards, &mut tally);
                        // The phone step is a full 683 x 683 bake: one unit per DAT unless sweeping.
                        if u == 0 || sweep {
                            phone_step(&unit, &cards[0]);
                        }
                        tally
                    })
                })
                .collect();
            jobs.into_iter().map(|j| j.join().unwrap()).collect()
        });
        for t in tallies {
            tally.variants += t.variants;
            tally.baked += t.baked;
            tally.reused += t.reused;
            for (k, moved) in t.moved {
                *tally.moved.entry(k).or_default() |= moved;
            }
        }
    }
    let tone: BTreeSet<&str> = tally
        .moved
        .iter()
        .filter(|(_, moved)| !**moved)
        .map(|(k, _)| k.as_str())
        .collect();
    let colour: BTreeSet<&str> = tally
        .moved
        .iter()
        .filter(|(_, moved)| **moved)
        .map(|(k, _)| k.as_str())
        .collect();
    eprintln!(
        "real DATs {:?}: {} knob levels, {} distinct entries baked, {} reused; tone-only {tone:?}; grid-changing {colour:?}",
        dats.iter().map(|d| d.0.as_str()).collect::<Vec<_>>(),
        tally.variants,
        tally.baked,
        tally.reused
    );
    assert!(
        !colour.is_empty(),
        "no knob changed the key: the test proves nothing"
    );
    assert!(tally.reused > 0);
    assert_eq!(tone, TONE_ONLY.into_iter().collect::<BTreeSet<_>>());
}
