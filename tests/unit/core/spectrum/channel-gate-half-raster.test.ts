// Half-raster slots: a raster entry whose slots are narrower than its raster also measures the
// gap between two slots with a slot of the same width centred on it. Synthetic values only.
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
	CHANNEL_GATE_K_DB,
	CHANNEL_GATE_MAX_SLOTS,
	type ChannelPlan,
} from "../../../../src/core/scanner/scanner-redesign-contract.js"
import { CFAR_MAX_RAISE_DB } from "../../../../src/core/spectrum/detector.js"
import {
	createChannelGate,
	type ChannelGate,
} from "../../../../src/core/spectrum/channel-gate.js"
import {
	digest,
	rasterSweep,
	spurPlan,
	spurSweep,
} from "./channel-gate-sweep.js"

const TUNE = 100_000_000
const BIN_HZ = 1_000
const BINS = 64
const FLOOR = -100
const RASTER = 12_500
const SLOT = 9_000
/** Raster slots centred on TUNE + 6 250 + n · 12 500; half slots on TUNE + n · 12 500. */
const FIRST = TUNE + 6_250

function plan(opts: { key?: string; width?: number } = {}): ChannelPlan {
	return {
		sourceId: "s1",
		defaultWidthHz: RASTER,
		entries: [
			{
				startHz: TUNE - 32_000,
				endHz: TUNE + 32_000,
				widthHz: opts.width ?? SLOT,
				rasterHz: RASTER,
				firstChannelHz: FIRST,
				burst: false,
				rangeKey: opts.key ?? "uhf",
			},
		],
	}
}

function gate(
	p: ChannelPlan = plan(),
	now?: () => number,
	bins = BINS,
): ChannelGate {
	const g = createChannelGate({
		binHz: BIN_HZ,
		blockMs: 50,
		centreHz: TUNE,
		bins,
		...(now ? { now } : {}),
	})
	g.setPlan(p)
	return g
}

function bin(hz: number, bins = BINS): number {
	return Math.round((hz - TUNE) / BIN_HZ) + bins / 2
}

/** Flat floor; bins [from, to] of the rise set `riseDb` over it. */
function frame(rises: { hz: number; bins: number; riseDb: number }[]): {
	power: Float32Array
	floor: Float32Array
	masked: Uint8Array
} {
	const power = new Float32Array(BINS).fill(FLOOR)
	const floor = new Float32Array(BINS).fill(FLOOR)
	for (const r of rises) {
		const mid = bin(r.hz)
		const half = Math.floor(r.bins / 2)
		for (let i = mid - half; i < mid - half + r.bins; i++)
			power[i] = FLOOR + r.riseDb
	}
	return { power, floor, masked: new Uint8Array(BINS) }
}

/** Linear 10·log10 of the mean of `count` bins at `riseDb` and the rest at 0 dB over `n`. */
function expectedSnr(count: number, riseDb: number, n: number): number {
	return 10 * Math.log10((count * 10 ** (riseDb / 10) + (n - count)) / n)
}

describe("channel gate: half-raster slots", () => {
	it("lays out one half slot per gap between two raster channels of the entry", () => {
		// Raster centres in [−32, 32) kHz: −31.25 … 31.25 (6 channels), 5 gaps between them.
		const g = gate()
		expect(g.stats()).toMatchObject({ slots: 6 + 5, coarsened: 0 })
		// No gap: a 12.5 kHz slot on a 12.5 kHz raster gets no half slot.
		expect(gate(plan({ width: RASTER })).stats().slots).toBe(6)
	})

	it("reads a track in the gap from the half slot centred on the gap, not a neighbour", () => {
		const g = gate()
		// Gap centre TUNE + 12 500; raster slots [1.75, 10.75) and [14.25, 23.25) kHz.
		const f = frame([{ hz: TUNE + 12_000, bins: 3, riseDb: 10 }])
		g.block(f.power, f.floor, f.masked, 0)
		const r = g.gateOf(TUNE + 12_000, 3_000)
		// Half slot [8, 17) kHz: bins at 8 … 16 kHz, 9 bins, 3 of them raised.
		expect(r.valid).toBe(true)
		expect(r.channelSnrDb).toBeCloseTo(expectedSnr(3, 10, 9), 9)
		// Its own SNR: no borrowed neighbour peak.
		expect(r.peakChannelSnrDb).toBe(r.channelSnrDb)
	})

	it("a track whose span fits a raster slot keeps the raster slot even beside a half slot", () => {
		const g = gate()
		const f = frame([{ hz: TUNE + 9_000, bins: 3, riseDb: 10 }])
		g.block(f.power, f.floor, f.masked, 0)
		// Span [7.5, 10.5] fits raster slot [1.75, 10.75) and half slot [8, 17) does not.
		const r = g.gateOf(TUNE + 9_000, 3_000)
		expect(r.channelSnrDb).toBeCloseTo(expectedSnr(3, 10, 9), 9)
		// Span [8.5, 10.5] fits both: the raster slot wins (2 raised bins at 9, 10 of its 9).
		const f2 = frame([{ hz: TUNE + 9_500, bins: 2, riseDb: 10 }])
		const g2 = gate()
		g2.block(f2.power, f2.floor, f2.masked, 0)
		const both = g2.gateOf(TUNE + 9_500, 2_000)
		const rasterOnly = gate(plan({ width: SLOT }))
		rasterOnly.block(f2.power, f2.floor, f2.masked, 0)
		expect(both.channelSnrDb).toBe(
			rasterOnly.gateOf(TUNE + 9_500, 2_000).channelSnrDb,
		)
	})

	it("a track wider than every slot still sums raster slots only (A9)", () => {
		const g = gate()
		const f = frame([{ hz: TUNE + 12_500, bins: 11, riseDb: 10 }])
		g.block(f.power, f.floor, f.masked, 0)
		const r = g.gateOf(TUNE + 12_500, 11_000)
		// Touches raster slots [1.75, 10.75) and [14.25, 23.25): bins 2…10 and 15…23 (18 bins);
		// raised bins 8…18 → 3 + 4 = 7 of them.
		expect(r.channelSnrDb).toBeCloseTo(expectedSnr(7, 10, 18), 9)
	})

	it("a track in a gap with no half slot (edge of the entry) reads A9 or idle as before", () => {
		const g = gate()
		// Above the last raster channel (31.25 kHz): no channel beyond it in the entry.
		const r = g.gateOf(TUNE + 36_500, 2_000)
		expect(r.valid).toBe(false)
		expect(r.channelSnrDb).toBe(Number.NEGATIVE_INFINITY)
	})

	it("skips a half slot more than half masked and fails it closed on an invalid bin", () => {
		const g = gate()
		const f = frame([{ hz: TUNE + 12_500, bins: 3, riseDb: 10 }])
		// Half slot [8, 17) kHz → bins 8…16 (9). Mask 5 of them: > 50 %.
		for (let i = bin(TUNE + 8_000); i < bin(TUNE + 13_000); i++) f.masked[i] = 1
		const before = g.stats().maskedSkipped
		g.block(f.power, f.floor, f.masked, 0)
		expect(g.stats().maskedSkipped).toBeGreaterThan(before)
		const r = g.gateOf(TUNE + 12_500, 2_000)
		expect(r.valid).toBe(false)
		expect(r.channelSnrDb).toBe(Number.NEGATIVE_INFINITY)

		const g2 = gate()
		const f2 = frame([{ hz: TUNE + 12_500, bins: 3, riseDb: 10 }])
		f2.power[bin(TUNE + 12_500)] = Number.NaN
		g2.block(f2.power, f2.floor, f2.masked, 0)
		expect(g2.gateOf(TUNE + 12_500, 2_000).valid).toBe(false)
	})

	it("clamps a half slot to the bins the raster layout reads", () => {
		// 16 bins: window [−8, 8) kHz. Raster channels at −0.25 and 12.25 kHz (the second outside
		// the window); the half slot between them is centred on 6 kHz: [1.5, 10.5) kHz.
		const bins = 16
		const p: ChannelPlan = {
			sourceId: "s1",
			defaultWidthHz: RASTER,
			entries: [
				{
					startHz: TUNE - 40_000,
					endHz: TUNE + 40_000,
					widthHz: SLOT,
					rasterHz: RASTER,
					firstChannelHz: TUNE - 250,
					burst: false,
					rangeKey: "edge",
				},
			],
		}
		const g = gate(p, undefined, bins)
		const power = new Float32Array(bins).fill(FLOOR)
		const floor = new Float32Array(bins).fill(FLOOR)
		for (const hz of [3_000, 4_000, 5_000, 6_000, 7_000])
			power[bin(TUNE + hz, bins)] = FLOOR + 10
		g.block(power, floor, new Uint8Array(bins), 0)
		// Span [4, 6] kHz fits no raster slot ([−4.75, 4.25) kHz) but the half slot does. The
		// raster layout sums bins up to 4 kHz only, so the half slot reads the bins centred at
		// 2, 3 and 4 kHz (two of them raised), never a bin the raster layout does not sum.
		const r = g.gateOf(TUNE + 5_000, 2_000)
		expect(r.valid).toBe(true)
		expect(r.channelSnrDb).toBeCloseTo(expectedSnr(2, 10, 3), 9)
	})
})

describe("channel gate: half-raster CFAR", () => {
	/** On for two blocks, then off twice: a run that never passes (a false alarm). */
	function falseAlarm(g: ChannelGate, hz: number, sample: { n: number }) {
		const on = frame([{ hz, bins: 5, riseDb: 6 }])
		const off = frame([])
		for (const f of [on, on, off, off]) {
			g.block(f.power, f.floor, f.masked, sample.n)
			sample.n += 12_800
		}
	}

	it("counts a false alarm in a half slot under its own key and raises only that key", () => {
		let clock = 0
		const g = gate(plan(), () => clock)
		const sample = { n: 0 }
		const before = g.stats().falseAlarms
		// Gap centre TUNE + 12 500: bins at 10 … 14 kHz. The half slot [8, 17) holds all five;
		// the raster slot below holds one of them and the one above none, so no raster run.
		for (let i = 0; i < 60; i++) {
			falseAlarm(g, TUNE + 12_500, sample)
			clock += 10_000
		}
		expect(g.stats().falseAlarms).toBeGreaterThan(before)
		expect(g.kFor("uhf:half")).toBeGreaterThan(CHANNEL_GATE_K_DB)
		expect(g.kFor("uhf:half")).toBeLessThanOrEqual(
			CHANNEL_GATE_K_DB + CFAR_MAX_RAISE_DB,
		)
	})

	it("a half-slot reading never uses a k below its host raster's k", () => {
		let clock = 0
		const g = gate(plan(), () => clock)
		const sample = { n: 0 }
		// False alarms in a raster slot centre (TUNE + 6 250): raises the host key.
		for (let i = 0; i < 60; i++) {
			falseAlarm(g, TUNE + 6_250, sample)
			clock += 10_000
		}
		const host = g.kFor("uhf")
		expect(host).toBeGreaterThan(CHANNEL_GATE_K_DB)
		const r = g.gateOf(TUNE + 12_500, 2_000)
		expect(r.kDb).toBeGreaterThanOrEqual(host)
		expect(r.kDb).toBe(Math.max(host, g.kFor("uhf:half")))
	})

	it("property: half-slot k is max(host k, half k) and never below the host", () => {
		// Feature: channel gate half-raster slots, Property 1: effective half k
		// Validates: half slot k = max(host k, half k)
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom(TUNE + 6_250, TUNE + 12_500, TUNE - 6_250), {
					minLength: 1,
					maxLength: 30,
				}),
				hzs => {
					let clock = 0
					const g = gate(plan(), () => clock)
					const sample = { n: 0 }
					for (const hz of hzs) {
						falseAlarm(g, hz, sample)
						clock += 20_000
					}
					const r = g.gateOf(TUNE + 12_500, 2_000)
					const host = g.kFor("uhf")
					return r.kDb >= host && r.kDb === Math.max(host, g.kFor("uhf:half"))
				},
			),
			{ numRuns: 100 },
		)
	})
})

describe("channel gate: half-raster slots under the slot cap", () => {
	/** Raster R = 10 kHz, W = 6.25 kHz over the whole window. */
	function capPlan(bins: number): ChannelPlan {
		const half = (bins / 2) * BIN_HZ
		return {
			sourceId: "s1",
			defaultWidthHz: RASTER,
			entries: [
				{
					startHz: TUNE - half,
					endHz: TUNE + half,
					widthHz: 6_250,
					rasterHz: 10_000,
					firstChannelHz: TUNE + 5_000,
					burst: false,
					rangeKey: "cap",
				},
			],
		}
	}

	it("keeps every half slot while raster + half slots fit under the cap", () => {
		// 2 048 kHz window.
		const bins = 2_048
		const g = gate(capPlan(bins), undefined, bins)
		const s = g.stats()
		expect(s.coarsened).toBe(0)
		expect(s.slots).toBeLessThanOrEqual(CHANNEL_GATE_MAX_SLOTS)
		// Raster channels at 5 + 10n kHz in [−1 024, 1 024): 204 of them, 203 gaps.
		expect(s.slots).toBe(204 + 203)
	})

	it("drops all half slots first when they would pass the cap, counting one coarsen", () => {
		// 40 960 kHz window: the raster fits the cap, raster + half slots do not.
		const bins = 40_960
		const g = gate(capPlan(bins), undefined, bins)
		const s = g.stats()
		// Raster channels at 5 + 10n kHz in [−20 480, 20 480): 4 096 → exactly the cap.
		expect(s.slots).toBe(4_096)
		expect(s.coarsened).toBe(1)
		// A track in the gap now reads idle (it touches no raster slot), as without half slots.
		const power = new Float32Array(bins).fill(FLOOR)
		const floor = new Float32Array(bins).fill(FLOOR)
		g.block(power, floor, new Uint8Array(bins), 0)
		const r = g.gateOf(TUNE, 2_000)
		expect(r.valid).toBe(false)
	})
})

describe("channel gate: readings a raster slot can take do not change", () => {
	// Digests recorded from the gate before half-raster slots (same sweeps, same seeds).
	it("raster-contained and wide tracks over a 20 min sweep", () => {
		const lines = rasterSweep(createChannelGate)
		expect(lines.length).toBe(6_408)
		expect(digest(lines)).toBe(
			"9f5a40e5c67668ec9833cbe828e5e8b4754fddf27e1fb08b53a34a9a436b6d10",
		)
	})

	it("a steady line 0.75 kHz inside a raster slot edge, with and without a 6.25 kHz raster", () => {
		const withNarrow = spurSweep(createChannelGate, spurPlan(true))
		const without = spurSweep(createChannelGate, spurPlan(false))
		expect(digest(withNarrow)).toBe(
			"4837f18d464eb02bae2d20eaabedf9bbee9bcb90951ffd70db6bd66a5ba72013",
		)
		expect(digest(without)).toBe(
			"734d7f22439274155d0cec3560fcab66464e45905b8347584141daa62d6ff0e2",
		)
		// It never passes in either plan.
		expect(withNarrow.some(l => l.includes(":passed"))).toBe(false)
		expect(without.some(l => l.includes(":passed"))).toBe(false)
	})
})
