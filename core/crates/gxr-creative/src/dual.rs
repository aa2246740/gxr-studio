use crate::ycc::{from_rgb, lanes, offsets, pack};
use crate::{DualMode, DualSpec};

fn average(first: u32, second: u32) -> u32 {
    (first | second) - (((first ^ second) >> 1) & 0x7f7f_7f7f)
}

fn screen(first: i32, second: i32) -> i32 {
    let product = (255 - first) * (255 - second);
    255 - ((product + (product >> 8) + 128) >> 8)
}

fn blend(first: u32, second: u32, mode: DualMode) -> u32 {
    if mode == DualMode::DblxAvg {
        return average(first, second);
    }
    let left = lanes(first);
    let right = lanes(second);
    if mode == DualMode::DblxScreen {
        let weight_left = 255 - ((right[0] + right[1]) >> 1);
        let weight_right = 255 - ((left[0] + left[1]) >> 1);
        let chroma = |lane: usize| {
            128 + ((weight_left * (left[lane] - 128) + weight_right * (right[lane] - 128) + 128)
                >> 8)
        };
        return pack([
            screen(left[0], right[0]),
            screen(left[1], right[1]),
            chroma(2),
            chroma(3),
        ]);
    }
    let choose_first = |lane: usize| match mode {
        DualMode::DblxBright => left[lane] >= right[lane],
        _ => left[lane] <= right[lane],
    };
    let choices = [choose_first(0), choose_first(1)];
    if choices[0] == choices[1] {
        return if choices[0] { first } else { second };
    }
    let mut mixed = lanes(average(first, second));
    for lane in 0..2 {
        mixed[lane] = if choices[lane] {
            left[lane]
        } else {
            right[lane]
        };
    }
    pack(mixed)
}

fn diptych<T: Copy>(
    first: &[T],
    second: &[T],
    width: usize,
    height: usize,
    spec: &DualSpec,
    black: T,
) -> Vec<T> {
    let mut canvas = vec![black; first.len()];
    let margin = (width * 402 + 2144) / 4288;
    let span = ((width * 3484 + 2144) / 4288).clamp(1, width - margin);
    let rows = ((height * 1287 + 1424) / 2848).max(1);
    let slots = [(first, 128, spec.offset_a), (second, 1433, spec.offset_b)];
    for (source, top, offset) in slots {
        let top = ((height * top + 1424) / 2848).min(height - rows);
        let available = height - rows;
        let centre = ((height * 780 + 1424) / 2848).min(available);
        let travel = if offset < 0.0 {
            centre
        } else {
            available - centre
        };
        let start = (centre as f64 + offset.clamp(-1.0, 1.0) * travel as f64).round() as usize;
        for row in 0..rows {
            let dest = (top + row) * width + margin;
            let src = (start + row) * width + margin;
            canvas[dest..dest + span].copy_from_slice(&source[src..src + span]);
        }
    }
    canvas
}

fn seam(width: usize, spec: &DualSpec) -> (usize, usize) {
    let middle = (spec.split.clamp(0.1, 0.9) * width as f64).round() as usize;
    let length = (spec.feather.clamp(0.0, 0.25) * width as f64).round() as usize;
    let start = middle.saturating_sub(length / 2).min(width - length);
    (start, length)
}

fn fade(first: u8, second: u8, position: usize, (start, length): (usize, usize)) -> u8 {
    if position < start {
        return first;
    }
    if position >= start + length {
        return second;
    }
    let weight = position - start + 1;
    ((usize::from(first) * (length - weight) + usize::from(second) * weight + length / 2) / length)
        as u8
}

pub fn compose_dual_ycc422(
    first: &[u32],
    second: &[u32],
    width_words: usize,
    height: usize,
    spec: &DualSpec,
) -> Vec<u32> {
    if first.is_empty()
        || first.len() != second.len()
        || width_words.checked_mul(height) != Some(first.len())
    {
        return Vec::new();
    }
    let (first, second) = if spec.swap {
        (second, first)
    } else {
        (first, second)
    };
    if spec.mode == DualMode::WideDiptych {
        return diptych(first, second, width_words, height, spec, 0x0000_8080);
    }
    let band = seam(width_words, spec);
    first
        .iter()
        .zip(second)
        .enumerate()
        .map(|(index, (&left, &right))| {
            if spec.mode == DualMode::CloneShot {
                let left = left.to_be_bytes();
                let right = right.to_be_bytes();
                u32::from_be_bytes(std::array::from_fn(|lane| {
                    fade(left[lane], right[lane], index % width_words, band)
                }))
            } else {
                blend(left, right, spec.mode)
            }
        })
        .collect()
}

pub fn compose_dual_rgb(
    first: &[u8],
    second: &[u8],
    width: usize,
    height: usize,
    spec: &DualSpec,
) -> Vec<u8> {
    if first.is_empty()
        || first.len() != second.len()
        || width
            .checked_mul(height)
            .and_then(|size| size.checked_mul(3))
            != Some(first.len())
    {
        return Vec::new();
    }
    let (first, second) = if spec.swap {
        (second, first)
    } else {
        (first, second)
    };
    if spec.mode == DualMode::WideDiptych {
        let pixels = diptych(
            first.as_chunks::<3>().0,
            second.as_chunks::<3>().0,
            width,
            height,
            spec,
            [0; 3],
        );
        return pixels.into_flattened();
    }
    // Copy and linear mixes can operate on the original 4:4:4 samples without losing chroma.
    if spec.mode == DualMode::CloneShot {
        let stride = if (width, height) == (4288, 2848) {
            2
        } else {
            1
        };
        let band = seam(width / stride, spec);
        return first
            .iter()
            .zip(second)
            .enumerate()
            .map(|(index, (&left, &right))| fade(left, right, (index / 3 % width) / stride, band))
            .collect();
    }
    if spec.mode == DualMode::DblxAvg {
        return first
            .iter()
            .zip(second)
            .map(|(&left, &right)| (u16::from(left) + u16::from(right)).div_ceil(2) as u8)
            .collect();
    }
    let left = from_rgb(first, width);
    let right = from_rgb(second, width);
    let mut output = Vec::with_capacity(first.len());
    for (index, (&one, &two)) in left.iter().zip(&right).enumerate() {
        let pair = lanes(blend(one, two, spec.mode));
        let chroma = offsets(pair[2], pair[3]);
        let x = index % width.div_ceil(2) * 2;
        let y = index / width.div_ceil(2);
        for (lane, &luma) in pair.iter().take(2.min(width - x)).enumerate() {
            let start = (y * width + x + lane) * 3;
            // A screen against black can leave a pixel exactly unchanged in 4:2:2.
            // Keep its original RGB, including any detail absent from the shared chroma.
            let matches = |word| {
                let source = lanes(word);
                luma == source[lane]
                    && (spec.mode != DualMode::DblxScreen || pair[2..] == source[2..])
            };
            if matches(one) {
                output.extend_from_slice(&first[start..start + 3]);
            } else if matches(two) {
                output.extend_from_slice(&second[start..start + 3]);
            } else {
                output.extend(chroma.map(|offset| (luma + offset).clamp(0, 255) as u8));
            }
        }
    }
    output
}
