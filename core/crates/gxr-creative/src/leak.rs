use crate::CreativeSpec;
use crate::grid::{Grid, Image};
use crate::halation::warm;

pub(crate) fn apply(image: &mut Image<'_>, grid: Grid, spec: &CreativeSpec) {
    let mut field = vec![0; grid.len()];
    let mut state = u32::from(spec.seed.max(1)).wrapping_mul(0x9e37_79b1);
    let count = 1 + ((state >> 18) & 1);
    for index in 0..count {
        let edge = state & 3;
        let length = if edge < 2 { grid.width } else { grid.height };
        let along = (((state >> 2) & 255) as i32 * (length as i32 - 1)) >> 8;
        let offset = 4 + ((state >> 19) & 15) as i32;
        let normal = 16 + ((state >> 10) & 7) as i32 + index as i32 * 4;
        let tangent = 10 + ((state >> 14) & 7) as i32 + index as i32 * 2;
        let peak = if index == 0 {
            126 + ((state >> 24) & 63)
        } else {
            80 + ((state >> 24) & 31)
        } as i32;
        let (lx, ly, dx, dy) = match edge {
            0 => (along, -offset, tangent, normal),
            1 => (along, grid.height as i32 - 1 + offset, tangent, normal),
            2 => (-offset, along, normal, tangent),
            _ => (grid.width as i32 - 1 + offset, along, normal, tangent),
        };
        for y in 0..grid.height {
            for x in 0..grid.width {
                let radius = (((x as i32 - lx) * dx).pow(2) + ((y as i32 - ly) * dy).pow(2)) >> 14;
                if radius < 256 {
                    field[y * grid.width + x] += ((256 - radius).pow(2) * peak + 32768) >> 16;
                }
            }
        }
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
    }
    let gain = spec.gain([10, 16, 24]);
    for value in &mut field {
        *value = ((*value * gain + 8) >> 4).min(255);
    }
    grid.write(image, &field, |word, glow, _| warm(word, glow, 1));
}
