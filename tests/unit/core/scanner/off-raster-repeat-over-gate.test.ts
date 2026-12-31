// Modelled on a recorded repeat-over pattern: one weak analog over, replayed several times,
// whose carrier sits on the edge of a channel-gate slot (the band's 9 kHz slots on a 12.5 kHz
// raster leave a 3.5 kHz gap between slots). Synthetic values only.
import { describe, expect, it } from "vitest"
import {
	CHANNEL_GATE_K_DB,
	CHANNEL_GATE_MARGIN_DB,
	type ChannelPlan,
} from "../../../../src/core/scanner/scanner-redesign-contract.js"
import { createChannelGate } from "../../../../src/core/spectrum/channel-gate.js"
import type { TrackSnapshot } from "../../../../src/core/spectrum/types.js"
import {
	addInto,
	gaussianNoise,
	mulberry32,
	zerosIq,
	type Iq,
	type Rng,
} from "../../../mocks/scanner/signals.js"
import {
	BLOCK,
	CENTRE,
	FS,
	Harness,
	N,
	yieldToRpc,
} from "../spectrum/pipeline-harness.js"

const RASTER = 12_500
const SLOT = 9_000

/** One raster entry over `[lo, hi)`: 9 kHz slots every 12.5 kHz from `first`. */
function rasterPlan(lo: number, hi: number, first: number): ChannelPlan {
	return {
		sourceId: "s1",
		defaultWidthHz: RASTER,
		entries: [
			{
				startHz: lo,
				endHz: hi,
				widthHz: SLOT,
				rasterHz: RASTER,
				firstChannelHz: first,
				burst: false,
				rangeKey: "uhf",
			},
		],
	}
}

describe("channel gate: an over between two raster slots", () => {
	const TUNE = 100_000_000
	const BIN_HZ = 1_000
	const BINS = 64
	const FLOOR_DB = -100
	// Slots centred on 100.00625 and 100.01875 MHz: [100.00175, 100.01075) and
	// [100.01425, 100.02325). 100.012 MHz lies in the gap between them.
	const first = TUNE + 6_250 - 8 * RASTER

	function gate() {
		const g = createChannelGate({
			binHz: BIN_HZ,
			blockMs: 50,
			centreHz: TUNE,
			bins: BINS,
		})
		g.setPlan(rasterPlan(TUNE - 32_000, TUNE + 32_000, first))
		return g
	}

	/** A flat floor with three bins `riseDb` above it, centred on `centreHz`. */
	function blockAt(centreHz: number, riseDb: number) {
		const power = new Float32Array(BINS).fill(FLOOR_DB)
		const floor = new Float32Array(BINS).fill(FLOOR_DB)
		const mid = Math.round((centreHz - TUNE) / BIN_HZ) + BINS / 2
		for (let i = mid - 1; i <= mid + 1; i++) power[i] = FLOOR_DB + riseDb
		return { power, floor, masked: new Uint8Array(BINS) }
	}

	it("reads the same over the same whether it sits on a slot or in the gap between two", () => {
		const onSlot = gate()
		const a = blockAt(TUNE + 6_000, 10)
		onSlot.block(a.power, a.floor, a.masked, BLOCK)
		const slotSnr = onSlot.gateOf(TUNE + 6_000, 3_000).channelSnrDb
		// Control: on a slot the over clears the pass level k + margin.
		expect(slotSnr).toBeGreaterThanOrEqual(
			CHANNEL_GATE_K_DB + CHANNEL_GATE_MARGIN_DB,
		)

		const inGap = gate()
		const b = blockAt(TUNE + 12_000, 10)
		inGap.block(b.power, b.floor, b.masked, BLOCK)
		const gapSnr = inGap.gateOf(TUNE + 12_000, 3_000).channelSnrDb
		// The same emission 6 kHz up, off the slot raster, must not lose its channel SNR.
		expect(gapSnr).toBeGreaterThanOrEqual(slotSnr - 1)
	})
})

describe("pipeline: one weak over replayed at different sample offsets", () => {
	// FM over with a 1 kHz tone: one modulation period per FFT frame (N / FS = 1 ms), so the
	// frame grid samples the swing at a phase set by the over's sample offset.
	const TONE_HZ = FS / N
	const DEVIATION_HZ = 1_500
	const OVER_S = 4
	const GAP_S = 3
	const CARRIER_OFFSET = 20_000
	// The slot below the carrier ends exactly at the carrier; the next starts 3.5 kHz above.
	const slotCentre = CENTRE + CARRIER_OFFSET - SLOT / 2
	const half = (N / 2) * (FS / N)
	const plan = rasterPlan(CENTRE - half, CENTRE + half, slotCentre - 2 * RASTER)
	const NOISE_SIGMA = 0.05

	function over(amp: number, offsetHz: number): Iq {
		const n = OVER_S * FS
		const out = zerosIq(n)
		const beta = DEVIATION_HZ / TONE_HZ
		for (let i = 0; i < n; i++) {
			const t = i / FS
			const ph =
				2 * Math.PI * offsetHz * t + beta * Math.sin(2 * Math.PI * TONE_HZ * t)
			out.re[i] = amp * Math.cos(ph)
			out.im[i] = amp * Math.sin(ph)
		}
		return out
	}

	async function replay(
		amp: number,
		offsetHz: number,
		shifts: readonly number[],
	): Promise<boolean[]> {
		const h = new Harness()
		h.start()
		h.send({ kind: "channel-plan", plan })
		const rng: Rng = mulberry32(20261127)
		const noise = (n: number) => gaussianNoise(rng, n, NOISE_SIGMA)
		h.push(noise(40 * BLOCK))
		const sig = over(amp, offsetHz)
		const windows: { from: number; to: number }[] = []
		for (const shift of shifts) {
			// Every other length is a whole number of frames: land the over `shift` samples
			// after a frame boundary.
			const extra = (((shift - (h.sample % N)) % N) + N) % N
			h.push(noise(GAP_S * FS + extra))
			const from = h.sample
			h.push(addInto(noise(sig.re.length), sig))
			windows.push({ from, to: h.sample })
			await yieldToRpc()
		}
		h.push(noise(GAP_S * FS))
		const tracks: TrackSnapshot[] = h.tracks()
		return windows.map(w =>
			tracks.some(
				t =>
					t.gate === "passed" &&
					t.startSample >= w.from - BLOCK &&
					t.startSample < w.to &&
					Math.abs(t.centreHz - (CENTRE + offsetHz)) < 4_000,
			),
		)
	}

	// Offsets of the recorded replay's four plays, scaled from a 1024-point frame to N.
	const SHIFTS = [0, 141, 26, 167]
	// Sixteen uniform offsets across one frame.
	const UNIFORM = Array.from({ length: 16 }, (_, i) => (i * N) / 16)
	const ALL = UNIFORM.map(() => true)

	it("passes the gate on every replay when the over sits on a slot (control)", async () => {
		const passed = await replay(0.03, CARRIER_OFFSET - SLOT / 2, SHIFTS)
		expect(passed).toEqual([true, true, true, true])
	}, 300_000)

	it("passes the gate on every replay when the carrier sits on a slot edge", async () => {
		expect(await replay(0.03, CARRIER_OFFSET, SHIFTS)).toEqual([
			true,
			true,
			true,
			true,
		])
		expect(await replay(0.03, CARRIER_OFFSET, UNIFORM)).toEqual(ALL)
	}, 300_000)

	it("passes the gate at every frame offset when the carrier sits mid-gap", async () => {
		// Gap between the slot ending at the edge and the next one 3.5 kHz above: centre 1.75 kHz up.
		const midGap = CARRIER_OFFSET + (RASTER - SLOT) / 2
		expect(await replay(0.03, midGap, UNIFORM)).toEqual(ALL)
	}, 300_000)
})
