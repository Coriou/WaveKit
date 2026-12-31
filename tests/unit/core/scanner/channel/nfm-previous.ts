/**
 * Test-only reference for the original f64x2 kernel. The JS chain already
 * has its per-sample oscillator, triangle, f32 stores, resampler and biquads.
 * Match the old kernel's remaining difference here: oldest-first products
 * with four sums, including its different complex and real FIR tails.
 */
import {
	WidebandNfmChain,
	discriminatorTables,
} from "../../../../../src/core/scanner/channel/wideband-nfm.js"
import type { WidebandNfmOptions } from "../../../../../src/core/scanner/channel/wideband-nfm.js"

interface Fir {
	taps: Float32Array
	head: number
	hre: Float32Array
	him: Float32Array
	re: number
	im: number
	compute(): void
}

function dot(
	taps: Float32Array | Float64Array,
	line: Float32Array | Float64Array,
	oldest: number,
	real: boolean,
): number {
	const n = taps.length
	const sums = [0, 0, 0, 0]
	const end = n - (n % 4)
	let tail = 0
	for (let j = 0; j < n; j++) {
		const v = taps[n - 1 - j]! * line[(oldest + j) % n]!
		if (j < end) sums[j % 4] = sums[j % 4]! + v
		else if (real) tail += v
		else sums[0] = sums[0]! + v
	}
	const total = sums[0]! + sums[1]! + (sums[2]! + sums[3]!)
	return real ? total + tail : total
}

export function previousChain(opts: WidebandNfmOptions): WidebandNfmChain {
	const chain = new WidebandNfmChain(opts)
	const fields = chain as unknown as {
		stage2: Fir
		channel: Fir
		demod: { process(iq: Float32Array): Int16Array }
	}
	for (const f of [fields.stage2, fields.channel]) {
		f.compute = () => {
			f.re = dot(f.taps, f.hre, f.head, false)
			f.im = dot(f.taps, f.him, f.head, false)
		}
	}
	const { taps, scale, alpha } = discriminatorTables()
	const history = new Float64Array(taps.length)
	let head = 0
	let phase = 0
	let lastI = 0
	let lastQ = 0
	let deemph = 0
	fields.demod.process = iq => {
		const pcm = new Int16Array(Math.floor((phase + iq.length / 2) / 6))
		let written = 0
		for (let j = 0; j < iq.length; j += 2) {
			const re = iq[j]!
			const im = iq[j + 1]!
			const fm = Math.atan2(im * lastI - re * lastQ, re * lastI + im * lastQ)
			lastI = re
			lastQ = im
			deemph += alpha * (fm * scale - deemph)
			history[head] = 4 * deemph
			head = (head + 1) % history.length
			if (++phase < 6) continue
			phase = 0
			const x = dot(taps, history, head, true)
			pcm[written++] = Math.max(-32768, Math.min(32767, Math.round(x * 32767)))
		}
		return pcm
	}
	return chain
}
