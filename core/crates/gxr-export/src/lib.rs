//! Full-resolution export: HDR track ([`hdr_track`]), source photo metadata ([`meta`]), the
//! export base picture ([`source`]) and the export pipeline ([`pipeline`])
//! (`gxr_studio/export.py`, `finish/serve.py`, `finish/hdr_export.py`, `docs/mobile.md`).
//!
//! Provides [`hdr_track`] (`begin`/`warp`/`box`/`crop`/`stamp`/`frame`/`finish`), [`meta`] (source
//! EXIF extraction, photo display text, JPEG/DNG metadata, embedded DNG preview location),
//! [`source`] and [`pipeline`] (`export_prepare` / `export_complete` / `output_sizes`).
#![forbid(unsafe_code)]

pub mod creative;
pub mod dual;
pub mod hdr_track;
pub mod meta;
pub mod off_image;
pub mod pipeline;
pub mod source;

pub use hdr_track::{
    FinishOutput, HdrTrackState, NO_RAW, NOT_JPEG, ToGridOutput, begin, box_track,
    checked_box_dim_f64, checked_box_offset_f64, checked_dim_f64, checked_factor_f64,
    checked_nonneg_u64_f64, crop_track, finish, frame_track, parse_params_opt, parse_rect4_json,
    stamp_track, to_grid, warp_track,
};
