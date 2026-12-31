import type { Route } from "playwright-core"
import { describe, expect, it } from "vitest"
import { DRAG_THRESHOLD_PX } from "../../src/plot/layout.ts"
import { classifyWrite, type NavTraceRecord } from "../../src/plot/nav-trace.ts"
import {
	UNSUBSCRIBE_MESSAGE,
	subscribeMessage,
} from "../../src/spectrum/socket.ts"
import {
	EXTRA_SCENARIOS,
	RETUNE_EXCURSION_HZ,
	RETUNE_SEED,
	RETUNE_STEP_MAX_HZ,
	RETUNE_STEP_MIN_HZ,
	SCENARIOS,
	SCENARIO_GESTURES,
	TARGET_UNSUPPORTED,
	TargetWriteGuard,
	TargetWriteRefused,
	expectedPan,
	harnessHttp,
	inputRate,
	liveAudioSnapshot,
	needleGrabError,
	panCheck,
	receiverMismatch,
	receiverOwner,
	retuneWalk,
	scenarioTable,
	snapshotMismatch,
	startTuningLine,
	targetSocketVerdict,
	targetWriteVerdict,
	writeKey,
	writeLabel,
	type ScenarioResult,
} from "./nav-scenarios.ts"

const W = 1000

/** A press at x = 500 dragged to 990 over 50 frames; `tune` and `pan` say what followed the pointer. */
function needleDrag(tune: boolean, pan: boolean): NavTraceRecord[] {
	const out: NavTraceRecord[] = []
	for (let k = 0; k <= 50; k++) {
		const dx = k * 9.8
		const s = 100_000_000 - (pan ? dx * 1000 : 0)
		out.push({
			t: k * 16,
			startHz: s,
			endHz: s + 1000 * W,
			pointerX: 500 + dx,
			pressedTravelPx: k > 0 ? 9.8 : 0,
			liveStartHz: 100_000_000,
			liveEndHz: 101_000_000,
			tunedHz: 100_500_000 + (tune ? dx * 1000 : 0),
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
			pointers: 1,
			wheel: 0,
		})
	}
	return out
}

describe("needle-drag-edge grabs the needle", () => {
	it("a needle that follows the pointer over a still view is a grab", () => {
		expect(needleGrabError(needleDrag(true, false))).toBeNull()
	})

	it("a needle that stays put is a missed press", () => {
		expect(needleGrabError(needleDrag(false, false))).toMatch(/did not move/)
	})

	it("a view that slides with the pointer is a pan", () => {
		expect(needleGrabError(needleDrag(true, true))).toMatch(/slid/)
	})

	it("a trace with no press says so", () => {
		expect(needleGrabError([])).toMatch(/no press/)
	})
})

describe("retune-100's walk", () => {
	it("is the same for the same seed, 50-500 kHz steps on a 1 kHz grid, within ±1 MHz of the start", () => {
		const walk = retuneWalk(RETUNE_SEED, 100)
		expect(walk).toEqual(retuneWalk(RETUNE_SEED, 100))
		expect(walk).toHaveLength(100)
		let at = 0
		for (const next of walk) {
			const step = Math.abs(next - at)
			expect(step).toBeGreaterThanOrEqual(RETUNE_STEP_MIN_HZ)
			expect(step).toBeLessThanOrEqual(RETUNE_STEP_MAX_HZ)
			expect(step % 1000).toBe(0)
			expect(Math.abs(next)).toBeLessThanOrEqual(RETUNE_EXCURSION_HZ)
			at = next
		}
		// it goes both ways
		expect(walk.some(v => v > 0) && walk.some(v => v < 0)).toBe(true)
		expect(retuneWalk(RETUNE_SEED + 1, 100)).not.toEqual(walk)
	})

	it("is a scenario of its own, not one of all's", () => {
		expect(EXTRA_SCENARIOS).toContain("retune-100")
		expect(SCENARIOS as readonly string[]).not.toContain("retune-100")
		for (const name of [...SCENARIOS, ...EXTRA_SCENARIOS])
			expect(SCENARIO_GESTURES[name].length).toBeGreaterThan(0)
		expect(TARGET_UNSUPPORTED["external-retune-mid-drag"]).toBe(
			"unsupported in target mode",
		)
	})
})

describe("the input rate and the pan check", () => {
	it("measures the rate inside paced bursts, not across the pauses between them", () => {
		// two bursts at 120 Hz with a 300 ms rest between them
		const at: number[] = []
		for (let k = 0; k < 10; k++) at.push(k * (1000 / 120))
		for (let k = 0; k < 10; k++) at.push(375 + k * (1000 / 120))
		expect(inputRate(at)).toBeCloseTo(120, 6)
		expect(inputRate([5])).toBeNull()
		expect(inputRate([])).toBeNull()
	})

	it("passes a pan within 10 % and a dead zone per stroke of what was asked, and states the arithmetic", () => {
		const pan = expectedPan("drag-3-spans", 1000)
		expect(pan).toEqual({
			px: 3000,
			strokes: 4,
			what: "4 strokes × 0.75 × 1000 px",
		})
		// tolerance: 10 % × 3000 = 300 px, + 4 × DRAG_THRESHOLD_PX
		const tolerance = 300 + 4 * DRAG_THRESHOLD_PX
		const ok = panCheck(3000, 4, 3000 - tolerance, pan?.what ?? "")
		expect(ok.ok).toBe(true)
		expect(ok.tolerancePx).toBe(tolerance)
		expect(ok.arithmetic).toContain(
			`10 % × 3000 = 300 px + 4 stroke(s) × ${DRAG_THRESHOLD_PX} px dead zone = ${tolerance} px`,
		)
		const missed = panCheck(3000, 4, 3000 - tolerance - 1, pan?.what ?? "")
		expect(missed.ok).toBe(false)
		expect(missed.arithmetic).toContain("the pan did not happen")
		expect(expectedPan("drag-inside-zoomed", 1000)?.px).toBeCloseTo(500, 6)
		expect(expectedPan("pinch", 1000)).toBeNull()
		expect(expectedPan("retune-100", 1000)).toBeNull()
	})
})

describe("the harness's own HTTP in target mode", () => {
	/** A recording fetch: every request the harness sends, by method and path. */
	function recording(): { calls: string[]; fetchImpl: typeof fetch } {
		const calls: string[] = []
		const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString()
			calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`)
			return Promise.resolve(
				new Response(JSON.stringify([{ sourceId: "rtl-0" }]), {
					headers: { "content-type": "application/json" },
				}),
			)
		}) as typeof fetch
		return { calls, fetchImpl }
	}

	it("reads with GET and refuses every write before anything is sent", async () => {
		const { calls, fetchImpl } = recording()
		const http = harnessHttp("http://127.0.0.1:1", "target", fetchImpl)
		expect(http.mode).toBe("target")
		await expect(http.get("/api/tuner")).resolves.toEqual([
			{ sourceId: "rtl-0" },
		])
		await expect(
			http.write("POST", "/api/tuner/rtl-0/frequency", { hz: 1 }),
		).rejects.toBeInstanceOf(TargetWriteRefused)
		await expect(
			http.write("PATCH", "/api/live-audio/config", { offsetHz: 0 }),
		).rejects.toBeInstanceOf(TargetWriteRefused)
		expect(calls).toEqual(["GET /api/tuner"])
	})

	it("in mock mode the same writes go", async () => {
		const { calls, fetchImpl } = recording()
		const http = harnessHttp("http://127.0.0.1:1/", "mock", fetchImpl)
		await http.write("POST", "/api/tuner/rtl-0/frequency", { hz: 1 })
		expect(calls).toEqual(["POST /api/tuner/rtl-0/frequency"])
	})
})

describe("the scenario table", () => {
	const base = (over: Partial<ScenarioResult>): ScenarioResult => ({
		scenario: "pinch",
		retuneMs: null,
		frameLagMs: 0,
		centreErrorShare: 0,
		ok: true,
		skipped: null,
		error: null,
		metrics: { tuneToFrameMsP50: 312.5, panTravelPx: 0 },
		inputEvents: 122,
		inputRateHz: 119.6,
		loadAvgStart: [4.2, 3, 2],
		loadAvgEnd: [4.4, 3, 2],
		panCheck: null,
		pageWrites: {},
		blockedWrites: [],
		...over,
	})

	it("says what was skipped, and gives the input rate and load beside the metrics", () => {
		const table = scenarioTable([
			base({}),
			base({
				scenario: "external-retune-mid-drag",
				skipped: "unsupported in target mode",
				metrics: null,
			}),
		])
		expect(table[0]).toContain("| inputHz | load1 | pan")
		expect(table[1]).toMatch(/^pinch \| – \| /)
		expect(table[1]).toContain("| 119.6 | 4.2 | –")
		expect(table[2]).toBe(
			"external-retune-mid-drag | – | SKIPPED: unsupported in target mode",
		)
	})
})

describe("target mode's write guard", () => {
	const allowed = (method: string, url: string, body: string | null) =>
		targetWriteVerdict(method, url, body, "rtl-0").allowed

	it("lets reads and the page's two tune commands through, with their exact bodies", () => {
		expect(allowed("GET", "/api/tuner", null)).toBe(true)
		expect(allowed("HEAD", "/health", null)).toBe(true)
		expect(
			allowed("POST", "/api/tuner/rtl-0/frequency", '{"hz":161500000}'),
		).toBe(true)
		expect(
			allowed(
				"PATCH",
				"http://127.0.0.1:1/api/live-audio/config",
				'{"offsetHz":-12500}',
			),
		).toBe(true)
	})

	it("blocks every other write: other keys, other routes, other tuners, a query, before the pin", () => {
		for (const [method, url, body] of [
			// a live-audio change that is no tune (the Listen controls, Settings)
			["PATCH", "/api/live-audio/config", '{"bandwidth":25000}'],
			["PATCH", "/api/live-audio/config", '{"offsetHz":0,"squelch":-40}'],
			["PATCH", "/api/live-audio/config", '{"squelchMode":"open"}'],
			["PATCH", "/api/live-audio/config", "not json"],
			["POST", "/api/live-audio/start", null],
			// a tuner change that is no frequency
			["POST", "/api/tuner/rtl-0/gain", '{"gain":496}'],
			["POST", "/api/tuner/rtl-0/frequency", '{"hz":1,"sampleRate":2400000}'],
			["POST", "/api/tuner/rtl-0/frequency", '{"hz":"161500000"}'],
			["POST", "/api/tuner/rtl-0/frequency?force=1", '{"hz":1}'],
			// another tuner
			["POST", "/api/tuner/rtl-1/frequency", '{"hz":1}'],
			// the scanner, settings, recordings
			["POST", "/api/scanner/jobs", "{}"],
			["PUT", "/api/tuner-band-gain", "{}"],
			["DELETE", "/api/recordings/x", null],
		] as const)
			expect(allowed(method, url, body), `${method} ${url} ${body}`).toBe(false)
		expect(
			targetWriteVerdict(
				"POST",
				"/api/tuner/rtl-0/frequency",
				'{"hz":1}',
				null,
			),
		).toEqual({
			allowed: false,
			why: "a tune before the run pinned its tuner",
		})
	})

	it("aborts a blocked write before it leaves and keeps it for the scenario; the tune commands go on", async () => {
		const guard = new TargetWriteGuard()
		const done: string[] = []
		const route = (method: string, url: string, body: string | null) =>
			({
				request: () => ({
					method: () => method,
					url: () => url,
					postData: () => body,
				}),
				continue: async () => {
					done.push(`continue ${method} ${new URL(url).pathname}`)
				},
				abort: async (code?: string) => {
					done.push(`abort ${method} ${new URL(url).pathname} ${code ?? ""}`)
				},
			}) as unknown as Route
		const origin = "http://127.0.0.1:5"
		// before the pin, even a tune is blocked
		await guard.handle(
			route("POST", `${origin}/api/tuner/rtl-0/frequency`, '{"hz":1}'),
		)
		guard.pin("rtl-0")
		await guard.handle(route("GET", `${origin}/api/tuner`, null))
		await guard.handle(
			route("POST", `${origin}/api/tuner/rtl-0/frequency`, '{"hz":2}'),
		)
		await guard.handle(
			route("PATCH", `${origin}/api/live-audio/config`, '{"bandwidth":25000}'),
		)
		expect(done).toEqual([
			"abort POST /api/tuner/rtl-0/frequency blockedbyclient",
			"continue GET /api/tuner",
			"continue POST /api/tuner/rtl-0/frequency",
			"abort PATCH /api/live-audio/config blockedbyclient",
		])
		expect(guard.take()).toEqual([
			{
				method: "POST",
				path: "/api/tuner/rtl-0/frequency",
				label: "retune:1",
				why: "a tune before the run pinned its tuner",
			},
			{
				method: "PATCH",
				path: "/api/live-audio/config",
				label: "audio:bandwidth",
				why: "a live-audio change other than offsetHz (bandwidth)",
			},
		])
		expect(guard.take()).toEqual([])
	})

	it("labels a write as classifyWrite does (the harness's copy for Node)", () => {
		for (const [method, url, body] of [
			["POST", "/api/tuner/rtl-0/frequency", '{"hz":161500000.4}'],
			["POST", "/api/tuner/rtl-0/frequency", '{"hz":"x"}'],
			["POST", "/api/tuner/rtl-0/frequency", "not json"],
			["POST", "/api/tuner/rtl-0/gain", "{}"],
			["PATCH", "/api/live-audio/config", '{"offsetHz":-12500.6}'],
			["PATCH", "/api/live-audio/config", '{"bandwidth":1,"squelch":2}'],
			["PATCH", "/api/live-audio/config", "[1]"],
			["PATCH", "/api/live-audio/config", "null"],
			["PATCH", "/api/live-audio/config", '{"tunedHz":161512500}'],
			["POST", "/api/scanner/jobs", "{}"],
			["POST", "/api/anything", '{"tunedHz":"x"}'],
			["GET", "/api/tuner/rtl-0/frequency", null],
			["DELETE", "/health", null],
		] as const)
			expect(writeLabel(method, url, body), `${method} ${url} ${body}`).toBe(
				classifyWrite(method, url, body),
			)
	})

	it("counts a page write under classifyWrite's label", () => {
		expect(
			writeKey("POST", "/api/tuner/rtl-0/frequency", '{"hz":161500000}'),
		).toBe("retune:161500000")
		expect(
			writeKey("PATCH", "/api/live-audio/config", '{"offsetHz":-12500}'),
		).toBe("offset:-12500")
		expect(writeKey("POST", "/api/scanner/jobs", "{}")).toBe(
			"POST /api/scanner/jobs",
		)
	})
})

describe("target mode's receiver-owner check and live-audio snapshot", () => {
	const httpAnswering = (answers: Record<string, unknown>) =>
		harnessHttp("http://127.0.0.1:1", "target", ((
			input: string | URL | Request,
		) => {
			const path = new URL(typeof input === "string" ? input : input.toString())
				.pathname
			const answer = answers[path]
			return Promise.resolve(
				answer === undefined
					? new Response("{}", { status: 404 })
					: new Response(JSON.stringify(answer), {
							headers: { "content-type": "application/json" },
						}),
			)
		}) as typeof fetch)
	const job = (over: Record<string, unknown>) => ({
		id: "j1",
		state: "running",
		passive: false,
		spec: { kind: "discover", mode: "sweep" },
		...over,
	})

	it("names a live sweep, a paused one or an identify hunt; the passive job and ended ones are no owner", async () => {
		const owner = (jobs: unknown[]) =>
			receiverOwner(httpAnswering({ "/api/scanner/jobs": jobs }))
		await expect(owner([job({})])).resolves.toBe("a sweep job (j1, running)")
		await expect(owner([job({ state: "paused" })])).resolves.toBe(
			"a sweep job (j1, paused)",
		)
		await expect(
			owner([job({ spec: { kind: "identify", mode: "in-window" } })]),
		).resolves.toBe("a identify job (j1, running)")
		await expect(
			owner([
				job({
					id: "passive-rtl-0",
					passive: true,
					spec: { mode: "in-window" },
				}),
				job({ state: "completed" }),
				job({ state: "cancelled" }),
			]),
		).resolves.toBeNull()
		// no scanner on the core: none
		await expect(receiverOwner(httpAnswering({}))).resolves.toBeNull()
		// an answer it cannot read: it does not guess
		await expect(owner({} as unknown as unknown[])).rejects.toThrow(
			/cannot tell/,
		)
	})

	it("snapshots live audio without the offset and names what changed", async () => {
		const status = (config: Record<string, unknown>) =>
			httpAnswering({
				"/api/live-audio/status": { sourceId: "rtl-0", running: true, config },
			})
		const a = await liveAudioSnapshot(
			status({
				modulation: "nfm",
				bandwidth: 12_500,
				squelch: 0,
				offsetHz: 100,
			}),
		)
		const b = await liveAudioSnapshot(
			status({
				modulation: "nfm",
				bandwidth: 25_000,
				squelch: 0,
				offsetHz: -300,
			}),
		)
		expect(a).not.toHaveProperty("offsetHz")
		expect(snapshotMismatch(a, a)).toEqual([])
		expect(snapshotMismatch(a, b)).toEqual(["bandwidth"])
		expect(snapshotMismatch(a, null)).toEqual(["(unreadable)"])
		expect(
			startTuningLine(
				{
					sourceId: "rtl-0",
					centreHz: 446_100_000,
					sampleRateHz: 1_024_000,
					tunedHz: 446_006_250,
					gain: null,
					gainMode: null,
				},
				{ ...a, squelchMode: "auto", listenMode: "auto" },
				-93_750,
			),
		).toBe(
			"Start tuning: source rtl-0, centre 446100000 Hz, rate 1024000 Hz, tuned 446006250 Hz (offset -93750 Hz); live audio nfm, bandwidth 12500 Hz, squelch auto 0, listen auto, running true",
		)
		expect(
			startTuningLine(
				{
					sourceId: "rtl-0",
					centreHz: 446_100_000,
					sampleRateHz: 1_024_000,
					tunedHz: 446_006_250,
					gain: 496,
					gainMode: "manual",
				},
				null,
				null,
			),
		).toBe(
			"Start tuning: source rtl-0, centre 446100000 Hz, rate 1024000 Hz, tuned 446006250 Hz, gain manual 49.6 dB; live audio unreadable",
		)
	})
})

describe("target mode: the receiver settings the restore checks and never writes", () => {
	const start = {
		sourceId: "rtl-0",
		centreHz: 446_100_000,
		sampleRateHz: 1_024_000,
		tunedHz: 446_006_250,
		gain: 496,
		gainMode: "manual",
	}

	it("finds none when the rate and the gain are as they were", () => {
		expect(receiverMismatch(start, { ...start, centreHz: 1 })).toEqual([])
	})

	it("reports a changed rate, gain or gain mode with both values", () => {
		expect(
			receiverMismatch(start, {
				...start,
				sampleRateHz: 2_048_000,
				gain: 280,
				gainMode: "agc",
			}),
		).toEqual([
			{ field: "sampleRateHz", start: 1_024_000, end: 2_048_000 },
			{ field: "gain", start: 496, end: 280 },
			{ field: "gainMode", start: "manual", end: "agc" },
		])
		// a gain the end no longer reads is a difference too
		expect(receiverMismatch(start, { ...start, gain: null })).toEqual([
			{ field: "gain", start: 496, end: null },
		])
	})
})

describe("target mode: the dev server's proxy filter verdicts", () => {
	it("passes the two tune commands and refuses, records and labels every other write", () => {
		const guard = new TargetWriteGuard()
		guard.pin("rtl-0")
		expect(guard.proxyRequest("GET", "/api/tuner", null)).toBe(true)
		expect(
			guard.proxyRequest(
				"POST",
				"/api/tuner/rtl-0/frequency",
				JSON.stringify({ hz: 446_000_000 }),
			),
		).toBe(true)
		expect(
			guard.proxyRequest(
				"PATCH",
				"/api/live-audio/config",
				JSON.stringify({ offsetHz: -1000 }),
			),
		).toBe(true)
		expect(guard.take()).toEqual([])
		expect(
			guard.proxyRequest(
				"POST",
				"/api/tuner/rtl-1/frequency",
				JSON.stringify({ hz: 1 }),
			),
		).toBe(false)
		expect(
			guard.proxyRequest(
				"PATCH",
				"/api/live-audio/config",
				JSON.stringify({ offsetHz: 0, squelch: 3 }),
			),
		).toBe(false)
		expect(
			guard.proxyRequest("PUT", "/api/tuner-band-gain", JSON.stringify({})),
		).toBe(false)
		expect(guard.proxyRequest("DELETE", "/api/recordings/1", null)).toBe(false)
		expect(
			guard.proxyRequest("POST", "/api/tuner/rtl-0/frequency", null, true),
		).toBe(false)
		const blocked = guard.take()
		expect(blocked.map(b => `${b.method} ${b.path}`)).toEqual([
			"POST /api/tuner/rtl-1/frequency",
			"PATCH /api/live-audio/config",
			"PUT /api/tuner-band-gain",
			"DELETE /api/recordings/1",
			"POST /api/tuner/rtl-0/frequency",
		])
		for (const b of blocked) expect(b.why).toMatch(/^dev server: /)
		expect(blocked[4]?.why).toBe(
			"dev server: a body over the proxy filter's limit",
		)
	})
})

describe("target mode: the page's /ws messages", () => {
	const allowed = [
		// web/src/spectrum/socket.ts, as the spectrum worker sends them
		subscribeMessage({ sourceId: "rtl0" }),
		subscribeMessage({
			sourceId: "rtl0",
			hz: 30,
			bins: 2048,
			backfillMs: 4000,
		}),
		UNSUBSCRIBE_MESSAGE,
		// web/src/data/events-client.ts
		JSON.stringify({ type: "subscribe", channels: ["decoders", "tuner"] }),
		JSON.stringify({
			type: "subscribe",
			channels: ["spectrum"],
			options: { spectrum: { sourceId: "rtl0" } },
		}),
		JSON.stringify({ type: "unsubscribe", channels: ["tuner"] }),
		JSON.stringify({
			type: "activity:subscribe",
			id: "feed-1",
			query: { limit: 50 },
		}),
		JSON.stringify({
			type: "activity:subscribe",
			id: "feed-1",
			query: {},
			cursor: "c-42",
		}),
		JSON.stringify({ type: "activity:unsubscribe", id: "feed-1" }),
	]

	it("lets the subscriptions the page sends through", () => {
		for (const message of allowed)
			expect(targetSocketVerdict(message), message).toMatchObject({
				allowed: true,
				why: null,
			})
	})

	it("refuses anything else: other types, odd shapes, binary and non-JSON frames", () => {
		const refused: [string | Buffer, RegExp][] = [
			[
				JSON.stringify({ type: "tune", hz: 100e6 }),
				/tune is not a subscription/,
			],
			[JSON.stringify({ type: "ping" }), /ping is not a subscription/],
			[JSON.stringify({ channels: ["spectrum"] }), /no message type/],
			[JSON.stringify({ type: "subscribe" }), /unexpected subscribe shape/],
			[
				JSON.stringify({ type: "subscribe", channels: [] }),
				/unexpected subscribe shape/,
			],
			[
				JSON.stringify({ type: "subscribe", channels: ["tuner"], hz: 1 }),
				/unexpected subscribe shape/,
			],
			[
				JSON.stringify({ type: "subscribe", channels: [1] }),
				/unexpected subscribe shape/,
			],
			[
				JSON.stringify({
					type: "unsubscribe",
					channels: ["tuner"],
					options: {},
				}),
				/unexpected unsubscribe shape/,
			],
			[
				JSON.stringify({ type: "activity:subscribe", query: {} }),
				/unexpected activity:subscribe shape/,
			],
			[
				JSON.stringify({ type: "activity:unsubscribe", id: 3 }),
				/unexpected activity:unsubscribe shape/,
			],
			[JSON.stringify(["subscribe"]), /not a JSON object/],
			["null", /not a JSON object/],
			["subscribe", /not JSON/],
			[Buffer.from([1, 2, 3]), /binary frame/],
		]
		for (const [message, why] of refused) {
			const verdict = targetSocketVerdict(message)
			expect(verdict.allowed, String(message)).toBe(false)
			expect(verdict.why, String(message)).toMatch(why)
		}
	})

	it("the guard passes the allowed ones and records the rest as blocked writes", () => {
		const guard = new TargetWriteGuard()
		guard.socketOpened()
		expect(guard.routedSockets).toBe(1)
		expect(guard.socketMessage("/ws", UNSUBSCRIBE_MESSAGE)).toBe(true)
		expect(
			guard.socketMessage("/ws", JSON.stringify({ type: "tune", hz: 1 })),
		).toBe(false)
		expect(guard.socketMessage("/ws", Buffer.from([0]))).toBe(false)
		expect(guard.take()).toEqual([
			{
				method: "WS",
				path: "/ws",
				label: "WS tune",
				why: "message type tune is not a subscription",
			},
			{ method: "WS", path: "/ws", label: "WS message", why: "binary frame" },
		])
		expect(guard.take()).toEqual([])
	})
})
