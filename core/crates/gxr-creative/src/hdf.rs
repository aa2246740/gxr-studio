//! Highlight diffusion. Build a single capped field before scaling it to the selected level.
use crate::CreativeSpec;
use crate::grid::{Grid, Image};
use crate::ycc::{lanes, offsets, pack};

#[derive(Debug)]
struct Cap {
    scale: i32,
    core_gain: i32,
    floor: i32,
    knee: i32,
    colour: bool,
}

impl Cap {
    fn for_energy(wide: &[i32]) -> Self {
        let energy: u64 = wide.iter().map(|&value| value as u64).sum();
        let limit = 64 * wide.len() as u64;
        let scale = if energy * 16 > limit {
            let raw = (16 * limit / energy) as i32;
            if raw == 0 { 0 } else { raw.max(24) }
        } else {
            256
        };
        let knee = if scale >= 256 {
            255
        } else {
            let fourth_root = ((scale as u64).pow(3) << 8).isqrt().isqrt();
            ((255 * fourth_root + 128) >> 8) as i32
        };
        Self {
            scale,
            core_gain: (68 * scale * scale + 32768) >> 16,
            floor: (16 * scale + 128) >> 8,
            knee,
            colour: scale >= 128,
        }
    }
}

struct Samples {
    core: Vec<i32>,
    wide: Vec<i32>,
    weights: Vec<i64>,
    blue: Vec<i64>,
    red: Vec<i64>,
}

fn sample(image: &Image<'_>, grid: Grid) -> Samples {
    let coarse = grid.coarse();
    let mut samples = Samples {
        core: vec![0; grid.len()],
        wide: vec![0; coarse.len()],
        weights: vec![0; coarse.len()],
        blue: vec![0; coarse.len()],
        red: vec![0; coarse.len()],
    };
    grid.sample(image, |x, y, pairs| {
        let cell = y / 4 * coarse.width + x / 4;
        let mut total = 0;
        let mut clipped = 0;
        for [first, second, cb, cr] in pairs {
            total += first + second;
            clipped += i32::from(first >= 250) + i32::from(second >= 250);
            let wt0 = if (184..250).contains(&first) {
                first - 184
            } else {
                0
            };
            let wt1 = if (184..250).contains(&second) {
                second - 184
            } else {
                0
            };
            let weight = i64::from(wt0 + wt1);
            if weight != 0 {
                samples.weights[cell] += weight;
                samples.blue[cell] += weight * i64::from(cb - 128);
                samples.red[cell] += weight * i64::from(cr - 128);
            }
        }
        let signal = ((((total >> 4) - 184) * 919 + 128) >> 8).clamp(0, 255);
        let energy = (signal * signal + 255) >> 8;
        samples.core[y * grid.width + x] = (energy + clipped * 16).min(255);
        samples.wide[cell] += energy + clipped * 72;
    });
    for value in &mut samples.wide {
        *value = (*value + 8) >> 4;
    }
    samples
}

fn lamp_hue(coarse: Grid, samples: &Samples, channel: &[i64], blurred: &[i32]) -> Vec<i32> {
    let mut numerator: Vec<_> = channel
        .iter()
        .enumerate()
        .map(|(index, &value)| {
            let weight = samples.weights[index];
            let mean = if weight != 0 {
                value.div_euclid(weight) as i32
            } else {
                0
            };
            (samples.wide[index] * (mean + 128) + 64) >> 7
        })
        .collect();
    coarse.blur(&mut numerator, 5, 3, 16, false);
    for (value, &weight) in numerator.iter_mut().zip(blurred) {
        let shifted = if weight >= 8 {
            ((i64::from(*value) << 7).div_euclid(i64::from(weight)) as i32) - 128
        } else {
            0
        };
        *value = shifted.clamp(-127, 127) + 128;
    }
    numerator
}

fn write_floor(grid: Grid, field: &[i32], cap: &mut Cap) -> i32 {
    let budget = 2_200_000_u64 * grid.len() as u64 / (536 * 356);
    let mut counts = [0_u64; 13];
    for y in 0..grid.height {
        for x in 0..grid.width {
            let max = grid
                .corners(x, y)
                .map(|index| field[index])
                .into_iter()
                .max()
                .unwrap_or(0);
            if max > 0 {
                counts[((max as usize - 1) / 4).min(12)] += 1;
            }
        }
    }
    let mut active: u64 = counts.iter().sum();
    for (step, count) in counts.into_iter().enumerate() {
        if active * 32 <= budget {
            return step as i32 * 4;
        }
        active -= count;
    }
    cap.colour = false;
    48
}

fn ceiling(cb: i32, cr: i32) -> i32 {
    let [red, green, blue] = offsets(cb, cr);
    (252 - red.max(green).max(blue)).min(248)
}

fn brighten(word: u32, gain: i32, hue: Option<[i32; 2]>) -> u32 {
    let [first, second, cb, cr] = lanes(word);
    let limit = ceiling(cb, cr);
    let lift = |luma: i32| (gain * (limit - luma).max(0) + 32768) >> 16;
    let left = first + lift(first);
    let right = second + lift(second);
    let delta = left + right - first - second;
    if delta == 0 {
        return word;
    }
    if let Some([blue, red]) = hue {
        let reciprocal = 65536 / (2 * ((left + right) >> 1) + 2);
        let fraction = ((delta * reciprocal) >> 8).min(128);
        let new_cb = cb + (((blue - cb) * fraction + 128) >> 8);
        let new_cr = cr + (((red - cr) * fraction + 128) >> 8);
        if left.max(right) <= ceiling(new_cb, new_cr) {
            return pack([left, right, new_cb, new_cr]);
        }
    }
    pack([left, right, cb, cr])
}

pub(crate) fn apply(image: &mut Image<'_>, grid: Grid, spec: &CreativeSpec) {
    let coarse = grid.coarse();
    let samples = sample(image, grid);
    let mut cap = Cap::for_energy(&samples.wide);
    let mut wide = samples.wide.clone();
    coarse.blur(&mut wide, 5, 3, 16, false);
    let hues = cap.colour.then(|| {
        [
            lamp_hue(coarse, &samples, &samples.blue, &wide),
            lamp_hue(coarse, &samples, &samples.red, &wide),
        ]
    });
    for value in &mut wide {
        let scaled = (*value * 160 * cap.scale + 2048) >> 12;
        *value = scaled * cap.knee / (scaled + cap.knee).max(1);
    }
    let mut core = samples.core;
    grid.blur(&mut core, 8, 2, cap.core_gain, true);
    for (index, value) in core.iter_mut().enumerate() {
        let glow = coarse.up4(&wide, index % grid.width, index / grid.width);
        let screened = (*value + glow - ((*value * glow + 128) >> 8)).min(255);
        *value = (screened - cap.floor).max(0);
    }
    let floor = write_floor(grid, &core, &mut cap);
    let scale = spec.gain(if cap.scale < 256 {
        [160, 210, 256]
    } else {
        [126, 204, 256]
    });
    for value in &mut core {
        *value = ((*value - floor).max(0) * scale + 128) >> 8;
    }
    let luma_gain = spec.gain([152, 184, 216]);
    let colours: Option<Vec<_>> = hues.filter(|_| cap.colour).map(|channels| {
        (0..grid.len())
            .map(|index| {
                channels
                    .each_ref()
                    .map(|channel| coarse.up4(channel, index % grid.width, index / grid.width))
            })
            .collect()
    });
    grid.write(image, &core, |word, glow, index| {
        brighten(
            word,
            glow * luma_gain,
            colours.as_ref().map(|field| field[index]),
        )
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn energy_limits_sky_but_keeps_point_colour() {
        let sky = Cap::for_energy(&[90; 1024]);
        assert!(sky.scale < 128 && !sky.colour);
        let mut point = [0; 1024];
        point[10] = 1200;
        let night = Cap::for_energy(&point);
        assert_eq!(night.scale, 256);
        assert!(night.colour);
    }
}
