use super::*;
use crate::ycc::{lanes, offsets, pack};

const WIDTH: usize = 144;
const HEIGHT: usize = 192;
const DARK: u32 = 0x2020_8080;

fn scene(size: usize, source: u32) -> Vec<u32> {
    let mut words = vec![DARK; WIDTH * HEIGHT];
    for row in words.chunks_mut(WIDTH).take(size) {
        row[..size / 2].fill(source);
    }
    words
}

fn filtered(words: &[u32], spec: CreativeSpec) -> Vec<u32> {
    let mut output = words.to_vec();
    apply_creative_ycc422(&mut output, WIDTH, HEIGHT, &spec);
    output
}

fn energy(words: &[u32]) -> u64 {
    words
        .iter()
        .map(|word| {
            let [first, second, ..] = word.to_be_bytes();
            u64::from(first) + u64::from(second)
        })
        .sum()
}

#[test]
fn capped_sky_and_small_lamp_preserve_luma_order_and_headroom() {
    for size in [10, 90] {
        let input = scene(size, 0xf0f0_60a0);
        let mut previous = input.clone();
        for level in 1..=3 {
            let output = filtered(
                &input,
                CreativeSpec {
                    kind: CreativeKind::Hdf,
                    level,
                    ..Default::default()
                },
            );
            assert!(energy(&output) > energy(&previous));
            for (&now, &before) in output.iter().zip(&previous) {
                let [left, right, cb, cr] = lanes(now);
                let old = lanes(before);
                assert!(left >= old[0] && right >= old[1]);
                if before == DARK {
                    assert!(left <= 248 && right <= 248);
                    for offset in offsets(cb, cr) {
                        assert!(left.max(right) + offset <= 252);
                    }
                }
            }
            let tinted = input
                .iter()
                .zip(&output)
                .any(|(&old, &new)| old == DARK && (new & 0xffff) != 0x8080);
            assert_eq!(tinted, size == 10);
            previous = output;
        }
    }
}

#[test]
fn halation_protects_bright_pairs_and_warms_dark_edges() {
    let mut input = scene(40, 0xffff_8080);
    input[20] = 0x00e8_8080;
    let output = filtered(
        &input,
        CreativeSpec {
            kind: CreativeKind::Halation,
            ..Default::default()
        },
    );
    assert_eq!(output[20], input[20]);
    assert_eq!(output[0], input[0]);
    let [left, right, cb, cr] = lanes(output[21]);
    assert!(left > 32 && right > 32 && cb < 128 && cr > 128);
}

#[test]
fn seeds_are_repeatable_and_zero_falls_back_to_one() {
    let input = vec![DARK; WIDTH * HEIGHT];
    let render = |seed| {
        filtered(
            &input,
            CreativeSpec {
                kind: CreativeKind::LightLeak,
                seed,
                ..Default::default()
            },
        )
    };
    assert_eq!(render(1), render(0));
    assert_eq!(render(65535), render(65535));
    assert_ne!(render(7), render(8));
}

#[test]
fn integer_levels_match_strength_knots_and_midpoints_are_ordered() {
    let input = scene(18, 0xffff_8080);
    for kind in [
        CreativeKind::Hdf,
        CreativeKind::Halation,
        CreativeKind::LightLeak,
    ] {
        let strength = |value| {
            filtered(
                &input,
                CreativeSpec {
                    kind,
                    strength: Some(value),
                    ..Default::default()
                },
            )
        };
        assert_eq!(strength(0.0), input);
        let mut previous = energy(&input);
        for level in 1..=3 {
            let integer = filtered(
                &input,
                CreativeSpec {
                    kind,
                    level,
                    ..Default::default()
                },
            );
            let knot = f64::from(level) * 100.0 / 3.0;
            assert_eq!(integer, strength(knot));
            let middle = energy(&strength(knot - 100.0 / 6.0));
            assert!(
                previous < middle && middle < energy(&integer),
                "{kind:?} {level}"
            );
            previous = energy(&integer);
        }
    }
}

fn single(mode: DualMode, left: u32, right: u32) -> [i32; 4] {
    let result = compose_dual_ycc422(
        &[left],
        &[right],
        1,
        1,
        &DualSpec {
            mode,
            ..Default::default()
        },
    );
    lanes(result[0])
}

#[test]
fn exposures_compare_each_luma_and_keep_first_on_ties() {
    let first = pack([10, 200, 91, 157]);
    let second = pack([90, 80, 130, 116]);
    assert_eq!(
        single(DualMode::DblxAvg, first, second),
        [50, 140, 111, 137]
    );
    assert_eq!(
        single(DualMode::DblxBright, first, second),
        [90, 200, 111, 137]
    );
    assert_eq!(
        single(DualMode::DblxDark, first, second),
        [10, 80, 111, 137]
    );
    let tie = pack([10, 200, 128, 128]);
    for mode in [DualMode::DblxBright, DualMode::DblxDark] {
        assert_eq!(single(mode, first, tie), lanes(first));
    }
    assert_eq!(
        single(DualMode::DblxScreen, 0x0000_8080, 0xffff_8080),
        [255, 255, 128, 128]
    );
    assert_eq!(
        single(DualMode::DblxScreen, first, second),
        [96, 217, 105, 140]
    );
}

#[test]
fn clone_uses_native_word_weights_and_supports_a_hard_seam_and_swap() {
    let left = vec![0; 2144];
    let right = vec![u32::MAX; 2144];
    let mut spec = DualSpec {
        mode: DualMode::CloneShot,
        ..Default::default()
    };
    let result = compose_dual_ycc422(&left, &right, 2144, 1, &spec);
    assert!(result[..1056].iter().all(|&word| word == 0));
    for (index, &word) in result[1056..1088].iter().enumerate() {
        let expected = (255 * (index + 1) + 16) >> 5;
        assert_eq!(word.to_be_bytes(), [expected as u8; 4]);
    }
    assert!(result[1088..].iter().all(|&word| word == u32::MAX));
    spec.swap = true;
    spec.split = 0.25;
    spec.feather = 0.0;
    let result = compose_dual_ycc422(&left, &right, 2144, 1, &spec);
    assert_eq!(&result[535..537], &[u32::MAX, 0]);
}

#[test]
fn diptych_crops_each_slot_after_swapping() {
    let first: Vec<_> = (0..2848).map(|row| row + 1).collect();
    let second: Vec<_> = first.iter().map(|row| row + 3000).collect();
    let mut spec = DualSpec {
        mode: DualMode::WideDiptych,
        ..Default::default()
    };
    let result = compose_dual_ycc422(&first, &second, 1, 2848, &spec);
    assert_eq!(result[127], 0x8080);
    assert_eq!(result[128], first[780]);
    assert_eq!(result[1414], first[2066]);
    assert!(result[1415..1433].iter().all(|&word| word == 0x8080));
    assert_eq!(result[1433], second[780]);
    spec.swap = true;
    spec.offset_a = -1.0;
    spec.offset_b = 1.0;
    let shifted = compose_dual_ycc422(&first, &second, 1, 2848, &spec);
    assert_eq!(shifted[128], second[0]);
    assert_eq!(shifted[2719], first[2847]);
    let row = compose_dual_ycc422(&[1; 2144], &[2; 2144], 2144, 1, &spec);
    assert_eq!(row[200], 0x8080);
    assert_eq!(row[201], 1);
    assert_eq!(row[1942], 1);
    assert_eq!(row[1943], 0x8080);
}

#[test]
fn tiny_odd_portrait_and_panorama_keep_the_row_boundaries() {
    for (width, height) in [(1, 1), (1, 31), (16, 16), (31, 193), (703, 57)] {
        let input: Vec<u8> = (0..width * height)
            .flat_map(|index| {
                if index % 2 == 0 {
                    [90, 0, 0]
                } else {
                    [0, 50, 60]
                }
            })
            .collect();
        for kind in [
            CreativeKind::Hdf,
            CreativeKind::Halation,
            CreativeKind::LightLeak,
        ] {
            let mut output = input.clone();
            apply_creative_rgb(
                &mut output,
                width,
                height,
                &CreativeSpec {
                    kind,
                    ..Default::default()
                },
            );
            if kind != CreativeKind::LightLeak {
                assert_eq!(input, output);
            }
        }
        for mode in [
            DualMode::DblxAvg,
            DualMode::DblxBright,
            DualMode::DblxDark,
            DualMode::CloneShot,
        ] {
            let result = compose_dual_rgb(
                &input,
                &input,
                width,
                height,
                &DualSpec {
                    mode,
                    ..Default::default()
                },
            );
            assert_eq!(result, input);
        }
    }
}

#[test]
fn dual_then_leak_then_overlay_keeps_the_original_canvas() {
    let (width, height) = (160, 120);
    let mut photo = compose_dual_rgb(
        &vec![20; width * height * 3],
        &vec![40; width * height * 3],
        width,
        height,
        &DualSpec::default(),
    );
    assert!(photo.iter().all(|&sample| sample == 30));
    apply_creative_rgb(
        &mut photo,
        width,
        height,
        &CreativeSpec {
            kind: CreativeKind::LightLeak,
            ..Default::default()
        },
    );
    assert!(photo.iter().any(|&sample| sample > 30));
    let request = gxr_frame::parse_json(br#"{"w":160,"h":120}"#).unwrap();
    for (style, grey) in [("camera_white", 248), ("camera_film", 0)] {
        let spec = gxr_frame::parse_json(format!(r#"{{"style":"{style}"}}"#).as_bytes()).unwrap();
        let layout = gxr_frame::frame_json(&request, &spec, &gxr_frame::Fonts::new())
            .unwrap()
            .render();
        let (image, _) =
            gxr_finish::inktext_frame_u64(&photo, 160, 120, &layout, "[]", &[], "[]", &[]).unwrap();
        let pixels = image.as_slice();
        assert_eq!(pixels.len(), photo.len());
        assert_eq!(&pixels[..3], &[grey; 3]);
        let centre = 3 * (60 * width + 80);
        assert_eq!(&pixels[centre..centre + 3], &photo[centre..centre + 3]);
    }
}

#[test]
fn hdf_lamp_hue_weights_brighter_core_over_dim_edge() {
    let mut words = vec![DARK; WIDTH * HEIGHT];
    // 3x as many dim-cool pixels (Y=186, wt=2) as bright-warm pixels (Y=248, wt=64) in the same
    // coarse cell: unweighted averaging would shift cool (Cb>128, Cr<128), while (y-184) weighting
    // stays strongly warm (Cb<124, Cr>132).
    for row in 32..48 {
        for col in 16..24 {
            let color = if row % 4 != 0 {
                pack([186, 186, 210, 50])
            } else {
                pack([248, 248, 40, 225])
            };
            words[row * WIDTH + col] = color;
        }
    }
    for row in 36..44 {
        for col in 18..22 {
            words[row * WIDTH + col] = pack([252, 252, 40, 225]);
        }
    }
    let output = filtered(
        &words,
        CreativeSpec {
            kind: CreativeKind::Hdf,
            level: 3,
            ..Default::default()
        },
    );
    let halo = lanes(output[40 * WIDTH + 25]);
    assert!(
        halo[2] < 126 && halo[3] > 130,
        "bright warm core must dominate halo tint over 3x-area dim cool edge: {halo:?}"
    );
}
