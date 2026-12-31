/**
 * The scanner's transmission ids: a gate-passed observation claims at its start and ends with its
 * close; a max-duration rollover successor continues its predecessor's id; a file begun while the
 * observation's transmission is open carries it, one begun after does not (counted); the kept
 * event names the file's transmissions and own start. Without a registry nothing carries one.
 */
import { rm } from "node:fs/promises"
import { expect, it } from "vitest"
import type { LiveObservation } from "../../../../src/core/scanner/job-runner.js"
import {
	txEndReasonOf,
	type ScannerRecordingKept,
	type ScannerIqCapture,
} from "../../../../src/core/scanner/scanner-service.js"
import type {
	AnalogCommitExtra,
	AnalogInput,
} from "../../../../src/core/scanner/store/analog-operations.js"
import type {
	DiscoveryStore,
	RecordingCommitPlan,
} from "../../../../src/core/scanner/store/discovery-store.js"
import type {
	PipelineEvent,
	TrackSnapshot,
} from "../../../../src/core/spectrum/types.js"
import {
	TransmissionRegistry,
	TX_MATCH_HALF_MAX,
	TX_ROLLOVER_HOLD_MS,
} from "../../../../src/core/transmissions/index.js"
import { wireRecordingLinks } from "../../../../src/core/activity/recording-links.js"
import { startActivityRuntime } from "../../../../src/core/activity/runtime.js"
import { logger } from "../activity/storage/helpers.js"
import { makeObs, makeTrack } from "../../../mocks/scanner/observations.js"
import { CENTRE, serviceHarness } from "../../../mocks/scanner/service-fakes.js"

type TrackEvent = Extract<
	PipelineEvent,
	{ kind: "track-open" | "track-update" | "track-close" }
>

interface Internal {
	store: DiscoveryStore
	deps: { iqCapture?: ScannerIqCapture }
	live: Map<string, LiveObservation>
	rolloverTxSizes(): { rolloverTx: number; rolloverOf: number }
	onTrack(sourceId: string, ev: TrackEvent): void
	withTx(input: AnalogInput): AnalogInput
	emitRecordingKept(plan: RecordingCommitPlan, extra?: AnalogCommitExtra): void
}

const HZ = CENTRE + 25_000

function passed(id: string, centreHz = HZ, obwHz?: number): TrackSnapshot {
	const track = makeTrack({
		id,
		centreHz,
		startedAt: 0,
		...(obwHz !== undefined ? { obwHz } : {}),
	})
	track.sourceId = "rtl"
	track.gate = "passed"
	return track
}

async function setup(
	registry: TransmissionRegistry | null,
	now?: () => number,
) {
	const h = serviceHarness({
		...(registry ? { transmissions: registry } : {}),
		...(now ? { now } : {}),
	})
	await h.service.start()
	await h.service.createJob({
		sourceId: "rtl",
		mode: "in-window",
		ranges: [{ startHz: CENTRE - 50_000, endHz: CENTRE + 50_000 }],
		protocols: ["analog-fm"],
	})
	const internal = h.service as unknown as Internal
	return {
		h,
		internal,
		done: async () => {
			await h.service.stop()
			await rm(h.dir, { recursive: true, force: true })
		},
	}
}

function observationOf(internal: Internal, trackId: string): string {
	const live = internal.live.get(trackId)
	if (!live) throw new Error("no live observation")
	return live.observationId
}

it("an observation claims at its start, its activity carries the id and its close ends it", async () => {
	const registry = new TransmissionRegistry()
	const { h, internal, done } = await setup(registry)
	const activity: { observationId: string; txId?: string; active: boolean }[] =
		[]
	h.service.on("activity", (a: (typeof activity)[number]) => activity.push(a))
	try {
		const track = passed("a")
		internal.onTrack("rtl", { kind: "track-open", track })
		const obs = observationOf(internal, track.trackId)
		const txId = registry.openTxOf(`obs:${obs}`)
		expect(txId).not.toBeNull()
		// a file begun now carries it
		expect(internal.withTx({ observationId: obs } as AnalogInput).txId).toBe(
			txId,
		)
		internal.onTrack("rtl", { kind: "track-close", track, endReason: "quiet" })
		const v = registry.get(txId!)!
		expect(v.close).toBe("ended")
		expect(v.complete).toBe(true)
		expect(activity.map(a => [a.active, a.txId])).toEqual([
			[true, txId],
			[false, txId],
		])
		// a file begun after the close carries none, counted
		expect(
			internal.withTx({ observationId: obs } as AnalogInput),
		).not.toHaveProperty("txId")
		expect(registry.stats().fileNoTx).toBe(1)
	} finally {
		await done()
	}
})

it("a max-duration rollover successor continues its predecessor's id", async () => {
	const registry = new TransmissionRegistry()
	const { internal, done } = await setup(registry)
	try {
		const first = passed("r1")
		internal.onTrack("rtl", { kind: "track-open", track: first })
		const txId = registry.openTxOf(
			`obs:${observationOf(internal, first.trackId)}`,
		)
		internal.onTrack("rtl", {
			kind: "track-close",
			track: first,
			endReason: "max-duration",
		})
		expect(registry.get(txId!)!.state).toBe("hang")
		const next = passed("r2")
		internal.onTrack("rtl", {
			kind: "track-open",
			track: next,
			rolloverFrom: first.trackId,
		})
		const nextObs = observationOf(internal, next.trackId)
		expect(registry.openTxOf(`obs:${nextObs}`)).toBe(txId)
		internal.onTrack("rtl", {
			kind: "track-close",
			track: next,
			endReason: "quiet",
		})
		expect(registry.get(txId!)!.close).toBe("ended")
		// a new over on the channel afterwards is a new transmission
		const third = passed("r3")
		internal.onTrack("rtl", { kind: "track-open", track: third })
		expect(
			registry.openTxOf(`obs:${observationOf(internal, third.trackId)}`),
		).not.toBe(txId)
	} finally {
		await done()
	}
})

it("two simultaneous tracks 12.5 kHz apart get distinct ids", async () => {
	const registry = new TransmissionRegistry()
	const { internal, done } = await setup(registry)
	try {
		const a = passed("p1", HZ)
		const b = passed("p2", HZ + 12_500)
		internal.onTrack("rtl", { kind: "track-open", track: a })
		internal.onTrack("rtl", { kind: "track-open", track: b })
		const ta = registry.openTxOf(`obs:${observationOf(internal, a.trackId)}`)
		const tb = registry.openTxOf(`obs:${observationOf(internal, b.trackId)}`)
		expect(ta).not.toBeNull()
		expect(tb).not.toBeNull()
		expect(ta).not.toBe(tb)
	} finally {
		await done()
	}
})

function recordingPlan(): RecordingCommitPlan {
	return {
		metadata: {
			alias: "d_1~analog-1.wav",
			discoveryId: "d_1",
			observationId: "o_1",
			binding: { sourceId: "rtl", targetHz: HZ },
			expectedOutput: { outputFrames: 8000, sampleRateHz: 8000 },
		},
		observation: { startedAt: "2026-10-12T00:00:00.000Z", centerHz: HZ },
		discovery: { id: "d_1", frequencyHz: HZ },
	} as unknown as RecordingCommitPlan
}

function pageAt(at: number) {
	return {
		protocol: "pocsag" as const,
		identity: { kind: "pocsag-capcode" as const, value: "123456" },
		metadata: {},
		origin: "probe" as const,
		crcClean: true,
		epoch: 1,
		at,
	}
}

it("the kept event names the file's transmissions and own start, and indexes the file", async () => {
	const registry = new TransmissionRegistry()
	const { h, internal, done } = await setup(registry)
	const kept: ScannerRecordingKept[] = []
	h.service.on("recording-kept", (k: ScannerRecordingKept) => kept.push(k))
	try {
		const track = passed("k")
		internal.onTrack("rtl", { kind: "track-open", track })
		const txId = registry.openTxOf(
			`obs:${observationOf(internal, track.trackId)}`,
		)!
		const plan = recordingPlan()
		internal.emitRecordingKept(plan, {
			txIds: [txId],
			startedAt: "2026-10-12T00:00:01.000Z",
		})
		expect(kept[0]).toMatchObject({
			txId,
			startedAt: "2026-10-12T00:00:01.000Z",
		})
		expect(kept[0]).not.toHaveProperty("moreTxIds")
		expect(registry.get(txId)!.aliases.rec).toEqual([
			"rec:scan:d_1~analog-1.wav",
		])
		// without extra (an older adapter): no transmission members
		internal.emitRecordingKept(plan)
		expect(kept[1]).not.toHaveProperty("txId")
		expect(kept[1]).not.toHaveProperty("startedAt")
		expect(kept[1]?.content).toBe("unknown")

		// A page names only its own part and never overrides a spoken reply.
		const startedAt = "2026-10-12T00:00:01.000Z"
		const at = Date.parse(startedAt)
		const page = pageAt(at + 500)
		plan.observation.sampleRange = { stream: 1, epoch: 1, start: 0 }
		for (const decode of [
			page,
			{ ...page, epoch: 2 },
			{ ...page, crcClean: false },
			{ ...page, at: at - 1 },
			{ ...page, at: at + 1001 },
		]) {
			plan.observation.decode = [decode]
			internal.emitRecordingKept(plan, {
				txIds: [],
				startedAt,
				signal: { startedAt, durationMs: 1000 },
				content: "speech",
			})
			expect(kept.at(-1)?.content).toBe(decode === page ? "unknown" : "speech")
		}
		plan.observation.decode = [page]
		for (const possibleSpeech of [true, false]) {
			internal.emitRecordingKept(plan, {
				txIds: [],
				startedAt,
				signal: { startedAt, durationMs: 1000 },
				content: "unknown",
				possibleSpeech,
			})
			expect(kept.at(-1)?.content).toBe(possibleSpeech ? "unknown" : "pocsag")
		}
	} finally {
		await done()
	}
})

it("a replay after commit names only the matching part without possible speech", async () => {
	const { h, internal, done } = await setup(null)
	const runtime = await startActivityRuntime({
		enabled: true,
		stateDir: h.dir,
		logger,
		execution: "inline",
		queryExecution: "inline",
		limits: { batchWindowMs: 0 },
		setPublisher: () => undefined,
	})
	const links = wireRecordingLinks({
		links: runtime.recordingLinks!(),
		scanner: h.service,
		logger,
	})
	try {
		const plan = recordingPlan()
		const at = Date.parse(plan.observation.startedAt)
		const id = plan.metadata.observationId
		const { discoveryId } = internal.store.ingest(
			makeObs({
				id,
				centreHz: HZ,
				sourceId: "rtl",
				startedAt: at,
				durationMs: 2000,
				gate: "passed",
			}),
		)
		expect(discoveryId).toBeTruthy()
		plan.observation.sampleRange = { stream: 1, epoch: 1, start: 0 }
		const start = at * 2048
		const keys: string[] = []
		for (const [part, offset, possibleSpeech, content] of [
			[1, 0, false, "unknown"],
			[2, 1000, false, "unknown"],
			[3, 0, true, "unknown"],
			[4, 0, true, "speech"],
		] as const) {
			const startedAt = new Date(at + offset).toISOString()
			const alias = `d_1~analog-6f0a2c1e-1111-4222-8333-44445555666${part}.wav`
			keys.push("scan:" + alias)
			expect(internal.store.attachRecordings(id, [alias], "linked")).toBe(true)
			internal.emitRecordingKept(
				{ ...plan, metadata: { ...plan.metadata, alias } },
				{
					txIds: [],
					startedAt,
					signal: { startedAt, durationMs: 1000 },
					signalSamples: {
						start: start + offset * 2048,
						end: start + (offset + 1000) * 2048,
					},
					possibleSpeech,
					content,
				},
			)
		}
		const rows = async () =>
			(await runtime.service.search({ query: { hasRecording: true } })).items
		await expect.poll(async () => (await rows()).length).toBe(4)
		expect((await rows()).every(row => row.category === "voice")).toBe(true)
		const key = keys[0]!
		const eventId = links.activityEventId(key)!
		// The capture finishes inside part one even when all of its IQ preceded it.
		const replay = (from: number, durationMs: number, finish: number) => {
			const capture = {
				captureId: "cap",
				sourceId: "rtl",
				epoch: 1,
				observationId: id,
				rfHz: HZ,
			}
			internal.deps.iqCapture = {
				view: () => ({
					...capture,
					tuningTrust: "commanded",
					capturedAtMs: at + finish,
					durationMs,
					gapSamples: 0,
					sampleRange: {
						start: start + from * 2048,
						end: start + (from + durationMs) * 2048,
					},
				}),
			} as unknown as ScannerIqCapture
			h.service.applyReplayResult({
				...capture,
				decoded: { protocol: "pocsag", identity: pageAt(at).identity },
				trials: [],
			})
			delete internal.deps.iqCapture
		}
		const names: string[] = []
		h.service.on("recording-named", (alias: string) => names.push(alias))
		replay(-1500, 750, 500)
		replay(-500, 1400, 900)
		replay(750, 500, 1250)
		expect(names).toEqual([])
		// All three are still discovery evidence. A later, unambiguous replay can
		// never make an earlier ambiguous replay name another part.
		expect(
			internal.store.observations(discoveryId!, null, 1).items[0]?.decode,
		).toHaveLength(3)
		replay(0, 800, 800)
		expect(names).toEqual([key.slice(5)])
		await expect
			.poll(() => links.recordingMeasurements(key)?.content)
			.toBe("pocsag")
		expect(links.activityEventId(key)).toBe(eventId)
		expect(await runtime.service.detail(eventId)).toMatchObject({
			payload: { content: "pocsag" },
		})
		const page = await rows()
		expect(page).toHaveLength(4)
		expect(page.filter(r => r.category !== "voice")).toMatchObject([
			{ eventId, category: "paging", title: "POCSAG" },
		])
		expect(
			keys.slice(1).map(k => links.recordingMeasurements(k)?.content),
		).toEqual(["unknown", "unknown", "speech"])
	} finally {
		links.close()
		await runtime.close()
		await done()
	}
})

it("a page parsed 50 ms after the signal ends cannot name the file", async () => {
	const { h, internal, done } = await setup(null)
	const kept: ScannerRecordingKept[] = []
	h.service.on("recording-kept", (k: ScannerRecordingKept) => kept.push(k))
	try {
		const startedAt = "2026-10-12T00:00:01.000Z"
		const plan = recordingPlan()
		plan.observation.sampleRange = { stream: 1, epoch: 1, start: 0 }
		plan.observation.decode = [pageAt(Date.parse(startedAt) + 1050)]
		internal.emitRecordingKept(plan, {
			txIds: [],
			startedAt,
			signal: { startedAt, durationMs: 1000 },
		})
		expect(kept[0]?.content).toBe("unknown")
	} finally {
		await done()
	}
})

it("without a registry nothing carries a txId", async () => {
	const { h, internal, done } = await setup(null)
	const activity: { txId?: string }[] = []
	h.service.on("activity", (a: { txId?: string }) => activity.push(a))
	try {
		const track = passed("n")
		internal.onTrack("rtl", { kind: "track-open", track })
		const obs = observationOf(internal, track.trackId)
		expect(
			internal.withTx({ observationId: obs } as AnalogInput),
		).not.toHaveProperty("txId")
		internal.onTrack("rtl", { kind: "track-close", track, endReason: "quiet" })
		expect(activity.length).toBeGreaterThan(0)
		for (const a of activity) expect(a).not.toHaveProperty("txId")
	} finally {
		await done()
	}
})

it("a throwing registry claim never reaches the track handler: the observation goes out without an id", async () => {
	class ThrowingRegistry extends TransmissionRegistry {
		override claim(): never {
			throw new RangeError("invalid time")
		}
	}
	const { h, internal, done } = await setup(new ThrowingRegistry())
	const activity: { observationId: string; txId?: string; active: boolean }[] =
		[]
	h.service.on("activity", (a: (typeof activity)[number]) => activity.push(a))
	try {
		const track = passed("t")
		expect(() => {
			internal.onTrack("rtl", { kind: "track-open", track })
		}).not.toThrow()
		const obs = observationOf(internal, track.trackId)
		internal.onTrack("rtl", { kind: "track-close", track, endReason: "quiet" })
		expect(activity.map(a => a.active)).toEqual([true, false])
		for (const a of activity) {
			expect(a.observationId).toBe(obs)
			expect(a).not.toHaveProperty("txId")
		}
	} finally {
		await done()
	}
})

it("a gap end is a lost source, never a complete over", async () => {
	expect(txEndReasonOf("gap")).toBe("source-lost")
	expect(txEndReasonOf("quiet")).toBe("ended")
	expect(txEndReasonOf(undefined)).toBe("ended")
	expect(txEndReasonOf("job-end")).toBe("stopped")
	const registry = new TransmissionRegistry()
	const { internal, done } = await setup(registry)
	try {
		const track = passed("g")
		internal.onTrack("rtl", { kind: "track-open", track })
		const txId = registry.openTxOf(
			`obs:${observationOf(internal, track.trackId)}`,
		)!
		internal.onTrack("rtl", { kind: "track-close", track, endReason: "gap" })
		const v = registry.get(txId)!
		expect(v.close).toBe("source-lost")
		expect(v.complete).toBe(false)
	} finally {
		await done()
	}
})

it("rollover links are kept only with a port and expire unconsumed after the hold", async () => {
	// without a port nothing is remembered
	const bare = await setup(null)
	try {
		bare.internal.onTrack("rtl", {
			kind: "track-open",
			track: passed("np2"),
			rolloverFrom: "t-np1",
		})
		expect(bare.internal.rolloverTxSizes()).toEqual({
			rolloverTx: 0,
			rolloverOf: 0,
		})
	} finally {
		await bare.done()
	}
	let clock = 1_000_000
	const registry = new TransmissionRegistry({ now: () => clock })
	const { internal, done } = await setup(registry, () => clock)
	try {
		const first = passed("x1")
		internal.onTrack("rtl", { kind: "track-open", track: first })
		const txId = registry.openTxOf(
			`obs:${observationOf(internal, first.trackId)}`,
		)!
		internal.onTrack("rtl", {
			kind: "track-close",
			track: first,
			endReason: "max-duration",
		})
		expect(internal.rolloverTxSizes().rolloverTx).toBe(1)
		// exactly at the bound the link is still read…
		clock += TX_ROLLOVER_HOLD_MS
		internal.onTrack("rtl", { kind: "track-open", track: passed("y") })
		expect(internal.rolloverTxSizes().rolloverTx).toBe(1)
		// …one millisecond past it, it is dropped on the next write or read
		clock += 1
		internal.onTrack("rtl", {
			kind: "track-open",
			track: passed("x2", HZ - 40_000),
			rolloverFrom: first.trackId,
		})
		expect(internal.rolloverTxSizes()).toEqual({
			rolloverTx: 0,
			rolloverOf: 0,
		})
		const x2 = registry.openTxOf(`obs:${observationOf(internal, "t-x2")}`)
		expect(x2).not.toBeNull()
		expect(x2).not.toBe(txId)
	} finally {
		await done()
	}
})

it("two wide tracks just inside the 6.25 kHz bound share an id, at the bound they do not", async () => {
	// Both tracks are 25 kHz wide (half 12.5 kHz), so TX_MATCH_HALF_MAX alone bounds the distance.
	const registry = new TransmissionRegistry()
	const { internal, done } = await setup(registry)
	try {
		const a = passed("e1", HZ, 25_000)
		const inside = passed("e2", HZ + TX_MATCH_HALF_MAX - 1, 25_000)
		const outside = passed("e3", HZ - TX_MATCH_HALF_MAX, 25_000)
		internal.onTrack("rtl", { kind: "track-open", track: a })
		internal.onTrack("rtl", { kind: "track-open", track: inside })
		internal.onTrack("rtl", { kind: "track-open", track: outside })
		const ta = registry.openTxOf(`obs:${observationOf(internal, a.trackId)}`)
		const tIn = registry.openTxOf(
			`obs:${observationOf(internal, inside.trackId)}`,
		)
		const tOut = registry.openTxOf(
			`obs:${observationOf(internal, outside.trackId)}`,
		)
		expect(ta).not.toBeNull()
		expect(tIn).toBe(ta)
		expect(tOut).not.toBeNull()
		expect(tOut).not.toBe(ta)
	} finally {
		await done()
	}
})
