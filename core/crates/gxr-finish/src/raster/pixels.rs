//! Port of `gxr_studio/finish/pixels.py` and the `Adjust` / `Curves` parsing in
//! `gxr_studio/render/params.py`.

use std::borrow::Cow;

use gxr_color::{Adjust as ColorAdjust, Curves, apply_table, channel_gains, display_table};
use gxr_raw::CoreError;

use crate::geometry::bounds::{checked_mul_u64, checked_rgb_slice, fit_count, try_vec_u8};
use crate::geometry::json::JsonValue;
use crate::geometry::spec::round4;

use super::spatial::{dehaze, denoise, detail, quantize};

pub const EXPOSURE_RANGE: f64 = 5.0;
pub const SLIDER_RANGE: i64 = 100;
pub const CURVE_MAX_POINTS: usize = 16;

const INVALID_REQUEST: &str = "请求无效。请刷新页面后重试。";

/// Full finish adjustment sliders (`render/params.py:60 Adjust`).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FinishAdjust {
    pub exposure_ev: f64,
    pub warm: i64,
    pub tint: i64,
    pub contrast: i64,
    pub highlight: i64,
    pub shadow: i64,
    pub black_point: i64,
    pub whites: i64,
    pub texture: i64,
    pub clarity: i64,
    pub dehaze: i64,
    pub denoise_luma: i64,
    pub denoise_chroma: i64,
    pub saturation: i64,
    pub vibrance: i64,
    pub vignette: i64,
}

impl FinishAdjust {
    pub fn to_color_adjust(&self) -> ColorAdjust {
        ColorAdjust {
            exposure_ev: self.exposure_ev,
            warm: self.warm,
            tint: self.tint,
            contrast: self.contrast,
            highlight: self.highlight,
            shadow: self.shadow,
        }
    }

    pub fn tone_is_identity(&self) -> bool {
        self.contrast == 0 && self.highlight == 0 && self.shadow == 0
    }

    pub fn base_is_identity(&self, curves: Option<&Curves>) -> bool {
        self.exposure_ev == 0.0
            && self.warm == 0
            && self.tint == 0
            && self.tone_is_identity()
            && curves.is_none()
    }

    pub fn extra_is_identity(&self) -> bool {
        self.black_point == 0
            && self.whites == 0
            && self.texture == 0
            && self.clarity == 0
            && self.dehaze == 0
            && self.denoise_luma == 0
            && self.denoise_chroma == 0
            && self.saturation == 0
            && self.vibrance == 0
            && self.vignette == 0
    }
}

fn bad_adjust() -> CoreError {
    CoreError::new("bad_adjust", INVALID_REQUEST)
}

fn bad_curve() -> CoreError {
    CoreError::new("bad_curve", INVALID_REQUEST)
}

fn int_in(value: &JsonValue, lo: i64, hi: i64) -> Result<i64, CoreError> {
    if let Some(i) = value.as_strict_int() {
        if i < lo || i > hi {
            return Err(bad_adjust());
        }
        return Ok(i);
    }
    let Some(f) = value.as_f64() else {
        return Err(bad_adjust());
    };
    if !f.is_finite() || f.fract() != 0.0 || f < (lo as f64) || f > (hi as f64) {
        return Err(bad_adjust());
    }
    Ok(f as i64)
}

fn is_python_falsy(value: &JsonValue) -> bool {
    match value {
        JsonValue::Null => true,
        JsonValue::Bool(b) => !*b,
        JsonValue::Int(i) => *i == 0,
        JsonValue::Float(f) => *f == 0.0,
        JsonValue::Str(s) => s.is_empty(),
        JsonValue::Array(items) => items.is_empty(),
        JsonValue::Object(pairs) => pairs.is_empty(),
    }
}

/// Port of `gxr_studio/render/params.py:142 parse_adjust` on a parsed `JsonValue`.
pub fn parse_finish_adjust_value(val: &JsonValue) -> Result<FinishAdjust, CoreError> {
    if matches!(val, JsonValue::Null) {
        return Ok(FinishAdjust::default());
    }
    let JsonValue::Object(pairs) = val else {
        return Err(CoreError::new("bad_adjust", INVALID_REQUEST));
    };
    for (k, _) in pairs {
        if !matches!(
            k.as_str(),
            "exposure_ev"
                | "wb"
                | "contrast"
                | "highlight"
                | "shadow"
                | "black_point"
                | "whites"
                | "texture"
                | "clarity"
                | "dehaze"
                | "denoise_luma"
                | "denoise_chroma"
                | "saturation"
                | "vibrance"
                | "vignette"
        ) {
            return Err(bad_adjust());
        }
    }
    let mut out = FinishAdjust::default();
    if let Some(v) = val.get("exposure_ev") {
        let Some(ev) = v.as_f64() else {
            return Err(bad_adjust());
        };
        if !ev.is_finite() || ev.abs() > EXPOSURE_RANGE {
            return Err(bad_adjust());
        }
        out.exposure_ev = round4(ev);
    }
    if let Some(wb_val) = val.get("wb")
        && !is_python_falsy(wb_val)
    {
        let JsonValue::Object(wb_pairs) = wb_val else {
            return Err(bad_adjust());
        };
        for (k, _) in wb_pairs {
            if !matches!(k.as_str(), "warm" | "tint") {
                return Err(bad_adjust());
            }
        }
        if let Some(v) = wb_val.get("warm") {
            out.warm = int_in(v, -SLIDER_RANGE, SLIDER_RANGE)?;
        }
        if let Some(v) = wb_val.get("tint") {
            out.tint = int_in(v, -SLIDER_RANGE, SLIDER_RANGE)?;
        }
    }
    for (name, slot) in [
        ("contrast", &mut out.contrast),
        ("highlight", &mut out.highlight),
        ("shadow", &mut out.shadow),
        ("black_point", &mut out.black_point),
        ("whites", &mut out.whites),
        ("texture", &mut out.texture),
        ("clarity", &mut out.clarity),
        ("dehaze", &mut out.dehaze),
        ("saturation", &mut out.saturation),
        ("vibrance", &mut out.vibrance),
        ("vignette", &mut out.vignette),
    ] {
        if let Some(v) = val.get(name) {
            *slot = int_in(v, -SLIDER_RANGE, SLIDER_RANGE)?;
        }
    }
    for (name, slot) in [
        ("denoise_luma", &mut out.denoise_luma),
        ("denoise_chroma", &mut out.denoise_chroma),
    ] {
        if let Some(v) = val.get(name) {
            *slot = int_in(v, 0, SLIDER_RANGE)?;
        }
    }
    Ok(out)
}

fn parse_curve_points(val: &JsonValue) -> Result<Option<Vec<(f64, f64)>>, CoreError> {
    if matches!(val, JsonValue::Null) {
        return Ok(None);
    }
    let Some(items) = val.as_array() else {
        return Err(bad_curve());
    };
    if !(2..=CURVE_MAX_POINTS).contains(&items.len()) {
        return Err(bad_curve());
    }
    let mut out = Vec::new();
    out.try_reserve_exact(items.len())
        .map_err(|_| crate::geometry::bounds::too_big())?;
    for item in items {
        let Some(pair) = item.as_array() else {
            return Err(bad_curve());
        };
        if pair.len() != 2 {
            return Err(bad_curve());
        }
        let Some(x) = pair[0].as_f64() else {
            return Err(bad_curve());
        };
        let Some(y) = pair[1].as_f64() else {
            return Err(bad_curve());
        };
        if !x.is_finite()
            || !y.is_finite()
            || !(0.0..=255.0).contains(&x)
            || !(0.0..=255.0).contains(&y)
        {
            return Err(bad_curve());
        }
        out.push((round4(x), round4(y)));
    }
    for win in out.windows(2) {
        if win[1].0 <= win[0].0 {
            return Err(bad_curve());
        }
    }
    if out.iter().all(|&(x, y)| x == y) {
        return Ok(None);
    }
    Ok(Some(out))
}

/// Port of `gxr_studio/render/params.py:170 parse_curve` on a parsed `JsonValue`.
pub fn parse_curves_value(val: &JsonValue) -> Result<Option<Curves>, CoreError> {
    if matches!(val, JsonValue::Null) {
        return Ok(None);
    }
    let JsonValue::Object(pairs) = val else {
        return Err(bad_curve());
    };
    for (k, _) in pairs {
        if !matches!(k.as_str(), "master" | "r" | "g" | "b") {
            return Err(bad_curve());
        }
    }
    let master = val
        .get("master")
        .map(parse_curve_points)
        .transpose()?
        .flatten();
    let r = val.get("r").map(parse_curve_points).transpose()?.flatten();
    let g = val.get("g").map(parse_curve_points).transpose()?.flatten();
    let b = val.get("b").map(parse_curve_points).transpose()?.flatten();
    if master.is_none() && r.is_none() && g.is_none() && b.is_none() {
        return Ok(None);
    }
    Ok(Some(Curves { master, r, g, b }))
}

#[inline]
pub(crate) fn srgb_to_linear_u8(v: u8) -> f32 {
    let x = f32::from(v) / 255.0_f32;
    if x <= 0.04045_f32 {
        x / 12.92_f32
    } else {
        gxr_math::powf(f64::from((x + 0.055_f32) / 1.055_f32), 2.4_f64) as f32
    }
}

#[inline]
pub(crate) fn linear_to_srgb_f32(lin: f32) -> u8 {
    // np.clip(lin, 0.0, None): NaN propagates, negative values clamp to 0.0.
    let x = if lin < 0.0_f32 { 0.0_f32 } else { lin };
    let encoded = if x <= 0.0031308_f32 {
        x * 12.92_f32
    } else {
        1.055_f32 * (gxr_math::powf(f64::from(x), 1.0_f64 / 2.4_f64) as f32) - 0.055_f32
    };
    (encoded * 255.0_f32 + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8
}

/// Port of `gxr_studio/finish/pixels.py:14 _srgb_to_linear`.
pub fn srgb_to_linear(rgb: &[u8], w: u64, h: u64) -> Result<Vec<f32>, CoreError> {
    let (_, _, _, rgb_len) = checked_rgb_slice(rgb, w, h)?;
    let count = fit_count(rgb_len, 4)?;
    let mut out = Vec::new();
    out.try_reserve_exact(count)
        .map_err(|_| crate::geometry::bounds::too_big())?;
    for &b in rgb {
        out.push(srgb_to_linear_u8(b));
    }
    Ok(out)
}

/// Port of `gxr_studio/finish/pixels.py:19 _linear_to_srgb`.
pub fn linear_to_srgb(lin: &[f32], w: u64, h: u64) -> Result<Vec<u8>, CoreError> {
    let (_, _, pixels, rgb_len) = crate::raster::bounds::checked_rgb_dims(w, h)?;
    let _ = checked_mul_u64(pixels, 3)?;
    let expected = fit_count(rgb_len, 4)?;
    if lin.len() != expected {
        return Err(crate::geometry::bounds::bad_geometry());
    }
    let mut out = try_vec_u8(rgb_len, 0)?;
    for (dst, &src) in out.iter_mut().zip(lin.iter()) {
        *dst = linear_to_srgb_f32(src);
    }
    Ok(out)
}

/// Port of `gxr_studio/finish/pixels.py:25 apply_base`.
pub fn apply_base(
    rgb: &[u8],
    w: u64,
    h: u64,
    adjust: &FinishAdjust,
    curves: Option<&Curves>,
) -> Result<Vec<u8>, CoreError> {
    let (_, _, _, rgb_len) = checked_rgb_slice(rgb, w, h)?;
    let color_adjust = adjust.to_color_adjust();
    if adjust.base_is_identity(curves) {
        let mut out = try_vec_u8(rgb_len, 0)?;
        out.copy_from_slice(rgb);
        return Ok(out);
    }
    let gains = channel_gains(&color_adjust).map(|g| [g[0] as f32, g[1] as f32, g[2] as f32]);
    let mut out = try_vec_u8(rgb_len, 0)?;
    let display = display_table(&color_adjust, curves)?;
    // Each channel depends only on its input byte. Keep the u8 rounding between
    // the linear gain and the display curve, even when there is no gain.
    let mut lut = [[0_u8; 256]; 3];
    for value in 0..=u8::MAX {
        let linear = srgb_to_linear_u8(value);
        for (c, row) in lut.iter_mut().enumerate() {
            let encoded = linear_to_srgb_f32(match gains {
                Some(g) => linear * g[c],
                None => linear,
            });
            row[usize::from(value)] = if let Some(table) = &display {
                let flat = apply_table(f32::from(encoded), table, c);
                (flat + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8
            } else {
                encoded
            };
        }
    }
    for (dst, src) in out.chunks_exact_mut(3).zip(rgb.chunks_exact(3)) {
        dst[0] = lut[0][usize::from(src[0])];
        dst[1] = lut[1][usize::from(src[1])];
        dst[2] = lut[2][usize::from(src[2])];
    }
    Ok(out)
}

/// Port of `gxr_studio/finish/pixels.py:41 _black`.
pub fn black(rgb: &[u8], w: u64, h: u64, amount: i64) -> Result<Vec<u8>, CoreError> {
    let (_, _, _, rgb_len) = checked_rgb_slice(rgb, w, h)?;
    let mut out = try_vec_u8(rgb_len, 0)?;
    if amount == 0 {
        out.copy_from_slice(rgb);
        return Ok(out);
    }
    let k_f64 = (amount.abs() as f64) / 100.0 * 0.35;
    let k = k_f64 as f32;
    let denom = (1.0_f64 - k_f64).max(1e-4) as f32;
    let one_minus_k = (1.0_f64 - k_f64) as f32;
    for (dst, &src) in out.iter_mut().zip(rgb.iter()) {
        let y = f32::from(src) / 255.0_f32;
        let adj = if amount > 0 {
            ((y - k) / denom).clamp(0.0_f32, 1.0_f32)
        } else {
            y * one_minus_k + k
        };
        *dst = (adj * 255.0_f32 + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
    }
    Ok(out)
}

/// Adjust the white point with a quadratic ramp in display RGB.
pub fn whites(rgb: &[u8], w: u64, h: u64, amount: i64) -> Result<Vec<u8>, CoreError> {
    let (_, _, _, rgb_len) = checked_rgb_slice(rgb, w, h)?;
    let mut out = try_vec_u8(rgb_len, 0)?;
    let s = (amount as f64 / 100.0 * 0.35) as f32;
    for (dst, &src) in out.iter_mut().zip(rgb) {
        let y = f32::from(src) / 255.0;
        *dst = quantize(y + s * y * y);
    }
    Ok(out)
}

/// Port of `gxr_studio/finish/pixels.py:53 _chroma`.
pub fn chroma(
    rgb: &[u8],
    w: u64,
    h: u64,
    amount: i64,
    vibrance: bool,
) -> Result<Vec<u8>, CoreError> {
    let (_, _, _, rgb_len) = checked_rgb_slice(rgb, w, h)?;
    let mut out = try_vec_u8(rgb_len, 0)?;
    if amount == 0 {
        out.copy_from_slice(rgb);
        return Ok(out);
    }
    let amt_f32 = ((amount as f64) / 100.0) as f32;
    let fixed_factor = (1.0_f64 + (amount as f64) / 100.0) as f32;
    for (dst, src) in out.chunks_exact_mut(3).zip(rgb.chunks_exact(3)) {
        let r = f32::from(src[0]);
        let g = f32::from(src[1]);
        let b = f32::from(src[2]);
        let gray = r * 0.2126_f32 + g * 0.7152_f32 + b * 0.0722_f32;
        let scale = if vibrance {
            let peak = r.max(g).max(b);
            let floor = r.min(g).min(b);
            let dull = 1.0_f32 - ((peak - floor) / 255.0_f32).clamp(0.0_f32, 1.0_f32);
            1.0_f32 + amt_f32 * dull
        } else {
            fixed_factor
        };
        let mr = gray + (r - gray) * scale;
        let mg = gray + (g - gray) * scale;
        let mb = gray + (b - gray) * scale;
        dst[0] = (mr + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
        dst[1] = (mg + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
        dst[2] = (mb + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
    }
    Ok(out)
}

/// Port of `gxr_studio/finish/pixels.py:70 _vignette`.
pub fn vignette(rgb: &[u8], w: u64, h: u64, amount: i64) -> Result<Vec<u8>, CoreError> {
    let (wu, hu, _, rgb_len) = checked_rgb_slice(rgb, w, h)?;
    let mut out = try_vec_u8(rgb_len, 0)?;
    if amount == 0 {
        out.copy_from_slice(rgb);
        return Ok(out);
    }
    let cx = (wu as f64 - 1.0) / 2.0;
    let cy = (hu as f64 - 1.0) / 2.0;
    let sx = cx.max(1.0);
    let sy = cy.max(1.0);
    let amt_scale = ((amount as f64) / 100.0 * 0.65) as f32;
    let row_stride = wu * 3;
    for y in 0..hu {
        let ny = (y as f64 - cy) / sy;
        let row_in = &rgb[y * row_stride..(y + 1) * row_stride];
        let row_out = &mut out[y * row_stride..(y + 1) * row_stride];
        for x in 0..wu {
            let nx = (x as f64 - cx) / sx;
            let radius = gxr_math::hypot(nx, ny).clamp(0.0, 1.0) as f32;
            let mask = radius * radius * (3.0_f32 - 2.0_f32 * radius);
            let gain = 1.0_f32 + amt_scale * mask;
            let base = x * 3;
            row_out[base] =
                (f32::from(row_in[base]) * gain + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
            row_out[base + 1] =
                (f32::from(row_in[base + 1]) * gain + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
            row_out[base + 2] =
                (f32::from(row_in[base + 2]) * gain + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
        }
    }
    Ok(out)
}

/// Port of `gxr_studio/finish/pixels.py:83 apply_extra`.
pub fn apply_extra(
    rgb: &[u8],
    w: u64,
    h: u64,
    adjust: &FinishAdjust,
) -> Result<Vec<u8>, CoreError> {
    let (_, _, _, rgb_len) = checked_rgb_slice(rgb, w, h)?;
    let mut stage = Cow::Borrowed(rgb);
    if adjust.black_point != 0 {
        stage = Cow::Owned(black(&stage, w, h, adjust.black_point)?);
    }
    if adjust.whites != 0 {
        stage = Cow::Owned(whites(&stage, w, h, adjust.whites)?);
    }
    if adjust.denoise_luma != 0 || adjust.denoise_chroma != 0 {
        stage = Cow::Owned(denoise(
            &stage,
            w,
            h,
            adjust.denoise_luma,
            adjust.denoise_chroma,
        )?);
    }
    if adjust.dehaze != 0 {
        stage = Cow::Owned(dehaze(&stage, w, h, adjust.dehaze)?);
    }
    if adjust.clarity != 0 || adjust.texture != 0 {
        stage = Cow::Owned(detail(&stage, w, h, adjust.clarity, adjust.texture)?);
    }
    if adjust.saturation != 0 {
        stage = Cow::Owned(chroma(&stage, w, h, adjust.saturation, false)?);
    }
    if adjust.vibrance != 0 {
        stage = Cow::Owned(chroma(&stage, w, h, adjust.vibrance, true)?);
    }
    if adjust.vignette != 0 {
        return vignette(&stage, w, h, adjust.vignette);
    }
    // Cow::into_owned would allocate infallibly for the all-zero case.
    match stage {
        Cow::Owned(out) => Ok(out),
        Cow::Borrowed(src) => {
            let mut out = try_vec_u8(rgb_len, 0)?;
            out.copy_from_slice(src);
            Ok(out)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::json::parse_json;

    fn parse(input: &str) -> Result<FinishAdjust, CoreError> {
        parse_finish_adjust_value(&parse_json(input, "json", "invalid").unwrap())
    }

    const RGB: [u8; 18] = [
        36, 70, 52, 93, 84, 120, 175, 193, 210, 90, 108, 52, 132, 110, 117, 196, 177, 190,
    ];

    // Reference the two full-image passes before the lookup optimization.
    fn scalar_base(rgb: &[u8], adjust: &FinishAdjust, curves: Option<&Curves>) -> Vec<u8> {
        let w = (rgb.len() / 3) as u64;
        let color = adjust.to_color_adjust();
        let mut linear = srgb_to_linear(rgb, w, 1).unwrap();
        if let Some(gains) = channel_gains(&color) {
            for (i, v) in linear.iter_mut().enumerate() {
                *v *= gains[i % 3] as f32;
            }
        }
        let mut out = linear_to_srgb(&linear, w, 1).unwrap();
        if let Some(table) = display_table(&color, curves).unwrap() {
            for (i, v) in out.iter_mut().enumerate() {
                let flat = apply_table(f32::from(*v), &table, i % 3);
                *v = (flat + 0.5_f32).clamp(0.0_f32, 255.0_f32) as u8;
            }
        }
        out
    }

    #[test]
    fn base_matches_both_passes_for_every_byte_in_each_channel() {
        let rgb: Vec<u8> = (0..=u8::MAX)
            .flat_map(|v| [v, 255 - v, v.wrapping_mul(73)])
            .collect();
        let curves = Curves {
            master: Some(vec![(0., 7.), (98., 135.), (255., 248.)]),
            r: Some(vec![(0., 15.), (255., 210.)]),
            g: Some(vec![(0., 0.), (81., 49.), (255., 255.)]),
            b: Some(vec![(0., 250.), (255., 12.)]),
        };
        for adjust in [
            FinishAdjust::default(),
            parse(r#"{"exposure_ev":0.3}"#).unwrap(),
            parse(r#"{"contrast":20,"highlight":11,"shadow":-12}"#).unwrap(),
            parse(r#"{"wb":{"warm":100,"tint":-100},"exposure_ev":-5}"#).unwrap(),
            parse(r#"{"wb":{"warm":-100,"tint":100},"exposure_ev":5}"#).unwrap(),
            parse(r#"{"wb":{"warm":33,"tint":17},"exposure_ev":-0.1729,"shadow":75}"#).unwrap(),
        ] {
            for curve in [None, Some(&curves)] {
                assert_eq!(
                    apply_base(&rgb, 16, 16, &adjust, curve).unwrap(),
                    scalar_base(&rgb, &adjust, curve),
                    "{adjust:?} {curve:?}"
                );
            }
        }
    }

    #[test]
    fn base_checks_dimensions_before_identity_or_adjustment() {
        let pixel = [10, 11, 255];
        let identity = FinishAdjust::default();
        assert_eq!(apply_base(&pixel, 1, 1, &identity, None).unwrap(), pixel);
        let edit = parse(r#"{"exposure_ev":0.3,"contrast":-37}"#).unwrap();
        assert_eq!(
            apply_base(&pixel, 1, 1, &edit, None).unwrap(),
            scalar_base(&pixel, &edit, None)
        );
        for adjust in [identity, edit] {
            for (w, h) in [(0, 1), (1, 0), (1, 2), (u64::MAX, 2), (65536, 65536)] {
                assert_eq!(
                    apply_base(&pixel, w, h, &adjust, None).unwrap_err().kind,
                    "bad_geometry"
                );
            }
        }
    }

    #[test]
    fn each_extra_is_optional_and_range_checked() {
        let zero = parse("{}").unwrap();
        assert!(zero.extra_is_identity());
        assert_eq!(apply_extra(&RGB, 3, 2, &zero).unwrap(), RGB);
        for key in [
            "black_point",
            "whites",
            "texture",
            "clarity",
            "dehaze",
            "denoise_luma",
            "denoise_chroma",
            "saturation",
            "vibrance",
            "vignette",
        ] {
            let parse_value = |value: &str| parse(&format!(r#"{{"{key}":{value}}}"#));
            assert_eq!(parse_value("0").unwrap(), zero);
            let high = parse_value("100.0").unwrap();
            assert!(high.base_is_identity(None));
            assert!(!high.extra_is_identity());
            assert_ne!(apply_extra(&RGB, 3, 2, &high).unwrap(), RGB, "{key}");
            if key.starts_with("denoise_") {
                assert_eq!(parse_value("-1"), Err(bad_adjust()));
            } else {
                assert!(parse_value("-100").is_ok());
            }
            for bad in ["-101", "101", "0.01", "true", "null", r#""1""#] {
                assert_eq!(parse_value(bad), Err(bad_adjust()), "{key} = {bad}");
            }
        }
        assert_eq!(parse(r#"{"denoise":5}"#), Err(bad_adjust()));
    }

    #[test]
    fn applies_stages_in_order_and_preserves_legacy_pipeline() {
        let adjust = parse(concat!(
            r#"{"exposure_ev":1,"wb":{"warm":7},"contrast":2,"highlight":3,"shadow":4,"#,
            r#""black_point":10,"whites":-25,"texture":72,"clarity":-47,"dehaze":45,"#,
            r#""denoise_luma":60,"denoise_chroma":35,"saturation":7,"vibrance":29,"vignette":-18}"#
        ))
        .unwrap();
        let finish = |rgb: &[u8]| {
            let saturated = chroma(rgb, 3, 2, 7, false).unwrap();
            let vibrant = chroma(&saturated, 3, 2, 29, true).unwrap();
            vignette(&vibrant, 3, 2, -18).unwrap()
        };
        let first = black(&RGB, 3, 2, 10).unwrap();
        let old =
            parse(r#"{"black_point":10,"saturation":7,"vibrance":29,"vignette":-18}"#).unwrap();
        assert_eq!(apply_extra(&RGB, 3, 2, &old).unwrap(), finish(&first));
        let second = whites(&first, 3, 2, -25).unwrap();
        let third = denoise(&second, 3, 2, 60, 35).unwrap();
        let fourth = dehaze(&third, 3, 2, 45).unwrap();
        let fifth = detail(&fourth, 3, 2, -47, 72).unwrap();
        assert_eq!(apply_extra(&RGB, 3, 2, &adjust).unwrap(), finish(&fifth));
    }

    #[test]
    fn canonical_edits_reach_raw_and_display_finish_paths() {
        use gxr_color::resolve::{parse_edit_state, parse_py_json};

        let input = br#"{"adjust":{"contrast":25,"whites":17,"texture":-65,
            "clarity":75,"dehaze":-30,"denoise_luma":22,"denoise_chroma":80}}"#;
        let edit = parse_edit_state(&parse_py_json(input).unwrap()).unwrap();
        let expected = FinishAdjust {
            contrast: 25,
            whites: 17,
            texture: -65,
            clarity: 75,
            dehaze: -30,
            denoise_luma: 22,
            denoise_chroma: 80,
            ..FinishAdjust::default()
        };
        let base = apply_base(&RGB, 3, 2, &expected, None).unwrap();
        assert_ne!(base, RGB);
        for (opts, source) in [(r#"{"from_raw":true}"#, RGB.as_slice()), ("{}", &base)] {
            let finished = crate::finish_array_u64(&RGB, 3, 2, &edit.canonical(), opts).unwrap();
            assert_eq!(finished.rgb, apply_extra(source, 3, 2, &expected).unwrap());
        }
    }

    #[test]
    fn whites_ramp_clips_highlights_and_preserves_black() {
        let ramp = [0, 64, 128, 192, 240, 255];
        assert_eq!(
            whites(&ramp, 2, 1, 100).unwrap(),
            [0, 70, 150, 243, 255, 255]
        );
        assert_eq!(
            whites(&ramp, 2, 1, -100).unwrap(),
            [0, 58, 106, 141, 161, 166]
        );
    }

    #[test]
    fn standalone_stages_validate_even_when_disabled() {
        assert_eq!(whites(&RGB, 3, 2, 0).unwrap(), RGB);
        assert_eq!(denoise(&RGB, 3, 2, 0, 0).unwrap(), RGB);
        assert_eq!(dehaze(&RGB, 3, 2, 0).unwrap(), RGB);
        assert_eq!(detail(&RGB, 3, 2, 0, 0).unwrap(), RGB);
        for (w, h) in [(0, 1), (1, 0), (3, 3), (u64::MAX, 2), (65536, 65536)] {
            for result in [
                whites(&RGB, w, h, 0),
                denoise(&RGB, w, h, 0, 0),
                dehaze(&RGB, w, h, 0),
                detail(&RGB, w, h, 0, 0),
                apply_extra(&RGB, w, h, &FinishAdjust::default()),
            ] {
                assert_eq!(result.unwrap_err().kind, "bad_geometry");
            }
        }
    }
}
