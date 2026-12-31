// Navigation trace: makes "the band jumps" a number. While a trace runs, every animation frame records the
// view the plot's overlays show, the receiver's live span, the tuned frequency, the pointer, the tuning
// writes sent, the last draw the spectrum worker echoed and the Plot's React commits. `navMetrics()` reduces
// a trace to the navigation metrics (anchor drift, release delta, camera steps, retunes, commits, draw
// interval, tune-to-frame time). Dev and test builds only: `window.__wavekit.navTrace` exists there, and a
// production build drops the recorder (Plot calls `useNavTrace`, a no-op there). It measures; it fixes nothing.
import { useEffect, useRef, type RefObject } from "react"
import { z } from "zod"

import type { NavDrawn, NavTraceEngine } from "../spectrum/index.ts"
import { DRAG_THRESHOLD_PX } from "./layout.ts"

/** The tuning trust a frame carried (SpectrumFrameMeta.tuningTrust). */
export type NavTuningTrust = "commanded" | "relay" | "unverified"

/** One draw the spectrum worker echoed (ms on this page's clock), with the trust of the row it drew (from the
 * worker; the newest frame meta's then from an older worker that does not tell it). */
export interface NavDrawEcho {
	seq: number
	atMs: number
	startHz: number | null
	endHz: number | null
	rowCentreHz: number | null
	tuningTrust: NavTuningTrust | null
}

/** One animation frame of a trace. Times are this page's `performance.now()` ms. */
export interface NavTraceRecord {
	t: number
	/** The view the overlays show (Hz); null before the plot knows its span. */
	startHz: number | null
	endHz: number | null
	/** CSS px from the plot's left edge: the pressed pointers' mean (a pinch's midpoint), else the last pointer seen. */
	pointerX: number | null
	/** The furthest any pressed pointer travelled since the previous frame (CSS px): a symmetric pinch moves its
	 * pointers while their mean stays put. */
	pressedTravelPx: number
	/** The receiver's span the frames carry (the capture). */
	liveStartHz: number | null
	liveEndHz: number | null
	/** The tuned frequency the needle shows. */
	tunedHz: number | null
	/** Tuning writes sent since the previous frame: `retune:<hz>`, `tuned:<hz>`, `offset:<hz>`, `audio:<keys>`,
	 * `tuner:<route>`. */
	sent: string[]
	/** When each of `sent` left (ms). */
	sentAt: number[]
	/** The view sequence of the newest draw the spectrum echoed, and when it drew (ms on this page's clock). */
	drawnSeq: number | null
	drawnAt: number | null
	/** The span that draw showed, and the centre of the newest row it held. */
	drawnStartHz: number | null
	drawnEndHz: number | null
	drawnRowCentreHz: number | null
	/** Every draw the spectrum echoed since the previous frame, oldest first (the drawn* fields are the newest);
	 * absent in traces from before it was recorded. */
	draws?: NavDrawEcho[]
	/** The tuning trust of the newest frame meta the page had (null before the first; absent in older traces). */
	tuningTrust?: NavTuningTrust | null
	/** Gestures since the previous frame (a pointer-up or a key press), each at its event's time stamp: when the
	 * input was dispatched, so the page's queue time counts. Absent in older traces. */
	gestureAt?: number[]
	/** The view sequence the page had posted by this frame. */
	viewSeq: number | null
	/** Plot React commits since the previous frame. */
	plotCommits: number
	/** The plot's width, CSS px. */
	widthPx: number
	/** Pointers pressed now. */
	pointers: number
	/** Wheel events since the previous frame. */
	wheel: number
}

/** What a trace is reduced to (each null when the trace holds nothing to measure it). */
export interface NavMetrics {
	frames: number
	durationMs: number
	/** Hz under the pointer at press vs the pointer, during pans, pinches and wheel zooms (px). */
	anchorDriftPxMax: number | null
	anchorDriftPxP95: number | null
	/** Largest camera move between the last held frame and 5 s after pointer-up (or the next press), px. */
	releaseDeltaPx: number | null
	releases: number
	/** Largest per-frame camera step between frames with no pointer motion and no wheel, px; a release frame
	 * counts too (the camera move left over once a 1:1 pan's last pointer travel is taken out, else the whole
	 * step), so a snap on release shows. Known limit: an unpressed mouse moving over the plot counts as pointer
	 * motion, and a layout shift that moves the plot under a still pointer reads as a camera step. */
	stepOutsideMotionPxMax: number | null
	/** Largest per-frame camera step while one pointer is pressed and moving in a "still" drag (the needle),
	 * where the camera should not move at all, px; null in "pan" mode or with no such frame. An edge follow
	 * the needle asks for counts too. */
	stillDragCameraStepPxMax: number | null
	/** Camera steps over 1 px outside pointer motion (release frames included), pan frames off 1:1 by over
	 * 1 px, and camera steps over 1 px during a "still" drag. Intended view moves (a key step across the edge, a tuner jump) count too:
	 * the metric measures jumps, it does not judge them. */
	discontinuities: number
	/** Tuning writes sent while a pan's pointer is held (after its press frame, up to its last held frame). */
	tuneCommandsDuringPan: number
	/** Tuning writes recorded on a pan's release frame (the first frame with no pointer pressed): a retune on
	 * release lands here, not in tuneCommandsDuringPan. */
	tuneCommandsAtRelease: number
	/** Centre retunes sent in the whole trace. */
	retunesSent: number
	/** The camera's travel over the one-pointer pans (each frame's step in its own px, summed unsigned; from the
	 * dead zone's end to the release frame), and the pointer's over the same frames: a pan that did not happen
	 * reads low. */
	panTravelPx: number
	pointerPanTravelPx: number
	/** Plot commits in the first 2 s of the longest pan (scaled to 2 s when shorter). */
	plotCommitsPer2sPan: number | null
	/** 95th percentile of the interval between distinct echoed draws, ms: the worker's draw cadence (every echo
	 * counts, several in one page frame included), dominated by the frame rate the core (or the mock) sends,
	 * not a measure of navigation itself. */
	drawIntervalMsP95: number | null
	/** From a retune leaving to the first draw of a row at the new centre, ms. With a frame log
	 * (NavMetricsOptions.frames), a row the core labelled with the new centre over the old one's bins does not
	 * count: the time runs to the first truthful frame's draw. */
	tuneToFrameMsP50: number | null
	tuneToFrameMsP90: number | null
	/** Retunes with no draw at their centre before the trace ended. */
	tuneToFrameMissed: number
	/** From the gesture that asked for a retune (the last pointer-up or key press after the previous retune
	 * left, at most GESTURE_WINDOW_MS before this one, with no pointer pressed in the frames since) to the same
	 * draw as tune-to-frame, ms: the page's queue and its own work before the write count. Retunes with no such
	 * gesture (a drag's, sent while the pointer is held) are left out. */
	gestureToFrameMsP50: number | null
	gestureToFrameMsP90: number | null
	/** Retunes a gesture asked for (the population of gestureToFrame). */
	gestureRetunes: number
	/** Frames the core sent mislabelled (the new centre over the old one's bins) during the trace, from the
	 * frame log; null without one. */
	mislabelledFrames: number | null
	/** Distinct draws at a retuned centre before any truthful frame at that centre was sent: rows drawn at the
	 * wrong frequency (a lower bound: a mislabelled row drawn after the first truthful one is not counted);
	 * null without a frame log. */
	mislabelledDraws: number | null
	/** mislabelledDraws over the trace's distinct draws; null without a frame log or with no draw. */
	mislabelledDrawShare: number | null
	/** mislabelledDraws (the rows drawn at the wrong frequency) split by the tuning trust the page held when it
	 * drew each (`Unknown`: no trust known); null without a frame log. */
	wrongRowsCommanded: number | null
	wrongRowsRelay: number | null
	wrongRowsUnverified: number | null
	wrongRowsUnknownTrust: number | null
	/** Distinct draws at a retuned centre within NEW_CENTRE_WINDOW_MS of its retune leaving, split the same way:
	 * the rows a wrong-frequency row hides among, measurable without a frame log (on a real core). */
	newCentreDrawsCommanded: number
	newCentreDrawsRelay: number
	newCentreDrawsUnverified: number
	newCentreDrawsUnknownTrust: number
	/** The trace hit the recorder's frame cap (MAX_RECORDS): its last frames are missing. */
	truncated: boolean
}

/** A frame the core sent, as the mock's frame log tells it (web/mock/server.ts `takeNavFrames`). */
export interface NavFrameSent {
	/** When it was sent, ms on this page's clock (the scenario converts from the mock's epoch ms). */
	atMs: number
	/** The centre the frame was labelled with. */
	centreHz: number
	/** Labelled with the new centre over the old centre's bins. */
	mislabelled: boolean
}

export interface NavMetricsOptions {
	/** A one-pointer drag pans the view ("pan", default) or should leave it still ("still": the needle). */
	drag?: "pan" | "still"
	/** Release delta window, ms (default 5000). */
	releaseAfterMs?: number
	/** The pan window commits are counted over, ms (default 2000). */
	panWindowMs?: number
	/** The frames the core sent around retunes (the mock's log; only while its centreErrorShare knob is on):
	 * gives the mislabelled metrics and keeps mislabelled rows out of tune-to-frame. */
	frames?: readonly NavFrameSent[]
}

/** A pointer moved further than this from its press: a drag (the plot's own dead zone, Plot.tsx). */
const DRAG_PX = DRAG_THRESHOLD_PX
/** Pointer travel below this (px) is float noise, not motion. */
const MOTION_EPS_PX = 0.01
/** Wheel events closer than this belong to one gesture (ms). */
const WHEEL_GAP_MS = 150
/** A step or a pan residual above this is a discontinuity (px). */
const DISCONTINUITY_PX = 1
/** A gesture this long before a retune at most asked for it (ms). */
export const GESTURE_WINDOW_MS = 2000
/** The window after a retune leaves whose draws at its centre count as new-centre draws (ms). */
export const NEW_CENTRE_WINDOW_MS = 1000
/** Frames kept at most (about 2.5 min at 120 Hz); a longer trace keeps its first frames. */
export const MAX_RECORDS = 18_000

type Span = { startHz: number; endHz: number }

const spanOf = (r: NavTraceRecord): Span | null =>
	r.startHz !== null && r.endHz !== null && r.endHz > r.startHz
		? { startHz: r.startHz, endHz: r.endHz }
		: null

const pxOf = (hz: number, span: Span, widthPx: number): number =>
	((hz - span.startHz) / (span.endHz - span.startHz)) * widthPx

const hzOf = (px: number, span: Span, widthPx: number): number =>
	span.startHz + (px / Math.max(1, widthPx)) * (span.endHz - span.startHz)

/** How far a camera moved between two spans, in px of the first (the larger edge move). */
function stepPx(from: Span, to: Span, widthPx: number): number {
	const hzPerPx = (from.endHz - from.startHz) / Math.max(1, widthPx)
	return (
		Math.max(
			Math.abs(to.startHz - from.startHz),
			Math.abs(to.endHz - from.endHz),
		) / hzPerPx
	)
}

/** Nearest-rank percentile (0–100); null for no values. */
export function percentile(
	values: readonly number[],
	p: number,
): number | null {
	if (values.length === 0) return null
	const sorted = [...values].sort((a, b) => a - b)
	const rank = Math.ceil((p / 100) * sorted.length)
	return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? null
}

interface Segment {
	/** First and last frame with a pointer pressed. */
	from: number
	to: number
	/** The first frame after with none pressed; null: never released in the trace. */
	release: number | null
	/** The pointer travelled more than DRAG_PX from its press. */
	moved: boolean
	/** The first frame past the plot's dead zone (one pointer beyond DRAG_PX from its press, or two pressed):
	 * the plot holds the camera still before it. */
	live: number | null
}

function pointerSegments(trace: readonly NavTraceRecord[]): Segment[] {
	const out: Segment[] = []
	let open: Segment | null = null
	let pressX: number | null = null
	trace.forEach((r, i) => {
		if (r.pointers > 0) {
			if (open === null) {
				open = { from: i, to: i, release: null, moved: false, live: null }
				pressX = r.pointerX
			}
			open.to = i
			if (
				(r.pointerX !== null &&
					pressX !== null &&
					Math.abs(r.pointerX - pressX) > DRAG_PX) ||
				r.pointers >= 2
			) {
				open.moved = true
				open.live ??= i
			}
		} else if (open !== null) {
			open.release = i
			out.push(open)
			open = null
		}
	})
	if (open !== null) out.push(open)
	return out
}

/** Frames of wheel gestures: [first wheel frame, last frame within WHEEL_GAP_MS of a wheel event]. */
function wheelSegments(trace: readonly NavTraceRecord[]): [number, number][] {
	const out: [number, number][] = []
	let last: number | null = null
	trace.forEach((r, i) => {
		if (r.wheel > 0) {
			const prev = out[out.length - 1]
			const lastT = last === null ? null : (trace[last]?.t ?? null)
			if (prev && lastT !== null && r.t - lastT <= WHEEL_GAP_MS) prev[1] = i
			else out.push([i, i])
			last = i
		} else if (last !== null) {
			const prev = out[out.length - 1]
			const lastT = trace[last]?.t ?? r.t
			if (prev && prev[1] === i - 1 && r.t - lastT <= WHEEL_GAP_MS) prev[1] = i
		}
	})
	return out
}

/** Anchor drift (px) per frame of one gesture; the anchor is set again whenever the pointer count changes.
 * Frames before `liveFrom` (the plot's drag dead zone) are not measured. */
function anchorDrifts(
	trace: readonly NavTraceRecord[],
	from: number,
	to: number,
	anchorFrom: number,
	liveFrom = from,
): number[] {
	const drifts: number[] = []
	let anchorHz: number | null = null
	let count = -1
	for (let k = from; k <= to; k++) {
		const r = trace[k]
		if (!r) continue
		const span = spanOf(r)
		if (r.pointers !== count) {
			count = r.pointers
			const base = trace[k === from ? anchorFrom : k]
			const baseSpan = base ? spanOf(base) : null
			anchorHz =
				baseSpan && r.pointerX !== null && base
					? hzOf(r.pointerX, baseSpan, base.widthPx)
					: null
			continue
		}
		if (k < liveFrom) continue
		if (anchorHz === null || span === null || r.pointerX === null) continue
		drifts.push(Math.abs(pxOf(anchorHz, span, r.widthPx) - r.pointerX))
	}
	return drifts
}

interface Draw {
	at: number
	centreHz: number | null
	trust: NavTuningTrust | null
}

/** Every distinct draw of a trace, oldest first: each frame's `draws`, else (an older trace) its newest draw. */
function traceDraws(trace: readonly NavTraceRecord[]): Draw[] {
	const out: Draw[] = []
	const push = (d: Draw) => {
		if (d.at !== out[out.length - 1]?.at) out.push(d)
	}
	for (const r of trace)
		if (r.draws !== undefined)
			for (const d of r.draws)
				push({ at: d.atMs, centreHz: d.rowCentreHz, trust: d.tuningTrust })
		else if (r.drawnAt !== null)
			push({
				at: r.drawnAt,
				centreHz: r.drawnRowCentreHz,
				trust: r.tuningTrust ?? null,
			})
	return out
}

/** Reduces a trace to the navigation metrics. Pure: the same trace always gives the same numbers. */
export function navMetrics(
	trace: readonly NavTraceRecord[],
	options: NavMetricsOptions = {},
): NavMetrics {
	const drag = options.drag ?? "pan"
	const releaseAfter = options.releaseAfterMs ?? 5000
	const panWindow = options.panWindowMs ?? 2000
	const first = trace[0]
	const last = trace[trace.length - 1]
	const segments = pointerSegments(trace)
	const pans = segments.filter(
		s =>
			s.moved &&
			(drag === "pan" ||
				trace.slice(s.from, s.to + 1).some(r => r.pointers >= 2)),
	)
	// frames inside a pan (press to last held frame), and its release frames
	const inPan = new Set<number>()
	const releaseFrames = new Set<number>()
	// frames inside the plot's drag dead zone: the pointer moves, the camera waits
	const deadZone = new Set<number>()
	// release frames of one-pointer pans alone (not a pinch's end, nor a still needle drag's edge-follow)
	const panReleases = new Set<number>()
	for (const s of pans) {
		for (let k = s.from; k <= s.to; k++) inPan.add(k)
		if (s.release !== null) releaseFrames.add(s.release)
		if (
			drag === "pan" &&
			s.release !== null &&
			!trace.slice(s.from, s.to + 1).some(r => r.pointers >= 2)
		)
			panReleases.add(s.release)
		for (let k = s.from; k < (s.live ?? s.from); k++) deadZone.add(k)
	}
	// "still" mode: frames of one-pointer presses (the needle drag), where the camera should not move
	const inStill = new Set<number>()
	if (drag === "still")
		for (const s of segments)
			for (let k = s.from; k <= s.to; k++)
				if (trace[k]?.pointers === 1) inStill.add(k)

	// anchor drift: pans and pinches from their press, wheel gestures from the frame before
	const drifts: number[] = []
	for (const s of pans)
		drifts.push(...anchorDrifts(trace, s.from, s.to, s.from, s.live ?? s.from))
	for (const [from, to] of wheelSegments(trace)) {
		const anchorFrom = Math.max(0, from - 1)
		const r = trace[from]
		const base = trace[anchorFrom]
		const baseSpan = base ? spanOf(base) : null
		if (!r || !base || !baseSpan || r.pointerX === null) continue
		const anchorHz = hzOf(r.pointerX, baseSpan, base.widthPx)
		for (let k = from; k <= to; k++) {
			const f = trace[k]
			const span = f ? spanOf(f) : null
			if (!f || !span || f.pointerX === null) continue
			drifts.push(Math.abs(pxOf(anchorHz, span, f.widthPx) - f.pointerX))
		}
	}

	// release delta: the last held frame against 5 s later, or the frame before the next press
	let releaseDelta: number | null = null
	let releases = 0
	segments.forEach((s, n) => {
		if (s.release === null || !s.moved) return
		releases++
		const held = trace[s.to]
		const heldSpan = held ? spanOf(held) : null
		if (!held || !heldSpan) return
		const nextPress = segments[n + 1]?.from ?? trace.length
		let at = s.release
		for (let k = s.release; k < nextPress; k++) {
			at = k
			if ((trace[k]?.t ?? 0) - held.t >= releaseAfter) break
		}
		let worst = 0
		for (let k = s.release; k <= at; k++) {
			const span = trace[k] ? spanOf(trace[k] as NavTraceRecord) : null
			if (span) worst = Math.max(worst, stepPx(heldSpan, span, held.widthPx))
		}
		releaseDelta = Math.max(releaseDelta ?? 0, worst)
	})

	// camera steps outside pointer motion, and pan frames that are not 1:1
	let stepMax: number | null = null
	let stillStepMax: number | null = null
	let discontinuities = 0
	let panTravel = 0
	let pointerPanTravel = 0
	for (let k = 1; k < trace.length; k++) {
		const a = trace[k - 1]
		const b = trace[k]
		if (!a || !b) continue
		const sa = spanOf(a)
		const sb = spanOf(b)
		if (!sa || !sb) continue
		const step = stepPx(sa, sb, a.widthPx)
		const pointerMoved =
			a.pointers !== b.pointers ||
			b.pressedTravelPx > MOTION_EPS_PX ||
			(a.pointerX !== null &&
				b.pointerX !== null &&
				Math.abs(b.pointerX - a.pointerX) > MOTION_EPS_PX)
		const hzPerPx = (sa.endHz - sa.startHz) / Math.max(1, a.widthPx)
		const cameraPx = (sb.startHz - sa.startHz) / hzPerPx
		const panFrame =
			drag === "pan" &&
			inPan.has(k - 1) &&
			!deadZone.has(k - 1) &&
			a.pointers === 1 &&
			(b.pointers === 1 || releaseFrames.has(k)) &&
			a.pointerX !== null &&
			b.pointerX !== null
		if (panFrame && a.pointerX !== null && b.pointerX !== null) {
			panTravel += Math.abs(cameraPx)
			pointerPanTravel += Math.abs(b.pointerX - a.pointerX)
		}
		if (a.pointers > 0 && b.pointers === 0 && b.wheel === 0) {
			// the release frame: a snap here is a step outside motion (in a 1:1 pan, past the last travel). Only
			// a pan's release counts: a pinch's end or a needle drag's edge-follow moves the camera by design
			if (!panReleases.has(k)) continue
			const residual =
				panFrame && a.pointerX !== null && b.pointerX !== null
					? Math.abs(cameraPx + (b.pointerX - a.pointerX))
					: step
			stepMax = Math.max(stepMax ?? 0, residual)
			if (residual > DISCONTINUITY_PX) discontinuities++
		} else if (!pointerMoved && b.wheel === 0) {
			stepMax = Math.max(stepMax ?? 0, step)
			if (step > DISCONTINUITY_PX) discontinuities++
		} else if (inStill.has(k - 1) && inStill.has(k) && b.wheel === 0) {
			// a needle drag: the pointer moves, the camera stays
			stillStepMax = Math.max(stillStepMax ?? 0, step)
			if (step > DISCONTINUITY_PX) discontinuities++
		} else if (
			drag === "pan" &&
			inPan.has(k) &&
			!deadZone.has(k - 1) &&
			a.pointers === 1 &&
			b.pointers === 1 &&
			a.pointerX !== null &&
			b.pointerX !== null
		) {
			// 1:1 pan: the view's start moves left by the pointer's travel
			if (Math.abs(cameraPx + (b.pointerX - a.pointerX)) > DISCONTINUITY_PX)
				discontinuities++
		}
	}

	// writes during pans (held frames), at their release frames, and retunes overall
	let duringPan = 0
	let atRelease = 0
	let retunes = 0
	trace.forEach((r, k) => {
		if (releaseFrames.has(k)) atRelease += r.sent.length
		else if (inPan.has(k) && k > 0 && !pans.some(s => s.from === k))
			duringPan += r.sent.length
		for (const s of r.sent) if (s.startsWith("retune:")) retunes++
	})

	// Plot commits over the first 2 s of the longest pan
	let commits: number | null = null
	let longest: Segment | null = null
	let longestMs = -1
	for (const s of pans) {
		const ms = (trace[s.to]?.t ?? 0) - (trace[s.from]?.t ?? 0)
		if (ms > longestMs) {
			longest = s
			longestMs = ms
		}
	}
	if (longest !== null) {
		const t0 = trace[longest.from]?.t ?? 0
		let n = 0
		for (let k = longest.from + 1; k <= longest.to; k++) {
			const r = trace[k]
			if (r && r.t - t0 <= panWindow) n += r.plotCommits
		}
		commits =
			longestMs >= panWindow || longestMs <= 0
				? n
				: Math.round((n * panWindow) / longestMs)
	}

	// every distinct draw the worker echoed (a trace from before `draws` has the newest per frame only)
	const draws = traceDraws(trace)
	const intervals: number[] = []
	for (let k = 1; k < draws.length; k++) {
		const d = (draws[k]?.at ?? 0) - (draws[k - 1]?.at ?? 0)
		if (d > 0) intervals.push(d)
	}
	const gestures: number[] = []
	for (const r of trace) for (const g of r.gestureAt ?? []) gestures.push(g)
	gestures.sort((a, b) => a - b)

	// retune to the first draw of a row at its centre (with a frame log: the first truthful row)
	const log = options.frames ?? null
	const mislabelledAt = new Set<number>()
	const newCentreAt = new Set<number>()
	const latencies: number[] = []
	const gestureLatencies: number[] = []
	let gestureRetunes = 0
	let missed = 0
	let previousSentAt = -Infinity
	trace.forEach((r, k) => {
		r.sent.forEach((s, n) => {
			if (!s.startsWith("retune:")) return
			const hz = Number(s.slice("retune:".length))
			if (!Number.isFinite(hz)) return
			const liveSpan =
				r.liveStartHz !== null && r.liveEndHz !== null
					? r.liveEndHz - r.liveStartHz
					: 0
			const tolerance = Math.max(1000, 0.002 * liveSpan)
			const at = (c: number | null) =>
				c !== null && Math.abs(c - hz) <= tolerance
			// already there: nothing to wait for
			if (
				at(r.drawnRowCentreHz) &&
				k > 0 &&
				at(trace[k - 1]?.drawnRowCentreHz ?? null)
			)
				return
			const sentAt = r.sentAt[n] ?? r.t
			// the gesture that asked for it: the last one after the previous retune, close enough before this one,
			// with no press held since (a retune sent while a drag holds the pointer is the drag's)
			let gesture: number | null = null
			for (const g of gestures)
				if (
					g <= sentAt &&
					g > previousSentAt &&
					sentAt - g <= GESTURE_WINDOW_MS
				)
					gesture = g
			if (gesture !== null)
				for (let j = k; j >= 0; j--) {
					const f = trace[j]
					if (!f || f.t < gesture) break
					if (f.pointers > 0) {
						gesture = null
						break
					}
				}
			previousSentAt = sentAt
			if (gesture !== null) gestureRetunes++
			for (const d of draws)
				if (
					d.at >= sentAt &&
					d.at <= sentAt + NEW_CENTRE_WINDOW_MS &&
					at(d.centreHz)
				)
					newCentreAt.add(d.at)
			// the frames sent at this centre after the retune left, and the first truthful one
			let truthAt = sentAt
			const logged = log?.filter(f => f.atMs >= sentAt && at(f.centreHz)) ?? []
			if (logged.length > 0) {
				truthAt = logged.find(f => !f.mislabelled)?.atMs ?? Infinity
				const firstWrong = logged.find(f => f.mislabelled)?.atMs ?? Infinity
				for (const d of draws)
					if (d.at >= firstWrong && d.at < truthAt && at(d.centreHz))
						mislabelledAt.add(d.at)
			}
			const hit = draws.find(d => d.at >= truthAt && at(d.centreHz))
			if (hit) {
				latencies.push(hit.at - sentAt)
				if (gesture !== null) gestureLatencies.push(hit.at - gesture)
			} else missed++
		})
	})
	const t0 = first?.t ?? 0
	const t1 = last?.t ?? 0
	const mislabelledFrames =
		log === null
			? null
			: log.filter(f => f.mislabelled && f.atMs >= t0 && f.atMs <= t1).length
	const trustOf = new Map(draws.map(d => [d.at, d.trust] as const))
	const byTrust = (ats: ReadonlySet<number>) => {
		const out = { commanded: 0, relay: 0, unverified: 0, unknown: 0 }
		for (const at of ats) out[trustOf.get(at) ?? "unknown"]++
		return out
	}
	const wrong = log === null ? null : byTrust(mislabelledAt)
	const fresh = byTrust(newCentreAt)

	return {
		frames: trace.length,
		durationMs: first && last ? last.t - first.t : 0,
		anchorDriftPxMax: drifts.length > 0 ? Math.max(...drifts) : null,
		anchorDriftPxP95: percentile(drifts, 95),
		releaseDeltaPx: releaseDelta,
		releases,
		stepOutsideMotionPxMax: stepMax,
		stillDragCameraStepPxMax: stillStepMax,
		discontinuities,
		tuneCommandsDuringPan: duringPan,
		tuneCommandsAtRelease: atRelease,
		retunesSent: retunes,
		panTravelPx: panTravel,
		pointerPanTravelPx: pointerPanTravel,
		plotCommitsPer2sPan: commits,
		drawIntervalMsP95: percentile(intervals, 95),
		tuneToFrameMsP50: percentile(latencies, 50),
		tuneToFrameMsP90: percentile(latencies, 90),
		tuneToFrameMissed: missed,
		gestureToFrameMsP50: percentile(gestureLatencies, 50),
		gestureToFrameMsP90: percentile(gestureLatencies, 90),
		gestureRetunes,
		mislabelledFrames,
		mislabelledDraws: log === null ? null : mislabelledAt.size,
		mislabelledDrawShare:
			log === null || draws.length === 0
				? null
				: mislabelledAt.size / draws.length,
		wrongRowsCommanded: wrong?.commanded ?? null,
		wrongRowsRelay: wrong?.relay ?? null,
		wrongRowsUnverified: wrong?.unverified ?? null,
		wrongRowsUnknownTrust: wrong?.unknown ?? null,
		newCentreDrawsCommanded: fresh.commanded,
		newCentreDrawsRelay: fresh.relay,
		newCentreDrawsUnverified: fresh.unverified,
		newCentreDrawsUnknownTrust: fresh.unknown,
		truncated: trace.length >= MAX_RECORDS,
	}
}

// --- The recorder (dev and test builds) ---

/** What the Plot tells the recorder on every render. */
export interface NavPlotSample {
	view: Span | null
	live: Span | null
	tunedHz: number | null
}

/** Built on first use, so a production bundle (which never classifies) holds none of them. */
let writeBodies: {
	hz: z.ZodObject<{ hz: z.ZodNumber }>
	tuned: z.ZodObject<{ tunedHz: z.ZodNumber }>
	audio: z.ZodRecord<z.ZodString, z.ZodUnknown>
} | null = null
const bodies = () =>
	(writeBodies ??= {
		hz: z.object({ hz: z.number() }),
		tuned: z.object({ tunedHz: z.number() }),
		audio: z.record(z.unknown()),
	})

/** A tuning write as the trace names it; null for any other request. */
export function classifyWrite(
	method: string,
	url: string,
	body: unknown,
): string | null {
	const verb = method.toUpperCase()
	if (verb === "GET" || verb === "HEAD") return null
	let path: string
	try {
		path = new URL(url, "http://local").pathname
	} catch {
		return null
	}
	let parsed: unknown = null
	if (typeof body === "string")
		try {
			parsed = JSON.parse(body) as unknown
		} catch {
			parsed = null
		}
	if (/^\/api\/tuner\/[^/]+\/frequency$/.test(path)) {
		const hz = bodies().hz.safeParse(parsed)
		return `retune:${hz.success ? Math.round(hz.data.hz) : "?"}`
	}
	// a write that names the tuned frequency itself (centre plus offset), whatever its route
	if (path.startsWith("/api/")) {
		const tuned = bodies().tuned.safeParse(parsed)
		if (tuned.success) return `tuned:${Math.round(tuned.data.tunedHz)}`
	}
	if (path === "/api/live-audio/config") {
		const patch = bodies().audio.safeParse(parsed)
		if (!patch.success) return "audio:?"
		const offset = patch.data["offsetHz"]
		if (typeof offset === "number") return `offset:${Math.round(offset)}`
		return `audio:${Object.keys(patch.data).sort().join(",")}`
	}
	if (path.startsWith("/api/tuner/"))
		return `tuner:${path.split("/").pop() ?? ""}`
	return null
}

export interface NavTraceApi {
	start(): void
	stop(): NavTraceRecord[]
	/** What the plot shows now (no trace needed): for a scenario to find the needle or the view. */
	sample(): {
		view: Span | null
		live: Span | null
		tunedHz: number | null
		widthPx: number
		leftPx: number
	} | null
	/** Reduces a trace (the same reducer the unit tests run). */
	metrics(
		trace: readonly NavTraceRecord[],
		options?: NavMetricsOptions,
	): NavMetrics
	readonly active: boolean
	/** The last trace (running or stopped) hit the frame cap: it holds only its first MAX_RECORDS frames. */
	readonly truncated: boolean
}

/** The frame meta an engine tells (SpectrumEngine.onFrameMeta), read only for its trust. The trace's engine
 * interface (NavTraceEngine) does not name it: the recorder uses it when the engine has it. */
interface NavMetaSource {
	onFrameMeta(cb: (meta: { tuningTrust?: unknown }) => void): () => void
}

const hasFrameMeta = (engine: object): engine is NavMetaSource =>
	typeof (engine as Partial<NavMetaSource>).onFrameMeta === "function"

const asTrust = (value: unknown): NavTuningTrust | null =>
	value === "commanded" || value === "relay" || value === "unverified"
		? value
		: null

class NavTraceRecorder implements NavTraceApi {
	private sampleRef: RefObject<NavPlotSample> | null = null
	private bodyRef: RefObject<HTMLElement | null> | null = null
	private engineRef: RefObject<NavTraceEngine | null> | null = null
	private traced: NavTraceEngine | null = null
	private running = false
	private capped = false
	private records: NavTraceRecord[] = []
	private sent: string[] = []
	private sentAt: number[] = []
	private commits = 0
	private wheels = 0
	private readonly pressed = new Map<number, number>()
	/** Per pressed pointer: its travel since the previous frame (px). */
	private readonly travel = new Map<number, number>()
	private lastX: number | null = null
	private drawn: NavDrawn | null = null
	/** Every echo since the previous frame. */
	private echoes: NavDrawEcho[] = []
	private trust: NavTuningTrust | null = null
	private offMeta: (() => void) | null = null
	private gestures: number[] = []
	private raf = 0
	private realFetch: typeof fetch | null = null
	private wrappedFetch: typeof fetch | null = null

	get active(): boolean {
		return this.running
	}

	get truncated(): boolean {
		return this.capped
	}

	attach(
		sample: RefObject<NavPlotSample>,
		body: RefObject<HTMLElement | null>,
		engine: RefObject<NavTraceEngine | null>,
	): () => void {
		this.sampleRef = sample
		this.bodyRef = body
		this.engineRef = engine
		return () => {
			if (this.sampleRef !== sample) return
			this.sampleRef = null
			this.bodyRef = null
			this.engineRef = null
			this.untrace()
		}
	}

	/** Stops listening to the traced engine's draws and meta. */
	private untrace(): void {
		this.traced?.traceDraws(null)
		this.traced = null
		this.offMeta?.()
		this.offMeta = null
	}

	/** Listens to `engine`'s draws (each echo kept) and frame meta (its trust). */
	private trace(engine: NavTraceEngine | null): void {
		this.untrace()
		this.traced = engine
		if (!engine) return
		engine.traceDraws(d => {
			this.drawn = d
			if (!this.capped)
				this.echoes.push({
					seq: d.seq,
					atMs: d.atMs,
					startHz: d.startHz,
					endHz: d.endHz,
					rowCentreHz: d.rowCentreHz,
					// the drawn row's own trust from the worker; the newest meta's only from an older worker
					tuningTrust:
						d.tuningTrust !== undefined ? asTrust(d.tuningTrust) : this.trust,
				})
		})
		if (hasFrameMeta(engine))
			this.offMeta = engine.onFrameMeta(meta => {
				this.trust = asTrust(meta.tuningTrust)
			})
	}

	commit(): void {
		if (this.running && !this.capped) this.commits++
	}

	metrics(
		trace: readonly NavTraceRecord[],
		options?: NavMetricsOptions,
	): NavMetrics {
		return navMetrics(trace, options)
	}

	sample(): ReturnType<NavTraceApi["sample"]> {
		const s = this.sampleRef?.current
		const body = this.bodyRef?.current
		if (!s || !body) return null
		const r = body.getBoundingClientRect()
		return { ...s, widthPx: r.width, leftPx: r.left }
	}

	start(): void {
		if (this.running) this.stop()
		this.running = true
		this.capped = false
		this.records = []
		this.sent = []
		this.sentAt = []
		this.commits = 0
		this.wheels = 0
		this.drawn = null
		this.echoes = []
		this.gestures = []
		this.trust = null
		window.addEventListener("pointerdown", this.onPointer, true)
		window.addEventListener("pointermove", this.onPointer, true)
		window.addEventListener("pointerup", this.onPointerEnd, true)
		window.addEventListener("pointercancel", this.onPointerEnd, true)
		window.addEventListener("wheel", this.onWheel, {
			capture: true,
			passive: true,
		})
		window.addEventListener("keydown", this.onKey, true)
		const real = globalThis.fetch
		this.realFetch = real
		const wrapped: typeof fetch = (input, init) => {
			// the trace only watches: whatever it cannot read, the request still goes
			try {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url
				const method =
					init?.method ?? (input instanceof Request ? input.method : "GET")
				const name = classifyWrite(method, url, init?.body ?? null)
				if (name !== null && !this.capped) {
					this.sent.push(name)
					this.sentAt.push(performance.now())
				}
			} catch {
				// not a tuning write the trace can name
			}
			return real(input, init)
		}
		this.wrappedFetch = wrapped
		globalThis.fetch = wrapped
		this.raf = requestAnimationFrame(this.tick)
	}

	stop(): NavTraceRecord[] {
		if (!this.running) return this.records
		this.running = false
		cancelAnimationFrame(this.raf)
		window.removeEventListener("pointerdown", this.onPointer, true)
		window.removeEventListener("pointermove", this.onPointer, true)
		window.removeEventListener("pointerup", this.onPointerEnd, true)
		window.removeEventListener("pointercancel", this.onPointerEnd, true)
		window.removeEventListener("wheel", this.onWheel, true)
		window.removeEventListener("keydown", this.onKey, true)
		// someone wrapped fetch after us: leave theirs in place (our wrapper only forwards)
		if (this.realFetch && globalThis.fetch === this.wrappedFetch)
			globalThis.fetch = this.realFetch
		this.realFetch = null
		this.wrappedFetch = null
		this.untrace()
		this.echoes = []
		this.gestures = []
		this.pressed.clear()
		this.travel.clear()
		const out = this.records
		this.records = []
		return out
	}

	private readonly onPointer = (e: PointerEvent) => {
		const prev = this.pressed.get(e.pointerId)
		if (e.type === "pointerdown") this.pressed.set(e.pointerId, e.clientX)
		else if (prev !== undefined) {
			this.pressed.set(e.pointerId, e.clientX)
			this.travel.set(
				e.pointerId,
				(this.travel.get(e.pointerId) ?? 0) + Math.abs(e.clientX - prev),
			)
		}
		this.lastX = e.clientX
	}

	private readonly onPointerEnd = (e: PointerEvent) => {
		this.pressed.delete(e.pointerId)
		this.lastX = e.clientX
		if (e.type === "pointerup") this.gesture(e)
	}

	private readonly onKey = (e: KeyboardEvent) => {
		if (!e.repeat) this.gesture(e)
	}

	/** A gesture at its event's time stamp (dispatch time, so the queue counts); now when it has none. */
	private gesture(e: Event): void {
		if (this.capped) return
		this.gestures.push(e.timeStamp > 0 ? e.timeStamp : performance.now())
	}

	private readonly onWheel = (e: WheelEvent) => {
		if (!this.capped) this.wheels++
		this.lastX = e.clientX
	}

	private readonly tick = (t: number) => {
		if (!this.running) return
		this.raf = requestAnimationFrame(this.tick)
		// follow a remounted canvas
		const engine = this.engineRef?.current ?? null
		if (engine !== this.traced) this.trace(engine)
		if (this.records.length >= MAX_RECORDS) {
			// full: record nothing more, and keep nothing growing until stop
			this.capped = true
			this.sent = []
			this.sentAt = []
			this.commits = 0
			this.wheels = 0
			this.echoes = []
			this.gestures = []
			this.travel.clear()
			return
		}
		const s = this.sampleRef?.current ?? null
		const rect = this.bodyRef?.current?.getBoundingClientRect() ?? null
		const left = rect?.left ?? 0
		let clientX: number | null = this.lastX
		if (this.pressed.size > 0) {
			let sum = 0
			for (const x of this.pressed.values()) sum += x
			clientX = sum / this.pressed.size
		}
		let travelPx = 0
		for (const px of this.travel.values()) travelPx = Math.max(travelPx, px)
		const d = this.drawn
		this.records.push({
			t,
			startHz: s?.view?.startHz ?? null,
			endHz: s?.view?.endHz ?? null,
			pointerX: clientX === null ? null : clientX - left,
			pressedTravelPx: travelPx,
			liveStartHz: s?.live?.startHz ?? null,
			liveEndHz: s?.live?.endHz ?? null,
			tunedHz: s?.tunedHz ?? null,
			sent: this.sent,
			sentAt: this.sentAt,
			drawnSeq: d?.seq ?? null,
			drawnAt: d?.atMs ?? null,
			drawnStartHz: d?.startHz ?? null,
			drawnEndHz: d?.endHz ?? null,
			drawnRowCentreHz: d?.rowCentreHz ?? null,
			draws: this.echoes,
			tuningTrust: this.trust,
			gestureAt: this.gestures,
			viewSeq: engine?.viewSeq() ?? null,
			plotCommits: this.commits,
			widthPx: rect?.width ?? 0,
			pointers: this.pressed.size,
			wheel: this.wheels,
		})
		this.sent = []
		this.sentAt = []
		this.commits = 0
		this.wheels = 0
		this.echoes = []
		this.gestures = []
		this.travel.clear()
	}
}

/** The page's recorder (dev and test builds); null in a production build. */
export const navTraceRecorder: NavTraceRecorder | null = import.meta.env.DEV
	? new NavTraceRecorder()
	: null

interface NavTraceWindow {
	__wavekit?: { navTrace?: NavTraceApi }
}

/**
 * The Plot's hook (dev and test builds): keeps the recorder's sample current on every render, counts the
 * Plot's commits while a trace runs, and installs `window.__wavekit.navTrace`. Returns the ref the
 * spectrum canvas fills with its engine.
 */
function useNavTraceDev(
	body: RefObject<HTMLElement | null>,
	view: Span | null,
	live: Span | null,
	tunedHz: number | null,
): RefObject<NavTraceEngine | null> {
	const sample = useRef<NavPlotSample>({ view, live, tunedHz })
	const s = sample.current
	s.view = view
	s.live = live
	s.tunedHz = tunedHz
	const engine = useRef<NavTraceEngine | null>(null)
	useEffect(() => {
		navTraceRecorder?.commit()
	})
	useEffect(() => {
		const recorder = navTraceRecorder
		if (!recorder) return
		const detach = recorder.attach(sample, body, engine)
		const debug = ((window as NavTraceWindow).__wavekit ??= {})
		debug.navTrace = recorder
		return () => {
			detach()
			if (debug.navTrace === recorder && !recorder.active) delete debug.navTrace
		}
	}, [body])
	return engine
}

function useNavTraceOff(): undefined {
	return undefined
}

/** See useNavTraceDev; a production build calls a no-op. */
export const useNavTrace: (
	body: RefObject<HTMLElement | null>,
	view: Span | null,
	live: Span | null,
	tunedHz: number | null,
) => RefObject<NavTraceEngine | null> | undefined = import.meta.env.DEV
	? useNavTraceDev
	: useNavTraceOff
