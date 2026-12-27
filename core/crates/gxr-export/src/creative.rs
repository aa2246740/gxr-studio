//! Shared JSON boundary for export sidecars and native creative parity tests.
use gxr_creative::{CreativeKind, CreativeSpec, DualMode, DualSpec};
use gxr_frame::Val;
use gxr_raw::CoreError;

fn invalid() -> CoreError {
    CoreError::new("bad_creative", "创意效果的字段或数值无效。")
}

fn check_keys(raw: &Val, keys: &[&str]) -> Result<(), CoreError> {
    if raw.as_object().is_none() || raw.keys().iter().any(|key| !keys.contains(key)) {
        return Err(invalid());
    }
    Ok(())
}

fn number(raw: Option<&Val>, default: f64, low: f64, high: f64) -> Result<f64, CoreError> {
    let value = match raw {
        None => default,
        Some(Val::Int(value)) => *value as f64,
        Some(Val::Float(value)) => *value,
        _ => return Err(invalid()),
    };
    if !(low..=high).contains(&value) {
        return Err(invalid());
    }
    Ok(value)
}

pub fn parse_creative(raw: &Val) -> Result<CreativeSpec, CoreError> {
    if matches!(raw, Val::Null) {
        return Ok(CreativeSpec::default());
    }
    check_keys(raw, &["kind", "level", "strength", "seed"])?;
    let kind = match raw.get("kind") {
        None => CreativeKind::None,
        Some(Val::Str(name)) => match name.as_str() {
            "none" => CreativeKind::None,
            "hdf" => CreativeKind::Hdf,
            "halation" => CreativeKind::Halation,
            "light_leak" => CreativeKind::LightLeak,
            _ => return Err(invalid()),
        },
        _ => return Err(invalid()),
    };
    let level = match raw.get("level") {
        None => 2,
        Some(Val::Int(value @ 1..=3)) => *value as u8,
        _ => return Err(invalid()),
    };
    let seed = match raw.get("seed") {
        None => 1,
        Some(Val::Int(value @ 1..=65535)) => *value as u16,
        _ => return Err(invalid()),
    };
    let strength = match raw.get("strength") {
        None | Some(Val::Null) => None,
        value => Some(number(value, 0.0, 0.0, 100.0)?),
    };
    Ok(CreativeSpec {
        kind,
        level,
        seed,
        strength,
    })
}

pub fn parse_dual(raw: &Val) -> Result<DualSpec, CoreError> {
    check_keys(
        raw,
        &["mode", "swap", "offset_a", "offset_b", "split", "feather"],
    )?;
    let Some(Val::Str(mode)) = raw.get("mode") else {
        return Err(invalid());
    };
    let mode = match mode.as_str() {
        "dblx_avg" => DualMode::DblxAvg,
        "dblx_bright" => DualMode::DblxBright,
        "dblx_dark" => DualMode::DblxDark,
        "dblx_screen" => DualMode::DblxScreen,
        "wide_diptych" => DualMode::WideDiptych,
        "clone_shot" => DualMode::CloneShot,
        _ => return Err(invalid()),
    };
    let swap = match raw.get("swap") {
        None => false,
        Some(Val::Bool(value)) => *value,
        _ => return Err(invalid()),
    };
    let defaults = DualSpec::default();
    Ok(DualSpec {
        mode,
        swap,
        offset_a: number(raw.get("offset_a"), 0.0, -1.0, 1.0)?,
        offset_b: number(raw.get("offset_b"), 0.0, -1.0, 1.0)?,
        split: number(raw.get("split"), defaults.split, 0.1, 0.9)?,
        feather: number(raw.get("feather"), defaults.feather, 0.0, 0.25)?,
    })
}
