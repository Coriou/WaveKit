import fc from "fast-check"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DRAG_THRESHOLD_PX } from "../../src/plot/layout.ts"
import type { NavDrawn } from "../../src/spectrum/index.ts"
import {
	MAX_RECORDS,
	classifyWrite,
	navMetrics,
	navTraceRecorder,
	percentile,
	type NavTraceRecord,
} from "../../src/plot/nav-trace.ts"

const W = 1000
const FRAME_MS = 1000 / 60

/** One frame: a 1 MHz view at 100 MHz, 1 kHz per px, nothing pressed, nothing sent. */
function rec(over: Partial<NavTraceRecord> = {}): NavTraceRecord {
	return {
		t: 0,
		startHz: 100_000_000,
		endHz: 101_000_000,
		pointerX: null,
		pressedTravelPx: 0,
		liveStartHz: 100_000_000,
		liveEndHz: 101_000_000,
		tunedHz: 100_500_000,
		sent: [],
		sentAt: [],
		drawnSeq: null,
		drawnAt: null,
		drawnStartHz: null,
		drawnEndHz: null,
		drawnRowCentreHz: null,
		viewSeq: null,
		plotCommits: 0,
		widthPx: W,
		pointers: 0,
		wheel: 0,
		...over,
	}
}

/** A 1:1 drag from x0 by `dx` px per frame for `n` frames, released, then `rest` still frames. */
function drag(
	x0: number,
	dx: number,
	n: number,
	rest: number,
	hzPerPx = 1000,
	start = 100_000_000,
): NavTraceRecord[] {
	const out: NavTraceRecord[] = []
	const span = hzPerPx * W
	let x = x0
	let s = start
	let t = 0
	out.push(rec({ t, pointerX: x, startHz: s, endHz: s + span }))
	t += FRAME_MS
	out.push(rec({ t, pointers: 1, pointerX: x, startHz: s, endHz: s + span }))
	for (let k = 0; k < n; k++) {
		t += FRAME_MS
		x += dx
		s -= dx * hzPerPx
		out.push(rec({ t, pointers: 1, pointerX: x, startHz: s, endHz: s + span }))
	}
	for (let k = 0; k < rest; k++) {
		t += FRAME_MS
		out.push(rec({ t, pointerX: x, startHz: s, endHz: s + span }))
	}
	return out
}

describe("navMetrics edge cases", () => {
	it("an empty trace measures nothing", () => {
		expect(navMetrics([])).toEqual({
			frames: 0,
			durationMs: 0,
			anchorDriftPxMax: null,
			anchorDriftPxP95: null,
			releaseDeltaPx: null,
			releases: 0,
			stepOutsideMotionPxMax: null,
			stillDragCameraStepPxMax: null,
			discontinuities: 0,
			tuneCommandsDuringPan: 0,
			tuneCommandsAtRelease: 0,
			retunesSent: 0,
			panTravelPx: 0,
			pointerPanTravelPx: 0,
			plotCommitsPer2sPan: null,
			drawIntervalMsP95: null,
			tuneToFrameMsP50: null,
			tuneToFrameMsP90: null,
			tuneToFrameMissed: 0,
			gestureToFrameMsP50: null,
			gestureToFrameMsP90: null,
			gestureRetunes: 0,
			mislabelledFrames: null,
			mislabelledDraws: null,
			mislabelledDrawShare: null,
			wrongRowsCommanded: null,
			wrongRowsRelay: null,
			wrongRowsUnverified: null,
			wrongRowsUnknownTrust: null,
			newCentreDrawsCommanded: 0,
			newCentreDrawsRelay: 0,
			newCentreDrawsUnverified: 0,
			newCentreDrawsUnknownTrust: 0,
			truncated: false,
		})
	})

	it("a single frame has no steps, no gestures and no draw interval", () => {
		const m = navMetrics([rec({ drawnAt: 5 })])
		expect(m.frames).toBe(1)
		expect(m.stepOutsideMotionPxMax).toBeNull()
		expect(m.drawIntervalMsP95).toBeNull()
		expect(m.releases).toBe(0)
	})

	it("a drag never released has drift but no release delta", () => {
		const trace = drag(100, 5, 30, 0)
		const m = navMetrics(trace)
		expect(m.releases).toBe(0)
		expect(m.releaseDeltaPx).toBeNull()
		expect(m.anchorDriftPxMax).toBeCloseTo(0, 6)
	})

	it("frames before the plot knows its span are skipped", () => {
		const m = navMetrics([
			rec({ startHz: null, endHz: null }),
			rec({ t: 16, startHz: null, endHz: null }),
		])
		expect(m.stepOutsideMotionPxMax).toBeNull()
	})
})

describe("navMetrics on synthetic traces", () => {
	it("a 1:1 pan has no drift, no discontinuity and no release delta", () => {
		const m = navMetrics(drag(100, 4, 120, 400))
		expect(m.anchorDriftPxMax).toBeCloseTo(0, 6)
		expect(m.anchorDriftPxP95).toBeCloseTo(0, 6)
		expect(m.discontinuities).toBe(0)
		expect(m.releases).toBe(1)
		expect(m.releaseDeltaPx).toBeCloseTo(0, 6)
		expect(m.stepOutsideMotionPxMax).toBeCloseTo(0, 6)
	})

	it("a snap 1 s after release is the release delta, an outside-motion step and a discontinuity", () => {
		const trace = drag(100, 4, 60, 400)
		const at = trace.length - 300
		for (let k = at; k < trace.length; k++) {
			const r = trace[k] as NavTraceRecord
			trace[k] = {
				...r,
				startHz: (r.startHz ?? 0) + 28_000,
				endHz: (r.endHz ?? 0) + 28_000,
			}
		}
		const m = navMetrics(trace)
		expect(m.releaseDeltaPx).toBeCloseTo(28, 6)
		expect(m.stepOutsideMotionPxMax).toBeCloseTo(28, 6)
		expect(m.discontinuities).toBe(1)
	})

	it("a snap later than 5 s after release is outside the release window", () => {
		const trace = drag(100, 4, 60, 400)
		const last = trace.length - 1
		const r = trace[last] as NavTraceRecord
		trace[last] = {
			...r,
			startHz: (r.startHz ?? 0) + 50_000,
			endHz: (r.endHz ?? 0) + 50_000,
		}
		expect(navMetrics(trace).releaseDeltaPx).toBeCloseTo(0, 6)
	})

	it("a pan that lags the pointer drifts by the lag", () => {
		const trace = drag(100, 4, 60, 10)
		const exact = [...trace]
		// the camera trails the pointer by 3 frames (12 px) from the 10th move on
		for (let k = 12; k < 62; k++) {
			const lagged = exact[k - 3] as NavTraceRecord
			const r = trace[k] as NavTraceRecord
			trace[k] = { ...r, startHz: lagged.startHz, endHz: lagged.endHz }
		}
		const m = navMetrics(trace)
		expect(m.anchorDriftPxMax).toBeCloseTo(12, 6)
	})

	it("counts tuning writes during a pan, retunes overall, and commits per 2 s of pan", () => {
		const trace = drag(100, 2, 60, 30)
		;(trace[10] as NavTraceRecord).sent = ["retune:100200000", "offset:0"]
		;(trace[70] as NavTraceRecord).sent = ["retune:100300000"]
		for (let k = 2; k < 62; k++) (trace[k] as NavTraceRecord).plotCommits = 1
		const m = navMetrics(trace)
		expect(m.tuneCommandsDuringPan).toBe(2)
		expect(m.tuneCommandsAtRelease).toBe(0)
		expect(m.retunesSent).toBe(2)
		// 60 commits over a 1 s pan → 120 per 2 s
		expect(m.plotCommitsPer2sPan).toBe(120)
	})

	it("a retune sent on the release frame is a write at release, not during the pan", () => {
		const trace = drag(100, 2, 60, 30)
		// frames 1–61 hold the pointer; 62 is the first frame with none pressed
		expect(trace[61]?.pointers).toBe(1)
		expect(trace[62]?.pointers).toBe(0)
		;(trace[62] as NavTraceRecord).sent = ["retune:100200000"]
		const m = navMetrics(trace)
		expect(m.tuneCommandsDuringPan).toBe(0)
		expect(m.tuneCommandsAtRelease).toBe(1)
		expect(m.retunesSent).toBe(1)
	})

	it("a camera that moves during a needle drag ('still') is a step and a discontinuity", () => {
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 40; k++) {
			// the camera slides 3 px a frame from the 10th to the 20th frame of the drag
			const slid = Math.min(Math.max(k - 10, 0), 10) * 3000
			trace.push(
				rec({
					t: k * FRAME_MS,
					pointers: k > 0 && k < 30 ? 1 : 0,
					pointerX: 500 + k * 5,
					pressedTravelPx: k > 1 && k < 30 ? 5 : 0,
					startHz: 100_000_000 + slid,
					endHz: 101_000_000 + slid,
				}),
			)
		}
		const still = navMetrics(trace, { drag: "still" })
		expect(still.stillDragCameraStepPxMax).toBeCloseTo(3, 6)
		expect(still.discontinuities).toBe(10)
		// a camera that stays put during the same drag
		const calm = navMetrics(
			trace.map(r => ({ ...r, startHz: 100_000_000, endHz: 101_000_000 })),
			{ drag: "still" },
		)
		expect(calm.stillDragCameraStepPxMax).toBeCloseTo(0, 6)
		expect(calm.discontinuities).toBe(0)
		// in "pan" mode the measure does not apply
		expect(navMetrics(trace).stillDragCameraStepPxMax).toBeNull()
	})

	it("a needle drag ('still') measures the camera, not the pointer, for its anchor", () => {
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 40; k++)
			trace.push(
				rec({
					t: k * FRAME_MS,
					pointers: k > 0 && k < 30 ? 1 : 0,
					pointerX: 500 + k * 5,
				}),
			)
		const m = navMetrics(trace, { drag: "still" })
		expect(m.anchorDriftPxMax).toBeNull()
		expect(m.discontinuities).toBe(0)
		expect(m.releases).toBe(1)
	})

	it("wheel zoom at the pointer keeps the anchor; a zoom about the middle drifts", () => {
		const anchored: NavTraceRecord[] = [rec({ pointerX: 800 })]
		const middle: NavTraceRecord[] = [rec({ pointerX: 800 })]
		let a = { s: 100_000_000, e: 101_000_000 }
		let b = { ...a }
		for (let k = 1; k <= 5; k++) {
			const hz = a.s + 0.8 * (a.e - a.s)
			a = { s: hz - 0.8 * (a.e - a.s) * 0.8, e: hz + 0.2 * (a.e - a.s) * 0.8 }
			const mid = (b.s + b.e) / 2
			const half = ((b.e - b.s) * 0.8) / 2
			b = { s: mid - half, e: mid + half }
			anchored.push(
				rec({
					t: k * FRAME_MS,
					pointerX: 800,
					wheel: 1,
					startHz: a.s,
					endHz: a.e,
				}),
			)
			middle.push(
				rec({
					t: k * FRAME_MS,
					pointerX: 800,
					wheel: 1,
					startHz: b.s,
					endHz: b.e,
				}),
			)
		}
		expect(navMetrics(anchored).anchorDriftPxMax).toBeCloseTo(0, 4)
		expect(navMetrics(middle).anchorDriftPxMax ?? 0).toBeGreaterThan(100)
	})

	it("the draw interval is taken between distinct echoed draws", () => {
		const trace = [0, 16, 16, 50, 66, 82].map((at, k) =>
			rec({ t: k * FRAME_MS, drawnAt: at }),
		)
		expect(navMetrics(trace).drawIntervalMsP95).toBe(34)
	})

	it("a retune's time to frame runs to the first draw of a row at its centre", () => {
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 40; k++)
			trace.push(
				rec({
					t: k * 10,
					drawnAt: k * 10,
					drawnRowCentreHz: k < 25 ? 100_500_000 : 102_000_000,
				}),
			)
		;(trace[5] as NavTraceRecord).sent = ["retune:102000000"]
		;(trace[5] as NavTraceRecord).sentAt = [48]
		;(trace[6] as NavTraceRecord).sent = ["retune:105000000"]
		const m = navMetrics(trace)
		expect(m.tuneToFrameMsP50).toBe(250 - 48)
		expect(m.tuneToFrameMissed).toBe(1)
		expect(m.mislabelledDraws).toBeNull()
	})

	it("with a frame log, rows mislabelled with the new centre are counted and do not end tune-to-frame", () => {
		// the core labels frames with the new centre from 100 ms, but the first truthful one leaves at 200 ms
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 40; k++)
			trace.push(
				rec({
					t: k * 10,
					drawnAt: k * 10 + 5,
					drawnRowCentreHz: k < 10 ? 100_500_000 : 102_000_000,
				}),
			)
		;(trace[5] as NavTraceRecord).sent = ["retune:102000000"]
		;(trace[5] as NavTraceRecord).sentAt = [50]
		const frames = [
			{ atMs: 40, centreHz: 100_500_000, mislabelled: false },
			...[100, 133, 166].map(atMs => ({
				atMs,
				centreHz: 102_000_000,
				mislabelled: true,
			})),
			{ atMs: 200, centreHz: 102_000_000, mislabelled: false },
			{ atMs: 233, centreHz: 102_000_000, mislabelled: false },
		]
		const blind = navMetrics(trace)
		const told = navMetrics(trace, { frames })
		// without the log, the first (mislabelled) draw at the new centre ends the wait
		expect(blind.tuneToFrameMsP50).toBe(105 - 50)
		// with it, the wait runs to the first draw after the truthful frame: worse, not better
		expect(told.tuneToFrameMsP50).toBe(205 - 50)
		expect(told.mislabelledFrames).toBe(3)
		// draws at 105 … 195 showed the old centre's bins
		expect(told.mislabelledDraws).toBe(10)
		expect(told.mislabelledDrawShare).toBeCloseTo(10 / 40, 6)
		// a log with no mislabelled frame changes nothing
		const clean = navMetrics(trace, {
			frames: frames.map(f => ({ ...f, mislabelled: false })),
		})
		expect(clean.mislabelledDraws).toBe(0)
		expect(clean.mislabelledFrames).toBe(0)
		expect(clean.tuneToFrameMsP50).toBe(105 - 50)
	})
})

describe("navMetrics on pinches and the drag dead zone", () => {
	/** Two fingers about x = 500 zooming in 5 % a frame, their midpoint still; `travelPx` per frame. */
	function pinch(travelPx: number): NavTraceRecord[] {
		const out: NavTraceRecord[] = [rec({ pointerX: 500 })]
		let s = 100_000_000
		let e = 101_000_000
		out.push(rec({ t: FRAME_MS, pointers: 1, pointerX: 400 }))
		out.push(rec({ t: 2 * FRAME_MS, pointers: 2, pointerX: 500 }))
		for (let k = 3; k < 30; k++) {
			const anchor = s + 0.5 * (e - s)
			const half = ((e - s) * 0.95) / 2
			s = anchor - half
			e = anchor + half
			out.push(
				rec({
					t: k * FRAME_MS,
					pointers: 2,
					pointerX: 500,
					pressedTravelPx: travelPx,
					startHz: s,
					endHz: e,
				}),
			)
		}
		return out
	}

	it("a symmetric pinch is pointer motion: its zoom is no step outside motion", () => {
		const m = navMetrics(pinch(4))
		expect(m.stepOutsideMotionPxMax).toBeNull()
		expect(m.discontinuities).toBe(0)
		expect(m.anchorDriftPxMax ?? 0).toBeLessThan(1e-6)
		// without the pressed pointers' travel the still midpoint read as no motion
		const blind = navMetrics(pinch(0))
		expect(blind.discontinuities).toBeGreaterThan(0)
		expect(blind.stepOutsideMotionPxMax ?? 0).toBeGreaterThan(1)
	})

	it("float noise in the pointer is not motion", () => {
		const trace = [
			rec({ pointerX: 500 }),
			rec({
				t: FRAME_MS,
				pointerX: 500 + 1e-9,
				startHz: 100_005_000,
				endHz: 101_005_000,
			}),
		]
		expect(navMetrics(trace).stepOutsideMotionPxMax).toBeCloseTo(5, 6)
	})

	it("the plot's drag dead zone is no drift and no off-1:1 frame", () => {
		// the camera holds until the pointer is past the dead zone, then follows the press 1:1
		const trace: NavTraceRecord[] = [rec({ pointerX: 100 })]
		const x0 = 100
		for (let k = 1; k <= 40; k++) {
			const dx = k - 1
			const live = dx > DRAG_THRESHOLD_PX
			const s = 100_000_000 - (live ? dx * 1000 : 0)
			trace.push(
				rec({
					t: k * FRAME_MS,
					pointers: 1,
					pointerX: x0 + dx,
					pressedTravelPx: k > 1 ? 1 : 0,
					startHz: s,
					endHz: s + 1_000_000,
				}),
			)
		}
		// released where it was: the view stays put (a snap back here would count, see "release frame")
		trace.push(
			rec({
				t: 41 * FRAME_MS,
				pointerX: x0 + 39,
				startHz: 100_000_000 - 39_000,
				endHz: 100_000_000 - 39_000 + 1_000_000,
			}),
		)
		const m = navMetrics(trace)
		expect(m.discontinuities).toBe(0)
		expect(m.anchorDriftPxMax ?? 0).toBeLessThan(1e-6)
		expect(m.releases).toBe(1)
	})
})

describe("the recorder's fetch watch", () => {
	const realFetch = globalThis.fetch
	afterEach(() => {
		navTraceRecorder?.stop()
		globalThis.fetch = realFetch
		vi.unstubAllGlobals()
	})

	function stubPage(): ReturnType<typeof vi.fn> {
		vi.stubGlobal("window", {
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		})
		vi.stubGlobal("requestAnimationFrame", () => 1)
		vi.stubGlobal("cancelAnimationFrame", () => undefined)
		const sent = vi.fn(() => Promise.resolve(new Response("{}")))
		globalThis.fetch = sent as unknown as typeof fetch
		return sent
	}

	it("puts fetch back on stop, unless someone wrapped it after the trace", () => {
		const recorder = navTraceRecorder
		if (!recorder) throw new Error("a test build has the recorder")
		const sent = stubPage()
		recorder.start()
		expect(globalThis.fetch).not.toBe(sent)
		recorder.stop()
		expect(globalThis.fetch).toBe(sent)

		recorder.start()
		const theirs = (() =>
			Promise.resolve(new Response("{}"))) as unknown as typeof fetch
		globalThis.fetch = theirs
		recorder.stop()
		expect(globalThis.fetch).toBe(theirs)
	})

	it("a trace that hits the frame cap says so and stops counting writes", async () => {
		const recorder = navTraceRecorder
		if (!recorder) throw new Error("a test build has the recorder")
		const sent = stubPage()
		let tick: ((t: number) => void) | null = null
		vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => {
			tick = cb
			return 1
		})
		recorder.start()
		const step = (t: number) => (tick as ((t: number) => void) | null)?.(t)
		for (let k = 0; k < MAX_RECORDS; k++) step(k)
		expect(recorder.truncated).toBe(false)
		// past the cap: these writes and commits are not kept for a frame that never comes
		await globalThis.fetch("/api/tuner/rtl-0/frequency", {
			method: "POST",
			body: JSON.stringify({ hz: 100_000_000 }),
		})
		step(MAX_RECORDS)
		expect(recorder.truncated).toBe(true)
		await globalThis.fetch("/api/tuner/rtl-0/frequency", {
			method: "POST",
			body: JSON.stringify({ hz: 100_100_000 }),
		})
		recorder.commit()
		step(MAX_RECORDS + 1)
		const trace = recorder.stop()
		expect(sent).toHaveBeenCalledTimes(2)
		expect(trace).toHaveLength(MAX_RECORDS)
		expect(trace.every(r => r.sent.length === 0)).toBe(true)
		expect(navMetrics(trace).truncated).toBe(true)
		expect(recorder.truncated).toBe(true)
		// internal buffers hold nothing after the cap
		const inner = recorder as unknown as { sent: string[]; commits: number }
		expect(inner.sent).toHaveLength(0)
		expect(inner.commits).toBe(0)
		recorder.start()
		expect(recorder.truncated).toBe(false)
	})

	it("a request the trace cannot read still goes", async () => {
		const recorder = navTraceRecorder
		if (!recorder) throw new Error("a test build has the recorder")
		const sent = stubPage()
		recorder.start()
		const odd = {
			get url(): string {
				throw new Error("unreadable")
			},
		} as unknown as Request
		await expect(
			globalThis.fetch(odd, { method: "POST" }),
		).resolves.toBeInstanceOf(Response)
		expect(sent).toHaveBeenCalledTimes(1)
	})
})

describe("percentile and classifyWrite", () => {
	it("nearest-rank percentiles", () => {
		expect(percentile([], 50)).toBeNull()
		expect(percentile([3, 1, 2], 50)).toBe(2)
		expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9)
		expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10)
	})

	it("names the tuning writes and ignores reads and other routes", () => {
		expect(
			classifyWrite("POST", "/api/tuner/rtl-0/frequency", '{"hz":161500000}'),
		).toBe("retune:161500000")
		expect(
			classifyWrite(
				"PATCH",
				"http://h/api/live-audio/config",
				'{"offsetHz":-12500}',
			),
		).toBe("offset:-12500")
		expect(
			classifyWrite(
				"PATCH",
				"/api/live-audio/config",
				'{"squelch":3,"bandwidth":1}',
			),
		).toBe("audio:bandwidth,squelch")
		expect(classifyWrite("POST", "/api/tuner/rtl-0/gain", "{}")).toBe(
			"tuner:gain",
		)
		expect(classifyWrite("GET", "/api/tuner/rtl-0/frequency", null)).toBeNull()
		expect(classifyWrite("POST", "/api/scanner/jobs", "{}")).toBeNull()
		expect(
			classifyWrite("POST", "/api/tuner/rtl-0/frequency", "not json"),
		).toBe("retune:?")
	})
})

describe("navMetrics properties", () => {
	it("a 1:1 pan never drifts, whatever its zoom, path and rest", () => {
		// property: a pan that follows the pointer 1:1 keeps its anchor
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 900 }),
				fc.array(fc.integer({ min: -12, max: 12 }), {
					minLength: 1,
					maxLength: 80,
				}),
				fc.integer({ min: 0, max: 400 }),
				fc.double({ min: 10, max: 5000, noNaN: true }),
				(x0, moves, rest, hzPerPx) => {
					const span = hzPerPx * W
					const trace: NavTraceRecord[] = []
					let x = x0
					let s = 100_000_000
					let t = 0
					trace.push(
						rec({ t, pointers: 1, pointerX: x, startHz: s, endHz: s + span }),
					)
					for (const dx of moves) {
						t += FRAME_MS
						x += dx
						s -= dx * hzPerPx
						trace.push(
							rec({ t, pointers: 1, pointerX: x, startHz: s, endHz: s + span }),
						)
					}
					for (let k = 0; k < rest; k++) {
						t += FRAME_MS
						trace.push(rec({ t, pointerX: x, startHz: s, endHz: s + span }))
					}
					const m = navMetrics(trace)
					expect(m.anchorDriftPxMax ?? 0).toBeLessThan(1e-6)
					expect(m.releaseDeltaPx ?? 0).toBeLessThan(1e-6)
					expect(m.discontinuities).toBe(0)
				},
			),
			{ numRuns: 100 },
		)
	})

	it("a camera move after release reads as the release delta, within 5 s", () => {
		// property: the release delta is the camera's move after pointer-up
		fc.assert(
			fc.property(
				fc.double({ min: -400, max: 400, noNaN: true }),
				fc.integer({ min: 1, max: 280 }),
				(shiftPx, afterFrames) => {
					const trace = drag(200, 3, 30, 300)
					const releaseAt = 32
					for (let k = releaseAt + afterFrames; k < trace.length; k++) {
						const r = trace[k] as NavTraceRecord
						trace[k] = {
							...r,
							startHz: (r.startHz ?? 0) + shiftPx * 1000,
							endHz: (r.endHz ?? 0) + shiftPx * 1000,
						}
					}
					const m = navMetrics(trace)
					// within 5 s (300 frames at 60 Hz) of the last held frame
					expect(m.releaseDeltaPx ?? 0).toBeCloseTo(Math.abs(shiftPx), 6)
				},
			),
			{ numRuns: 100 },
		)
	})
})

describe("navMetrics follow-up: echoes, gestures, release snaps, trust", () => {
	const echo = (atMs: number, rowCentreHz: number | null = null) => ({
		seq: atMs,
		atMs,
		startHz: null,
		endHz: null,
		rowCentreHz,
		tuningTrust: null,
	})

	it("every echo in a page frame counts: the draw interval is the worker's cadence", () => {
		// the worker draws every 4 ms, the page samples every 16 ms: the newest-only fields would read 16
		const trace = [0, 1, 2, 3].map(k =>
			rec({
				t: k * 16,
				drawnAt: k * 16 + 12,
				draws: [0, 4, 8, 12].map(d => echo(k * 16 + d)),
			}),
		)
		expect(navMetrics(trace).drawIntervalMsP95).toBe(4)
		// the same trace with the echoes dropped reads the page's cadence
		const newest = trace.map(({ draws: _dropped, ...r }) => r)
		expect(navMetrics(newest).drawIntervalMsP95).toBe(16)
	})

	it("gesture-to-frame runs from the pointer-up or key press that asked for the retune", () => {
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 60; k++)
			trace.push(
				rec({
					t: k * 10,
					draws: [echo(k * 10, k < 40 ? 100_500_000 : 102_000_000)],
				}),
			)
			// a click released at 100 ms; the retune leaves at 130 (queue and page work), drawn at 400
		;(trace[10] as NavTraceRecord).gestureAt = [100]
		;(trace[13] as NavTraceRecord).sent = ["retune:102000000"]
		;(trace[13] as NavTraceRecord).sentAt = [130]
		// a retune with no gesture of its own (a drag's): the click before the last retune is not its gesture
		;(trace[20] as NavTraceRecord).sent = ["retune:102000000"]
		;(trace[20] as NavTraceRecord).sentAt = [200]
		const m = navMetrics(trace)
		expect(m.tuneToFrameMsP50).toBe(200)
		expect(m.gestureToFrameMsP50).toBe(300)
		expect(m.gestureToFrameMsP90).toBe(300)
		expect(m.gestureRetunes).toBe(1)
	})

	it("a retune sent while a drag holds the pointer is the drag's, not the last release's", () => {
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 60; k++)
			trace.push(
				rec({
					t: k * 10,
					pointers: k >= 15 && k < 30 ? 1 : 0,
					draws: [echo(k * 10, k < 40 ? 100_500_000 : 102_000_000)],
				}),
			)
			// the previous stroke came up at 100 ms; a new press from 150 ms sends a retune at 200 ms
		;(trace[10] as NavTraceRecord).gestureAt = [100]
		;(trace[20] as NavTraceRecord).sent = ["retune:102000000"]
		;(trace[20] as NavTraceRecord).sentAt = [200]
		const m = navMetrics(trace)
		expect(m.tuneToFrameMsP50).toBe(200)
		expect(m.gestureRetunes).toBe(0)
		expect(m.gestureToFrameMsP50).toBeNull()
	})

	it("a gesture longer ago than the window asked for nothing", () => {
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 400; k++)
			trace.push(rec({ t: k * 10, draws: [echo(k * 10, 102_000_000)] }))
		;(trace[0] as NavTraceRecord).gestureAt = [0]
		;(trace[300] as NavTraceRecord).sent = ["retune:103000000"]
		;(trace[300] as NavTraceRecord).sentAt = [3000]
		const m = navMetrics(trace)
		expect(m.gestureRetunes).toBe(0)
		expect(m.gestureToFrameMsP50).toBeNull()
	})

	it("a camera snap on the release frame is a step outside motion and a discontinuity", () => {
		const trace = drag(200, 5, 20, 10)
		const release = trace.findIndex(
			(r, k) => k > 0 && r.pointers === 0 && (trace[k - 1]?.pointers ?? 0) > 0,
		)
		// the view jumps 20 px on the very frame the button comes up, the pointer still
		for (let k = release; k < trace.length; k++) {
			const r = trace[k] as NavTraceRecord
			r.startHz = (r.startHz ?? 0) + 20_000
			r.endHz = (r.endHz ?? 0) + 20_000
		}
		const m = navMetrics(trace)
		expect(m.stepOutsideMotionPxMax).toBeCloseTo(20, 6)
		expect(m.discontinuities).toBe(1)
	})

	it("a camera move on a pinch's last lift or a needle drag's release is no release snap", () => {
		// a two-finger pinch: both fingers come up together, the view settles 20 px on that frame
		const pinch: NavTraceRecord[] = []
		for (let k = 0; k < 30; k++)
			pinch.push(
				rec({
					t: k * FRAME_MS,
					pointers: k >= 1 && k < 15 ? 2 : 0,
					pointerX: 500,
					pressedTravelPx: k >= 2 && k < 15 ? 3 : 0,
					startHz: 100_000_000 + (k >= 15 ? 20_000 : 0),
					endHz: 101_000_000 - (k >= 2 && k < 15 ? 2_000 * k : 0),
				}),
			)
		expect(navMetrics(pinch).discontinuities).toBe(0)
		expect(navMetrics(pinch).stepOutsideMotionPxMax ?? 0).toBeLessThan(1e-6)
		// a needle drag (still): the camera follows the needle's edge on release, by design
		const needle: NavTraceRecord[] = []
		for (let k = 0; k < 30; k++)
			needle.push(
				rec({
					t: k * FRAME_MS,
					pointers: k >= 1 && k < 15 ? 1 : 0,
					pointerX: 500 + Math.min(Math.max(k - 1, 0), 14) * 10,
					startHz: 100_000_000 + (k >= 15 ? 50_000 : 0),
					endHz: 101_000_000 + (k >= 15 ? 50_000 : 0),
				}),
			)
		const m = navMetrics(needle, { drag: "still" })
		expect(m.discontinuities).toBe(0)
		expect(m.stepOutsideMotionPxMax ?? 0).toBeLessThan(1e-6)
		// the same snap on a one-pointer pan's release counts
		const pan = drag(200, 5, 20, 10)
		const release = pan.findIndex(
			(r, k) => k > 0 && r.pointers === 0 && (pan[k - 1]?.pointers ?? 0) > 0,
		)
		for (let k = release; k < pan.length; k++) {
			const r = pan[k] as NavTraceRecord
			r.startHz = (r.startHz ?? 0) + 20_000
			r.endHz = (r.endHz ?? 0) + 20_000
		}
		expect(navMetrics(pan).discontinuities).toBe(1)
	})

	it("a release frame that still follows the last travel 1:1 is no snap", () => {
		const trace = drag(200, 5, 20, 10)
		const release = trace.findIndex(
			(r, k) => k > 0 && r.pointers === 0 && (trace[k - 1]?.pointers ?? 0) > 0,
		)
		// the button comes up after one more 5 px of travel, which the camera follows
		for (let k = release; k < trace.length; k++) {
			const r = trace[k] as NavTraceRecord
			r.pointerX = (r.pointerX ?? 0) + 5
			r.startHz = (r.startHz ?? 0) - 5_000
			r.endHz = (r.endHz ?? 0) - 5_000
		}
		const m = navMetrics(trace)
		expect(m.stepOutsideMotionPxMax ?? 0).toBeLessThan(1e-6)
		expect(m.discontinuities).toBe(0)
	})

	it("pan travel sums the camera's 1:1 travel from the dead zone's end to the release", () => {
		// 20 frames of 5 px: the first moved frame is the press's dead zone (5 px > DRAG_THRESHOLD_PX)
		const m = navMetrics(drag(200, 5, 20, 10))
		expect(m.pointerPanTravelPx).toBeCloseTo(m.panTravelPx, 6)
		expect(m.panTravelPx).toBeGreaterThanOrEqual(19 * 5 - 1e-6)
		expect(m.panTravelPx).toBeLessThanOrEqual(20 * 5 + 1e-6)
		// a drag the camera did not follow
		const still = drag(200, 5, 20, 10).map(r => ({
			...r,
			startHz: 100_000_000,
			endHz: 101_000_000,
		}))
		expect(navMetrics(still).panTravelPx).toBe(0)
	})

	it("wrong-frequency rows and new-centre draws split by the trust the page held", () => {
		const trace: NavTraceRecord[] = []
		for (let k = 0; k < 40; k++) {
			const trust = k < 30 ? "unverified" : "commanded"
			trace.push(
				rec({
					t: k * 10,
					tuningTrust: trust,
					draws: [
						{
							...echo(k * 10, k < 25 ? 100_500_000 : 102_000_000),
							tuningTrust: trust,
						},
					],
				}),
			)
		}
		;(trace[5] as NavTraceRecord).sent = ["retune:102000000"]
		;(trace[5] as NavTraceRecord).sentAt = [48]
		// the core sent the new centre over old bins until 300 ms, then a truthful frame
		const frames = [250, 260, 270, 280, 290].map(atMs => ({
			atMs,
			centreHz: 102_000_000,
			mislabelled: true,
		}))
		frames.push({ atMs: 300, centreHz: 102_000_000, mislabelled: false })
		const m = navMetrics(trace, { frames })
		// draws at 250..290 ms: unverified while the page held that trust
		expect(m.mislabelledDraws).toBe(5)
		expect(m.wrongRowsUnverified).toBe(5)
		expect(m.wrongRowsCommanded).toBe(0)
		expect(m.wrongRowsRelay).toBe(0)
		expect(m.wrongRowsUnknownTrust).toBe(0)
		// at the new centre within 1 s of 48 ms: 250..390 ms (15 draws), 5 unverified then 10 commanded
		expect(m.newCentreDrawsUnverified).toBe(5)
		expect(m.newCentreDrawsCommanded).toBe(10)
		// without a log no row is known wrong, but the population still splits
		const bare = navMetrics(trace)
		expect(bare.wrongRowsUnverified).toBeNull()
		expect(bare.newCentreDrawsUnverified).toBe(5)
	})

	it("names a write carrying the tuned frequency `tuned:<hz>`", () => {
		expect(
			classifyWrite(
				"PATCH",
				"/api/live-audio/config",
				'{"tunedHz":161512500.4,"offsetHz":12500}',
			),
		).toBe("tuned:161512500")
		expect(
			classifyWrite("POST", "/api/tuner/rtl-0/tune", '{"tunedHz":446006250}'),
		).toBe("tuned:446006250")
		// the centre route stays a retune, a body without it what it was
		expect(
			classifyWrite(
				"POST",
				"/api/tuner/rtl-0/frequency",
				'{"hz":1,"tunedHz":2}',
			),
		).toBe("retune:1")
		expect(
			classifyWrite("PATCH", "/api/live-audio/config", '{"tunedHz":"x"}'),
		).toBe("audio:tunedHz")
		// a tuned write is no centre retune
		const m = navMetrics([rec({ sent: ["tuned:161512500"], sentAt: [0] })])
		expect(m.retunesSent).toBe(0)
	})
})

describe("the recorder's echoes, trust and gestures", () => {
	afterEach(() => {
		navTraceRecorder?.stop()
		vi.unstubAllGlobals()
	})

	it("keeps every echo of a page frame with the trust of the newest meta, and the gestures' time stamps", () => {
		const recorder = navTraceRecorder
		if (!recorder) throw new Error("a test build has the recorder")
		const listeners = new Map<string, (e: unknown) => void>()
		vi.stubGlobal("window", {
			addEventListener: (type: string, fn: (e: unknown) => void) =>
				listeners.set(type, fn),
			removeEventListener: () => undefined,
		})
		let tick: ((t: number) => void) | null = null
		vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => {
			tick = cb
			return 1
		})
		vi.stubGlobal("cancelAnimationFrame", () => undefined)
		let draw: ((d: NavDrawn) => void) | null = null
		let meta: ((m: { tuningTrust?: unknown }) => void) | null = null
		const engine = {
			viewSeq: () => 7,
			traceDraws: (l: ((d: NavDrawn) => void) | null) => {
				draw = l
			},
			onFrameMeta: (cb: (m: { tuningTrust?: unknown }) => void) => {
				meta = cb
				cb({ tuningTrust: "commanded" })
				return () => {
					meta = null
				}
			},
		}
		const detach = recorder.attach(
			{ current: { view: null, live: null, tunedHz: null } },
			{ current: null },
			{ current: engine },
		)
		recorder.start()
		const step = (t: number) => (tick as ((t: number) => void) | null)?.(t)
		step(0)
		const d = (atMs: number) => ({
			seq: atMs,
			atMs,
			startHz: 1,
			endHz: 2,
			rowCentreHz: 1.5,
		})
		;(draw as ((d: NavDrawn) => void) | null)?.(d(1))
		;(meta as ((m: { tuningTrust?: unknown }) => void) | null)?.({
			tuningTrust: "unverified",
		})
		;(draw as ((d: NavDrawn) => void) | null)?.(d(2))
		// a worker that tells the drawn row's own trust: that one, not the newest meta's
		;(draw as ((d: NavDrawn) => void) | null)?.({
			...d(2.5),
			tuningTrust: "relay",
		})
		listeners.get("keydown")?.({ timeStamp: 3.5, repeat: false })
		listeners.get("keydown")?.({ timeStamp: 3.6, repeat: true })
		listeners.get("pointerup")?.({
			type: "pointerup",
			pointerId: 1,
			clientX: 5,
			timeStamp: 4,
		})
		step(16)
		step(32)
		const trace = recorder.stop()
		detach()
		expect(trace[0]?.tuningTrust).toBe("commanded")
		expect(trace[1]?.draws?.map(e => [e.atMs, e.tuningTrust])).toEqual([
			[1, "commanded"],
			[2, "unverified"],
			[2.5, "relay"],
		])
		expect(trace[1]?.drawnAt).toBe(2.5)
		expect(trace[1]?.tuningTrust).toBe("unverified")
		expect(trace[1]?.gestureAt).toEqual([3.5, 4])
		expect(trace[2]?.draws).toEqual([])
		expect(trace[2]?.gestureAt).toEqual([])
		// stop let go of the engine's meta
		expect(meta).toBeNull()
	})
})
