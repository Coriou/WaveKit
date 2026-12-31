import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { LiveObservation } from "../../../../src/core/scanner/job-runner.js"
import type { DecodeEvidence } from "../../../../src/core/scanner/types.js"
import type { EvidenceStore } from "../../../../src/core/scanner/store/evidence-store.js"
import {
	probeModesFor,
	type ProbePool,
	type ProbePoolDeps,
} from "../../../../src/core/scanner/probes/probe-pool.js"
import { probeRequest } from "../../../mocks/scanner/probe-fakes.js"
import type { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import { classifySpectral } from "../../../../src/core/scanner/classify/classifier.js"
import { trackOf } from "../../../mocks/scanner/identify-fakes.js"
import { CENTRE, serviceHarness } from "../../../mocks/scanner/service-fakes.js"
import { createRecordingInventory } from "../../../../src/core/recordings/inventory.js"
import { DsdFmeDecoder } from "../../../../src/decoders/builtin/dsd-fme.js"
import { createLogger } from "../../../../src/utils/logger.js"

type Internals = {
	probes: ProbePool
	store: DiscoveryStore
	evidence: EvidenceStore
	live: Map<string, LiveObservation>
	recent: LiveObservation[]
	applyEvidence(live: LiveObservation, ev: DecodeEvidence): void
	onProbeRecordings(r: {
		probeId: string
		probeDir: string
		req: { trackId: string; sourceId: string }
		calls: {
			callId: string
			startedAt: number
			endedAt: number
			talkgroup?: string
			source?: string
			encrypted: boolean
		}[]
	}): void
}
async function harness() {
	const h = serviceHarness({
		patch: s => {
			s.passive.enabled = false
		},
	})
	await h.service.start()
	const job = await h.service.createJob({ sourceId: "rtl", mode: "in-window" })
	const internals = h.service as unknown as Internals
	const epoch = h.service.spectrum.engine("rtl")!.currentEpoch()
	let n = 0
	const observe = (hz = CENTRE + 100_000, peak = -40): LiveObservation => {
		const id = `test${++n}`
		const track = trackOf({
			trackId: id,
			stream: epoch.stream,
			epoch: epoch.epoch,
			centreHz: hz,
			peakDbfs: peak,
		})
		const classification = classifySpectral(track, {
			priors: {},
			protocols: [],
		})
		const startedAt = Date.now()
		const { discoveryId } = internals.store.ingest({
			id,
			sourceId: "rtl",
			jobIds: [job.id],
			track,
			classification,
			startedAt,
			singleBlockSurfacingAllowed: false,
		})
		expect(discoveryId).not.toBeNull()
		const live: LiveObservation = {
			observationId: id,
			sourceId: "rtl",
			trackId: id,
			epoch: epoch.epoch,
			jobIds: [job.id],
			discoveryId,
			startedAt,
			classification,
			probeIds: new Set(),
			lastActivityAt: startedAt,
			lastIngestAt: startedAt,
			lastTrack: track,
			decoded: false,
			encrypted: false,
		}
		internals.live.set(id, live)
		return live
	}
	return { ...h, internals, observe, epoch }
}

describe("discovery deletion producer boundary (review F3)", () => {
	it.each(["psd", "iq"] as const)(
		"DELETE waits for an accepted %s write and invalidates live/recent producers",
		async kind => {
			const h = await harness()
			try {
				const live = h.observe()
				const id = live.discoveryId!
				h.internals.recent.push({ ...live })
				let enter!: () => void
				let release!: () => void
				const entered = new Promise<void>(resolve => {
					enter = resolve
				})
				const gate = new Promise<void>(resolve => {
					release = resolve
				})
				vi.spyOn(h.internals.evidence, "diskState").mockImplementation(
					async () => {
						enter()
						await gate
						return "ok"
					},
				)
				const write =
					kind === "psd"
						? h.internals.evidence.writePsd(id, {
								startHz: CENTRE,
								binHz: 1,
								bins: [-40],
								snrDb: 30,
							})
						: h.internals.evidence.writeIq(id, new Uint8Array(8), {
								sampleRateHz: 4,
								centreHz: CENTRE,
							})
				await entered
				let acknowledged = false
				const deletion = h.service.deleteDiscovery(id).then(ok => {
					acknowledged = true
					return ok
				})
				await Promise.resolve()
				expect(acknowledged).toBe(false)
				release()
				await write
				expect(await deletion).toBe(true)
				expect(live.discoveryId).toBeNull()
				expect(h.internals.recent[0]!.discoveryId).toBeNull()
				expect(existsSync(join(h.dir, "evidence", id))).toBe(false)
				expect(await h.service.evidencePath(id, kind)).toBeNull()
				h.internals.applyEvidence(live, {
					protocol: "dmr",
					identity: { kind: "dmr-cc", value: "1" },
					metadata: {},
					crcClean: true,
					at: Date.now(),
					epoch: live.epoch,
					origin: "probe",
				})
				expect(h.service.listDiscoveries({}).items).toEqual([])
				const probeDir = join(h.dir, "recordings", "dv", "probe-late")
				await mkdir(probeDir, { recursive: true })
				await writeFile(join(probeDir, "late.wav"), Buffer.alloc(4))
				h.internals.onProbeRecordings({
					probeId: "late",
					probeDir,
					req: { trackId: live.trackId, sourceId: "rtl" },
					calls: [],
				})
				await vi.waitFor(() => expect(existsSync(probeDir)).toBe(false))
				expect(existsSync(join(h.dir, "recordings", "dv", id))).toBe(false)
				expect(h.service.recordingPath(`${id}~late.wav`)).toBeNull()
				expect(await h.service.deleteDiscovery(id)).toBe(false)
			} finally {
				await h.service.stop()
			}
		},
	)
	it("requires discovery authority even for orphan files left on disk", async () => {
		const h = await harness()
		try {
			const id = "d_UNKNOWN"
			const dir = join(h.dir, "evidence", id)
			await mkdir(dir, { recursive: true })
			await writeFile(join(dir, "psd.json"), "{}")
			const wavDir = join(h.dir, "recordings", "dv", id)
			await mkdir(wavDir, { recursive: true })
			await writeFile(join(wavDir, "orphan.wav"), Buffer.alloc(4))
			expect(await h.service.evidencePath(id, "psd")).toBeNull()
			expect(h.service.recordingPath(`${id}~orphan.wav`)).toBeNull()
		} finally {
			await h.service.stop()
		}
	})
})

// These are checked identities: this fixture isolates evidence timing and leak caps.
const decode = (o: LiveObservation): DecodeEvidence => ({
	protocol: "dmr",
	contentVerified: true,
	identity: { kind: "dmr-cc", value: "1" },
	metadata: {},
	crcClean: true,
	at: Date.now(),
	epoch: o.epoch,
	origin: "probe",
})

describe("simultaneous adjacent-leak evidence (review F4)", () => {
	it.each([
		"historical",
		"outside-window",
		"other-stream",
		"other-epoch",
		"sample-gap",
		"disconnected",
	])(
		"does not cap a valid decode using a strong %s observation",
		async mode => {
			const h = await harness()
			try {
				const strong = h.observe(CENTRE + 100_000, -10)
				h.internals.applyEvidence(strong, decode(strong))
				expect(h.internals.store.get(strong.discoveryId!)?.confidence).toBe(
					"decoded",
				)
				if (mode === "historical") h.internals.live.delete(strong.trackId)
				else if (mode === "outside-window")
					strong.lastTrack = {
						...strong.lastTrack!,
						centreHz: CENTRE + 2_000_000,
					}
				else if (mode === "other-stream")
					strong.lastTrack = {
						...strong.lastTrack!,
						stream: strong.lastTrack!.stream + 1,
					}
				else if (mode === "other-epoch") strong.epoch += 1
				else if (mode === "sample-gap")
					strong.lastTrack = { ...strong.lastTrack!, lastSample: 0 }
				else h.sources.emit("disconnected", "rtl")
				const weak = h.observe(CENTRE + 200_000, -40)
				h.internals.applyEvidence(weak, decode(weak))
				expect(h.internals.store.get(weak.discoveryId!)).toMatchObject({
					confidence: "decoded",
				})
				expect(
					h.internals.store.get(weak.discoveryId!)?.confidenceCap,
				).not.toBe("adjacent-leak")
			} finally {
				await h.service.stop()
			}
		},
	)
	it("still caps a simultaneous same-window identity at the measured 20 dB boundary", async () => {
		const h = await harness()
		try {
			const strong = h.observe(CENTRE + 100_000, -20)
			h.internals.applyEvidence(strong, decode(strong))
			const weak = h.observe(CENTRE + 200_000, -40)
			h.internals.applyEvidence(weak, decode(weak))
			expect(h.internals.store.get(weak.discoveryId!)).toMatchObject({
				confidence: "candidate",
				confidenceCap: "adjacent-leak",
			})
		} finally {
			await h.service.stop()
		}
	})
	it("uses current power rather than a discovery's historical best", async () => {
		const h = await harness()
		try {
			const strong = h.observe(CENTRE + 100_000, -10)
			h.internals.applyEvidence(strong, decode(strong))
			strong.lastTrack = { ...strong.lastTrack!, peakDbfs: -30 }
			const weak = h.observe(CENTRE + 200_000, -40)
			h.internals.applyEvidence(weak, decode(weak))
			expect(h.internals.store.get(weak.discoveryId!)?.confidence).toBe(
				"decoded",
			)
		} finally {
			await h.service.stop()
		}
	})
})

describe("R14 disabled channel evidence boundary", () => {
	it("default service stop uses the same component handle and preserves accepted discovery evidence", async () => {
		const h = await harness()
		const live = h.observe()
		const first = h.service.beginStop()
		expect(h.service.beginStop()).toBe(first)
		await first.producerSettled
		await h.service.finalizeStopNative()
		await first.completed
		expect(h.internals.store.get(live.discoveryId!)).toBeDefined()
		await h.service.stop()
	})
})

describe("NC2 original probe cleanup before service artifact publication", () => {
	it.each(["decoder", "dv", "success"] as const)(
		"%s cleanup controls the actual publication boundary",
		async failure => {
			const h = await harness()
			const pool = h.internals.probes
			const deps = (pool as unknown as { deps: ProbePoolDeps }).deps
			const removedDv = vi.fn(async () => {
				if (failure === "dv") throw new TypeError("original DV cleanup unknown")
			})
			deps.digitalVoice = {
				addChannel: async config => config,
				ensureStarted: async () => undefined,
				attachDecoder: () => undefined,
				removeChannel: removedDv,
			}
			const live = h.observe()
			const link = vi.spyOn(h.internals.evidence, "linkProbeRecordings")
			const result = pool.request(
				probeRequest({
					jobId: live.jobIds[0]!,
					trackId: live.trackId,
					observationId: live.observationId,
					discoveryId: live.discoveryId,
					sourceId: live.sourceId,
					epoch: h.epoch.epoch,
					targetHz: live.lastTrack!.centreHz,
					protocols: ["nxdn96"],
					record: true,
					holdMs: 60_000,
				}),
			)
			expect(result).toHaveProperty("started")
			if (!("started" in result))
				throw new TypeError("fixture probe not admitted")
			await vi.waitFor(() =>
				expect(h.decoders.created.has(result.started)).toBe(true),
			)
			const dir = join(h.dir, "recordings", "dv", `probe-${result.started}`)
			expect(existsSync(dir)).toBe(true)
			await writeFile(join(dir, "owned.wav"), Buffer.alloc(4))
			if (failure === "decoder") {
				let original = true
				vi.spyOn(h.decoders, "removeEphemeralDecoder").mockImplementation(
					async id => {
						// Model accepted manager map retirement despite failure of its ORIGINAL writer stop.
						h.decoders.created.delete(id)
						if (original) {
							original = false
							throw new TypeError("original decoder cleanup unknown")
						}
					},
				)
			}
			if (failure === "success") {
				await pool.release(result.started)
				await vi.waitFor(() => expect(link).toHaveBeenCalledOnce())
				await h.service.stop()
			} else {
				await expect(pool.release(result.started)).rejects.toMatchObject({
					code: "SCANNER_PROBE_CLEANUP_FAILED",
				})
				await expect(pool.release(result.started)).rejects.toMatchObject({
					code: "SCANNER_PROBE_CLEANUP_FAILED",
				})
				expect(removedDv).toHaveBeenCalled()
				expect(link).not.toHaveBeenCalled()
				expect(existsSync(join(dir, "owned.wav"))).toBe(true)
				expect(pool.channelBaselineKnown).toBe(false)
				expect(pool.status()[0]?.state).toBe("stopping")
				await expect(h.service.stop()).rejects.toMatchObject({
					code: "SCANNER_COMPONENT_CLEANUP_FAILED",
				})
				expect(link).not.toHaveBeenCalled()
				expect(existsSync(join(dir, "owned.wav"))).toBe(true)
			}
		},
	)
})

// No probe call file is listed: nothing on disk says a clear call (callTrustAdmits) matched it. It
// is parked in its discovery's folder (scanner retention) and never named by an observation.
describe("probe call recordings never reach the recordings list", () => {
	const pad = (n: number): string => String(n).padStart(2, "0")
	const stamp = (ms: number): string => {
		const d = new Date(ms)
		return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
	}
	/** A valid 8 kHz mono s16 WAV of `seconds`. */
	const wav = (seconds: number): Buffer => {
		const data = 8000 * 2 * seconds
		const b = Buffer.alloc(44 + data)
		b.write("RIFF", 0)
		b.writeUInt32LE(36 + data, 4)
		b.write("WAVEfmt ", 8)
		b.writeUInt32LE(16, 16)
		b.writeUInt16LE(1, 20)
		b.writeUInt16LE(1, 22)
		b.writeUInt32LE(8000, 24)
		b.writeUInt32LE(16000, 28)
		b.writeUInt16LE(2, 32)
		b.writeUInt16LE(16, 34)
		b.write("data", 36)
		b.writeUInt32LE(data, 40)
		return b
	}

	it.each([
		["auto", "none"],
		["dmr", "none"],
		["p25", "encrypted-dropped"],
		["ysf", "cut"],
	])(
		"requests WAVs only for explicit non-DMR probes (%s)",
		async (mode, mark) => {
			const h = await harness()
			try {
				const live = h.observe()
				const { probes, store, evidence } = h.internals
				const link = vi.spyOn(evidence, "linkProbeRecordings")
				const step = probeModesFor("tdma-ms", [])[0]!
				const req = probeRequest({
					jobId: live.jobIds[0]!,
					trackId: live.trackId,
					observationId: live.observationId,
					discoveryId: live.discoveryId,
					epoch: h.epoch.epoch,
					targetHz: live.lastTrack!.centreHz,
					record: true,
					modes: [{ ...step, options: { mode } }],
				})
				const result = probes.request(req)
				if (!("started" in result)) throw new TypeError("probe not admitted")
				const id = result.started
				await vi.waitFor(() => expect(h.decoders.created.has(id)).toBe(true))
				const config = h.decoders.created.get(id)!.config
				const logger = createLogger({ level: "fatal" })
				const args = new DsdFmeDecoder(config, logger)["getDecoderArgs"]()
				const records = mark !== "none"
				expect(args.includes("-7")).toBe(records)
				expect(args.includes("-P")).toBe(records)
				live.encrypted = mode !== "ysf"
				if (records) {
					const at = stamp(live.startedAt)
					const name =
						mode === "ysf"
							? `TEMP_${at}_1A2B.wav`
							: `${at}_00001_P25_1A3_GROUP_TGT_9_SRC_21.wav`
					const dir = String(config.options["perCallRecordingDir"])
					await writeFile(join(dir, name), wav(1))
				} else {
					const startedAt = new Date(live.startedAt).toISOString()
					for (const protocol of mode === "auto" ? ["dmr", "p25p1"] : ["dmr"]) {
						const encrypted = protocol === "dmr"
						h.decoders.emitOutput(id, {
							type: "call_end",
							timestamp: new Date(),
							data: { protocol, callId: protocol, startedAt, encrypted },
						})
					}
				}
				await probes.release(id)
				expect(link).toHaveBeenCalledTimes(records ? 1 : 0)
				await vi.waitFor(() => {
					const row = store.observations(live.discoveryId!, null, 100).items[0]!
					expect(row.recordingIds).toEqual([])
					expect(row.recording ?? "none").toBe(mark)
				})
			} finally {
				await h.service.stop()
			}
		},
	)

	it("parks every over of a conversation, even of clear-flagged calls, and lists none", async () => {
		const h = await harness()
		try {
			const live = h.observe()
			// The observation keeps the latest decode only: TG 9, SRC 2002.
			live.talkgroup = "9"
			live.source = "2002"
			const t0 = Math.floor(live.startedAt / 1000) * 1000
			const first = `${stamp(t0)}_00042_YSF_1A3_GROUP_TGT_9_SRC_2001.wav`
			const second = `${stamp(t0 + 1_000)}_00043_YSF_1A3_GROUP_TGT_9_SRC_2002.wav`
			const probeDir = join(h.dir, "recordings", "dv", "probe-scn-test-1")
			await mkdir(join(probeDir, "WAV"), { recursive: true })
			await writeFile(join(probeDir, "WAV", first), wav(1))
			await writeFile(join(probeDir, "WAV", second), wav(2))
			h.internals.onProbeRecordings({
				probeId: "scn-test-1",
				probeDir,
				req: { trackId: live.trackId, sourceId: live.sourceId },
				calls: [
					{
						callId: "c1",
						startedAt: t0,
						endedAt: t0 + 1_000,
						talkgroup: "9",
						source: "2001",
						encrypted: false,
					},
					{
						callId: "c2",
						startedAt: t0 + 1_000,
						endedAt: t0 + 3_000,
						talkgroup: "9",
						source: "2002",
						encrypted: false,
					},
				],
			})
			const target = join(h.dir, "recordings", "dv", live.discoveryId!)
			await vi.waitFor(() => {
				expect(existsSync(probeDir)).toBe(false)
			})
			expect(existsSync(join(target, first))).toBe(true)
			expect(existsSync(join(target, second))).toBe(true)
			const inventory = createRecordingInventory({
				dsdFmeDirs: () => [],
				scannerRecordingsDir: () => join(h.dir, "recordings"),
				discoveryCentreHz: id => (id === live.discoveryId ? 145_500_000 : null),
				now: () => Date.now() + 60_000,
				logger: createLogger({ level: "fatal" }),
			})
			const page = await inventory.list({})
			expect(
				page.items.filter(i => i.discoveryId === live.discoveryId),
			).toEqual([])
			expect(JSON.stringify(page)).not.toContain(first)
			expect(JSON.stringify(page)).not.toContain(second)
		} finally {
			await h.service.stop()
		}
	})
})
