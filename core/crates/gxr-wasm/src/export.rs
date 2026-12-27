//! Export exports. Owner: wave-2 export (export-meta: `export_meta_*`; export-pipeline:
//! `export_plan`, `export_prepare`, `export_complete`, `export_output_sizes`).
//!
//! Each export calls `gxr_export::pipeline::api`, the same code `gxr-cli export-run-*` runs, and
//! returns the same JSON text the CLI prints. Sizes and options arrive as `f64` and are checked
//! before they are narrowed (UNIT-COMMON "WASM number parameters").

use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

use gxr_export::meta::{
    DEFAULT_NOW_YEAR, dng_preview_location, photo_meta_from_bytes, read_source_exif,
};
use gxr_export::pipeline::api::{self, Picture, PrepareArgs, SizesArgs, SourceFiles};
use gxr_export::pipeline::{self, ExportFail, ExportOpts};
use gxr_export::source::pack_from_index;
use gxr_frame::{Fonts, fonts_from_pack};
use gxr_raw::sha256::sha256_hex;
use gxr_raw::{Json, error_json};

pub(crate) fn rejected(fail: ExportFail) -> JsValue {
    JsValue::from_str(&fail.to_json().render())
}

pub(crate) fn fonts(index: &str, pack: &[u8]) -> Result<Fonts, JsValue> {
    if index.trim().is_empty() && pack.is_empty() {
        return Ok(Fonts::new());
    }
    fonts_from_pack(index, pack).map_err(|e| rejected(e.into()))
}

/// `export_prepare`'s canvas (background and photo, no ink) and its JSON.
#[wasm_bindgen]
pub struct ExportPrepared {
    width: f64,
    height: f64,
    canvas: Vec<u8>,
    json: String,
    hdr_layer: Vec<f32>,
}

#[wasm_bindgen]
impl ExportPrepared {
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> f64 {
        self.width
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> f64 {
        self.height
    }

    /// The canvas, row-major RGB `(height * width * 3)`.
    pub fn canvas(&self) -> Vec<u8> {
        self.canvas.clone()
    }

    /// `{"original", "prepared": {"canvas", "frame", "stamp", "stamp_on", "photo", "labels", "state"}}`.
    pub fn json(&self) -> String {
        self.json.clone()
    }

    /// The HDR track's float32 `(h, w, 2)` layer (`state.hdr.shape`), empty when HDR was not
    /// asked for or the track is inactive. Pass it back to `export_complete`.
    pub fn hdr_layer(&self) -> Vec<f32> {
        self.hdr_layer.clone()
    }
}

/// The finished file and its JSON.
#[wasm_bindgen]
pub struct ExportCompleted {
    file: Vec<u8>,
    json: String,
}

#[wasm_bindgen]
impl ExportCompleted {
    pub fn file(&self) -> Vec<u8> {
        self.file.clone()
    }

    /// `{"result": {...ExportResult fields}, "sha256"}`.
    pub fn json(&self) -> String {
        self.json.clone()
    }
}

/// Inked export canvas and HDR photo-stamp mask returned by [`export_ink`].
#[wasm_bindgen]
pub struct ExportInked {
    width: f64,
    height: f64,
    mask_width: f64,
    mask_height: f64,
    exact: bool,
    canvas: Vec<u8>,
    stamp_mask: Vec<u8>,
    json: String,
}

#[wasm_bindgen]
impl ExportInked {
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> f64 {
        self.width
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> f64 {
        self.height
    }

    #[wasm_bindgen(getter)]
    pub fn mask_width(&self) -> f64 {
        self.mask_width
    }

    #[wasm_bindgen(getter)]
    pub fn mask_height(&self) -> f64 {
        self.mask_height
    }

    #[wasm_bindgen(getter)]
    pub fn exact(&self) -> bool {
        self.exact
    }

    pub fn json(&self) -> String {
        self.json.clone()
    }

    /// Move out the inked RGB canvas (`height * width * 3`) without cloning.
    pub fn canvas(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.canvas)
    }

    /// Move out the HDR photo-stamp mask (`mask_height * mask_width`), empty when unneeded.
    pub fn stamp_mask(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.stamp_mask)
    }
}

/// Apply frame backdrop/items, stamp, and HDR stamp mask to the canvas from `export_prepare`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn export_ink(
    canvas: Vec<u8>,
    width: f64,
    height: f64,
    prepared_json: &str,
    font_index: &str,
    font_pack: &[u8],
    logo_index: &str,
    logo_blob: &[u8],
) -> Result<ExportInked, JsValue> {
    let inked = pipeline::export_ink(
        canvas,
        width,
        height,
        prepared_json.as_bytes(),
        font_index,
        font_pack,
        logo_index,
        logo_blob,
    )
    .map_err(rejected)?;
    let json = format!(
        "{}\n",
        Json::object([
            ("width", Json::Int(inked.width as i64)),
            ("height", Json::Int(inked.height as i64)),
            ("mask_width", Json::Int(inked.mask_width as i64)),
            ("mask_height", Json::Int(inked.mask_height as i64)),
            ("exact", Json::Bool(inked.exact)),
        ])
        .render()
    );
    Ok(ExportInked {
        width: inked.width as f64,
        height: inked.height as f64,
        mask_width: inked.mask_width as f64,
        mask_height: inked.mask_height as f64,
        exact: inked.exact,
        canvas: inked.canvas,
        stamp_mask: inked.stamp_mask,
        json,
    })
}

/// `serve._plan`: `{"original": true}` when the export is the untouched camera JPG, so the
/// caller knows to pass the decoded camera JPG to `export_prepare` instead of `color_image`'s
/// picture.
#[wasm_bindgen]
pub fn export_plan(shot: &str, side: &str, defaults: &str, base: &str) -> Result<String, JsValue> {
    api::plan_json(shot.as_bytes(), side.as_bytes(), defaults.as_bytes(), base)
        .map(|j| format!("{}\n", j.render()))
        .map_err(rejected)
}

/// An empty picture means "not given".
pub(crate) fn pic(data: &[u8], width: f64, height: f64) -> Option<Picture<'_>> {
    (!data.is_empty()).then_some(Picture {
        data,
        width,
        height,
    })
}

/// `export_prepare`. Source inputs follow export-source: empty bytes mean "not given".
/// `library` is `GXRFX.BIN` and comes right after `dat`; empty means the card has no library.
/// `jpg` is the decoded camera JPG (`createImageBitmap`) and `jpg_bytes` its original file
/// (hdr-track's capture check); `preview` the decoded embedded preview. The calibration pack is
/// `calib_index` (`[[name, bytes], ...]`) over `calib_blob`. `long_edge` is `undefined` for
/// the original size. `mtime_ms` is the source file's `lastModified` (`undefined` if unknown) and
/// `tz_offset_min` the zone offset east of UTC at that moment.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn export_prepare(
    shot: &str,
    side: &str,
    defaults: &str,
    layout: &str,
    base: &str,
    quality: f64,
    long_edge: Option<f64>,
    hdr: bool,
    font_index: &str,
    font_pack: &[u8],
    dat: &[u8],
    library: &[u8],
    entry: &[u8],
    calib_index: &str,
    calib_blob: &[u8],
    binding: &str,
    dng: &[u8],
    jpg_bytes: &[u8],
    cube: &[u8],
    space: &str,
    jpg: &[u8],
    jpg_width: f64,
    jpg_height: f64,
    preview: &[u8],
    preview_width: f64,
    preview_height: f64,
    mtime_ms: Option<f64>,
    tz_offset_min: f64,
) -> Result<ExportPrepared, JsValue> {
    let fonts = fonts(font_index, font_pack)?;
    let pack = if calib_index.trim().is_empty() && calib_blob.is_empty() {
        None
    } else {
        Some(pack_from_index(calib_index.as_bytes(), calib_blob).map_err(|e| rejected(e.into()))?)
    };
    let files = SourceFiles {
        dat,
        library,
        entry,
        pack: pack.as_ref(),
        binding,
        dng,
        jpg_bytes,
        cube,
        space,
        mtime_ms,
        tz_offset_min,
    };
    let args = PrepareArgs {
        shot: shot.as_bytes(),
        side: side.as_bytes(),
        defaults: defaults.as_bytes(),
        layout: layout.as_bytes(),
        base,
        opts: ExportOpts {
            quality,
            long_edge,
            hdr,
        },
    };
    let out = api::prepare(
        &args,
        &files,
        pic(jpg, jpg_width, jpg_height),
        pic(preview, preview_width, preview_height),
        &fonts,
    )
    .map_err(rejected)?;
    Ok(prepared(out))
}

pub(crate) fn prepared(out: api::PrepareOut) -> ExportPrepared {
    // The CLI prints the same text with `println!`.
    let json = format!(
        "{}\n",
        Json::object([
            ("original", Json::Bool(out.original)),
            ("prepared", out.json)
        ])
        .render()
    );
    ExportPrepared {
        width: out.canvas.width as f64,
        height: out.canvas.height as f64,
        canvas: out.canvas.data,
        json,
        hdr_layer: out.hdr_layer.unwrap_or_default(),
    }
}

/// `export_complete` (SDR): the inked canvas, `prepared.state` and the bytes of the source file
/// `state.source` names (the camera JPG, or the DNG), whose EXIF export-meta reads. With HDR:
/// `hdr_layer` from `export_prepare` and the browser's stamp mask (`mask_width × mask_height`
/// bytes, non-zero where the stamp changed a black or white photo; empty when no stamp is on the
/// photo).
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn export_complete(
    canvas: Vec<u8>,
    width: f64,
    height: f64,
    state: &str,
    source: &[u8],
    hdr_layer: Vec<f32>,
    stamp_mask: Vec<u8>,
    mask_width: f64,
    mask_height: f64,
) -> Result<ExportCompleted, JsValue> {
    let done = api::complete_owned(
        canvas,
        width,
        height,
        state.as_bytes(),
        api::ExifSource::File(source),
        Some(api::HdrArgsOwned {
            layer: hdr_layer,
            mask: stamp_mask,
            mask_width,
            mask_height,
        }),
    )
    .map_err(rejected)?;
    let json = format!(
        "{}\n",
        Json::object([
            ("result", done.result),
            ("sha256", Json::str(sha256_hex(&done.file))),
        ])
        .render()
    );
    Ok(ExportCompleted {
        file: done.file,
        json,
    })
}

/// `finish/sizes.output_sizes` for a source of `width × height`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn export_output_sizes(
    width: f64,
    height: f64,
    side: &str,
    defaults: &str,
    layout: &str,
    rect: &str,
    preset: Option<String>,
    font_index: &str,
    font_pack: &[u8],
) -> Result<String, JsValue> {
    let fonts = fonts(font_index, font_pack)?;
    let args = SizesArgs {
        width,
        height,
        side: side.as_bytes(),
        defaults: defaults.as_bytes(),
        layout: layout.as_bytes(),
        rect: rect.as_bytes(),
        preset: preset.as_deref(),
    };
    api::sizes(&args, &fonts)
        .map(|j| format!("{}\n", j.render()))
        .map_err(rejected)
}

// ---- export-meta

fn meta_rejected(err: &gxr_raw::CoreError) -> JsValue {
    JsValue::from_str(&error_json(err).render())
}

/// Extract source EXIF `{base, sub}` JSON matching `gxr_studio/export.py:write_with_exif`.
#[wasm_bindgen]
pub fn export_meta_exif(bytes: &[u8]) -> Result<String, JsValue> {
    let text = read_source_exif(bytes).to_json().render();
    Ok(format!("{text}\n"))
}

/// Format frame metadata strings and ISO `taken` / `file_time` from JPG and/or DNG bytes.
///
/// `tz_offset_min` is minutes east of UTC (`local = UTC + tz_offset_min`).
#[wasm_bindgen]
pub fn export_meta_photo(
    jpg_or_null: Option<Vec<u8>>,
    dng_or_null: Option<Vec<u8>>,
    name: &str,
    mtime_ms: Option<f64>,
    tz_offset_min: Option<f64>,
) -> Result<String, JsValue> {
    let res = photo_meta_from_bytes(
        jpg_or_null.as_deref(),
        dng_or_null.as_deref(),
        name,
        mtime_ms,
        tz_offset_min.unwrap_or(0.0),
        DEFAULT_NOW_YEAR,
    )
    .map_err(|e| meta_rejected(&e))?;
    Ok(format!("{}\n", res.to_json().render()))
}

/// Find `{offset, length}` of the largest structurally selected embedded JPEG preview SubIFD in a DNG, or `null`.
/// Decoding (and rejecting corrupt JPEG payloads) stays with the caller.
#[wasm_bindgen]
pub fn export_meta_preview(dng: &[u8]) -> Result<String, JsValue> {
    let json = dng_preview_location(dng).map_or(Json::Null, |r| r.to_json());
    Ok(format!("{}\n", json.render()))
}

// ---- off-image (GXROFF.JPG)

/// 关机图生成结果：文件字节与元数据 JSON。
#[wasm_bindgen]
pub struct OffImageMade {
    file: Vec<u8>,
    json: String,
}

#[wasm_bindgen]
impl OffImageMade {
    pub fn file(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.file)
    }

    pub fn json(&self) -> String {
        self.json.clone()
    }
}

fn checked_off_dim(value: f64, name: &str) -> Result<u32, JsValue> {
    if !value.is_finite() || value.fract() != 0.0 || value < 1.0 || value > f64::from(u32::MAX) {
        let err = gxr_raw::CoreError::new("bad_image", format!("{name} 参数无效"));
        return Err(meta_rejected(&err));
    }
    Ok(value as u32)
}

/// 从转正后的 RGB 像素生成 640×480 关机图（铺满居中裁切 + 4:2:2 DRI 40 + 品质搜索 + 校验）。
#[wasm_bindgen]
pub fn off_image_make(rgb: &[u8], width: f64, height: f64) -> Result<OffImageMade, JsValue> {
    let w = checked_off_dim(width, "width")?;
    let h = checked_off_dim(height, "height")?;
    let made = gxr_export::off_image::make_off_image(rgb, w, h).map_err(|e| meta_rejected(&e))?;
    Ok(OffImageMade {
        json: format!("{}\n", made.meta_json().render()),
        file: made.data,
    })
}

/// 对任意字节执行 DAT 260 关机图严格校验，返回 `{ok, dat_state, errors}` JSON。
#[wasm_bindgen]
pub fn off_image_check(bytes: &[u8]) -> String {
    let chk = gxr_export::off_image::check_off_image(bytes);
    format!("{}\n", chk.to_json().render())
}

/// 将标准基线 4:2:2 + DRI 40 JPEG 重封装为相机关机图布局。
#[wasm_bindgen]
pub fn off_image_remux(bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
    gxr_export::off_image::remux_off_image(bytes).map_err(|e| meta_rejected(&e))
}
