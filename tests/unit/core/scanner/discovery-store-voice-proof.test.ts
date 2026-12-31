/**
 * DiscoveryStore voice-proof admission (IngestOptions.voiceProof): a recording's own voice
 * bypasses only the SNR and duration rules (DQ 1.3, 1.4, 1.4b, 1.4c, 1.4d, 1.4e); invalid input
 * (1.7), the overload floor (1.2), the DC pedestal and local contrast (1.15), sticky spur, image
 * and truncated flags, empty job ids and an unpassed gate still refuse. The record it creates is
 * a plain one (no analog voice proof), no pending entry is noted for it, and a full store never
 * evicts a protected discovery (one with an open analog operation) to make its room.
 * Synthetic values only.
 */
import { describe, expect, it } from "vitest"
import {
	DiscoveryStore,
	type VoiceProofStoreRefusal,
} from "../../../../src/core/scanner/store/discovery-store.js"
import type { ObservationInput } from "../../../../src/core/scanner/types.js"
import {
	counterIds,
	makeObs,
	type ObsSpec,
} from "../../../mocks/scanner/observations.js"

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0)
const CH = 446_100_000
const PROOF = { voiceProof: { protect: new Set<string>() } }

function store(maxDiscoveries = 100): DiscoveryStore {
	return new DiscoveryStore({
		maxDiscoveries,
		now: () => T0,
		newId: counterIds(),
	})
}

/** A weak lone over: under every SNR and duration rule (transient without a proof). */
function weak(extra: Partial<ObsSpec> = {}): ObservationInput {
	const o = makeObs({
		id: "o_weak",
		centreHz: CH,
		startedAt: T0,
		snrDb: 10,
		blocks: 2,
		gate: "passed",
		obwHz: 11_000,
		open: true,
		cls: "analog-fm",
		...extra,
	})
	o.track.channelSnrDb = o.track.snrDb
	return o
}

describe("DiscoveryStore voice-proof admission", () => {
	it("control: the weak lone over is transient without a proof, and notes a pending entry", () => {
		const s = store()
		expect(s.ingest(weak()).change).toBe("transient")
		expect(s.snapshot().discoveries).toHaveLength(0)
		expect(s.pendingCount()).toBe(1)
	})

	it("a proof creates a plain record at once, with no pending entry and no analog voice proof", () => {
		const s = store()
		const res = s.ingest(weak(), PROOF)
		expect(res.change).toBe("created")
		expect(res.discoveryId).not.toBeNull()
		expect(s.discoveryIdOf("o_weak")).toBe(res.discoveryId)
		expect(s.pendingCount()).toBe(0)
		const prior = s.voicePrior(res.discoveryId!)
		expect(prior).toBeDefined()
		expect(prior!.analogVoice()).toBe(false)
		expect(
			prior!.labels.every(
				l => l.confidence !== "classified" && l.confidence !== "decoded",
			),
		).toBe(true)
	})

	it("bypasses the threshold and the run floor whatever the SNR (1.4c, 1.4b)", () => {
		for (const snrDb of [0, 3, 8, 17.9]) {
			const s = store()
			expect(s.ingest(weak({ snrDb }), PROOF).change).toBe("created")
		}
	})

	const kept: [
		string,
		(o: ObservationInput) => ObservationInput,
		VoiceProofStoreRefusal,
	][] = [
		["DC pedestal (1.15)", o => ({ ...o, dcCentred: true }), "dc-pedestal"],
		[
			"local contrast under 6 dB (1.15)",
			o => {
				o.track.localSnrDb = 3
				return o
			},
			"local-contrast",
		],
		[
			"overload under 25 dB (1.2)",
			o => {
				o.track.flags.overload = true
				return o
			},
			"overload-floor",
		],
		[
			"non-finite centre (1.7)",
			o => {
				o.track.centreHz = Number.NaN
				return o
			},
			"invalid",
		],
		[
			"IQ image flag",
			o => {
				o.track.flags.iqImage = true
				return o
			},
			"sticky-flag",
		],
		[
			"spur flag",
			o => {
				o.track.flags.spur = true
				return o
			},
			"sticky-flag",
		],
		[
			"truncated flag",
			o => {
				o.track.flags.truncated = true
				return o
			},
			"sticky-flag",
		],
		["empty job ids", o => ({ ...o, jobIds: [] }), "no-jobs"],
		[
			"band-edge track under its own 15 dB (1.4c)",
			o => {
				o.track.flags.edge = true
				return o
			},
			"edge",
		],
		[
			"gate not passed",
			o => {
				o.track.gate = "pending"
				return o
			},
			"gate",
		],
	]
	for (const [name, change, reason] of kept)
		it(`still refuses: ${name} (${reason})`, () => {
			const s = store()
			const res = s.ingest(change(weak()), PROOF)
			expect(res.change).toBe("transient")
			expect(res.discoveryId).toBeNull()
			expect(res.voiceProofRefused).toBe(reason)
			expect(s.snapshot().discoveries).toHaveLength(0)
		})

	it("names no refusal without a proof", () => {
		const s = store()
		const o = weak()
		o.track.localSnrDb = 3
		expect(s.ingest(o).voiceProofRefused).toBeUndefined()
	})

	it("a band-edge track whose own SNR reaches 15 dB is proved (1.4c's edge rule)", () => {
		const s = store()
		const o = weak({ snrDb: 15 })
		o.track.flags.edge = true
		expect(s.ingest(o, PROOF).change).toBe("created")
	})

	it("refuses while restoring: restoring", () => {
		const s = store()
		;(s as unknown as { restoring: boolean }).restoring = true
		expect(s.ingest(weak(), PROOF).voiceProofRefused).toBe("restoring")
	})

	it("an overload reading at 25 dB or more is created as without a proof (1.2)", () => {
		const s = store()
		const o = weak({ snrDb: 26 })
		o.track.flags.overload = true
		expect(s.ingest(o, PROOF).change).toBe("created")
	})

	it("a full store never evicts a protected record: transient, store-full, the record stays", () => {
		const s = store(1)
		const first = s.ingest(
			weak({ id: "o_strong", centreHz: CH + 1_000_000, snrDb: 30, blocks: 20 }),
		)
		expect(first.change).toBe("created")
		const protect = new Set([first.discoveryId!])
		const res = s.ingest(weak(), { voiceProof: { protect } })
		expect(res.change).toBe("transient")
		expect(res.voiceProofRefused).toBe("store-full")
		expect(s.get(first.discoveryId!)).toBeDefined()
		expect(s.snapshot().discoveries).toHaveLength(1)
	})

	it("a full store evicts an unprotected record for the proof, as for any create", () => {
		const s = store(1)
		const first = s.ingest(
			weak({ id: "o_strong", centreHz: CH + 1_000_000, snrDb: 30, blocks: 20 }),
		)
		const res = s.ingest(weak(), PROOF)
		expect(res.change).toBe("created")
		expect(s.get(first.discoveryId!)).toBeUndefined()
	})
})
