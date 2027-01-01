import type { TunerGainAdvice } from "@wavekit/api-types"

export const NO_GAIN_ADVICE = Object.freeze({ state: "none" } as const)

/**
 * Passive component histogram for live rtl_tcp CU8. Sample once per 512 bytes
 * on average (~12,500 reads/s at 3.2 Msps). Jitter avoids phase locking to a
 * carrier or pulse train. Keep the sequence and offset across TCP boundaries.
 */
export class GainAdviceMonitor {
	private readonly histogram = new Uint32Array(256)
	private skip = 0
	private seed = 1
	private lastAt: number
	private severeMs = 0
	private intervals = 0
	private recoveryMs = 0
	private sampled = 0
	private low = 0
	private high = 0
	private shoulders = 0
	private center = 0
	private current: TunerGainAdvice = NO_GAIN_ADVICE

	constructor(now: number) {
		this.lastAt = now
	}

	get advice(): TunerGainAdvice {
		return this.current
	}

	feed(chunk: Buffer): void {
		let i = this.skip
		while (i < chunk.length) {
			this.histogram[chunk[i]!]!++
			this.seed = (Math.imul(1664525, this.seed) + 1013904223) >>> 0
			i += 256 + (this.seed >>> 23)
		}
		this.skip = i - chunk.length
	}

	/** One source metrics tick. True only on a transition worth publishing. */
	observe(now: number, rate: number): boolean {
		const elapsed = now - this.lastAt
		this.lastAt = now
		const h = this.histogram
		const low = h[0]!
		const high = h[255]!
		let count = 0
		let codes = 0
		let shoulders = 0
		let center = 0
		for (let i = 0; i < h.length; i++) {
			count += h[i]!
			if (h[i] !== 0) codes++
			if ((i >= 16 && i < 64) || (i >= 192 && i < 240)) shoulders += h[i]!
			if (i >= 120 && i < 136) center += h[i]!
		}
		h.fill(0)

		// Never turn stale data, a clock jump or a trickle into minutes of proof.
		const valid =
			elapsed > 0 &&
			elapsed <= 7500 &&
			count >= Math.max(2048, (rate * elapsed) / 1000 / 512)
		// scripts/bench/gain-study.py: both rails, with a spread of ordinary
		// codes between. A high RMS, isolated peaks or very few codes mislead.
		const severe =
			valid &&
			// A coherent carrier can round to both rails without ever clipping.
			codes >= 32 &&
			low >= 0.12 * count &&
			high >= 0.12 * count &&
			low + high <= 0.7 * count &&
			shoulders >= 0.1 * count &&
			center <= 0.1 * count

		if (!severe) {
			this.severeMs = this.intervals = this.sampled = 0
			this.low = this.high = this.shoulders = this.center = 0
			this.recoveryMs += elapsed
			if (this.current.state === "none" || (valid && this.recoveryMs < 30000))
				return false
			this.current = NO_GAIN_ADVICE
			return true
		}

		this.severeMs += elapsed
		// Isolated bursts cannot keep an old warning alive indefinitely.
		// Only sustained overload cancels the relief already observed.
		if (this.severeMs >= 30000) this.recoveryMs = 0
		if (this.current.state !== "none") return false
		this.intervals++
		this.sampled += count
		this.low += low
		this.high += high
		this.shoulders += shoulders
		this.center += center
		if (this.severeMs < 120000 || this.intervals < 24) return false

		const percent = (n: number) => Math.round((n * 10000) / this.sampled) / 100
		this.current = Object.freeze({
			state: "too-high",
			since: new Date(now).toISOString(),
			durationMs: this.severeMs,
			sampledComponents: this.sampled,
			lowRailPercent: percent(this.low),
			highRailPercent: percent(this.high),
			shoulderPercent: percent(this.shoulders),
			centerPercent: percent(this.center),
		})
		return true
	}
}
