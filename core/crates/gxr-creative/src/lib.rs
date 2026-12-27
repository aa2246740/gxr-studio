//! In-place creative filters and same-size two-photo compositions.
#![forbid(unsafe_code)]

mod dual;
mod grid;
mod halation;
mod hdf;
mod leak;
mod spec;
mod ycc;

pub use dual::{compose_dual_rgb, compose_dual_ycc422};
pub use spec::{CreativeKind, CreativeSpec, DualMode, DualSpec};

use grid::{Grid, Image};

fn apply(words: &mut [u32], width: usize, height: usize, spec: &CreativeSpec) {
    let grid = Grid::for_image(width, height);
    let mut image = Image {
        words,
        width,
        height,
    };
    match spec.kind {
        CreativeKind::None => {}
        CreativeKind::Hdf => hdf::apply(&mut image, grid, spec),
        CreativeKind::Halation => halation::apply(&mut image, grid, spec),
        CreativeKind::LightLeak => leak::apply(&mut image, grid, spec),
    }
}

pub fn apply_creative_ycc422(
    words: &mut [u32],
    width_words: usize,
    height: usize,
    spec: &CreativeSpec,
) {
    if spec.is_identity()
        || words.is_empty()
        || width_words.checked_mul(height) != Some(words.len())
    {
        return;
    }
    apply(words, width_words * 2, height, spec);
}

pub fn apply_creative_rgb(rgb: &mut [u8], width: usize, height: usize, spec: &CreativeSpec) {
    if spec.is_identity()
        || rgb.is_empty()
        || width
            .checked_mul(height)
            .and_then(|size| size.checked_mul(3))
            != Some(rgb.len())
    {
        return;
    }
    let mut words = ycc::from_rgb(rgb, width);
    apply(&mut words, width, height, spec);
    ycc::apply_changes(rgb, width, &words);
}

#[cfg(test)]
mod tests;
