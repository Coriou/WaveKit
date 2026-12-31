/**
 * ScannerService.proveVoice (WidebandAnalogDeps.proveVoice): the service's guards before a voice
 * proof's ingest and the ingest itself (this.ingest with IngestOptions.voiceProof). A weak lone
 * over the store left transient is proved from its recent observation; rule six (a digital class
 * or an accepted decode), encrypted evidence, a job that does not record analog, an unknown or
 * DC-centred tuning, another epoch, a restoring store and a full store whose records hold open
 * analog operations all refuse, creating no record and evicting none (nor counting another
 * transient). A known discovery binds before any observation is looked up (the owner aged out of
 * the recent ones), an owner gone is proved from its newest joined observation, a user-deleted
 * discovery never comes back, and a proof made inside the recorder's close of a retuned
 * observation ingests that close. Synthetic values only.
 */
import { rm } from "node:fs/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
	VoiceProofAnswer,
	VoiceProofRequest,
} from "../../../../src/core/scanner/channel/wideband-analog-recorder.js"
import type { LiveObservation } from "../../../../src/core/scanner/job-runner.js"
import type { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type { EvidenceStore } from "../../../../src/core/scanner/store/evidence-store.js"
import type {
	ObservationEndReason,
	TrackSnapshot,
} from "../../../../src/core/spectrum/types.js"
import {
	PROOF_DELETED_IDS_MAX,
	noteDeletedProofId,
} from "../../../../src/core/scanner/scanner-service.js"
import { makeTrack } from "../../../mocks/scanner/observations.js"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

interface Internals {
	store: DiscoveryStore
	evidence: EvidenceStore
	jobs: Map<string, { counts: { observations: number; transients: number } }>
	recent: LiveObservation[]
	widebandAnalog: { closed(observationId: string, track: TrackSnapshot): void }
	findObservation(observationId: string): LiveObservation | undefined
	onTrack(
		sourceId: string,
		event: {
			kind: "track-open" | "track-close"
			track: TrackSnapshot
			endReason?: ObservationEndReason
		},
	): void
	ingest(
		live: LiveObservation,
		track: TrackSnapshot,
		endReason?: ObservationEndReason,
	): void
	proveVoice(request: VoiceProofRequest): VoiceProofAnswer
}

const CH = 446_006_250
/** The session's tuning: 500 kHz below the channel (far off the DC pedestal). */
const TUNED = CH - 500_000
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c()
})

function setup(record = true) {
	return harnessed(record).internal
}

function harnessed(record = true) {
	const svc = serviceHarness({
		patch: s => {
			s.passive.enabled = false
		},
	})
	cleanups.push(async () => {
		await svc.service.stop()
		await rm(svc.dir, { recursive: true, force: true })
	})
	const internal = svc.service as unknown as Internals
	internal.jobs.set("job-1", {
		spec: { mode: "in-window", record: { analog: record } },
		counts: { observations: 0, transients: 0 },
	} as never)
	return { svc, internal }
}

/** The store's in-memory record of an observation (its close fields). */
function storedObservation(
	internal: Internals,
	id: string,
):
	| { endedAt?: string; endReason?: string; sampleRange: { end?: number } }
	| undefined {
	const index = (
		internal.store as unknown as {
			observationIndex: Map<
				string,
				{ endedAt?: string; endReason?: string; sampleRange: { end?: number } }
			>
		}
	).observationIndex
	return index.get(id)
}

/** A closed weak lone over (under every SNR and duration rule) by `id`, in `recent`. */
function weakOver(
	internal: Internals,
	id = "o",
	centreHz = CH,
	extra: Partial<LiveObservation> = {},
): LiveObservation {
	const track = makeTrack({
		id,
		centreHz,
		startedAt: 0,
		snrDb: 10,
		blocks: 2,
		obwHz: 11_000,
	})
	track.gate = "passed"
	track.channelSnrDb = 10
	const live: LiveObservation = {
		observationId: id,
		sourceId: "src-1",
		trackId: `t-${id}`,
		epoch: 1,
		jobIds: ["job-1"],
		discoveryId: null,
		startedAt: 0,
		classification: { class: "analog-fm", hypotheses: [], tier: "spectral" },
		probeIds: new Set(),
		lastActivityAt: 0,
		lastIngestAt: 0,
		lastTrack: track,
		decoded: false,
		encrypted: false,
		endedAt: 1_000,
		endReason: "quiet",
		...extra,
	}
	internal.ingest(live, track, "quiet")
	internal.recent.push(live)
	return live
}

const request = (
	extra: Partial<VoiceProofRequest> = {},
	id = "o",
): VoiceProofRequest => ({
	observationId: id,
	sourceId: "src-1",
	stream: 1,
	epoch: 1,
	tunedCentreHz: TUNED,
	tunedSampleRateHz: 2_048_000,
	...extra,
})

describe("ScannerService.proveVoice", () => {
	it("proves a weak lone over the store left transient: one created record, then bound", () => {
		const internal = setup()
		const live = weakOver(internal)
		expect(internal.store.discoveryIdOf("o")).toBeUndefined()
		const answer = internal.proveVoice(request())
		expect(answer).toMatchObject({ created: true })
		const id = (answer as { discoveryId: string }).discoveryId
		expect(internal.store.discoveryIdOf("o")).toBe(id)
		expect(live.discoveryId).toBe(id)
		expect(internal.store.snapshot().discoveries).toHaveLength(1)
		expect(internal.proveVoice(request())).toEqual({
			discoveryId: id,
			created: false,
		})
	})

	const refusals: [
		string,
		Partial<LiveObservation>,
		Partial<VoiceProofRequest>,
		string,
	][] = [
		[
			"a digital class (rule six)",
			{
				classification: { class: "tdma-ms", hypotheses: [], tier: "spectral" },
			},
			{},
			"not-analog",
		],
		["an accepted decode (rule six)", { decoded: true }, {}, "digital"],
		["encrypted evidence", { encrypted: true }, {}, "encrypted"],
		["unknown tuning", {}, { tunedCentreHz: Number.NaN }, "tuning-unknown"],
		["no sample rate", {}, { tunedSampleRateHz: 0 }, "tuning-unknown"],
		["a DC-centred session", {}, { tunedCentreHz: CH }, "dc-centred"],
		["another epoch", {}, { epoch: 2 }, "epoch-changed"],
		["another source", {}, { sourceId: "src-2" }, "no-observation"],
	]
	for (const [name, live, req, reason] of refusals)
		it(`refuses ${name}: ${reason}, no record`, () => {
			const internal = setup()
			weakOver(internal, "o", CH, live)
			expect(internal.proveVoice(request(req))).toEqual({ refused: reason })
			expect(internal.store.snapshot().discoveries).toHaveLength(0)
		})

	it("refuses an observation no covering job records analog: not-allowed", () => {
		const internal = setup(false)
		weakOver(internal)
		expect(internal.proveVoice(request())).toEqual({ refused: "not-allowed" })
		expect(internal.store.snapshot().discoveries).toHaveLength(0)
	})

	it("refuses an unknown observation: no-observation", () => {
		const internal = setup()
		expect(internal.proveVoice(request({}, "o_missing"))).toEqual({
			refused: "no-observation",
		})
	})

	it("refuses while the store restores: restoring, no ingest", () => {
		const internal = setup()
		weakOver(internal)
		vi.spyOn(internal.store, "isRestoring").mockReturnValue(true)
		expect(internal.proveVoice(request())).toEqual({ refused: "restoring" })
		vi.restoreAllMocks()
		expect(internal.store.snapshot().discoveries).toHaveLength(0)
	})

	it("a full store never evicts a discovery with an open analog operation: store-full", () => {
		const internal = setup()
		// One strong over the store admits by itself: the store's only record.
		const strong = makeTrack({
			id: "o_strong",
			centreHz: CH + 1_000_000,
			startedAt: 0,
			snrDb: 30,
			blocks: 20,
		})
		strong.gate = "passed"
		internal.ingest(
			{
				...weakOver(internal, "o_unused", CH + 2_000_000),
				observationId: "o_strong",
				trackId: "t-o_strong",
				lastTrack: strong,
			},
			strong,
			"quiet",
		)
		const held = internal.store.discoveryIdOf("o_strong")
		expect(held).toBeDefined()
		internal.store.setLimits({ maxDiscoveries: 1, minSurfaceBlocks: 1 })
		weakOver(internal)
		vi.spyOn(internal.evidence, "analogActiveDiscoveryIds").mockReturnValue(
			new Set([held!]),
		)
		expect(internal.proveVoice(request())).toEqual({ refused: "store-full" })
		vi.restoreAllMocks()
		expect(internal.store.get(held!)).toBeDefined()
		expect(internal.store.discoveryIdOf("o")).toBeUndefined()
	})

	/** A weak over whose last snapshot `edit` changes before its first ingest. */
	function weakWith(
		internal: Internals,
		edit: (t: TrackSnapshot) => void,
		extra: Partial<LiveObservation> = {},
	): LiveObservation {
		const track = makeTrack({
			id: "o",
			centreHz: CH,
			startedAt: 0,
			snrDb: 10,
			blocks: 2,
			obwHz: 11_000,
		})
		track.gate = "passed"
		track.channelSnrDb = 10
		edit(track)
		return weakOver(internal, "o", CH, { lastTrack: track, ...extra })
	}

	it("refuses a band-edge track under its own 15 dB: edge, no record", () => {
		const internal = setup()
		weakWith(internal, t => {
			t.flags.edge = true
		})
		expect(internal.proveVoice(request())).toEqual({ refused: "edge" })
		expect(internal.store.snapshot().discoveries).toHaveLength(0)
	})

	it("proves a band-edge track whose own SNR reaches 15 dB", () => {
		const internal = setup()
		weakWith(internal, t => {
			t.flags.edge = true
			t.snrDb = 16
		})
		expect(internal.store.discoveryIdOf("o")).toBeUndefined()
		expect(internal.proveVoice(request())).toMatchObject({ created: true })
		expect(internal.store.snapshot().discoveries).toHaveLength(1)
	})

	const storeRules: [
		string,
		(t: TrackSnapshot) => void,
		Partial<LiveObservation>,
		string,
	][] = [
		[
			"local contrast under 6 dB",
			t => {
				t.localSnrDb = 3
			},
			{},
			"local-contrast",
		],
		[
			"an overload reading under 25 dB",
			t => {
				t.flags.overload = true
			},
			{},
			"overload-floor",
		],
		[
			"a gate not passed",
			t => {
				t.gate = "pending"
			},
			{},
			"gate",
		],
		["no covering job", () => undefined, { jobIds: [] }, "no-jobs"],
	]
	for (const [name, edit, extra, reason] of storeRules)
		it(`maps the store's refusal of ${name}: ${reason}`, () => {
			const internal = setup()
			weakWith(internal, edit, extra)
			expect(internal.proveVoice(request())).toEqual({ refused: reason })
			expect(internal.store.snapshot().discoveries).toHaveLength(0)
		})

	it("falls back to store-refused only when the store names no rule", () => {
		const internal = setup()
		weakOver(internal)
		const ingest = internal.store.ingest.bind(internal.store)
		vi.spyOn(internal.store, "ingest").mockImplementation((input, opts) =>
			opts?.voiceProof === undefined
				? ingest(input, opts)
				: { discoveryId: null, change: "transient" },
		)
		expect(internal.proveVoice(request())).toEqual({ refused: "store-refused" })
		vi.restoreAllMocks()
	})

	it("a refused proof is not another transient of its jobs (its close counted it)", () => {
		const internal = setup()
		weakOver(internal)
		const counts = internal.jobs.get("job-1")!.counts
		expect(counts.transients).toBe(1)
		internal.store.setLimits({ maxDiscoveries: 0, minSurfaceBlocks: 1 })
		const answer = internal.proveVoice(request())
		expect(answer).toHaveProperty("refused")
		expect(counts.transients).toBe(1)
		expect(counts.observations).toBe(0)
	})

	it("a known discovery binds before any observation is looked up: the owner aged out of recent", () => {
		const internal = setup()
		weakOver(internal)
		const first = internal.proveVoice(request())
		const id = (first as { discoveryId: string }).discoveryId
		// More than RECENT_KEEP_MS later: the owner left `recent`, its discovery is still stored.
		internal.recent.length = 0
		expect(internal.proveVoice(request())).toEqual({
			discoveryId: id,
			created: false,
		})
	})

	it("the session's current discovery binds while stored, its observations all aged out", () => {
		const internal = setup()
		weakOver(internal, "o_old")
		const first = internal.proveVoice(request({}, "o_old"))
		const id = (first as { discoveryId: string }).discoveryId
		internal.recent.length = 0
		expect(
			internal.proveVoice(request({ discoveryId: id }, "o_never_stored")),
		).toEqual({ discoveryId: id, created: false })
		expect(
			internal.proveVoice(request({ discoveryId: "d_gone" }, "o_never_stored")),
		).toEqual({ refused: "no-observation" })
	})

	it("an owner aged out of recent is proved from its newest joined observation", () => {
		const internal = setup()
		weakOver(internal, "o_joined")
		weakOver(internal, "o_joined_new")
		const answer = internal.proveVoice(
			request({ joinedIds: ["o_joined_new", "o_joined"] }, "o_owner_gone"),
		)
		expect(answer).toMatchObject({ created: true })
		const id = (answer as { discoveryId: string }).discoveryId
		expect(internal.store.discoveryIdOf("o_joined_new")).toBe(id)
		expect(internal.store.discoveryIdOf("o_owner_gone")).toBeUndefined()
		// Asked again (a later file): the joined one's discovery binds.
		expect(
			internal.proveVoice(
				request({ joinedIds: ["o_joined_new"] }, "o_owner_gone"),
			),
		).toEqual({ discoveryId: id, created: false })
	})

	it("a joined observation of another epoch is never proved from: epoch-changed", () => {
		const internal = setup()
		weakOver(internal, "o_joined")
		expect(
			internal.proveVoice(
				request({ joinedIds: ["o_joined"], epoch: 2 }, "o_owner_gone"),
			),
		).toEqual({ refused: "epoch-changed" })
	})

	it("a user-deleted discovery never comes back through a proof: deleted", async () => {
		const { svc, internal } = harnessed()
		const job = internal.jobs.get("job-1")!
		await svc.service.start()
		internal.jobs.set("job-1", job)
		// Ended now: the started service's ticks keep it in `recent` (RECENT_KEEP_MS).
		weakOver(internal, "o", CH, { endedAt: Date.now() })
		const first = internal.proveVoice(request())
		const id = (first as { discoveryId: string }).discoveryId
		expect(await svc.service.deleteDiscovery(id)).toBe(true)
		// The next file of the proved session asks again with its discovery.
		expect(internal.proveVoice(request({ discoveryId: id }))).toEqual({
			refused: "deleted",
		})
		expect(
			internal.proveVoice(request({ joinedIds: ["o"] }, "o_owner_gone")),
		).toEqual({ refused: "deleted" })
		expect(internal.store.snapshot().discoveries).toHaveLength(0)
		// The fake job holds no driver: gone before the started service stops.
		internal.jobs.delete("job-1")
	})

	it("a deleted proved row never comes back once its owner aged out: the session's id is refused", async () => {
		const { svc, internal } = harnessed()
		const job = internal.jobs.get("job-1")!
		await svc.service.start()
		internal.jobs.set("job-1", job)
		weakOver(internal, "o", CH, { endedAt: Date.now() })
		const first = internal.proveVoice(request())
		const id = (first as { discoveryId: string }).discoveryId
		expect(await svc.service.deleteDiscovery(id)).toBe(true)
		// The owner (marked deleted) aged out; a later joined over of the session is fresh.
		internal.recent.length = 0
		weakOver(internal, "o_joined_new", CH, { endedAt: Date.now() })
		expect(
			internal.proveVoice(
				request({ discoveryId: id, joinedIds: ["o_joined_new"] }),
			),
		).toEqual({ refused: "deleted" })
		expect(internal.store.discoveryIdOf("o_joined_new")).toBeUndefined()
		expect(internal.store.snapshot().discoveries).toHaveLength(0)
		// Control: a session that never named the deleted id is proved from the same over.
		expect(
			internal.proveVoice(
				request({ joinedIds: ["o_joined_new"] }, "o_other_owner"),
			),
		).toMatchObject({ created: true })
		internal.jobs.delete("job-1")
	})

	it("a proof made inside the recorder's close of a retuned observation ingests the close", async () => {
		const { svc, internal } = harnessed()
		await svc.service.start()
		internal.jobs.clear()
		await svc.service.createJob({
			sourceId: "rtl",
			mode: "in-window",
			ranges: [{ startHz: CH - 50_000, endHz: CH + 50_000 }],
			protocols: ["analog-fm"],
		})
		const track = makeTrack({
			id: "retuned",
			centreHz: CH,
			startedAt: 0,
			snrDb: 10,
			blocks: 2,
			obwHz: 11_000,
		})
		track.gate = "passed"
		track.channelSnrDb = 10
		let answer: VoiceProofAnswer | null = null
		let seen: { endedAt?: string; endReason?: string } | undefined
		// The parked session's promotion runs inside the recorder's close and proves there.
		vi.spyOn(internal.widebandAnalog, "closed").mockImplementation(
			(observationId, closing) => {
				const live = internal.findObservation(observationId)!
				live.classification = {
					class: "analog-fm",
					hypotheses: [],
					tier: "spectral",
				}
				answer = internal.proveVoice({
					...request({ sourceId: "rtl" }, observationId),
					stream: closing.stream,
					epoch: closing.epoch,
				})
				seen = storedObservation(internal, observationId)
			},
		)
		internal.onTrack("rtl", { kind: "track-open", track })
		internal.onTrack("rtl", {
			kind: "track-close",
			track,
			endReason: "retune",
		})
		vi.restoreAllMocks()
		expect(answer).toMatchObject({ created: true })
		expect(seen?.endedAt).toBeDefined()
		expect(seen?.endReason).toBe("retune")
		const stored = storedObservation(
			internal,
			internal.recent.at(-1)!.observationId,
		)
		expect(stored?.endReason).toBe("retune")
		expect(stored?.sampleRange.end).toBe(track.lastSample)
	})
})

describe("voice proof deleted ids bound", () => {
	it("keeps PROOF_DELETED_IDS_MAX (1 024) ids, the oldest dropped one past it", () => {
		expect(PROOF_DELETED_IDS_MAX).toBe(1_024)
		const ids = new Set<string>()
		for (let i = 0; i < PROOF_DELETED_IDS_MAX; i++)
			noteDeletedProofId(ids, `d${i}`)
		expect(ids.size).toBe(PROOF_DELETED_IDS_MAX)
		expect(ids.has("d0")).toBe(true)
		noteDeletedProofId(ids, "d_next")
		expect(ids.size).toBe(PROOF_DELETED_IDS_MAX)
		expect(ids.has("d0")).toBe(false)
		expect(ids.has("d1")).toBe(true)
		expect(ids.has("d_next")).toBe(true)
	})

	it("a repeated id moves to the newest end and is not dropped next", () => {
		const ids = new Set<string>()
		for (let i = 0; i < PROOF_DELETED_IDS_MAX; i++)
			noteDeletedProofId(ids, `d${i}`)
		noteDeletedProofId(ids, "d0")
		expect(ids.size).toBe(PROOF_DELETED_IDS_MAX)
		noteDeletedProofId(ids, "d_next")
		expect(ids.has("d0")).toBe(true)
		expect(ids.has("d1")).toBe(false)
	})
})
