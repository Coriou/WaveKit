/**
 * Recording admission in the wideband analog recorder (W1, scanner.admission): a data buzz on a
 * channel with no digital evidence (prior `none`, kept at once before) ends `discarded:noise` at
 * its finish: counted in the decision counts and `recent`, its operation cancelled (the .wav.part
 * never linked, so no final WAV) and one `Analog file discarded as noise` line logged with ids and
 * numbers only. Admission off keeps it as before; a syllabic voice with carrier quieting, a
 * buzz over its own CTCSS tone, or a buzz file sharing another discovery's joined voice, is kept.
 * Hard speech at 5 dB CNR can read as noise even on a channel with proven
 * analog voice. All signals are modelled (synthetic).
 */
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AnalogOperations } from "../../../../src/core/scanner/store/analog-operations.js"
import { Writable } from "node:stream"
import pino from "pino"
import { describe, expect, it } from "vitest"
import { counterIds, makeObs } from "../../../mocks/scanner/observations.js"
import { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import {
	LATE_VERDICT_GRACE_MS,
	type VoicePrior,
} from "../../../../src/core/scanner/channel/recording-verdict.js"
import {
	HARNESS_T0,
	LOW_FS,
	LOW_OFFSET,
	harness,
	input,
	snapshot,
} from "./wideband-recorder-harness.js"
import { FskSource } from "./wideband-nfm-fixtures.js"
import { contentIq, HARD_SPEECH_CASES } from "./speech-content-fixtures.js"

type Harness = ReturnType<typeof harness>

const LOW = { centreHz: 100_000_000 + LOW_OFFSET }
/** No digital evidence, no analog proof: prior strength `none` (kept at once before admission). */
const analogFm: VoicePrior = {
	labels: [],
	class: "analog-fm",
	analogVoice: () => false,
}

const codes = (h: Harness): string[] =>
	h.rec.diagnostics().recent.map(d => d.code)

function capture(): { logger: pino.Logger; lines: Record<string, unknown>[] } {
	const lines: Record<string, unknown>[] = []
	const sink = new Writable({
		write(chunk: Buffer, _enc, done) {
			for (const line of chunk.toString().split("\n"))
				if (line.trim() !== "")
					lines.push(JSON.parse(line) as Record<string, unknown>)
			done()
		},
	})
	return { logger: pino({ level: "info" }, sink), lines }
}

const low = (
	more: {
		admission?: boolean
		hangMs?: number
		ctcssHz?: number | null
		syllables?: boolean
		logger?: pino.Logger
		prior?: VoicePrior
	} = {},
): Harness =>
	harness({
		fs: LOW_FS,
		offset: LOW_OFFSET,
		source: {
			ctcssHz: more.ctcssHz ?? null,
			syllables: more.syllables ?? false,
		},
		decodedLabel: () => null,
		voicePrior: () => more.prior ?? analogFm,
		...(more.admission !== undefined ? { admission: more.admission } : {}),
		...(more.hangMs !== undefined ? { hangMs: more.hangMs } : {}),
		...(more.logger ? { logger: more.logger } : {}),
	})

/**
 * One analog-fm over of `seconds` by "o" (classed by its snapshots), closed, then quiet: a
 * modelled 4FSK buzz (4 800 Bd, DMR-like deviation, plus the source's CTCSS when `ctcssHz`) or
 * the harness's own source (`voice`).
 */
async function over(
	h: Harness,
	seconds: number,
	voice: boolean,
): Promise<void> {
	const fsk = new FskSource({
		fs: h.fs,
		offsetHz: LOW_OFFSET,
		levelsHz: [-1_944, -648, 648, 1_944],
	})
	await feedOver(h, seconds, () =>
		voice ? h.src.next(h.fs / 40, true) : fsk.next(h.fs / 40, true),
	)
}

async function feedOver(
	h: Harness,
	seconds: number,
	chunk: (i: number) => Uint8Array,
): Promise<void> {
	await h.feed(1, false)
	const onset = h.engine.liveEdge()
	const end = onset + seconds * h.fs
	for (let i = 0; i < seconds * 40; i++) {
		h.engine.write(chunk(i))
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
	await h.rec.idle()
}

describe("W1 recording admission: noise on a channel with no digital evidence", () => {
	// Feature: recording-admission, candidate rule RA-2 (W1 integration).
	it("a 6 s data buzz: discarded:noise, counted, in recent, no final WAV, one noise log line", async () => {
		const { logger, lines } = capture()
		const h = low({ logger })
		await over(h, 6, false)
		expect(codes(h)).toContain("discarded:noise")
		expect(h.rec.diagnostics().counts["discarded:noise"]).toBe(1)
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
		expect(h.ops.map(o => o.cancelled)).toEqual(["cancelled"])
		// Reversible discard: the cancel carries the measured facts for the noise quarantine.
		expect(h.ops[0]!.noise).toMatchObject({
			reason: "noise",
			strength: "none",
			// The branch that fired (RA-2's steady-noise reading).
			branch: "noise",
			frequencyHz: expect.any(Number) as number,
		})
		expect(h.ops[0]!.noise!.p10Dbfs).toBeGreaterThan(-25)
		const noise = lines.filter(
			l => l["msg"] === "Analog file discarded as noise",
		)
		expect(noise).toHaveLength(1)
		expect(noise[0]).toMatchObject({
			discoveryId: "d_1",
			reason: "noise",
			strength: "none",
			branch: "noise",
		})
		expect(noise[0]!["p10Dbfs"] as number).toBeGreaterThan(-25)
		expect(noise[0]!["spreadDb"] as number).toBeLessThan(10)
		expect(lines.some(l => l["msg"] === "Analog file kept")).toBe(false)
	}, 120_000)

	it("admission off (scanner.admission.enabled false): the same buzz is kept at once, as before", async () => {
		const h = low({ admission: false })
		await over(h, 6, false)
		expect(codes(h)).not.toContain("discarded:noise")
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("FROZEN: a syllabic voice (carrier quieting between syllables, no CTCSS): kept", async () => {
		const h = low({ syllables: true })
		await over(h, 6, true)
		expect(codes(h)).not.toContain("discarded:noise")
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	it("FROZEN: a voice over its own CTCSS tone is never measured as noise: kept", async () => {
		const h = low({ ctcssHz: 88.5 })
		await over(h, 6, true)
		expect(codes(h)).not.toContain("discarded:noise")
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
	}, 120_000)

	const joinedPrior: VoicePrior = {
		...analogFm,
		channelObservation: () => false,
		knownObservation: () => true,
	}

	it("quarantines joined open-squelch static without a reply", async () => {
		const h = low({ prior: joinedPrior })
		await joinedOver(h, 3.2)
		expect(h.ops).toHaveLength(1)
		expect(h.ops[0]).toMatchObject({
			outcome: "aborted",
			noise: { reason: "noise", branch: "noise", periodicShare: 0 },
		})
	}, 120_000)

	for (const result of [
		"voice",
		"tone",
		"unresolved",
		"evicted",
		"carrier-only",
	] as const)
		it(`a joined trial finishes after a partial hiss file: ${result}`, async () => {
			const store = new DiscoveryStore({
				maxDiscoveries: 100,
				now: () => HARNESS_T0,
				newId: counterIds(),
				rasters: () => [],
			})
			const track = (id: string, centreHz: number) =>
				makeObs({
					id,
					centreHz,
					startedAt: HARNESS_T0,
					cls: "analog-fm",
					gate: "passed",
				})
			const owner = store.ingest(track("o", LOW.centreHz)).discoveryId!
			store.ingest(track("j", LOW.centreHz + 100000))
			const trial = {
				protocol: "analog-fm" as const,
				decoder: "analog-demod",
				order: 1,
				at: HARNESS_T0 + 500,
			}
			expect(store.recordTrial("j", { ...trial, outcome: "running" })).toBe(
				true,
			)
			let applying = false
			let prior = store.voicePrior(owner, () => applying)!
			expect(prior.channelObservation?.("j")).toBe(false)
			expect(prior.observationProof?.("j")).toBeNull()
			const h = harness({
				fs: LOW_FS,
				offset: LOW_OFFSET,
				hangMs: 300,
				source: { ctcssHz: null, syllables: false },
				decodedLabel: () => null,
				voicePrior: () => prior,
			})
			await joinedOver(h, 1.8, undefined, async () => {
				expect(h.ops).toHaveLength(1)
				expect(h.ops[0]).toMatchObject({ outcome: null, cancelled: null })
				expect(h.timers.filter(t => t.live).map(t => t.ms)).toEqual([
					LATE_VERDICT_GRACE_MS,
				])
				expect(h.rec.tonePending("j")).toBe(false)
				expect(h.rec.tonePending("o")).toBe(true)
				if (result === "evicted") {
					prior = {
						...prior,
						knownObservation: () => false,
						observationProof: () => null,
					}
				} else if (result !== "unresolved") {
					// The live trial writes its outcome before recordAnalog.
					// A replay can also have finished its last row before application.
					applying = true
					expect(
						store.recordTrial("j", {
							...trial,
							outcome:
								result === "voice"
									? "heard"
									: result === "tone"
										? "decoded"
										: "carrier-only",
						}),
					).toBe(true)
					expect(prior.observationProof?.("j")).toBeNull()
					if (result !== "carrier-only")
						expect(
							store.recordAnalog("j", {
								mode: "nfm",
								outcome: result === "tone" ? "decoded" : "heard",
								voice: result === "voice",
								tone: { ctcssHz: result === "tone" ? 88.5 : null, dcs: null },
								transport: result === "tone" ? "live" : "replay",
								at: trial.at,
							}),
						).toBe(true)
					applying = false
					expect(prior.observationProof?.("j")).toBe(result !== "carrier-only")
				}
				await h.fire()
			})
			expect(h.rec.tonePending("o")).toBe(false)
			if (result === "carrier-only")
				expect(h.ops[0]).toMatchObject({
					outcome: "aborted",
					noise: { reason: "noise" },
				})
			else expect(h.ops[0]?.outcome).toBe("finalized")
		}, 120_000)

	function weakReply(duration: number, cnrDb: number) {
		return Buffer.concat(
			contentIq(
				{ waveform: { kind: "speech", pauses: "none", depth: 1 }, cnrDb },
				duration,
			),
		)
	}

	const external = {
		...joinedPrior,
		analogVoice: () => true,
		observationProof: () => false,
	}
	for (const [duration, cnrDb] of [
		[0.24, 6],
		[0.3, 6],
		[0.5, 4],
	] as const) {
		it(`keeps an indexed overlap with a ${duration * 1000} ms reply at ${cnrDb} dB`, async () => {
			const h = low({
				prior: external,
				...(duration === 0.5 ? {} : { hangMs: 300 }),
			})
			await joinedOver(
				h,
				duration === 0.5 ? 3.2 : 1.8,
				weakReply(duration, cnrDb),
			)
			expect(h.ops.map(op => op.outcome)).toEqual(["finalized"])
			expect(h.ops[0]?.verdict?.speechHeard).toBe(true)
		}, 120_000)
	}

	for (const proof of [false, null]) {
		it(`keeps an indexed quieted majority with a 300 ms reply at 4 dB and proof ${proof}`, async () => {
			const h = low({ prior: { ...external, observationProof: () => proof } })
			await joinedOver(h, 3.2, weakReply(0.3, 4), async () => {
				expect(h.timers.filter(t => t.live)).toEqual([])
				expect(h.ops[0]).toMatchObject({ outcome: "finalized", frames: 44000 })
			})
		}, 120_000)
	}

	it("finishes a short reply before pending proof can leave the file without a receipt at recovery", async () => {
		const chunks: Int16Array[] = []
		const h = harness({
			fs: LOW_FS,
			offset: LOW_OFFSET,
			hangMs: 300,
			source: { ctcssHz: null, syllables: false },
			decodedLabel: () => null,
			voicePrior: () => ({ ...external, observationProof: () => null }),
			beginWrap: begin => request => {
				const op = begin(request)
				return {
					...op,
					push: pcm => {
						chunks.push(pcm.slice())
						return op.push(pcm)
					},
				}
			},
		})
		await joinedOver(h, 1.8, weakReply(0.24, 6), async () => {
			// Inspect the decision before idle() can release a held file.
			expect(h.timers.filter(t => t.live)).toEqual([])
			expect(h.ops[0]).toMatchObject({
				outcome: "finalized",
				frames: 19200,
				verdict: { speechHeard: true },
			})
			const file = h.ops[0]!
			expect(file.input.binding.sourceId).toBe("rtl")
			const root = await realpath(await mkdtemp(join(tmpdir(), "wk-reply-")))
			try {
				const store = new DiscoveryStore({
					maxDiscoveries: 100,
					now: () => HARNESS_T0,
					newId: counterIds(),
				})
				const { discoveryId } = store.ingest(
					makeObs({
						id: file.input.observationId,
						sourceId: "rtl",
						centreHz: LOW.centreHz,
						startedAt: HARNESS_T0,
					}),
				)
				const open = () =>
					new AnalogOperations({
						root,
						adapter: {
							authorityHealthy: () => true,
							bindingLive: () => true,
							association: (d, o, historical) =>
								store.recordingAssociation(d, o, historical),
							prepare: async metadata => {
								store.prepareRecording(metadata)
							},
							inverse: async id => {
								store.removePreparedRecording(id)
							},
							buildCommitPlan: id => store.buildRecordingCommitPlan(id),
							commitPlanCurrent: plan => store.recordingCommitPlanCurrent(plan),
							publishCommit: plan => store.publishRecordingCommit(plan),
						},
						admits: () => true,
						serialise: async (_id, job) => job(),
						legacyBytes: async () => 0,
						limits: () => ({ maxBytes: 20 * 1024 * 1024, minFreeBytes: 0 }),
						freeBytes: async () => 1e9,
					})
				const writer = open()
				await writer.recover()
				const op = writer.begin({ ...file.input, discoveryId: discoveryId! })
				await op.ready
				for (const pcm of chunks) await op.push(pcm)
				expect((await op.finish(file.cut!, file.verdict)).outcome).toBe(
					"finalized",
				)
				expect(await open().recover()).toMatchObject([
					{ operationId: op.operationId, status: "available" },
				])
			} finally {
				await rm(root, { recursive: true, force: true })
			}
		})
	}, 120_000)

	it("keeps the same joined static with a pitched 240 ms reply at the end", async () => {
		const { logger, lines } = capture()
		const h = low({ logger, prior: joinedPrior })
		const reply = Buffer.concat(
			contentIq(
				{ waveform: { kind: "speech", pauses: "none", depth: 0.3 }, cnrDb: 30 },
				0.24,
			),
		)
		await joinedOver(h, 3.2, reply)
		expect(codes(h)).not.toContain("discarded:noise")
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
		const kept = lines.filter(l => l["msg"] === "Analog file kept")
		expect(kept).toHaveLength(1)
		expect(kept[0]).toMatchObject({ joinedOther: true })
		expect(kept[0]!["periodicShare"]).toBeGreaterThan(0)
		expect(lines.some(l => l["msg"] === "Analog file discarded as noise")).toBe(
			false,
		)
	}, 120_000)
})

const HARD = HARD_SPEECH_CASES.find(
	c => c.name === "lowdev-1000-shallow-30-continuous-cnr-5",
)

/**
 * `over` with modelled hard speech (HARD, no CTCSS) as the IQ, in 0.1 s slices. The same signal
 * runs on before the onset and after the close, so the pre-roll and the hang hold that speech too
 * (a carrier still keyed), not a quieter or louder stretch that would change the file's levels.
 */
async function hardOver(h: Harness, seconds: number): Promise<void> {
	if (HARD === undefined) throw new Error("no hard speech case")
	const slices = contentIq(HARD.signal, seconds + 5.1)
	let next = 0
	const play = async (s: number, each?: () => void): Promise<void> => {
		for (const stop = next + Math.round(s * 10); next < stop; next++) {
			const slice = slices[next]
			if (slice === undefined) return
			h.engine.write(slice)
			each?.()
			await h.pump()
		}
	}
	await play(1)
	const onset = h.engine.liveEdge()
	const end = onset + seconds * h.fs
	await play(seconds, () => {
		const edge = h.engine.liveEdge()
		if (edge - onset >= 0.1 * h.fs)
			h.rec.track(input("o", snapshot("o", onset, Math.min(edge, end), LOW)))
	})
	await play(0.6)
	h.rec.closed("o", snapshot("o", onset, end, LOW), null, {
		analogFm: true,
		discoveryId: "d_1",
	})
	await play(3.5)
	await h.rec.idle()
}

describe("W1 recording admission: a channel with proven analog voice", () => {
	// Feature: recording-admission, candidate rule RA-2 (low-deviation speech).
	it("KNOWN LIMIT: hard speech at 5 dB CNR, no CTCSS, 5 s, no analog proof: discarded:noise", async () => {
		const h = low()
		await hardOver(h, 5)
		expect(codes(h)).toContain("discarded:noise")
		expect(h.ops.map(o => o.outcome)).not.toContain("finalized")
	}, 120_000)

	it("keeps a loud 400 ms reply after a four-second clock in the finished file", async () => {
		const h = low({ prior: { ...analogFm, analogVoice: () => true } })
		const iq = Buffer.concat([
			...contentIq(
				{
					waveform: {
						kind: "fsk",
						baud: 4800,
						levelsHz: [-1800, -600, 600, 1800],
					},
					cnrDb: 35,
				},
				4,
			),
			...contentIq({ waveform: { kind: "loud-speech" }, cnrDb: Infinity }, 0.4),
		])
		const bytes = (2 * h.fs) / 40
		await feedOver(h, 4.4, i => iq.subarray(i * bytes, (i + 1) * bytes))
		expect(h.ops).toHaveLength(1)
		expect(h.ops[0]).toMatchObject({ outcome: "finalized", frames: 53600 })
		expect(h.ops[0]?.content).not.toBe("data-burst")
	}, 120_000)

	it.each([
		["around a change of level", true],
		["inside one steady clock", false],
	])(
		"never names digital a clear 240 ms reply between two bursts, %s",
		async (_name, split) => {
			const h = low({ prior: { ...analogFm, analogVoice: () => true } })
			const wide = [-1800, -600, 600, 1800]
			const ms = 2 * 96 // CU8 at 96 kHz
			const data = (
				levelsHz: number[],
				seed: number,
				from: number,
				to: number,
			) =>
				Buffer.concat(
					contentIq(
						{
							waveform: { kind: "fsk", baud: 2400, levelsHz },
							cnrDb: 35,
							seed,
						},
						Math.ceil(to / 100) / 10,
					),
				).subarray(from * ms, to * ms)
			const reply = Buffer.concat(
				contentIq(
					{
						waveform: { kind: "speech", pauses: "none", depth: 0.3 },
						cnrDb: 30,
						seed: 1,
					},
					0.3,
				),
			).subarray(0, 240 * ms)
			const iq = Buffer.concat(
				split
					? [
							data(wide, 5, 0, 300),
							data([-270, -90, 90, 270], 5, 300, 3860),
							data(wide, 5, 840, 1000),
							reply,
							data(wide, 3, 0, 1740),
						]
					: [data(wide, 5, 0, 1000), reply, data(wide, 5, 0, 3010)],
			)
			const bytes = (2 * h.fs) / 40
			await feedOver(h, split ? 6 : 4.25, i =>
				iq.subarray(i * bytes, (i + 1) * bytes),
			)
			expect(h.ops).toHaveLength(1)
			expect(h.ops[0]).toMatchObject({
				outcome: "finalized",
				// The speech meter alone misses 240 ms on a steady level.
				// The file stays unnamed instead of being called digital.
				verdict: { speechHeard: split },
			})
			expect(h.ops[0]?.content).not.toBe("data-burst")
		},
		120_000,
	)

	it("the same hard speech can go to quarantine even with prior voice proof", async () => {
		const h = low({ prior: { ...analogFm, analogVoice: () => true } })
		await hardOver(h, 5)
		expect(codes(h)).toContain("discarded:noise")
		expect(h.ops[0]?.noise).toMatchObject({ reason: "noise" })
	}, 120_000)
})

/**
 * `over` with open-squelch static whose middle is also tracked as observation "j" (classed
 * analog-fm by its snapshots, joined to the session). A frame of static or 4FSK
 * buzz often reads as pitched by chance and protects a joined file: this seed has none.
 * The optional reply replaces only the last IQ samples, leaving both tracks and their
 * timing unchanged.
 */
async function joinedOver(
	h: Harness,
	seconds: number,
	reply: Uint8Array = new Uint8Array(0),
	beforeIdle?: () => Promise<void>,
): Promise<void> {
	const fsk = new FskSource({
		fs: h.fs,
		seed: 3,
		offsetHz: LOW_OFFSET,
		levelsHz: [-1_944, -648, 648, 1_944],
	})
	const chunk = h.fs / 40
	await h.feed(1, false)
	const onset = h.engine.liveEdge()
	const end = onset + seconds * h.fs
	let jOnset = 0
	for (let i = 0; i < seconds * 40; i++) {
		const iq = fsk.next(chunk, false)
		const start = reply.length - (seconds * 40 - i) * iq.length
		if (start + iq.length > 0) {
			iq.set(
				reply.subarray(Math.max(start, 0), start + iq.length),
				Math.max(-start, 0),
			)
		}
		h.engine.write(iq)
		const edge = h.engine.liveEdge()
		if (edge - onset >= 0.1 * h.fs)
			h.rec.track(input("o", snapshot("o", onset, Math.min(edge, end), LOW)))
		if (edge - onset >= h.fs) {
			if (jOnset === 0) jOnset = edge
			h.rec.track(input("j", snapshot("j", jOnset, edge, LOW)))
		}
		await h.pump()
	}
	await h.feed(0.6, false)
	h.rec.closed("j", snapshot("j", jOnset, end, LOW), null, {
		analogFm: true,
		discoveryId: "d_2",
	})
	h.rec.closed("o", snapshot("o", onset, end, LOW), null, {
		analogFm: true,
		discoveryId: "d_1",
	})
	await h.feed(3.5, false)
	await beforeIdle?.()
	await h.rec.idle()
}
