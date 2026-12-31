import {
	dcGuardBins,
	exclusionBins,
	usableEdgeBins,
} from "../../spectrum/detector.js"
import { DQ_DC_ADMIT_HZ } from "../detection-quality-contract.js"
import { ScannerApiError } from "../errors.js"
import { rasterUnion } from "../bandplan/index.js"
import type { FreqRange, Raster } from "../../spectrum/types.js"
import type { Hop, HopPlan, ScanExclusion, ScanRange } from "../types.js"

/** Spec § 5.3: greedy covering with a reserved DC-search slack, DC placement on a 100 Hz grid. */
export interface HopPlanInput {
	ranges: ScanRange[]
	exclusions: ScanExclusion[]
	sampleRateHz: number
	usableFraction: number
	rbwHz: number
	dcGuardHz: number
	ppmMargin: number
	tunerRange: FreqRange
}

/** A raster channel: centre, planning width (raster spacing) and expected emission half-width. */
export interface PlanItem {
	hz: number
	widthHz: number
	edgeHalfHz: number
}

export const FREE_RANGE_WIDTH_HZ = 25_000
const DC_GRID_HZ = 100
const DEFAULT_OBW_FRACTION = 0.72 // 9 kHz on 12.5 kHz
const EPS = 1e-6

// A full tuner sweep at 250 ksps and the default guard fits in this budget.
const MAX_HOPS = 16_384
function checkHopCount(count: number): void {
	if (count > MAX_HOPS)
		throw new ScannerApiError(
			`This sweep needs more than ${MAX_HOPS} hops. Narrow the ranges, raise the sample rate or reduce the DC guard.`,
			"SCANNER_PLAN_TOO_LARGE",
			400,
		)
}

interface FreeSpan extends FreqRange {
	widthHz: number
}

function inExclusion(hz: number, exclusions: readonly FreqRange[]): boolean {
	return exclusions.some(x => hz >= x.startHz && hz <= x.endHz)
}

function clamp(hz: number, r: FreqRange): number {
	return Math.min(
		Math.floor(r.endHz),
		Math.max(Math.ceil(r.startHz), Math.round(hz)),
	)
}

export function rasterItems(
	ranges: ScanRange[],
	exclusions: ScanExclusion[],
): PlanItem[] {
	const byHz = new Map<number, PlanItem>()
	for (const r of ranges) {
		const classes = r.obwHz ?? []
		for (const raster of r.rasters ?? []) {
			const s = raster.spacingHz
			if (!(s > 0)) continue
			let fitting = -Infinity
			for (const o of classes) if (o <= s) fitting = Math.max(fitting, o)
			const obw =
				fitting > 0
					? fitting
					: classes.length > 0
						? Math.min(...classes)
						: DEFAULT_OBW_FRACTION * s
			const first = Math.ceil((r.startHz - raster.firstChannelHz) / s - EPS)
			for (let k = first; raster.firstChannelHz + k * s <= r.endHz + EPS; k++) {
				const hz = Math.round(raster.firstChannelHz + k * s)
				if (inExclusion(hz, exclusions)) continue
				const prev = byHz.get(hz)
				byHz.set(hz, {
					hz,
					widthHz: Math.max(s, prev?.widthHz ?? 0),
					edgeHalfHz: Math.max(obw / 2, prev?.edgeHalfHz ?? 0),
				})
			}
		}
	}
	return [...byHz.values()].sort((a, b) => a.hz - b.hz)
}

function freeSpans(
	ranges: ScanRange[],
	exclusions: ScanExclusion[],
): FreeSpan[] {
	const out: FreeSpan[] = []
	for (const r of ranges) {
		if ((r.rasters ?? []).length > 0) continue
		const widthHz =
			(r.obwHz ?? []).reduce((a, b) => Math.max(a, b), 0) || FREE_RANGE_WIDTH_HZ
		let pieces: [number, number][] = [[r.startHz, r.endHz]]
		for (const x of exclusions) {
			pieces = pieces.flatMap(([a, b]): [number, number][] => {
				if (x.endHz < a || x.startHz > b) return [[a, b]]
				const parts: [number, number][] = []
				if (x.startHz > a) parts.push([a, Math.ceil(x.startHz) - 1])
				if (x.endHz < b) parts.push([Math.floor(x.endHz) + 1, b])
				return parts.filter(([lo, hi]) => lo <= hi)
			})
		}
		for (const [lo, hi] of pieces) out.push({ startHz: lo, endHz: hi, widthHz })
	}
	return out
}

function rasterCentres(
	items: PlanItem[],
	H: number,
	slack: number,
	wMax: number,
): number[] {
	const margin = H - slack
	const sorted = [...items].sort(
		(a, b) => a.hz - a.widthHz / 2 - (b.hz - b.widthHz / 2),
	)
	let lowAll = Infinity
	let highAll = -Infinity
	for (const i of sorted) {
		lowAll = Math.min(lowAll, i.hz - i.widthHz / 2)
		highAll = Math.max(highAll, i.hz + i.widthHz / 2)
	}
	if (sorted.length === 0) return []
	if (highAll - lowAll <= 2 * margin) return [(lowAll + highAll) / 2]
	const step = 2 * H - wMax - 2 * slack
	const covered = new Uint8Array(sorted.length)
	const out: number[] = []
	let ptr = 0
	let prev: number | null = null
	for (;;) {
		while (ptr < sorted.length && covered[ptr] === 1) ptr++
		const first = sorted[ptr]
		if (!first) break
		const low = first.hz - first.widthHz / 2
		const high = first.hz + first.widthHz / 2
		let hG = low + margin
		if (prev !== null) {
			const c = prev + step
			if (low >= c - margin - EPS && high <= c + margin + EPS) hG = c
		}
		checkHopCount(out.length + 1)
		out.push(hG)
		prev = hG
		const lo = hG - margin - EPS
		const hi = hG + margin + EPS
		for (let j = ptr; j < sorted.length; j++) {
			const x = sorted[j]
			if (!x) break
			const xl = x.hz - x.widthHz / 2
			if (xl > hi) break
			if (xl >= lo && x.hz + x.widthHz / 2 <= hi) covered[j] = 1
		}
	}
	return out
}

/** Maximise min(|c − h| − edgeHalf) over the 100 Hz grid in [greedy ± slack] ∩ tunerRange. */
export function placeDc(
	greedyHz: number,
	slackHz: number,
	items: PlanItem[],
	mainRaster: Raster | null,
	tunerRange: FreqRange,
): { centreHz: number; minEdgeHz: number } {
	const sorted = [...items].sort((a, b) => a.hz - b.hz)
	const maxEdge = sorted.reduce((m, i) => Math.max(m, i.edgeHalfHz), 0)
	// min(|c − h| − edgeHalf), walking outward from h; stops once no farther channel can lower it.
	const objective = (h: number): number => {
		let m = Infinity
		const at = lowerBound(sorted, h)
		for (let j = at; j < sorted.length; j++) {
			const i = sorted[j]
			if (!i || i.hz - h - maxEdge >= m) break
			m = Math.min(m, i.hz - h - i.edgeHalfHz)
		}
		for (let j = at - 1; j >= 0; j--) {
			const i = sorted[j]
			if (!i || h - i.hz - maxEdge >= m) break
			m = Math.min(m, h - i.hz - i.edgeHalfHz)
		}
		return m
	}
	const score = (h: number): number => (items.length > 0 ? objective(h) : 0)
	const isHalf = (h: number): boolean => {
		if (!mainRaster) return false
		const s = mainRaster.spacingHz
		return (((h - mainRaster.firstChannelHz) % s) + s) % s === s / 2
	}
	const prefer = (a: number, b: number): boolean => {
		const ha = isHalf(a)
		const hb = isHalf(b)
		if (ha !== hb) return ha
		const da = Math.abs(a - greedyHz)
		const db = Math.abs(b - greedyHz)
		if (da !== db) return da < db
		return a < b
	}
	const lo = Math.max(tunerRange.startHz, greedyHz - slackHz)
	const hi = Math.min(tunerRange.endHz, greedyHz + slackHz)
	const first = Math.ceil(lo / DC_GRID_HZ) * DC_GRID_HZ
	if (first > hi) {
		const c = clamp(greedyHz, tunerRange)
		return { centreHz: c, minEdgeHz: objective(c) }
	}
	let best = first
	let bestScore = score(first)
	for (let h = first + DC_GRID_HZ; h <= hi; h += DC_GRID_HZ) {
		const v = score(h)
		if (
			v > bestScore + EPS ||
			(Math.abs(v - bestScore) <= EPS && prefer(h, best))
		) {
			best = h
			bestScore = v
		}
	}
	return { centreHz: best, minEdgeHz: objective(best) }
}

function lowerBound(items: PlanItem[], hz: number): number {
	let lo = 0
	let hi = items.length
	while (lo < hi) {
		const mid = (lo + hi) >> 1
		if ((items[mid]?.hz ?? Infinity) < hz) lo = mid + 1
		else hi = mid
	}
	return lo
}

function mergeRanges(ranges: FreqRange[]): FreqRange[] {
	const sorted = [...ranges].sort((a, b) => a.startHz - b.startHz)
	const out: FreqRange[] = []
	for (const r of sorted) {
		const last = out.at(-1)
		if (last && r.startHz <= last.endHz)
			last.endHz = Math.max(last.endHz, r.endHz)
		else out.push({ ...r })
	}
	return out
}

/**
 * Cover the requested free spans and channel centres left in a raster hop's blind spot.
 * A centre c sees [c − reach, c − inner] and [c + inner, c + reach]. At the first
 * uncovered frequency x, place c = x + reach. Its left side advances the frontier,
 * and we save its right side for later. Normally the next hop covers the first one's
 * DC and vice versa, so two hops advance by 3 × reach − inner.
 */
function coverGaps(
	centres: number[],
	items: PlanItem[],
	spans: FreeSpan[],
	input: HopPlanInput,
	H: number,
	wMax: number,
): boolean {
	const { rbwHz, sampleRateHz, usableFraction, tunerRange } = input
	const n = Math.round(sampleRateHz / rbwHz)
	const edge = (n / 2 - usableEdgeBins(n, usableFraction)) * rbwHz
	const reach = Math.floor(Math.min(H - wMax / 2, edge))
	// Stay strictly beyond the outer half-bin of the inclusive DC mask.
	const dc = dcGuardBins(input.dcGuardHz, rbwHz, rbwHz)
	const inner = Math.floor((dc + 0.5) * rbwHz) + 1
	// Require at least one usable bin centre inside the planning margin. A
	// sliver of a bin could otherwise generate one hop per Hz of spectrum.
	if (reach < (dc + 1) * rbwHz || reach <= inner) return false
	// Even a perfect packing can use only two unmasked sides per visit.
	const widthHz = mergeRanges(spans).reduce(
		(sum, r) => sum + r.endHz - r.startHz,
		0,
	)
	checkHopCount(widthHz / (2 * (reach - inner)))
	const covered = mergeRanges(
		centres.flatMap(c => [
			{ startHz: c - reach, endHz: c - inner },
			{ startHz: c + inner, endHz: c + reach },
		]),
	)
	const targets = mergeRanges([
		...spans,
		...items.map(i => ({ startHz: i.hz, endHz: i.hz })),
	])
	// Only the half-bin just outside an exclusion can round back into it.
	// If necessary put a bin centre inside that remaining strip.
	const checkEdges = (repair = true): boolean => {
		const half = rbwHz / 2
		let at = 0
		for (const x of mergeRanges(input.exclusions)) {
			while (targets[at] && targets[at]!.endHz < x.startHz - half) at++
			for (let i = at; i < targets.length; i++) {
				const t = targets[i]!
				if (t.startHz > x.endHz + half) break
				const a = Math.max(t.startHz, x.startHz - half)
				const b = Math.min(t.endHz, x.endHz + half)
				if (a > b) continue
				const sees = (c: number) => {
					if (Math.max(c - a, b - c) > reach || Math.max(a - c, c - b) < inner)
						return false
					const first = Math.round((a - c) / rbwHz) + n / 2
					const last = Math.round((b - c) / rbwHz) + n / 2
					return input.exclusions.every(e => {
						const [lo, hi] = exclusionBins(e, c, rbwHz, n)
						return lo > hi || hi < first || lo > last
					})
				}
				if (centres.some(sees)) continue
				if (!repair) return false
				const mid = (a + b) / 2
				const offset = Math.round((reach + inner) / (2 * rbwHz)) * rbwHz
				const extra = [mid + offset, mid - offset]
					.map(Math.round)
					.find(
						c => c >= tunerRange.startHz && c <= tunerRange.endHz && sees(c),
					)
				if (extra === undefined) return false
				checkHopCount(centres.length + 1)
				centres.push(extra)
			}
		}
		return true
	}
	// A gap between free ranges can hold DC. Intersect the tuning window
	// with every possible gap, including the two outside the ranges.
	if (!centres.length && targets.length > 1) {
		const lo = Math.ceil(
			Math.max(tunerRange.startHz, targets.at(-1)!.endHz - reach),
		)
		const hi = Math.floor(
			Math.min(tunerRange.endHz, targets[0]!.startHz + reach),
		)
		let fallback: number | undefined
		for (let i = 0; i <= targets.length && lo <= hi; i++) {
			const a = Math.max(
				lo,
				Math.ceil((targets[i - 1]?.endHz ?? -Infinity) + inner),
			)
			const b = Math.min(
				hi,
				Math.floor((targets[i]?.startHz ?? Infinity) - inner),
			)
			if (a > b) continue
			const mid = Math.round((a + b) / 2)
			centres[0] = mid
			if (targets.length !== 2) return checkEdges()
			if (checkEdges(false)) return true
			fallback ??= mid
			// Straddle the exclusion with two allowed bins. Split the excess
			// spacing equally so each endpoint rounds outwards, then shift
			// by whole bins to keep DC inside this gap.
			const left = targets[0]!.endHz
			const right = targets[1]!.startHz
			const bins = Math.ceil((right - left) / rbwHz)
			const anchor = (left + right - bins * rbwHz) / 2
			const aligned = anchor + Math.round((mid - anchor) / rbwHz) * rbwHz
			centres[0] = clamp(aligned, { startHz: a, endHz: b })
			if (checkEdges(false)) return true
		}
		if (fallback !== undefined) {
			centres[0] = fallback
			return checkEdges()
		}
	}
	const right: FreqRange[] = []
	let prior = 0
	let next = 0
	let through = -Infinity
	for (const target of targets) {
		let x = Math.max(through, target.startHz)
		while (through < target.endHz) {
			while (covered[prior] && covered[prior]!.startHz <= x)
				through = Math.max(through, covered[prior++]!.endHz)
			while (right[next] && right[next]!.startHz <= x)
				through = Math.max(through, right[next++]!.endHz)
			if (through > x || through >= target.endHz) {
				x = through
				continue
			}
			let c = Math.floor(x + reach)
			// A short final span fits on one side. Keep it away from both masks.
			const width = target.endHz - x
			if (width <= reach - inner) {
				const offset =
					Math.round((reach + inner) / (2 * rbwHz)) * rbwHz + width / 2
				c = Math.min(
					c,
					Math.max(Math.ceil(target.endHz + inner), Math.round(x + offset)),
				)
			}
			if (c > tunerRange.endHz && x - inner >= tunerRange.startHz) {
				// Mirror a short span near the high tuner limit.
				c = clamp(target.endHz - (c - x), {
					startHz: tunerRange.startHz,
					endHz: x - inner,
				})
				through = c + reach
			} else {
				c = Math.min(c, Math.floor(tunerRange.endHz))
				through = c - inner
				right.push({ startHz: c + inner, endHz: c + reach })
			}
			if (c < tunerRange.startHz || through <= x) return false
			checkHopCount(centres.length + 1)
			centres.push(c)
			x = through
		}
	}
	return checkEdges()
}

function hopAt(
	index: number,
	centreHz: number,
	items: PlanItem[],
	input: HopPlanInput,
	H: number,
	g: number,
): Hop {
	const m = input.ppmMargin * 1e-6 * centreHz
	let channelCount = 0
	let dcMinEdgeHz = H
	const dcAdjacentChannelsHz: number[] = []
	for (let j = lowerBound(items, centreHz - H); j < items.length; j++) {
		const i = items[j]
		if (!i || i.hz > centreHz + H) break
		const d = Math.abs(i.hz - centreHz)
		if (d + i.widthHz / 2 > H + EPS) continue
		channelCount++
		const edge = d - i.edgeHalfHz
		dcMinEdgeHz = Math.min(dcMinEdgeHz, edge)
		if (edge < g + m) dcAdjacentChannelsHz.push(i.hz)
	}
	const lo = centreHz - H
	const hi = centreHz + H
	const excluded = mergeRanges(
		input.exclusions
			.filter(x => x.endHz > lo && x.startHz < hi)
			.map(x => ({
				startHz: Math.max(x.startHz, lo),
				endHz: Math.min(x.endHz, hi),
			})),
	)
	return {
		index,
		centreHz,
		covered: { startHz: lo, endHz: hi },
		channelCount,
		dcAdjacentChannelsHz,
		excluded,
		dcMinEdgeHz,
	}
}

function geometry(input: HopPlanInput): { H: number; g: number } {
	return {
		H: (input.sampleRateHz * input.usableFraction) / 2,
		g: Math.max(input.dcGuardHz, 2 * input.rbwHz),
	}
}

/** The hop report for a given centre (in-window jobs use the source's current centre). */
export function describeHop(
	index: number,
	centreHz: number,
	input: HopPlanInput,
): Hop {
	const { H, g } = geometry(input)
	return hopAt(
		index,
		centreHz,
		rasterItems(input.ranges, input.exclusions),
		input,
		H,
		g,
	)
}

export function planHops(input: HopPlanInput): HopPlan {
	const { H, g } = geometry(input)
	const items = rasterItems(input.ranges, input.exclusions)
	const spans = freeSpans(input.ranges, input.exclusions)
	const rasters = rasterUnion(input.ranges)
	const main = rasters[0] ?? null
	const slack =
		items.length > 0
			? rasters.reduce((a, r) => Math.min(a, r.spacingHz), Infinity)
			: 0
	let wMax = 0
	for (const i of items) wMax = Math.max(wMax, i.widthHz)
	for (const s of spans) wMax = Math.max(wMax, s.widthHz)
	const finish = (hops: Hop[]): HopPlan => ({
		hops,
		usableHalfSpanHz: H,
		dcGuardHz: g,
		ppmMarginHz: hops.reduce(
			(a, h) => Math.max(a, input.ppmMargin * 1e-6 * h.centreHz),
			0,
		),
	})
	if ((items.length === 0 && spans.length === 0) || wMax >= 2 * (H - slack))
		return finish([])
	const centres = rasterCentres(items, H, slack, wMax).map(hG => {
		const from = lowerBound(items, hG - H - slack)
		const near: PlanItem[] = []
		for (let j = from; j < items.length; j++) {
			const i = items[j]
			if (!i || i.hz > hG + H + slack) break
			near.push(i)
		}
		return placeDc(hG, slack, near, main, input.tunerRange).centreHz
	})
	// The PMR interleaved rasters leave no gap wide enough for first admission.
	// Try both shoulders before accepting the usual placement. Keep the whole
	// requested band clear of the segment edge and require a single verified hop.
	if (
		centres.length === 1 &&
		!spans.length &&
		input.ranges.every(
			r => r.bandplanId === "pmr446" || r.bandplanId === "dpmr446",
		)
	) {
		let low = Infinity
		let high = -Infinity
		for (const r of input.ranges) {
			low = Math.min(low, r.startHz)
			high = Math.max(high, r.endHz)
		}
		const gap = 50_000
		for (const c of [
			Math.ceil((high + gap) / DC_GRID_HZ) * DC_GRID_HZ,
			Math.floor((low - gap) / DC_GRID_HZ) * DC_GRID_HZ,
		]) {
			if (
				c < input.tunerRange.startHz ||
				c > input.tunerRange.endHz ||
				Math.max(c - low, high - c) + wMax / 2 + 3 * input.rbwHz > H
			)
				continue
			const hop = hopAt(0, c, items, input, H, g)
			const trial = [c]
			if (
				hop.channelCount === items.length &&
				hop.dcMinEdgeHz > DQ_DC_ADMIT_HZ &&
				!hop.dcAdjacentChannelsHz.length &&
				coverGaps(trial, items, spans, input, H, wMax) &&
				trial.length === 1
			)
				return finish([hop])
		}
	}
	if (!coverGaps(centres, items, spans, input, H, wMax)) return finish([])
	centres.sort((a, b) => a - b)
	return finish(centres.map((c, index) => hopAt(index, c, items, input, H, g)))
}
