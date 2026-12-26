//! Port of gxr_studio/lut/scene.py lines 1–106: `ANCHOR`, `SceneError`, `SceneColour`,
//! `scene_colour`.

use crate::colorimetry::{ColourTags, DngColour, white_from_neutral, xy_to_cct};
use crate::dng::Dng;
use crate::error::CoreError;
use crate::linalg::{Mat3, matmul, matvec};
use crate::pyrepr::py_int;
use crate::tiff::{Ifd, Tiff, val};

/// Port of gxr_studio/lut/scene.py:26 ANCHOR (`u_m`, `f`): the fixed mid-grey anchor.
pub const ANCHOR_U_M: f64 = 0.10250885;
/// Port of gxr_studio/lut/scene.py:26 ANCHOR (`f`).
pub const ANCHOR_F: f64 = -0.0022470695785486096;

/// 28mm experimental GR IV bridge matrix M_emp6 (row sums = 1.0, neutral preserving).
pub const GR4_BRIDGE_M_EMP6: Mat3 = [
    [
        0.9582794705906009,
        0.11215707908464392,
        -0.07043654967524485,
    ],
    [0.02812754108374896, 0.9327042680140216, 0.03916819090222945],
    [
        0.005015911787145105,
        0.0006821175798707984,
        0.9943019706329841,
    ],
];
/// 28mm -> GR IV channel response ratio D28 (G = 1).
pub const GR4_BRIDGE_D28: [f64; 3] = [0.6950706092305118, 1.0, 0.8581530195443623];
/// GR IV DNG ColorMatrix1 (StdA, illuminant 17).
pub const GR4_DNG_COLOR_MATRIX_1: Mat3 = [
    [0.7112274169921875, -0.2922515869140625, -0.032440185546875],
    [-0.3809967041015625, 0.997039794921875, 0.44677734375],
    [-0.010894775390625, 0.0342864990234375, 0.6999053955078125],
];
/// GR IV DNG ColorMatrix2 (D65, illuminant 21).
pub const GR4_DNG_COLOR_MATRIX_2: Mat3 = [
    [0.6539459228515625, -0.15106201171875, -0.0828399658203125],
    [-0.461395263671875, 1.2727813720703125, 0.20654296875],
    [-0.0644073486328125, 0.1438140869140625, 0.5722503662109375],
];
pub const GR4_CCT_OFF_LOW: f64 = 3600.0;
pub const GR4_CCT_FULL_LOW: f64 = 4200.0;
pub const GR4_CCT_FULL_HIGH: f64 = 5200.0;
pub const GR4_CCT_OFF_HIGH: f64 = 6500.0;

/// Port of `gxr_studio/lut/scene.py:gr4_bridge_weight`.
pub fn gr4_bridge_weight(cct_k: f64) -> f64 {
    if !cct_k.is_finite() || cct_k <= GR4_CCT_OFF_LOW || cct_k >= GR4_CCT_OFF_HIGH {
        return 0.0;
    }
    if cct_k < GR4_CCT_FULL_LOW {
        return (cct_k - GR4_CCT_OFF_LOW) / (GR4_CCT_FULL_LOW - GR4_CCT_OFF_LOW);
    }
    if cct_k <= GR4_CCT_FULL_HIGH {
        return 1.0;
    }
    (GR4_CCT_OFF_HIGH - cct_k) / (GR4_CCT_OFF_HIGH - GR4_CCT_FULL_HIGH)
}

/// Port of gxr_studio/lut/scene.py:32 SceneError. As a `CoreError` its kind is `"scene"`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SceneError {
    /// `no_neutral`, `bad_matrix`, `no_matrix` or `bad_colour`.
    pub code: &'static str,
    pub message: &'static str,
}

impl From<SceneError> for CoreError {
    fn from(e: SceneError) -> Self {
        CoreError::new("scene", e.message)
    }
}

const NO_NEUTRAL: SceneError = SceneError {
    code: "no_neutral",
    message: "这张 RAW 没有白平衡信息，不能用来换算 Log 调色文件",
};
const BAD_MATRIX: SceneError = SceneError {
    code: "bad_matrix",
    message: "这张 RAW 的色彩矩阵无效，不能用来换算 Log 调色文件",
};
const NO_MATRIX: SceneError = SceneError {
    code: "no_matrix",
    message: "这张 RAW 没有色彩矩阵，不能用来换算 Log 调色文件",
};
const BAD_COLOUR: SceneError = SceneError {
    code: "bad_colour",
    message: "这张 RAW 的颜色换算出现无效值，不能用来换算 Log 调色文件",
};

/// Port of gxr_studio/lut/scene.py:39 SceneColour: AsShotNeutral and camera → XYZ(D65).
#[derive(Clone, Debug, PartialEq)]
pub struct SceneColour {
    pub neutral: [f64; 3],
    pub matrix: Mat3,
}

impl SceneColour {
    /// Port of gxr_studio/lut/scene.py:45 SceneColour.xyz for one code triple.
    pub fn xyz(&self, codes: &[f64; 3]) -> Result<[f64; 3], SceneError> {
        if !codes.iter().all(|v| v.is_finite()) {
            return Err(BAD_COLOUR);
        }
        let (u, f) = (ANCHOR_U_M, ANCHOR_F);
        let white = matvec(&self.matrix, &self.neutral);
        let scale = 0.18 / ((u - f) * white[1]);
        let raw: [f64; 3] = std::array::from_fn(|i| {
            (codes[i].min(crate::codes::CODE_MAX) / crate::codes::CODE_MAX - f) * self.neutral[i]
        });
        let out = matvec(&self.matrix, &raw).map(|v| v * scale);
        if out.iter().all(|v| v.is_finite()) {
            Ok(out)
        } else {
            Err(BAD_COLOUR)
        }
    }
}

/// Why `scene_colour` failed: a `SceneError`, or something Python would let escape.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SceneFailure {
    Scene(SceneError),
    Unexpected(CoreError),
}

/// `mat(tag)` inside scene_colour: absent → None; wrong size or non-finite → bad_matrix.
fn mat(root: &Ifd, tag: u16) -> Result<Option<Mat3>, SceneFailure> {
    let Some(v) = val(root, tag) else {
        return Ok(None);
    };
    let m = v.as_f64().map_err(|e| {
        SceneFailure::Unexpected(CoreError::new(
            "unexpected",
            format!("{}: {}", e.type_name(), e.text()),
        ))
    })?;
    if m.len() != 9 || !m.iter().all(|x| x.is_finite()) {
        return Err(SceneFailure::Scene(BAD_MATRIX));
    }
    Ok(Some(std::array::from_fn(|i| {
        std::array::from_fn(|j| m[3 * i + j])
    })))
}

fn illuminant(root: &Ifd, tag: u16) -> Result<i64, SceneFailure> {
    let first = match val(root, tag) {
        Some(v) => v.first(),
        None => Ok(crate::pyrepr::Scalar::Int(0)),
    };
    first.and_then(|s| py_int(&s)).map_err(|e| {
        SceneFailure::Unexpected(CoreError::new(
            "unexpected",
            format!("{}: {}", e.type_name(), e.text()),
        ))
    })
}

fn apply_gr4_bridge(neutral: [f64; 3], matrix: Mat3, white: [f64; 2], white_y: f64) -> SceneColour {
    let Ok((cct_k, _)) = xy_to_cct(&white) else {
        return SceneColour { neutral, matrix };
    };
    let alpha = gr4_bridge_weight(cct_k);
    if alpha <= 0.0 {
        return SceneColour { neutral, matrix };
    }
    let n_gxr = [neutral[0] / neutral[1], 1.0, neutral[2] / neutral[1]];
    let n_gr4 = [
        n_gxr[0] * GR4_BRIDGE_D28[0],
        n_gxr[1] * GR4_BRIDGE_D28[1],
        n_gxr[2] * GR4_BRIDGE_D28[2],
    ];
    let gr4_tags = ColourTags {
        color_matrix: [Some(GR4_DNG_COLOR_MATRIX_1), Some(GR4_DNG_COLOR_MATRIX_2)],
        camera_calibration: [None, None],
        forward_matrix: [None, None],
        illuminant: [17, 21],
        analog_balance: vec![1.0, 1.0, 1.0],
    };
    let solved = (|| {
        let gr4_col = DngColour::new(&gr4_tags)?;
        let white_gr4 = white_from_neutral(&gr4_col, &n_gr4)?;
        let m_gr4 = gr4_col.camera_to_xyz(&white_gr4)?;
        Ok::<_, crate::colorimetry::ColourError>(m_gr4)
    })();
    let Ok(m_gr4) = solved else {
        return SceneColour { neutral, matrix };
    };
    let m_gr4_n: Mat3 = std::array::from_fn(|i| std::array::from_fn(|j| m_gr4[i][j] * n_gr4[j]));
    let y_gr4 = m_gr4_n[1][0] + m_gr4_n[1][1] + m_gr4_n[1][2];
    if !(m_gr4_n.iter().flatten().all(|v| v.is_finite()) && y_gr4.is_finite() && y_gr4 > 0.0) {
        return SceneColour { neutral, matrix };
    }
    let m_gr4_norm: Mat3 = std::array::from_fn(|i| std::array::from_fn(|j| m_gr4_n[i][j] / y_gr4));
    let w_b = matmul(&m_gr4_norm, &GR4_BRIDGE_M_EMP6);
    let w: Mat3 = if alpha >= 1.0 {
        w_b
    } else {
        let w_a: Mat3 =
            std::array::from_fn(|i| std::array::from_fn(|j| matrix[i][j] * neutral[j] / white_y));
        std::array::from_fn(|i| {
            std::array::from_fn(|j| (1.0 - alpha) * w_a[i][j] + alpha * w_b[i][j])
        })
    };
    let w_y = w[1][0] + w[1][1] + w[1][2];
    if !(w.iter().flatten().all(|v| v.is_finite()) && w_y.is_finite() && w_y > 0.0) {
        return SceneColour { neutral, matrix };
    }
    SceneColour {
        neutral: [1.0, 1.0, 1.0],
        matrix: w,
    }
}

/// Port of gxr_studio/lut/scene.py:scene_colour with optional 28mm GR IV bridge.
pub fn scene_colour_with_bridge(
    dng: &Dng<'_>,
    gr4_bridge: bool,
    unit: Option<&str>,
) -> Result<SceneColour, SceneFailure> {
    let neutral = match &dng.as_shot_neutral {
        Some(n) if n.iter().all(|v| v.is_finite()) && !n.iter().any(|&v| v <= 0.0) => n.clone(),
        _ => return Err(SceneFailure::Scene(NO_NEUTRAL)),
    };
    let unexpected = |e: crate::error::PyErr| {
        SceneFailure::Unexpected(CoreError::new(
            "unexpected",
            format!("{}: {}", e.type_name(), e.text()),
        ))
    };
    let t = Tiff::new(dng.data).map_err(unexpected)?;
    let root = t.ifd(i64::from(t.root), None).map_err(unexpected)?;
    let tags = ColourTags {
        color_matrix: [mat(&root, 50721)?, mat(&root, 50722)?],
        camera_calibration: [mat(&root, 50723)?, mat(&root, 50724)?],
        forward_matrix: [mat(&root, 50964)?, mat(&root, 50965)?],
        illuminant: [illuminant(&root, 50778)?, illuminant(&root, 50779)?],
        analog_balance: match val(&root, 50727) {
            Some(v) => v.as_f64().map_err(unexpected)?,
            None => vec![1.0, 1.0, 1.0],
        },
    };
    if tags.color_matrix.iter().all(Option::is_none) {
        return Err(SceneFailure::Scene(NO_MATRIX));
    }
    let bad = SceneFailure::Scene(BAD_MATRIX);
    let solved = (|| {
        let col = DngColour::new(&tags)?;
        let white = white_from_neutral(&col, &neutral)?;
        let matrix = col.camera_to_xyz(&white)?;
        Ok::<_, crate::colorimetry::ColourError>((white, matrix))
    })();
    let Ok((white, matrix)) = solved else {
        return Err(bad);
    };
    let neutral: [f64; 3] = match neutral.as_slice() {
        [a, b, c] => [*a, *b, *c],
        _ => return Err(bad),
    };
    let white_y = matvec(&matrix, &neutral)[1];
    if !(white.iter().all(|v| v.is_finite()) && matrix.iter().flatten().all(|v| v.is_finite())) {
        return Err(bad);
    }
    if !(white_y.is_finite() && white_y > 0.0) {
        return Err(bad);
    }
    if gr4_bridge && unit == Some("qlaunch") {
        return Ok(apply_gr4_bridge(neutral, matrix, white, white_y));
    }
    Ok(SceneColour { neutral, matrix })
}

/// Port of gxr_studio/lut/scene.py:57 scene_colour.
pub fn scene_colour(dng: &Dng<'_>) -> Result<SceneColour, SceneFailure> {
    scene_colour_with_bridge(dng, false, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xyz_caps_above_code_max_and_rejects_nonfinite() {
        let col = SceneColour {
            neutral: [0.5, 1.0, 0.7],
            matrix: [[0.8, 0.1, 0.05], [0.2, 0.75, 0.05], [0.02, 0.1, 0.9]],
        };
        let at_cap = col.xyz(&[4095.0, 4095.0, 4095.0]).unwrap();
        let over = col.xyz(&[7200.0, 4095.0, 5800.0]).unwrap();
        assert_eq!(at_cap, over);
        assert_eq!(col.xyz(&[f64::NAN, 100.0, 100.0]), Err(BAD_COLOUR));
        assert_eq!(col.xyz(&[f64::INFINITY, 100.0, 100.0]), Err(BAD_COLOUR));
        assert_eq!(col.xyz(&[f64::NEG_INFINITY, 100.0, 100.0]), Err(BAD_COLOUR));
    }

    #[test]
    fn gr4_bridge_weight_matches_cct_window() {
        assert_eq!(gr4_bridge_weight(f64::NAN), 0.0);
        assert_eq!(gr4_bridge_weight(3000.0), 0.0);
        assert_eq!(gr4_bridge_weight(3600.0), 0.0);
        assert!((gr4_bridge_weight(3900.0) - 0.5).abs() < 1e-12);
        assert_eq!(gr4_bridge_weight(4200.0), 1.0);
        assert_eq!(gr4_bridge_weight(4842.7), 1.0);
        assert_eq!(gr4_bridge_weight(5200.0), 1.0);
        assert!((gr4_bridge_weight(5850.0) - 0.5).abs() < 1e-12);
        assert_eq!(gr4_bridge_weight(6500.0), 0.0);
        assert_eq!(gr4_bridge_weight(7500.0), 0.0);
    }
}
