/** A short transmission surrounded by open squelch, including the recorder's 2 s hang. */
import { describe, expect, it } from "vitest"
import { contentIq, type ContentSignal } from "./speech-content-fixtures.js"
import {
	LOW,
	LOW_FS,
	LOW_OFFSET,
	harness,
	input,
	snapshot,
} from "./wideband-recorder-harness.js"

const speech: ContentSignal = {
	waveform: { kind: "speech", pauses: "none" },
	cnrDb: 30,
}

async function reply(
	signal: ContentSignal,
	seconds: number,
	discoveryId: string | null,
) {
	const h = harness({
		fs: LOW_FS,
		offset: LOW_OFFSET,
		clock: () => 0,
		liveClock: true,
		source: { ctcssHz: null },
		voicePrior: () => ({
			class: "analog-fm",
			labels: [],
			analogVoice: () => false,
		}),
		proveVoice: () => ({ discoveryId: "d_new", created: true }),
	})
	const noise = contentIq(
		{
			waveform: { kind: "silent" },
			carrier: false,
			cnrDb: signal.cnrDb,
			seed: 42,
		},
		4.1,
	)
	const start = LOW_FS
	const end = start + Math.round(seconds * LOW_FS)
	const track = (at: number) =>
		snapshot("o", start, at, { ...LOW, obwHz: 8_000, snrDb: 10 })
	for (const part of [
		...noise.slice(0, 10),
		...contentIq(signal, seconds),
		...noise,
	]) {
		h.engine.write(part)
		const edge = h.engine.liveEdge()
		if (edge > start && edge <= end)
			h.rec.track(input("o", track(edge), { discoveryId }))
		if (edge === end + 0.6 * LOW_FS)
			h.rec.closed("o", track(end), null, { analogFm: true, discoveryId })
		await h.pump()
	}
	await h.fire()
	await h.rec.idle()
	return h
}

describe("short replies without a tone", () => {
	it.each([0.8, 1, 1.5])(
		"keeps a %s s reply with and without a discovery",
		async seconds => {
			for (const id of ["d_1", null]) {
				const h = await reply(speech, seconds, id)
				expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
				expect(h.ops[0]!.input.discoveryId).toBe(id ?? "d_new")
			}
		},
	)

	it("still rejects a 4FSK burst even when its carrier quiets the static", async () => {
		const data: ContentSignal = {
			waveform: {
				kind: "fsk",
				baud: 4_800,
				levelsHz: [-1_944, -648, 648, 1_944],
			},
			cnrDb: 30,
		}
		const known = await reply(data, 1, "d_1")
		expect(known.ops[0]?.noise?.branch).toBe("noise")
		const first = await reply(data, 1, null)
		expect(first.ops).toEqual([])
		expect(first.rec.voiceProofCounts().voiceProofRefused).toEqual({ noise: 1 })
	})
})
