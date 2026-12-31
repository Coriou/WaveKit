//! Per-channel DSP stages: the frequency-translating NCO and the polyphase L/M resampler
//! (plan A5). Both keep their state keyed to absolute sample indices, so any split of the
//! same input yields bit-identical output (Property 4).

use std::f64::consts::TAU;

/// The NCO recomputes its phasor exactly from the absolute sample index this often, so the
/// recursive rotation cannot drift in amplitude or phase.
const NCO_RESYNC: u64 = 4096;

/// Mixes by e^{-j 2π Δf n / fs}. State depends only on the absolute sample index n,
/// plus a cycle bias that keeps the phasor continuous across [`Nco::set_frequency`].
#[derive(Debug, Clone)]
pub struct Nco {
    step: f64,
    /// Added to `n * step` before wrapping, so a frequency change does not move the phasor.
    phase_cycles: f64,
    n: u64,
    re: f64,
    im: f64,
    c: f64,
    s: f64,
}

impl Nco {
    pub fn new(offset_hz: f64, rate_hz: f64) -> Self {
        let step = if rate_hz == 0.0 {
            0.0
        } else {
            offset_hz / rate_hz
        };
        let w = -TAU * step.rem_euclid(1.0);
        Nco {
            step,
            phase_cycles: 0.0,
            n: 0,
            re: 1.0,
            im: 0.0,
            c: w.cos(),
            s: w.sin(),
        }
    }

    /// Change the mixing frequency. The phase accumulator (`re`/`im` and `n`) is kept, so the
    /// next sample continues from the current phasor and then rotates at the new step.
    /// A non-finite offset or rate, or a zero rate, leaves the oscillator untouched.
    pub fn set_frequency(&mut self, offset_hz: f64, rate_hz: f64) {
        if !offset_hz.is_finite() || !rate_hz.is_finite() || rate_hz == 0.0 {
            return;
        }
        let step = offset_hz / rate_hz;
        if !step.is_finite() || step == self.step {
            return;
        }
        let n = self.n as f64;
        self.phase_cycles = (self.phase_cycles + n * (self.step - step)).rem_euclid(1.0);
        self.step = step;
        let w = -TAU * step.rem_euclid(1.0);
        self.c = w.cos();
        self.s = w.sin();
    }

    pub fn reset(&mut self) {
        self.n = 0;
        self.re = 1.0;
        self.im = 0.0;
        self.phase_cycles = 0.0;
    }

    // A retune back to zero can leave a nonzero phase or a phase bias.
    fn is_identity(&self) -> bool {
        self.step == 0.0 && self.phase_cycles == 0.0 && self.re == 1.0 && self.im == 0.0
    }

    pub fn mix(&mut self, i: &mut [f32], q: &mut [f32]) {
        debug_assert_eq!(i.len(), q.len());
        if self.is_identity() {
            self.n += i.len() as u64;
            return;
        }
        for (si, sq) in i.iter_mut().zip(q.iter_mut()) {
            if self.n.is_multiple_of(NCO_RESYNC) {
                self.resync();
            }
            (*si, *sq) = self.rotate_one(*si, *sq);
            self.n += 1;
        }
    }

    pub(crate) fn same_state(&self, other: &Self) -> bool {
        let bits = |n: &Self| [n.step, n.phase_cycles, n.re, n.im, n.c, n.s].map(f64::to_bits);
        self.n == other.n && bits(self) == bits(other)
    }

    /// Oscillator phase at the next input, in cycles before the mixing sign.
    pub(crate) fn cycles(&self) -> f64 {
        let turns = self.n as f64 * self.step;
        if self.phase_cycles == 0.0 {
            turns.rem_euclid(1.0)
        } else {
            (self.phase_cycles + turns).rem_euclid(1.0)
        }
    }

    pub(crate) fn set_initial_phase(&mut self, cycles: f64) {
        debug_assert_eq!(self.n, 0);
        self.phase_cycles = cycles.rem_euclid(1.0);
    }

    fn resync(&mut self) {
        let ph = -TAU * self.cycles();
        self.re = ph.cos();
        self.im = ph.sin();
    }

    #[inline(always)]
    fn rotate_one(&mut self, i: f32, q: f32) -> (f32, f32) {
        let (x, y) = (i as f64, q as f64);
        let out = (
            (x * self.re - y * self.im) as f32,
            (x * self.im + y * self.re) as f32,
        );
        let re = self.re * self.c - self.im * self.s;
        self.im = self.re * self.s + self.im * self.c;
        self.re = re;
        out
    }

    /// Append directly to the first filter's history from the shared input.
    /// Partial spans stay serial. Full spans start at absolute resyncs, so two
    /// phasors can advance independently without changing the order within either.
    fn mix_to(&mut self, i: &[f32], q: &[f32], oi: &mut Vec<f32>, oq: &mut Vec<f32>) {
        assert_eq!(i.len(), q.len());
        if self.is_identity() {
            oi.extend_from_slice(i);
            oq.extend_from_slice(q);
            self.n += i.len() as u64;
            return;
        }
        let base = oi.len();
        oi.resize(base + i.len(), 0.0);
        oq.resize(base + i.len(), 0.0);
        let (di, dq) = (&mut oi[base..], &mut oq[base..]);
        let mut at = 0;
        const SPAN: usize = NCO_RESYNC as usize;
        while at < i.len() {
            let rem = self.n as usize % SPAN;
            if rem == 0 {
                self.resync();
            }
            if rem == 0 && i.len() - at >= 2 * SPAN {
                let mut second = self.clone();
                second.n += NCO_RESYNC;
                second.resync();
                for k in at..at + SPAN {
                    (di[k], dq[k]) = self.rotate_one(i[k], q[k]);
                    let j = k + SPAN;
                    (di[j], dq[j]) = second.rotate_one(i[j], q[j]);
                }
                second.n += NCO_RESYNC;
                *self = second;
                at += 2 * SPAN;
            } else {
                let take = (SPAN - rem).min(i.len() - at);
                for k in at..at + take {
                    (di[k], dq[k]) = self.rotate_one(i[k], q[k]);
                }
                self.n += take as u64;
                at += take;
            }
        }
    }
}

/// Joins the 8 lanes in their fixed order, then adds the tail term by term.
#[inline(always)]
fn join_lanes(acc: [f32; 8], ra: &[f32], rb: &[f32]) -> f32 {
    let mut s = ((acc[0] + acc[4]) + (acc[1] + acc[5])) + ((acc[2] + acc[6]) + (acc[3] + acc[7]));
    for (x, y) in ra.iter().zip(rb) {
        s += x * y;
    }
    s
}

/// Dot product of two equal-length slices, accumulated in 8 independent lanes so the compiler
/// can vectorise it; the lane order is fixed, so results do not depend on alignment.
/// This is the reference: every other kernel must produce its bits.
#[inline]
pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    debug_assert_eq!(a.len(), b.len());
    let mut acc = [0f32; 8];
    let ((ca, ra), (cb, rb)) = (a.as_chunks::<8>(), b.as_chunks::<8>());
    for (x, y) in ca.iter().zip(cb) {
        for ((s, xv), yv) in acc.iter_mut().zip(x).zip(y) {
            *s += xv * yv;
        }
    }
    join_lanes(acc, ra, rb)
}

/// `P` outputs at once: the dot of `h[p]` with `i[p]` and with `q[p]`, each with [`dot`]'s bits.
/// All slices must have one length, and `P` must be at least 1.
///
/// One accumulator is limited by the latency of its add, about 4 cycles per 8 taps, whatever the
/// vector width. Each lane's sum has to stay in order to keep its bits, but separate outputs do
/// not depend on one another, so `2 * P` accumulators advance side by side.
/// AVX and not FMA: a fused multiply-add would round once where [`dot`] rounds twice.
///
/// # Safety
/// The CPU must support AVX.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx")]
#[inline]
unsafe fn dots_avx<const P: usize>(
    h: [&[f32]; P],
    i: [&[f32]; P],
    q: [&[f32]; P],
) -> ([f32; P], [f32; P]) {
    use std::arch::x86_64::{
        _mm256_add_ps, _mm256_loadu_ps, _mm256_mul_ps, _mm256_setzero_ps, _mm256_storeu_ps,
    };
    let len = h[0].len();
    for p in 0..P {
        assert!(h[p].len() == len && i[p].len() == len && q[p].len() == len);
    }
    let chunks = len / 8;
    let (mut sum_i, mut sum_q) = ([_mm256_setzero_ps(); P], [_mm256_setzero_ps(); P]);
    for c in 0..chunks {
        for p in 0..P {
            // SAFETY: AVX is the caller's contract. `c * 8 + 8 <= len`, the length of all three
            // slices (asserted above), and each unaligned load reads those 8 floats.
            unsafe {
                let t = _mm256_loadu_ps(h[p].as_ptr().add(c * 8));
                let (x, y) = (
                    _mm256_loadu_ps(i[p].as_ptr().add(c * 8)),
                    _mm256_loadu_ps(q[p].as_ptr().add(c * 8)),
                );
                sum_i[p] = _mm256_add_ps(sum_i[p], _mm256_mul_ps(t, x));
                sum_q[p] = _mm256_add_ps(sum_q[p], _mm256_mul_ps(t, y));
            }
        }
    }
    let at = chunks * 8;
    let (mut out_i, mut out_q) = ([0f32; P], [0f32; P]);
    for p in 0..P {
        let (mut acc_i, mut acc_q) = ([0f32; 8], [0f32; 8]);
        // SAFETY: AVX is the caller's contract, and each store writes the 8 floats of its array.
        unsafe {
            _mm256_storeu_ps(acc_i.as_mut_ptr(), sum_i[p]);
            _mm256_storeu_ps(acc_q.as_mut_ptr(), sum_q[p]);
        }
        out_i[p] = join_lanes(acc_i, &h[p][at..], &i[p][at..]);
        out_q[p] = join_lanes(acc_q, &h[p][at..], &q[p][at..]);
    }
    (out_i, out_q)
}

/// From this many taps per phase, a stage on AVX computes two outputs per kernel call. Below it
/// one output per call is cheaper, because the tail and the reduction outweigh the loop
/// (measured: 53 taps cost more per tap in two, 185 less).
#[cfg(target_arch = "x86_64")]
const TWO_OUTPUT_MIN_TAPS: usize = 128;

#[cfg(test)]
thread_local! {
    // The serial runtime can exercise the old dispatch alongside a pooled candidate.
    pub(crate) static PORTABLE_HALVES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static TILE_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Polyphase L/M resampler. Output k sits at upsampled index kM: n = ⌊kM/L⌋, phase p = kM mod L.
/// Output k is emitted as soon as input n has arrived, so n inputs yield ⌈nL/M⌉ outputs (plan A12).
/// The stage does not try to hit ⌊nL/M⌋; `ChannelDsp` applies one schedule for the whole chain.
/// The prototype is designed at the upsampled rate and carries the gain of L.
#[derive(Debug, Clone)]
pub struct RationalFir {
    l: usize,
    m: usize,
    t: usize,
    proto_len: usize,
    /// `phases_rev[p][j'] = h[p + (t-1-j')·L]`, zero-padded past the prototype's end.
    phases_rev: Vec<Vec<f32>>,
    /// The last t-1 samples, then the current block.
    hist_i: Vec<f32>,
    hist_q: Vec<f32>,
    consumed: u64,
    next_n: u64,
    next_p: usize,
}

impl RationalFir {
    pub fn new(l: usize, m: usize, prototype: &[f32]) -> Self {
        assert!(l > 0 && m > 0, "RationalFir needs L, M >= 1 (got {l}/{m})");
        assert!(!prototype.is_empty(), "RationalFir needs a prototype");
        let t = prototype.len().div_ceil(l);
        let phases_rev = (0..l)
            .map(|p| {
                (0..t)
                    .map(|jr| prototype.get(p + (t - 1 - jr) * l).copied().unwrap_or(0.0))
                    .collect()
            })
            .collect();
        RationalFir {
            l,
            m,
            t,
            proto_len: prototype.len(),
            phases_rev,
            hist_i: vec![0.0; t - 1],
            hist_q: vec![0.0; t - 1],
            consumed: 0,
            next_n: 0,
            next_p: 0,
        }
    }

    pub fn l(&self) -> usize {
        self.l
    }

    pub fn prototype_len(&self) -> usize {
        self.proto_len
    }

    /// Both halves use the same fixed prototype. Only the relative next
    /// window and the two histories affect future outputs.
    pub(crate) fn same_half_state(&self, other: &Self) -> bool {
        let bits = |x: &f32| x.to_bits();
        self.next_n - self.consumed == other.next_n - other.consumed
            && self.hist_i.iter().map(bits).eq(other.hist_i.iter().map(bits))
            && self.hist_q.iter().map(bits).eq(other.hist_q.iter().map(bits))
    }

    pub fn reset(&mut self) {
        self.hist_i = vec![0.0; self.t - 1];
        self.hist_q = vec![0.0; self.t - 1];
        self.consumed = 0;
        self.next_n = 0;
        self.next_p = 0;
    }

    /// Appends this block's outputs to `oi`/`oq`. The kernel is chosen once per block and every
    /// kernel gives the same bits on finite input (a NaN's payload may differ), so a host's CPU changes the cost and never the output.
    pub fn process(&mut self, i: &[f32], q: &[f32], oi: &mut Vec<f32>, oq: &mut Vec<f32>) {
        debug_assert_eq!(i.len(), q.len());
        self.hist_i.extend_from_slice(i);
        self.hist_q.extend_from_slice(q);
        self.finish_block(i.len(), oi, oq);
    }

    /// Capture input has whole CU8 pairs. Mix them straight into the first
    /// filter's history without two planar full-rate scratch buffers.
    pub(crate) fn process_cu8(
        &mut self,
        nco: &mut Nco,
        pairs: &[[u8; 2]],
        oi: &mut Vec<f32>,
        oq: &mut Vec<f32>,
    ) {
        use crate::convert::CU8_TABLE;
        self.hist_i.reserve(pairs.len());
        self.hist_q.reserve(pairs.len());
        if nco.is_identity() {
            for &[i, q] in pairs {
                self.hist_i.push(CU8_TABLE[i as usize]);
                self.hist_q.push(CU8_TABLE[q as usize]);
            }
            nco.n += pairs.len() as u64;
        } else {
            // Only resync needs the absolute index. Rotate each span in
            // order, then advance the index once for the whole span.
            let mut rest = pairs;
            while !rest.is_empty() {
                let rem = nco.n % NCO_RESYNC;
                if rem == 0 {
                    nco.resync();
                }
                let take = rest.len().min((NCO_RESYNC - rem) as usize);
                for &[i, q] in &rest[..take] {
                    let (x, y) = nco.rotate_one(CU8_TABLE[i as usize], CU8_TABLE[q as usize]);
                    self.hist_i.push(x);
                    self.hist_q.push(y);
                }
                nco.n += take as u64;
                rest = &rest[take..];
            }
        }
        self.finish_block(pairs.len(), oi, oq);
    }

    pub(crate) fn process_mixed(
        &mut self,
        nco: &mut Nco,
        i: &[f32],
        q: &[f32],
        oi: &mut Vec<f32>,
        oq: &mut Vec<f32>,
    ) {
        nco.mix_to(i, q, &mut self.hist_i, &mut self.hist_q);
        self.finish_block(i.len(), oi, oq);
    }

    fn finish_block(&mut self, count: usize, oi: &mut Vec<f32>, oq: &mut Vec<f32>) {
        let base = self.consumed;
        let end = base + count as u64;
        self.filter(base, end, oi, oq);
        self.consumed = end;
        let drop = self.hist_i.len() - (self.t - 1);
        self.hist_i.drain(..drop);
        self.hist_q.drain(..drop);
    }

    fn use_halves(&self) -> bool {
        self.l == 1 && self.m == 2
    }

    fn filter(&mut self, base: u64, end: u64, oi: &mut Vec<f32>, oq: &mut Vec<f32>) {
        // A full tile needs the last of 64 windows to start before end.
        #[cfg(target_arch = "x86_64")]
        if self.use_halves() && end.saturating_sub(self.next_n) >= 127
            && matches!(self.t, 11 | 13 | 15)
            && std::arch::is_x86_feature_detected!("avx2")
        {
            #[cfg(test)]
            if PORTABLE_HALVES.get() {
                return self.outputs_portable(base, end, oi, oq);
            }
            #[cfg(test)]
            TILE_CALLS.set(TILE_CALLS.get() + 1);
            // SAFETY: AVX2 detected above. Leave any incomplete tile to the
            // existing portable loop, starting at the updated next_n.
            unsafe {
                match self.t {
                    11 => self.tiles::<11>(base, end, oi, oq),
                    13 => self.tiles::<13>(base, end, oi, oq),
                    15 => self.tiles::<15>(base, end, oi, oq),
                    _ => unreachable!(),
                }
            }
            if self.next_n >= end {
                return;
            }
        }
        // Keep paired AVX for long filters and AVX for other ratios.
        #[cfg(target_arch = "x86_64")]
        if (!self.use_halves() || self.t >= TWO_OUTPUT_MIN_TAPS)
            && std::arch::is_x86_feature_detected!("avx")
        {
            // SAFETY: AVX was just detected on this CPU.
            return unsafe { self.outputs_avx(base, end, oi, oq) };
        }
        self.outputs_portable(base, end, oi, oq);
    }

    fn outputs_portable(&mut self, base: u64, end: u64, oi: &mut Vec<f32>, oq: &mut Vec<f32>) {
        if self.use_halves() {
            self.halves::<1>(base, end, oi, oq, |[h], [i], [q]| ([dot(h, i)], [dot(h, q)]));
        } else {
            self.outputs(base, end, oi, oq);
        }
    }

    /// L=1, M=2: the only phase is zero. Start at offset 0 or 1 depending on the
    /// previous block's parity and slide the same window two samples per output.
    /// Emit complete groups of P, leaving any unpaired output to the P=1 loop.
    #[inline(always)]
    fn halves<const P: usize>(
        &mut self,
        base: u64,
        end: u64,
        oi: &mut Vec<f32>,
        oq: &mut Vec<f32>,
        dots: impl Fn([&[f32]; P], [&[f32]; P], [&[f32]; P]) -> ([f32; P], [f32; P]),
    ) {
        let h = self.phases_rev[0].as_slice();
        let mut at = (self.next_n - base) as usize;
        let len = (end - base) as usize;
        let count = len.saturating_sub(at).div_ceil(2);
        oi.reserve(count);
        oq.reserve(count);
        while at + 2 * (P - 1) < len {
            let i = std::array::from_fn(|p| &self.hist_i[at + 2 * p..][..h.len()]);
            let q = std::array::from_fn(|p| &self.hist_q[at + 2 * p..][..h.len()]);
            let (x, y) = dots([h; P], i, q);
            oi.extend_from_slice(&x);
            oq.extend_from_slice(&y);
            at += 2 * P;
        }
        self.next_n = base + at as u64;
    }

    /// One lane per output. Separate the even and odd samples relative to the
    /// first window, so all eight inputs for a given tap form one vector.
    /// Each lane follows `dot` exactly, including its initial positive zeros.
    ///
    /// # Safety
    /// The CPU must support AVX2.
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    unsafe fn tiles<const T: usize>(
        &mut self,
        base: u64,
        end: u64,
        oi: &mut Vec<f32>,
        oq: &mut Vec<f32>,
    ) {
        use std::arch::x86_64::*;
        let h: &[f32; T] = self.phases_rev[0].as_slice().try_into().unwrap();
        let at = (self.next_n - base) as usize;
        let count = ((end - self.next_n) as usize).div_ceil(2);
        let full = count / 64 * 64;
        // The longer rail holds ceil((126 + 15) / 2) floats at most.
        let mut rails = [[0.0f32; 71]; 2];
        for (history, out) in [(&self.hist_i, oi), (&self.hist_q, oq)] {
            let start = out.len();
            out.reserve(count);
            out.resize(start + full, 0.0);
            for (tile, dst) in out[start..].chunks_exact_mut(64).enumerate() {
                let src = &history[at + tile * 128..][..126 + T];
                // T is odd. The final window needs one more even sample.
                for j in 0..src.len() / 2 {
                    rails[0][j] = src[2 * j];
                    rails[1][j] = src[2 * j + 1];
                }
                rails[0][src.len() / 2] = src[src.len() - 1];
                for (g, eight) in dst.chunks_exact_mut(8).enumerate() {
                    let product = |k: usize| {
                        let x = &rails[k % 2][8 * g + k / 2..][..8];
                        // SAFETY: eight contiguous elements, unaligned load.
                        let v = unsafe { _mm256_loadu_ps(x.as_ptr()) };
                        _mm256_mul_ps(_mm256_set1_ps(h[k]), v)
                    };
                    let add = |a, b| _mm256_add_ps(a, b);
                    let v = |k| add(_mm256_setzero_ps(), product(k));
                    let mut sum = add(
                        add(add(v(0), v(4)), add(v(1), v(5))),
                        add(add(v(2), v(6)), add(v(3), v(7))),
                    );
                    for k in 8..T {
                        sum = add(sum, product(k));
                    }
                    // SAFETY: chunks_exact_mut supplies eight writable floats.
                    unsafe { _mm256_storeu_ps(eight.as_mut_ptr(), sum) };
                }
            }
        }
        self.next_n += (2 * full) as u64;
    }

    /// The output that follows output `(n, p)`.
    #[inline(always)]
    fn after(&self, n: u64, p: usize) -> (u64, usize) {
        let p = p + self.m;
        (n + (p / self.l) as u64, p % self.l)
    }

    /// Emits every output due before absolute input `end`; `base` is the input index at the
    /// start of the history's current block.
    fn outputs(&mut self, base: u64, end: u64, oi: &mut Vec<f32>, oq: &mut Vec<f32>) {
        while self.next_n < end {
            let last = (self.next_n - base) as usize + (self.t - 1);
            let start = last + 1 - self.t;
            let h = &self.phases_rev[self.next_p];
            oi.push(dot(h, &self.hist_i[start..=last]));
            oq.push(dot(h, &self.hist_q[start..=last]));
            (self.next_n, self.next_p) = self.after(self.next_n, self.next_p);
        }
    }

    /// [`Self::outputs`] compiled for AVX, so the kernel inlines into the loop and the switch
    /// back to SSE code happens once per block instead of once per dot.
    /// Bit-identical to `dot` for finite input only, which is all `cu8` conversion yields; a NaN payload may differ.
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx")]
    unsafe fn outputs_avx(&mut self, base: u64, end: u64, oi: &mut Vec<f32>, oq: &mut Vec<f32>) {
        if self.use_halves() {
            // SAFETY: both kernels run under this function's AVX contract.
            if self.t >= TWO_OUTPUT_MIN_TAPS {
                self.halves::<2>(base, end, oi, oq, |h, i, q| unsafe { dots_avx(h, i, q) });
            }
            self.halves::<1>(base, end, oi, oq, |h, i, q| unsafe { dots_avx(h, i, q) });
            return;
        }
        let t = self.t;
        while self.next_n < end {
            let (n, p) = (self.next_n, self.next_p);
            let at = (n - base) as usize;
            let (n2, p2) = self.after(n, p);
            if t >= TWO_OUTPUT_MIN_TAPS && n2 < end {
                let at2 = (n2 - base) as usize;
                // SAFETY: this function only runs with AVX, its own contract.
                let (x, y) = unsafe {
                    dots_avx::<2>(
                        [&self.phases_rev[p], &self.phases_rev[p2]],
                        [&self.hist_i[at..at + t], &self.hist_i[at2..at2 + t]],
                        [&self.hist_q[at..at + t], &self.hist_q[at2..at2 + t]],
                    )
                };
                oi.extend_from_slice(&x);
                oq.extend_from_slice(&y);
                (self.next_n, self.next_p) = self.after(n2, p2);
            } else {
                // SAFETY: as above.
                let (x, y) = unsafe {
                    dots_avx::<1>(
                        [&self.phases_rev[p]],
                        [&self.hist_i[at..at + t]],
                        [&self.hist_q[at..at + t]],
                    )
                };
                oi.extend_from_slice(&x);
                oq.extend_from_slice(&y);
                (self.next_n, self.next_p) = (n2, p2);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::lowpass;
    use proptest::prelude::*;

    fn run_split(
        st: &mut RationalFir,
        i: &[f32],
        q: &[f32],
        cuts: &[usize],
    ) -> (Vec<f32>, Vec<f32>) {
        let (mut oi, mut oq) = (Vec::new(), Vec::new());
        let mut last = 0;
        for &c in cuts.iter().chain(std::iter::once(&i.len())) {
            let c = c.min(i.len()).max(last);
            st.process(&i[last..c], &q[last..c], &mut oi, &mut oq);
            last = c;
        }
        (oi, oq)
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]
        // Feature: core-channelizer, Property 4: Chunk-split independence (stage level)
        // Validates: addendum §12.4
        #[test]
        fn rational_stage_is_split_independent(l in 1usize..8, m in 1usize..9, n in 1usize..3000, mut cuts in proptest::collection::vec(0usize..3000, 0..10)) {
            let proto = lowpass(0.4 / (l.max(m) as f64), 0.05 / (l.max(m) as f64), l as f64);
            let i: Vec<f32> = (0..n).map(|k| ((k * 7919) % 255) as f32 / 255.0 - 0.5).collect();
            let q: Vec<f32> = (0..n).map(|k| ((k * 104729) % 255) as f32 / 255.0 - 0.5).collect();
            cuts.sort_unstable();
            let whole = run_split(&mut RationalFir::new(l, m, &proto), &i, &q, &[]);
            let split = run_split(&mut RationalFir::new(l, m, &proto), &i, &q, &cuts);
            prop_assert_eq!(whole, split);
        }
        // Feature: core-channelizer, Property 4: Chunk-split independence (stage level)
        // Validates: addendum §12.4
        #[test]
        fn nco_is_split_independent(n in 1usize..5000, cut in 0usize..5000) {
            let mut a = (vec![1.0f32; n], vec![0.0f32; n]);
            let mut b = a.clone();
            Nco::new(12_345.6, 2_048_000.0).mix(&mut a.0, &mut a.1);
            let mut nco = Nco::new(12_345.6, 2_048_000.0);
            let c = cut.min(n);
            let (bi0, bi1) = b.0.split_at_mut(c);
            let (bq0, bq1) = b.1.split_at_mut(c);
            nco.mix(bi0, bq0);
            nco.mix(bi1, bq1);
            prop_assert_eq!(a, b);
        }
    }

    #[test]
    fn output_count_matches_rational_ratio() {
        let proto = lowpass(0.1, 0.05, 3.0);
        let mut st = RationalFir::new(3, 4, &proto);
        let (mut oi, mut oq) = (Vec::new(), Vec::new());
        st.process(&[0.0; 4000], &[0.0; 4000], &mut oi, &mut oq);
        assert_eq!(oi.len(), 3000);
    }

    #[test]
    fn stage_emits_the_ceiling_of_the_ratio() {
        // plan A12: Task 13's schedule proof relies on exactly this rule
        for &(l, m, n) in &[
            (1usize, 2usize, 33usize),
            (1, 2, 1),
            (3, 4, 2),
            (3, 4, 5),
            (16, 25, 7),
            (125, 256, 3),
        ] {
            let proto = lowpass(0.4 / (l.max(m) as f64), 0.05 / (l.max(m) as f64), l as f64);
            let mut st = RationalFir::new(l, m, &proto);
            let (mut oi, mut oq) = (Vec::new(), Vec::new());
            st.process(&vec![0.0; n], &vec![0.0; n], &mut oi, &mut oq);
            assert_eq!(oi.len(), (n * l).div_ceil(m), "{l}/{m} n={n}");
        }
    }

    /// Zero-stuff by L, convolve with the prototype, keep every M-th sample: the textbook
    /// definition the polyphase stage must reproduce (up to f32 summation order).
    fn reference_resample(l: usize, m: usize, h: &[f32], x: &[f32]) -> Vec<f32> {
        let count = (x.len() * l).div_ceil(m);
        (0..count)
            .map(|k| {
                let mut s = 0.0f64;
                for (j, &hj) in h.iter().enumerate() {
                    let u = (k * m) as i64 - j as i64;
                    if u >= 0 && (u as usize).is_multiple_of(l) {
                        if let Some(&xv) = x.get(u as usize / l) {
                            s += hj as f64 * xv as f64;
                        }
                    }
                }
                s as f32
            })
            .collect()
    }

    #[test]
    fn rational_stage_matches_the_zero_stuff_reference() {
        for &(l, m) in &[(1usize, 1usize), (1, 2), (3, 4), (4, 3), (5, 7), (16, 25)] {
            let proto = lowpass(0.4 / (l.max(m) as f64), 0.05 / (l.max(m) as f64), l as f64);
            let n = 700;
            let i: Vec<f32> = (0..n)
                .map(|k| ((k * 7919) % 255) as f32 / 255.0 - 0.5)
                .collect();
            let q: Vec<f32> = (0..n)
                .map(|k| ((k * 104729) % 255) as f32 / 255.0 - 0.5)
                .collect();
            let (oi, oq) = run_split(&mut RationalFir::new(l, m, &proto), &i, &q, &[13, 250]);
            let (ri, rq) = (
                reference_resample(l, m, &proto, &i),
                reference_resample(l, m, &proto, &q),
            );
            assert_eq!(oi.len(), ri.len(), "{l}/{m}");
            for (k, (a, b)) in oi.iter().zip(&ri).chain(oq.iter().zip(&rq)).enumerate() {
                assert!((a - b).abs() < 1e-4, "{l}/{m} k={k}: {a} vs {b}");
            }
        }
    }

    #[test]
    fn reset_restarts_the_stage_from_scratch() {
        let proto = lowpass(0.1, 0.05, 3.0);
        let x: Vec<f32> = (0..500).map(|k| (k as f32 * 0.37).sin()).collect();
        let mut st = RationalFir::new(3, 4, &proto);
        let first = run_split(&mut st, &x, &x, &[]);
        st.reset();
        assert_eq!(run_split(&mut st, &x, &x, &[]), first);
        assert_eq!((st.l(), st.prototype_len()), (3, proto.len()));
    }

    #[test]
    fn dot_matches_a_plain_sum_for_every_remainder() {
        for len in 0..40 {
            let a: Vec<f32> = (0..len).map(|k| k as f32 * 0.25 - 3.0).collect();
            let b: Vec<f32> = (0..len).map(|k| 1.0 - k as f32 * 0.125).collect();
            let want: f64 = a.iter().zip(&b).map(|(x, y)| *x as f64 * *y as f64).sum();
            assert!((dot(&a, &b) as f64 - want).abs() < 1e-3, "len={len}");
        }
    }

    #[cfg(target_arch = "x86_64")]
    type Kernel = fn(&[f32], &[f32]) -> f32;

    /// The AVX kernels by name, each as a dot of `h` with `x`, on hosts that have AVX. The two-output
    /// kernel runs `x` in every position, with a different second output on either side of it.
    #[cfg(target_arch = "x86_64")]
    fn avx_kernels() -> Vec<(&'static str, Kernel)> {
        if !std::arch::is_x86_feature_detected!("avx") {
            return Vec::new();
        }
        // SAFETY: AVX was just detected on this CPU.
        vec![
            ("one, I", |h, x| unsafe {
                dots_avx::<1>([h], [x], [h]).0[0]
            }),
            ("one, Q", |h, x| unsafe {
                dots_avx::<1>([h], [h], [x]).1[0]
            }),
            ("two, first I", |h, x| unsafe {
                dots_avx::<2>([h, x], [x, h], [h, h]).0[0]
            }),
            ("two, first Q", |h, x| unsafe {
                dots_avx::<2>([h, x], [h, h], [x, h]).1[0]
            }),
            ("two, second I", |h, x| unsafe {
                dots_avx::<2>([x, h], [h, x], [h, h]).0[1]
            }),
            ("two, second Q", |h, x| unsafe {
                dots_avx::<2>([x, h], [h, h], [h, x]).1[1]
            }),
        ]
    }

    /// A kernel must round like `dot`; a fused multiply-add would not. Lane 0 holds −(1 + 2⁻¹¹),
    /// then adds (1 + 2⁻¹²)² = 1 + 2⁻¹¹ + 2⁻²⁴. The product rounds to 1 + 2⁻¹¹ first, so the
    /// lane reads 0; fused, the product stays exact and the lane reads 2⁻²⁴.
    #[cfg(target_arch = "x86_64")]
    #[test]
    fn avx_kernels_round_the_product_before_adding() {
        let a = 1.0f32 + (2.0f32).powi(-12);
        let (mut x, mut y) = ([0.0f32; 16], [0.0f32; 16]);
        (x[0], y[0]) = (-(1.0 + (2.0f32).powi(-11)), 1.0);
        (x[8], y[8]) = (a, a);
        assert_eq!(dot(&x, &y).to_bits(), 0.0f32.to_bits());
        for (name, kernel) in avx_kernels() {
            assert_eq!(kernel(&x, &y).to_bits(), 0.0f32.to_bits(), "{name}");
        }
    }

    /// Exercise a specific output loop regardless of host CPU features.
    fn run_kernel(
        kernel: impl Fn(&mut RationalFir, u64, u64, &mut Vec<f32>, &mut Vec<f32>),
        st: &mut RationalFir,
        i: &[f32],
        q: &[f32],
        oi: &mut Vec<f32>,
        oq: &mut Vec<f32>,
    ) {
        let base = st.consumed;
        let end = base + i.len() as u64;
        st.hist_i.extend_from_slice(i);
        st.hist_q.extend_from_slice(q);
        kernel(st, base, end, oi, oq);
        st.consumed = end;
        let drop = st.hist_i.len() - (st.t - 1);
        st.hist_i.drain(..drop);
        st.hist_q.drain(..drop);
    }

    #[test]
    fn short_halves_match_general_windows_at_tile_edges() {
        for t in [11, 13, 15] {
            #[cfg(target_arch = "x86_64")]
            let calls = TILE_CALLS.get();
            for seed in 1..=100u32 {
                let mut state = seed;
                let mut sample = || {
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    match state % 16 {
                        0 => -0.0,
                        1 => 0.0,
                        2 => f32::from_bits(state & 0x807f_ffff),
                        _ => state as i32 as f32 * 1e-8,
                    }
                };
                let mut h: Vec<_> = (0..t).map(|_| sample()).collect();
                let mut i: Vec<_> = (0..4097).map(|_| sample()).collect();
                let q: Vec<_> = (0..4097).map(|_| sample()).collect();
                if seed == 1 {
                    // In a complete tile, 1 + 2^-11 cancels the rounded
                    // product (1 + 2^-12)^2, but not a fused product.
                    let a = 1.0 + 2.0f32.powi(-12);
                    h.fill(0.0);
                    h[t - 1] = -1.0 - 2.0f32.powi(-11);
                    h[t - 9] = a;
                    i[0] = 1.0;
                    i[8] = a;
                } else if seed == 2 {
                    h.fill(1.0);
                    i.fill(-0.0);
                }
                let mut tiled = RationalFir::new(1, 2, &h);
                let mut general = tiled.clone();
                let (mut oi, mut oq, mut ri, mut rq) = (vec![], vec![], vec![], vec![]);
                for n in [127, 0, 1, 126, 128, 129, 128, 255, 256, 257, 4095, 4096, 4097] {
                    if n == 4095 {
                        tiled.reset();
                        general.reset();
                    }
                    tiled.process(&i[..n], &q[..n], &mut oi, &mut oq);
                    run_kernel(RationalFir::outputs, &mut general, &i[..n], &q[..n],
                        &mut ri, &mut rq);
                    assert!(tiled.same_half_state(&general));
                    assert_eq!(tiled.next_n, general.next_n);
                    assert_eq!(tiled.next_p, 0);
                    assert_eq!(oi.len(), ri.len());
                    assert_eq!(oq.len(), rq.len());
                }
                for (x, y) in [(oi, ri), (oq, rq)] {
                    assert!(x.iter().map(|v| v.to_bits()).eq(y.iter().map(|v| v.to_bits())),
                        "taps={t}, seed={seed}");
                }
            }
            // The comparison above also holds when the vector path is never taken.
            #[cfg(target_arch = "x86_64")]
            if std::arch::is_x86_feature_detected!("avx2") {
                assert!(TILE_CALLS.get() > calls, "taps={t} never used the vector path");
            }
        }
    }

    #[test]
    fn stage_output_is_the_bits_of_the_reference_loop() {
        // Per-phase lengths on both sides of TWO_OUTPUT_MIN_TAPS, ratios with one phase and many,
        // and cuts that leave a last output alone at the end of a block.
        for (l, m, transition) in [
            (1usize, 2usize, 0.4),
            (1, 2, 0.05),
            (1, 2, 0.004),
            (3, 4, 0.05),
            (3, 4, 0.004),
            (16, 25, 0.002),
        ] {
            let proto = lowpass(
                0.4 / (l.max(m) as f64),
                transition / (l.max(m) as f64),
                l as f64,
            );
            let i: Vec<f32> = (0..7_001).map(|k| (k as f32 * 0.37).sin()).collect();
            let q: Vec<f32> = (0..7_001).map(|k| (k as f32 * 0.11).cos()).collect();
            let (mut st, mut reference) = (
                RationalFir::new(l, m, &proto),
                RationalFir::new(l, m, &proto),
            );
            let (mut oi, mut oq, mut ri, mut rq) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
            let mut portable = st.clone();
            let (mut pi, mut pq) = (Vec::new(), Vec::new());
            let mut last = 0;
            for cut in [1usize, 1, 2, 3, 500, 501, 4_000, 7_001] {
                st.process(&i[last..cut], &q[last..cut], &mut oi, &mut oq);
                run_kernel(
                    RationalFir::outputs_portable,
                    &mut portable,
                    &i[last..cut],
                    &q[last..cut],
                    &mut pi,
                    &mut pq,
                );
                run_kernel(
                    RationalFir::outputs,
                    &mut reference,
                    &i[last..cut],
                    &q[last..cut],
                    &mut ri,
                    &mut rq,
                );
                last = cut;
            }
            let bits = |v: &[f32]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
            assert!(!oi.is_empty());
            assert_eq!(bits(&pi), bits(&ri), "{l}/{m} portable I");
            assert_eq!(bits(&pq), bits(&rq), "{l}/{m} portable Q");
            assert_eq!(bits(&oi), bits(&ri), "{l}/{m} I, {} taps", proto.len());
            assert_eq!(bits(&oq), bits(&rq), "{l}/{m} Q, {} taps", proto.len());
        }
    }

    /// Either side of TWO_OUTPUT_MIN_TAPS, exactly: per-phase lengths 127, 128 and 129, with one
    /// phase and with three. The threshold moves cost, so it must not move a bit.
    #[test]
    fn two_output_threshold_does_not_change_the_output() {
        for (l, m) in [(1usize, 2usize), (3, 4)] {
            for per_phase in [127usize, 128, 129] {
                let proto: Vec<f32> = (0..per_phase * l)
                    .map(|k| ((k * 31 % 97) as f32 - 48.0) * 1e-3)
                    .collect();
                let i: Vec<f32> = (0..2_000).map(|k| (k as f32 * 0.37).sin()).collect();
                let q: Vec<f32> = (0..2_000).map(|k| (k as f32 * 0.11).cos()).collect();
                let (mut oi, mut oq, mut ri, mut rq) =
                    (Vec::new(), Vec::new(), Vec::new(), Vec::new());
                RationalFir::new(l, m, &proto).process(&i, &q, &mut oi, &mut oq);
                run_kernel(
                    RationalFir::outputs,
                    &mut RationalFir::new(l, m, &proto),
                    &i,
                    &q,
                    &mut ri,
                    &mut rq,
                );
                let bits = |v: &[f32]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
                assert!(!oi.is_empty());
                assert_eq!(bits(&oi), bits(&ri), "{l}/{m} {per_phase} I");
                assert_eq!(bits(&oq), bits(&rq), "{l}/{m} {per_phase} Q");
            }
        }
    }

    #[cfg(target_arch = "x86_64")]
    proptest! {
        #![proptest_config(ProptestConfig::with_cases(300))]
        // Every length from empty through several chunks and tails, with magnitudes far enough
        // apart that a different addition order would round differently.
        #[test]
        fn avx_kernels_match_the_reference_bits(
            pairs in proptest::collection::vec((-1e6f32..1e6, -1e-3f32..1e-3), 0..70),
        ) {
            let (a, b): (Vec<f32>, Vec<f32>) = pairs.into_iter().unzip();
            let want = dot(&a, &b).to_bits();
            for (name, kernel) in avx_kernels() {
                prop_assert_eq!(kernel(&a, &b).to_bits(), want, "{}", name);
            }
        }
    }

    #[test]
    fn direct_history_matches_serial_mix_across_resyncs_and_retunes() {
        let rate = 1_024_000.0;
        let mut serial = Nco::new(0.0, rate);
        let mut paired = serial.clone();
        let bits = |v: &[f32]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
        let mut history_i = vec![0.125];
        let mut history_q = vec![-0.25];
        let (mut expected_i, mut expected_q) = (history_i.clone(), history_q.clone());
        for (len, offset) in [
            (4095, 0.0),
            (1, -70_003.5),
            (8192, -70_003.5),
            (1, 0.0),
            (16_384, 0.0),
            (4097, 123_456.75),
            (0, 123_456.75),
            (20_481, 123_456.75),
        ] {
            serial.set_frequency(offset, rate);
            paired.set_frequency(offset, rate);
            let i: Vec<_> = (0..len).map(|k| (k as f32 * 0.13).sin()).collect();
            let q: Vec<_> = (0..len).map(|k| (k as f32 * 0.37).cos()).collect();
            let start = expected_i.len();
            expected_i.extend_from_slice(&i);
            expected_q.extend_from_slice(&q);
            serial.mix(&mut expected_i[start..], &mut expected_q[start..]);
            paired.mix_to(&i, &q, &mut history_i, &mut history_q);
            assert_eq!(bits(&history_i), bits(&expected_i));
            assert_eq!(bits(&history_q), bits(&expected_q));
            assert_eq!(paired.n, serial.n);
            assert_eq!(paired.re.to_bits(), serial.re.to_bits());
            assert_eq!(paired.im.to_bits(), serial.im.to_bits());
        }
    }

    // Feature: core-channelizer, Property 5: Translation (NCO stage)
    // Validates: addendum §12.5
    #[test]
    fn nco_translates_a_tone_at_the_offset_to_dc_with_continuous_phase() {
        let (fs, off) = (2_048_000.0f64, 12_345.6f64);
        let n = 3 * 4096 + 77; // crosses several resync points
        let (mut i, mut q): (Vec<f32>, Vec<f32>) = (0..n)
            .map(|k| {
                let ph = std::f64::consts::TAU * off * k as f64 / fs + 0.3;
                (ph.cos() as f32, ph.sin() as f32)
            })
            .unzip();
        let mut nco = Nco::new(off, fs);
        nco.mix(&mut i[..1000], &mut q[..1000]);
        nco.mix(&mut i[1000..], &mut q[1000..]);
        for k in 0..n {
            assert!((i[k] - 0.3f32.cos()).abs() < 1e-4, "i[{k}]={}", i[k]);
            assert!((q[k] - 0.3f32.sin()).abs() < 1e-4, "q[{k}]={}", q[k]);
        }
        nco.reset();
        let (mut a, mut b) = (vec![1.0f32; 4], vec![0.0f32; 4]);
        nco.mix(&mut a, &mut b);
        assert_eq!((a[0], b[0]), (1.0, 0.0));
        // Zero offset is an exact pass-through.
        let (mut a, mut b) = (vec![0.5f32; 9], vec![-0.25f32; 9]);
        Nco::new(0.0, fs).mix(&mut a, &mut b);
        assert_eq!((a, b), (vec![0.5f32; 9], vec![-0.25f32; 9]));
    }
}
