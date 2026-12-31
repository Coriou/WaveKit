/**
 * A recording is provisional until its discovery's verdict settles (recording-verdict.ts): a
 * strong prior (a pager or data decode of the discovery or a co-channel one) admits it only as a
 * shadow its own audio must class (speech over a CTCSS tone); a suspect prior (a digital voice
 * decode of the discovery or a co-channel one, a backed digital class seen on two of its
 * observations, a spectral digital class, a digital-unknown candidate) holds a
 * written file for LATE_VERDICT_GRACE_MS, and only a decode of that file's own signal discards
 * it; analog voice heard on the channel, or a CTCSS tone over the file's own audio, always keeps
 * it.
 */
import { describe, expect, it } from "vitest"
import {
	LATE_VERDICT_GRACE_MS,
	OWNER_DEDICATED_PRIOR_TTL_MS,
	STRONG_PRIOR_TTL_MS,
	type ClassVotes,
	type VoicePrior,
} from "../../../../src/core/scanner/channel/recording-verdict.js"
import {
	WIDEBAND_MAX_FILE_MS,
	widebandRecordingCap,
	type WidebandTrackInput,
} from "../../../../src/core/scanner/channel/wideband-analog-recorder.js"
import type { DecodedLabel } from "../../../../src/core/scanner/channel/voice-veto.js"
import type {
	ScannerClass,
	ScannerConfidence,
	ScannerProtocol,
} from "../../../../src/core/scanner/types.js"
import {
	HARNESS_T0,
	LOW_FS,
	LOW_OFFSET,
	harness,
	input,
	shortRoll,
	snapshot,
} from "./wideband-recorder-harness.js"
import { FskSource } from "./wideband-nfm-fixtures.js"
import pino from "pino"

type Harness = ReturnType<typeof harness>

const LOW = { centreHz: 100_000_000 + LOW_OFFSET }

const codes = (h: Harness): string[] =>
	h.rec.diagnostics().recent.map(d => d.code)
const refusals = (h: Harness): string[] =>
	(h.rec.diagnostics().recentRefusals ?? []).map(d => d.code)

function prior(
	p: Partial<Omit<VoicePrior, "analogVoice" | "classVotes">> & {
		analogVoice?: boolean
		votes?: ClassVotes
	},
): VoicePrior {
	const votes = p.votes
	return {
		labels: p.labels ?? [],
		class: p.class ?? "unknown",
		analogVoice: () => p.analogVoice ?? false,
		...(votes ? { classVotes: () => votes } : {}),
	}
}

/** A label decoded at the harness's (fixed) wall clock: a recent decode. */
const label = (
	protocol: ScannerProtocol,
	owner = true,
	confidence: ScannerConfidence = "decoded",
	at: number | null = HARNESS_T0,
) => ({ protocol, confidence, owner, at })
const spectral = (c: ScannerClass): VoicePrior => prior({ class: c })
const pocsagDecoded = prior({ labels: [label("pocsag")] })
const coChannelDmr = prior({
	labels: [label("unknown", true, "activity"), label("dmr", false)],
})

/** A mutable prior (a decode can land while a file is held). */
function priorBox(start: VoicePrior | null) {
	const box = { value: start }
	return { box, voicePrior: () => box.value }
}

const low = (
	voicePrior: ((id: string) => VoicePrior | null) | undefined,
	ctcssHz: number | null = null,
	more: {
		decodedLabel?: (id: string) => DecodedLabel | null
		budget?: number
		syllables?: boolean
		admission?: boolean
	} = {},
): Harness =>
	harness({
		fs: LOW_FS,
		offset: LOW_OFFSET,
		source: { ctcssHz, syllables: more.syllables ?? false },
		decodedLabel: more.decodedLabel ?? (() => null),
		...(more.budget !== undefined ? { budget: more.budget } : {}),
		...(voicePrior ? { voicePrior } : {}),
		...(more.admission !== undefined ? { admission: more.admission } : {}),
	})

/**
 * `low` with recording admission off (scanner.admission.enabled false): the content-check and
 * no-voice tests below feed a data buzz or open-squelch noise to test those rows alone; with
 * admission on such a file is `discarded:noise` first (wideband-analog-recorder-admission.test.ts).
 */
const lowPrior = (
	voicePrior: ((id: string) => VoicePrior | null) | undefined,
	ctcssHz: number | null = null,
	more: Parameters<typeof low>[2] = {},
): Harness => low(voicePrior, ctcssHz, { ...more, admission: false })

/** One analog-fm over of `seconds` by observation `id`, closed, then 3.5 s of quiet (no idle). */
async function over(
	h: Harness,
	id: string,
	seconds: number,
	extra: Partial<WidebandTrackInput> = {},
	/** Runs before each 25 ms chunk `i` of the over is written. */
	each?: (i: number) => void,
): Promise<void> {
	const chunk = h.fs / 40
	const onset = h.engine.liveEdge()
	const end = onset + seconds * h.fs
	for (let i = 0; i < Math.round((seconds * h.fs) / chunk); i++) {
		each?.(i)
		h.engine.write(h.src.next(chunk, true))
		const edge = h.engine.liveEdge()
		if (edge - onset >= 0.1 * h.fs)
			h.rec.track(
				input(id, snapshot(id, onset, Math.min(edge, end), LOW), extra),
			)
		await h.pump()
	}
	await h.feed(0.6, false)
	h.rec.closed(id, snapshot(id, onset, end, LOW), null, {
		analogFm: extra.analogFm ?? true,
		discoveryId: "d_1",
	})
	await h.feed(3.5, false)
}

describe("admission: a strong prior admits only a shadow its own audio must class", () => {
	it("a discovery decoded POCSAG at any earlier time: a later analog-fm burst without a tone writes nothing, and is not a remembered refusal", async () => {
		const h = low(() => pocsagDecoded)
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.rec.idle()
		expect(h.ops).toHaveLength(0)
		expect(codes(h)).toEqual(["shadow", "voiced", "discarded:known-non-voice"])
		expect(refusals(h)).not.toContain("refused:not-analog")
	}, 120_000)

	it("a co-channel discovery decoded POCSAG (pager anywhere): the same shadow, nothing written", async () => {
		const h = low(() => prior({ labels: [label("pocsag", false)] }))
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.rec.idle()
		expect(h.ops).toHaveLength(0)
	}, 120_000)

	it("FROZEN: speech over a CTCSS tone on a POCSAG-decoded channel is classed by its own audio and kept", async () => {
		const h = low(() => pocsagDecoded, 88.5, { syllables: true })
		await h.feed(1, false)
		await over(h, "o", 6)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(codes(h)).toEqual(["shadow", "voiced", "classed", "finalized"])
	}, 120_000)

	it("m2: a tone-classed over on a POCSAG-decoded channel rolls over at WIDEBAND_MAX_FILE_MS; its next file, with no tone heard in it, is kept (the session's tone class)", async () => {
		const h = low(() => pocsagDecoded, 88.5, { syllables: true })
		await h.feed(1, false)
		// The tone stops 0.5 s past the roll-over (the first file ends 0.3 s pre-roll earlier).
		const drop = Math.round(((WIDEBAND_MAX_FILE_MS + 500) / 1000) * 40)
		// A shadow no snapshot classes analog-fm (weak NFM read as a narrow digital class).
		const shadow = { analogFm: false, shadowAllowed: true }
		await over(h, "o", WIDEBAND_MAX_FILE_MS / 1000 + 8, shadow, i => {
			if (i === drop) h.src.setCtcss(null)
		})
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => [o.cut, o.outcome])).toEqual([
			["duration-limit", "finalized"],
			["completed", "finalized"],
		])
	}, 120_000)

	it("FROZEN: a DMR decode of the discovery itself (a lone merge of analog and DMR overs) never bars a voice with no tone: held, then kept", async () => {
		const h = low(() => prior({ labels: [label("dmr")] }))
		await h.feed(1, false)
		await over(h, "o", 5)
		expect(h.ops).toHaveLength(1)
		expect(h.timers.map(t => t.ms)).toEqual([LATE_VERDICT_GRACE_MS])
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("a kept file logs one `Analog file kept` line with its folder's discovery and the centre it demodulates", async () => {
		const lines: Record<string, unknown>[] = []
		const logger = pino(
			{ level: "info" },
			{
				write: (line: string) =>
					void lines.push(JSON.parse(line) as Record<string, unknown>),
			},
		)
		const h = harness({
			fs: LOW_FS,
			offset: LOW_OFFSET,
			source: { ctcssHz: null, syllables: false },
			decodedLabel: () => null,
			voicePrior: () => prior({ labels: [label("dmr")] }),
			logger,
		})
		await h.feed(1, false)
		await over(h, "o", 5)
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		const kept = lines.filter(l => l["msg"] === "Analog file kept")
		expect(kept).toHaveLength(1)
		expect(kept[0]).toMatchObject({
			operationId: expect.stringMatching(/^op-/) as unknown,
			discoveryId: "d_1",
			frequencyHz: Math.round(LOW.centreHz),
			reason: "final",
			strength: "suspect",
			// No trial reader on this prior: not read.
			noVoice: null,
		})
	}, 120_000)

	for (const [n, held] of [
		[1, false],
		[2, true],
	] as const)
		it(`${n} channel-tier digital observation(s) of the discovery: the next analog-fm over is ${held ? "held (a suspect prior), then kept" : "kept at once (no prior)"}`, async () => {
			const h = low(() => prior({}))
			await h.feed(1, false)
			for (let k = 0; k < n; k++)
				h.rec.track(
					input(`o_dig${k}`, snapshot(`o_dig${k}`, 0, 100, LOW), {
						analogFm: false,
						nonAnalog: true,
						digitalClass: true,
					}),
				)
			await over(h, "o", 4)
			expect(h.timers).toHaveLength(held ? 1 : 0)
			await h.fire()
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		}, 120_000)

	it("without the prior lookup (base behaviour) the same burst is recorded and finalized", async () => {
		const h = low(undefined)
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)
})

describe("a digital channel: the owner's own recent digital proof, its protocol's class votes, no analog proof", () => {
	// Synthetic: a checked dsd-fme sync hint of the owner (TG/SRC verified) a minute old, most
	// class votes 4FSK 12.5 kHz.
	const recent = HARNESS_T0 - 60_000
	const hoursAgo = HARNESS_T0 - 5 * 60 * 60_000
	const syncHint = {
		...label("dmr", true, "activity", recent),
		checkedHint: true,
	}
	const fsk = (n: number, total: number, c: ScannerClass = "fsk4-12k5") => ({
		total,
		votes: { [c]: n },
	})
	const digital = (more: Parameters<typeof prior>[0] = {}) =>
		prior({
			labels: [syncHint],
			class: "fsk4-12k5",
			votes: fsk(200, 240),
			...more,
		})

	it("A: a recent checked sync hint and a 4FSK channel: a later analog-fm over without a tone is a shadow, discarded as known non-voice", async () => {
		const h = low(() => digital())
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.rec.idle()
		expect(h.ops).toHaveLength(0)
		expect(codes(h)).toEqual(["shadow", "voiced", "discarded:known-non-voice"])
		expect(refusals(h)).not.toContain("refused:not-analog")
	}, 120_000)

	it("FROZEN: speech over a CTCSS tone on that channel is classed by its own audio and kept", async () => {
		const h = low(() => digital(), 88.5, { syllables: true })
		await h.feed(1, false)
		await over(h, "o", 6)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(codes(h)).toEqual(["shadow", "voiced", "classed", "finalized"])
	}, 120_000)

	it("FROZEN: an analog proof on the channel (a mixed PMR channel) keeps the untoned voice at once", async () => {
		const h = low(() => digital({ analogVoice: true }))
		await h.feed(1, false)
		await over(h, "o", 5)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.timers).toHaveLength(0)
	}, 120_000)

	it("a decoded DMR label of the owner counts alike", async () => {
		const h = low(() =>
			digital({ labels: [label("dmr", true, "decoded", recent)] }),
		)
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.rec.idle()
		expect(h.ops).toHaveLength(0)
		expect(codes(h)).toContain("discarded:known-non-voice")
	}, 120_000)

	it("an analog-fm stored class with a third of its votes FSK and the owner's sync hint (analog-read DMR): a shadow, discarded", async () => {
		const h = low(() => digital({ class: "analog-fm", votes: fsk(120, 250) }))
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.rec.idle()
		expect(h.ops).toHaveLength(0)
		expect(codes(h)).toContain("discarded:known-non-voice")
	}, 120_000)

	// A2: a checked DMR sync hint (digital-undecoded, TG/SRC verified) on a 4FSK channel; A3: a
	// digital-unknown candidate (data-like audio, digital-undecoded) on a wide 2FSK channel; a
	// checked dPMR label on a 4FSK 6.25 kHz channel. None ever had an analog proof.
	for (const [name, base] of [
		["A2: a checked DMR sync hint, class fsk4-12k5", digital()],
		[
			"a checked dPMR sync hint, class fsk4-6k25",
			digital({
				labels: [{ ...syncHint, protocol: "dpmr" }],
				class: "fsk4-6k25",
				votes: fsk(200, 240, "fsk4-6k25"),
			}),
		],
		[
			"A3: a digital-unknown candidate, class fsk2-wide",
			digital({
				labels: [label("digital-unknown", true, "candidate", recent)],
				class: "fsk2-wide",
				votes: fsk(200, 240, "fsk2-wide"),
			}),
		],
	] as const) {
		it(`${name}: an untoned over is a shadow, discarded as known non-voice`, async () => {
			const h = low(() => base)
			await h.feed(1, false)
			await over(h, "o", 4)
			await h.rec.idle()
			expect(h.ops).toHaveLength(0)
			expect(codes(h)).toEqual([
				"shadow",
				"voiced",
				"discarded:known-non-voice",
			])
		}, 120_000)

		it(`FROZEN: ${name}: an analog proof on the channel keeps the untoned voice at once`, async () => {
			const h = low(() => ({ ...base, analogVoice: () => true }))
			await h.feed(1, false)
			await over(h, "o", 5)
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
			expect(h.timers).toHaveLength(0)
		}, 120_000)

		it(`FROZEN: ${name}: speech over its own CTCSS tone is kept`, async () => {
			const h = low(() => base, 88.5, { syllables: true })
			await h.feed(1, false)
			await over(h, "o", 6)
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
			expect(codes(h)).toEqual(["shadow", "voiced", "classed", "finalized"])
		}, 120_000)
	}

	for (const [name, p] of [
		[
			"no digital proof of the owner (a 4FSK class from spectral votes alone)",
			prior({ class: "fsk4-12k5", votes: fsk(170, 256) }),
		],
		[
			"the sync hint on a co-channel discovery only",
			prior({
				labels: [{ ...syncHint, owner: false }],
				class: "fsk4-12k5",
				votes: fsk(200, 240),
			}),
		],
		[
			"under a third of the owner's votes FSK",
			prior({
				labels: [syncHint],
				class: "analog-fm",
				votes: fsk(70, 240),
			}),
		],
		[
			"fewer than DIGITAL_CHANNEL_MIN_VOTES class votes",
			prior({
				labels: [syncHint],
				class: "fsk4-12k5",
				votes: fsk(3, 3),
			}),
		],
		[
			"an unchecked sync hint, only fsk4-6k25 votes",
			prior({
				labels: [label("dpmr", true, "activity", recent)],
				class: "fsk4-6k25",
				votes: fsk(240, 240, "fsk4-6k25"),
			}),
		],
		[
			"an unchecked DMR sync hint on a 4FSK channel",
			prior({
				labels: [label("dmr", true, "activity", recent)],
				class: "fsk4-12k5",
				votes: fsk(240, 240),
			}),
		],
		[
			"a checked DMR sync hint, fsk4-6k25 votes (no DMR class)",
			prior({
				labels: [syncHint],
				class: "fsk4-6k25",
				votes: fsk(240, 240, "fsk4-6k25"),
			}),
		],
		[
			"a digital-unknown candidate, fsk4-6k25 votes only",
			prior({
				labels: [label("digital-unknown", true, "candidate", recent)],
				class: "fsk4-6k25",
				votes: fsk(240, 240, "fsk4-6k25"),
			}),
		],
		[
			"a checked sync hint 1 ms older than STRONG_PRIOR_TTL_MS",
			prior({
				labels: [{ ...syncHint, at: HARNESS_T0 - STRONG_PRIOR_TTL_MS - 1 }],
				class: "fsk4-12k5",
				votes: fsk(240, 240),
			}),
		],
		[
			"a DMR decode five hours old",
			prior({
				labels: [label("dmr", true, "decoded", hoursAgo)],
				class: "fsk4-12k5",
				votes: fsk(240, 240),
			}),
		],
		[
			"an undated checked sync hint",
			prior({
				labels: [{ ...syncHint, at: null }],
				class: "fsk4-12k5",
				votes: fsk(240, 240),
			}),
		],
	] as const)
		it(`FROZEN: ${name}: suspect only, the untoned voice is held, then kept`, async () => {
			const h = low(() => p)
			await h.feed(1, false)
			await over(h, "o", 5)
			expect(h.ops).toHaveLength(1)
			expect(h.timers.map(t => t.ms)).toEqual([LATE_VERDICT_GRACE_MS])
			await h.fire()
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		}, 120_000)
})

describe("frozen voice: weak or mixed priors never lose a voice", () => {
	it("a mixed repeater (decoded DMR, analog voice heard on the channel) records and keeps the voice at once", async () => {
		const h = low(() => prior({ labels: [label("dmr")], analogVoice: true }))
		await h.feed(1, false)
		await over(h, "o", 5)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.timers).toHaveLength(0)
	}, 120_000)

	for (const [name, p] of [
		["a co-channel DMR decode (PMR446 / DMR446 sharing)", coChannelDmr],
		["a spectral-only fsk4 class", spectral("fsk4-12k5")],
		[
			"a digital-unknown candidate",
			prior({ labels: [label("digital-unknown", true, "candidate")] }),
		],
		[
			"a dsd-fme sync hint (DMR below decoded)",
			prior({ labels: [label("dmr", true, "activity")] }),
		],
	] as const)
		it(`an NFM voice with no CTCSS on a channel whose prior is only ${name} is held, then kept after the grace`, async () => {
			const h = low(() => p)
			await h.feed(1, false)
			await over(h, "o", 5)
			// Held provisional: its operation is open, no finish asked yet.
			expect(h.ops).toHaveLength(1)
			expect(h.ops[0]!.cut).toBeNull()
			expect(h.timers.map(t => t.ms)).toEqual([LATE_VERDICT_GRACE_MS])
			await h.fire()
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
			expect(codes(h)).toContain("finalized")
		}, 120_000)

	it("an NFM voice over a CTCSS tone on a suspect channel is kept at once (no hold)", async () => {
		const h = low(() => spectral("fsk4-12k5"), 88.5)
		await h.feed(1, false)
		await over(h, "o", 6)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.timers).toHaveLength(0)
	}, 120_000)

	it("a channel with no prior keeps its voice at once (no hold)", async () => {
		const h = low(() => null)
		await h.feed(1, false)
		await over(h, "o", 5)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.timers).toHaveLength(0)
	}, 120_000)
})

describe("late verdict within the grace", () => {
	it("a POCSAG decode of the file's own observation landing in the grace discards the held file", async () => {
		const { box, voicePrior } = priorBox(spectral("fsk2-wide"))
		let decode: DecodedLabel | null = null
		const h = low(voicePrior, null, { decodedLabel: () => decode })
		await h.feed(1, false)
		await over(h, "o", 4)
		expect(h.ops[0]!.outcome).toBeNull()
		// The decode lands inside the grace (the timer has not fired yet), citing the burst.
		box.value = prior({ class: "fsk2-wide", labels: [label("pocsag")] })
		decode = { protocol: "pocsag", at: h.now(), observationId: "o" }
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["aborted"])
		expect(codes(h)).toContain("discarded:late-non-voice")
		expect(codes(h)).not.toContain("finalized")
	}, 120_000)

	it("B2: a pager decode on the channel that names no transmission, after another transmission keyed up, keeps a snapshot-classed file", async () => {
		const { box, voicePrior } = priorBox(spectral("fsk2-wide"))
		let decode: DecodedLabel | null = null
		const h = low(voicePrior, null, { decodedLabel: () => decode })
		await h.feed(1, false)
		await over(h, "o", 4)
		// Another transmission on the same channel during the grace.
		h.rec.track(
			input(
				"other",
				snapshot("other", h.engine.liveEdge(), h.engine.liveEdge() + 10, LOW),
				{
					analogFm: false,
					discoveryId: "d_2",
				},
			),
		)
		box.value = prior({ class: "fsk2-wide", labels: [label("pocsag")] })
		decode = { protocol: "pocsag", at: h.now(), observationId: "decode:d_1" }
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("B2: a DMR user keying after an analog over within the grace (decode of the DMR over) never discards the analog file", async () => {
		const { box, voicePrior } = priorBox(coChannelDmr)
		let decode: DecodedLabel | null = null
		const h = low(voicePrior, null, { decodedLabel: () => decode })
		await h.feed(1, false)
		await over(h, "o", 4)
		expect(h.ops[0]!.outcome).toBeNull()
		// The lone discovery now carries the DMR over's decode (merged: the owner's label).
		box.value = prior({ labels: [label("dmr"), label("dmr", false)] })
		decode = { protocol: "dmr", at: h.now(), observationId: "dmr-over" }
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("a strong prior arriving in the grace with no decode of the file itself keeps a snapshot-classed file", async () => {
		const { box, voicePrior } = priorBox(spectral("fsk2-wide"))
		const h = low(voicePrior)
		await h.feed(1, false)
		await over(h, "o", 4)
		box.value = pocsagDecoded
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("a decode landing after the grace ended changes nothing: the file stays finalized", async () => {
		const { box, voicePrior } = priorBox(spectral("fsk2-wide"))
		const h = low(voicePrior)
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.fire()
		await h.rec.idle()
		box.value = pocsagDecoded
		await h.feed(1, false)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("m4: discarding a held file of an ended session notes one decision and reopens nothing", async () => {
		const { box, voicePrior } = priorBox(spectral("fsk2-wide"))
		let decode: DecodedLabel | null = null
		const h = low(voicePrior, null, { decodedLabel: () => decode })
		await h.feed(1, false)
		await over(h, "o", 4)
		expect(h.rec.owns("o")).toBe(false)
		decode = { protocol: "pocsag", at: h.now(), observationId: "o" }
		box.value = pocsagDecoded
		await h.fire()
		await h.rec.idle()
		// Released twice (a stray second grace end, stop): nothing more happens.
		await h.fire()
		await h.rec.stop()
		await h.feed(1, false)
		expect(h.ops).toHaveLength(1)
		expect(h.ops.map(o => o.outcome)).toEqual(["aborted"])
		const ends = codes(h).filter(
			c => c.startsWith("discarded") || c === "finalized",
		)
		expect(ends).toEqual(["discarded:late-non-voice"])
		expect(h.rec.owns("o")).toBe(false)
	}, 120_000)

	it("a second provisional file on the source (past provisionalRoom(2) = 1) ends the first one's grace (kept)", async () => {
		const h = low(() => spectral("fsk2-wide"))
		await h.feed(1, false)
		await over(h, "a", 4)
		expect(h.ops.map(o => o.outcome)).toEqual([null])
		await h.feed(3, false)
		await over(h, "b", 4)
		await h.feed(0.5, false)
		// At the bound one is held; the second hold released the first.
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized", null])
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized", "finalized"])
	}, 120_000)

	it("M2: a small budget still records 2 at once (the floor): a file under a suspect prior is held (provisionalRoom(2) = 1) and the next voice is recorded whole", async () => {
		// cpuBudgetCores 0.3 at 96 kHz: floor(0.5 × 0.3 × 1000 / (50 + 9 × 0.096)) = floor(2.95) = 2.
		expect(widebandRecordingCap(LOW_FS, 0.3)).toBe(2)
		const h = low(() => spectral("fsk2-wide"), null, { budget: 0.3 })
		await h.feed(1, false)
		await over(h, "a", 4)
		expect(h.timers.filter(t => t.live)).toHaveLength(1)
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(h.rec.activeOn("rtl")).toBe(0)
		await over(h, "b", 4)
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized", "finalized"])
		expect(refusals(h)).not.toContain("refused:slots")
		// Its whole over: 4 s + 0.3 s pre-roll at least.
		expect(h.ops[1]!.frames / 8000).toBeGreaterThanOrEqual(4.25)
	}, 120_000)

	/**
	 * At a limit of 2 (no CPU reading: the floor, whatever the budget's cap): a file held on the
	 * channel, a live session on a second channel, then a candidate on a third channel finding
	 * both slots taken.
	 */
	const fullSource = async (
		candidate: Partial<WidebandTrackInput>,
		strong = false,
	) => {
		const h = low(id =>
			strong && id === "d_c" ? pocsagDecoded : spectral("fsk2-wide"),
		)
		await h.feed(1, false)
		await over(h, "a", 4)
		expect(h.ops.map(o => o.outcome)).toEqual([null])
		const on = h.engine.liveEdge()
		const at = (id: string, hz: number, extra: Partial<WidebandTrackInput>) =>
			h.rec.track(
				input(id, snapshot(id, on, h.engine.liveEdge(), { centreHz: hz }), {
					discoveryId: `d_${id}`,
					...extra,
				}),
			)
		await h.feed(0.3, false, () => at("b", 100_000_000 - 20_000, {}))
		expect(h.rec.activeOn("rtl")).toBe(2)
		await h.feed(0.5, false, () => {
			at("b", 100_000_000 - 20_000, {})
			at("c", 100_000_000 - 5_000, candidate)
		})
		return h
	}

	for (const [name, candidate] of [
		[
			"an unclassed shadow (weak NFM read as a narrow digital class)",
			{ analogFm: false, shadowAllowed: true, spectralDigital: true },
		],
		[
			"an unclassed shadow with no spectral class",
			{ analogFm: false, shadowAllowed: true },
		],
		["a track classed analog-fm", {}],
	] as const)
		it(`M2: at a cap of 2, ${name} finding every slot taken ends the held file's grace (kept) and is then recorded`, async () => {
			const h = await fullSource(candidate)
			expect(h.ops[0]!.outcome).toBe("finalized")
			expect(h.rec.owns("c")).toBe(true)
			expect(
				h.rec
					.diagnostics()
					.recent.filter(d => d.observationId === "c")
					.map(d => d.code)[0],
			).toMatch(/^(?:started|shadow)$/)
		}, 120_000)

	it("M2: a candidate known non-voice (a shadow under a strong prior) never ends a hold: it waits for the slot", async () => {
		const h = await fullSource({ analogFm: true }, true)
		// d_c's pager decode makes c a tone-required shadow: the held file stays held.
		expect(h.ops[0]!.outcome).toBeNull()
		expect(h.rec.owns("c")).toBe(false)
		expect(refusals(h)).toContain("refused:slots")
		await h.fire()
		await h.rec.idle()
		expect(h.ops[0]!.outcome).toBe("finalized")
	}, 120_000)

	it("stop ends every grace: a held file is finished, its final verdict applied", async () => {
		const h = low(() => spectral("fsk2-wide"))
		await h.feed(1, false)
		await over(h, "o", 4)
		await h.rec.stop()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)
})

/**
 * Two transmissions on one channel: `a` for `aSeconds`, closed at its end, `gap` s of quiet,
 * `beforeB` (a decode landing, the prior changing), then `b` for `bSeconds` (joining `a`'s session
 * only inside its 2 s hang), closed 600 ms late, then 3.5 s of quiet.
 */
async function twoOvers(
	h: Harness,
	a: string,
	aSeconds: number,
	gap: number,
	b: string,
	bSeconds: number,
	beforeB?: () => void,
): Promise<void> {
	const one = async (id: string, seconds: number) => {
		const on = h.engine.liveEdge()
		await h.feed(seconds, true, () => {
			const edge = h.engine.liveEdge()
			if (edge - on >= 0.1 * h.fs)
				h.rec.track(input(id, snapshot(id, on, edge, LOW)))
		})
		return { on, end: h.engine.liveEdge() }
	}
	const ta = await one(a, aSeconds)
	h.rec.closed(a, snapshot(a, ta.on, ta.end, LOW), null, {
		analogFm: true,
		discoveryId: "d_1",
	})
	await h.feed(gap, false)
	beforeB?.()
	const tb = await one(b, bSeconds)
	await h.feed(0.6, false)
	h.rec.closed(b, snapshot(b, tb.on, tb.end, LOW), null, {
		analogFm: true,
		discoveryId: "d_1",
	})
	await h.feed(3.5, false)
}

describe("joined transmissions and late verdicts", () => {
	it("M1: a pager owner burst (read analog-fm), an analog reply joined in its hang, the owner's decode landing in the grace: the reply's audio survives", async () => {
		const { box, voicePrior } = priorBox(spectral("fsk2-wide"))
		let decode: DecodedLabel | null = null
		const h = low(voicePrior, null, { decodedLabel: () => decode })
		await h.feed(1, false)
		await twoOvers(h, "o", 3, 0.2, "r", 4)
		// The owner's decode lands (the store's prior turns strong), citing the burst.
		box.value = pocsagDecoded
		decode = { protocol: "pocsag", at: h.now(), observationId: "o" }
		await h.fire()
		await h.rec.idle()
		const kept = h.ops.filter(o => o.outcome === "finalized")
		// The reply's whole 4 s is in a kept file.
		expect(kept.length).toBeGreaterThanOrEqual(1)
		expect(kept[0]).toMatchObject({ content: "unknown", possibleSpeech: true })
		// The vetoed owner is audible in the WAV. Only the reply dates the signal.
		expect(kept[0]?.signal?.durationMs).toBe(4000)
		expect(Math.max(...kept.map(o => o.frames)) / 8000).toBeGreaterThanOrEqual(
			4,
		)
		expect(codes(h)).not.toContain("discarded:late-non-voice")
	}, 120_000)

	it("without a joined voice the owner's decode in the grace still discards its file late", async () => {
		const { box, voicePrior } = priorBox(spectral("fsk2-wide"))
		let decode: DecodedLabel | null = null
		const h = low(voicePrior, null, { decodedLabel: () => decode })
		await h.feed(1, false)
		await over(h, "o", 3)
		box.value = pocsagDecoded
		decode = { protocol: "pocsag", at: h.now(), observationId: "o" }
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["aborted"])
		expect(codes(h)).toContain("discarded:late-non-voice")
	}, 120_000)

	it("item 5: a burst keying up in an earlier burst's hang after the channel's pager decode landed is a shadow: its file is discarded as known non-voice", async () => {
		const { box, voicePrior } = priorBox(null)
		const h = low(voicePrior)
		await h.feed(1, false)
		await twoOvers(h, "p0", 4, 1.9, "p1", 4, () => {
			// Roll at 6.9 s (0.7 + 6.2), so the joined reply still has its own file.
			shortRoll(h, 6.2)
			box.value = pocsagDecoded
		})
		await h.fire()
		await h.rec.idle()
		// p0's file (kept: nothing marked the channel when it ran); p1's discarded.
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized", "aborted"])
		expect(codes(h)).toContain("discarded:known-non-voice")
		// p1 joined p0's session (no session of its own was started or shadowed).
		expect(codes(h)).not.toContain("shadow")
		expect(codes(h).filter(c => c === "started")).toHaveLength(1)
	}, 120_000)

	it("after the hang a pager burst starts its own shadow and never opens a writer", async () => {
		const { box, voicePrior } = priorBox(null)
		const h = low(voicePrior)
		await h.feed(1, false)
		await twoOvers(h, "p0", 4, 2.1, "p1", 4, () => {
			box.value = pocsagDecoded
		})
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => [o.input.observationId, o.outcome])).toEqual([
			["p0", "finalized"],
		])
		const second = h.rec
			.diagnostics()
			.recent.filter(d => d.observationId === "p1")
		expect(second.map(d => d.code)).toContain("shadow")
		expect(second.map(d => d.code)).toContain("discarded:known-non-voice")
		expect(codes(h).filter(c => c === "started")).toHaveLength(1)
	}, 120_000)

	it("FROZEN: speech over a CTCSS tone keying up just after a pager-decoded channel's hang is kept", async () => {
		const { box, voicePrior } = priorBox(null)
		const h = low(voicePrior, 88.5, { syllables: true })
		await h.feed(1, false)
		await twoOvers(h, "p0", 4, 2.1, "v", 6, () => {
			box.value = pocsagDecoded
		})
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized", "finalized"])
	}, 120_000)

	it("a new transmission's files are judged on the prior when it keyed up: a lapsed co-channel pager decode (past OWNER_DEDICATED_PRIOR_TTL_MS) only holds them, then keeps them", async () => {
		const lapsed = prior({
			labels: [
				label(
					"pocsag",
					false,
					"decoded",
					HARNESS_T0 - OWNER_DEDICATED_PRIOR_TTL_MS - 1,
				),
			],
		})
		const { box, voicePrior } = priorBox(null)
		const h = low(voicePrior)
		await h.feed(1, false)
		await twoOvers(h, "p0", 4, 2.1, "p1", 4, () => {
			box.value = lapsed
		})
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized", "finalized"])
	}, 120_000)
})

describe("the content check: a file on a digital-looking channel whose audio is a steady buzz", () => {
	// Feature: speech content check (speech-content.ts, finishVerdict's notSpeech).
	/**
	 * A 4FSK over (4 800 Bd, DMR-like deviation) whose snapshots read analog-fm: 6 s of data, after
	 * `voiceSeconds` of the harness's own (syllabic) source.
	 */
	async function dataOver(h: Harness, voiceSeconds = 0): Promise<void> {
		const fsk = new FskSource({
			fs: h.fs,
			offsetHz: LOW_OFFSET,
			levelsHz: [-1_944, -648, 648, 1_944],
		})
		const chunk = h.fs / 40
		await h.feed(1, false)
		const onset = h.engine.liveEdge()
		const voiceChunks = Math.round(voiceSeconds * 40)
		const end = onset + (voiceSeconds + 6) * h.fs
		for (let i = 0; i < voiceChunks + 240; i++) {
			h.engine.write(
				i < voiceChunks ? h.src.next(chunk, true) : fsk.next(chunk, true),
			)
			const edge = h.engine.liveEdge()
			if (edge - onset >= 0.1 * h.fs)
				h.rec.track(input("o", snapshot("o", onset, Math.min(edge, end), LOW)))
			await h.pump()
		}
		await h.feed(0.6, false)
		h.rec.closed("o", snapshot("o", onset, end, LOW), null, {
			analogFm: true,
			discoveryId: "d_1",
		})
		await h.feed(3.5, false)
	}

	/** The owner's own DMR decode, dated now: backed digital evidence (a suspect lone merge). */
	const ownDmr = () => prior({ labels: [label("dmr")] })

	/**
	 * dataOver, but the tuner retunes away 5 s into the data while the track is still on the air
	 * (cut epoch-changed), and the track's close comes after it, cut by the service.
	 */
	async function retunedDataOver(h: Harness): Promise<void> {
		const fsk = new FskSource({
			fs: h.fs,
			offsetHz: LOW_OFFSET,
			levelsHz: [-1_944, -648, 648, 1_944],
		})
		const chunk = h.fs / 40
		await h.feed(1, false)
		const onset = h.engine.liveEdge()
		for (let i = 0; i < 200; i++) {
			h.engine.write(fsk.next(chunk, true))
			const edge = h.engine.liveEdge()
			if (edge - onset >= 0.1 * h.fs)
				h.rec.track(input("o", snapshot("o", onset, edge, LOW)))
			await h.pump()
		}
		const end = h.engine.liveEdge()
		h.engine.epoch = {
			...h.engine.epoch,
			epoch: h.engine.epoch.epoch + 1,
			startSample: end,
		}
		await h.feed(0.5, false)
		h.rec.closed("o", snapshot("o", onset, end, LOW), "epoch-changed", {
			analogFm: true,
			discoveryId: "d_1",
		})
		await h.feed(3.5, false)
	}

	it("a retune that ends the over does not bypass the content check: the buzz cut epoch-changed is discarded:not-speech", async () => {
		const h = lowPrior(ownDmr)
		await retunedDataOver(h)
		await h.fire()
		await h.rec.idle()
		expect(codes(h)).toContain("discarded:not-speech")
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
		expect(h.ops.map(o => o.cancelled)).toEqual(["cancelled"])
	}, 120_000)

	it("FROZEN: the same retune with no prior keeps the file, marked cut epoch-changed", async () => {
		const h = lowPrior(() => null)
		await retunedDataOver(h)
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => [o.cut, o.outcome])).toEqual([
			["epoch-changed", "finalized"],
		])
	}, 120_000)

	it("ownDmrHint (live shape): a channel whose last DMR hint is hours old admits the over normally; its own hint lands on the air; repeated on 2 other overs of a DMR-class channel, it opens the content check: discarded:not-speech", async () => {
		const hint = (observationId: string, at: number, colourCode = false) => ({
			protocol: "dmr" as const,
			at,
			checked: false,
			colourCode,
			observationId,
		})
		const hours = 3_600_000
		// The earlier overs' syncs read colour code 7 (live shape); the own over's need not.
		const history = [
			hint("o-a", HARNESS_T0 - 9 * hours, true),
			hint("o-b", HARNESS_T0 - 6 * hours, true),
		]
		const dmrChannel = (proofs: typeof history): VoicePrior => ({
			...prior({
				labels: [label("dmr", true, "decoded", HARNESS_T0 - 30 * hours)],
				class: "fsk4-12k5",
				votes: { total: 256, votes: { "fsk4-12k5": 231, "analog-fm": 25 } },
			}),
			digitalProofs: () => proofs,
			digitalSeenAt: () => Math.max(...proofs.map(p => p.at)),
		})
		const { box, voicePrior } = priorBox(dmrChannel(history))
		const h = lowPrior(voicePrior)
		let i = 0
		const realTrack = h.rec.track.bind(h.rec)
		h.rec.track = (t: WidebandTrackInput) => {
			// 3 s into the over its own decoder syncs (dsd-fme, no verified content).
			if (++i === 120)
				box.value = dmrChannel([...history, hint("o", HARNESS_T0)])
			realTrack(t)
		}
		await dataOver(h)
		await h.fire()
		await h.rec.idle()
		expect(codes(h)).toEqual(["started", "voiced", "discarded:not-speech"])
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
	}, 120_000)

	it("B1: backed evidence (the owner's own DMR decode): discarded:not-speech at its finish, nothing kept, no hold", async () => {
		const h = lowPrior(ownDmr)
		await dataOver(h)
		await h.rec.idle()
		expect(codes(h)).toContain("discarded:not-speech")
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
		expect(h.timers).toHaveLength(0)
	}, 120_000)

	it("B1: backedClass (two channel-tier digital observations of the discovery): discarded:not-speech", async () => {
		// Two channel-tier digital observations of the discovery: backedClass (DigitalClassLedger).
		const h = lowPrior(() => prior({}))
		await h.feed(1, false)
		for (let k = 0; k < 2; k++)
			h.rec.track(
				input(`o_dig${k}`, snapshot(`o_dig${k}`, 0, 100, LOW), {
					analogFm: false,
					nonAnalog: true,
					digitalClass: true,
				}),
			)
		await dataOver(h)
		await h.rec.idle()
		expect(codes(h)).toContain("discarded:not-speech")
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
	}, 120_000)

	for (const [name, p] of [
		["a spectral-only class (fsk4-12k5)", spectral("fsk4-12k5")],
		["a spectral-only class (gmsk-narrow)", spectral("gmsk-narrow")],
		["a co-channel DMR decode", coChannelDmr],
		["the owner's ism decode", prior({ labels: [label("ism")] })],
		["the owner's LoRa decode", prior({ labels: [label("lora")] })],
	] as const)
		it(`B1: ${name} only (suspect, unbacked): no content check, the buzz is held, then kept`, async () => {
			const h = lowPrior(() => p)
			await dataOver(h)
			expect(h.timers.map(t => t.ms)).toEqual([LATE_VERDICT_GRACE_MS])
			await h.fire()
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
			expect(codes(h)).not.toContain("discarded:not-speech")
		}, 120_000)

	it("M2: a classed session's roll-over file is never content-checked: voice, then a steady buzz past WIDEBAND_MAX_FILE_MS, both files kept", async () => {
		const h = lowPrior(ownDmr, null, { syllables: true })
		// The voice ends 1 s before the roll-over: the next file is the buzz alone.
		await dataOver(h, WIDEBAND_MAX_FILE_MS / 1000 - 1)
		await h.fire()
		await h.rec.idle()
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => [o.cut, o.outcome])).toEqual([
			["duration-limit", "finalized"],
			["completed", "finalized"],
		])
		expect(codes(h)).not.toContain("discarded:not-speech")
	}, 120_000)

	it("the same audio with no prior is kept at once (no content check)", async () => {
		const h = lowPrior(() => null)
		await dataOver(h)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(codes(h)).not.toContain("discarded:not-speech")
	}, 120_000)

	it("FROZEN: the same audio on a channel with analog voice heard is kept at once", async () => {
		const h = lowPrior(() =>
			prior({ labels: [label("dmr", true, "activity")], analogVoice: true }),
		)
		await dataOver(h)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("FROZEN: an untoned syllabic NFM voice on the same suspect channel is held, then kept", async () => {
		const h = low(() => spectral("fsk4-12k5"), null, { syllables: true })
		await h.feed(1, false)
		await over(h, "o", 6)
		expect(h.timers.map(t => t.ms)).toEqual([LATE_VERDICT_GRACE_MS])
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		expect(codes(h)).not.toContain("discarded:not-speech")
	}, 120_000)
})

describe("a capcode twin admitted before its discovery is known", () => {
	// Feature: recording-verdict, the per-channel pager prior (docs/engineering/scanner-rules.md#known-digital-or-paging-channels).
	/** The prior only a known discovery reads: a pager channel (the channel memo). */
	const channelPager = (id: string): VoicePrior | null =>
		id === "d_1" ? pocsagDecoded : null

	it("its first burst, tracked with no discovery and bound to a pager channel's twin at its close: nothing written", async () => {
		const h = low(channelPager)
		await h.feed(1, false)
		await over(h, "o", 4, { discoveryId: null })
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
		expect(codes(h)).toContain("discarded:known-non-voice")
	}, 120_000)

	it("FROZEN: speech over a CTCSS tone admitted the same way: kept", async () => {
		const h = low(channelPager, 88.5, { syllables: true })
		await h.feed(1, false)
		await over(h, "o", 6, { discoveryId: null })
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("no prior on the discovery it binds to: kept as before", async () => {
		const h = low(() => null)
		await h.feed(1, false)
		await over(h, "o", 4, { discoveryId: null })
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)
})

describe("a no-voice channel: 52 analog trials, none heard, no analog proof", () => {
	// Feature: recording-verdict, channels whose trials never heard voice (docs/engineering/scanner-rules.md#channels-whose-trials-never-heard-voice).
	const noVoice = (heardN = 0, analogVoice = false): VoicePrior => ({
		...prior({ class: "analog-fm", analogVoice }),
		analogTrials: () => ({ attempts: 52, decoded: heardN }),
	})
	/**
	 * One analog-fm over of `seconds` of 4FSK data (it passes the voice gate and measures as no
	 * speech: what the no-voice channels' noise files look like to the check), closed, then quiet.
	 */
	async function noiseOver(h: Harness, seconds: number): Promise<void> {
		const fsk = new FskSource({
			fs: h.fs,
			offsetHz: LOW_OFFSET,
			levelsHz: [-1_944, -648, 648, 1_944],
		})
		const chunk = h.fs / 40
		/** `n` chunks of the data carrier, the over tracked while `track`. */
		const data = async (n: number, track: boolean): Promise<void> => {
			for (let i = 0; i < n; i++) {
				h.engine.write(fsk.next(chunk, true))
				const edge = h.engine.liveEdge()
				if (track && edge - onset >= 0.1 * h.fs)
					h.rec.track(
						input("o", snapshot("o", onset, Math.min(edge, end), LOW)),
					)
				await h.pump()
			}
		}
		// The carrier is up before and after the track (its pre-roll and hang are the same data).
		let onset = 0
		let end = 0
		await data(40, false)
		onset = h.engine.liveEdge()
		end = onset + seconds * h.fs
		await data(seconds * 40, true)
		await data(24, false)
		h.rec.closed("o", snapshot("o", onset, end, LOW), null, {
			analogFm: true,
			discoveryId: "d_1",
		})
		await data(140, false)
	}

	for (const seconds of [2, 4, 9])
		it(`a ${seconds} s file with no speech in it: discarded (not speech), at once`, async () => {
			const h = lowPrior(() => noVoice())
			await noiseOver(h, seconds)
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
			expect(codes(h)).toContain("discarded:not-speech")
			expect(h.timers).toHaveLength(0)
		}, 120_000)

	it("FROZEN: a speech-like over (syllables) on that channel: kept", async () => {
		const h = low(() => noVoice(), null, { syllables: true })
		await h.feed(1, false)
		await over(h, "o", 3)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("FROZEN: speech over a CTCSS tone on that channel: kept", async () => {
		const h = low(() => noVoice(), 88.5, { syllables: true })
		await h.feed(1, false)
		await over(h, "o", 3)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	/**
	 * noiseOver with a second burst of the same carrier tracked as observation `j` (classed
	 * analog-fm by its snapshot, joined to the session) in the middle of the over: a busy channel's
	 * next burst. `channelObservation` says whether `j` is the channel's own.
	 */
	async function joinedNoiseOver(h: Harness, seconds: number): Promise<void> {
		const fsk = new FskSource({
			fs: h.fs,
			offsetHz: LOW_OFFSET,
			levelsHz: [-1_944, -648, 648, 1_944],
		})
		const chunk = h.fs / 40
		let onset = 0
		let end = 0
		let jOnset = 0
		const data = async (n: number, track: boolean): Promise<void> => {
			for (let i = 0; i < n; i++) {
				h.engine.write(fsk.next(chunk, true))
				const edge = h.engine.liveEdge()
				if (track && edge - onset >= 0.1 * h.fs)
					h.rec.track(
						input("o", snapshot("o", onset, Math.min(edge, end), LOW)),
					)
				if (track && edge - onset >= h.fs) {
					if (jOnset === 0) jOnset = edge
					h.rec.track(input("j", snapshot("j", jOnset, edge, LOW)))
				}
				await h.pump()
			}
		}
		await data(40, false)
		onset = h.engine.liveEdge()
		end = onset + seconds * h.fs
		await data(seconds * 40, true)
		await data(24, false)
		h.rec.closed("j", snapshot("j", jOnset, end, LOW), null, {
			analogFm: true,
			discoveryId: "d_1",
		})
		h.rec.closed("o", snapshot("o", onset, end, LOW), null, {
			analogFm: true,
			discoveryId: "d_1",
		})
		await data(140, false)
	}

	it("a joined burst of the channel itself (its own spectral analog-fm class) does not exempt the file: discarded", async () => {
		const h = lowPrior(() => ({ ...noVoice(), channelObservation: () => true }))
		await joinedNoiseOver(h, 4)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
		expect(codes(h)).toContain("discarded:not-speech")
	}, 120_000)

	it("FROZEN: a joined observation of another discovery (another transmission's voice) keeps the file", async () => {
		const h = low(() => ({
			...noVoice(),
			channelObservation: () => false,
		}))
		await joinedNoiseOver(h, 4)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("a joined observation the store does not index (never stored, retracted or trimmed) does not exempt the file: discarded", async () => {
		const h = lowPrior(() => ({
			...noVoice(),
			channelObservation: () => false,
			knownObservation: () => false,
		}))
		await joinedNoiseOver(h, 4)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
		expect(codes(h)).toContain("discarded:not-speech")
	}, 120_000)

	it("FROZEN: a joined observation the store indexes under another discovery still keeps the file", async () => {
		const h = low(() => ({
			...noVoice(),
			channelObservation: () => false,
			knownObservation: () => true,
		}))
		await joinedNoiseOver(h, 4)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("one stray heard trial of 52 (under 2 heard): still a no-voice channel, the file is discarded", async () => {
		const h = lowPrior(() => noVoice(1))
		await noiseOver(h, 4)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
		expect(codes(h)).toContain("discarded:not-speech")
	}, 120_000)

	for (const [name, p] of [
		["two trials heard (2 of 52, over 2 %)", noVoice(2)],
		["analog proof on the channel", noVoice(0, true)],
		["no trial memory (a fresh channel)", prior({ class: "analog-fm" })],
	] as const)
		it(`${name}: the same file is kept`, async () => {
			const h = lowPrior(() => p)
			await noiseOver(h, 4)
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		}, 120_000)
})
