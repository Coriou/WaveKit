import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { SymbolClockMeter } from "../../../../src/core/scanner/channel/symbol-clock.js"
import {
	Biquad,
	BUTTERWORTH4_Q,
	HIGH_PASS_HZ,
} from "../../../../src/core/scanner/channel/wideband-nfm.js"
import { dcsDeviation } from "./wideband-nfm-fixtures.js"
import { wavHeader } from "../../../../src/core/scanner/channel/wav-writer.js"
import { describe, expect, it } from "vitest"
import {
	CONTENT_CASES,
	HARD_SPEECH_CASES,
	contentAudio,
} from "./speech-content-fixtures.js"
import { mulberry32 } from "../../../mocks/scanner/signals.js"
import {
	fileAdmission,
	finishPath,
	joinedVoiceOf,
	noteJoinedVoice,
	recordedAudio,
	type FinishInput,
	type VoicePrior,
} from "../../../../src/core/scanner/channel/recording-verdict.js"
import {
	admissionNoise,
	SpeechContentMeter,
	speechReadings,
} from "../../../../src/core/scanner/channel/speech-content.js"

const proven: VoicePrior = {
	labels: [],
	class: "analog-fm",
	analogVoice: () => true,
}
const base: FinishInput = {
	prior: proven,
	backedClass: false,
	ownTone: false,
	snapshotClassed: true,
	decodedOwn: false,
	joinedVoice: false,
	notSpeech: false,
	final: true,
	now: 0,
}

// A level change at the edges of a bed of hiss. Two isolated narrow-band
// frames imitate chance pitch detections (2/160), never a voiced run.
function staticWithEdges(start: number, end: number, frames = 160) {
	const random = mulberry32(47)
	return Int16Array.from({ length: frames * 256 }, (_, i) => {
		const frame = Math.floor(i / 256)
		const low = frame < start || frame >= frames - end
		const gain = (low ? 2200 : 13_600) * (1 + 0.14 * Math.sin(frame))
		const hiss = (random() - 0.5) * Math.sqrt(12)
		return (
			gain *
			(frame === 40 || frame === 110
				? 1.4 * Math.sin((2 * Math.PI * i) / 8)
				: hiss)
		)
	})
}

function measure(pcm: Int16Array) {
	const meter = new SpeechContentMeter({ quieting: true })
	meter.push(pcm)
	const c = meter.result()
	const quieting = meter.quieting()
	const admission = {
		enabled: true,
		noise: admissionNoise(c, undefined, quieting?.quietedPeriodicShare),
		periodicShare: c.periodicShare,
		quieting,
	}
	return { c, admission, readings: speechReadings(c) }
}

describe("quiet edges on loud static", () => {
	it("a measured 10% quieted pitch share protects a written file even without a prior", () => {
		const { input, path } = judge(staticWithEdges(18, 0))
		expect(input.admission.quieting?.quietedPeriodicShare).toBe(0.1)
		expect(path.verdict).toBe("finish")
	})

	it("below the quieted pitch floor only the original whole-window fallback can fire", () => {
		const { c, admission, readings } = measure(staticWithEdges(24, 0))
		expect(c.periodicShare).toBeCloseTo(0.0125, 4)
		expect(c.maxTopSpreadDb).toBeGreaterThan(1)
		expect(c.maxTopSpreadDb).toBeLessThan(2.5)
		expect(c.maxLoudLevelDbfs).toBeCloseTo(-7, 0)
		expect(c.maxLoudPitchShare).toBeLessThan(0.04)
		expect(c.minWindowP10Dbfs).toBeLessThan(-20)
		expect(c.maxWindowSpreadDb).toBeGreaterThan(12)
		expect(c.maxBurstFrames).toBeLessThan(3)
		expect(readings.speechHeard).toBe(true)
		expect(admission.quieting?.quietedRun).toBe(true)
		expect(admission.quieting?.quietedPitchedFrames).toBe(2)
		expect(admission.noise).toBe(true)
		const input = {
			...base,
			...readings,
			admission: { ...admission, recordedSpeech: c },
		}
		expect(finishPath(input).reason).toBe("prior-none")
		expect(finishPath({ ...input, prior: null }).reason).toBe("noise")
		expect(
			finishPath({
				...input,
				prior: null,
				joinedVoice: true,
				joinedVoiceIds: ["transient"],
			}).verdict,
		).toBe("finish")
	})

	for (const [start, end, frames] of [
		[0, 18, 160],
		[14, 14, 160],
		[12, 0, 80],
	] as const) {
		it(`preserves the quiet run at ${start}/${end} in ${frames} frames`, () => {
			const { c, admission, readings } = measure(
				staticWithEdges(start, end, frames),
			)
			const file = {
				...base,
				...readings,
				admission: { ...admission, recordedSpeech: c },
			}
			expect(admission.quieting?.quietedRun).toBe(true)
			expect(finishPath(file).verdict).toBe("finish")
			expect(finishPath({ ...file, rollOver: true }).verdict).toBe("finish")
		})
	}

	it("keeps a short weak reply even when the file's pitch share is low", () => {
		const pcm = staticWithEdges(18, 0, 500)
		for (let i = 0; i < 1600; i++) {
			const phase = (2 * Math.PI * 135 * i) / 8000
			pcm[i] = 900 * (Math.sin(3 * phase) + Math.sin(4 * phase))
		}
		const { c, admission } = measure(pcm)
		expect(c.periodicShare).toBeLessThan(0.05)
		expect(admission.quieting?.pitchedRun).toBe(true)
		expect(
			finishPath({ ...base, admission: { ...admission, recordedSpeech: c } })
				.verdict,
		).toBe("finish")
	})
})

describe("joined observations at file finish", () => {
	const indexed: VoicePrior = {
		...proven,
		knownObservation: () => true,
		channelObservation: () => false,
	}
	const spectral = { ...indexed, observationProof: () => false }
	const session = {
		owner: "owner",
		joins: new Map([["neighbour", 100]]),
		joinedVoice: new Map<string, number>(),
	}
	// snapshotClass records this on the analog-fm spectrum vote alone.
	noteJoinedVoice(session, "neighbour", 200, 8, () => spectral)
	const joined = joinedVoiceOf(session, { startSample: 0, endSample: 300 })

	it("an indexed spectral neighbour alone used to keep the very same unpitched file", () => {
		const { c, admission, readings } = measure(staticWithEdges(0, 0))
		const input = {
			...base,
			...joined,
			...readings,
			admission: { ...admission, recordedSpeech: c },
		}
		expect(joined.joinedVoiceIds).toEqual(["neighbour"])
		expect(c.periodicShare).toBe(2 / 160)
		expect(admission.quieting?.quietedRun).toBe(false)
		expect(finishPath({ ...input, prior: indexed }).verdict).toBe("finish")
		expect(finishPath({ ...input, prior: spectral })).toMatchObject({
			joinedOther: true,
			verdict: "discarded:noise",
		})
		for (const own of [true, false]) {
			const proof = {
				...spectral,
				channelObservation: () => own,
				observationProof: (id: string) => id === "neighbour",
			}
			expect(finishPath({ ...input, prior: proof }).verdict).toBe("finish")
		}
		expect(
			finishPath({ ...input, prior: spectral, decodedTone: true }).verdict,
		).toBe("finish")
	})

	it("keeps indexed overlap protection for a weak second of 4FSK in hiss", () => {
		const pcm = contentAudio(
			{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30 },
			5.2,
		).slice(0, 80 * 256)
		pcm.set(
			contentAudio(
				{
					waveform: {
						kind: "fsk",
						baud: 4800,
						levelsHz: [-1800, -600, 600, 1800],
					},
					cnrDb: 9,
				},
				1,
			),
			6400,
		)
		const { input } = judge(pcm)
		expect(input.admission.quieting?.quietedFrames).toBe(31)
		expect(finishPath({ ...input, ...joined, prior: spectral }).verdict).toBe(
			"finish",
		)
	})

	it("still spares local pitch and never opens up the fallback to spectral joins", () => {
		const { c, admission } = measure(staticWithEdges(0, 0))
		const file = {
			...base,
			...joined,
			prior: { ...spectral, analogVoice: () => false },
		}
		for (const voice of [{ periodicShare: 0.05 }, { maxLoudPitchShare: 0.1 }]) {
			expect(
				finishPath({
					...file,
					admission: { ...admission, recordedSpeech: { ...c, ...voice } },
				}).verdict,
			).toBe("finish")
		}
		expect(
			finishPath({
				...file,
				admission: {
					...admission,
					recordedSpeech: c,
					quieting: {
						quietedRun: false,
						quietedPeriodicShare: null,
						pitchedRun: true,
					},
				},
			}).verdict,
		).toBe("finish")
		const quieting = {
			quietedRun: true,
			quietedPeriodicShare: 0.26,
			quietedPitchedFrames: 9,
		}
		const recordedSpeech = {
			...c,
			periodicShare: 0.12,
			maxLoudPitchShare: 0.24,
			maxRangeDb: 13,
		}
		const weak = { ...admission, noise: true, quieting, recordedSpeech }
		expect(finishPath({ ...file, admission: weak }).verdict).toBe("finish")
		expect(finishPath({ ...base, prior: null, admission: weak }).verdict).toBe(
			"finish",
		)
	})
})

// The original written-file outcomes at 486893be2, including the first
// decision before a suspect or snapshot-classed strong prior is released.
describe("short replies between stretches of open squelch", () => {
	for (const [first, end, cnrDb] of [
		[15, 25, 30],
		[35, 51, 6],
	] as const) {
		it(`keeps the ${(end - first) * 32} ms interior reply at ${cnrDb} dB`, () => {
			const pcm = contentAudio(
				{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30 },
				5.2,
			).slice(0, 80 * 256)
			const speech = contentAudio(
				{ waveform: { kind: "speech", pauses: "short" }, cnrDb },
				2,
			)
			pcm.set(speech.subarray(first * 256, end * 256), 24 * 256)
			const { c, input, audio } = judge(pcm)
			const plain = new SpeechContentMeter()
			plain.push(pcm)
			expect(c).toEqual(plain.result())
			expect(audio.speechHeard).toBe(true)
			expect(input.admission.quieting?.quietedRun).toBe(true)
			if (cnrDb === 6)
				expect(input.admission.quieting?.quietedPeriodicShare).toBe(2 / 16)
			const indexed = {
				...proven,
				channelObservation: () => false,
				knownObservation: () => true,
				observationProof: () => false,
			}
			const suspect: VoicePrior = {
				...indexed,
				analogVoice: () => false,
				class: "fsk4-12k5",
			}
			const strong: VoicePrior = {
				...suspect,
				labels: [
					{ protocol: "pocsag", confidence: "decoded", owner: true, at: 1 },
				],
			}
			for (const joinedVoice of [false, true]) {
				const file = {
					...input,
					now: 2,
					final: false,
					joinedVoice,
					joinedVoiceIds: joinedVoice ? ["external"] : [],
				}
				for (const prior of [null, indexed]) {
					expect(finishPath({ ...file, prior })).toMatchObject({
						verdict: "finish",
						speechHeard: true,
					})
				}
				for (const prior of [suspect, strong]) {
					expect(finishPath({ ...file, prior })).toMatchObject({
						verdict: "hold",
						speechHeard: true,
					})
					expect(finishPath({ ...file, prior, final: true }).verdict).toBe(
						"finish",
					)
				}
			}
		})
	}
})

function judge(
	pcm: Int16Array,
	chunk = pcm.length,
	prior: VoicePrior | null = null,
) {
	const meter = new SpeechContentMeter({ quieting: true, symbolClock: true })
	for (let i = 0; i < pcm.length; i += chunk)
		meter.push(pcm.subarray(i, i + chunk))
	const c = meter.result()
	const admission = fileAdmission(c, meter, true, "recording")
	const share = admission.quieting?.quietedPeriodicShare ?? null
	const input = { ...base, prior, admission, ...speechReadings(c) }
	const path = finishPath(input)
	const audio = recordedAudio(meter, c, share, false, base, prior, path)
	return {
		c,
		meter,
		share,
		audio,
		input,
		path: { ...path, speechHeard: audio.speechHeard },
	}
}

// A steady 4FSK carrier is already quarantined by admission. A varying
// signal like a kept file passes the same check and needs a content label.
function varyingLevel(pcm: Int16Array) {
	return pcm.map((sample, i) => sample * (i < 5600 ? 0.08 : 0.45))
}

function burstInHiss(baud: number) {
	const pcm = contentAudio(
		{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30 },
		4.5,
	)
	const burst = contentAudio(
		{
			waveform: { kind: "fsk", baud, levelsHz: [-1800, -600, 600, 1800] },
			cnrDb: 35,
		},
		1.3,
	)
	pcm.set(burst, 9600)
	return pcm
}

describe("one clocked burst between two stretches of open squelch", () => {
	for (const baud of [2400, 4800]) {
		it(`finds 1.3 s of ${baud} baud 4FSK between 1.2 and 2 s of hiss`, () => {
			const pcm = burstInHiss(baud * 1.00049)
			const { meter, audio, c, share, input } = judge(pcm, 73)
			const clock = meter.clock!.reading()
			const burst = baud === 2400 ? clock.burst24 : clock.burst48
			expect(burst.seconds).toBeGreaterThanOrEqual(1)
			// Direct summation of all 25 complex projections per window.
			expect(burst.start).toBeCloseTo(baud === 2400 ? 1.04 : 1.14, 3)
			expect(burst.seconds).toBeCloseTo(baud === 2400 ? 1.62 : 1.36, 3)
			expect(burst.coherence).toBeCloseTo(baud === 2400 ? 0.765 : 0.741, 3)
			expect(burst.offset).toBeCloseTo(baud === 2400 ? 1.6 : 2.3, 3)
			expect(burst.coherence).toBeGreaterThanOrEqual(0.5)
			expect(burst.uncovered).toBe(baud === 2400 ? 0 : 1)
			expect(burst.toneShare).toBeLessThan(0.28)
			expect(burst.digital).toBe(true)
			expect(clock).toEqual(judge(pcm).meter.clock!.reading())
			expect(audio).toMatchObject({
				digital: true,
				content: "data-burst",
				possibleSpeech: false,
			})
			// The clock names a kept file. It never overrides the whole-window
			// noise fallback on a channel without proven voice.
			expect(input.admission.noise).toBe(true)
			expect(finishPath({ ...input, prior: null }).verdict).toBe(
				"discarded:noise",
			)
			expect(finishPath({ ...input, decodedOwn: true }).reason).toBe(
				"late-non-voice",
			)
			expect(recordedAudio(meter, c, share, true, base, null).digital).toBe(
				false,
			)
			expect(
				recordedAudio(meter, c, share, false, { joinedVoice: true }, null)
					.digital,
			).toBe(false)
		})
	}
	it("checks the whole file again when a reply follows an already measured run", () => {
		const pcm = burstInHiss(2400 * 1.00049)
		const clock = new SymbolClockMeter()
		clock.push(pcm.subarray(0, 140 * 160))
		const first = clock.reading().burst24
		expect(first).toMatchObject({ uncovered: 0, digital: true })
		expect(clock.reading().burst24).toEqual(first)
		clock.push(
			contentAudio(
				{ waveform: { kind: "speech", pauses: "short" }, cnrDb: 6 },
				0.4,
			),
		)
		expect(clock.reading().burst24.uncovered).toBeGreaterThan(2)
		expect(clock.reading().burst24.digital).toBe(false)
	})

	it("allows two uncovered quiet blocks but refuses three", () => {
		const pcm = burstInHiss(2401.176)
		// Lower just the last 20 ms. The final centred averages include
		// different amounts of the preceding hiss and zero padding in dB.
		for (const [level, uncovered] of [
			[1000, 2],
			[0, 3],
		] as const) {
			const meter = new SymbolClockMeter()
			meter.push(pcm)
			meter.push(new Int16Array(160).fill(level))
			expect(meter.reading().burst24).toMatchObject({
				uncovered,
				digital: uncovered === 2,
			})
		}
	})

	it("detects uncovered blocks far from the run and abstains beyond the storage limit", () => {
		const pcm = burstInHiss(2401.176)
		const meter = new SymbolClockMeter()
		const hiss = pcm.subarray(20000)
		// Reuse a two-second buffer well beyond the recorder's file limit.
		for (let i = 0; i < 60; i++) meter.push(hiss)
		meter.push(pcm)
		const first = meter.reading().burst24
		expect(first.digital).toBe(true)
		expect(first.start).toBeGreaterThan(120)
		for (let i = 0; i < 25; i++) meter.push(hiss)
		expect(meter.reading().burst24).toMatchObject({
			start: first.start,
			seconds: first.seconds,
			digital: true,
		})
		// A final silent block lowers the last three centred averages.
		meter.push(new Int16Array(160))
		expect(meter.reading().burst24).toMatchObject({
			uncovered: 3,
			digital: false,
		})
		for (let i = 0; i < 3; i++) meter.push(hiss)
		expect(meter.reading().burst24).toMatchObject({
			seconds: 0,
			digital: false,
		})
	})

	it("abstains on the first sample beyond the 180 s cap", () => {
		const meter = new SymbolClockMeter()
		const burst = burstInHiss(2401.176)
		for (let i = 0; i < 40; i++) meter.push(burst)
		// Repeated bursts are separated by loud hiss. The meter can
		// still inspect the last complete block at exactly 180 seconds.
		expect(meter.reading().burst24.seconds).toBeGreaterThanOrEqual(1)
		meter.push(new Int16Array(1))
		expect(meter.reading().burst24).toMatchObject({
			seconds: 0,
			digital: false,
		})
	})

	// A 1.25 Hz offset places the tone outside the search band if
	// the folded projection uses the same sign as the clock.
	for (const [hz, share] of [
		[2798.75, 0.28822],
		[1600, 0.61579],
		[1601.25, 0.61702],
	] as const) {
		it(`rejects a folded tone at ${hz} Hz inside hiss`, () => {
			const pcm = burstInHiss(2400)
			pcm.set(
				contentAudio({ waveform: { kind: "tone", hz }, cnrDb: 30 }, 1.3),
				9600,
			)
			const { meter, audio } = judge(pcm)
			const line = meter.clock!.reading()
			const run = hz > 2000 ? line.burst24 : line.burst48
			expect(run.toneShare).toBeCloseTo(share, 4)
			expect(run.toneShare).toBeGreaterThanOrEqual(0.28)
			expect(audio.digital).toBe(false)
		})
	}

	it("measures the folded 2,800 Hz line even when hiss keeps it below the veto", () => {
		const pcm = burstInHiss(2400)
		pcm.set(
			contentAudio({ waveform: { kind: "tone", hz: 2800 }, cnrDb: 30 }, 1.3),
			9600,
		)
		const { meter, audio, path } = judge(pcm)
		// With the direct half-clock projection alone this was 0.00035.
		expect(meter.clock!.reading().burst24.toneShare).toBeCloseTo(0.19696, 4)
		expect(path.verdict).toBe("finish")
		expect(audio.digital).toBe(true)
	})

	it("documents the 6 dB tone limit in hiss", () => {
		const pcm = contentAudio(
			{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30 },
			4.3,
		)
		pcm.set(
			contentAudio(
				{ waveform: { kind: "tone", hz: 2400 }, cnrDb: 6, seed: 5 },
				1.1,
			),
			9600,
		)
		const { meter, audio } = judge(pcm, pcm.length, proven)
		expect(meter.clock!.reading().burst48.toneShare).toBeCloseTo(0.27843, 4)
		expect(audio.digital).toBe(true)
	})

	it("a long beep inside hiss is still a narrow tone", () => {
		const pcm = burstInHiss(2400)
		for (let i = 9600; i < 20000; i++)
			pcm[i] = 12000 * Math.sin((2 * Math.PI * 1200 * i) / 8000)
		const { meter, audio } = judge(pcm)
		const { burst24, burst48 } = meter.clock!.reading()
		expect(burst24.toneShare).toBeGreaterThanOrEqual(0.28)
		// The same beep also produces a coherent harmonic at 4,800.
		expect(burst48.seconds).toBeGreaterThanOrEqual(1)
		expect(burst24.digital).toBe(false)
		expect(burst48.digital).toBe(false)
		expect(audio.digital).toBe(false)
	})

	it("preserves a reply on either side of the burst and speech carrying a privacy tone", () => {
		const pcm = burstInHiss(2401.18)
		const voice = contentAudio(
			{
				waveform: { kind: "speech", pauses: "short" },
				cnrDb: 6,
				ctcssHz: 114.8,
			},
			1,
		)
		expect(judge(voice).audio.digital).toBe(false)
		for (const start of [1600, 20000]) {
			const mixed = pcm.slice()
			mixed.set(voice, start)
			const { audio, meter } = judge(mixed)
			expect(meter.clock!.reading().burst24.uncovered).toBeGreaterThan(2)
			expect(audio.digital).toBe(false)
		}
	})
})

describe("symbol clocks in the file's own 8 kHz audio", () => {
	for (const baud of [2400, 4800]) {
		it(`keeps ${baud} baud 4FSK through the recorder's NFM chain without claiming speech or a protocol`, () => {
			const pcm = contentAudio(
				{
					waveform: { kind: "fsk", baud, levelsHz: [-1800, -600, 600, 1800] },
					cnrDb: 35,
				},
				4,
			)
			const steady = judge(pcm)
			expect(steady.audio.digital).toBe(true)
			expect(steady.path.verdict).toBe("discarded:noise")
			const kept = varyingLevel(pcm)
			const { meter, c, share, audio, input, path } = judge(kept)
			const line = meter.clock!.reading()
			expect(baud === 2400 ? line.s24 : line.s48).toBeGreaterThan(10)
			expect(audio).toMatchObject({
				possibleSpeech: false,
				content: "data-burst",
			})
			expect(path).toMatchObject({ verdict: "finish", speechHeard: false })
			const split = judge(kept, 73)
			expect(split.meter.clock!.reading()).toEqual(line)
			expect(split.audio).toEqual(audio)
			expect(split.path).toEqual(path)
			expect(finishPath({ ...input, decodedOwn: true }).reason).toBe(
				"late-non-voice",
			)
			expect(
				finishPath({ ...input, backedClass: true, final: false }).verdict,
			).toBe("hold")
			expect(
				finishPath({
					...input,
					prior: {
						...proven,
						analogVoice: () => false,
						analogTrials: () => ({ attempts: 20, decoded: 0 }),
					},
				}).verdict,
			).toBe("finish")
			expect(recordedAudio(meter, c, share, true, base, null)).toMatchObject({
				digital: false,
				speechHeard: speechReadings(c).speechHeard,
			})
			const joined = recordedAudio(
				meter,
				c,
				share,
				false,
				{ joinedVoice: true },
				null,
			)
			expect(joined.possibleSpeech).toBe(true)
			expect(joined.content).not.toBe("data-burst")
		})
	}

	for (const baud of [2400, 4800]) {
		for (const ppm of [-600, 490, 600]) {
			it(`finds ${baud} baud at ${ppm} ppm across a partial window`, () => {
				const pcm = contentAudio(
					{
						waveform: {
							kind: "fsk",
							baud: baud * (1 + ppm / 1e6),
							levelsHz: [-1800, -600, 600, 1800],
						},
						cnrDb: 35,
					},
					3.85,
				)
				const steady = judge(pcm, 113)
				expect(steady.audio.digital).toBe(true)
				expect(steady.path.verdict).toBe("discarded:noise")
				const { audio, meter, path } = judge(varyingLevel(pcm), 113)
				const line = meter.clock!.reading()
				const offset = baud === 2400 ? line.offset24 : line.offset48
				expect(baud === 2400 ? line.s24 : line.s48).toBeGreaterThan(
					10 * Math.log10(10 + Math.log(63)),
				)
				expect(Math.abs(offset! - (baud * ppm) / 1e6)).toBeLessThan(0.1)
				expect(audio.content).toBe("data-burst")
				expect(path).toMatchObject({ verdict: "finish", speechHeard: false })
			})
		}
	}

	// The written verdict and label at 486893be2 were finish, speech
	// heard, content unknown for each of the mixed one- and 1.5 s files.
	for (const hz of [1200, 1600, 2400, 4800]) {
		it(`preserves the reply after a half-second ${hz} Hz beep`, () => {
			const beep = contentAudio(
				{ waveform: { kind: "tone", hz }, cnrDb: 30 },
				3,
			)
			const pcm = new Int16Array(12000)
			pcm.set(beep.subarray(0, 4000))
			pcm.set(reply().subarray(0, 8000), 4000)
			const { meter, path, audio } = judge(pcm, 73)
			const line = meter.clock!.reading()
			expect(Math.max(line.burst24.seconds, line.burst48.seconds)).toBeLessThan(
				1,
			)
			expect(path).toMatchObject({ verdict: "finish", speechHeard: true })
			expect(audio).toMatchObject({
				content: "unknown",
				digital: false,
				possibleSpeech: true,
			})
		})
	}

	function reply() {
		return contentAudio(
			{ waveform: { kind: "speech", pauses: "short" }, cnrDb: 6 },
			2,
		)
	}

	for (const baud of [2400, 4800]) {
		it(`a ${baud} baud prefix cannot stand in for the reply, including past a four-second boundary`, () => {
			const fsk = contentAudio(
				{
					waveform: { kind: "fsk", baud, levelsHz: [-1800, -600, 600, 1800] },
					cnrDb: 35,
				},
				5,
			)
			const voice = reply()
			for (const n of [4000, 16000, 32000]) {
				const pcm = new Int16Array(n + 4000)
				pcm.set(fsk.subarray(0, n))
				pcm.set(voice.subarray(0, 4000), n)
				const { audio, path, meter } = judge(pcm, 227)
				const clock = meter.clock!.reading()
				if (n === 4000) {
					expect(path).toMatchObject({ verdict: "finish", speechHeard: true })
					expect(audio).toMatchObject({
						content: "unknown",
						possibleSpeech: true,
					})
				}
				expect(audio.digital, `${baud} at ${n}, ${JSON.stringify(clock)}`).toBe(
					false,
				)
			}
			const interior = fsk.slice(0, 32000)
			interior.set(voice.subarray(0, 8000), 8000)
			expect(judge(interior).audio.digital).toBe(false)
		})
	}

	async function checkReplies(hiss: Int16Array) {
		let mixed = 0
		let named = 0
		let longEnough = 0
		let quiet = 0
		const prefixes = [2400, 4800].map(baud => ({
			baud,
			pcm: contentAudio(
				{
					waveform: { kind: "fsk", baud, levelsHz: [-1800, -600, 600, 1800] },
					cnrDb: 35,
				},
				4,
			),
		}))
		for (const cnrDb of [6, 12, 30])
			for (const seed of [1, 3, 5, 7, 9]) {
				await new Promise<void>(resolve => setImmediate(resolve))
				const voice = contentAudio(
					{ waveform: { kind: "speech", pauses: "short" }, cnrDb, seed },
					1,
				)
				for (const prefix of prefixes)
					for (const n of [4000, 16000, 32000])
						for (const length of [4000, 8000]) {
							const pcm = new Int16Array(n + length + hiss.length)
							pcm.set(prefix.pcm.subarray(0, n))
							pcm.set(voice.subarray(0, length), n)
							pcm.set(hiss, n + length)
							const { meter, audio } = judge(pcm)
							mixed++
							if (audio.digital) named++
							if (hiss.length) {
								const line = meter.clock!.reading()
								const run = prefix.baud === 2400 ? line.burst24 : line.burst48
								if (run.seconds >= 1) {
									longEnough++
									if (run.uncovered! > 2) quiet++
								}
							}
							expect
								.soft(
									audio.digital,
									`${prefix.baud} Bd for ${n} samples + ${length} samples at ${cnrDb} dB, seed ${seed}`,
								)
								.toBe(false)
						}
			}
		expect(mixed).toBe(180)
		expect(named).toBe(0)
		if (hiss.length) {
			// The 60 half-second prefixes fall short of the run threshold.
			expect(longEnough).toBe(120)
			expect(quiet).toBe(longEnough)
		}
	}
	it("a weak random peak in a reply cannot continue a strong symbol clock", async () => {
		await checkReplies(new Int16Array())
	}, 120_000)

	it("quiet pauses veto a digital label even with 1.5 s of hiss after the reply", async () => {
		await checkReplies(
			contentAudio(
				{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30 },
				1.5,
			),
		)
	}, 120_000)

	it("reports a weak clock peak even when local coherence is too low to name a file", async () => {
		// 3.85 s at +1.18 Hz. The seeded additive noise gives a median
		// line near 16 dB, well below a clean discriminator's. This
		// checks only the clock, independent of recording admission.
		const levels: number[] = []
		let peaks = 0
		for (let i = 0; i < 120; i++) {
			if (i % 20 === 0)
				await new Promise<void>(resolve => setImmediate(resolve))
			const random = mulberry32(314 + i)
			const symbols = Int16Array.from(
				{ length: 11000 },
				() => 2 * Math.floor(4 * random()) - 3,
			)
			// Four centred uniforms scaled to the symbols' rms (sqrt(5)).
			const pcm = Int16Array.from({ length: 30800 }, (_, n) => {
				const noise =
					(random() + random() + random() + random() - 2) * Math.sqrt(15)
				return 900 * (symbols[Math.floor((n * 2401.18) / 8000)]! + 2.3 * noise)
			})
			const clock = new SymbolClockMeter()
			clock.push(pcm)
			const { s24, offset24, burst24 } = clock.reading()
			levels.push(s24 ?? -Infinity)
			if (offset24 !== null && Math.abs(offset24 - 1.18) < 0.1) peaks++
			expect(burst24.digital).toBe(false)
		}
		expect(levels.sort((a, b) => a - b)[59]).toBeCloseTo(16, 0)
		expect(peaks).toBeGreaterThanOrEqual(102)
	}, 120_000)

	it("does not accumulate an unfinished clock window twice or retain stale samples", () => {
		const pcm = staticWithEdges(0, 0, 220)
		const { meter } = judge(pcm)
		const m = new SpeechContentMeter({ symbolClock: true })
		m.push(pcm.subarray(0, 18573))
		const first = m.clock!.reading()
		expect(m.clock!.reading()).toEqual(first)
		m.push(pcm.subarray(18573))
		expect(m.clock!.reading()).toEqual(meter.clock!.reading())
	})

	it("corrects a false speech reading on clocked audio with a level change", () => {
		const random = mulberry32(57)
		const symbols = Int16Array.from(
			{ length: 9600 },
			() => (2 * Math.floor(4 * random()) - 3) * 6500,
		)
		const pcm = Int16Array.from(
			{ length: 32000 },
			(_, i) => symbols[Math.floor((i * 3) / 10)]! * (i < 5600 ? 0.35 : 1),
		)
		// With no prior the whole-window data-buzz fallback still fires.
		expect(judge(pcm).path.verdict).toBe("discarded:noise")
		const { c, audio, path } = judge(pcm, pcm.length, proven)
		expect(speechReadings(c).speechHeard).toBe(true)
		expect(audio.content).toBe("data-burst")
		expect(path).toMatchObject({ verdict: "finish", speechHeard: false })
	})

	it("does not mistake tones with a harmonic on a clock bin, silence, or hiss for digital", () => {
		for (const hz of [0, 1200, 1600, 2400, 4800]) {
			const pcm = Int16Array.from(
				{ length: 32000 },
				(_, i) => 12000 * Math.sin((2 * Math.PI * hz * i) / 8000),
			)
			const { meter, audio } = judge(pcm)
			const line = meter.clock!.reading()
			if (hz === 1200 || hz === 2400)
				expect(
					(hz === 1200 ? line.burst24 : line.burst48).toneShare,
				).toBeCloseTo(1)
			expect(audio.digital, String(hz)).toBe(false)
		}
		expect(judge(staticWithEdges(24, 0)).path.verdict).toBe("discarded:noise")
	})

	it("preserves the prior verdict on short, weak and ordinary modelled speech", async () => {
		for (const { name, signal } of [
			...CONTENT_CASES.filter(c => c.speech),
			...HARD_SPEECH_CASES,
		]) {
			await new Promise<void>(resolve => setImmediate(resolve))
			const pcm = contentAudio(signal, 4)
			for (const samples of [12800, pcm.length]) {
				const { c, audio, input } = judge(pcm.subarray(0, samples))
				expect(audio.digital, name).toBe(false)
				expect(audio.speechHeard, name).toBe(speechReadings(c).speechHeard)
				// Compare written files with the old indexed overlap exemption
				// and with an otherwise identical settled spectral observation.
				const joined = {
					...input,
					joinedVoice: true,
					joinedVoiceIds: ["j"],
					prior: {
						...proven,
						channelObservation: () => false,
						knownObservation: () => true,
					},
				}
				const before = finishPath(joined)
				if (before.verdict === "finish")
					expect(
						finishPath({
							...joined,
							prior: { ...joined.prior, observationProof: () => false },
						}).verdict,
						name,
					).toBe("finish")
			}
		}
	}, 120_000)
})

it("the folder command judges synthetic PCM in order, without printing paths", async () => {
	const folder = await mkdtemp(join(tmpdir(), "wk-audio-"))
	try {
		const hiss = staticWithEdges(24, 0)
		const random = mulberry32(123)
		const symbols = Int16Array.from(
			{ length: 19200 },
			() => (2 * Math.floor(4 * random()) - 3) * 5000,
		)
		const data = varyingLevel(
			Int16Array.from(
				{ length: 32000 },
				(_, i) => symbols[Math.floor((i * 6) / 10)]!,
			),
		)
		const dcs = dcsDeviation("732")
		const code = Int16Array.from(
			{ length: 32000 },
			(_, i) => 12 * dcs(i / 8000),
		)
		const tone = Int16Array.from({ length: 32000 }, (_, i) =>
			Math.round(6000 * Math.sin((2 * Math.PI * 114.8 * i) / 8000)),
		)
		const highPass = (input: Int16Array) => {
			const stages = BUTTERWORTH4_Q.map(
				q => new Biquad("high", HIGH_PASS_HZ, 8000, q),
			)
			return input.map(x => Math.round(stages.reduce((y, b) => b.step(y), x)))
		}
		for (const [name, pcm] of [
			["a.wav", hiss],
			["c.WAV", data],
			["d.wav", code],
			["e.wav", tone],
			["f.wav", highPass(tone)],
			["g.wav", highPass(code)],
			["h.wav", code.slice(0, 5999)],
			["i.wav", hiss],
			["j.wav", burstInHiss(2400 * 1.00049)],
		] as const) {
			await writeFile(
				join(folder, name),
				Buffer.concat([
					wavHeader(8000, pcm.byteLength),
					Buffer.from(pcm.buffer),
				]),
			)
		}
		await writeFile(join(folder, "b.wav"), "invalid")
		const { stdout } = await promisify(execFile)(process.execPath, [
			"scripts/judge-recordings.mjs",
			folder,
		])
		expect(stdout).not.toContain(folder)
		expect(stdout).not.toMatch(/\.wav/i)
		const lines = stdout
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as unknown)
		expect(lines).toMatchObject([
			{
				n: 0,
				verdict: "noise",
				frames: 160,
				wavTone: null,
				residualTone: null,
			},
			{ n: 1, verdict: "invalid" },
			{ n: 2, verdict: "digital", heard: 0 },
			{
				n: 3,
				wavTone: {
					kind: "dcs",
					code: "732",
					polarity: "normal",
					longestWords: expect.any(Number),
					strengthDbfs: expect.any(Number),
					share: expect.any(Number),
				},
			},
			{
				n: 4,
				wavTone: {
					kind: "ctcss",
					hz: 114.8,
					longestBlocks: 15,
					share: 1,
					strengthDbfs: expect.closeTo(-17.76, 1),
				},
			},
			{ n: 5, residualTone: { kind: "ctcss", hz: 114.8 } },
			{ n: 6, residualTone: { kind: "dcs", code: "732" } },
			{ n: 7, wavTone: null },
			{ n: 8, wavTone: null, residualTone: null },
			{
				// With no prior, the noise fallback takes precedence even
				// when the clock would name a kept file as digital.
				n: 9,
				verdict: "noise",
				quietedMajority: 1,
				heard: 0,
				burst24: { digital: 1, uncovered: 0, seconds: 1.62 },
			},
		])
	} finally {
		await rm(folder, { recursive: true, force: true })
	}
})

describe("short speech must survive a nearby digital clock", () => {
	for (const baud of [2400, 4800]) {
		it(`checks loud replies at both ends of a ${baud} baud clock`, () => {
			const fsk = contentAudio(
				{
					waveform: { kind: "fsk", baud, levelsHz: [-1800, -600, 600, 1800] },
					cnrDb: 35,
				},
				8,
			)
			const voice = contentAudio(
				{ waveform: { kind: "loud-speech" }, cnrDb: Infinity },
				0.6,
			)
			for (const seconds of [2, 4, 8])
				for (const ms of [240, 400, 600])
					for (const before of [true, false]) {
						const signal = fsk.subarray(0, seconds * 8000)
						const reply = voice.subarray(0, ms * 8)
						const pcm = new Int16Array(signal.length + reply.length)
						pcm.set(signal, before ? reply.length : 0)
						pcm.set(reply, before ? 0 : signal.length)
						const { audio, meter, path, c } = judge(
							pcm,
							before ? 73 : pcm.length,
						)
						const clock = meter.clock!.reading()
						const run = baud === 2400 ? clock.burst24 : clock.burst48
						const label = `${ms} ms ${before ? "before" : "after"} ${seconds} s`
						expect.soft(run.uncovered, label).toBeGreaterThan(2)
						expect.soft(audio.digital, label).toBe(false)
						expect
							.soft(audio.speechHeard, label)
							.toBe(speechReadings(c).speechHeard)
						if (baud === 4800 && seconds === 2 && !before) {
							expect.soft(path.verdict, label).toBe("finish")
							expect.soft(audio, label).toMatchObject({
								speechHeard: true,
								possibleSpeech: true,
								content: "unknown",
							})
						}
					}
		}, 120_000)
	}

	it("a 160 ms reply has a third uncovered block from consecutive pitch", () => {
		const pcm = new Int16Array(16000 + 1280)
		pcm.set(
			contentAudio(
				{
					waveform: {
						kind: "fsk",
						baud: 2400,
						levelsHz: [-1800, -600, 600, 1800],
					},
					cnrDb: 35,
				},
				2,
			),
		)
		pcm.set(
			contentAudio(
				{
					waveform: { kind: "speech", pauses: "none", depth: 0.3 },
					cnrDb: 30,
					seed: 1,
				},
				0.16,
			),
			16000,
		)
		const { audio, meter } = judge(pcm)
		const levelsOnly = new SymbolClockMeter()
		levelsOnly.push(pcm)
		expect(levelsOnly.reading().burst24.uncovered).toBe(2)
		expect(meter.clock!.reading().burst24.uncovered).toBe(3)
		expect(audio.digital).toBe(false)
	})

	for (const [baud, duration, ms, cnrDb, seed, tail] of [
		[4800, 2, 400, 12, 5, 0],
		[2400, 4, 240, 6, 1, 1.5],
	] as const) {
		it(`keeps speech after ${duration} s at ${baud} baud with ${tail} s of hiss`, () => {
			const fsk = contentAudio(
				{
					waveform: { kind: "fsk", baud, levelsHz: [-1800, -600, 600, 1800] },
					cnrDb: 35,
				},
				duration,
			)
			const reply = contentAudio(
				{ waveform: { kind: "speech", pauses: "short" }, cnrDb, seed },
				1,
			).subarray(0, ms * 8)
			const pcm = new Int16Array(fsk.length + reply.length + tail * 8000)
			pcm.set(fsk)
			pcm.set(reply, fsk.length)
			if (tail)
				pcm.set(
					contentAudio(
						{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30 },
						tail,
					),
					fsk.length + reply.length,
				)
			const { audio, path } = judge(pcm, pcm.length, tail ? proven : null)
			expect(path.verdict).toBe("finish")
			expect(audio).toMatchObject({
				digital: false,
				possibleSpeech: true,
				speechHeard: true,
			})
			expect(audio.content).not.toBe("data-burst")
		})
	}
	for (const [hz, cnrDb, share] of [
		[1200, 3, 0.332045],
		[2400, 9, 0.389383],
	] as const) {
		it(`refuses a noisy ${hz} Hz tone at ${cnrDb} dB inside hiss`, () => {
			const pcm = burstInHiss(2400)
			pcm.set(
				contentAudio({ waveform: { kind: "tone", hz }, cnrDb }, 1.3),
				9600,
			)
			const { meter, audio } = judge(pcm)
			const clock = meter.clock!.reading()
			const run = hz === 1200 ? clock.burst24 : clock.burst48
			// Independent sample-by-sample sum weighted by the number of
			// half-second windows covering each sample. Unweighted, the
			// 420 ms of hiss in the 2,400 Hz run lowers its share to 0.128.
			expect(run.toneShare).toBeCloseTo(share, 5)
			expect(run.toneShare).toBeGreaterThanOrEqual(0.28)
			expect(audio.digital).toBe(false)
		})
	}
	for (const reverse of [false, true])
		it(`keeps short replies ${reverse ? "before" : "after"} the burst with and without trailing hiss`, async () => {
			const hiss = contentAudio(
				{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30 },
				1.5,
			)
			const signals = [2400, 4800].map(baud =>
				contentAudio(
					{
						waveform: { kind: "fsk", baud, levelsHz: [-1800, -600, 600, 1800] },
						cnrDb: 35,
					},
					4,
				),
			)
			let total = 0
			let lost = 0
			for (const cnrDb of [6, 12, 30])
				for (const seed of [1, 3, 5, 7, 9]) {
					await new Promise<void>(resolve => setImmediate(resolve))
					const speech = contentAudio(
						{ waveform: { kind: "speech", pauses: "short" }, cnrDb, seed },
						1,
					)
					for (const signal of signals)
						for (const n of [16000, 32000])
							for (const ms of [240, 320, 400])
								for (const tail of [false, true]) {
									const fsk = signal.subarray(0, n)
									const reply = speech.subarray(0, ms * 8)
									const pcm = new Int16Array(
										fsk.length + reply.length + (tail ? hiss.length : 0),
									)
									pcm.set(fsk, reverse ? reply.length : 0)
									pcm.set(reply, reverse ? 0 : fsk.length)
									if (tail) pcm.set(hiss, fsk.length + reply.length)
									if (judge(pcm, pcm.length, proven).audio.digital) lost++
									total++
								}
				}
			expect(total).toBe(360)
			expect(lost).toBe(0)
		}, 120_000)
})
