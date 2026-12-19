//! Port of `gxr_studio/crop.py`, `gxr_studio/finish/geometry.py`, and `gxr_studio/gpu/box.py`.
//!
//! Frame and stamp layout is `gxr-frame`. Raster comes later.
#![forbid(unsafe_code)]

pub mod crop;
pub mod crop_edit;
pub mod geometry;
#[path = "box.rs"]
pub mod gpu_box;
pub mod ink;
pub mod ink_text;
pub mod raster;
pub mod resample;

pub use geometry::{Geometry, parse_geometry, warp, warp_u64, warp_valid, warp_valid_u64};
pub use gpu_box::{final_box, final_box_json, final_box_json_u64, final_box_u64};
pub use ink_text::frame::{draw_frame, inktext_frame_u64};
pub use ink_text::mark::{GxrMark, gxr_mark, gxr_mark_json, paint_logo_item, paint_logo_with_mark};
pub use ink_text::run::{FontPack, draw_run, draw_text_item, inktext_run_u64, text_ink};
pub use ink_text::stamp::{apply_stamp, inktext_stamp_u64, stamp_hdr_mask};
pub use ink_text::text::{inktext_batch_masks, inktext_draw_u64};
pub use raster::{
    FinishAdjust, FinishOptions, FinishUnframed, FrameCanvas, LogoKeyResult, apply_base,
    apply_extra, background, dehaze, denoise, detail, draw_frame_canvas, draw_frame_canvas_u64,
    finish_array_u64, finish_unframed, fit_logo_json, has_white_background, key_white,
    linear_to_srgb, prepare_logo_key, srgb_to_linear, stats_of, trim_ink, whites,
};
pub use resample::{Filter, Mode, resample_f32, resample_f32_u64, resample_u8, resample_u8_u64};
