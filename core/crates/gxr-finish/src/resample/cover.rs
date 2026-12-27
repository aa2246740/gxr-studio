//! Center-cover Lanczos with Pillow sample positions and 8-bit rounding.
//! Compute only the visible rows and columns. A thin crop rotated by 90 degrees can
//! otherwise require a resized intermediate many times larger than either photo.

use super::filters::precompute_range;
use super::{
    CoreError, Filter, check_dims_and_len, normalize_coeffs_8bpc, resample_horizontal_8bpc,
    resample_vertical_8bpc, too_big,
};

pub fn cover_rgb(
    src: &[u8],
    width: usize,
    height: usize,
    target_width: usize,
    target_height: usize,
) -> Result<Vec<u8>, CoreError> {
    let (w, h, tw, th) = (
        width as u64,
        height as u64,
        target_width as u64,
        target_height as u64,
    );
    check_dims_and_len(src.len(), w, h, 3, tw, th, 1)?;
    // Same half-up integer rounding as off_image::cover_size. Center crops round down.
    let (nw, nh) = if w * th >= h * tw {
        (((w * th + h / 2) / h).max(tw), th)
    } else {
        (tw, ((h * tw + w / 2) / w).max(th))
    };
    let axis = |input: usize, scaled: u64, visible: usize| {
        let size = usize::try_from(scaled).map_err(|_| too_big())?;
        let start = (size - visible) / 2;
        precompute_range(
            input,
            0.0,
            input as f32,
            size,
            Filter::Lanczos,
            start..start + visible,
        )
    };
    let x = axis(width, nw, target_width)?;
    let mut y = axis(height, nh, target_height)?;
    let first = y.bounds[0];
    let last = y.bounds[2 * target_height - 2] + y.bounds[2 * target_height - 1];
    for pair in y.bounds.chunks_exact_mut(2) {
        pair[0] -= first;
    }
    let horizontal = resample_horizontal_8bpc(
        src,
        width,
        target_width,
        (last - first) as usize,
        3,
        first as usize,
        x.ksize,
        &x.bounds,
        &normalize_coeffs_8bpc(target_width, x.ksize, &x.kk)?,
    )?;
    resample_vertical_8bpc(
        &horizontal,
        target_width,
        target_width,
        target_height,
        3,
        y.ksize,
        &y.bounds,
        &normalize_coeffs_8bpc(target_height, y.ksize, &y.kk)?,
    )
}
