/**
 * The no-clear-voice fact of a recording (recording-verdict.ts noClearVoice): synthetic sound only.
 * It is a fact beside the verdict and never changes it.
 */
import { describe, expect, it } from "vitest"
import { mulberry32 } from "../../../mocks/scanner/signals.js"
import {
	fileAdmission,
	finishPath,
	noClearVoice,
	type FinishInput,
} from "../../../../src/core/scanner/channel/recording-verdict.js"
import {
	SpeechContentMeter,
	speechReadings,
} from "../../../../src/core/scanner/channel/speech-content.js"
import { contentAudio } from "./speech-content-fixtures.js"

const base: FinishInput = {
	prior: null,
	backedClass: false,
	ownTone: false,
	snapshotClassed: true,
	decodedOwn: false,
	joinedVoice: false,
	notSpeech: false,
	final: true,
	now: 0,
}

function judge(pcm: Int16Array) {
	const meter = new SpeechContentMeter({ quieting: true, symbolClock: true })
	meter.push(pcm)
	const c = meter.result()
	const admission = fileAdmission(c, meter, true, "recording")
	return {
		c,
		admission,
		verdict: finishPath({ ...base, admission, ...speechReadings(c) }).verdict,
		fact: noClearVoice(c, admission.quieting, false),
	}
}

/** White static at `level(frame)` of 32 ms frames. */
function staticAt(frames: number, level: (frame: number) => number) {
	const random = mulberry32(47)
	return Int16Array.from(
		{ length: frames * 256 },
		(_, i) => (random() - 0.5) * Math.sqrt(12) * level(Math.floor(i / 256)),
	)
}
const LOUD = 13_600
/** Loud static broken by 96 ms of quiet carrier twice a second. */
const pulses = () => staticAt(250, f => (f % 16 < 3 ? 120 : LOUD))
/** One level for the whole file, as an open squelch. */
const hiss = () => staticAt(250, () => 4_950)
const speech = (cnrDb: number) =>
	contentAudio({ waveform: { kind: "speech", pauses: "short" }, cnrDb }, 8)
const tone = () =>
	contentAudio({ waveform: { kind: "tone", hz: 1_000 }, cnrDb: 30 }, 8)

/** A weak voice, then the loud static the squelch let through after it. */
const weakThenStatic = (cnrDb: number) => {
	const voice = speech(cnrDb).map(x => x / 4)
	const tail = staticAt(160, () => LOUD)
	const pcm = new Int16Array(voice.length + tail.length)
	pcm.set(voice)
	pcm.set(tail, voice.length)
	return pcm
}

describe("no clear voice", () => {
	it("reads true on pulses and on static", () => {
		for (const pcm of [pulses(), hiss()]) {
			const { fact, verdict } = judge(pcm)
			expect(fact).toBe(true)
			expect(verdict).toBe("discarded:noise")
		}
	})

	it("reads false on a tone and on a strong voice", () => {
		expect(judge(tone()).fact).toBe(false)
		expect(judge(speech(30)).fact).toBe(false)
	}, 20_000)

	it.each([4, 6])(
		"reads false on a %s dB voice, alone or under a loud static tail",
		cnrDb => {
			expect(judge(speech(cnrDb)).fact).toBe(false)
			const tail = judge(weakThenStatic(cnrDb))
			expect(tail.fact).toBe(false)
			expect(tail.verdict).toBe("finish")
		},
		20_000,
	)

	it("is absent when nothing was measured and on a digital signal", () => {
		const { c, admission } = judge(pulses())
		expect(noClearVoice(null, admission.quieting, false)).toBeUndefined()
		expect(noClearVoice(c, null, false)).toBeUndefined()
		expect(noClearVoice(c, admission.quieting, true)).toBeUndefined()
	})

	it("each of the three readings alone reads as a voice", () => {
		const { c, admission } = judge(pulses())
		const q = admission.quieting!
		const fact = (periodicShare: number, quieting: object) =>
			noClearVoice({ ...c, periodicShare }, { ...q, ...quieting }, false)
		expect(fact(0.0499, {})).toBe(true)
		expect(fact(0.05, {})).toBe(false)
		expect(fact(0, { quietedRun: true })).toBe(false)
		expect(fact(0, { quietedPeriodicShare: 0.0999 })).toBe(true)
		expect(fact(0, { quietedPeriodicShare: 0.1 })).toBe(false)
	})
})
