//! Two-stage native counterpart to the dual WASM API. RGB files use uint8 H×W×3 .npy.
use crate::cmd_export::{
    Ran, fonts, num_arg, output, read_or_empty, read_rgb_npy, with_source, write_rgb_npy,
};
use crate::common::{Failure, Output, opt_option, option, read};
use gxr_export::dual::{
    ComposeArgs, dual_export_compose_prepare, dual_export_render_slot, slot_rgb,
};
use gxr_raw::Json;

pub fn run(command: &str, args: &[String]) -> Result<Output, Failure> {
    if args.iter().any(|arg| arg == "--hdr") {
        return Err(Failure::Usage("dual export is SDR only".into()));
    }
    let result = match command {
        "dual-render-slot" => render_slot(args)?,
        "dual-compose-prepare" => compose_prepare(args)?,
        _ => return Err(Failure::Usage(format!("unknown command {command:?}"))),
    };
    Ok(output(result))
}

/// Same source arguments as export-run-prepare, no shared finish or export options.
fn render_slot(args: &[String]) -> Ran {
    let shot = read(option(args, "--shot")?)?;
    let side = read_or_empty(args, "--side")?;
    let base = opt_option(args, "--base")?.unwrap_or("auto");
    let path = option(args, "--out")?;
    with_source(args, |files, jpg, preview| {
        match dual_export_render_slot(&shot, &side, base, files, jpg, preview) {
            Ok(slot) => {
                write_rgb_npy(path, slot.rgb.width, slot.rgb.height, &slot.rgb.data)?;
                Ok(Ok(slot.json()))
            }
            Err(e) => Ok(Err(e)),
        }
    })
}

/// --slot-a A.npy --slot-b B.npy --dual spec.json [--side shared.json] --out canvas.npy
fn compose_prepare(args: &[String]) -> Ran {
    let (wa, ha, a) = read_rgb_npy(option(args, "--slot-a")?)?;
    let (wb, hb, b) = read_rgb_npy(option(args, "--slot-b")?)?;
    let inputs = ComposeArgs {
        dual_spec: &read(option(args, "--dual")?)?,
        shared_side: &read_or_empty(args, "--side")?,
        defaults: &read_or_empty(args, "--defaults")?,
        layout: &read_or_empty(args, "--layout")?,
        name: opt_option(args, "--name")?.unwrap_or("dual"),
        quality: num_arg(args, "--quality")?.unwrap_or(95.0),
        long_edge: num_arg(args, "--long-edge")?,
    };
    let out = option(args, "--out")?;
    let result = dual_export_compose_prepare(
        slot_rgb(a, wa, ha)?,
        slot_rgb(b, wb, hb)?,
        &inputs,
        &fonts(args)?,
    );
    match result {
        Ok(p) => {
            write_rgb_npy(out, p.canvas.width, p.canvas.height, &p.canvas.data)?;
            Ok(Ok(Json::object([
                ("original", Json::Bool(p.original)),
                ("prepared", p.json),
            ])))
        }
        Err(e) => Ok(Err(e)),
    }
}
