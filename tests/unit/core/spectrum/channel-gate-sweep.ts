/**
 * Deterministic channel-gate sweeps whose readings must not change when half-raster slots are
 * added: tracks whose span fits a raster slot, tracks wider than every slot (A9) and a steady
 * narrow line 0.75 kHz inside a raster slot edge. Synthetic values only. The sweep takes the
 * gate factory so the same sweep can run against another implementation and be compared.
 */
import { createHash } from "node:crypto"
import type {
	ChannelGate,
	ChannelGateReading,
} from "../../../../src/core/spectrum/channel-gate.js"
import type { ChannelPlan } from "../../../../src/core/scanner/scanner-redesign-contract.js"
import { mulberry32, type Rng } from "../../../mocks/scanner/signals.js"

export type GateFactory = (opts: {
	binHz: number
	blockMs: number
	centreHz: number
	bins: number
	now?: () => number
}) => ChannelGate

export const SWEEP_TUNE = 100_000_000
export const SWEEP_BIN_HZ = 1_000
export const SWEEP_BINS = 256
const BLOCK_MS = 50
/** Injected clock step per block: 3 s, so 100 blocks fill a 5 min CFAR window. */
const CLOCK_STEP_MS = 3_000
const FLOOR_DB = -100

/** 12.5 kHz raster, 9 kHz slots: leaves 3.5 kHz gaps (half-raster slots apply). */
export const SWEEP_WIDE_RASTER = {
	startHz: SWEEP_TUNE - 100_000,
	endHz: SWEEP_TUNE + 60_000,
	widthHz: 9_000,
	rasterHz: 12_500,
	firstChannelHz: SWEEP_TUNE + 6_250,
	burst: false,
	rangeKey: "wide",
} as const

/** 6.25 kHz raster, 6.25 kHz slots: no gap (no half-raster slots). */
export const SWEEP_NARROW_RASTER = {
	startHz: SWEEP_TUNE + 40_000,
	endHz: SWEEP_TUNE + 100_000,
	widthHz: 6_250,
	rasterHz: 6_250,
	firstChannelHz: SWEEP_TUNE + 3_125,
	burst: false,
	rangeKey: "narrow",
} as const

/** A burst sliding entry below the rasters. */
const SWEEP_BURST = {
	startHz: SWEEP_TUNE - 128_000,
	endHz: SWEEP_TUNE - 100_000,
	widthHz: 12_500,
	rasterHz: null,
	firstChannelHz: null,
	burst: true,
	rangeKey: "burst",
} as const

export function sweepPlan(withNarrow = true): ChannelPlan {
	return {
		sourceId: "s1",
		defaultWidthHz: 12_500,
		entries: withNarrow
			? [SWEEP_BURST, SWEEP_WIDE_RASTER, SWEEP_NARROW_RASTER]
			: [SWEEP_BURST, SWEEP_WIDE_RASTER],
	}
}

/** Raster slot [lo, hi) of every channel of `e` inside its span. */
function rasterSlots(e: {
	startHz: number
	endHz: number
	widthHz: number
	rasterHz: number
	firstChannelHz: number
}): { lo: number; hi: number }[] {
	const out: { lo: number; hi: number }[] = []
	const n0 = Math.ceil((e.startHz - e.firstChannelHz) / e.rasterHz)
	for (let n = n0; ; n++) {
		const c = e.firstChannelHz + n * e.rasterHz
		if (c >= e.endHz) break
		if (c < e.startHz) continue
		out.push({ lo: c - e.widthHz / 2, hi: c + e.widthHz / 2 })
	}
	return out
}

interface Carrier {
	bin: number
	width: number
	riseDb: number
	left: number
}

function fmt(r: ChannelGateReading): string {
	return [
		r.state,
		r.channelSnrDb,
		r.peakChannelSnrDb,
		r.passedSample,
		r.runStartSample,
		r.minDurationMs,
		r.kDb,
		r.marginDb,
		r.valid,
		r.burstCovered,
	].join(",")
}

function noiseDb(rng: Rng): number {
	// Exponential power (one-bin periodogram of complex noise), averaged over 4 frames.
	let acc = 0
	for (let i = 0; i < 4; i++) acc += -Math.log(1 - rng())
	return 10 * Math.log10(acc / 4)
}

/**
 * Raster-contained and wide-track readings over a 20 min run with carriers, masks and invalid
 * bins. Returns every reading line (one per query) and the count of queries.
 */
export function rasterSweep(create: GateFactory, blocks = 400): string[] {
	let clock = 0
	const gate = create({
		binHz: SWEEP_BIN_HZ,
		blockMs: BLOCK_MS,
		centreHz: SWEEP_TUNE,
		bins: SWEEP_BINS,
		now: () => clock,
	})
	gate.setPlan(sweepPlan())
	const rng = mulberry32(20261127)
	const slots = [
		...rasterSlots(SWEEP_WIDE_RASTER),
		...rasterSlots(SWEEP_NARROW_RASTER),
	]
	const carriers: Carrier[] = []
	const power = new Float32Array(SWEEP_BINS)
	const floor = new Float32Array(SWEEP_BINS)
	const masked = new Uint8Array(SWEEP_BINS)
	const lines: string[] = []
	const out: ChannelGateReading = {
		state: "pending",
		channelSnrDb: 0,
		passedSample: null,
		runStartSample: null,
		minDurationMs: 0,
		kDb: 0,
		marginDb: 0,
		valid: false,
	}
	for (let b = 0; b < blocks; b++) {
		clock += CLOCK_STEP_MS
		if (carriers.length < 4 && rng() < 0.2) {
			carriers.push({
				bin: Math.floor(rng() * SWEEP_BINS),
				width: 1 + Math.floor(rng() * 8),
				riseDb: rng() * 15,
				left: 2 + Math.floor(rng() * 20),
			})
		}
		for (let i = 0; i < SWEEP_BINS; i++) {
			floor[i] = FLOOR_DB + 0.5 * Math.sin(i / 7)
			power[i] = floor[i]! + noiseDb(rng)
			masked[i] = 0
		}
		for (const c of carriers) {
			for (let i = c.bin; i < c.bin + c.width && i < SWEEP_BINS; i++)
				power[i] = floor[i]! + c.riseDb + noiseDb(rng)
			c.left--
		}
		for (let i = carriers.length - 1; i >= 0; i--)
			if (carriers[i]!.left <= 0) carriers.splice(i, 1)
		if (rng() < 0.05) {
			const m0 = Math.floor(rng() * SWEEP_BINS)
			for (let i = m0; i < m0 + 6 && i < SWEEP_BINS; i++) masked[i] = 1
		}
		if (rng() < 0.03) power[Math.floor(rng() * SWEEP_BINS)] = Number.NaN
		gate.block(power, floor, masked, b * 12_800)
		for (let q = 0; q < 12; q++) {
			const slot = slots[Math.floor(rng() * slots.length)]!
			const w = slot.hi - slot.lo
			const obw = 500 + rng() * (w - 500)
			const lo = slot.lo + rng() * (w - obw)
			gate.gateInto(lo + obw / 2, obw, out)
			lines.push(`c${b}:${fmt(out)}`)
		}
		for (let q = 0; q < 4; q++) {
			const obw = 9_500 + rng() * 30_000
			const centre = SWEEP_TUNE - 128_000 + rng() * 256_000
			gate.gateInto(centre, obw, out)
			lines.push(`w${b}:${fmt(out)}`)
		}
		if (b % 50 === 0)
			lines.push(`k${b}:${gate.kFor("wide")},${gate.kFor("narrow")}`)
	}
	return lines
}

/**
 * The line's plan: the wide raster, and optionally a 6.25 kHz raster over the same span (a
 * narrow digital range sharing the band).
 */
export function spurPlan(withNarrow: boolean): ChannelPlan {
	return {
		sourceId: "s1",
		defaultWidthHz: 12_500,
		entries: withNarrow
			? [
					SWEEP_WIDE_RASTER,
					{
						...SWEEP_NARROW_RASTER,
						startHz: SWEEP_WIDE_RASTER.startHz,
						endHz: SWEEP_WIDE_RASTER.endHz,
					},
				]
			: [SWEEP_WIDE_RASTER],
	}
}

/** Line 0.75 kHz inside the upper edge of a wide-raster slot (one 1 kHz bin), steady. */
export const SPUR_HZ = SWEEP_TUNE + 6_250 + 9_000 / 2 - 750

/** Readings of a steady narrow line over noise, 10 dB over the floor in its bin. */
export function spurSweep(
	create: GateFactory,
	plan: ChannelPlan,
	blocks = 400,
): string[] {
	let clock = 0
	const gate = create({
		binHz: SWEEP_BIN_HZ,
		blockMs: BLOCK_MS,
		centreHz: SWEEP_TUNE,
		bins: SWEEP_BINS,
		now: () => clock,
	})
	gate.setPlan(plan)
	const rng = mulberry32(4460475)
	const power = new Float32Array(SWEEP_BINS)
	const floor = new Float32Array(SWEEP_BINS).fill(FLOOR_DB)
	const masked = new Uint8Array(SWEEP_BINS)
	const spurBin =
		Math.round((SPUR_HZ - SWEEP_TUNE) / SWEEP_BIN_HZ) + SWEEP_BINS / 2
	const lines: string[] = []
	for (let b = 0; b < blocks; b++) {
		clock += CLOCK_STEP_MS
		for (let i = 0; i < SWEEP_BINS; i++) power[i] = FLOOR_DB + noiseDb(rng)
		power[spurBin] = FLOOR_DB + 10 + 0.3 * noiseDb(rng)
		gate.block(power, floor, masked, b * 12_800)
		lines.push(`${b}:${fmt(gate.gateOf(SPUR_HZ, 1_000))}`)
	}
	return lines
}

export function digest(lines: readonly string[]): string {
	return createHash("sha256").update(lines.join("\n")).digest("hex")
}
