import { describe, expect, it } from "vitest"
import {
	CONTENT_FS,
	CONTENT_OFFSET_HZ as offset,
	contentIq,
} from "../scanner/speech-content-fixtures.js"
import { CENTRE, Harness } from "./pipeline-harness.js"

const target = CENTRE + offset
const spacingHz = 12_500

function signals(fs: number) {
	return {
		fs,
		background: contentIq(
			{ waveform: { kind: "silent" }, carrier: false, cnrDb: 30, seed: 42 },
			1,
			fs,
		),
		speech: contentIq(
			{ waveform: { kind: "speech", pauses: "none" }, cnrDb: 30 },
			3,
			fs,
		),
	}
}

const narrow = signals(CONTENT_FS)
const wide = signals(4 * CONTENT_FS)
type Scene =
	| "speech"
	| "carrier"
	| "line"
	| "fading"
	| "flanks"
	| "C4FM"
	| "pager"
	| "pager-512"

/** A 3 s transmission with a second of noise on either side. Both FFTs use 750 Hz bins. */
function replay(
	scene: Scene,
	separation: number,
	{ fs, background, speech } = narrow,
	lineAmp = 95,
	gain = 0.24,
) {
	const h = new Harness({
		sampleRateHz: fs,
		fftSize: fs / 750,
		integrationMs: 40,
	})
	// Put the single FSK transmitter on an edge so its lobes straddle the cut.
	const data = scene === "C4FM" || scene === "pager" || scene === "pager-512"
	const firstChannelHz = data ? target - spacingHz / 2 : target
	// Periodic snapshots can miss the final speech block. Read it as its gate is measured.
	const last = new Map<
		string,
		{ centreHz: number; onBlocks: number; offUsed: boolean }
	>()
	h.pipeline.setGateTrace(t => {
		if (t.endSample !== 4 * fs || !t.on) return
		const track = h.pipeline["tracker"].snapshotOf(t.trackId)
		if (track)
			last.set(t.trackId, {
				centreHz: track.centreHz,
				onBlocks: t.onBlocks,
				offUsed: t.offUsed,
			})
	})
	h.start({ rasters: [{ spacingHz, firstChannelHz }], feed: false })
	h.send({
		kind: "channel-plan",
		plan: {
			sourceId: "s1",
			defaultWidthHz: spacingHz,
			entries: [
				{
					startHz: CENTRE - fs / 2,
					endHz: CENTRE + fs / 2,
					firstChannelHz,
					widthHz: 9_000,
					rasterHz: spacingHz,
					rangeKey: "test",
					burst: false,
				},
			],
		},
	})
	let middle = [...background, ...background, ...background]
	if (scene === "speech") middle = speech
	if (scene === "carrier")
		middle = contentIq({ waveform: { kind: "silent" }, cnrDb: 30 }, 3, fs)
	if (data) {
		// Unequal symbol probabilities give unequal power in the tones.
		const baud = scene === "C4FM" ? 4_800 : scene === "pager" ? 1_200 : 512
		const levelsHz =
			scene === "C4FM"
				? [-1_800, -1_800, -1_800, -600, 600, 1_800]
				: [-4_500, -4_500, -4_500, 4_500]
		middle = contentIq(
			{ waveform: { kind: "fsk", baud, levelsHz }, cnrDb: 30 },
			3,
			fs,
		)
	}
	for (const part of [...background, ...middle, ...background]) {
		const bytes = part.slice()
		for (let j = 0; j < bytes.length / 2; j++) {
			const phase = (2 * Math.PI * (offset + separation) * j) / fs
			let amp = lineAmp
			if (scene === "fading")
				amp = 55 + 40 * Math.cos((2 * Math.PI * 3 * (h.sample + j)) / fs)
			// AM flanks 18 dB down, with weaker inner sidebands bridging the gap.
			if (scene === "flanks")
				amp +=
					24 * Math.cos((2 * Math.PI * 7_500 * j) / fs) +
					5 * Math.cos((2 * Math.PI * 3_750 * j) / fs)
			for (let k = 0; k < 2; k++) {
				const i = 2 * j + k
				bytes[i] = Math.round(
					127.5 +
						gain * (part[i]! - 127.5) +
						amp * (k ? Math.sin(phase) : Math.cos(phase)),
				)
			}
		}
		h.pushBytes(bytes)
	}
	const tracks = h.tracks().filter(t => t.gate === "passed")
	return { tracks, last }
}

function checkPair(
	{ tracks, last }: ReturnType<typeof replay>,
	separation: number,
) {
	const ids = new Set(tracks.map(t => t.trackId))
	expect(ids.size).toBe(2)
	for (const hz of [target, target + separation]) {
		const id = tracks.find(t => Math.abs(t.centreHz - hz) < 1_500)?.trackId
		expect(id).toBeDefined()
		expect(ids.delete(id!)).toBe(true)
		expect(
			tracks
				.filter(t => t.trackId === id)
				.every(t => !t.flags.spur && Math.abs(t.centreHz - hz) < 1_500),
		).toBe(true)
		const end = last.get(id!)
		expect(end).toBeDefined()
		expect(Math.abs(end!.centreHz - hz)).toBeLessThan(1_500)
		expect(end!.onBlocks).toBeGreaterThanOrEqual(75)
		expect(end!.offUsed).toBe(false)
	}
}

describe("a transmission beside a loud line", () => {
	it.each([-9_000, 9_000])(
		"passes speech with the line %i Hz away",
		separation => {
			checkPair(replay("speech", separation), separation)
		},
	)

	it.each([128, 512])(
		"keeps both IDs at the sideband threshold (FFT %i)",
		fft => {
			checkPair(replay("speech", 9_000, fft === 128 ? narrow : wide, 38), 9_000)
		},
	)

	it.each([5, 25])("keeps the talker %i dB below the line", below => {
		// 64 leaves CU8 headroom for both signals. The speech amplitude before mixing is 0.4 full scale.
		const gain = 64 / (0.4 * 127.5 * 10 ** (below / 20))
		checkPair(replay("speech", -9_000, narrow, 64, gain), -9_000)
	})

	it.each(["C4FM", "pager", "pager-512"] as const)(
		"keeps uneven %s tones on one track",
		scene => {
			const { tracks } = replay(scene, 0, narrow, 0)
			expect(new Set(tracks.map(t => t.trackId)).size).toBe(1)
		},
	)

	it("keeps a narrow carrier beside the line", () => {
		const { tracks } = replay("carrier", 9_000)
		expect(
			tracks.some(t => Math.abs(t.centreHz - target) < 750 && t.obwHz <= 3_000),
		).toBe(true)
	})

	it.each(["line", "fading", "flanks"] as const)(
		"passes only the line for %s",
		scene => {
			const { tracks } = replay(scene, 9_000)
			expect(new Set(tracks.map(t => t.trackId)).size).toBe(1)
			expect(
				tracks.every(t => Math.abs(t.centreHz - target - 9_000) < 1_500),
			).toBe(true)
		},
	)
})
