//! `creative --in a.npy [--second b.npy] --spec edit.json --out out.npy`.
//! RGB is H×W×3 u8. Use `--format ycc422` for H×(W/2) u32. Raw files use
//! `--width W --height H` in pixels, and Y0 Y1 Cb Cr byte order.
use gxr_creative::{
    apply_creative_rgb, apply_creative_ycc422, compose_dual_rgb, compose_dual_ycc422,
};
use gxr_export::creative::{parse_creative, parse_dual};
use gxr_frame::parse_json;
use gxr_raw::Json;

use crate::cmd_finish::{parse_npy_header, read_u8_npy};
use crate::common::{Failure, Output, opt_option, option, read, write_npy_bytes};

struct Input {
    width: usize,
    height: usize,
    data: Vec<u8>,
}

fn dimension(args: &[String], flag: &str) -> Result<usize, Failure> {
    option(args, flag)?
        .parse()
        .ok()
        .filter(|&value| value > 0)
        .ok_or_else(|| Failure::Usage(format!("invalid {flag}")))
}

fn input(args: &[String], path: &str, packed: bool) -> Result<Input, Failure> {
    let (height, width, data) = if !path.ends_with(".npy") {
        (
            dimension(args, "--height")?,
            dimension(args, "--width")?,
            read(path)?,
        )
    } else if packed {
        let (height, words, start, bytes) =
            parse_npy_header(path, &["'descr': '<u4'", "'descr': '>u4'"], 0)?;
        let width = words
            .checked_mul(2)
            .ok_or_else(|| Failure::Usage("width overflow".into()))?;
        let mut data = bytes[start..].to_vec();
        if bytes[..start].windows(3).any(|field| field == b"<u4") {
            for word in data.chunks_exact_mut(4) {
                word.reverse();
            }
        }
        (height, width, data)
    } else {
        read_u8_npy(path, 3)?
    };
    let bytes_per_pixel = if packed { 2 } else { 3 };
    let size = width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(bytes_per_pixel));
    if size != Some(data.len()) || (packed && !width.is_multiple_of(2)) {
        return Err(Failure::Usage("invalid creative image size".into()));
    }
    Ok(Input {
        width,
        height,
        data,
    })
}

fn words(data: &[u8]) -> Vec<u32> {
    data.as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(u32::from_be_bytes)
        .collect()
}

pub fn run(args: &[String]) -> Result<Output, Failure> {
    let packed = match opt_option(args, "--format")?.unwrap_or("rgb") {
        "rgb" => false,
        "ycc422" => true,
        _ => return Err(Failure::Usage("expected rgb or ycc422".into())),
    };
    let out = option(args, "--out")?;
    let raw = match opt_option(args, "--spec-json")? {
        Some(text) => parse_json(text.as_bytes())?,
        None => parse_json(&read(option(args, "--spec")?)?)?,
    };
    let Input {
        width,
        height,
        mut data,
    } = input(args, option(args, "--in")?, packed)?;
    let second = opt_option(args, "--second")?
        .map(|path| input(args, path, packed))
        .transpose()?;
    if let Some(other) = &second
        && (other.width, other.height) != (width, height)
    {
        return Err(Failure::Usage(
            "creative inputs must have identical dimensions".into(),
        ));
    }
    let (dtype, shape) = if packed {
        let mut pixels = words(&data);
        if let Some(other) = second {
            pixels = compose_dual_ycc422(
                &pixels,
                &words(&other.data),
                width / 2,
                height,
                &parse_dual(&raw)?,
            );
        } else {
            apply_creative_ycc422(&mut pixels, width / 2, height, &parse_creative(&raw)?);
        }
        for (target, word) in data.chunks_exact_mut(4).zip(pixels) {
            target.copy_from_slice(&word.to_be_bytes());
        }
        (">u4", vec![height, width / 2])
    } else {
        if let Some(other) = second {
            data = compose_dual_rgb(&data, &other.data, width, height, &parse_dual(&raw)?);
        } else {
            apply_creative_rgb(&mut data, width, height, &parse_creative(&raw)?);
        }
        ("|u1", vec![height, width, 3])
    };
    if out.ends_with(".npy") {
        write_npy_bytes(out, dtype, &data, &shape)?;
    } else {
        std::fs::write(out, data).map_err(|error| Failure::Usage(error.to_string()))?;
    }
    let dims: Vec<_> = shape.iter().map(|&size| size as i64).collect();
    let json = Json::object([
        ("out", Json::str(out)),
        ("dtype", Json::str(dtype)),
        ("shape", Json::ints(&dims)),
    ]);
    Ok(Output {
        text: json.render(),
        ok: true,
    })
}
