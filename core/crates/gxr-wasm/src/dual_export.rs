//! One slot at a time. Take the RGB bytes and free the handle before the next decode.
use crate::export::{ExportPrepared, fonts, pic, prepared, rejected};
use gxr_export::dual::{self, ComposeArgs, slot_rgb};
use gxr_export::pipeline::api::SourceFiles;
use gxr_export::source::pack_from_index;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

#[wasm_bindgen]
pub struct DualSlotRgb {
    slot: dual::DualSlotRgb,
}

#[wasm_bindgen]
impl DualSlotRgb {
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> f64 {
        self.slot.rgb.width as f64
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> f64 {
        self.slot.rgb.height as f64
    }

    pub fn data(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.slot.rgb.data)
    }

    pub fn json(&self) -> String {
        self.slot.json().render()
    }
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn dual_export_render_slot(
    shot: &str,
    side: &str,
    base: &str,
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
) -> Result<DualSlotRgb, JsValue> {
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
        ..Default::default()
    };
    let slot = dual::dual_export_render_slot(
        shot.as_bytes(),
        side.as_bytes(),
        base,
        &files,
        pic(jpg, jpg_width, jpg_height),
        pic(preview, preview_width, preview_height),
    )
    .map_err(rejected)?;
    Ok(DualSlotRgb { slot })
}

/// Supply the effective primary photo's layout facts. Complete with an empty EXIF source.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn dual_export_compose_prepare(
    slot_a: Vec<u8>,
    wa: f64,
    ha: f64,
    slot_b: Vec<u8>,
    wb: f64,
    hb: f64,
    dual_spec_json: &str,
    shared_side_json: &str,
    defaults_json: &str,
    layout_json: &str,
    name: &str,
    quality: f64,
    long_edge: Option<f64>,
    font_index: &str,
    font_pack: &[u8],
) -> Result<ExportPrepared, JsValue> {
    let a = slot_rgb(slot_a, wa, ha).map_err(|e| rejected(e.into()))?;
    let b = slot_rgb(slot_b, wb, hb).map_err(|e| rejected(e.into()))?;
    let args = ComposeArgs {
        dual_spec: dual_spec_json.as_bytes(),
        shared_side: shared_side_json.as_bytes(),
        defaults: defaults_json.as_bytes(),
        layout: layout_json.as_bytes(),
        name,
        quality,
        long_edge,
    };
    dual::dual_export_compose_prepare(a, b, &args, &fonts(font_index, font_pack)?)
        .map(prepared)
        .map_err(rejected)
}
