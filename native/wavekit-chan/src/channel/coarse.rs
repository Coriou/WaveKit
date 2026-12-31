//! Shared IQ prefix. Only the live runtime attaches these, at install, before
//! publishing delay and taps. Every member sees exactly one call per input
//! block, with a pool barrier before the next block or control operation.
use super::{ChannelDsp, ChannelSpec, Nco, RationalFir};
use crate::design::lowpass_bounded;
use std::sync::{atomic::AtomicBool, Arc, Mutex, OnceLock};

// Fixed fractions of the capture rate. After two halvings Nyquist is Fs/8.
// At 1.024 Msps the pass radius is 89.6 kHz and the nearest centre is at
// most 76.8 kHz away, leaving 12.8 kHz for a voice channel and its guard.
const PITCH: f64 = 3.0 / 20.0;
const RADIUS: f64 = 7.0 / 80.0;
const MAX_TAPS: usize = 128;
const RENEW: u64 = 3 * (MAX_TAPS as u64 - 1);
type Prototypes = [Vec<f32>; 2];
static FILTERS: OnceLock<Prototypes> = OnceLock::new();

fn place(s: &ChannelSpec) -> Option<f64> {
    let fs = s.input_rate as f64;
    let pitch = fs * PITCH;
    let center = (s.offset_hz / pitch).round() * pitch + 0.0; // Canonicalise negative zero.
    let edge = (s.offset_hz - center).abs() + s.bandwidth_hz / 2.0 + s.transition_hz;
    (matches!(s.input_rate, 1_024_000 | 2_400_000)
        && s.output_rate <= s.input_rate / 8
        && edge <= RADIUS * fs)
        .then_some(center)
}

// On the preparation worker only. Both filters have cutoff 1/4 of their
// input rate. Stop at the nearest image of the entire guarded passband.
// Cancellation or failed verification leaves the normal plan in force.
pub(crate) fn prepare(s: &ChannelSpec, cancel: &AtomicBool) {
    if FILTERS.get().is_some() || place(s).is_none() {
        return;
    }
    let design = |pass| lowpass_bounded(0.25, 0.5 - 2.0 * pass, 1.0, MAX_TAPS, cancel);
    if let (Ok(a), Ok(b)) = (design(RADIUS), design(2.0 * RADIUS)) {
        let _ = FILTERS.set([a, b]);
    }
}

#[derive(Default)]
pub(super) struct Block {
    pub i: Vec<f32>,
    pub q: Vec<f32>,
}

struct Front {
    nco: Nco,
    first: RationalFir,
    second: RationalFir,
    end: u64,
    tmp: Block,
    output: Arc<Block>,
}

impl Front {
    fn new(nco: Nco) -> Self {
        let h = FILTERS.get().unwrap();
        Self {
            nco,
            first: RationalFir::new(1, 2, &h[0]),
            second: RationalFir::new(1, 2, &h[1]),
            end: 0,
            tmp: Block::default(),
            output: Arc::default(),
        }
    }

    fn process(&mut self, i: &[f32], q: &[f32]) {
        self.tmp.i.clear();
        self.tmp.q.clear();
        self.first.process_mixed(&mut self.nco, i, q, &mut self.tmp.i, &mut self.tmp.q);
        // All previous readers dropped their blocks before the pool returned.
        let out = Arc::get_mut(&mut self.output).expect("coarse block still in use");
        out.i.clear();
        out.q.clear();
        self.second.process(&self.tmp.i, &self.tmp.q, &mut out.i, &mut out.q);
        self.end += i.len() as u64;
    }
}

#[derive(Clone)]
pub(super) struct Split {
    front: Arc<Mutex<Front>>,
    center: f64,
    cursor: u64,
    check: Option<u64>,
}

impl Split {
    fn new(center: f64, nco: Nco) -> Self {
        Self {
            front: Arc::new(Mutex::new(Front::new(nco))),
            center,
            cursor: 0,
            check: Some(RENEW),
        }
    }

    fn identical(&self, peer: &Self) -> bool {
        if self.center.to_bits() != peer.center.to_bits() || self.cursor % 4 != peer.cursor % 4 {
            return false;
        }
        if Arc::ptr_eq(&self.front, &peer.front) {
            return true;
        }
        let (a, b) = (self.front.lock().unwrap(), peer.front.lock().unwrap());
        a.nco.same_state(&b.nco)
            && a.first.same_half_state(&b.first)
            && a.second.same_half_state(&b.second)
    }

    // The sample at the centre of the coarse window precedes the output
    // timestamp by D inputs. Give the residual mixer its phase there, and
    // cancel any accumulated coarse phase when joining an active front.
    pub(super) fn fine(&self, spec: &ChannelSpec) -> Nco {
        let f = self.front.lock().unwrap();
        let d = f.first.prototype_len() / 2 + 2 * (f.second.prototype_len() / 2);
        let fs = spec.input_rate as f64;
        let residual = spec.offset_hz - self.center;
        let mut fine = Nco::new(residual, fs / 4.0);
        fine.set_initial_phase(-f.nco.cycles() - residual * d as f64 / fs);
        fine
    }

    pub(super) fn block(&mut self, i: &[f32], q: &[f32]) -> Arc<Block> {
        let mut f = self.front.lock().unwrap();
        if self.cursor == f.end {
            f.process(i, q);
        }
        self.cursor += i.len() as u64;
        assert_eq!(self.cursor, f.end, "coarse members out of step");
        f.output.clone()
    }

    pub(super) fn retune(&mut self, delta: f64, fs: f64) {
        if delta == 0.0 {
            return;
        }
        self.center += delta;
        self.check = Some(self.cursor + RENEW);
        if Arc::get_mut(&mut self.front).is_none() {
            let f = self.front.lock().unwrap();
            let fork = Front {
                nco: f.nco.clone(),
                first: f.first.clone(),
                second: f.second.clone(),
                end: f.end,
                tmp: Block::default(),
                output: Arc::default(),
            };
            drop(f);
            self.front = Arc::new(Mutex::new(fork));
        }
        self.front.lock().unwrap().nco.set_frequency(self.center, fs);
    }

    pub(super) fn reset(&mut self, fs: f64) {
        *self = Self::new(self.center, Nco::new(self.center, fs));
    }
}

// One comparison round after both FIR windows have renewed at strides 1
// and 2. Compare only changed fronts, before lending any DSP to the pool.
pub(crate) fn merge<'a>(channels: impl Iterator<Item = &'a mut ChannelDsp>) {
    let mut ready: Vec<_> = channels.filter_map(|d| d.split.as_mut())
        .filter(|s| s.check.is_none_or(|at| s.cursor >= at)).collect();
    ready.sort_unstable_by_key(|s| s.check.is_some());
    for k in 0..ready.len() {
        let (previous, rest) = ready.split_at_mut(k);
        let s = &mut *rest[0];
        if s.check.take().is_some() {
            if let Some(p) = previous.iter().find(|p| s.identical(p)) {
                *s = (**p).clone();
            }
        }
    }
}

impl ChannelDsp {
    pub(crate) fn merge_due(&self) -> bool {
        self.split.as_ref().is_some_and(|s| s.check.is_some_and(|at| s.cursor >= at))
    }

    pub(crate) fn attach<'a>(&mut self, peers: impl Iterator<Item = &'a Self>) {
        let (Some(center), Some(h)) = (place(&self.spec), FILTERS.get()) else {
            return;
        };
        // Fs/8 or below guarantees two halvings and a private tail.
        let fs = self.spec.input_rate as f64;
        let old = [self.stages[0].prototype_len(), self.stages[1].prototype_len()];
        let new = [h[0].len(), h[1].len()];
        let delay = |t: [usize; 2]| (t[0] / 2 + 2 * (t[1] / 2)) as f64;
        let extra = (delay(new) - delay(old)) * self.spec.output_rate as f64 / fs;
        let mut peers = peers.peekable();
        if peers.peek().is_none() || extra.abs() > 2.0 {
            return;
        }
        // Synchronise the oscillator, including its absolute resync index.
        // Never copy a peer's samples. Both FIRs start from zero.
        let peer = peers.filter_map(|p| p.split.as_ref())
            .find(|s| s.center.to_bits() == center.to_bits() && s.cursor.is_multiple_of(4));
        let nco = peer.map_or_else(|| Nco::new(center, fs), |s| s.front.lock().unwrap().nco.clone());
        let split = Split::new(center, nco);
        self.filter_taps = self.filter_taps - old[0] - old[1] + new[0] + new[1];
        self.group_delay += extra;
        self.stages.drain(..2);
        self.nco = split.fine(&self.spec);
        self.split = Some(split);
    }
}

#[cfg(test)]
impl ChannelDsp {
    pub(crate) fn shares_with(&self, other: &Self) -> bool {
        matches!((&self.split, &other.split), (Some(a), Some(b)) if Arc::ptr_eq(&a.front, &b.front))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channel::Format;
    use std::f64::consts::TAU;

    fn pager(rate: u64, offset: f64) -> ChannelDsp {
        let spec = ChannelSpec {
            input_rate: rate,
            offset_hz: offset,
            bandwidth_hz: 12_000.0,
            transition_hz: 2_500.0,
            output_rate: 48_000,
            format: Format::Cf32,
            gain: 1.0,
            afc_max_hz: None,
        };
        prepare(&spec, &AtomicBool::new(false));
        ChannelDsp::new(spec).unwrap()
    }

    fn at_edge(rate: u64, sign: f64) -> ChannelDsp {
        let fs = rate as f64;
        let mut d = pager(rate, sign * (1.5 * fs * PITCH - 1.0));
        let direct = d.group_delay_samples();
        let other = pager(rate, sign * fs * PITCH);
        d.attach([&other].into_iter());
        assert_eq!(d.split.as_ref().unwrap().center, sign * fs * PITCH);
        assert!((d.group_delay_samples() - direct).abs() <= 2.0);
        d
    }

    #[test]
    fn edge_pager_rejects_guard_tones_and_coarse_images_by_sixty_db() {
        for rate in [1_024_000, 2_400_000] {
            let fs = rate as f64;
            for side in [-1.0, 1.0] {
                let mut d = at_edge(rate, side);
                for image in [-fs / 4.0, 0.0, fs / 4.0, fs / 2.0] {
                    for delta in [-8_500.0, 0.0, 8_500.0] {
                        if image == 0.0 && delta == 0.0 {
                            continue;
                        }
                        let w = TAU * (d.offset_hz() + image + delta) / fs;
                        let (i, q): (Vec<_>, Vec<_>) = (0..rate / 50)
                            .map(|n| {
                                let (s, c) = (w * n as f64).sin_cos();
                                (c as f32, s as f32)
                            })
                            .unzip();
                        d.reset();
                        let (i, q) = d.process_f32(&i, &q);
                        let power = i.iter().zip(&q).skip(480)
                            .map(|(x, y)| (x * x + y * y) as f64)
                            .sum::<f64>() / 480.0;
                        assert!(power <= 1e-6, "{rate} {side} {image} {delta}: {power}");
                    }
                }
            }
        }
    }

    #[test]
    fn weak_edge_carrier_survives_a_full_scale_neighbour_and_image() {
        for rate in [1_024_000, 2_400_000] {
            for blocker in [8501.0, -(rate as f64) / 4.0] {
                for format in [Format::Cf32, Format::Cu8] {
                    let mut shared = at_edge(rate, 1.0);
                    shared.spec.format = format;
                    shared.spec.gain = 32.0;
                    let mut direct = ChannelDsp::new(shared.spec.clone()).unwrap();
                    let (i, q): (Vec<_>, Vec<_>) = (0..rate / 50).map(|k| {
                        let t = TAU * k as f64 / rate as f64;
                        let w = shared.offset_hz() * t;
                        let (s, c) = w.sin_cos();
                        let (y, x) = (w + blocker * t).sin_cos();
                        ((0.01 * c + x) as f32, (0.01 * s + y) as f32)
                    }).unzip();
                    let measure = |d: &mut ChannelDsp| {
                        let mid = i.len() / 2;
                        d.process_f32(&i[..mid], &q[..mid]);
                        let mut out = Vec::new();
                        let result = d.process(&i[mid..], &q[mid..], &mut out);
                        assert_eq!((result.samples, result.saturated), (480, 0));
                        let read = |b: &[u8]| match format {
                            Format::Cf32 => f32::from_le_bytes(b.try_into().unwrap()) as f64,
                            Format::Cu8 => (b[0] as f64 - 128.0) / (127.5 * 32.0),
                        };
                        let error: f64 = out.chunks_exact(format.sample_bytes()).map(|pair| {
                            let (a, b) = pair.split_at(pair.len() / 2);
                            (read(a) - 0.01).powi(2) + read(b).powi(2)
                        }).sum();
                        (error / 480.0).sqrt()
                    };
                    let (px, split) = (measure(&mut direct), measure(&mut shared));
                    // −60 dB plus one quantisation step per component.
                    let limit = if format == Format::Cu8 { 0.00135 } else { 0.00102 };
                    assert!(px <= limit && split <= limit, "{rate} {blocker} {format:?}: {px} {split}");
                }
            }
        }
    }

    #[test]
    fn pager_symbols_at_both_bin_edges_survive_odd_splits() {
        for rate in [1_024_000, 2_400_000] {
            for side in [-1.0, 1.0] {
                let mut d = at_edge(rate, side);
                let mut phase = 0.0;
                let mark = |n: u64| (0xa5c3_u64 >> (n % 16)) & 1 != 0;
                let (i, q): (Vec<_>, Vec<_>) = (0..rate / 20)
                    .map(|n| {
                        let shift = if mark(n * 1200 / rate) { 4500.0 } else { -4500.0 };
                        phase += TAU * (d.offset_hz() + shift) / rate as f64;
                        let (s, c) = phase.sin_cos();
                        (c as f32, s as f32)
                    })
                    .unzip();
                let (mut oi, mut oq) = (Vec::new(), Vec::new());
                for (a, b) in i.chunks(257).zip(q.chunks(257)) {
                    let (x, y) = d.process_f32(a, b);
                    oi.extend(x);
                    oq.extend(y);
                }
                assert_eq!(oi.len(), 2400);
                let delay = d.group_delay_samples().round() as usize;
                for symbol in 0..56 {
                    let start = delay + 40 * symbol + 10;
                    let decision: f32 = (start..start + 20)
                        .map(|k| oi[k] * oq[k + 1] - oq[k] * oi[k + 1])
                        .sum();
                    let sign = if mark(symbol as u64) { 1.0 } else { -1.0 };
                    assert!(sign * decision > 8.0, "{rate} {side} {symbol}: {decision}");
                }
            }
        }
    }

    #[test]
    fn late_join_respects_the_decimation_phase_and_published_delay() {
        for rate in [1_024_000, 2_400_000] {
            for skew in 0..4 {
                let mut a = at_edge(rate, 1.0);
                let mut b = pager(rate, a.offset_hz() - 13_250.0);
                let start = 4100 + skew;
                let fs = rate as f64;
                let w = TAU * (b.offset_hz() + 3000.0) / fs;
                let (i, q): (Vec<_>, Vec<_>) = (0..start + rate as usize / 50)
                    .map(|n| {
                        let (s, c) = (w * (n as f64 - start as f64)).sin_cos();
                        (c as f32, s as f32)
                    })
                    .unzip();
                a.process_f32(&i[..start], &q[..start]);
                b.attach([&a].into_iter());
                assert!(!a.shares_with(&b));
                a.process_f32(&i[start..], &q[start..]);
                let (oi, oq) = b.process_f32(&i[start..], &q[start..]);
                merge([&mut a, &mut b].into_iter());
                assert_eq!(a.shares_with(&b), skew == 0);
                assert_eq!(oi.len(), 960);
                // After startup, the tone follows the published fractional
                // delay, including the private polyphase resampler.
                for k in 480..960 {
                    let phase = TAU * (k as f64 - b.group_delay_samples()) * 3000.0 / 48_000.0;
                    let (s, c) = phase.sin_cos();
                    assert!((oi[k] as f64 - c).hypot(oq[k] as f64 - s) < 0.01);
                }
            }
        }
    }

    #[test]
    fn unsuitable_width_and_pass_through_keep_the_original_chain() {
        let other = pager(1_024_000, 0.0);
        for out in [48_000, 1_024_000] {
            let mut spec = other.spec.clone();
            spec.offset_hz = 76_799.0;
            spec.bandwidth_hz = 40_000.0;
            spec.output_rate = out;
            let mut d = ChannelDsp::new(spec).unwrap();
            let original = (d.stage_count(), d.group_delay_samples(), d.filter_taps());
            d.attach([&other].into_iter());
            assert!(d.split.is_none());
            assert_eq!(original, (d.stage_count(), d.group_delay_samples(), d.filter_taps()));
        }
    }

    #[test]
    fn retune_forks_the_actual_history_and_gap_detaches_only_the_affected_members() {
        let mut a = at_edge(1_024_000, 1.0);
        let mut b = pager(1_024_000, a.offset_hz());
        b.attach([&a].into_iter());
        assert!(!a.shares_with(&b));
        let mut reference = at_edge(1_024_000, 1.0);
        let x: Vec<_> = (0..8195).map(|k| (k as f32 * 0.23).cos()).collect();
        for d in [&mut a, &mut b, &mut reference] {
            d.process_f32(&x, &x);
        }
        merge([&mut a, &mut b].into_iter());
        assert!(a.shares_with(&b));
        b.retune(-32_000.0);
        reference.recenter(-32_000.0, -32_000.0 - reference.offset_hz());
        assert!(!a.shares_with(&b));
        assert_eq!(b.process_f32(&x, &x), reference.process_f32(&x, &x));

        a.reset();
        let mut late = pager(1_024_000, a.offset_hz());
        late.attach([&a].into_iter());
        assert!(!a.shares_with(&late));
        reference = at_edge(1_024_000, 1.0);
        for d in [&mut a, &mut late, &mut reference] {
            d.process_f32(&x, &x);
        }
        merge([&mut a, &mut late].into_iter());
        assert!(a.shares_with(&late));
        a.reset();
        assert!(!a.shares_with(&late));
        assert_eq!(late.process_f32(&x, &x), reference.process_f32(&x, &x));
    }
}
