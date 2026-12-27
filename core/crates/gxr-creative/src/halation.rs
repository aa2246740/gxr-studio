use crate::CreativeSpec;
use crate::grid::{Grid, Image};
use crate::ycc::{lanes, pack};

pub(crate) fn warm(word: u32, glow: i32, minimum: i32) -> u32 {
    let [left, right, cb, cr] = lanes(word);
    let maximum = left.max(right);
    if maximum >= 232 {
        return word;
    }
    let acceptance = (((232 - maximum) * 281 + 128) >> 8).min(255);
    let weight = (glow * acceptance + 128) >> 8;
    if weight < minimum {
        return word;
    }
    let lift = (weight * 80 + 128) >> 8;
    pack([
        left + lift,
        right + lift,
        cb - ((weight * 52 + 128) >> 8),
        cr + ((weight * 84 + 128) >> 8),
    ])
}

pub(crate) fn apply(image: &mut Image<'_>, grid: Grid, spec: &CreativeSpec) {
    let mut field = vec![0; grid.len()];
    grid.sample(image, |x, y, pairs| {
        let total: i32 = pairs.iter().map(|pair| pair[0] + pair[1]).sum();
        field[y * grid.width + x] = ((((total >> 4) - 232) * 2838 + 128) >> 8).clamp(0, 255);
    });
    grid.blur(&mut field, 4, 2, spec.gain([38, 64, 96]), true);
    grid.write(image, &field, |word, glow, _| warm(word, glow, 8));
}
