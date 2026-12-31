/**
 * A classed, voiced analog over on a fresh channel is lost as `discarded:no-discovery` when the
 * store never admitted its observation while it was on the air: the recorder needs a discovery to
 * write anything.
 *
 * A synthetic fixture modelled on a recorded weak-over pattern: a handheld whose admission SNR
 * stays under the 18 dB create threshold and dips under the 9 dB run floor every other ingest (a
 * moving handheld), so neither the threshold (DQ 1.4c), the sustained run (1.4b), the airtime
 * bank (1.4d) nor the three-sighting pending entry (1.4) admits it within its own life.
 * Synthetic values only.
 *
 * The voice proof: the recorder's finished, classed, voiced file asks for its discovery
 * (WidebandAnalogDeps.proveVoice), wired here to the test store's ingest with
 * IngestOptions.voiceProof, as ScannerService.proveVoice does. Every regular ingest stays
 * transient (the DQ rules are unchanged); the proof creates the one discovery the file is written
 * to.
 */
import { describe, expect, it } from "vitest"
import type { ScannerRecorderDecision } from "@wavekit/api-types"
import { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type { ObservationInput } from "../../../../src/core/scanner/types.js"
import type { VoiceProofAnswer } from "../../../../src/core/scanner/channel/wideband-analog-recorder.js"
import { counterIds, makeObs } from "../../../mocks/scanner/observations.js"
import { harness, input, snapshot } from "./wideband-recorder-harness.js"

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0)
const CH = 446_100_000
/** Admission SNR (dB) the store reads at each ingest: gate pass, +1 s, +2 s, +3 s, close (+4 s). */
const WEAK = [16, 8, 15, 7, 14] as const
/** Control: the same over at a level the store's threshold admits at the gate pass. */
const STRONG = [20, 20, 20, 20, 20] as const

function weakOver(
	id: string,
	atMs: number,
	snr: number,
	closing: boolean,
): ObservationInput {
	const o = makeObs({
		id,
		centreHz: CH,
		startedAt: T0,
		snrDb: snr,
		blocks: 20 + Math.round(atMs / 50),
		gate: "passed",
		obwHz: 11_000,
		open: !closing,
		durationMs: atMs,
	})
	o.track.channelSnrDb = snr
	o.classification.class = "analog-fm"
	return o
}

const codesOf = (
	h: ReturnType<typeof harness>,
	id: string,
): ScannerRecorderDecision[] =>
	h.rec
		.diagnostics()
		.recent.filter(e => e.observationId === id)
		.map(e => e.code)

/**
 * One 4 s classed over through the store (at the scanner's 1 000 ms ingest cadence, `profile`
 * per ingest) and the recorder (every snapshot and the close carry the store's answer).
 */
async function over(profile: readonly number[]) {
	const clock = { now: T0 }
	const store = new DiscoveryStore({
		maxDiscoveries: 100,
		now: () => clock.now,
		newId: counterIds(),
	})
	const id = "o_over"
	let latest: ObservationInput | null = null
	const proofs: VoiceProofAnswer[] = []
	const h = harness({
		// ScannerService.proveVoice's store step: the owner's discovery, else its latest snapshot
		// ingested with a voice proof.
		proveVoice: req => {
			const known = store.discoveryIdOf(req.observationId)
			const answer: VoiceProofAnswer =
				known !== undefined
					? { discoveryId: known, created: false }
					: latest === null
						? { refused: "no-observation" }
						: (() => {
								const res = store.ingest(latest, {
									voiceProof: { protect: new Set() },
								})
								return res.discoveryId === null
									? { refused: "store-refused" as const }
									: { discoveryId: res.discoveryId, created: true }
							})()
			proofs.push(answer)
			return answer
		},
	})
	let ingested = 0
	/** Every regular ingest's answer (the DQ rules alone). */
	const regular: (string | null)[] = []
	const ingestUpTo = (seconds: number, closing: boolean): string | null => {
		let res: string | null = store.discoveryIdOf(id) ?? null
		while (ingested <= seconds && ingested < profile.length) {
			const last = closing && ingested === profile.length - 1
			clock.now = T0 + ingested * 1000
			latest = weakOver(id, ingested * 1000, profile[ingested]!, last)
			res = store.ingest(latest).discoveryId
			regular.push(res)
			ingested++
		}
		return res
	}
	await h.feed(0.5, false)
	const onset = h.engine.liveEdge()
	const seconds = profile.length - 1
	const end = onset + seconds * h.fs
	await h.feed(seconds, true, () => {
		const edge = h.engine.liveEdge()
		if (edge - onset < 0.1 * h.fs) return
		const discoveryId = ingestUpTo(
			Math.min(profile.length - 2, Math.floor((edge - onset) / h.fs)),
			false,
		)
		h.rec.track(
			input(id, snapshot(id, onset, Math.min(edge, end)), { discoveryId }),
		)
	})
	await h.feed(0.6, false)
	const atClose = ingestUpTo(profile.length - 1, true)
	h.rec.closed(id, snapshot(id, onset, end), null, {
		analogFm: true,
		discoveryId: atClose,
	})
	await h.feed(3.5, false)
	await h.rec.idle()
	return { store, h, id, ingested, regular, proofs }
}

describe("a voiced analog over on a fresh channel", () => {
	it("control: the same over the store admits is written", async () => {
		const { store, h, id, proofs } = await over(STRONG)
		expect(store.discoveryIdOf(id)).toBeDefined()
		// Admitted by the DQ rules: no proof was asked.
		expect(proofs).toEqual([])
		const codes = codesOf(h, id)
		expect(codes).toContain("voiced")
		expect(codes).not.toContain("discarded:no-discovery")
		expect(h.ops.some(o => o.outcome === "finalized")).toBe(true)
	}, 60_000)

	it("is written although the store had not admitted its observation while it was on the air", async () => {
		const { store, h, id, ingested, regular, proofs } = await over(WEAK)
		// The mechanism: every regular ingest of the lone weak over left it transient (DQ rules
		// unchanged).
		expect(ingested).toBe(WEAK.length)
		expect(regular).toEqual(WEAK.map(() => null))
		// The recorder classed and voiced it...
		const codes = codesOf(h, id)
		expect(codes).toContain("started")
		expect(codes).toContain("voiced")
		// ...and did not lose it: its own voice proved the one discovery it is written to.
		expect(codes).not.toContain("discarded:no-discovery")
		const created = proofs.filter(p => "discoveryId" in p && p.created)
		expect(created).toHaveLength(1)
		const discoveries = store.snapshot().discoveries
		expect(discoveries).toHaveLength(1)
		const proved = discoveries[0]!.id
		expect(store.discoveryIdOf(id)).toBe(proved)
		const finalized = h.ops.filter(o => o.outcome === "finalized")
		expect(finalized).toHaveLength(1)
		expect(finalized[0]!.input.discoveryId).toBe(proved)
		expect(h.rec.voiceProofCounts().voiceProofCreated).toBe(1)
	}, 60_000)
})
