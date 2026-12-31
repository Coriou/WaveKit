/**
 * Synthetic CU8, classed analog tracks, real recorder with fake storage.
 * The calls from analogFm are unpitched stand-ins made from 40 steady
 * tones. They contain no speech, so these counts cannot measure speech loss.
 * A weak or short call can end up in the reversible noise quarantine.
 */
import { expect, it } from "vitest"
import {
	addInto,
	analogFm,
	gaussianNoise,
	mulberry32,
	packCu8,
	toneComb,
	type Iq,
} from "../../../mocks/scanner/signals.js"
import { FS } from "../spectrum/pipeline-harness.js"
import {
	CENTRE,
	harness,
	input,
	snapshot,
} from "./wideband-recorder-harness.js"

const offset = 50_000
const width = 12_500
const sigma = 0.02
const samples = FS * 3.2

// Twelve two-tap averages give a soft hump (power response cos^24, about
// 70 kHz across at -10 dB). Peak spectral density 13 dB above the floor.
function hump() {
	const rng = mulberry32(2)
	const iq = gaussianNoise(rng, samples, sigma)
	const noise = gaussianNoise(
		rng,
		samples + 12,
		sigma * Math.sqrt(10 ** 1.3 - 1),
	)
	for (const x of [noise.re, noise.im])
		for (let stage = 0; stage < 12; stage++)
			for (let i = 0; i + 1 < x.length - stage; i++)
				x[i] = (x[i]! + x[i + 1]!) / 2
	for (let i = 0; i < samples; i++) {
		if (i % (FS * 1.36) >= FS * 0.5) continue
		const a = (2 * Math.PI * offset * i) / FS
		const c = Math.cos(a)
		const s = Math.sin(a)
		iq.re[i]! += noise.re[i]! * c - noise.im[i]! * s
		iq.im[i]! += noise.re[i]! * s + noise.im[i]! * c
	}
	return iq
}

// Fifteen lines across 56 kHz. Centre tooth 13 dB over a 1.5 kHz Hann
// noise bandwidth, about 8 dB total rise in the central 12.5 kHz channel.
function comb() {
	const iq = gaussianNoise(mulberry32(8), samples, sigma)
	const teeth = Array.from(
		{ length: 15 },
		(_, j) => offset + (j - 7) * 4000 + 750,
	)
	const amp = sigma * Math.sqrt(((2 * 1500) / FS) * (10 ** 1.3 - 1))
	const amps = teeth.map((_, j) => amp * Math.cos((j - 7) * 0.14))
	for (const t of [0.1, 1.46, 2.82]) {
		const start = Math.round(t * FS)
		addInto(iq, toneComb(FS * 0.5, FS, teeth, amps, start), start)
	}
	return iq
}

async function record(iq: Iq, delta = 0) {
	const h = harness({
		fs: FS,
		voicePrior: () => ({
			class: "analog-fm",
			labels: [],
			analogVoice: () => true,
			analogTrials: () => ({ attempts: 100, decoded: 0 }),
		}),
		hangMs: 700,
	})
	const bytes = packCu8(iq.re, iq.im)
	const onset = 0.3 * FS
	const end = 2.5 * FS
	const track = (last: number) =>
		snapshot("owner", onset, last, { centreHz: CENTRE + offset + delta })
	for (let i = 0; i < bytes.length; i += FS / 10) {
		h.engine.write(bytes.subarray(i, i + FS / 10))
		const edge = h.engine.liveEdge()
		if (edge >= onset + 0.1 * FS && edge <= end)
			h.rec.track(input("owner", track(edge)))
		await h.pump()
	}
	h.rec.closed("owner", track(end), null, {
		analogFm: true,
		discoveryId: "d_1",
	})
	// Advance reports past the holdback. These samples are outside the file.
	h.engine.write(bytes.subarray(0, FS * 4))
	await h.pump()
	await h.rec.idle()
	expect(h.ops).toHaveLength(1)
	return h.ops[0]!
}

for (const [kind, generate, rise] of [
	["hump", hump, 13],
	["comb", comb, 8],
] as const) {
	it(`the first ${kind} goes to quarantine even with past voice proof`, async () => {
		expect(await record(generate())).toMatchObject({
			outcome: "aborted",
			noise: { reason: "noise", branch: "noise" },
		})
	}, 120_000)

	function recordCall(
		length: number,
		delta: number,
		cnr: number,
		ctcssHz: number | null,
	) {
		const iq = generate()
		// Nominal C/(N+I) in a 12.5 kHz slot. Use the centre rise for the
		// adjacent channel and the bare noise floor outside the interference.
		const db = (delta === 50_000 ? 0 : rise) + cnr
		const amp = sigma * Math.sqrt(((2 * width) / FS) * 10 ** (db / 10))
		const call = analogFm(
			mulberry32(77),
			FS * length,
			FS,
			offset + delta,
			amp,
			{ ctcssHz, rmsDeviationHz: 900 },
		)
		const start = length === 0.24 ? 1.52 : 0.4
		addInto(iq, call, Math.round(FS * start))
		return record(iq, delta)
	}

	for (const length of [0.24, 2])
		for (const delta of [0, width, 50_000])
			for (const cnr of [-3, 3, 18])
				for (const tone of [null, 88.5]) {
					it(`${kind}, ${length} s, offset ${delta} Hz, ${cnr} dB, tone ${tone}`, async () => {
						const op = await recordCall(length, delta, cnr, tone)
						const quarantine =
							length === 0.24 ||
							(delta === 50_000 &&
								(cnr === -3 || (kind === "hump" && cnr === 3 && tone === null)))
						if (quarantine)
							expect(op).toMatchObject({
								outcome: "aborted",
								noise: { reason: "noise" },
							})
						else expect(op.outcome).toBe("finalized")
					}, 120_000)
				}
}
