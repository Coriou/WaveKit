/**
 * A symbol transition concentrates energy in the squared first difference
 * of discriminator audio. Retain only 20 ms projections, never the PCM.
 * A clock can name an admitted file, but cannot prove a protocol.
 */
const BLOCK = 160 // 8 kHz, 20 ms
const SECOND = 50
const RUN_WINDOW = 25 // 500 ms
const COVER_WINDOW = 10 // 200 ms
const MIN_COHERENCE = 0.5
// Measured on open squelch near −7 dBFS and a quieted carrier near
// −12 dBFS. Allow 40 ms of uncertainty at signal transitions.
const QUIET_DBFS = -9.5
const MAX_UNCOVERED = 2
// Measured weighted shares: real digital calls reach 0.23, steady tones
// at a carrier-to-noise ratio of 3 dB (1,200 Hz) or 9 dB (2,400 Hz)
// start near 0.33. A weaker 2,400 Hz tone in hiss can still pass.
const TONE_SHARE = 0.28
const MAX_BLOCKS = 180 * SECOND // 120 s file plus headroom for a three-minute trial
const OFFSET_STEPS = 30 // ±3 Hz in 0.1 Hz increments
const STRIDE = 13 // power, two complex clocks, four complex tones
const COS = Float64Array.from({ length: 20 }, (_, i) =>
	Math.cos((Math.PI * i) / 10),
)
const SIN = Float64Array.from({ length: 20 }, (_, i) =>
	Math.sin((Math.PI * i) / 10),
)

// 1,200 and 2,400 Hz complete three and six cycles per 20 samples.
// Squaring the difference doubles the frequency of a steady tone.
function project(
	data: Float32Array,
	at: number,
	bins: Float64Array,
	cycles: number,
) {
	let x = 0
	let y = 0
	for (let i = 0; i < bins.length; i++) {
		const phase = (i * cycles) % 20
		x += bins[i]! * COS[phase]!
		y -= bins[i]! * SIN[phase]!
	}
	data[at] = x
	data[at + 1] = y
}

/** Prefix sums at one residual frequency. A window then needs just
 * two differences. Reuse the same scratch for every offset and rate. */
class Sums {
	readonly x: Float64Array
	readonly y: Float64Array
	readonly energy: Float64Array
	constructor(n: number) {
		this.x = new Float64Array(n + 1)
		this.y = new Float64Array(n + 1)
		this.energy = new Float64Array(n + 1)
	}

	mix(
		data: Float32Array,
		component: number,
		offset: number,
		start: number,
		end: number,
	) {
		const phase = (-2 * Math.PI * offset) / SECOND
		const cos = Math.cos(phase)
		const sin = Math.sin(phase)
		let a = 1
		let b = 0
		let x = 0
		let y = 0
		this.x[start] = 0
		this.y[start] = 0
		for (
			let i = start, j = start * STRIDE + component;
			i < end;
			i++, j += STRIDE
		) {
			const u = data[j]!
			const v = data[j + 1]!
			x += a * u - b * v
			y += a * v + b * u
			this.x[i + 1] = x
			this.y[i + 1] = y
			const next = a * cos - b * sin
			b = a * sin + b * cos
			a = next
		}
	}

	power(from: number, to: number) {
		const x = this.x[to]! - this.x[from]!
		const y = this.y[to]! - this.y[from]!
		return x * x + y * y
	}

	coherence(from: number, to: number) {
		const total = this.energy[to]! - this.energy[from]!
		return total > 0 ? this.power(from, to) / ((to - from) * total) : 0
	}
}

function toneShare(
	data: Float32Array,
	sums: Sums,
	component: number,
	offset: number,
	start: number,
	end: number,
) {
	// A half-second window can extend into loud hiss at either edge.
	// Count each block once per qualifying window that includes it.
	// Runs span at least two windows, so the weights rise to 25, stay
	// there through the middle and fall back to one at the other end.
	let total = 0
	for (let i = start; i < end; i++) {
		const weight = Math.min(i - start + 1, RUN_WINDOW, end - i)
		total += weight * data[i * STRIDE]!
	}
	if (!total) return 0
	// At 8 kHz, tones at half the clock and its reflection about
	// 2 kHz produce the same squared line, with opposite offsets.
	let peak = 0
	for (const folded of [false, true]) {
		const bin = component + (folded ? 8 : 4)
		const centre = folded ? -offset / 2 : offset / 2
		for (let i = -4; i <= 4; i++) {
			sums.mix(data, bin, centre + i / 4, start, end)
			// Sum the complex projections of all windows before taking
			// power. This tests one steady line across the entire run.
			let x = 0
			let y = 0
			for (let j = start + RUN_WINDOW; j <= end; j++) {
				x += sums.x[j]! - sums.x[j - RUN_WINDOW]!
				y += sums.y[j]! - sums.y[j - RUN_WINDOW]!
			}
			peak = Math.max(peak, x * x + y * y)
		}
	}
	const samples = (end - start - RUN_WINDOW + 1) * RUN_WINDOW * BLOCK
	return (2 * peak) / (samples * total)
}

function measure(
	data: Float32Array,
	n: number,
	component: number,
	sums: Sums,
	required: Uint8Array,
	pitched: Uint8Array,
) {
	for (let i = 0, j = component; i < n; i++, j += STRIDE) {
		const x = data[j]!
		const y = data[j + 1]!
		sums.energy[i + 1] = sums.energy[i]! + x * x + y * y
	}
	let start = 0
	let end = 0
	let offset = 0
	let score = 0
	let peak = 0
	let peakOffset = 0
	for (let step = -OFFSET_STEPS; step <= OFFSET_STEPS; step++) {
		const hz = step / 10
		sums.mix(data, component, hz, 0, n)
		// Keep the command's peak strength and offset as diagnostics only.
		const power = sums.power(0, n)
		if (power > peak) {
			peak = power
			peakOffset = hz
		}
		let longest = 0
		let length = 0
		let sum = 0
		for (let i = RUN_WINDOW; i <= n; i++) {
			const k = sums.coherence(i - RUN_WINDOW, i)
			if (k < MIN_COHERENCE) {
				length = 0
				sum = 0
				continue
			}
			length = length ? length + 1 : RUN_WINDOW
			sum += k
			// Within one offset take the first longest run. Across offsets,
			// break length ties by mean coherence (equal window counts).
			if (length <= longest) continue
			longest = length
			if (length > end - start || (length === end - start && sum > score)) {
				start = i - length
				end = i
				score = sum
				offset = hz
			}
		}
	}
	const length = end - start
	let uncovered = 0
	let uncoveredPitch = 0
	let tone = 0
	if (length >= SECOND) {
		// Check the whole file at this offset. A gain step can split two
		// stretches of the same transmission. A spoken reply has quiet
		// blocks without a local clock, even inside the longer run.
		sums.mix(data, component, offset, 0, n)
		const covered = new Uint8Array(n)
		for (let i = COVER_WINDOW; i <= n; i++) {
			if (sums.coherence(i - COVER_WINDOW, i) >= MIN_COHERENCE)
				covered.fill(1, i - COVER_WINDOW, i)
		}
		for (let i = 0; i < n; i++) {
			if (covered[i]) continue
			if (required[i]) uncovered++
			if (pitched[i]) uncoveredPitch++
		}
		tone = toneShare(data, sums, component, offset, start, end)
	}
	const signal = n ? peak / n : 0
	const background = n > 1 ? (sums.energy[n]! - signal) / (n - 1) : 0
	return {
		db: peak
			? 10 * Math.log10(signal / Math.max(background, signal * 1e-10))
			: null,
		peakOffset: peak ? peakOffset : null,
		burst: {
			start: start / SECOND,
			seconds: length / SECOND,
			coherence: length ? Math.min(1, score / (length - RUN_WINDOW + 1)) : 0,
			offset,
			uncovered: length >= SECOND ? uncovered : null,
			uncoveredPitch: length >= SECOND ? uncoveredPitch : null,
			toneShare: length >= SECOND ? tone : null,
		},
	}
}

function analyse(data: Float32Array, n: number, pitched: Uint8Array) {
	// Average five block levels in dB, centred and zero-padded at the ends.
	const required = new Uint8Array(n)
	const levels = new Float64Array(n + 4)
	for (let i = 0; i < n; i++) {
		levels[i + 2] =
			10 * Math.log10(data[i * STRIDE]! / (BLOCK * 32768 ** 2) + 1e-9)
	}
	for (let i = 0; i < n; i++) {
		let sum = 0
		for (let j = i; j < i + 5; j++) sum += levels[j]!
		required[i] = pitched[i]! || Number(sum < 5 * QUIET_DBFS)
	}
	const sums = new Sums(n)
	const slow = measure(data, n, 1, sums, required, pitched)
	const fast = measure(data, n, 3, sums, required, pitched)
	// A tone can also generate a harmonic at the other clock rate.
	// Either half-clock line therefore vetoes the file's digital label.
	const tone =
		Math.max(slow.burst.toneShare ?? 0, fast.burst.toneShare ?? 0) >= TONE_SHARE
	const qualify = (run: typeof slow.burst) => ({
		...run,
		// The tolerance is for quiet edges. Pitch without its own clock can
		// be a reply whose ends are covered by the bursts around it.
		digital:
			!tone &&
			run.uncovered !== null &&
			run.uncovered <= MAX_UNCOVERED &&
			run.uncoveredPitch === 0,
	})
	return {
		s24: slow.db,
		s48: fast.db,
		offset24: slow.peakOffset,
		offset48: fast.peakOffset,
		burst24: qualify(slow.burst),
		burst48: qualify(fast.burst),
	}
}

export class SymbolClockMeter {
	private readonly difference = new Float64Array(10)
	private readonly audio = new Float64Array(20)
	private readonly pitched = new Uint8Array(MAX_BLOCKS)
	private frameEnd = 0
	private previousPitched = false
	private previous = 0
	private power = 0
	private samples = 0
	private blocks = 0
	private data = new Float32Array(256 * STRIDE)
	private cached: ReturnType<typeof analyse> | undefined

	// Speech frames and clock blocks have different boundaries. Mark
	// every block touched by two consecutive pitched frames, including
	// a block still being collected at the end of the current push.
	frame(pitched: boolean, samples: number): void {
		this.frameEnd += samples
		if (pitched && this.previousPitched) {
			this.pitched.fill(
				1,
				Math.floor((this.frameEnd - 2 * samples) / BLOCK),
				Math.ceil(this.frameEnd / BLOCK),
			)
			this.cached = undefined
		}
		this.previousPitched = pitched
	}

	push(pcm: Int16Array): void {
		if (this.blocks > MAX_BLOCKS) return
		if (pcm.length > (MAX_BLOCKS - this.blocks) * BLOCK - this.samples) {
			this.blocks = MAX_BLOCKS + 1
			this.cached = undefined
			return
		}
		for (let i = 0; i < pcm.length; i++) {
			const x = pcm[i]!
			const d = x - this.previous
			this.previous = x
			this.power += x * x
			this.difference[this.samples % 10]! += d * d
			this.audio[this.samples % 20]! += x
			if (++this.samples !== BLOCK) continue
			this.samples = 0
			this.cached = undefined
			const at = this.blocks++ * STRIDE
			if (at === this.data.length) {
				const larger = new Float32Array(Math.min(MAX_BLOCKS * STRIDE, at * 2))
				larger.set(this.data)
				this.data = larger
			}
			this.data[at] = this.power
			project(this.data, at + 1, this.difference, 6)
			project(this.data, at + 3, this.difference, 12)
			project(this.data, at + 5, this.audio, 3)
			project(this.data, at + 7, this.audio, 6)
			project(this.data, at + 9, this.audio, 7) // 2,800 Hz
			project(this.data, at + 11, this.audio, 4) // 1,600 Hz
			this.difference.fill(0)
			this.audio.fill(0)
			this.power = 0
		}
	}

	reading() {
		// Require a full second and abstain if a file exceeded the buffer.
		return (this.cached ??= analyse(
			this.data,
			this.blocks < SECOND || this.blocks > MAX_BLOCKS ? 0 : this.blocks,
			this.pitched,
		))
	}
}
