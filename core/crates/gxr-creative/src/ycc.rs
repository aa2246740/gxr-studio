//! Each word represents two pixels, in Y0 Y1 Cb Cr order, independent of host endianness.

pub(crate) fn lanes(word: u32) -> [i32; 4] {
    word.to_be_bytes().map(i32::from)
}

pub(crate) fn pack(channels: [i32; 4]) -> u32 {
    u32::from_be_bytes(channels.map(|channel| channel.clamp(0, 255) as u8))
}

pub(crate) fn offsets(cb: i32, cr: i32) -> [i32; 3] {
    let blue = cb - 128;
    let red = cr - 128;
    [
        (359 * red + 128) >> 8,
        (-88 * blue - 183 * red + 128) >> 8,
        (454 * blue + 128) >> 8,
    ]
}

fn luma(pixel: &[u8]) -> i32 {
    (299 * i32::from(pixel[0]) + 587 * i32::from(pixel[1]) + 114 * i32::from(pixel[2]) + 500) / 1000
}

fn pair(pixels: &[u8]) -> u32 {
    let first = &pixels[..3];
    let second = if pixels.len() == 6 {
        &pixels[3..]
    } else {
        first
    };
    let sum = |lane: usize| i32::from(first[lane]) + i32::from(second[lane]);
    let (red, green, blue) = (sum(0), sum(1), sum(2));
    // Average the two unrounded chroma samples. All coefficients here are exact decimals.
    pack([
        luma(first),
        luma(second),
        (257_000_000 - 168_736 * red - 331_264 * green + 500_000 * blue) / 2_000_000,
        (257_000_000 + 500_000 * red - 418_688 * green - 81_312 * blue) / 2_000_000,
    ])
}

pub(crate) fn from_rgb(rgb: &[u8], width: usize) -> Vec<u32> {
    rgb.chunks_exact(3 * width)
        .flat_map(|row| row.chunks(6).map(pair))
        .collect()
}

/// Apply the difference of the two inverse matrices to the *original* 4:4:4 samples.
pub(crate) fn apply_changes(rgb: &mut [u8], width: usize, words: &[u32]) {
    let pairs = rgb
        .chunks_exact_mut(3 * width)
        .flat_map(|row| row.chunks_mut(6));
    for (pixels, &after) in pairs.zip(words) {
        let before = pair(pixels);
        if before == after {
            continue;
        }
        let old = lanes(before);
        let new = lanes(after);
        let old_offsets = offsets(old[2], old[3]);
        let new_offsets = offsets(new[2], new[3]);
        for (index, pixel) in pixels.chunks_exact_mut(3).enumerate() {
            let delta = new[index] - old[index];
            for (lane, value) in pixel.iter_mut().enumerate() {
                let change = delta + new_offsets[lane] - old_offsets[lane];
                *value = (i32::from(*value) + change).clamp(0, 255) as u8;
            }
        }
    }
}
