//! Minimal arbitrary-precision signed integer matching Python `int` arithmetic and decimal
//! formatting for DNG `ActiveArea` / `DefaultCrop*` bounds checks without saturating or overflowing.

use std::cmp::Ordering;
use std::fmt;

use crate::error::{PyErr, PyResult};
use crate::pyrepr::Scalar;

/// Signed arbitrary-precision integer in little-endian base-`2^32` limbs.
/// Invariant: no trailing zero limbs, and zero always has `neg == false`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BigInt {
    neg: bool,
    limbs: Vec<u32>,
}

impl BigInt {
    pub(crate) fn zero() -> Self {
        Self {
            neg: false,
            limbs: Vec::new(),
        }
    }

    pub(crate) fn from_u64(v: u64, neg: bool) -> Self {
        if v == 0 {
            return Self::zero();
        }
        let lo = u32::try_from(v & 0xffff_ffff).unwrap_or(0);
        let hi = u32::try_from(v >> 32).unwrap_or(0);
        let limbs = if hi == 0 { vec![lo] } else { vec![lo, hi] };
        Self { neg, limbs }
    }

    pub(crate) fn from_i64(v: i64) -> Self {
        Self::from_u64(v.unsigned_abs(), v < 0)
    }

    pub(crate) fn from_usize(v: usize) -> Self {
        let mut mag = u128::try_from(v).unwrap_or(0);
        if mag == 0 {
            return Self::zero();
        }
        let mut limbs = Vec::new();
        while mag != 0 {
            limbs.push(u32::try_from(mag & 0xffff_ffff).unwrap_or(0));
            mag >>= 32;
        }
        Self { neg: false, limbs }
    }

    /// Exact Python `int(round(v))` (half to even) for any finite `f64`.
    pub(crate) fn from_f64_round_ties_even(v: f64) -> PyResult<Self> {
        let r = v.round_ties_even();
        if r.is_nan() {
            return Err(PyErr::Value("cannot convert float NaN to integer".into()));
        }
        if r.is_infinite() {
            return Err(PyErr::Overflow(
                "cannot convert float infinity to integer".into(),
            ));
        }
        if r == 0.0 {
            return Ok(Self::zero());
        }
        let bits = r.to_bits();
        let neg = (bits >> 63) != 0;
        let biased = i32::try_from((bits >> 52) & 0x7ff).unwrap_or(0);
        let mantissa = (1u64 << 52) | (bits & ((1u64 << 52) - 1));
        let exp = biased - 1023 - 52;
        if exp <= 0 {
            let shift = u32::try_from(-exp).unwrap_or(64);
            let mag = if shift >= 64 { 0 } else { mantissa >> shift };
            return Ok(Self::from_u64(mag, neg));
        }
        let shift = usize::try_from(exp).unwrap_or(0);
        let word_shift = shift / 32;
        let bit_shift = shift % 32;
        let mut limbs = vec![0u32; word_shift];
        let wide = u128::from(mantissa) << bit_shift;
        limbs.push(u32::try_from(wide & 0xffff_ffff).unwrap_or(0));
        limbs.push(u32::try_from((wide >> 32) & 0xffff_ffff).unwrap_or(0));
        let top = u32::try_from(wide >> 64).unwrap_or(0);
        if top != 0 {
            limbs.push(top);
        }
        let mut out = Self { neg, limbs };
        out.normalize();
        Ok(out)
    }

    /// Exact Python `int(round(scalar))`.
    pub(crate) fn from_scalar_round(v: &Scalar) -> PyResult<Self> {
        match *v {
            Scalar::Int(i) => Ok(Self::from_i64(i)),
            Scalar::Float(f) => Self::from_f64_round_ties_even(f),
            Scalar::Char(_) => Err(PyErr::Type(
                "type str doesn't define __round__ method".into(),
            )),
        }
    }

    pub(crate) fn is_positive(&self) -> bool {
        !self.neg && !self.limbs.is_empty()
    }

    pub(crate) fn is_odd(&self) -> bool {
        self.limbs.first().is_some_and(|&w| (w & 1) != 0)
    }

    pub(crate) fn to_i64(&self) -> Option<i64> {
        if self.limbs.is_empty() {
            return Some(0);
        }
        if self.limbs.len() > 2 {
            return None;
        }
        let mag =
            u64::from(self.limbs[0]) | (self.limbs.get(1).copied().map_or(0, u64::from) << 32);
        if self.neg {
            if mag == (1u64 << 63) {
                Some(i64::MIN)
            } else {
                i64::try_from(mag).ok().map(|v| -v)
            }
        } else {
            i64::try_from(mag).ok()
        }
    }

    pub(crate) fn saturating_to_i64(&self) -> i64 {
        self.to_i64()
            .unwrap_or(if self.neg { i64::MIN } else { i64::MAX })
    }

    /// Exact Python `float(int)` (IEEE-754 round-to-nearest-even, `OverflowError` on `>= 2^1024`).
    pub(crate) fn to_f64(&self) -> PyResult<f64> {
        let Some(&top) = self.limbs.last() else {
            return Ok(0.0);
        };
        let bit_len = (self.limbs.len() - 1) * 32 + (32 - top.leading_zeros() as usize);
        if bit_len > 1024 {
            return Err(PyErr::Overflow("int too large to convert to float".into()));
        }
        if bit_len <= 53 {
            let mag =
                u64::from(self.limbs[0]) | (self.limbs.get(1).copied().map_or(0, u64::from) << 32);
            #[allow(clippy::cast_precision_loss)]
            let v = mag as f64;
            return Ok(if self.neg { -v } else { v });
        }
        let shift = bit_len - 53;
        let w = shift / 32;
        let b = shift % 32;
        let mut sig = u64::from(self.limbs[w]) >> b;
        if let Some(&l1) = self.limbs.get(w + 1) {
            sig |= u64::from(l1) << (32 - b);
        }
        if b > 0
            && let Some(&l2) = self.limbs.get(w + 2)
        {
            sig |= u64::from(l2) << (64 - b);
        }
        let round_bit = self.bit_at(shift - 1);
        let sticky = self.any_bit_below(shift - 1);
        if round_bit && (sticky || (sig & 1) != 0) {
            sig += 1;
        }
        let (mant, exp_unbiased) = if sig == (1u64 << 53) {
            (0u64, bit_len)
        } else {
            (sig & ((1u64 << 52) - 1), bit_len - 1)
        };
        if exp_unbiased >= 1024 {
            return Err(PyErr::Overflow("int too large to convert to float".into()));
        }
        let sign_bit = u64::from(self.neg) << 63;
        let exp_bits = (u64::try_from(exp_unbiased).unwrap_or(0) + 1023) << 52;
        Ok(f64::from_bits(sign_bit | exp_bits | mant))
    }

    pub(crate) fn add(&self, other: &Self) -> Self {
        if self.neg == other.neg {
            let mut out = Self {
                neg: self.neg,
                limbs: add_mag(&self.limbs, &other.limbs),
            };
            out.normalize();
            out
        } else {
            match cmp_mag(&self.limbs, &other.limbs) {
                Ordering::Equal => Self::zero(),
                Ordering::Greater => {
                    let mut out = Self {
                        neg: self.neg,
                        limbs: sub_mag(&self.limbs, &other.limbs),
                    };
                    out.normalize();
                    out
                }
                Ordering::Less => {
                    let mut out = Self {
                        neg: other.neg,
                        limbs: sub_mag(&other.limbs, &self.limbs),
                    };
                    out.normalize();
                    out
                }
            }
        }
    }

    pub(crate) fn sub(&self, other: &Self) -> Self {
        let mut flipped = other.clone();
        if !flipped.limbs.is_empty() {
            flipped.neg = !flipped.neg;
        }
        self.add(&flipped)
    }

    fn normalize(&mut self) {
        while self.limbs.last() == Some(&0) {
            self.limbs.pop();
        }
        if self.limbs.is_empty() {
            self.neg = false;
        }
    }

    fn bit_at(&self, idx: usize) -> bool {
        ((self.limbs[idx / 32] >> (idx % 32)) & 1) != 0
    }

    fn any_bit_below(&self, count: usize) -> bool {
        let full = count / 32;
        if self.limbs[..full].iter().any(|&w| w != 0) {
            return true;
        }
        let rem = count % 32;
        rem != 0 && (self.limbs[full] & ((1u32 << rem) - 1)) != 0
    }
}

fn cmp_mag(a: &[u32], b: &[u32]) -> Ordering {
    a.len().cmp(&b.len()).then_with(|| {
        for (&x, &y) in a.iter().rev().zip(b.iter().rev()) {
            let ord = x.cmp(&y);
            if ord != Ordering::Equal {
                return ord;
            }
        }
        Ordering::Equal
    })
}

fn add_mag(a: &[u32], b: &[u32]) -> Vec<u32> {
    let n = a.len().max(b.len());
    let mut out = Vec::with_capacity(n + 1);
    let mut carry = 0u64;
    for i in 0..n {
        let av = a.get(i).copied().map_or(0, u64::from);
        let bv = b.get(i).copied().map_or(0, u64::from);
        let sum = av + bv + carry;
        out.push(u32::try_from(sum & 0xffff_ffff).unwrap_or(0));
        carry = sum >> 32;
    }
    if carry != 0 {
        out.push(u32::try_from(carry).unwrap_or(0));
    }
    out
}

/// Precondition: `cmp_mag(a, b) != Ordering::Less`.
fn sub_mag(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len());
    let mut borrow = 0u64;
    for (i, &av_u32) in a.iter().enumerate() {
        let av = u64::from(av_u32);
        let bv = b.get(i).copied().map_or(0, u64::from) + borrow;
        if av >= bv {
            out.push(u32::try_from(av - bv).unwrap_or(0));
            borrow = 0;
        } else {
            out.push(u32::try_from((1u64 << 32) + av - bv).unwrap_or(0));
            borrow = 1;
        }
    }
    out
}

impl Ord for BigInt {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self.neg, other.neg) {
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => cmp_mag(&self.limbs, &other.limbs),
            (true, true) => cmp_mag(&other.limbs, &self.limbs),
        }
    }
}

impl PartialOrd for BigInt {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for BigInt {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.limbs.is_empty() {
            return f.write_str("0");
        }
        const RADIX: u64 = 1_000_000_000;
        let mut work = self.limbs.clone();
        let mut chunks = Vec::new();
        while !work.is_empty() {
            let mut rem = 0u64;
            for limb in work.iter_mut().rev() {
                let cur = (rem << 32) | u64::from(*limb);
                *limb = u32::try_from(cur / RADIX).unwrap_or(0);
                rem = cur % RADIX;
            }
            while work.last() == Some(&0) {
                work.pop();
            }
            chunks.push(u32::try_from(rem).unwrap_or(0));
        }
        if self.neg {
            f.write_str("-")?;
        }
        if let Some((&head, tail)) = chunks.split_last() {
            write!(f, "{head}")?;
            for &chunk in tail.iter().rev() {
                write!(f, "{chunk:09}")?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::BigInt;

    #[test]
    fn round_and_display_match_python_for_extreme_floats() {
        let e40 = BigInt::from_f64_round_ties_even(1e40).unwrap();
        assert_eq!(e40.to_string(), "10000000000000000303786028427003666890752");
        let plus_one = e40.add(&BigInt::from_i64(1));
        assert_eq!(
            plus_one.to_string(),
            "10000000000000000303786028427003666890753"
        );
        let neg_e40 = BigInt::from_f64_round_ties_even(-1e40).unwrap();
        assert_eq!(
            neg_e40.to_string(),
            "-10000000000000000303786028427003666890752"
        );
        assert_eq!(e40.add(&neg_e40), BigInt::zero());
        assert_eq!(BigInt::from_i64(i64::MIN).to_i64(), Some(i64::MIN));
        assert_eq!(
            BigInt::from_f64_round_ties_even(9_223_372_036_854_775_808.0)
                .unwrap()
                .to_i64(),
            None
        );
    }

    #[test]
    fn to_f64_matches_python_rounding_and_overflow_threshold() {
        let p53 = BigInt::from_u64(1u64 << 53, false);
        assert_eq!(
            p53.add(&BigInt::from_i64(1)).to_f64().unwrap(),
            9_007_199_254_740_992.0
        );
        assert_eq!(
            p53.add(&BigInt::from_i64(2)).to_f64().unwrap(),
            9_007_199_254_740_994.0
        );
        assert_eq!(
            p53.add(&BigInt::from_i64(3)).to_f64().unwrap(),
            9_007_199_254_740_996.0
        );

        let max_f = BigInt::from_f64_round_ties_even(f64::MAX).unwrap();
        assert_eq!(max_f.to_f64().unwrap(), f64::MAX);
        // 2^1024 - 2^970 rounds to 2^1024 -> OverflowError; subtracting 1 stays f64::MAX.
        let p1024 = BigInt {
            neg: false,
            limbs: {
                let mut v = vec![0u32; 32];
                v.push(1);
                v
            },
        };
        let p970 = BigInt {
            neg: false,
            limbs: {
                let mut v = vec![0u32; 30];
                v.push(1u32 << 10);
                v
            },
        };
        let thresh = p1024.sub(&p970);
        assert!(thresh.to_f64().is_err());
        assert_eq!(thresh.sub(&BigInt::from_i64(1)).to_f64().unwrap(), f64::MAX);
    }
}
