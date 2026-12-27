//! Port of gxr_studio/raw/dng.py: the `Dng` reader (tags and checks). Pixel access lives in
//! `mosaic.rs`, `summary()` in `summary.rs`.

use std::cell::OnceCell;

use crate::bigint::BigInt;
use crate::error::{CoreError, PyErr, PyResult};
use crate::pyrepr::{
    Scalar, py_float, py_float_list_repr, py_float_repr, py_int, py_int_list_repr,
    py_int_tuple_repr, py_list_repr,
};
use crate::tiff::{Ifd, Tiff, Value, val};

/// A float64 array (`black_pattern`). Ordinary patterns are 2-D; an n-D repeat is kept
/// so `raw_layout` can return `black_level_pattern` the way Python does.
#[derive(Clone, Debug, PartialEq)]
pub struct Grid {
    pub rows: usize,
    pub cols: usize,
    /// Numpy shape in C order. A 2-D pattern is `[rows, cols]`.
    pub shape: Vec<usize>,
    pub values: Vec<f64>,
}

impl Grid {
    pub fn at(&self, r: usize, c: usize) -> f64 {
        self.values[r * self.cols + c]
    }
}

/// One EXIF value as `Dng.exif` stores it.
#[derive(Clone, Debug, PartialEq)]
pub enum ExifValue {
    /// A finite float that was rational 0/0 (or any non-finite float): `None`.
    None,
    Int(i64),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
    Ints(Vec<i64>),
    Floats(Vec<f64>),
}

/// Port of gxr_studio/raw/dng.py:32 Dng.
#[derive(Debug)]
pub struct Dng<'a> {
    pub data: &'a [u8],
    /// `self.path.name`: the file's base name, or `<bytes>`.
    pub name: String,
    pub big_endian: bool,
    pub width: i64,
    pub height: i64,
    pub bps: i64,
    pub(crate) strips: (Vec<Scalar>, Vec<Scalar>),
    /// Always 2×2 after construction (`_check_window`), row-major.
    pub cfa: [[i64; 2]; 2],
    pub lin_table: Option<Vec<f64>>,
    /// (top, left, bottom, right).
    pub active: [i64; 4],
    pub black_pattern: Grid,
    pub black_dh: Option<Vec<f64>>,
    pub black_dv: Option<Vec<f64>>,
    pub white: f64,
    pub default_scale: Vec<f64>,
    /// (x, y) relative to the ActiveArea.
    pub crop_origin: (i64, i64),
    /// (w, h).
    pub crop_size: (i64, i64),
    /// Exact arbitrary-precision `(crop_origin, crop_size)` when a valid negative-origin window
    /// exceeds `i64` (e.g. `origin_y = -2^63, h = 2^63`), preserving Python `open_dng`/`summary`.
    pub(crate) crop_exact: Option<([BigInt; 2], [BigInt; 2])>,
    pub orientation: i64,
    pub as_shot_neutral: Option<Vec<f64>>,
    pub as_shot_white_xy: Option<Vec<f64>>,
    pub analog_balance: Vec<f64>,
    pub baseline_exposure: f64,
    /// In Python's insertion order; `"error"` when the EXIF IFD could not be read.
    pub exif: Vec<(&'static str, ExifValue)>,
    pub(crate) mosaic_cache: OnceCell<crate::mosaic::Mosaic>,
}

const EXIF_TAGS: [(u16, &str); 7] = [
    (34855, "iso"),
    (33434, "t"),
    (33437, "f"),
    (36867, "when"),
    (41987, "wb_exif"),
    (37383, "metering"),
    (34850, "program"),
];
const EXIF_BIAS: (u16, &str) = (37380, "bias_ev");

fn none_type_subscript() -> PyErr {
    PyErr::Type("'NoneType' object is not subscriptable".into())
}

fn none_type_iter() -> PyErr {
    PyErr::Type("'NoneType' object is not iterable".into())
}

/// `val(d, tag)[0]` with no default.
fn first_required(d: &Ifd, tag: u16) -> PyResult<Scalar> {
    val(d, tag).ok_or_else(none_type_subscript)?.first()
}

/// `val(d, tag, [default])[0]`.
fn first_or(d: &Ifd, tag: u16, default: Scalar) -> PyResult<Scalar> {
    match val(d, tag) {
        Some(v) => v.first(),
        None => Ok(default),
    }
}

/// `[int(v) for v in val(d, tag, default)]`.
fn ints_or(d: &Ifd, tag: u16, default: &[i64]) -> PyResult<Vec<i64>> {
    match val(d, tag) {
        Some(v) => v.items().iter().map(py_int).collect(),
        None => Ok(default.to_vec()),
    }
}

/// `[float(v) for v in val(d, tag, default)]`.
fn floats_or(d: &Ifd, tag: u16, default: &[f64]) -> PyResult<Vec<f64>> {
    match val(d, tag) {
        Some(v) => v.items().iter().map(py_float).collect(),
        None => Ok(default.to_vec()),
    }
}

/// `float((1 << bps) - 1)`; Python evaluates the shift even when the tag is present.
fn default_white(bps: i64) -> PyResult<Option<f64>> {
    if bps < 0 {
        return Err(PyErr::Value("negative shift count".into()));
    }
    if bps >= 1024 {
        return Ok(None);
    }
    if bps <= 53 {
        #[allow(clippy::cast_precision_loss)]
        return Ok(Some(((1u64 << bps) - 1) as f64));
    }
    // 2**bps - 1 rounds to 2**bps in float64. `bps` is in `54..1024`, so the biased
    // exponent fits in `u64`; a failure is a `CoreError`, not a zero exponent.
    let exponent = u64::try_from(1023 + bps)
        .map_err(|_| PyErr::Overflow("int too large to convert to float".into()))?;
    Ok(Some(f64::from_bits(exponent << 52)))
}

fn exif_value(v: &Value) -> ExifValue {
    let single = match v {
        Value::Ints(x) if x.len() == 1 => Some(ExifValue::Int(x[0])),
        Value::Floats(x) if x.len() == 1 => Some(if x[0].is_finite() {
            ExifValue::Float(x[0])
        } else {
            ExifValue::None
        }),
        _ => None,
    };
    single.unwrap_or_else(|| match v {
        Value::Ascii(s) => ExifValue::Text(s.clone()),
        Value::Bytes(b) => ExifValue::Bytes(b.clone()),
        Value::Ints(x) => ExifValue::Ints(x.clone()),
        Value::Floats(x) => ExifValue::Floats(x.clone()),
    })
}

fn read_exif(t: &Tiff<'_>, root: &Ifd) -> Vec<(&'static str, ExifValue)> {
    let mut out = Vec::new();
    let Some(entry) = root.get(&34665) else {
        return out;
    };
    let ex = entry.value.first().and_then(|o| t.ifd_at(&o));
    match ex {
        Ok(ex) => {
            for (tag, name) in EXIF_TAGS.iter().chain(std::iter::once(&EXIF_BIAS)) {
                if let Some(v) = val(&ex, *tag) {
                    out.push((*name, exif_value(v)));
                }
            }
        }
        Err(e) => out.push(("error", ExifValue::Text(e.text().to_string()))),
    }
    out
}

/// Port of the black-level block in `Dng.__init__`: expand a single value with
/// `np.full(bdim[0] * bdim[1], …)`, then `reshape(bdim)`.
fn black_grid(bdim: &[i64], mut bl: Vec<f64>) -> PyResult<Grid> {
    let missing = || PyErr::Index("list index out of range".into());
    let b0 = *bdim.first().ok_or_else(missing)?;
    let b1 = *bdim.get(1).ok_or_else(missing)?;
    let prod = i128::from(b0) * i128::from(b1);
    if bl.len() == 1 {
        if prod < 0 {
            return Err(PyErr::Value("negative dimensions are not allowed".into()));
        }
        let fill = bl[0];
        bl = crate::bounds::fill_f64(
            u128::try_from(prod).map_err(|_| crate::bounds::too_big())?,
            fill,
        )?;
    }
    let bl_size = i128::try_from(bl.len()).map_err(|_| crate::bounds::too_big())?;
    if bl_size != prod {
        return Err(PyErr::NotImplemented(format!(
            "BlackLevel count {bl_size} for repeat {}",
            py_int_list_repr(bdim)
        )));
    }
    let shape = crate::bounds::numpy_reshape(bl_size, bdim, 8)?;
    let (rows, cols) = match shape.as_slice() {
        [r, c, ..] => (*r, *c),
        // `bdim[1]` was required above, and reshape keeps every axis, so this is unreachable.
        _ => (0, 0),
    };
    Ok(Grid {
        rows,
        cols,
        shape,
        values: bl,
    })
}

/// `np.max` over a non-empty float64 array (NaN propagates).
pub(crate) fn np_max(values: &[f64]) -> PyResult<f64> {
    let mut it = values.iter();
    let Some(&first) = it.next() else {
        return Err(PyErr::Value(
            "zero-size array to reduction operation maximum which has no identity".into(),
        ));
    };
    Ok(it.fold(first, |m, &v| {
        if m.is_nan() || v.is_nan() {
            f64::NAN
        } else {
            m.max(v)
        }
    }))
}

struct Raw<'d> {
    ifd: &'d Ifd,
}

fn select_raw<'d>(root: &'d Ifd, subs: &'d [Ifd]) -> PyResult<Option<Raw<'d>>> {
    for d in std::iter::once(root).chain(subs.iter()) {
        let photometric = first_or(d, 262, Scalar::Int(i64::MIN))?;
        if photometric.eq_int(32803) && first_or(d, 254, Scalar::Int(0))?.eq_int(0) {
            return Ok(Some(Raw { ifd: d }));
        }
    }
    Ok(None)
}

impl<'a> Dng<'a> {
    /// Port of gxr_studio/raw/dng.py:305 open_dng: read a DNG, turning every parse failure into
    /// the `RawDecodeError` text Python shows. `name` plays the role of `path.name`.
    pub fn open(data: &'a [u8], name: &str) -> Result<Self, CoreError> {
        Self::new(data, name).map_err(PyErr::into_open_error)
    }

    /// Port of gxr_studio/raw/dng.py:35 Dng.__init__.
    #[allow(clippy::too_many_lines)]
    pub(crate) fn new(data: &'a [u8], name: &str) -> PyResult<Self> {
        let t = Tiff::new(data)?;
        let root = t.ifd(i64::from(t.root), None)?;
        let subs: Vec<Ifd> = match val(&root, 330) {
            Some(v) => v
                .items()
                .iter()
                .map(|o| t.ifd_at(o))
                .collect::<PyResult<_>>()?,
            None => Vec::new(),
        };
        let raw = select_raw(&root, &subs)?
            .ok_or_else(|| PyErr::Value(format!("{name}: no full-resolution CFA IFD")))?
            .ifd;
        let width = py_int(&first_required(raw, 256)?)?;
        let height = py_int(&first_required(raw, 257)?)?;
        let bps = py_int(&first_required(raw, 258)?)?;
        if !first_or(raw, 259, Scalar::Int(1))?.eq_int(1) {
            let shown = match val(raw, 259) {
                Some(Value::Ascii(s)) => s.clone(),
                Some(v) => py_list_repr(&v.items()),
                None => "None".into(),
            };
            return Err(PyErr::NotImplemented(format!("compression {shown}")));
        }
        if !first_or(raw, 277, Scalar::Int(1))?.eq_int(1) {
            return Err(PyErr::NotImplemented(
                "SamplesPerPixel != 1 (not a CFA image)".into(),
            ));
        }
        if !first_or(raw, 266, Scalar::Int(1))?.eq_int(1) {
            return Err(PyErr::NotImplemented("FillOrder 2".into()));
        }
        if raw.contains_key(&322) || raw.contains_key(&324) {
            return Err(PyErr::NotImplemented("tiled raw".into()));
        }
        let strips = (
            val(raw, 273).ok_or_else(none_type_iter)?.items(),
            val(raw, 279).ok_or_else(none_type_iter)?.items(),
        );
        let dim = ints_or(raw, 33421, &[2, 2])?;
        let pat: Vec<i64> = match val(raw, 33422) {
            None => return Err(none_type_iter()),
            Some(Value::Bytes(b)) => b.iter().map(|&v| i64::from(v)).collect(),
            Some(v) => v.items().iter().map(py_int).collect::<PyResult<_>>()?,
        };
        // `np.array(pat, int).reshape(dim)`: the same checks in numpy's order (at most 64 axes,
        // one unknown axis, size), and the shape numpy resolves is the one kept.
        let size = i128::try_from(pat.len()).map_err(|_| crate::bounds::too_big())?;
        let dim: Vec<i64> = crate::bounds::numpy_reshape(size, &dim, 8)?
            .into_iter()
            .map(|d| i64::try_from(d).map_err(|_| crate::bounds::too_big()))
            .collect::<PyResult<_>>()?;
        let plane = match val(raw, 50710) {
            Some(v) => v.items(),
            None => vec![Scalar::Int(0), Scalar::Int(1), Scalar::Int(2)],
        };
        let plane_ok = plane.len() == 3 && (0..3).all(|i| plane[i].eq_int(i64::from(i as u8)));
        let mut colours = pat.clone();
        colours.sort_unstable();
        colours.dedup();
        if !plane_ok || colours != [0, 1, 2] {
            return Err(PyErr::NotImplemented(format!(
                "CFA colours {} / pattern {}",
                py_list_repr(&plane),
                py_int_list_repr(&pat)
            )));
        }
        if !first_or(raw, 50711, Scalar::Int(1))?.eq_int(1) {
            return Err(PyErr::NotImplemented("non-rectangular CFALayout".into()));
        }
        let lin_table = match raw.get(&50712) {
            None => None,
            Some(e) if e.typ != 3 => {
                return Err(PyErr::Value("LinearizationTable must be SHORT".into()));
            }
            Some(e) => Some(e.value.as_f64()?),
        };
        let aa: Vec<BigInt> = match val(raw, 50829) {
            Some(v) => v
                .items()
                .iter()
                .map(BigInt::from_scalar_round)
                .collect::<PyResult<_>>()?,
            None => vec![
                BigInt::zero(),
                BigInt::zero(),
                BigInt::from_i64(height),
                BigInt::from_i64(width),
            ],
        };
        let tuple_index = || PyErr::Index("tuple index out of range".into());
        let aw = aa.get(3).ok_or_else(tuple_index)?.sub(&aa[1]);
        let ah = aa[2].sub(&aa[0]);
        let bdim = ints_or(raw, 50713, &[1, 1])?;
        let bl = match val(raw, 50714) {
            Some(v) => v.as_f64()?,
            None => vec![0.0],
        };
        let list_index = || PyErr::Index("list index out of range".into());
        let black_pattern = black_grid(&bdim, bl)?;
        let black_dh = val(raw, 50715).map(Value::as_f64).transpose()?;
        let black_dv = val(raw, 50716).map(Value::as_f64).transpose()?;
        if black_dh
            .as_ref()
            .is_some_and(|v| BigInt::from_usize(v.len()) != aw)
        {
            return Err(PyErr::Value("BlackLevelDeltaH length".into()));
        }
        if black_dv
            .as_ref()
            .is_some_and(|v| BigInt::from_usize(v.len()) != ah)
        {
            return Err(PyErr::Value("BlackLevelDeltaV length".into()));
        }
        let white_default = default_white(bps)?;
        let white = match val(raw, 50717) {
            Some(v) => py_float(&v.first()?)?,
            None => white_default
                .ok_or_else(|| PyErr::Overflow("int too large to convert to float".into()))?,
        };
        let default_scale = floats_or(raw, 50718, &[1.0, 1.0])?;
        let co = floats_or(raw, 50719, &[0.0, 0.0])?;
        let cs = match val(raw, 50720) {
            Some(v) => v.items().iter().map(py_float).collect::<PyResult<_>>()?,
            None => vec![aw.to_f64()?, ah.to_f64()?],
        };
        for &v in co.iter().chain(cs.iter()) {
            BigInt::from_f64_round_ties_even(v)?;
            // Every finite f64 with |v| >= 2^53 is an exact integer, so v - round(v) == 0.
            if v.abs() < 9_007_199_254_740_992.0 && (v - v.round_ties_even()).abs() > 1e-9 {
                return Err(PyErr::NotImplemented(format!(
                    "fractional default crop {} {}",
                    py_float_list_repr(&co),
                    py_float_list_repr(&cs)
                )));
            }
        }
        let pick = |v: &[f64], i: usize| -> PyResult<BigInt> {
            BigInt::from_f64_round_ties_even(*v.get(i).ok_or_else(list_index)?)
        };
        let crop_origin_big = (pick(&co, 0)?, pick(&co, 1)?);
        let crop_size_big = (pick(&cs, 0)?, pick(&cs, 1)?);
        let orientation = py_int(&first_or(&root, 274, Scalar::Int(1))?)?;
        let as_shot_neutral = val(&root, 50728).map(Value::as_f64).transpose()?;
        let as_shot_white_xy = val(&root, 50729).map(Value::as_f64).transpose()?;
        let analog_balance = match val(&root, 50727) {
            Some(v) => v.as_f64()?,
            None => vec![1.0, 1.0, 1.0],
        };
        let baseline_exposure = py_float(&first_or(&root, 50730, Scalar::Float(0.0))?)?;
        let exif = read_exif(&t, &root);
        let cfa_shape = dim.clone();
        let cfa = if cfa_shape == [2, 2] {
            [[pat[0], pat[1]], [pat[2], pat[3]]]
        } else {
            [[0; 2]; 2]
        };
        let aa_len = aa.len();
        let active_big: Option<[BigInt; 4]> = <[BigInt; 4]>::try_from(aa).ok();
        let mut dng = Self {
            data,
            name: name.to_string(),
            big_endian: t.big_endian,
            width,
            height,
            bps,
            strips,
            cfa,
            lin_table,
            active: [i64::MIN; 4],
            black_pattern,
            black_dh,
            black_dv,
            white,
            default_scale,
            crop_origin: (0, 0),
            crop_size: (0, 0),
            crop_exact: None,
            orientation,
            as_shot_neutral,
            as_shot_white_xy,
            analog_balance,
            baseline_exposure,
            exif,
            mosaic_cache: OnceCell::new(),
        };
        dng.check_finite()?;
        dng.check_levels()?;
        let Some(active_big) = active_big else {
            return Err(PyErr::Value(format!(
                "too many values to unpack (expected 4, got {aa_len})"
            )));
        };
        dng.check_window(active_big, crop_origin_big, crop_size_big, &cfa_shape)?;
        Ok(dng)
    }

    /// Port of gxr_studio/raw/dng.py:140 Dng._check_finite.
    fn check_finite(&self) -> PyResult<()> {
        let white = [self.white];
        let baseline = [self.baseline_exposure];
        let checks: [(&str, Option<&[f64]>); 8] = [
            ("BlackLevel", Some(&self.black_pattern.values)),
            ("BlackLevelDeltaH", self.black_dh.as_deref()),
            ("BlackLevelDeltaV", self.black_dv.as_deref()),
            ("WhiteLevel", Some(&white)),
            ("DefaultScale", Some(&self.default_scale)),
            ("LinearizationTable", self.lin_table.as_deref()),
            ("AnalogBalance", Some(&self.analog_balance)),
            ("BaselineExposure", Some(&baseline)),
        ];
        for (name, values) in checks {
            if values.is_some_and(|v| !v.iter().all(|x| x.is_finite())) {
                return Err(PyErr::Value(format!("{name} has a zero denominator")));
            }
        }
        Ok(())
    }

    /// Port of gxr_studio/raw/dng.py:155 Dng._check_levels.
    fn check_levels(&self) -> PyResult<()> {
        let mut black = np_max(&self.black_pattern.values)?;
        black += match &self.black_dh {
            Some(v) if !v.is_empty() => np_max(v)?,
            _ => 0.0,
        };
        black += match &self.black_dv {
            Some(v) if !v.is_empty() => np_max(v)?,
            _ => 0.0,
        };
        // a NaN must fail this, as Python's `not self.white > black` does
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(self.white > black) {
            return Err(PyErr::Value(format!(
                "WhiteLevel {} must be greater than BlackLevel {}",
                py_float_repr(self.white),
                py_float_repr(black)
            )));
        }
        Ok(())
    }

    /// Port of gxr_studio/raw/dng.py:163 Dng._check_window (exact `BigInt` arithmetic to match
    /// Python `int` without saturation or overflow).
    fn check_window(
        &mut self,
        active: [BigInt; 4],
        crop_origin: (BigInt, BigInt),
        crop_size: (BigInt, BigInt),
        cfa_shape: &[i64],
    ) -> PyResult<()> {
        let [top, left, bottom, right] = active;
        let zero = BigInt::zero();
        let (height, width) = (BigInt::from_i64(self.height), BigInt::from_i64(self.width));
        if !(zero <= top
            && top < bottom
            && bottom <= height
            && zero <= left
            && left < right
            && right <= width)
        {
            return Err(PyErr::Value(format!(
                "ActiveArea ({top}, {left}, {bottom}, {right}) outside the {}x{} raw plane",
                self.width, self.height
            )));
        }
        let y0 = top.add(&crop_origin.1);
        let x0 = left.add(&crop_origin.0);
        let (w, h) = (&crop_size.0, &crop_size.1);
        if !h.is_positive() || !w.is_positive() || y0.add(h) > bottom || x0.add(w) > right {
            return Err(PyErr::Value(format!(
                "DefaultCrop outside the ActiveArea: ({y0}, {x0}, {h}, {w})"
            )));
        }
        // `0 <= top < bottom <= self.height` and `0 <= left < right <= self.width` guarantee `i64`.
        self.active = [
            top.saturating_to_i64(),
            left.saturating_to_i64(),
            bottom.saturating_to_i64(),
            right.saturating_to_i64(),
        ];
        if let (Some(co_x), Some(co_y), Some(cs_x), Some(cs_y)) = (
            crop_origin.0.to_i64(),
            crop_origin.1.to_i64(),
            crop_size.0.to_i64(),
            crop_size.1.to_i64(),
        ) {
            self.crop_origin = (co_x, co_y);
            self.crop_size = (cs_x, cs_y);
            self.crop_exact = None;
        } else {
            self.crop_origin = (
                crop_origin.0.saturating_to_i64(),
                crop_origin.1.saturating_to_i64(),
            );
            self.crop_size = (
                crop_size.0.saturating_to_i64(),
                crop_size.1.saturating_to_i64(),
            );
            self.crop_exact = Some(([crop_origin.0, crop_origin.1], [crop_size.0, crop_size.1]));
        }
        if cfa_shape != [2, 2] {
            return Err(PyErr::NotImplemented(format!(
                "CFA repeat {}",
                py_int_tuple_repr(cfa_shape)
            )));
        }
        Ok(())
    }

    /// Exact parity `(x_odd, y_odd)` of `crop_origin` relative to `ActiveArea`.
    pub(crate) fn crop_origin_parity(&self) -> (usize, usize) {
        if let Some(([co_x, co_y], _)) = &self.crop_exact {
            (usize::from(co_x.is_odd()), usize::from(co_y.is_odd()))
        } else {
            (
                usize::from((self.crop_origin.0 & 1) != 0),
                usize::from((self.crop_origin.1 & 1) != 0),
            )
        }
    }

    /// Port of gxr_studio/raw/dng.py:216 Dng.crop_window: (y0, x0, h, w) in raw-plane coordinates.
    pub fn crop_window(&self) -> (i64, i64, i64, i64) {
        (
            self.active[0].saturating_add(self.crop_origin.1),
            self.active[1].saturating_add(self.crop_origin.0),
            self.crop_size.1,
            self.crop_size.0,
        )
    }

    /// `self.endian`: `"big"` or `"little"`.
    pub fn endian(&self) -> &'static str {
        if self.big_endian { "big" } else { "little" }
    }

    /// `self._strips`: (StripOffsets, StripByteCounts) as Python holds them.
    pub fn strip_values(&self) -> (&[Scalar], &[Scalar]) {
        (&self.strips.0, &self.strips.1)
    }
}

#[cfg(test)]
mod tests {
    use super::Dng;

    /// Build a minimal valid little-endian DNG with DOUBLE-typed ActiveArea / DefaultCrop tags.
    fn synth_dng_with_doubles(
        width: u32,
        height: u32,
        active: Option<[f64; 4]>,
        crop_origin: Option<[f64; 2]>,
        crop_size: Option<[f64; 2]>,
    ) -> Vec<u8> {
        let mut entries: Vec<(u16, u16, u32, Vec<u8>)> = vec![
            (254, 4, 1, 0u32.to_le_bytes().to_vec()),
            (256, 4, 1, width.to_le_bytes().to_vec()),
            (257, 4, 1, height.to_le_bytes().to_vec()),
            (258, 3, 1, 16u16.to_le_bytes().to_vec()),
            (259, 3, 1, 1u16.to_le_bytes().to_vec()),
            (262, 3, 1, 32803u16.to_le_bytes().to_vec()),
            (277, 3, 1, 1u16.to_le_bytes().to_vec()),
            (278, 4, 1, height.to_le_bytes().to_vec()),
            (
                33421,
                3,
                2,
                [2u16, 2].iter().flat_map(|v| v.to_le_bytes()).collect(),
            ),
            (33422, 1, 4, vec![0, 1, 1, 2]),
            (50706, 1, 4, vec![1, 4, 0, 0]),
        ];
        if let Some(a) = active {
            entries.push((
                50829,
                12,
                4,
                a.iter().flat_map(|v| v.to_le_bytes()).collect(),
            ));
        }
        if let Some(co) = crop_origin {
            entries.push((
                50719,
                12,
                2,
                co.iter().flat_map(|v| v.to_le_bytes()).collect(),
            ));
        }
        if let Some(cs) = crop_size {
            entries.push((
                50720,
                12,
                2,
                cs.iter().flat_map(|v| v.to_le_bytes()).collect(),
            ));
        }
        let strip_len = width * height * 2;
        entries.push((279, 4, 1, strip_len.to_le_bytes().to_vec()));
        entries.push((273, 4, 1, 0u32.to_le_bytes().to_vec()));
        entries.sort_by_key(|e| e.0);

        let ifd_offset = 8usize;
        let ifd_size = 2 + entries.len() * 12 + 4;
        let mut extra = Vec::new();
        let mut encoded_entries = Vec::with_capacity(entries.len());
        let extra_base = ifd_offset + ifd_size;
        for (tag, typ, count, bytes) in entries {
            if tag == 273 {
                encoded_entries.push((tag, typ, count, [0u8; 4], true));
            } else if bytes.len() <= 4 {
                let mut inline = [0u8; 4];
                inline[..bytes.len()].copy_from_slice(&bytes);
                encoded_entries.push((tag, typ, count, inline, false));
            } else {
                let off = (extra_base + extra.len()) as u32;
                extra.extend_from_slice(&bytes);
                encoded_entries.push((tag, typ, count, off.to_le_bytes(), false));
            }
        }
        let strip_offset = (extra_base + extra.len()) as u32;
        let mut buf = Vec::new();
        buf.extend_from_slice(b"II");
        buf.extend_from_slice(&42u16.to_le_bytes());
        buf.extend_from_slice(&(ifd_offset as u32).to_le_bytes());
        buf.extend_from_slice(&(encoded_entries.len() as u16).to_le_bytes());
        for (tag, typ, count, val_bytes, is_strip_off) in encoded_entries {
            buf.extend_from_slice(&tag.to_le_bytes());
            buf.extend_from_slice(&typ.to_le_bytes());
            buf.extend_from_slice(&count.to_le_bytes());
            if is_strip_off {
                buf.extend_from_slice(&strip_offset.to_le_bytes());
            } else {
                buf.extend_from_slice(&val_bytes);
            }
        }
        buf.extend_from_slice(&0u32.to_le_bytes());
        buf.extend_from_slice(&extra);
        buf.resize(buf.len() + strip_len as usize, 0);
        buf
    }

    #[test]
    fn open_rejects_extreme_crop_origin_and_size_without_overflow() {
        let big = (1u64 << 62) as f64;
        let bytes = synth_dng_with_doubles(4, 4, None, Some([big, 0.0]), Some([big, 4.0]));
        let err = Dng::open(&bytes, "big-crop.dng").expect_err("must reject 2^62 + 2^62 overflow");
        assert_eq!(err.kind, "raw_decode", "unexpected error: {err:?}");
        assert!(err.message.contains("DefaultCrop outside the ActiveArea"));
    }

    #[test]
    fn open_rejects_extreme_active_area_without_overflow() {
        let big = (1u64 << 62) as f64;
        let bytes = synth_dng_with_doubles(4, 4, Some([0.0, -big, 4.0, big]), None, None);
        let err =
            Dng::open(&bytes, "big-active.dng").expect_err("must reject active area overflow");
        assert_eq!(err.kind, "raw_decode", "unexpected error: {err:?}");
        assert!(err.message.contains("ActiveArea"));
    }

    #[test]
    fn open_rejects_active_plus_crop_origin_overflow() {
        // active top=1024, crop_origin.y = 2^63 - 1024 (exact f64: 9223372036854774784)
        let origin_y = ((1u64 << 63) - 1024) as f64;
        let bytes = synth_dng_with_doubles(
            4,
            2048,
            Some([1024.0, 0.0, 1028.0, 4.0]),
            Some([0.0, origin_y]),
            Some([4.0, 4.0]),
        );
        let err =
            Dng::open(&bytes, "origin-sum.dng").expect_err("must reject top + origin overflow");
        assert_eq!(err.kind, "raw_decode", "unexpected error: {err:?}");
        assert!(err.message.contains("DefaultCrop outside the ActiveArea"));
    }

    #[test]
    fn open_matches_python_exact_text_beyond_i128_and_overflow_default_size() {
        let bytes = synth_dng_with_doubles(
            8,
            8,
            Some([1.0, 0.0, 8.0, 8.0]),
            Some([0.0, 1e40]),
            Some([4.0, 4.0]),
        );
        let err = Dng::open(&bytes, "e40.dng").expect_err("must reject 1e40 origin");
        assert_eq!(
            err.message,
            "不是可识别的 GXR DNG（ValueError: DefaultCrop outside the ActiveArea: (10000000000000000303786028427003666890753, 0, 4, 4)）"
        );

        let bytes_ovf = synth_dng_with_doubles(8, 8, Some([0.0, -1e308, 8.0, 1e308]), None, None);
        let err_ovf = Dng::open(&bytes_ovf, "ovf.dng").expect_err("must overflow default cs");
        assert_eq!(err_ovf.kind, "unexpected");
        assert_eq!(
            err_ovf.message,
            "OverflowError: int too large to convert to float"
        );
    }

    #[test]
    fn open_accepts_neg_2_63_origin_matching_python_while_demosaic_rejects() {
        let bytes = synth_dng_with_doubles(
            8,
            8,
            None,
            Some([0.0, -9_223_372_036_854_775_808.0]),
            Some([8.0, 9_223_372_036_854_775_808.0]),
        );
        let dng = Dng::open(&bytes, "neg63.dng").expect("open_dng must accept like Python");
        let summary = dng.summary().render();
        assert!(summary.contains("\"default_crop_origin_xy\":[0,-9223372036854775808]"));
        assert!(summary.contains("\"default_crop_size_wh\":[8,9223372036854775808]"));
        assert!(crate::demosaic::check_crop_window(&dng).is_err());
    }
}
