//! Two independent SDR stages. Only packed RGB crosses the boundary between photos.
//! No source files, RAW state, or HDR layer are accepted by the compositor.

use crate::creative::{parse_creative, parse_dual};
use crate::pipeline::api::{self, Picture, PrepareArgs, PrepareOut, SourceFiles, dim_from_f64};
use crate::pipeline::prepare::{CanvasFinish, prepare_canvas, val_json};
use crate::pipeline::{
    ExportFail, ExportOpts, Labels, LayoutFacts, Rgb, ShotFacts, checked_rgb, load_defaults,
    validate_options,
};
use gxr_finish::FinishUnframed;
use gxr_frame::{Fonts, Val, parse_frame, parse_json, parse_stamp};
use gxr_raw::{CoreError, Json};

pub struct DualSlotRgb {
    pub rgb: Rgb,
    pub original: bool,
}

impl DualSlotRgb {
    pub fn json(&self) -> Json {
        Json::object([
            ("original", Json::Bool(self.original)),
            ("width", Json::Int(self.rgb.width as i64)),
            ("height", Json::Int(self.rgb.height as i64)),
        ])
    }
}

/// A caller may supply the original sidecar. Never bake a shared finish into either slot.
fn slot_side(side: &[u8]) -> Result<String, CoreError> {
    if side.iter().all(u8::is_ascii_whitespace) {
        return Ok("{}".into());
    }
    let mut value = parse_json(side)?;
    let Val::Obj(pairs) = &mut value else {
        return Err(CoreError::new("bad_request", "照片编辑要是对象"));
    };
    pairs.retain(|(key, _)| {
        matches!(
            key.as_str(),
            "recipe" | "lut" | "lut_gr4_bridge" | "adjust" | "curve" | "geometry" | "crop"
        )
    });
    Ok(val_json(&value).render())
}

pub fn dual_export_render_slot(
    shot: &[u8],
    side: &[u8],
    base: &str,
    files: &SourceFiles<'_>,
    jpg: Option<Picture<'_>>,
    preview: Option<Picture<'_>>,
) -> Result<DualSlotRgb, ExportFail> {
    let side = slot_side(side)?;
    let args = PrepareArgs {
        shot,
        side: side.as_bytes(),
        base,
        defaults: b"",
        layout: b"",
        opts: ExportOpts {
            quality: 95.0,
            long_edge: None,
            hdr: false,
        },
    };
    // The normal prepare path includes the original-JPG fast path and finish_array_u64.
    // Factory frame/stamp are off. This returns the photo itself without a second canvas.
    let out = api::prepare(&args, files, jpg, preview, &Fonts::new())?;
    Ok(DualSlotRgb {
        rgb: out.canvas,
        original: out.original,
    })
}

pub struct ComposeArgs<'a> {
    pub dual_spec: &'a [u8],
    pub shared_side: &'a [u8],
    pub defaults: &'a [u8],
    pub layout: &'a [u8],
    pub name: &'a str,
    pub quality: f64,
    pub long_edge: Option<f64>,
}

/// Check JS numbers and the supplied buffer together before any dimension arithmetic.
pub fn slot_rgb(data: Vec<u8>, width: f64, height: f64) -> Result<Rgb, CoreError> {
    let (width, height) = checked_rgb(
        &data,
        dim_from_f64(width, "宽")?,
        dim_from_f64(height, "高")?,
    )?;
    Ok(Rgb {
        data,
        width,
        height,
    })
}

fn compose(a: Rgb, b: Rgb, mut spec: gxr_creative::DualSpec) -> Result<FinishUnframed, CoreError> {
    let (first, second) = if spec.swap { (b, a) } else { (a, b) };
    spec.swap = false;
    let (width, height) = (first.width, first.height);
    let aligned = if (second.width, second.height) == (width, height) {
        second.data
    } else {
        let visible = gxr_finish::resample::cover_rgb(
            &second.data,
            second.width,
            second.height,
            width,
            height,
        )?;
        drop(second);
        visible
    };
    let rgb = gxr_creative::compose_dual_rgb(&first.data, &aligned, width, height, &spec);
    drop(first);
    drop(aligned);
    Ok(FinishUnframed {
        width,
        height,
        rgb,
        header: None,
    })
}

/// Rejoin the normal export at the creative step, after both input slots have been freed.
pub fn dual_export_compose_prepare(
    a: Rgb,
    b: Rgb,
    args: &ComposeArgs<'_>,
    fonts: &Fonts,
) -> Result<PrepareOut, ExportFail> {
    validate_options(args.quality, args.long_edge)?;
    for slot in [&a, &b] {
        checked_rgb(&slot.data, slot.width as u64, slot.height as u64)?;
    }
    let raw = parse_json(args.dual_spec)?;
    let spec = parse_dual(&raw)?;
    let Some(Val::Str(mode)) = raw.get("mode") else {
        return Err(CoreError::new("bad_request", "缺少双片模式").into());
    };
    let primary = if spec.swap { &b } else { &a };
    let shot = ShotFacts {
        name: args.name.into(),
        width: primary.width as i64,
        height: primary.height as i64,
        has_jpg: false,
        has_dng: false,
    };
    // This is a live request, not a legacy photo sidecar. Accept unversioned frame
    // settings and reject invalid styles instead of silently reverting to no frame.
    let side = if args.shared_side.iter().all(u8::is_ascii_whitespace) {
        Val::Obj(Vec::new())
    } else {
        parse_json(args.shared_side)?
    };
    if side.as_object().is_none()
        || (side.contains("frame") && side.contains("border"))
        || side
            .keys()
            .iter()
            .any(|key| !matches!(*key, "creative" | "border" | "frame" | "stamp"))
    {
        return Err(CoreError::new("bad_request", "共享装饰字段无效").into());
    }
    let (default_frame, default_stamp) = load_defaults(args.defaults)?;
    let frame = side
        .get("border")
        .or_else(|| side.get("frame"))
        .unwrap_or(&Val::Null);
    let shared = CanvasFinish {
        creative: &parse_creative(side.get("creative").unwrap_or(&Val::Null))?,
        frame: &parse_frame(frame)?.unwrap_or(default_frame),
        stamp: &parse_stamp(side.get("stamp").unwrap_or(&Val::Null))?.unwrap_or(default_stamp),
    };
    let layout = LayoutFacts::parse(args.layout)?;
    let labels = Labels(vec![
        ("kind".into(), "dual".into()),
        ("id".into(), mode.clone()),
        ("text".into(), mode.clone()),
        (
            "description".into(),
            format!("GXR Studio dual composite ({mode})"),
        ),
    ]);
    let fin = compose(a, b, spec)?;
    let prepared = prepare_canvas(
        &shot,
        shared,
        fin,
        labels,
        shot.full_edge(),
        &layout,
        fonts,
        ExportOpts {
            quality: args.quality,
            long_edge: args.long_edge,
            hdr: false,
        },
    )?;
    Ok(PrepareOut {
        canvas: prepared.canvas,
        json: prepared.json,
        original: false,
        hdr_layer: None,
    })
}
