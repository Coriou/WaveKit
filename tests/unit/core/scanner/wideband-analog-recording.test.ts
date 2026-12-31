/**
 * Default-config analog recordings through the real scanner pipeline: an in-process fake source
 * (no network), the inline spectrum engine, the real evidence store and WAV files on disk.
 */
// WAVEKIT_REQUIRE_NFM_WASM=1: fail rather than run the JS chain (wideband-recorder-harness.ts).
import "./recorder-dsp-required.js"
import { readFile, readdir, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	CENTRE,
	FS,
	serviceHarness,
} from "../../../mocks/scanner/service-fakes.js"
import type { PipelineHost } from "../../../../src/core/spectrum/pipeline-host.js"
import type { LiveObservation } from "../../../../src/core/scanner/job-runner.js"
import type {
	DecodeEvidence,
	ScannerSettings,
} from "../../../../src/core/scanner/types.js"
import type { RecordingPrivacy } from "../../../../src/core/scanner/channel/recording-privacy.js"
import type { WidebandAnalogRecorder } from "../../../../src/core/scanner/channel/wideband-analog-recorder.js"
import {
	CTCSS_TEST_HZ,
	NfmSource,
	VOICE_TONES_HZ,
	goertzel,
	wavDurationMs,
} from "./wideband-nfm-fixtures.js"

const OFFSET_HZ = 93_750
const RANGE = [{ startHz: 446_000_000, endHz: 446_300_000 }]
/** 25 ms of IQ per write, like a live source's chunking, with event-loop turns in between. */
const CHUNK = FS / 40

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c()
})

function harness(patch?: (s: ScannerSettings) => void) {
	const h = serviceHarness(patch ? { patch } : {})
	cleanups.push(async () => {
		await h.service.stop()
		await rm(h.dir, { recursive: true, force: true })
	})
	return h
}

const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/** Feeds `seconds` of noise with the NFM carrier keyed when `on`, yielding between chunks. */
async function feed(
	h: ReturnType<typeof harness>,
	src: NfmSource,
	seconds: number,
	on: boolean,
): Promise<void> {
	const chunks = Math.round((seconds * FS) / CHUNK)
	for (let i = 0; i < chunks; i++) {
		h.fanout.write(Buffer.from(src.next(CHUNK, on)))
		await turn()
		await turn()
	}
}

async function wavs(dir: string): Promise<string[]> {
	const root = join(dir, "recordings", "analog")
	let discoveries: string[]
	try {
		discoveries = await readdir(root)
	} catch {
		return []
	}
	const out: string[] = []
	for (const d of discoveries)
		for (const name of await readdir(join(root, d)))
			if (name.endsWith(".wav")) out.push(join(root, d, name))
	return out
}

/** Waits for every analog operation the recorder began (and any continuation) to settle. */
async function settle(h: ReturnType<typeof harness>): Promise<void> {
	await (
		h.service as unknown as { widebandAnalog: WidebandAnalogRecorder }
	).widebandAnalog.idle()
}

/**
 * Transmission + pre-roll + hang (2000 ms), the default hold settings: the 300 ms pre-roll is static
 * before the carrier, trimmed to 150 ms before the onset (onset-trim.ts).
 */
function expectedMs(txSeconds: number): number {
	return txSeconds * 1000 + 150 + 2000
}

/** Check the keyed tones near both ends of the voice, clear of pre-roll and hang. */
function expectVoice(wav: Buffer, seconds: number): void {
	const pcm = new Int16Array(
		wav.buffer,
		wav.byteOffset + 44,
		(wav.length - 44) / 2,
	)
	for (const from of [2400, (seconds - 1) * 8000]) {
		const power = (hz: number) => goertzel(pcm, 8000, hz, from, from + 7200)
		const voice = VOICE_TONES_HZ.reduce((sum, hz) => sum + power(hz), 0)
		expect(voice).toBeGreaterThan(1000 * power(CTCSS_TEST_HZ))
	}
}

describe("wideband analog recording with the default config", () => {
	it("keeps one WAV for a passive in-window NFM transmission, pre-roll to hang", async () => {
		const h = harness()
		await h.service.start()
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
		await feed(h, src, 1, false)
		await feed(h, src, 3, true)
		await feed(h, src, 3.5, false)
		await settle(h)
		const files = await wavs(h.dir)
		expect(files).toHaveLength(1)
		const wav = await readFile(files[0]!)
		expect(Math.abs(wavDurationMs(wav) - expectedMs(3))).toBeLessThanOrEqual(
			200,
		)
		expectVoice(wav, 3)
		// Listed against the discovery, with the CTCSS tone as analog evidence.
		const discoveryId = files[0]!.split("/").at(-2)!
		const d = h.service.getDiscovery(discoveryId)
		expect(d?.evidence.recordings).toBe(1)
		expect(d?.proof?.tone?.ctcssHz).toBe(CTCSS_TEST_HZ)
		// The recordings API resolves it by its scanner alias.
		const alias = `${discoveryId}~${files[0]!.split("/").at(-1)!}`
		// The resolver answers the real path (macOS /tmp is a symlink to /private/tmp).
		expect(h.service.recordingPath(alias)).toBe(await realpath(files[0]!))
	}, 120_000)

	it("a 28 s transmission yields exactly one recording", async () => {
		const h = harness()
		await h.service.start()
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ, seed: 3 })
		// 1 s first: inside the startup epoch's settle window tracks are unverified (never recorded).
		await feed(h, src, 1, false)
		// Fed about twice as fast as real time; sample indices, not wall time, set the file bounds.
		await feed(h, src, 28, true)
		await feed(h, src, 3.5, false)
		await settle(h)
		const files = await wavs(h.dir)
		expect(files).toHaveLength(1)
		const wav = await readFile(files[0]!)
		expectVoice(wav, 28)
		expect(Math.abs(wavDurationMs(wav) - expectedMs(28))).toBeLessThanOrEqual(
			200,
		)
	}, 300_000)

	it("refuses a recording past storage.maxRecordingsMb and leaves nothing behind", async () => {
		// One reservation is a full 120 s file (1.92 MB): a 1 MB cap refuses it at admission.
		const h = harness(s => {
			s.storage.maxRecordingsMb = 1
		})
		await h.service.start()
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
		await feed(h, src, 1, false)
		await feed(h, src, 3, true)
		await feed(h, src, 3.5, false)
		await settle(h)
		expect(await wavs(h.dir)).toEqual([])
		const staged = await readdir(join(h.dir, ".analog-operations")).catch(
			() => [],
		)
		expect(staged).toEqual([])
	}, 120_000)

	it("records nothing for a job with record.analog false", async () => {
		const h = harness(s => {
			s.passive.enabled = false
		})
		await h.service.start()
		await h.service.createJob({
			sourceId: "rtl",
			mode: "in-window",
			ranges: RANGE,
			record: { analog: false },
		})
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
		await feed(h, src, 1, false)
		await feed(h, src, 3, true)
		await feed(h, src, 3.5, false)
		await settle(h)
		expect(await wavs(h.dir)).toEqual([])
		expect(
			h.service.listDiscoveries({}).items.some(d => d.evidence.recordings > 0),
		).toBe(false)
	}, 120_000)

	it("records for a job with the default record.analog", async () => {
		const h = harness(s => {
			s.passive.enabled = false
		})
		await h.service.start()
		await h.service.createJob({
			sourceId: "rtl",
			mode: "in-window",
			ranges: RANGE,
		})
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
		await feed(h, src, 1, false)
		await feed(h, src, 3, true)
		await feed(h, src, 3.5, false)
		await settle(h)
		expect(await wavs(h.dir)).toHaveLength(1)
	}, 120_000)
})

it.each(["job", "display"])(
	"releases the recording slot when the last consumer (%s) stops during the hang",
	async last => {
		const h = harness(s => {
			s.passive.enabled = false
		})
		await h.service.start()
		const job = await h.service.createJob({
			sourceId: "rtl",
			mode: "in-window",
			ranges: RANGE,
		})
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
		await feed(h, src, 1, false)
		await feed(h, src, 3, true)
		await feed(h, src, 0.8, false)
		const { widebandAnalog: rec } = h.service as unknown as {
			widebandAnalog: WidebandAnalogRecorder
		}
		// A pending write or scheduled drain could notice the missing engine on its own.
		interface Session {
			admitted: boolean
			observations: Set<string>
			scheduled: boolean
			file: { writing: boolean } | null
		}
		const { sessions } = rec as unknown as { sessions: Map<string, Session> }
		await vi.waitFor(() => {
			const [call] = sessions.values()
			expect(call?.observations.size).toBe(0)
			expect(call?.admitted).toBe(true)
			expect(call?.scheduled).toBe(false)
			expect(call?.file?.writing).toBe(false)
		})
		expect(rec.activeOn("rtl")).toBe(1)
		const { spectrum } = h.service
		if (last === "display") await spectrum.acquire("rtl", "ws:display")
		await h.service.cancelJob(job.id)
		if (last === "display") {
			expect(rec.activeOn("rtl")).toBe(1)
			await spectrum.release("rtl", "ws:display")
		}
		expect(spectrum.engine("rtl")).toBeUndefined()
		await vi.waitFor(() => expect(rec.activeOn("rtl")).toBe(0))
		// The missing last second of privacy reports cannot be supplied by a stop.
		expect(await wavs(h.dir)).toEqual([])
	},
	120_000,
)

async function voicedHang(hangMs = 2000) {
	const h = harness(s => {
		s.hold.hangMs = hangMs
	})
	await h.service.start()
	const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
	await feed(h, src, 1, false)
	await feed(h, src, 3, true)
	await feed(h, src, 0.8, false)
	const active = activeCall(h)
	expect(active.call.observations.size).toBe(0)
	expect(active.call.next).toBe(active.engine.liveEdge())
	return { h, src, ...active }
}

function activeCall(h: ReturnType<typeof harness>) {
	const engine = h.service.spectrum.engine("rtl")!
	const batch = engine as unknown as {
		host: PipelineHost & {
			pipeline: {
				finishBlock(): void
				discardFaultedBlock(): void
				onBytes(start: number, bytes: Uint8Array): void
			}
		}
		flushBatch(): void
		beginStream(): void
	}
	batch.flushBatch()
	const { widebandAnalog: rec } = h.service as unknown as {
		widebandAnalog: WidebandAnalogRecorder
	}
	const { sessions } = rec as unknown as {
		sessions: Map<
			string,
			{
				observations: Set<string>
				done: boolean
				next: number
				privacy: RecordingPrivacy
				seg: { endTarget: number }
				file: { startSample: number }
			}
		>
	}
	const [call] = sessions.values()
	expect(call).toBeDefined()
	return { engine, batch, call: call! }
}

it("starts early voice at the first accepted frame after an off-grid settle", async () => {
	const h = harness(s => {
		s.sweep.settleMs.network = 51
		s.detection.fftSize = 2048
	})
	await h.service.start()
	const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ, syllables: true })
	await feed(h, src, 1, false)
	await h.tuner.setFrequency("rtl", CENTRE + 12_500, { origin: "rest" })
	await feed(h, src, 0.1, false)
	// Check the actual recorder input before the independent closing
	// classification, which can discard even an aligned synthetic call.
	await feed(h, src, 1.5, true)
	const { engine, call } = activeCall(h)
	const settled = engine.currentEpoch().startSample!
	expect(settled % 2048).toBe(1024)
	const first = settled + 1024
	expect(call.file.startSample).toBe(first)
	expect(call.next).toBeGreaterThan(first + FS)
	const { privacy } = call
	expect(privacy.through).toBeGreaterThan(first + FS)
	expect(privacy.covers(first, privacy.through)).toBe(true)
	expect(privacy.covers(first - 1, privacy.through)).toBe(false)
}, 120_000)

it.each(["pre-roll", "voice"])(
	"handles a discarded block in the %s",
	async where => {
		const h = harness()
		await h.service.start()
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
		const inside = where === "voice"
		await feed(h, src, inside ? 1 : 0.925, false)
		if (inside) await feed(h, src, 1.025, true)
		const engine = h.service.spectrum.engine("rtl")!
		const batch = engine as unknown as {
			host: { pipeline: { finishBlock(): void; discardFaultedBlock(): void } }
			flushBatch(): void
		}
		batch.flushBatch()
		const { pipeline } = batch.host
		// Lose [900, 950) ms of analysis or a block one second into the call.
		// The ring still holds all of the IQ.
		const discard = vi.spyOn(pipeline, "discardFaultedBlock")
		vi.spyOn(pipeline, "finishBlock").mockImplementationOnce(() =>
			pipeline.discardFaultedBlock(),
		)
		await feed(h, src, 0.075, inside)
		expect(discard).toHaveBeenCalledOnce()
		await feed(h, src, inside ? 1.9 : 3, true)
		await feed(h, src, 3.5, false)
		await settle(h)
		const files = await wavs(h.dir)
		expect(files).toHaveLength(inside ? 0 : 1)
		if (inside) return
		const wav = await readFile(files[0]!)
		expectVoice(wav, 3)
		// The tracker's last active block ends at 4050 ms, followed by 2 s of hang.
		expect(wavDurationMs(wav)).toBe(6050 - 950)
	},
	120_000,
)

it.each([2010, 1995])(
	"trims a completed %i ms hang at the last analysed slice on retune",
	async hangMs => {
		const { h, src, engine, batch, call } = await voicedHang(hangMs)
		await feed(h, src, 1.225, false)
		// Offset the final 25 ms slice so even the shorter target, 5 ms
		// before analysis ends, falls inside a slice crossing the boundary.
		h.fanout.write(Buffer.from(src.next(CHUNK / 2, false)))
		await turn()
		await turn()
		await feed(h, src, 0.025, false)
		batch.flushBatch()
		const through = 6 * FS + 2 * CHUNK
		expect(call.next).toBe(through + CHUNK / 2)
		expect(call.seg.endTarget).toBe(through + ((hangMs - 2000) * FS) / 1000)
		expect(call.privacy.through).toBe(through)
		const { startSample } = call.file
		const old = engine.currentEpoch().epoch
		await h.tuner.setFrequency("rtl", CENTRE + 1_000_000, { origin: "rest" })
		await feed(h, src, 1.5, false)
		expect(engine.currentEpoch().epoch).toBeGreaterThan(old)
		await h.service.stop()
		const files = await wavs(h.dir)
		expect(files).toHaveLength(1)
		const wav = await readFile(files[0]!)
		expectVoice(wav, 3)
		const ms = wavDurationMs(wav)
		expect(ms).toBeGreaterThan(4900)
		expect(startSample + Math.round((ms * FS) / 1000)).toBeLessThanOrEqual(
			through - CHUNK / 2,
		)
	},
	120_000,
)

it.each(["stop", "restart"])(
	"cuts a mid-block reply out of a voiced hang on %s",
	async boundary => {
		const { h, src, engine, batch, call } = await voicedHang()
		const reply = engine.liveEdge()
		const { startSample } = call.file
		await feed(h, src, 0.025, true)
		batch.flushBatch()
		expect(call.next).toBe(reply + CHUNK)
		expect(call.privacy.through).toBe(reply)
		if (boundary === "restart") batch.beginStream()
		await h.service.stop()
		const files = await wavs(h.dir)
		expect(files).toHaveLength(1)
		const ms = wavDurationMs(await readFile(files[0]!))
		expect(ms).toBeGreaterThan(3000)
		expect(startSample + Math.round((ms * FS) / 1000)).toBeLessThanOrEqual(
			reply,
		)
	},
	120_000,
)

it("ends the old hang before the opening acknowledgement of the new ring", async () => {
	const { h, src, engine, batch, call } = await voicedHang()
	const old = engine.currentEpoch().stream
	const oldCursor = call.next
	const send = batch.host.send.bind(batch.host)
	const pending: Parameters<PipelineHost["send"]>[] = []
	const spy = vi.spyOn(batch.host, "send").mockImplementation((...args) => {
		pending.push(args)
	})
	batch.beginStream()
	const ended = call.done
	const reads = vi.spyOn(engine, "readRing")
	// Fill the replacement ring past the old cursor. Reuse a noise chunk
	// so generating IQ under load does not spend the 2 s evidence deadline.
	const noise = Buffer.from(src.next(CHUNK, false))
	for (let sample = 0; sample < oldCursor; sample += CHUNK) {
		h.fanout.write(noise)
		await turn()
		await turn()
	}
	await feed(h, src, 0.05, true)
	const delayedReads = reads.mock.calls.length
	expect(engine.currentEpoch().stream).toBe(old)
	expect(engine.accounting().workerDroppedSamples).toBeGreaterThan(0)
	spy.mockRestore()
	for (const args of pending) send(...args)
	expect(engine.currentEpoch().stream).toBe(old + 1)
	await h.service.stop()
	expect(delayedReads).toBe(0)
	expect(ended).toBe(true)
	expect(await wavs(h.dir)).toHaveLength(1)
}, 120_000)

it.each(["discarded block", "failed input"])(
	"rejects a reply lost to a %s after analysis recovers",
	async fault => {
		const { h, src, engine, batch, call } = await voicedHang()
		const { pipeline } = batch.host
		// Isolate recording coverage from a separate tuning doubt that can end the hang early.
		if (fault === "failed input")
			vi.spyOn(
				engine as unknown as { raisePipelineDoubt(): void },
				"raisePipelineDoubt",
			).mockImplementation(() => undefined)
		// Flush the frame held for counter detection so the next block contains the reply.
		await feed(h, src, 0.025, true)
		batch.flushBatch()
		const before = call.privacy.through
		const consume = pipeline.onBytes.bind(pipeline)
		const injected =
			fault === "discarded block"
				? vi
						.spyOn(pipeline, "finishBlock")
						.mockImplementationOnce(() => pipeline.discardFaultedBlock())
				: vi
						.spyOn(pipeline, "onBytes")
						.mockImplementationOnce((start, bytes) => {
							// A throw after consumption can leave a full set of frames for a later summary.
							consume(start, bytes)
							throw new Error("failed input")
						})
		await feed(h, src, 0.025, true)
		batch.flushBatch()
		await feed(h, src, 3, false)
		expect(injected).toHaveBeenCalled()
		expect(engine.accounting().workerDroppedSamples).toBe(0)
		expect(call.privacy.through).toBeGreaterThan(before + 2 * FS)
		await settle(h)
		expect(await wavs(h.dir)).toEqual([])
	},
	120_000,
)

it("discards a voiced WAV when the worker misses a reply in the hang and recovers", async () => {
	const h = harness()
	await h.service.start()
	const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
	await feed(h, src, 1, false)
	await feed(h, src, 3, true)
	const engine = h.service.spectrum.engine("rtl")!
	const batch = engine as unknown as {
		host: PipelineHost
		flushBatch(): void
		onBuffer(buffer: ArrayBuffer): void
	}
	batch.flushBatch()
	// Hold returned buffers for 32 flushes (4 MiB), then let the worker catch up.
	const held: ArrayBuffer[] = []
	const send = batch.host.send.bind(batch.host)
	const spy = vi
		.spyOn(batch.host, "send")
		.mockImplementation((input, buffer) => {
			if (buffer) held.push(buffer)
			send(input)
		})
	for (let i = 0; i < 32; ++i) {
		await feed(h, src, 0.025, false)
		batch.flushBatch()
	}
	expect(engine.accounting().workerDroppedSamples).toBe(0)
	const start = engine.liveEdge()
	await feed(h, src, 0.025, true)
	expect(engine.accounting().workerDroppedSamples).toBe(CHUNK)
	expect(engine.readRing(start, start + CHUNK)?.bytes.length).toBe(2 * CHUNK)
	spy.mockRestore()
	for (const buffer of held) batch.onBuffer(buffer)
	await feed(h, src, 3, false)
	await settle(h)
	expect(await wavs(h.dir)).toEqual([])
}, 120_000)

it.each(["export timeout", "forced close", "normal"])(
	"a rate restart after %s keeps unfinished audio only with a clean drain",
	async fault => {
		const h = harness()
		await h.service.start()
		const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
		await feed(h, src, 1, false)
		await feed(h, src, 3, true)
		const engine = h.service.spectrum.engine("rtl")!
		const { host } = engine as unknown as { host: PipelineHost }
		// The worker stops processing input. Closing it loses the pending batches.
		if (fault !== "normal")
			vi.spyOn(host, "send").mockImplementation(() => undefined)
		if (fault === "export timeout")
			vi.spyOn(host, "exportState").mockRejectedValue(new Error("timeout"))
		const close = vi.spyOn(host, "close")
		if (fault === "forced close") close.mockResolvedValue(false)
		await feed(h, src, 0.2, true)
		expect(engine.liveEdge()).toBe(4.2 * FS)
		h.sources.setCaps("rtl", { sampleRate: 2 * FS })
		await turn()
		expect(close).toHaveBeenCalledOnce()
		expect(engine.currentEpoch().sampleRateHz).toBe(2 * FS)
		if (fault === "forced close") await settle(h)
		await h.service.stop()
		expect(engine.reportsDrained()).toBe(true)
		expect(await wavs(h.dir)).toHaveLength(fault === "normal" ? 1 : 0)
	},
	120_000,
)

it("shutdown drains the final reports and saves clear speech still in progress", async () => {
	const h = harness()
	await h.service.start()
	const src = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
	await feed(h, src, 1, false)
	await feed(h, src, 4, true)
	await h.service.stop()
	const files = await wavs(h.dir)
	expect(files).toHaveLength(1)
	expect(wavDurationMs(await readFile(files[0]!))).toBeGreaterThan(3000)
}, 120_000)

it("late encryption after the last job releases its engine spares the replacement recording", async () => {
	const h = harness(s => {
		s.passive.enabled = false
	})
	await h.service.start()
	const internals = h.service as unknown as {
		live: Map<string, LiveObservation>
		recent: LiveObservation[]
		lateVeto: WeakMap<LiveObservation, () => void>
		applyEvidence(live: LiveObservation, ev: DecodeEvidence): boolean
	}
	const spec = { sourceId: "rtl", mode: "in-window" as const, ranges: RANGE }
	const job = await h.service.createJob({ ...spec, record: { analog: false } })
	const old = h.service.spectrum.engine("rtl")!
	const source = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
	await feed(h, source, 1.5, false)
	await feed(h, source, 1.5, true)
	const previous = [...internals.live.values()].find(
		o =>
			o.lastTrack && Math.abs(o.lastTrack.centreHz - CENTRE - OFFSET_HZ) < 5000,
	)!
	expect(previous).toBeDefined()
	await h.service.cancelJob(job.id)
	expect(h.service.spectrum.engine("rtl")).toBeUndefined()
	expect(internals.recent).toContain(previous)
	expect(previous.endedAt).toBeDefined()
	expect(internals.lateVeto.has(previous)).toBe(false)
	await h.service.createJob(spec)
	const replacement = h.service.spectrum.engine("rtl")!
	expect(replacement).not.toBe(old)
	expect(replacement.currentEpoch()).toMatchObject({
		stream: previous.lastTrack!.stream,
		epoch: previous.epoch,
		sampleRateHz: FS,
	})
	internals.applyEvidence(previous, {
		protocol: "dmr",
		metadata: {},
		crcClean: true,
		encrypted: true,
		origin: "ambient",
		at: previous.endedAt!,
		epoch: previous.epoch,
	})
	expect(previous.encrypted).toBe(true)
	const clear = new NfmSource({ fs: FS, offsetHz: OFFSET_HZ })
	await feed(h, clear, 1, false)
	await feed(h, clear, 3, true)
	await feed(h, clear, 3.5, false)
	await settle(h)
	const files = await wavs(h.dir)
	expect(files).toHaveLength(1)
	expect(wavDurationMs(await readFile(files[0]!))).toBeGreaterThan(3000)
}, 120_000)
