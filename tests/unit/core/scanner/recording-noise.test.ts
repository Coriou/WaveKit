/** Recording admission on synthetic audio, including partial windows and gaps. */
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import { mulberry32 } from "../../../mocks/scanner/signals.js"
import {
	finishPath,
	noiseFacts,
	noiseRuleJudges,
	quarantineNoise,
	type FinishInput,
	type VoicePrior,
} from "../../../../src/core/scanner/channel/recording-verdict.js"
import {
	ADMISSION_PARTIAL,
	admissionNoise,
	SPEECH_FRAME_SAMPLES,
	SpeechContentMeter,
	speechHeard,
} from "../../../../src/core/scanner/channel/speech-content.js"
import {
	CONTENT_CASES,
	contentAudio,
	HARD_SPEECH_CASES,
} from "./speech-content-fixtures.js"

const base: FinishInput = {
	prior: null,
	backedClass: false,
	ownTone: false,
	snapshotClassed: true,
	decodedOwn: false,
	joinedVoice: false,
	notSpeech: false,
	speechHeard: true,
	final: false,
	now: 1_700_000_000_000,
}
const proven: VoicePrior = {
	labels: [],
	class: "analog-fm",
	analogVoice: () => true,
	channelObservation: id => id === "own",
	knownObservation: id => id !== "transient",
}
const unproven: VoicePrior = { ...proven, analogVoice: () => false }
const noise = { enabled: true, noise: true, periodicShare: 0.02 }

function measure(pcm: Int16Array) {
	const meter = new SpeechContentMeter({ quieting: true })
	meter.push(pcm)
	const c = meter.result()
	const quieting = meter.quieting()
	const share = quieting?.quietedPeriodicShare ?? null
	return {
		frames: c.levelFrames,
		c,
		admission: {
			enabled: true,
			noise: admissionNoise(c, undefined, share),
			partialNoise: admissionNoise(c, ADMISSION_PARTIAL, share),
			periodicShare: c.periodicShare,
			quieting,
		},
	}
}

// A 100 ms lull in open hiss can be 77–78 dB on the second-difference
// scale even with a 90th percentile near 82 dB. Insert silence on whole
// 32 ms frame boundaries so it cannot make up the minimum frame count.
function hiss(frames: number, gap: boolean) {
	const random = mulberry32(47)
	const pcm = new Int16Array((frames + (gap ? 5 : 0)) * SPEECH_FRAME_SAMPLES)
	for (let i = 0; i < pcm.length; i++) {
		if (gap && i >= 6400 && i < 7680) continue
		const sigma = i >= 1600 && i < 2400 ? 3050 : 4950
		pcm[i] = Math.round((random() - 0.5) * Math.sqrt(12) * sigma)
	}
	return pcm
}

describe("noise quarantine from the first file", () => {
	it("requires 47 measured frames for ordinary hiss across gaps and roll-overs", () => {
		for (const frames of [46, 47, 93, 94])
			for (const gap of [false, true]) {
				const { frames: heard, c, admission } = measure(hiss(frames, gap))
				expect(heard).toBe(frames)
				expect(admission.noise).toBe(frames < 94 ? null : true)
				const { partialNoise, ...shared } = admission
				expect(partialNoise).toBe(frames < 47 ? null : true)
				expect(admission.quieting?.quietedRun).toBe(false)
				const recorded = { ...shared, recordedSpeech: c }
				const expected = frames < 47 ? "finish" : "discarded:noise"
				for (const prior of [null, unproven, proven])
					for (const rollOver of [false, true]) {
						const input = { ...base, prior, rollOver }
						expect(finishPath({ ...input, admission }).verdict).toBe(expected)
						expect(finishPath({ ...input, admission: recorded }).verdict).toBe(
							expected,
						)
					}
			}
	})

	it("only a known other transmission exempts a joined file", () => {
		for (const [id, kept] of [
			["own", false],
			["transient", false],
			["other", true],
		] as const) {
			const path = finishPath({
				...base,
				prior: proven,
				admission: noise,
				joinedVoice: true,
				joinedVoiceIds: [id],
			})
			expect(path.verdict).toBe(kept ? "finish" : "discarded:noise")
		}
	})

	it("preserves own decodes and both kinds of tone evidence", () => {
		const file = { ...base, prior: proven, admission: noise }
		expect(finishPath({ ...file, ownTone: true }).reason).toBe("own-tone")
		expect(finishPath({ ...file, decodedTone: true }).verdict).toBe("finish")
		expect(finishPath({ ...file, decodedOwn: true }).reason).toBe(
			"late-non-voice",
		)
		expect(
			finishPath({ ...file, decodedOwn: true, joinedVoice: true }).reason,
		).toBe("joined-decode")
	})

	it("quarantines judged noise before a no-voice discard", () => {
		const prior = {
			...unproven,
			analogTrials: () => ({ attempts: 20, decoded: 0 }),
		}
		const file = { ...base, prior, speechHeard: false }
		expect(finishPath(file).reason).toBe("no-voice")
		expect(finishPath({ ...file, admission: noise }).reason).toBe("noise")
	})

	it("applies tone and carrier protections to partial windows even without proof", () => {
		const partial = { ...noise, noise: null, partialNoise: true }
		for (const quieting of [
			{ quietedRun: true, quietedPeriodicShare: null },
			{ quietedRun: false, quietedPeriodicShare: 0.1 },
		])
			expect(
				finishPath({ ...base, admission: { ...partial, quieting } }).reason,
			).toBe("prior-none")
		expect(
			finishPath({ ...base, admission: partial, decodedTone: true }).reason,
		).toBe("prior-none")
		expect(
			finishPath({ ...base, admission: { ...partial, enabled: false } }).reason,
		).toBe("prior-none")
	})

	it("keeps the previous whole-window check when the partial rule abstains", () => {
		const admission = { ...noise, periodicShare: 0.1 }
		expect(noiseRuleJudges(admission, false)).toBe(false)
		expect(finishPath({ ...base, admission, prior: unproven }).reason).toBe(
			"noise",
		)
		expect(finishPath({ ...base, admission, prior: proven }).reason).toBe(
			"prior-none",
		)
	})

	// Feature: noise-recordings, Property 1: proven-voice noise rule
	// Validates: Requirements 1
	it("protects a quieted run or a pitched share of 10% on the quieted carrier or whole file", () => {
		const share = fc.constantFrom(null, 0, 0.099, 0.1, 0.25)
		fc.assert(
			fc.property(
				share,
				share,
				fc.boolean(),
				fc.boolean(),
				(periodicShare, quietedPeriodicShare, quietedRun, decodedTone) => {
					const admission = {
						...noise,
						periodicShare,
						quieting: { quietedPeriodicShare, quietedRun },
					}
					const judged =
						!decodedTone &&
						periodicShare !== null &&
						periodicShare < 0.1 &&
						!quietedRun &&
						(quietedPeriodicShare === null || quietedPeriodicShare < 0.1)
					expect(noiseRuleJudges(admission, decodedTone)).toBe(judged)
					expect(
						finishPath({ ...base, prior: proven, admission, decodedTone })
							.verdict,
					).toBe(judged ? "discarded:noise" : "finish")
				},
			),
			{ numRuns: 200 },
		)
	})
})

for (const seconds of [1.6, 2.5]) {
	it(`measures ${seconds} s of demodulated noise without requiring a previous call`, () => {
		const { admission } = measure(
			contentAudio(
				{ waveform: { kind: "silent" }, cnrDb: 30, carrier: false },
				seconds,
			),
		)
		expect(admission.noise).toBeNull()
		expect(finishPath({ ...base, admission }).reason).toBe("noise")
	}, 120_000)
	it(`measures ${seconds} s of weak synthetic speech at 9 dB CNR`, () => {
		const { admission } = measure(
			contentAudio(
				{ waveform: { kind: "speech", pauses: "short" }, cnrDb: 9 },
				seconds,
			),
		)
		expect(admission.noise).toBeNull()
		expect(finishPath({ ...base, admission }).verdict).toBe("finish")
	}, 120_000)
}

describe("noise decisions from measured levels", () => {
	function file(
		levelFrames: number,
		spread: number,
		floor: number,
		pitch = 0,
		burst = 0,
	) {
		const c = {
			frames: levelFrames,
			levelFrames,
			maxRangeDb: spread,
			maxWindowSpreadDb: spread,
			minWindowP10Dbfs: floor,
			periodicShare: pitch,
			maxBurstFrames: burst,
			maxLoudPitchShare: 0,
			maxTopSpreadDb: levelFrames >= 94 ? 2 : 0,
			maxLoudLevelDbfs: levelFrames >= 94 ? -7 : -Infinity,
		}
		return {
			...base,
			speechHeard: speechHeard(c),
			recorded: { enabled: true, noise: admissionNoise(c), recordedSpeech: c },
			admission: {
				enabled: true,
				noise: admissionNoise(c),
				partialNoise: admissionNoise(c, ADMISSION_PARTIAL),
				periodicShare: pitch,
				quieting: { quietedRun: false, quietedPeriodicShare: null },
			},
		}
	}

	const overlap = {
		prior: unproven,
		joinedVoice: true,
		joinedVoiceIds: ["own", "transient", "other"],
	}

	it("quarantines whole-window hiss despite an indexed overlap when no pitch or word was heard", () => {
		const hiss = file(248, 9, -16)
		expect(hiss.admission.noise).toBe(true)
		expect(finishPath(hiss).reason).toBe("noise")
		const joined = { ...hiss, ...overlap }
		expect(finishPath(joined)).toMatchObject({
			joinedOther: true,
			strength: "none",
			reason: "prior-none",
			speechHeard: true,
		})
		const written = { ...joined, admission: hiss.recorded }
		expect(finishPath(written).verdict).toBe("discarded:noise")
		expect(finishPath({ ...written, decodedTone: true }).verdict).toBe("finish")
		expect(finishPath({ ...written, ownTone: true }).reason).toBe("own-tone")
	})

	it("preserves the join on partials, on any pitch or word and in the unproven fallback", () => {
		for (const { recorded: admission } of [
			file(46, 3.6, -11),
			file(93, 3, -11),
			file(248, 9, -16, 1 / 248),
			file(248, 9, -16, 0, 3),
			file(248, 9, -16, 0.15),
		]) {
			expect(finishPath({ ...base, admission }).verdict).toBe("discarded:noise")
			expect(finishPath({ ...base, ...overlap, admission }).verdict).toBe(
				"finish",
			)
		}
		for (const quieting of [
			{ quietedRun: true, quietedPeriodicShare: null },
			{ quietedRun: false, quietedPeriodicShare: 0.1 },
		]) {
			const admission = { ...file(94, 9, -16).recorded, quieting }
			expect(finishPath({ ...base, ...overlap, admission }).verdict).toBe(
				"finish",
			)
		}
	})

	it("a partial window with too much spread for hiss waits out a suspect prior", () => {
		const input = {
			...file(92, 12.3, -19, 1 / 92),
			prior: { ...unproven, class: "fsk4-12k5" as const },
		}
		expect(input.admission).toMatchObject({ noise: null, partialNoise: false })
		expect(finishPath(input).verdict).toBe("hold")
		expect(finishPath({ ...input, final: true })).toMatchObject({
			strength: "suspect",
			reason: "final",
			speechHeard: true,
		})
		const written = { ...input, admission: input.recorded }
		expect(finishPath(written).verdict).toBe("hold")
		expect(finishPath({ ...written, final: true }).reason).toBe("final")
	})

	it("quarantines very loud flat hiss one frame below the usual minimum only after recording", () => {
		const input = file(46, 3.6, -11)
		expect(input.admission).toMatchObject({ noise: null, partialNoise: null })
		expect(finishPath(input)).toMatchObject({
			reason: "prior-none",
			speechHeard: false,
		})
		const path = finishPath({ ...input, admission: input.recorded })
		expect(path.verdict).toBe("discarded:noise")
		expect(
			noiseFacts(path, input.recorded.recordedSpeech, { targetHz: 1 }).branch,
		).toBe("noise")
	})

	it("requires loud partials and retains tone, carrier and setting guards", () => {
		for (const { recorded: admission } of [
			file(39, 3, -10),
			file(46, 5, -12),
			file(46, 3, -11),
			file(46, 3, -10, 1 / 46),
			file(46, 3, -10, 0, 3),
		])
			expect(finishPath({ ...base, admission }).verdict).toBe("finish")
		const admission = file(40, 3, -10).recorded
		const written = { ...base, admission }
		expect(finishPath(written).verdict).toBe("discarded:noise")
		expect(finishPath({ ...written, decodedTone: true }).verdict).toBe("finish")
		for (const guard of [
			{ enabled: false },
			{ quieting: { quietedRun: true, quietedPeriodicShare: null } },
			{ quieting: { quietedRun: false, quietedPeriodicShare: 0.1 } },
		])
			expect(
				finishPath({ ...base, admission: { ...admission, ...guard } }).verdict,
			).toBe("finish")
	})
})

function check(pcm: Int16Array, description: string) {
	const { c, admission } = measure(pcm)
	const previous = noiseRuleJudges(admission, false)
	const current = quarantineNoise(c, admission.quieting, false, false)
	expect.soft(current, description).toBe(previous)
}

it("preserves the original partial spread limit for a brief dip or a short reply", () => {
	const random = mulberry32(314)
	const pcm = Int16Array.from(
		{ length: 80 * SPEECH_FRAME_SAMPLES },
		(_, i) =>
			(random() - 0.5) *
			Math.sqrt(12) *
			(i < 9 * SPEECH_FRAME_SAMPLES ? 2700 : 14000),
	)
	const { c, admission } = measure(pcm)
	expect(c.maxWindowSpreadDb).toBeGreaterThan(10)
	expect(admission.partialNoise).toBe(false)
	expect(admission.quieting?.quietedRun).toBe(false)
	const file = {
		...base,
		prior: proven,
		admission: { ...admission, recordedSpeech: c },
	}
	expect(finishPath(file).verdict).toBe("finish")
	expect(finishPath({ ...file, decodedTone: true }).verdict).toBe("finish")
	expect(
		finishPath({
			...file,
			admission: {
				...file.admission,
				recordedSpeech: { ...c, periodicShare: 0.05 },
			},
		}).verdict,
	).toBe("finish")
	pcm.set(talker(240, 160, 3000), 0)
	const reply = measure(pcm)
	expect(
		finishPath({
			...file,
			admission: { ...reply.admission, recordedSpeech: reply.c },
		}).verdict,
	).toBe("finish")
})

it("adds no quarantines for synthetic speech, including short replies in static", async () => {
	const noise = contentAudio(
		{ waveform: { kind: "silent" }, cnrDb: 30, carrier: false },
		3,
	)
	for (const { name, signal } of [
		...CONTENT_CASES.filter(c => c.speech),
		...HARD_SPEECH_CASES,
	]) {
		await new Promise<void>(resolve => setImmediate(resolve))
		const speech = contentAudio(signal, 3)
		for (const frames of [47, 64, 80, 93]) {
			const n = frames * SPEECH_FRAME_SAMPLES
			const reply = speech.subarray(0, 240 * 8)
			for (const at of [0, n - reply.length]) {
				const mixed = noise.slice(0, n)
				mixed.set(reply, at)
				check(mixed, `${name}, 240 ms at ${at} in ${frames} frames`)
			}
		}
		for (let frames = 40; frames < 94; frames++) {
			const n = frames * SPEECH_FRAME_SAMPLES
			check(speech.subarray(0, n), `${name}, ${frames} frames`)
			for (const ms of [240, 2_000]) {
				if (ms * 8 > n) continue
				const mixed = noise.slice(0, n)
				mixed.set(speech.subarray(0, ms * 8), Math.floor((n - ms * 8) / 2))
				check(mixed, `${name}, ${ms} ms in ${frames} frames`)
			}
		}
	}
}, 120_000)

// Two synthetic talkers with different pitches, syllable timing and levels.
// The short turn is quieter than the hiss, so a word-length burst need not save it.
function talker(ms: number, hz: number, amplitude: number) {
	return Int16Array.from({ length: ms * 8 }, (_, i) => {
		const t = i / 8_000
		const phase = 2 * Math.PI * hz * t
		const envelope = 0.7 - 0.3 * Math.cos(2 * Math.PI * (hz / 40) * t)
		const voice =
			Math.sin(3 * phase) +
			0.6 * Math.sin(4 * phase) +
			0.3 * Math.sin(9 * phase)
		return amplitude * envelope * voice
	})
}

it("protects pitched turns at either edge and inside joined files over changing static", () => {
	const overlap = {
		...base,
		prior: unproven,
		joinedVoice: true,
		joinedVoiceIds: ["other"],
	}
	let rescued = 0
	for (const frames of [94, 248, 250, 375]) {
		const bed = hiss(frames, false)
		for (let i = 0; i < bed.length; i++) {
			// A pulsed rise plus slow level changes across successive windows.
			const rise = i % 10_880 < 4_000 ? 1.3 : 1
			bed[i] = Math.round(bed[i]! * rise * (1 + 0.1 * Math.sin(i / 4_000)))
		}
		for (const ms of [240, 500, 2_000]) {
			const reply = talker(ms, 160, 3_000)
			const last = bed.length - reply.length
			for (const at of [0, 137, Math.floor(last / 2), last - 57, last]) {
				for (const two of [false, true]) {
					const pcm = bed.slice()
					pcm.set(reply, at)
					if (two) {
						const first = talker(320, 210, 4_000)
						pcm.set(first, at < first.length ? pcm.length - first.length : 0)
					}
					const { c, admission } = measure(pcm)
					expect(c.periodicShare).toBeGreaterThan(0)
					const written = { ...admission, recordedSpeech: c }
					expect(finishPath({ ...overlap, admission: written }).verdict).toBe(
						"finish",
					)
					expect(
						finishPath({
							...overlap,
							prior: { ...unproven, observationProof: () => false },
							admission: written,
						}).verdict,
					).toBe("finish")
					if (ms === 240 && noiseRuleJudges(admission, false)) rescued++
				}
			}
		}
	}
	// Some replies would be quarantined without the indexed join.
	expect(rescued).toBeGreaterThan(0)
}, 120_000)
