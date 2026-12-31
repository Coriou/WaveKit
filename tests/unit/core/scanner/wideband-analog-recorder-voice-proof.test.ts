/**
 * The wideband recorder's voice proof (WidebandAnalogDeps.proveVoice): a classed, voiced file with
 * no discovery asks for one at its finish (and a parked session at its promotion), only after the
 * recorder's own checks: a file its own unproven-channel verdict would discard as noise is never
 * proved, nor one at the IQ mirror of a concurrent discovered session at least 6 dB stronger. A
 * later file of a session retries after an earlier refusal; a proved discovery is asked again
 * when the file begins (one re-proof), and a refusal then loses the file. Synthetic signals only.
 */
import { Writable } from "node:stream"
import pino from "pino"
import { describe, expect, it } from "vitest"
import {
	WIDEBAND_RECENT_VOICE_MS,
	WIDEBAND_RECENT_VOICES,
	mirrorToleranceHz,
	noteRecentVoice,
	proofContentVerdict,
	proofRefusalNumbers,
	pruneRecentVoices,
	type RecentVoice,
	type VoiceProofAnswer,
	type VoiceProofRequest,
	type WidebandTrackInput,
} from "../../../../src/core/scanner/channel/wideband-analog-recorder.js"
import type {
	CopyDetector,
	CopyFingerprint,
} from "../../../../src/core/scanner/channel/copy-detector.js"
import type { TrackSnapshot } from "../../../../src/core/spectrum/types.js"
import {
	CENTRE,
	LOW_FS,
	LOW_OFFSET,
	OFFSET,
	harness,
	input,
	snapshot,
} from "./wideband-recorder-harness.js"
import { FskSource } from "./wideband-nfm-fixtures.js"
import type { SpeechContent } from "../../../../src/core/scanner/channel/speech-content.js"

type Harness = ReturnType<typeof harness>

/** A copy detector that keeps the fingerprints it is handed (the raster and intermod captures need one). */
function fakeCopies(): { det: CopyDetector; kept: CopyFingerprint[] } {
	const kept: CopyFingerprint[] = []
	const det = {
		kept: (fp: CopyFingerprint) => kept.push(fp),
		forget: () => undefined,
		status: () => ({
			copyCompared: 0,
			copyMarked: 0,
			copySameAudioNoEvidence: 0,
			copyIneligible: 0,
			copyMultiRoot: 0,
			copyUnlinked: 0,
			copyRingOverflow: 0,
			copyQueueDropped: 0,
			copyWriteSkipped: 0,
			copyComparisonMsMax: 0,
		}),
	}
	return { det: det as unknown as CopyDetector, kept }
}
const NO_DISCOVERY: Partial<WidebandTrackInput> = { discoveryId: null }

const codes = (h: Harness, id = "o"): string[] =>
	h.rec
		.diagnostics()
		.recent.filter(d => d.observationId === id)
		.map(d => d.code)

/**
 * A fake proof: answers in turn, every request kept; past them it answers as the service does
 * once the owner has a discovery (that one, `created` false), or the last refusal again.
 */
function prover(...answers: VoiceProofAnswer[]) {
	const asked: VoiceProofRequest[] = []
	const prove = (req: VoiceProofRequest): VoiceProofAnswer => {
		asked.push(req)
		const given = answers[asked.length - 1]
		if (given !== undefined) return given
		const last = answers.at(-1)!
		return "discoveryId" in last
			? { discoveryId: last.discoveryId, created: false }
			: last
	}
	return { asked, prove }
}

/** One classed over by "o" with no discovery (the harness's voice with CTCSS), then quiet. */
async function over(
	h: Harness,
	seconds: number,
	each?: (onset: number, edge: number) => void,
	track: Partial<TrackSnapshot> = {},
	onClose?: () => void,
): Promise<void> {
	await h.feed(0.5, false)
	const onset = h.engine.liveEdge()
	const end = onset + seconds * h.fs
	await h.feed(seconds, true, () => {
		const edge = h.engine.liveEdge()
		if (edge - onset < 0.1 * h.fs) return
		h.rec.track(
			input(
				"o",
				snapshot("o", onset, Math.min(edge, end), track),
				NO_DISCOVERY,
			),
		)
		each?.(onset, Math.min(edge, end))
	})
	await h.feed(0.6, false)
	h.rec.closed("o", snapshot("o", onset, end, track), null, {
		analogFm: true,
		discoveryId: null,
	})
	onClose?.()
	await h.feed(3.5, false)
	await h.rec.idle()
}

/** A toneless 4FSK data buzz of `seconds` by "o" with no discovery (classed analog-fm), then quiet. */
async function fskOver(h: Harness, seconds: number): Promise<void> {
	const fsk = new FskSource({
		fs: h.fs,
		offsetHz: LOW_OFFSET,
		levelsHz: [-1_944, -648, 648, 1_944],
	})
	const track = { centreHz: CENTRE + LOW_OFFSET }
	await h.feed(1, false)
	const onset = h.engine.liveEdge()
	const end = onset + seconds * h.fs
	const chunk = h.fs / 40
	for (let i = 0; i < seconds * 40; i++) {
		h.engine.write(fsk.next(chunk, true))
		const edge = h.engine.liveEdge()
		if (edge - onset >= 0.1 * h.fs)
			h.rec.track(
				input(
					"o",
					snapshot("o", onset, Math.min(edge, end), track),
					NO_DISCOVERY,
				),
			)
		await h.pump()
	}
	await h.feed(0.6, false)
	h.rec.closed("o", snapshot("o", onset, end, track), null, {
		analogFm: true,
		discoveryId: null,
	})
	await h.feed(3.5, false)
	await h.rec.idle()
}

const fskHarness = (
	p: ReturnType<typeof prover>,
	extra: Parameters<typeof harness>[0] = {},
) =>
	harness({
		fs: LOW_FS,
		offset: LOW_OFFSET,
		source: { ctcssHz: null },
		proveVoice: p.prove,
		...extra,
	})

describe("WidebandAnalogRecorder voice proof", () => {
	it("a classed, voiced file with no discovery is proved and written to the proved discovery", async () => {
		const p = prover({ discoveryId: "d_proved", created: true })
		const h = harness({ proveVoice: p.prove })
		await over(h, 3)
		expect(p.asked.length).toBeGreaterThanOrEqual(1)
		expect(p.asked[0]).toMatchObject({
			observationId: "o",
			sourceId: "rtl",
			stream: 1,
			epoch: 1,
			tunedCentreHz: CENTRE,
			tunedSampleRateHz: h.fs,
		})
		expect(codes(h)).not.toContain("discarded:no-discovery")
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.ops[0]!.input.discoveryId).toBe("d_proved")
		expect(h.rec.voiceProofCounts()).toEqual({
			voiceProofCreated: 1,
			voiceProofBound: 0,
			voiceProofRefused: {},
		})
	}, 60_000)

	it("without the dep (or refused) the file is discarded:no-discovery, the refusal counted", async () => {
		const p = prover({ refused: "digital" })
		const h = harness({ proveVoice: p.prove })
		await over(h, 3)
		expect(p.asked).toHaveLength(1)
		expect(codes(h)).toContain("discarded:no-discovery")
		expect(h.ops).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ digital: 1 })
	}, 60_000)

	it("a noise-only file (a data buzz its own verdict discards) is never proved", async () => {
		const p = prover({ discoveryId: "d_x", created: true })
		const h = harness({
			fs: LOW_FS,
			offset: LOW_OFFSET,
			source: { ctcssHz: null },
			proveVoice: p.prove,
		})
		const fsk = new FskSource({
			fs: h.fs,
			offsetHz: LOW_OFFSET,
			levelsHz: [-1_944, -648, 648, 1_944],
		})
		const track = { centreHz: CENTRE + LOW_OFFSET }
		await h.feed(1, false)
		const onset = h.engine.liveEdge()
		const end = onset + 6 * h.fs
		const chunk = h.fs / 40
		for (let i = 0; i < 6 * 40; i++) {
			h.engine.write(fsk.next(chunk, true))
			const edge = h.engine.liveEdge()
			if (edge - onset >= 0.1 * h.fs)
				h.rec.track(
					input(
						"o",
						snapshot("o", onset, Math.min(edge, end), track),
						NO_DISCOVERY,
					),
				)
			await h.pump()
		}
		await h.feed(0.6, false)
		h.rec.closed("o", snapshot("o", onset, end, track), null, {
			analogFm: true,
			discoveryId: null,
		})
		await h.feed(3.5, false)
		await h.rec.idle()
		expect(codes(h)).toContain("voiced")
		expect(p.asked).toEqual([])
		expect(codes(h)).toContain("discarded:no-discovery")
		expect(h.ops).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ noise: 1 })
	}, 120_000)

	/** "o" with a discovered session "m" at its IQ mirror (CENTRE − OFFSET), `snrDb` strong. */
	async function mirrored(snrDb: number) {
		const p = prover({ discoveryId: "d_proved", created: true })
		const h = harness({ proveVoice: p.prove, budget: 4 })
		const mirror = { centreHz: CENTRE - OFFSET, snrDb }
		let mOnset: number | null = null
		let mLast = 0
		await over(
			h,
			3,
			(onset, edge) => {
				mOnset ??= onset
				mLast = edge
				h.rec.track(
					input("m", snapshot("m", mOnset, edge, mirror), {
						discoveryId: "d_mirror",
					}),
				)
			},
			{},
			() =>
				h.rec.closed("m", snapshot("m", mOnset ?? 0, mLast, mirror), null, {
					analogFm: true,
					discoveryId: "d_mirror",
				}),
		)
		return { p, h }
	}

	it("at the mirror margin: a mirror session exactly 6 dB stronger is the image parent", async () => {
		const { p, h } = await mirrored(36)
		expect(p.asked).toEqual([])
		expect(h.ops.filter(o => o.input.observationId === "o")).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ mirror: 1 })
	}, 60_000)

	it("just under the mirror margin (5.9 dB stronger): no image parent, proved", async () => {
		const { p, h } = await mirrored(35.9)
		expect(p.asked.length).toBeGreaterThanOrEqual(1)
		expect(
			h.ops.filter(o => o.input.observationId === "o").map(o => o.outcome),
		).toEqual(["finalized"])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({})
	}, 60_000)

	it("an IQ-mirror copy of a concurrent discovered session 10 dB stronger is not proved", async () => {
		const { p, h } = await mirrored(40)
		expect(p.asked).toEqual([])
		expect(codes(h)).toContain("discarded:no-discovery")
		expect(h.ops.filter(o => o.input.observationId === "o")).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ mirror: 1 })
	}, 60_000)

	it("control: a mirror session only 3 dB stronger is no image parent: proved", async () => {
		const { p, h } = await mirrored(33)
		expect(p.asked.length).toBeGreaterThanOrEqual(1)
		expect(codes(h)).not.toContain("discarded:no-discovery")
		expect(
			h.ops.filter(o => o.input.observationId === "o").map(o => o.outcome),
		).toEqual(["finalized"])
	}, 60_000)

	it("a file ended by a retune and parked is proved at its promotion", async () => {
		const p = prover({ discoveryId: "d_parked", created: true })
		const h = harness({ proveVoice: p.prove })
		await h.feed(1, false)
		const onset = h.engine.liveEdge()
		await h.feed(3, true, () => {
			const edge = h.engine.liveEdge()
			if (edge - onset >= 0.1 * h.fs)
				h.rec.track(input("o", snapshot("o", onset, edge), NO_DISCOVERY))
		})
		const end = h.engine.liveEdge()
		// The retune: a new epoch from now (the file ends, parked: classed but no discovery).
		h.engine.epoch = {
			...h.engine.epoch,
			epoch: h.engine.epoch.epoch + 1,
			startSample: end,
		}
		await h.feed(0.5, false)
		expect(h.ops).toEqual([])
		h.rec.closed("o", snapshot("o", onset, end), "epoch-changed", {
			analogFm: true,
			discoveryId: null,
		})
		await h.feed(0.5, false)
		await h.rec.idle()
		expect(p.asked.length).toBeGreaterThanOrEqual(1)
		expect(p.asked[0]).toMatchObject({ epoch: 1 })
		expect(codes(h)).not.toContain("discarded:no-discovery")
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.ops[0]!.input.discoveryId).toBe("d_parked")
		expect(h.ops[0]!.cut).toBe("epoch-changed")
	}, 60_000)

	it("a proved discovery retracted before the file begins: one re-proof gives the new one", async () => {
		const p = prover(
			{ discoveryId: "d_first", created: true },
			{ discoveryId: "d_again", created: true },
		)
		const h = harness({ proveVoice: p.prove })
		await over(h, 3)
		expect(p.asked).toHaveLength(2)
		// The first ask has no discovery, the begin's re-ask names the proved one.
		expect(p.asked[0]).toMatchObject({ discoveryId: null, joinedIds: [] })
		expect(p.asked[1]).toMatchObject({ discoveryId: "d_first" })
		// The decisions follow the session's new discovery.
		expect(h.rec.discoveryDecisions("d_again")).not.toBeNull()
		expect(h.rec.discoveryDecisions("d_first")).toBeNull()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.ops[0]!.input.discoveryId).toBe("d_again")
		expect(h.rec.voiceProofCounts().voiceProofCreated).toBe(2)
	}, 60_000)

	it("a proved discovery gone before the file begins and refused again: discarded:no-discovery", async () => {
		const p = prover(
			{ discoveryId: "d_first", created: true },
			{ refused: "store-full" },
		)
		const h = harness({ proveVoice: p.prove })
		await over(h, 3)
		expect(p.asked).toHaveLength(2)
		expect(h.ops).toEqual([])
		expect(codes(h)).toContain("discarded:no-discovery")
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({
			"store-full": 1,
		})
	}, 60_000)

	it("a file off every raster is not proved (copy detection's raster fit)", async () => {
		const p = prover({ discoveryId: "d_x", created: true })
		const h = harness({
			proveVoice: p.prove,
			copies: fakeCopies().det,
			rasterOf: (_sourceId, hz) =>
				Math.abs(hz - (CENTRE + OFFSET)) < 1_000 ? "off" : "on",
		})
		await over(h, 3)
		expect(p.asked).toEqual([])
		expect(h.ops).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({
			"off-raster": 1,
		})
	}, 60_000)

	it("a file whose intermod evidence ties it to a concurrent discovered session is not proved", async () => {
		const p = prover({ discoveryId: "d_x", created: true })
		const h = harness({
			proveVoice: p.prove,
			copies: fakeCopies().det,
			rasterOf: () => "on",
			budget: 6,
		})
		// Two strong discovered parents whose 2·f1 − f2 product lands on the file's frequency.
		const fc = CENTRE + OFFSET
		const parents = [
			["p1", fc + 30_000, "d_p1"],
			["p2", fc + 60_000, "d_p2"],
		] as const
		const strong = { peakDbfs: -5, snrDb: 45 }
		let from: number | null = null
		let last = 0
		await over(
			h,
			3,
			(onset, edge) => {
				from ??= onset - h.fs
				last = edge
				for (const [id, hz, d] of parents)
					h.rec.track(
						input(id, snapshot(id, from, edge, { centreHz: hz, ...strong }), {
							discoveryId: d,
						}),
					)
			},
			{},
			() => {
				for (const [id, hz, d] of parents)
					h.rec.closed(
						id,
						snapshot(id, from ?? 0, last, { centreHz: hz, ...strong }),
						null,
						{ analogFm: true, discoveryId: d },
					)
			},
		)
		expect(p.asked).toEqual([])
		expect(h.ops.filter(o => o.input.observationId === "o")).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ intermod: 1 })
	}, 60_000)

	it("a session with a late IQ-image snapshot is never proved: artefact", async () => {
		const p = prover({ discoveryId: "d_x", created: true })
		const h = harness({ proveVoice: p.prove })
		const flags = { ...snapshot("o", 0, 0).flags, iqImage: true }
		let flagged = false
		// One flagged update once the session is voiced (a flag before that ends the session).
		await over(h, 3, (onset, edge) => {
			if (flagged || edge - onset < 2.8 * h.fs) return
			flagged = true
			h.rec.track(
				input("o", snapshot("o", onset, edge, { flags }), NO_DISCOVERY),
			)
		})
		expect(flagged).toBe(true)
		expect(codes(h)).toContain("voiced")
		expect(p.asked).toEqual([])
		expect(h.ops).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ artefact: 1 })
	}, 60_000)

	it("the verdict reads a meter fed as the file was judged, adopted by the proved write", async () => {
		const p = prover({ discoveryId: "d_proved", created: true })
		const copies = fakeCopies()
		const h = harness({
			proveVoice: p.prove,
			copies: copies.det,
			rasterOf: () => "on",
		})
		await over(h, 3)
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		// The adopted meter heard the whole file once: the fingerprint covers what was written.
		expect(copies.kept).toHaveLength(1)
		expect(copies.kept[0]!.frames).toBeGreaterThanOrEqual(
			Math.floor(h.ops[0]!.frames / 256),
		)
	}, 60_000)

	it("a 2 s FSK buzz (a partial window, under the 94-frame floor) is never proved", async () => {
		const p = prover({ discoveryId: "d_x", created: true })
		const h = fskHarness(p)
		await fskOver(h, 2)
		expect(codes(h)).toContain("voiced")
		expect(p.asked).toEqual([])
		expect(codes(h)).toContain("discarded:no-discovery")
		expect(h.ops).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ noise: 1 })
	}, 120_000)

	it("the proof judges with the admission on even when the setting is off", async () => {
		const p = prover({ discoveryId: "d_x", created: true })
		const h = fskHarness(p, { admission: false })
		await fskOver(h, 6)
		expect(codes(h)).toContain("voiced")
		expect(p.asked).toEqual([])
		expect(h.ops).toEqual([])
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({ noise: 1 })
	}, 120_000)

	it("a refusal logs its reason with numbers only: frequency, duration, SNR, local SNR", async () => {
		const lines: Record<string, unknown>[] = []
		const sink = new Writable({
			write(chunk: Buffer, _enc, done) {
				for (const line of chunk.toString().split("\n"))
					if (line.trim() !== "")
						lines.push(JSON.parse(line) as Record<string, unknown>)
				done()
			},
		})
		const p = prover({ refused: "local-contrast" })
		const h = harness({
			proveVoice: p.prove,
			logger: pino({ level: "info" }, sink),
		})
		await over(h, 3, undefined, { localSnrDb: 7.25 })
		expect(h.rec.voiceProofCounts().voiceProofRefused).toEqual({
			"local-contrast": 1,
		})
		const line = lines.find(l => l["msg"] === "Analog voice proof refused")
		expect(line).toBeDefined()
		expect(line).toMatchObject({
			observationId: "o",
			sourceId: "rtl",
			voiceProof: "local-contrast",
			snrDb: 30,
			localSnrDb: 7.25,
		})
		expect(line!["frequencyHz"]).toBe(Math.round(CENTRE + OFFSET))
		const durationMs = line!["durationMs"] as number
		expect(Number.isFinite(durationMs)).toBe(true)
		expect(durationMs).toBeGreaterThan(2_000)
		for (const key of ["frequencyHz", "durationMs", "snrDb", "localSnrDb"])
			expect(Number.isFinite(line![key])).toBe(true)
	}, 60_000)

	it("proofRefusalNumbers drops non-finite readings", () => {
		expect(
			proofRefusalNumbers(
				{
					targetHz: 446_006_250.4,
					peakSnrDb: Number.NEGATIVE_INFINITY,
					localSnrDb: null,
				},
				[{ frames: 16_000 }, { frames: Number.NaN }],
			),
		).toEqual({ frequencyHz: 446_006_250, durationMs: 2_000 })
	})

	it("a bind to the owner's own discovery (created false) is no proof: counted bound, no per-file re-ask", async () => {
		const p = prover({ discoveryId: "d_owner", created: false })
		const h = harness({ proveVoice: p.prove })
		await over(h, 3)
		// Asked once at the finish; the file's begin does not ask again.
		expect(p.asked).toHaveLength(1)
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.ops[0]!.input.discoveryId).toBe("d_owner")
		expect(h.rec.voiceProofCounts()).toEqual({
			voiceProofCreated: 0,
			voiceProofBound: 1,
			voiceProofRefused: {},
		})
	}, 60_000)

	it("a later file of the session retries after an earlier refusal", async () => {
		const p = prover(
			{ refused: "store-refused" },
			{ discoveryId: "d_later", created: true },
		)
		const h = harness({ proveVoice: p.prove })
		await h.feed(0.5, false)
		const first = h.engine.liveEdge()
		await h.feed(2, true, () => {
			const edge = h.engine.liveEdge()
			if (edge - first >= 0.1 * h.fs)
				h.rec.track(input("o", snapshot("o", first, edge), NO_DISCOVERY))
		})
		const firstEnd = h.engine.liveEdge()
		h.rec.closed("o", snapshot("o", first, firstEnd), null, {
			analogFm: true,
			discoveryId: null,
		})
		// Past the 2 s hang, inside the segmenter's holdback: a second over of the same channel
		// opens the session's next file.
		await h.feed(2.3, false)
		const second = h.engine.liveEdge()
		await h.feed(2, true, () => {
			const edge = h.engine.liveEdge()
			h.rec.track(input("o2", snapshot("o2", second, edge), NO_DISCOVERY))
		})
		const secondEnd = h.engine.liveEdge()
		h.rec.closed("o2", snapshot("o2", second, secondEnd), null, {
			analogFm: true,
			discoveryId: null,
		})
		await h.feed(3.5, false)
		await h.rec.idle()
		const finalized = h.ops.filter(o => o.outcome === "finalized")
		// Either the second over joined the first session (its second file is proved) or it started
		// its own session (proved there): in both, the earlier refusal did not stop the later proof.
		expect(p.asked.length).toBeGreaterThanOrEqual(2)
		expect(finalized).toHaveLength(1)
		expect(finalized[0]!.input.discoveryId).toBe("d_later")
		expect(codes(h)).toContain("discarded:no-discovery")
	}, 60_000)
})

describe("voice proof bounds", () => {
	const FS = 2_048_000
	const voice = (n: number, to = 1, sourceId = "rtl"): RecentVoice => ({
		sourceId,
		stream: 1,
		epoch: 1,
		hz: n,
		from: 0,
		to,
		fs: FS,
		peakSnrDb: 30,
	})
	/** The window in samples at FS: 64 s. */
	const WINDOW = (WIDEBAND_RECENT_VOICE_MS * FS) / 1000

	it("the window is 64 s: the buffered limit, the finish and park lags and the ring margin", () => {
		expect(WIDEBAND_RECENT_VOICE_MS).toBe(64_000)
	})

	it("a voice ending exactly at the window's start is kept, one sample earlier dropped", () => {
		const edge = 10 * WINDOW
		const ring = [voice(1, edge - WINDOW - 1), voice(2, edge - WINDOW)]
		pruneRecentVoices(ring, edge)
		expect(ring.map(v => v.hz)).toEqual([2])
		pruneRecentVoices(ring, edge + 1)
		expect(ring).toEqual([])
	})

	it("rings are per source: a busy source's voices never push out another's", () => {
		const rings = new Map<string, RecentVoice[]>()
		noteRecentVoice(rings, voice(0, 1, "quiet"))
		for (let i = 0; i < WIDEBAND_RECENT_VOICES + 10; i++)
			noteRecentVoice(rings, voice(i, 1, "busy"))
		expect(rings.get("quiet")!.map(v => v.hz)).toEqual([0])
		expect(rings.get("busy")).toHaveLength(WIDEBAND_RECENT_VOICES)
	})

	it("a source's ring holds WIDEBAND_RECENT_VOICES (512) inside the window, oldest dropped past it", () => {
		expect(WIDEBAND_RECENT_VOICES).toBe(512)
		const rings = new Map<string, RecentVoice[]>()
		for (let i = 0; i < WIDEBAND_RECENT_VOICES; i++)
			noteRecentVoice(rings, voice(i))
		const ring = rings.get("rtl")!
		expect(ring).toHaveLength(512)
		expect(ring[0]!.hz).toBe(0)
		noteRecentVoice(rings, voice(512))
		expect(ring).toHaveLength(512)
		expect(ring[0]!.hz).toBe(1)
		expect(ring.at(-1)!.hz).toBe(512)
	})

	it("noting a voice prunes its source's ring to the new voice's window", () => {
		const rings = new Map<string, RecentVoice[]>()
		noteRecentVoice(rings, voice(1, 0))
		noteRecentVoice(rings, voice(2, WINDOW))
		expect(rings.get("rtl")!.map(v => v.hz)).toEqual([1, 2])
		noteRecentVoice(rings, voice(3, WINDOW + 1))
		expect(rings.get("rtl")!.map(v => v.hz)).toEqual([2, 3])
	})

	it("the mirror tolerance is half the OBW, at least 4 kHz", () => {
		expect(mirrorToleranceHz(11_000)).toBe(5_500)
		expect(mirrorToleranceHz(8_000)).toBe(4_000)
		expect(mirrorToleranceHz(7_000)).toBe(4_000)
		expect(mirrorToleranceHz(null)).toBe(4_000)
		expect(mirrorToleranceHz(Number.NaN)).toBe(4_000)
	})
})

describe("proofContentVerdict", () => {
	/** Open-squelch-like content of `n` level frames: flat, unquieted, unpitched. */
	const noise = (
		n: number,
		extra: Partial<SpeechContent> = {},
	): SpeechContent => ({
		frames: n,
		maxRangeDb: 3,
		periodicShare: 0.02,
		maxBurstFrames: 1,
		levelFrames: n,
		maxWindowSpreadDb: 3,
		minWindowP10Dbfs: -12,
		maxLoudPitchShare: n >= 94 ? 0.1 : 0,
		maxTopSpreadDb: n >= 94 ? 2 : 0,
		maxLoudLevelDbfs: n >= 94 ? -8 : Number.NEGATIVE_INFINITY,
		...extra,
	})
	/** Voice-like content of `n` level frames: wide spread, quieting between words, bursts. */
	const voice = (n: number): SpeechContent =>
		noise(n, {
			maxRangeDb: 30,
			periodicShare: 0.3,
			maxBurstFrames: 8,
			maxWindowSpreadDb: 25,
			minWindowP10Dbfs: -40,
			maxLoudPitchShare: 0.8,
			maxTopSpreadDb: 15,
		})
	const none = { ownTone: false, decodedTone: false, quieting: null }

	it("under 47 level frames without positive evidence: short", () => {
		expect(proofContentVerdict(noise(46), none)).toBe("short")
		expect(proofContentVerdict(voice(46), none)).toBe("short")
		expect(proofContentVerdict(noise(0), none)).toBe("short")
	})

	it("at 47 and 93 level frames the partial window is judged: noise, voice asks", () => {
		expect(proofContentVerdict(noise(47), none)).toBe("noise")
		expect(proofContentVerdict(noise(93), none)).toBe("noise")
		expect(proofContentVerdict(voice(47), none)).toBeNull()
		expect(proofContentVerdict(voice(93), none)).toBeNull()
	})

	it("at 94 level frames the whole window reads the same", () => {
		expect(proofContentVerdict(noise(94), none)).toBe("noise")
		expect(proofContentVerdict(voice(94), none)).toBeNull()
	})

	it("positive evidence asks at any length: own tone, decoded tone, voice-like quieting", () => {
		for (const n of [1, 46, 47, 93]) {
			expect(
				proofContentVerdict(noise(n), { ...none, ownTone: true }),
			).toBeNull()
			expect(
				proofContentVerdict(noise(n), { ...none, decodedTone: true }),
			).toBeNull()
			expect(
				proofContentVerdict(noise(n), {
					...none,
					quieting: { quietedPeriodicShare: null, quietedRun: true },
				}),
			).toBeNull()
			expect(
				proofContentVerdict(noise(n), {
					...none,
					quieting: { quietedPeriodicShare: 0.1, quietedRun: false },
				}),
			).toBeNull()
		}
	})

	it("a quieting reading that is not voice-like is no evidence", () => {
		const q = { quietedPeriodicShare: 0.09, quietedRun: false }
		expect(proofContentVerdict(noise(46), { ...none, quieting: q })).toBe(
			"short",
		)
		expect(proofContentVerdict(noise(47), { ...none, quieting: q })).toBe(
			"noise",
		)
		expect(
			proofContentVerdict(noise(46), {
				...none,
				quieting: { quietedPeriodicShare: null, quietedRun: false },
			}),
		).toBe("short")
	})

	it("strong speech asks; a file classed by its own tone (no measure) asks", () => {
		expect(
			proofContentVerdict(
				noise(94, { maxRangeDb: 20, periodicShare: 0.06 }),
				none,
			),
		).toBeNull()
		expect(proofContentVerdict(null, none)).toBeNull()
	})
})
