//! A fixed angular scale, with the native 8 × 8 lattice expressed as integer coordinates.
use crate::ycc::lanes;

#[derive(Clone, Copy)]
pub(crate) struct Grid {
    pub width: usize,
    pub height: usize,
}

impl Grid {
    pub fn for_image(width: usize, height: usize) -> Self {
        let long = width.max(height);
        let scale = |size: usize| ((536 * size + long / 2) / long).max(4).min(size);
        Self {
            width: scale(width),
            height: scale(height),
        }
    }

    pub fn len(self) -> usize {
        self.width * self.height
    }

    pub fn coarse(self) -> Self {
        Self {
            width: self.width.div_ceil(4),
            height: self.height.div_ceil(4),
        }
    }

    pub fn corners(self, x: usize, y: usize) -> [usize; 4] {
        let right = (x + 1).min(self.width - 1);
        let below = (y + 1).min(self.height - 1);
        [
            y * self.width + x,
            y * self.width + right,
            below * self.width + x,
            below * self.width + right,
        ]
    }

    pub fn up4(self, field: &[i32], x: usize, y: usize) -> i32 {
        let [top_left, top_right, bottom_left, bottom_right] =
            self.corners(x / 4, y / 4).map(|index| field[index]);
        let wx = (x % 4) as i32;
        let wy = (y % 4) as i32;
        let top = top_left * (4 - wx) + top_right * wx;
        let bottom = bottom_left * (4 - wx) + bottom_right * wx;
        (top * (4 - wy) + bottom * wy + 8) >> 4
    }

    /// Four rows of two packed pairs each. At native size the rows are 0,2,4,6 and words 0,2.
    pub fn sample(self, image: &Image<'_>, mut visit: impl FnMut(usize, usize, [[i32; 4]; 8])) {
        for y in 0..self.height {
            for x in 0..self.width {
                let samples = std::array::from_fn(|index| {
                    let row = (4 * y + index / 2) * image.height / (4 * self.height);
                    let pixel = (2 * x + index % 2) * image.width / (2 * self.width);
                    lanes(image.words[row * image.stride() + pixel / 2])
                });
                visit(x, y, samples);
            }
        }
    }

    /// Separable running sums with edge replication. Only the last vertical pass changes gain.
    pub fn blur(self, field: &mut [i32], radius: usize, passes: usize, gain: i32, clamp: bool) {
        let mut scratch = vec![0; self.len()];
        for pass in 1..=passes {
            blur_rows(
                field,
                &mut scratch,
                self.width,
                self.height,
                radius,
                16,
                clamp,
            );
            let vertical_gain = if pass == passes { gain } else { 16 };
            blur_rows(
                &scratch,
                field,
                self.height,
                self.width,
                radius,
                vertical_gain,
                clamp,
            );
        }
    }

    /// Corner-aligned Q16 interpolation. Native steps are 64 per pair and 32 per row.
    pub fn write(
        self,
        image: &mut Image<'_>,
        field: &[i32],
        mut apply: impl FnMut(u32, i32, usize) -> u32,
    ) {
        let axis = |position: usize, cells: usize, size: usize| {
            let scaled = position * cells;
            (scaled / size, ((scaled % size) * 256 / size) as i32)
        };
        let columns: Vec<_> = (0..image.stride())
            .map(|x| axis(2 * x, self.width, image.width))
            .collect();
        for (row, words) in image.words.chunks_exact_mut(columns.len()).enumerate() {
            let (y, wy) = axis(row, self.height, image.height);
            for (word, &(x, wx)) in words.iter_mut().zip(&columns) {
                let corners = self.corners(x, y);
                let [top_left, top_right, bottom_left, bottom_right] =
                    corners.map(|index| field[index]);
                if top_left | top_right | bottom_left | bottom_right == 0 {
                    continue;
                }
                let top = top_left * (256 - wx) + top_right * wx;
                let bottom = bottom_left * (256 - wx) + bottom_right * wx;
                let glow = (top * (256 - wy) + bottom * wy + 32768) >> 16;
                if glow > 0 {
                    *word = apply(*word, glow, corners[0]);
                }
            }
        }
    }
}

pub(crate) struct Image<'a> {
    pub words: &'a mut [u32],
    pub width: usize,
    pub height: usize,
}

impl Image<'_> {
    fn stride(&self) -> usize {
        self.width.div_ceil(2)
    }
}

/// Transpose on output, so both passes read contiguous rows.
fn blur_rows(
    input: &[i32],
    output: &mut [i32],
    width: usize,
    height: usize,
    radius: usize,
    gain: i32,
    clamp: bool,
) {
    let span = 2 * radius as i32 + 1;
    let reciprocal = (65536 + span / 2) / span;
    for (y, row) in input.chunks_exact(width).enumerate() {
        let mut total = row[0] * radius as i32;
        for x in 0..=radius {
            total += row[x.min(width - 1)];
        }
        for x in 0..width {
            let mean = (total * reciprocal + 32768) >> 16;
            let value = (mean * gain + 8) >> 4;
            output[x * height + y] = if clamp { value.min(255) } else { value };
            total += row[(x + radius + 1).min(width - 1)] - row[x.saturating_sub(radius)];
        }
    }
}
