//! Two complex samples per vector for the 7×3 and 10×5 decimators.
use super::V2;
use core::arch::wasm32::*;

// The angle table is relative to the group start. Only the anchor advances
// in f64, once per K input pairs. Neither the f32 angles nor the triangle
// accumulators feed the next anchor.
#[derive(Clone, Copy)]
struct Pair {
    re: v128,
    im: v128,
    cur: v128,
    next: v128,
}

pub(super) struct Mixer {
    table: [Pair; 5],
    step: V2,
    taps: [f32; 102],
    line: [f32; 204],
}

#[inline(always)]
fn load(x: &[f32]) -> v128 {
    let v = &x[..4];
    // SAFETY: four f32, any alignment.
    unsafe { v128_load(v.as_ptr().cast()) }
}

impl Mixer {
    pub(super) fn new(k: usize, rot: V2, taps: &[f64], line: &[f64]) -> Self {
        let zero = f32x4_splat(0.0);
        let mut table = [Pair {
            re: zero,
            im: zero,
            cur: zero,
            next: zero,
        }; 5];
        let mut p = V2::new(1.0, 0.0);
        let side = rot.swap().mul(V2::new(-1.0, 1.0));
        let advance = |v: V2| v.dup_lo().mul(rot).add(v.dup_hi().mul(side));
        for (i, pair) in table.iter_mut().take(k.div_ceil(2)).enumerate() {
            let j = (i * 2) as f32;
            let a = p;
            p = advance(p);
            let b = if 2 * i + 1 < k {
                let b = p;
                p = advance(p);
                b
            } else {
                V2::zero()
            };
            let ar = (a.lo() / 127.5) as f32;
            let ai = (a.hi() / 127.5) as f32;
            let br = (b.lo() / 127.5) as f32;
            let bi = (b.hi() / 127.5) as f32;
            let next = f32x4(j, j, j + 1.0, j + 1.0);
            *pair = Pair {
                re: f32x4(ar, ar, br, br),
                im: f32x4(-ai, ai, -bi, bi),
                cur: f32x4_sub(f32x4_splat(k as f32), next),
                next,
            };
        }
        let mut out = Self {
            table,
            step: p,
            taps: [0.0; 102],
            line: [0.0; 204],
        };
        for (t, &v) in out.taps.chunks_exact_mut(2).zip(taps) {
            t.fill(v as f32);
        }
        for (x, &v) in out.line.iter_mut().zip(line) {
            *x = v as f32;
        }
        out
    }

    #[inline(always)]
    pub(super) fn group<const K: usize>(
        &self,
        bytes: &[u8],
        ph: V2,
        carry: V2,
    ) -> (V2, V2, V2) {
        let input = &bytes[..2 * K];
        let mut cur = f32x4_splat(0.0);
        let mut next = cur;
        for i in 0..K.div_ceil(2) {
            let at = 4 * i;
            let word = if 2 * i + 1 < K {
                i32::from_le_bytes(input[at..at + 4].try_into().unwrap())
            } else {
                u16::from_le_bytes(input[at..at + 2].try_into().unwrap()) as i32
            };
            // Zero-extend I0 Q0 I1 Q1. For odd K the last pair of
            // coefficients is zero, so the two padded bytes contribute zero.
            let lanes = i8x16_shuffle::<0, 16, 16, 16, 1, 16, 16, 16, 2, 16, 16, 16, 3, 16, 16, 16>(
                i32x4_splat(word),
                i32x4_splat(0),
            );
            let x = f32x4_sub(f32x4_convert_i32x4(lanes), f32x4_splat(127.5));
            let t = self.table[i];
            let y = f32x4_add(
                f32x4_mul(x, t.re),
                f32x4_mul(i32x4_shuffle::<1, 0, 3, 2>(x, x), t.im),
            );
            cur = f32x4_add(cur, f32x4_mul(y, t.cur));
            next = f32x4_add(next, f32x4_mul(y, t.next));
        }
        let sums = f32x4_add(
            i32x4_shuffle::<0, 1, 4, 5>(cur, next),
            i32x4_shuffle::<2, 3, 6, 7>(cur, next),
        );
        let re = ph.lo() as f32;
        let im = ph.hi() as f32;
        let rotated = f32x4_add(
            f32x4_mul(sums, f32x4_splat(re)),
            f32x4_mul(i32x4_shuffle::<1, 0, 3, 2>(sums, sums), f32x4(-im, im, -im, im)),
        );
        let now = f32x4_add(rotated, f32x4(carry.lo() as f32, carry.hi() as f32, 0.0, 0.0));
        let step = self.step;
        let ph = ph
            .dup_lo()
            .mul(step)
            .add(ph.dup_hi().mul(step.swap().mul(V2::new(-1.0, 1.0))));
        (
            ph,
            V2::new(
                f32x4_extract_lane::<0>(now) as f64,
                f32x4_extract_lane::<1>(now) as f64,
            ),
            V2::new(
                f32x4_extract_lane::<2>(now) as f64,
                f32x4_extract_lane::<3>(now) as f64,
            ),
        )
    }

    #[inline(always)]
    pub(super) fn push(&mut self, head: usize, len: usize, v: V2) {
        for p in [2 * head, 2 * (head + len)] {
            self.line[p] = v.lo() as f32;
            self.line[p + 1] = v.hi() as f32;
        }
    }

    #[inline(always)]
    pub(super) fn fir(&self, start: usize, len: usize) -> V2 {
        let taps = &self.taps[..2 * len];
        let line = &self.line[start..start + 2 * len];
        let (t, tail) = taps.as_chunks::<8>();
        let (w, rest) = line.as_chunks::<8>();
        let mut a = f32x4_splat(0.0);
        let mut b = a;
        for (t, w) in t.iter().zip(w) {
            a = f32x4_add(a, f32x4_mul(load(t), load(w)));
            b = f32x4_add(b, f32x4_mul(load(&t[4..]), load(&w[4..])));
        }
        let mut acc = f32x4_add(a, b);
        // Both supported shapes have three complex taps left.
        if tail.len() == 6 {
            acc = f32x4_add(acc, f32x4_mul(load(tail), load(rest)));
        }
        let sum = f32x4_add(acc, i32x4_shuffle::<2, 3, 0, 1>(acc, acc));
        let j = taps.len() - 2;
        V2::new(
            (f32x4_extract_lane::<0>(sum) + taps[j] * line[j]) as f64,
            (f32x4_extract_lane::<1>(sum) + taps[j] * line[j + 1]) as f64,
        )
    }
}
