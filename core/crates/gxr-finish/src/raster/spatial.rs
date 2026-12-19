//! Display-RGB filters shared by native export and WASM. Quantize once per stage.

use gxr_raw::CoreError;

use crate::geometry::bounds::{checked_rgb_slice, fit_count, too_big, try_vec_u8};
use crate::geometry::try_vec_f32;

const MAX_PROXY: usize = 256;
const MAX_DENOISE_RADIUS: usize = 7;

pub(super) fn quantize(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0 + 0.5).clamp(0.0, 255.0) as u8
}

fn normalized(pixel: &[u8]) -> [f32; 3] {
    [pixel[0], pixel[1], pixel[2]].map(|v| f32::from(v) / 255.0)
}

fn luma([r, g, b]: [f32; 3]) -> f32 {
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

fn ycbcr([r, g, b]: [f32; 3]) -> [f32; 3] {
    [
        luma([r, g, b]),
        -0.114572 * r - 0.385428 * g + 0.5 * b,
        0.5 * r - 0.454153 * g - 0.045847 * b,
    ]
}

fn rgb_bytes(y: f32, cb: f32, cr: f32) -> [u8; 3] {
    [
        y + 1.5748 * cr,
        y - 0.187324 * cb - 0.468124 * cr,
        y + 1.8556 * cb,
    ]
    .map(quantize)
}

fn rounded(x: f64) -> usize {
    (x + 0.5).floor() as usize
}

// Only constructed from checked RGB dimensions or a smaller proxy.
#[derive(Clone, Copy)]
struct Grid {
    w: usize,
    h: usize,
}

impl Grid {
    fn longest(self) -> usize {
        self.w.max(self.h)
    }

    fn plane(self) -> Result<Vec<f32>, CoreError> {
        try_vec_f32((self.w * self.h) as u64, 0.0)
    }

    fn proxy(self) -> Self {
        if self.longest() <= MAX_PROXY {
            return self;
        }
        let scale = MAX_PROXY as f64 / self.longest() as f64;
        let dim = |n: usize| rounded(n as f64 * scale).clamp(1, n);
        Self {
            w: dim(self.w),
            h: dim(self.h),
        }
    }

    fn taps(self, dest: Grid, i: usize) -> Taps {
        let axis = |d: usize, src: usize, dst: usize| {
            let f =
                ((d as f32 + 0.5) * (src as f32 / dst as f32) - 0.5).clamp(0.0, (src - 1) as f32);
            // Large dimensions may round up when converted to f32.
            let lo = (f.floor() as usize).min(src - 1);
            (lo, (lo + 1).min(src - 1), f - lo as f32)
        };
        let (x0, x1, tx) = axis(i % dest.w, self.w, dest.w);
        let (y0, y1, ty) = axis(i / dest.w, self.h, dest.h);
        Taps {
            indices: [
                y0 * self.w + x0,
                y0 * self.w + x1,
                y1 * self.w + x0,
                y1 * self.w + x1,
            ],
            tx,
            ty,
        }
    }
}

struct Taps {
    indices: [usize; 4],
    tx: f32,
    ty: f32,
}

impl Taps {
    fn sample(&self, value: impl Fn(usize) -> f32) -> f32 {
        let [v00, v10, v01, v11] = self.indices.map(value);
        let (tx, ty) = (self.tx, self.ty);
        (v00 * (1.0 - tx) + v10 * tx) * (1.0 - ty) + (v01 * (1.0 - tx) + v11 * tx) * ty
    }
}

fn fast_gauss(u: f32) -> f32 {
    1.0 / (1.0 + u * (1.0 + u * (0.5 + u * 0.16666667)))
}

struct Bilateral {
    radius: isize,
    spatial: f32,
    guide: f32,
    chroma: f32,
    blend: f32,
}

impl Bilateral {
    fn new(amount: i64, scale: f64, color: bool) -> Self {
        let d = amount as f64 / 100.0;
        let (radius, min_sigma, sigma_y) = if color {
            (
                rounded((2.5 + 4.5 * d) * scale).clamp(2, MAX_DENOISE_RADIUS),
                1.0,
                0.06 + 0.08 * d,
            )
        } else {
            (
                rounded((1.5 + 2.5 * d) * scale).clamp(1, 5),
                0.75,
                0.025 + 0.115 * d,
            )
        };
        let inv = |sigma: f64| (0.5 / (sigma * sigma)) as f32;
        Self {
            radius: if amount > 0 { radius as isize } else { 0 },
            spatial: inv((radius as f64 * 0.55).max(min_sigma)),
            guide: inv(sigma_y),
            chroma: inv(0.04 + 0.18 * d),
            blend: (d * 2.0).clamp(0.0, 1.0) as f32,
        }
    }

    fn filter_y(&self, sample: impl Fn(isize) -> f32) -> f32 {
        let center = sample(0);
        if self.radius == 0 {
            return center;
        }
        let (mut total, mut sum) = (0.0, 0.0);
        for d in -self.radius..=self.radius {
            let y = sample(d);
            let dy = y - center;
            let weight = fast_gauss((d * d) as f32 * self.spatial + dy * dy * self.guide);
            total += weight;
            sum += weight * y;
        }
        sum / total
    }

    fn filter_chroma(&self, sample: impl Fn(isize) -> [f32; 3]) -> [f32; 2] {
        let [y0, cb0, cr0] = sample(0);
        if self.radius == 0 {
            return [cb0, cr0];
        }
        let (mut total, mut sum_cb, mut sum_cr) = (0.0, 0.0, 0.0);
        for d in -self.radius..=self.radius {
            let [y, cb, cr] = sample(d);
            let (dy, dcb, dcr) = (y - y0, cb - cb0, cr - cr0);
            let weight = fast_gauss(
                (d * d) as f32 * self.spatial
                    + dy * dy * self.guide
                    + (dcb * dcb + dcr * dcr) * self.chroma,
            );
            total += weight;
            sum_cb += weight * cb;
            sum_cr += weight * cr;
        }
        [sum_cb / total, sum_cr / total]
    }
}

#[derive(Default)]
struct DenoiseRow {
    original: Vec<[f32; 3]>,
    horizontal: Vec<[f32; 3]>,
}

impl DenoiseRow {
    fn fill(&mut self, rgb: &[u8], luma: &Bilateral, chroma: &Bilateral) -> Result<(), CoreError> {
        let w = fit_count((rgb.len() / 3) as u64, 12)?;
        for buf in [&mut self.original, &mut self.horizontal] {
            buf.clear();
            buf.try_reserve_exact(w).map_err(|_| too_big())?;
        }
        for pixel in rgb.chunks_exact(3) {
            self.original.push(ycbcr(normalized(pixel)));
        }
        for x in 0..w {
            let sample = |d| self.original[x.saturating_add_signed(d).min(w - 1)];
            let y = luma.filter_y(|d| sample(d)[0]);
            let [cb, cr] = chroma.filter_chroma(sample);
            self.horizontal.push([y, cb, cr]);
        }
        Ok(())
    }
}

/// Two separable bilateral passes. Keep only the rows in the largest vertical window.
pub fn denoise(rgb: &[u8], w: u64, h: u64, luma: i64, chroma: i64) -> Result<Vec<u8>, CoreError> {
    let (w, h, _, len) = checked_rgb_slice(rgb, w, h)?;
    let mut out = try_vec_u8(len, 0)?;
    if luma == 0 && chroma == 0 {
        out.copy_from_slice(rgb);
        return Ok(out);
    }
    let scale = (w.max(h) as f64 / 2048.0).clamp(0.5, 1.5);
    let luma = Bilateral::new(luma, scale, false);
    let chroma = Bilateral::new(chroma, scale, true);
    let radius = luma.radius.max(chroma.radius) as usize;
    const ROWS: usize = 2 * MAX_DENOISE_RADIUS + 1;
    let mut rows: [DenoiseRow; ROWS] = Default::default();
    let mut next = 0;
    for (y, dst) in out.chunks_exact_mut(w * 3).enumerate() {
        while next <= (y + radius).min(h - 1) {
            let start = next * w * 3;
            rows[next % ROWS].fill(&rgb[start..start + w * 3], &luma, &chroma)?;
            next += 1;
        }
        let row = |d| &rows[y.saturating_add_signed(d).min(h - 1) % ROWS];
        for (x, pixel) in dst.chunks_exact_mut(3).enumerate() {
            let [y0, cb0, cr0] = row(0).original[x];
            let yv = luma.filter_y(|d| row(d).horizontal[x][0]);
            // The vertical chroma pass is guided by Y0, even when luma denoising is on.
            let [cbv, crv] = chroma.filter_chroma(|d| {
                let r = row(d);
                [r.original[x][0], r.horizontal[x][1], r.horizontal[x][2]]
            });
            pixel.copy_from_slice(&rgb_bytes(
                y0 + luma.blend * (yv - y0),
                cb0 + chroma.blend * (cbv - cb0),
                cr0 + chroma.blend * (crv - cr0),
            ));
        }
    }
    Ok(out)
}

// A single f64 prefix buffer suffices for both axes. Read each line completely
// before updating it, so even a full-resolution box filter is in-place.
struct BoxFilter {
    grid: Grid,
    radius: usize,
    prefix: Vec<f64>,
}

impl BoxFilter {
    fn new(grid: Grid, radius: usize) -> Result<Self, CoreError> {
        let n = fit_count(grid.longest() as u64 + 1, 8)?;
        let mut prefix = Vec::new();
        prefix.try_reserve_exact(n).map_err(|_| too_big())?;
        prefix.resize(n, 0.0);
        Ok(Self {
            grid,
            radius,
            prefix,
        })
    }

    fn line(&mut self, data: &mut [f32], start: usize, step: usize, n: usize) {
        let r = self.radius;
        let first = f64::from(data[start]);
        let last = f64::from(data[start + (n - 1) * step]);
        for i in 0..n {
            self.prefix[i + 1] = self.prefix[i] + f64::from(data[start + i * step]);
        }
        for i in 0..n {
            let end = i + r + 1;
            let sum = self.prefix[end.min(n)] - self.prefix[i.saturating_sub(r)]
                + r.saturating_sub(i) as f64 * first
                + end.saturating_sub(n) as f64 * last;
            data[start + i * step] = (sum / (2 * r + 1) as f64) as f32;
        }
    }

    fn apply(&mut self, data: &mut [f32]) {
        let Grid { w, h } = self.grid;
        for y in 0..h {
            self.line(data, y * w, 1, w);
        }
        for x in 0..w {
            self.line(data, x, w, h);
        }
    }
}

fn min_filter(grid: Grid, data: &mut [f32], r: usize) -> Result<(), CoreError> {
    let mut horizontal = grid.plane()?;
    let Grid { w, h } = grid;
    // Repeated edge samples cannot change the minimum.
    for y in 0..h {
        for x in 0..w {
            let lo = y * w + x.saturating_sub(r);
            let hi = y * w + (x + r).min(w - 1);
            horizontal[y * w + x] = data[lo..=hi].iter().copied().fold(f32::INFINITY, f32::min);
        }
    }
    for y in 0..h {
        for x in 0..w {
            data[y * w + x] = (y.saturating_sub(r)..=(y + r).min(h - 1))
                .map(|yy| horizontal[yy * w + x])
                .fold(f32::INFINITY, f32::min);
        }
    }
    Ok(())
}

struct Guided {
    mean_a: Vec<f32>,
    mean_b: Vec<f32>,
}

impl Guided {
    fn base(&self, i: usize, y: f32) -> f32 {
        self.mean_a[i] * y + self.mean_b[i]
    }

    fn sampled_base(&self, taps: &Taps, y: f32) -> f32 {
        taps.sample(|j| self.mean_a[j]) * y + taps.sample(|j| self.mean_b[j])
    }
}

// With p = I, reuse mean(I) and mean(I²) for the covariance. The two work
// planes then become a and b, keeping full-resolution texture memory bounded.
fn guided_filter(
    grid: Grid,
    guide: &[f32],
    input: Option<Vec<f32>>,
    radius: usize,
    eps: f32,
) -> Result<Guided, CoreError> {
    let mut filter = BoxFilter::new(grid, radius)?;
    let mut mean_i = grid.plane()?;
    mean_i.copy_from_slice(guide);
    let mut mean_ii = grid.plane()?;
    for (slot, &v) in mean_ii.iter_mut().zip(guide) {
        *slot = v * v;
    }
    filter.apply(&mut mean_i);
    filter.apply(&mut mean_ii);
    let cross = if let Some(mut p) = input {
        let mut ip = grid.plane()?;
        for (i, slot) in ip.iter_mut().enumerate() {
            *slot = guide[i] * p[i];
        }
        filter.apply(&mut p);
        filter.apply(&mut ip);
        Some((p, ip))
    } else {
        None
    };
    for i in 0..guide.len() {
        let (mi, mii) = (mean_i[i], mean_ii[i]);
        let (mp, mip) = match &cross {
            Some((p, ip)) => (p[i], ip[i]),
            None => (mi, mii),
        };
        let a = (mip - mi * mp) / ((mii - mi * mi).max(0.0) + eps);
        mean_ii[i] = a;
        mean_i[i] = mp - a * mi;
    }
    filter.apply(&mut mean_ii);
    filter.apply(&mut mean_i);
    Ok(Guided {
        mean_a: mean_ii,
        mean_b: mean_i,
    })
}

fn darkest([r, g, b]: [f32; 3]) -> f32 {
    r.min(g).min(b)
}

fn airlight(rgb: &[u8], grid: Grid) -> [f32; 3] {
    let coord =
        |i: usize, n: usize| (((i as f64 + 0.5) * n as f64 / 32.0).floor() as usize).min(n - 1);
    let sample = |i: usize| {
        let x = coord(i % 32, grid.w);
        let y = coord(i / 32, grid.h);
        normalized(&rgb[3 * (y * grid.w + x)..])
    };
    let max = (0..1024).map(|i| darkest(sample(i))).fold(0.0, f32::max);
    if max < 1e-4 {
        return [0.95; 3];
    }
    let mut sum = [0.0_f64; 3];
    let mut total = 0.0_f64;
    for i in 0..1024 {
        let pixel = sample(i);
        let u = darkest(pixel) / max;
        let u2 = u * u;
        let u4 = u2 * u2;
        let weight = f64::from(u4 * u4);
        total += weight;
        for c in 0..3 {
            sum[c] += f64::from(pixel[c]) * weight;
        }
    }
    sum.map(|v| ((v / total) as f32).clamp(0.55, 0.98))
}

/// Remove haze using a guided dark-channel proxy, or add a luminance-dependent veil.
pub fn dehaze(rgb: &[u8], w: u64, h: u64, amount: i64) -> Result<Vec<u8>, CoreError> {
    let (w, h, _, len) = checked_rgb_slice(rgb, w, h)?;
    let mut out = try_vec_u8(len, 0)?;
    if amount == 0 {
        out.copy_from_slice(rgb);
        return Ok(out);
    }
    let grid = Grid { w, h };
    let air = airlight(rgb, grid);
    let proxy = grid.proxy();
    let radius = rounded(proxy.longest() as f64 * 0.06).max(2);
    let mut guide = proxy.plane()?;
    let mut dark = if amount > 0 {
        Some(proxy.plane()?)
    } else {
        None
    };
    for (i, y) in guide.iter_mut().enumerate() {
        let taps = grid.taps(proxy, i);
        let pixel = std::array::from_fn(|c| taps.sample(|j| f32::from(rgb[3 * j + c]) / 255.0));
        *y = luma(pixel);
        if let Some(dark) = &mut dark {
            dark[i] = darkest(std::array::from_fn(|c| pixel[c] / air[c])).clamp(0.0, 1.0);
        }
    }
    let d = ((amount as f64).abs() / 100.0) as f32;
    if let Some(mut trans) = dark {
        let omega = 0.85 * d;
        let t_min = (1.0 - 0.72 * d).max(0.22);
        min_filter(
            proxy,
            &mut trans,
            rounded(proxy.longest() as f64 * 0.015).max(1),
        )?;
        for t in &mut trans {
            *t = 1.0 - omega * *t;
        }
        let guided = guided_filter(proxy, &guide, Some(trans), radius, 0.002)?;
        for (i, dst) in out.chunks_exact_mut(3).enumerate() {
            let pixel = normalized(&rgb[3 * i..]);
            let t = guided
                .sampled_base(&proxy.taps(grid, i), luma(pixel))
                .clamp(t_min, 1.0);
            for c in 0..3 {
                dst[c] = quantize((pixel[c] - air[c]) / t + air[c]);
            }
        }
    } else {
        BoxFilter::new(proxy, radius)?.apply(&mut guide);
        let mist = [
            0.92 * 0.65 + air[0] * 0.35,
            0.93 * 0.65 + air[1] * 0.35,
            0.95 * 0.65 + air[2] * 0.35,
        ];
        for (i, dst) in out.chunks_exact_mut(3).enumerate() {
            let pixel = normalized(&rgb[3 * i..]);
            let ys = proxy.taps(grid, i).sample(|j| guide[j]);
            let veil = (d * 0.55 * (0.45 + 0.55 * (1.0 - ys))).clamp(0.0, 0.75);
            for c in 0..3 {
                dst[c] = quantize(pixel[c] * (1.0 - veil) + mist[c] * veil);
            }
        }
    }
    Ok(out)
}

/// Combine full-resolution texture and proxy clarity against the same original luma.
pub fn detail(
    rgb: &[u8],
    w: u64,
    h: u64,
    clarity: i64,
    texture: i64,
) -> Result<Vec<u8>, CoreError> {
    let (w, h, _, len) = checked_rgb_slice(rgb, w, h)?;
    let mut out = try_vec_u8(len, 0)?;
    if texture == 0 && clarity == 0 {
        out.copy_from_slice(rgb);
        return Ok(out);
    }
    let grid = Grid { w, h };
    let mut y = grid.plane()?;
    for (slot, pixel) in y.iter_mut().zip(rgb.chunks_exact(3)) {
        *slot = luma(normalized(pixel));
    }
    let fine = if texture != 0 {
        let scale = (grid.longest() as f64 / 2048.0).clamp(0.5, 2.0);
        let radius = rounded(4.0 * scale).clamp(2, 8);
        Some(guided_filter(grid, &y, None, radius, 0.015)?)
    } else {
        None
    };
    let proxy = grid.proxy();
    let coarse = if clarity != 0 {
        let mut small = proxy.plane()?;
        for (i, slot) in small.iter_mut().enumerate() {
            *slot = grid.taps(proxy, i).sample(|j| y[j]);
        }
        let radius = rounded(proxy.longest() as f64 * 0.04).max(2);
        Some(guided_filter(proxy, &small, None, radius, 0.04)?)
    } else {
        None
    };
    let gain_tex = (texture as f64 / 100.0) as f32 * if texture > 0 { 1.15 } else { 0.90 };
    let gain_cla = (clarity as f64 / 100.0) as f32 * if clarity > 0 { 0.95 } else { 0.85 };
    for (i, dst) in out.chunks_exact_mut(3).enumerate() {
        let old = y[i];
        let weight = 4.0 * old * (1.0 - old);
        let delta_tex = fine.as_ref().map_or(0.0, |filter| {
            let w_tex = (weight + 0.35).clamp(0.0, 1.0);
            (gain_tex * (old - filter.base(i, old)) * w_tex).clamp(-0.25, 0.25)
        });
        let delta_cla = coarse.as_ref().map_or(0.0, |filter| {
            let base = filter.sampled_base(&proxy.taps(grid, i), old);
            (gain_cla * (old - base) * weight).clamp(-0.35, 0.35)
        });
        let new = (old + delta_tex + delta_cla).clamp(0.0, 1.0);
        let dy = new - old;
        let pixel = normalized(&rgb[3 * i..]);
        let adjusted = if old > 1e-4 {
            let ratio = (new / old).clamp(0.25, 2.5);
            pixel.map(|v| (v + dy) * 0.35 + (v * ratio) * 0.65)
        } else {
            pixel.map(|v| v + dy)
        };
        dst.copy_from_slice(&adjusted.map(quantize));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_pixel_and_airlight_fallback() {
        for pixel in [[0; 3], [255; 3], [1, 104, 255], [202, 22, 30]] {
            for (l, c) in [(100, 0), (0, 100), (35, 40), (100, 100)] {
                assert_eq!(denoise(&pixel, 1, 1, l, c).unwrap(), pixel);
            }
            for (c, t) in [(100, 100), (-100, -100), (-50, 95)] {
                assert_eq!(detail(&pixel, 1, 1, c, t).unwrap(), pixel);
            }
        }
        assert_eq!(dehaze(&[0; 3], 1, 1, 100).unwrap(), [0; 3]);
        assert_eq!(dehaze(&[255; 3], 1, 1, 100).unwrap(), [255; 3]);
        assert_eq!(dehaze(&[0; 3], 1, 1, -100).unwrap(), [131, 131, 133]);
        assert_eq!(dehaze(&[102; 3], 1, 1, 100).unwrap(), [40; 3]);
    }

    #[test]
    fn two_level_ramp_pins_detail_gains_and_airlight_weights() {
        // For the 0.4/0.6 step both radius-2 windows have variance 0.0096.
        let step = [102, 102, 102, 153, 153, 153];
        for (clarity, texture, lo, hi) in [
            (0, 100, 85, 170),
            (0, -100, 115, 140),
            (100, 0, 84, 171),
            (-100, 0, 118, 137),
            (100, 100, 67, 188),
        ] {
            for (w, h) in [(2, 1), (1, 2)] {
                let actual = detail(&step, w, h, clarity, texture).unwrap();
                assert_eq!(actual, [lo, lo, lo, hi, hi, hi]);
            }
        }
        // Equal populations of 0.4 and 0.8 give airlight weights 1/256 and 1.
        let hazy = [102, 102, 102, 204, 204, 204];
        assert_eq!(
            dehaze(&hazy, 2, 1, 100).unwrap(),
            [27, 27, 27, 204, 204, 204]
        );
    }

    #[test]
    fn proxy_rounding_interpolation_and_edge_padding() {
        for (w, h, pw, ph) in [(256, 13, 256, 13), (512, 3, 256, 2), (1, 4096, 1, 256)] {
            let p = Grid { w, h }.proxy();
            assert_eq!((p.w, p.h), (pw, ph));
        }
        let src = Grid { w: 2, h: 2 };
        let dst = Grid { w: 4, h: 4 };
        let at = |i| src.taps(dst, i).sample(|j| [1.0, 2.0, 3.0, 4.0][j]);
        assert_eq!((at(0), at(5), at(10), at(15)), (1.0, 1.75, 3.25, 4.0));
        for grid in [Grid { w: 3, h: 1 }, Grid { w: 1, h: 3 }] {
            let mut data = [1.0, 2.0, 7.0];
            BoxFilter::new(grid, 4).unwrap().apply(&mut data);
            assert_eq!(data, [28.0 / 9.0, 34.0 / 9.0, 40.0 / 9.0]);
            min_filter(grid, &mut data, 1).unwrap();
            assert_eq!(data, [28.0 / 9.0, 28.0 / 9.0, 34.0 / 9.0]);
        }
        let huge = Grid {
            w: 268_435_455,
            h: 1,
        };
        assert_eq!(BoxFilter::new(huge, 1).err(), Some(too_big()));
    }

    #[test]
    fn downsampled_proxies_handle_both_orientations() {
        let mut rgb = [0; 513 * 3];
        for (i, pixel) in rgb.chunks_exact_mut(3).enumerate() {
            pixel.copy_from_slice(&[80 + (i % 60) as u8, 115, 172]);
        }
        for amount in [-90, 90] {
            let haze = dehaze(&rgb, 513, 1, amount).unwrap();
            assert_ne!(haze, rgb);
            assert_eq!(haze, dehaze(&rgb, 1, 513, amount).unwrap());
            let clarity = detail(&rgb, 513, 1, amount, 0).unwrap();
            assert_ne!(clarity, rgb);
            assert_eq!(clarity, detail(&rgb, 1, 513, amount, 0).unwrap());
        }
    }

    #[test]
    fn denoise_matches_direct_neighborhoods_across_row_wraps() {
        const W: usize = 5;
        const H: usize = 3072;
        let mut rgb = try_vec_u8((W * H * 3) as u64, 0).unwrap();
        for (i, byte) in rgb.iter_mut().enumerate() {
            *byte = (65 + (i * 73 + i / 17) % 130) as u8;
        }
        let input = |x: isize, y: isize| {
            let x = x.clamp(0, W as isize - 1) as usize;
            let y = y.clamp(0, H as isize - 1) as usize;
            ycbcr(normalized(&rgb[3 * (y * W + x)..]))
        };
        // At scale 1.5 and strengths 35/80, the radii are 4 and 7. Recompute
        // horizontal neighborhoods directly for each vertical tap, without a cache.
        let inv = |sigma: f64| (0.5 / (sigma * sigma)) as f32;
        let ly = Bilateral {
            radius: 4,
            spatial: inv(2.2),
            guide: inv(0.06525),
            chroma: 0.0,
            blend: 0.7,
        };
        let cc = Bilateral {
            radius: 7,
            spatial: inv(3.85),
            guide: inv(0.124),
            chroma: inv(0.184),
            blend: 1.0,
        };
        let actual = denoise(&rgb, W as u64, H as u64, 35, 80).unwrap();
        for y in [0, 7, 8, 14, 15, 29, 30, 3070, 3071] {
            for x in 0..W as isize {
                let [y0, cb0, cr0] = input(x, y);
                let yv = ly.filter_y(|v| ly.filter_y(|u| input(x + u, y + v)[0]));
                let [cb, cr] = cc.filter_chroma(|v| {
                    let [cb, cr] = cc.filter_chroma(|u| input(x + u, y + v));
                    [input(x, y + v)[0], cb, cr]
                });
                let expected = rgb_bytes(y0 + 0.7 * (yv - y0), cb0 + (cb - cb0), cr0 + (cr - cr0));
                let start = 3 * (y as usize * W + x as usize);
                assert_eq!(&actual[start..start + 3], &expected, "({x}, {y})");
            }
        }
    }
}
