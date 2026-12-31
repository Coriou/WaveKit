/**
 * Real wiring, a clear digital-voice call to a playable, linked recording and back, through
 * every real serializer: the recorder wiring as src/index.ts composes it (its catalogue source,
 * decoder ids and linker), driven by a fake call tap and decoder outputs published as
 * DecoderManager publishes them; the production Activity runtime (inline store and reader); the
 * recordings catalogue and keep service; the recordings and Activity REST routes (Fastify
 * inject); the Activity WebSocket hub and its frame serializer; the link sweep. An encrypted call
 * leaves no file and no link. Real clock, fs and SQLite; synthetic audio and ids only.
 */
import { EventEmitter } from "node:events"
import { readFileSync, readdirSync } from "node:fs"
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	readFile,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Fastify from "fastify"
import pino from "pino"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	poolHarness,
	probeRequest,
	confirmingDecoder,
} from "../../../mocks/scanner/probe-fakes.js"
import { digitalVoiceRoutes } from "../../../../src/api/routes/digital-voice.js"
import {
	CENTRE,
	otherPlacement,
	passCostManager,
	VOICE,
} from "../../decoders/pass-cost-harness.js"
import { activityRoutes } from "../../../../src/api/routes/activity.js"
import {
	recordingRoutes,
	type RecordingRoutesOptions,
} from "../../../../src/api/routes/recordings.js"
import { createCallRecordingLinker } from "../../../../src/core/activity/ingress.js"
import { wireRecordingLinks } from "../../../../src/core/activity/recording-links.js"
import { startActivityRuntime } from "../../../../src/core/activity/runtime.js"
import { builtRowLinkFields } from "../../../../src/core/activity/storage/links.js"
import type { ActivityRuntime } from "../../../../src/core/activity/runtime.js"
import { DV_TAP_SETTLE_MS } from "../../../../src/core/dv-tap/types.js"
import {
	createDvCallRecorderWiring,
	dvCallDecoderIds,
	dvCallTapSourceOf,
} from "../../../../src/core/dv-recorder/wiring.js"
import { createRecordingInventory } from "../../../../src/core/recordings/inventory.js"
import { openRecordingKeepService } from "../../../../src/core/recordings/keep-service.js"
import { composeTransmissions } from "../../../../src/core/transmissions/compose.js"
import { lateBoundRecordingProtection } from "../../../../src/core/recordings/late-bound-protection.js"
import { boundCall, callTag } from "../../../../src/core/dv-recorder/binding.js"
import {
	DvWavWriter,
	wavHeader,
} from "../../../../src/core/dv-recorder/wav-writer.js"
import { DigitalVoiceService } from "../../../../src/core/digital-voice.js"
import {
	DigitalVoiceConfigSchema,
	DvRecordCallsConfigSchema,
} from "../../../../src/config.js"
import type { ActivityPublisher } from "../../../../src/decoders/manager.js"
import type { DecoderOutput } from "../../../../src/decoders/types.js"
import { recordingDsdFmeDirs } from "../../../../src/index.js"
import { callLinkAdmits } from "../../../../src/core/transmissions/redact.js"
import { createDecoder, T0 } from "../../decoders/dsd-fme-call-first-helpers.js"
import type {
	DsdFmeDecoder,
	DsdFmeVoiceCallState,
} from "../../../../src/decoders/builtin/dsd-fme.js"
import { FakeCall, FakeTapSource, GIB, fsWithFree } from "./fake-tap.js"

let nextPort = 41001
const sockets = new Map<number, Socket>()
class Socket extends EventEmitter {
	readonly port = nextPort++
	bind(_port: number, _host: string, done: () => void): void {
		done()
	}
	address() {
		sockets.set(this.port, this)
		return { port: this.port }
	}
	close(): void {
		sockets.delete(this.port)
	}
}
let socket: Socket
vi.mock("node:dgram", () => ({
	createSocket: () => (socket = new Socket()),
}))

const logger = pino({ level: "silent" })
const realNow = (): number => performance.timeOrigin + performance.now()
const DECODER = "dsd-fme"

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
	vi.useRealTimers()
	for (const c of cleanups.splice(0).reverse()) await c()
})

async function compose(
	real = false,
	settings: Record<string, number> = {},
	privateMode?: "ysf" | "dstar",
	id = DECODER,
	free = () => 10 * GIB,
	existingState?: string,
	frequency: () => number | null = () => null,
	random = Math.random,
) {
	const firstCleanup = cleanups.length
	const stateDir =
		existingState ?? (await mkdtemp(join(tmpdir(), "wk-dvwire-")))
	if (!existingState)
		cleanups.push(() => rm(stateDir, { recursive: true, force: true }))
	const nativeDir = join(stateDir, "native")
	if (privateMode) await mkdir(nativeDir, { recursive: true })
	const config = {
		id,
		type: "dsd-fme",
		enabled: true,
		options: privateMode
			? { mode: privateMode, output: "wav", wavDir: nativeDir }
			: {},
	}
	// DecoderManager, structurally: the configured decoder, its outputs (emitted, then published).
	let member = true
	const manager = Object.assign(new EventEmitter(), {
		getConfiguredDecoderConfigs: () => (member ? [config] : []),
		getAllDecoders: () => (member ? [config] : []),
	})
	let publish: ActivityPublisher | null = null
	const emit = (output: DecoderOutput) => {
		output.decoder = id
		manager.emit("decoder:output", id, output)
		publish?.(id, "dsd-fme", output)
	}
	const runtime: ActivityRuntime = await startActivityRuntime({
		enabled: true,
		stateDir,
		logger,
		resolveProvenance: () => {
			const hz = frequency()
			return {
				sourceId: "rtl",
				targetFrequenciesHz: hz === null ? [] : [hz],
				tuningTrust: "unverified",
			}
		},
		execution: "inline",
		queryExecution: "inline",
		limits: { batchWindowMs: 0 },
		setPublisher: p => {
			publish = p
		},
		// New calls are linked by the app recorder, never a native file hint.
		callRecordings: null,
	})
	cleanups.push(() => runtime.close())
	expect(runtime.status).toBe("ready")
	const recordCalls = DvRecordCallsConfigSchema.parse(settings)
	const tap = new FakeTapSource()
	const service = new DigitalVoiceService(
		logger,
		DigitalVoiceConfigSchema.parse({ recordCalls }),
	)
	let adapter: DsdFmeDecoder | undefined
	const decoder = new EventEmitter()
	if (real) {
		// Neither transport binds a port. Use the real datagram and decoder handlers.
		const http = (service as unknown as { http: { start(): Promise<void> } })
			.http
		vi.spyOn(http, "start").mockResolvedValue(undefined)
		const [prepared] = await service.prepareRecordingOutputs(
			await service.prepareDecoderConfigs([config]),
		)
		if (privateMode) {
			expect(service.getStatus().decoders).toEqual([])
			expect(prepared?.options).toMatchObject({
				output: "udp",
				perCallRecordingDir: nativeDir,
			})
			const production = composeTransmissions({ logger })
			cleanups.push(() => production.stop())
			adapter = production.dsdFmeFactory(prepared!, logger)
			const instance = adapter as unknown as {
				recordingLinkable(call: unknown): boolean
			}
			expect(
				instance.recordingLinkable({
					protocol: privateMode,
					flags: { encrypted: false },
				}),
			).toBe(false)
		}
		service.attachDecoder(id, decoder)
		if (!privateMode) await service.start()
		cleanups.push(() => service.destroy())
	}
	let links: ReturnType<typeof wireRecordingLinks> | null = null
	const dir = join(stateDir, "recordings", "dv-calls")
	let keeps: Awaited<ReturnType<typeof openRecordingKeepService>> | null = null
	const inventory = createRecordingInventory({
		protection: lateBoundRecordingProtection(() => keeps ?? undefined),
		dsdFmeDirs: () => recordingDsdFmeDirs(manager, dir),
		dvCallDecoderIds: () => dvCallDecoderIds(manager),
		scannerRecordingsDir: () => null,
		logger,
		// A minute on: a new file is past the catalogue's in-progress wait.
		now: () => realNow() + 60_000,
		activityEventId: key => links?.activityEventId(key) ?? null,
		recordingMeasurements: key => links?.recordingMeasurements(key),
		recordingLinkRefused: key => links?.recordingLinkRefused(key) === true,
	})
	cleanups.push(() => inventory.close?.())
	keeps = await openRecordingKeepService({ stateDir, inventory, logger })
	cleanups.push(() => keeps?.close())
	links = wireRecordingLinks({
		links: runtime.recordingLinks?.() ?? null,
		catalogue: inventory,
		logger,
		now: realNow,
		sweepMs: 3_600_000,
		missingMs: 0,
	})
	cleanups.push(() => links?.close())
	let elapsed = 0
	const now = () => Date.now() + elapsed
	const wiring = createDvCallRecorderWiring({
		config: recordCalls,
		stateDir,
		tapSource: dvCallTapSourceOf(real ? service : tap),
		inventory,
		ingress: createCallRecordingLinker({
			now,
			callRecordings: id => dvCallDecoderIds(manager).includes(id),
			link: op => runtime.recordingLinks?.()?.link(op),
		}),
		decoderIds: () => dvCallDecoderIds(manager),
		outputs: manager,
		protectionInstalled: () => true,
		logger,
		recorder: { fs: fsWithFree(free), now, random },
	})
	cleanups.push(() => wiring.stop())
	expect(wiring.dir).toBe(dir)
	await wiring.start()
	const app = Fastify({ logger: false })
	await app.register(recordingRoutes, {
		inventory,
		authorize: () => undefined,
		authorizeMutation: () => undefined,
		keeps,
		access: {
			leaseDownload: () => ({
				kind: "attached",
				active: () => true,
				release: () => undefined,
			}),
		},
	} as unknown as RecordingRoutesOptions)
	await app.register(digitalVoiceRoutes, { digitalVoice: service })
	await app.register(activityRoutes, {
		service: runtime.service,
		enabled: true,
	})
	cleanups.push(() => app.close())
	return {
		adapter,
		close: async () => {
			for (const c of cleanups.splice(firstCleanup).reverse()) await c()
		},
		advance: (ms: number) => {
			elapsed += ms
		},
		removeMember: () => {
			member = false
		},
		runtime,
		tap,
		emit,
		wiring,
		inventory,
		links,
		app,
		dir,
		service,
		decoder,
		nativeDir,
		keeps,
	}
}

function callOutput(
	type: "call_start" | "call_end",
	callId: string,
	extra: Record<string, unknown> = {},
): DecoderOutput {
	return {
		timestamp: new Date(),
		decoder: DECODER,
		type,
		data: {
			callId,
			protocol: "P25",
			talkgroup: 9,
			source: 2001,
			slot: 1,
			encrypted: false,
			// Known clear by its own clear print (clearEvidence): a P25 link is presented only then.
			encryptionKnown: true,
			clearEvidence: true,
			...(type === "call_end"
				? { duration: 1500 + DV_TAP_SETTLE_MS, flags: { encrypted: false } }
				: {}),
			...extra,
		},
	}
}

describe("a clear digital-voice call to a linked recording and back", () => {
	it("keeps legacy files from an unbound tap hidden even on a clear row", async () => {
		const { runtime, tap, emit, wiring, app, dir } = await compose()
		emit(callOutput("call_start", "c-clear"))
		const call = new FakeCall(tap, { callId: "c-clear", slot: 1 })
		call.voice(1500)
		emit(callOutput("call_end", "c-clear"))
		call.voice(DV_TAP_SETTLE_MS)
		call.end()
		const finals = async () =>
			(await readdir(dir)).filter(n => !n.startsWith("TEMP_"))
		await expect.poll(finals, { timeout: 5_000 }).toHaveLength(1)
		const [name] = await finals()
		expect(name).toMatch(/_dsd-fme_GROUP_TGT_9_SRC_2001\.wav$/)
		const key = `dsd~${name}`
		const store = runtime.recordingLinks?.()
		await expect
			.poll(() => store?.linkedRecordings().includes(key), { timeout: 5_000 })
			.toBe(true)
		expect(store?.recordingEventId(key)).toBeNull()
		const listed = await app.inject({ method: "GET", url: "/api/recordings" })
		expect(listed.statusCode).toBe(200)
		expect((listed.json() as { items: unknown[] }).items).toEqual([])
		const file = await app.inject({
			method: "GET",
			url: `/api/recordings/${encodeURIComponent(key)}/file`,
		})
		expect(file.statusCode).toBe(404)
		expect(wiring.recorder?.counters().recorded).toBe(1)
	}, 30_000)

	it("an encrypted call leaves no file and no link", async () => {
		const { runtime, tap, emit, wiring, app, dir } = await compose()
		emit(callOutput("call_start", "c-enc"))
		const call = new FakeCall(tap, { callId: "c-enc", slot: 2 })
		call.voice(1500)
		call.state("encrypted")
		emit(callOutput("call_end", "c-enc", { encrypted: true }))
		call.end("end", "encrypted")
		await wiring.stop()
		expect(await readdir(dir)).toEqual([])
		expect(wiring.recorder?.counters().encryptedDiscarded).toBe(1)
		const listed = await app.inject({ method: "GET", url: "/api/recordings" })
		expect((listed.json() as { items: unknown[] }).items).toEqual([])
		const rows = await app.inject({
			method: "GET",
			url: "/api/activity?hasRecording=true",
		})
		expect((rows.json() as { items: unknown[] }).items).toEqual([])
		const all = await runtime.service.search({
			query: { decoderIds: [DECODER] },
		})
		expect(all.items.length).toBeGreaterThan(0)
	}, 30_000)
})

function voice(callId: string, slot: number | null, protocol = "dmr") {
	return {
		callId,
		protocol,
		slot,
		startedAt: new Date().toISOString(),
		active: true,
		talkgroup: 9,
		source: 2001,
		encrypted: false,
		encryptionKnown: true,
	}
}

function frames(left: number, right: number, count = 60, target = socket) {
	const packet = Buffer.alloc(640)
	for (let i = 0; i < 160; i++) {
		packet.writeInt16LE(left, i * 4)
		packet.writeInt16LE(right, i * 4 + 2)
	}
	for (let i = 0; i < count; i++) target.emit("message", packet)
}

type Harness = Awaited<ReturnType<typeof compose>>
function start(h: Harness, state: ReturnType<typeof voice>) {
	h.emit(callOutput("call_start", state.callId, state))
	h.decoder.emit("voice-call", state)
}
function end(h: Harness, state: ReturnType<typeof voice>, late = false) {
	const final = {
		...state,
		active: false,
		endedAt: new Date(Date.parse(state.startedAt) + 1200).toISOString(),
	}
	const output = callOutput("call_end", state.callId, final)
	if (!late) h.emit(output)
	h.decoder.emit("voice-call", final)
	if (late) h.emit(output)
}

it("waits for the DMR trailer before recording, without holding live voice or shortening a clear over", async () => {
	const epoch = Date.now() - 10_000
	let key = ""
	for (const scenario of ["clear", "protected", "retry", "train", "delayed"]) {
		const encrypted = scenario === "protected" || scenario === "retry"
		const withheld = encrypted || scenario === "delayed"
		// Identical run, clock and filename draw. Request the exact key that
		// the clear control produced, even when the file is withheld.
		const h = await compose(
			true,
			{},
			undefined,
			DECODER,
			undefined,
			undefined,
			undefined,
			() => 0.12345,
		)
		const d = createDecoder()
		const parser = d as unknown as { handleOutputLine(line: string): void }
		const ends: DecoderOutput[] = []
		const voiceEnds: DsdFmeVoiceCallState[] = []
		const mono = performance.now()
		const elapsed = vi.spyOn(performance, "now")
		d.on("output", (o: DecoderOutput) => {
			if (o.type === "call_end") {
				ends.push(o)
				if (scenario === "delayed") elapsed.mockReturnValue(mono + 3060 + 2100)
			}
			h.emit(o)
		})
		d.on("voice-call", (v: DsdFmeVoiceCallState) => {
			if (!v.active) voiceEnds.push(v)
			h.decoder.emit("voice-call", v)
		})
		const clock = vi.spyOn(Date, "now")
		const line = (ms: number, text: string) => {
			clock.mockReturnValue(epoch + ms)
			elapsed.mockReturnValue(mono + ms)
			parser.handleOutputLine(text)
		}
		const burst = (ms: number, kind: string) =>
			line(
				ms,
				`03:04:05 Sync: +DMR  [slot1]  slot2  | Color Code=01 | ${kind} `,
			)
		const ids = " SLOT 1 TGT=1234 SRC=1001 Group "
		try {
			for (let ms = 0; ms < 240; ms += 60) {
				burst(ms, "VLC")
				line(ms + 1, ids + "Call ")
			}
			for (let i = 0; i < 12; i++) {
				const ms = 240 + i * 60
				burst(ms, "VC" + (1 + (i % 6)))
				if (i === 5) line(ms + 1, ids + "Call ")
				for (const delay of [5, 25, 45]) {
					clock.mockReturnValue(epoch + ms + delay)
					elapsed.mockReturnValue(mono + ms + delay)
					frames(42, 0, 1)
				}
			}
			burst(960, "TLC")
			expect(voiceEnds).toMatchObject([
				{ endedAt: new Date(epoch + 960).toISOString() },
			])
			expect.soft(ends).toHaveLength(0)
			if (scenario === "retry") {
				line(961, ids + "Call (CRC ERR)")
				burst(1080, "TLC")
				line(1081, ids + "Encrypted Call")
				burst(1140, "IDLE")
			} else if (scenario === "train" || scenario === "delayed") {
				for (let ms = 1020; ms <= 3000; ms += 60) burst(ms, "TLC")
				line(3001, ids + "Call")
				burst(3060, "IDLE")
			} else {
				line(961, ids + (encrypted ? "Encrypted Call " : "Call "))
				burst(1020, "IDLE")
			}
		} finally {
			elapsed.mockRestore()
			clock.mockRestore()
		}
		await h.wiring.stop()
		const files = await readdir(h.dir)
		if (!withheld) {
			expect(files, scenario).toHaveLength(1)
			key = "dsd~" + files[0]!
			await expect
				.poll(async () => (await h.inventory.list({})).items.length)
				.toBe(1)
		} else {
			expect.soft(files).toEqual([])
			expect.soft(h.runtime.recordingLinks!()!.linkedRecordings()).toEqual([])
			expect
				.soft(
					(await h.runtime.service.search({ query: { hasRecording: true } }))
						.items,
				)
				.toEqual([])
		}
		expect(ends).toHaveLength(1)
		expect.soft(ends[0]!.data).toMatchObject({
			flags: { encrypted },
			endedAt: new Date(epoch + 960).toISOString(),
		})
		const response = await h.app.inject({
			method: "GET",
			url: `/api/recordings/${encodeURIComponent(key)}/file`,
		})
		expect.soft(response.statusCode, scenario).toBe(withheld ? 404 : 200)
		if (!withheld)
			expect(
				response.rawPayload
					.subarray(44)
					.equals(Buffer.from(new Int16Array(360 * 8).fill(42).buffer)),
			).toBe(true)
		await h.close()
	}
}, 30000)

it("records a clear DMR call with no listener and plays exactly its PCM from the end row", async () => {
	const h = await compose(true)
	const a = voice("a", 1)
	start(h, a)
	frames(437, 0)
	const writes = vi.spyOn(DvWavWriter.prototype, "appendOwned")
	try {
		end(h, a)
		expect(writes).not.toHaveBeenCalled()
		await h.wiring.stop()
		expect(writes).toHaveBeenCalledTimes(6)
	} finally {
		writes.mockRestore()
	}
	await expect.poll(() => h.wiring.recorder?.counters().recorded ?? 0).toBe(1)
	await expect
		.poll(async () => (await h.inventory.list({})).items.length)
		.toBe(1)
	const [item] = (await h.inventory.list({})).items
	expect(item).toMatchObject({
		kind: "dv-call",
		decoderId: DECODER,
		startedAt: a.startedAt,
		frequencyHz: null,
		durationMs: 1200,
	})
	const rows = await h.runtime.service.search({ query: { hasRecording: true } })
	expect(rows.items).toMatchObject([
		{ eventId: item!.activityEventId, recording: { id: item!.key } },
	])
	const file = await h.app.inject({
		method: "GET",
		url: `/api/recordings/${encodeURIComponent(item!.key!)}/file`,
	})
	expect(file.statusCode).toBe(200)
	expect(
		file.rawPayload
			.subarray(44)
			.equals(Buffer.from(new Int16Array(9600).fill(437).buffer)),
	).toBe(true)
	const facts = { ...a, flags: { encrypted: false } }
	const queued = (decodedData: unknown) =>
		builtRowLinkFields(item!.key!, {
			kind: "decoder-reception",
			protocol: a.protocol,
			frequencyHz: 446_000_000,
			recordJson: JSON.stringify({
				payload: { decoderId: DECODER, outputType: "call_end", decodedData },
			}),
		})
	expect(queued(facts)).toEqual({
		measurements: { frequencyHz: 446_000_000, startedAt: a.startedAt },
	})
	expect(callLinkAdmits(a.protocol, facts, item!.key!, DECODER)).toBe(true)
	for (const change of [
		{ startedAt: new Date(Date.parse(a.startedAt) + 1).toISOString() },
		{ slot: 2 },
		{ callId: "other" },
		{ encryptionKnown: false },
		{ encrypted: true },
	]) {
		expect(queued({ ...facts, ...change })).toEqual({ refused: true })
		expect(
			callLinkAdmits(a.protocol, { ...facts, ...change }, item!.key!, DECODER),
		).toBe(false)
	}
	expect(callLinkAdmits(a.protocol, facts, item!.key!, "other")).toBe(false)
	const byKey = await h.runtime.service.search({
		query: { refs: [{ type: "recordingId", value: item!.key! }] },
	})
	expect(byKey.items.map(r => r.eventId)).toEqual([item!.activityEventId])
	// A replacement with the same length and header cannot borrow the call's clearance.
	const path = join(h.dir, item!.key!.slice(4))
	const replacement = await readFile(path)
	replacement.fill(1, 44)
	await writeFile(path, replacement)
	expect(await h.inventory.open(item!.key!)).toBeNull()
	expect(await h.inventory.open(item!.id)).toBeNull()
}, 30_000)

it("reads legacy bound calls from their exact rows, including after restart and unlink", async () => {
	const stateDir = await mkdtemp(join(tmpdir(), "wk-call-frequency-"))
	cleanups.push(() => rm(stateDir, { recursive: true, force: true }))
	let hz: number | null = 446_006_250
	const open = () =>
		compose(true, {}, undefined, DECODER, undefined, stateDir, () => hz)
	const h = await open()
	const a = voice("one", 1)
	const b = {
		...voice("two", 2),
		startedAt: new Date(Date.parse(a.startedAt) + 41).toISOString(),
	}
	start(h, a)
	start(h, b)
	frames(42, 33)
	end(h, a)
	hz = null
	end(h, b)
	await h.wiring.stop()
	const names = await readdir(h.dir)
	const keyOf = (v: typeof a) =>
		"dsd~" +
		names.find(
			name => boundCall(name)?.call === callTag(DECODER, v.protocol, v),
		)!
	const first = keyOf(a)
	const second = keyOf(b)
	const check = async (target: Harness) => {
		await expect
			.poll(async () => (await target.inventory.list({})).items.length)
			.toBe(2)
		const rows = target.inventory.itemsOfKeys!([first, second])
		expect(rows).toMatchObject([
			{
				key: first,
				frequencyHz: 446_006_250,
				startedAt: a.startedAt,
				durationMs: 1200,
			},
			{
				key: second,
				frequencyHz: null,
				startedAt: b.startedAt,
				durationMs: 1200,
			},
		])
		const activity = await target.runtime.service.search({
			query: { hasRecording: true },
		})
		for (const row of rows)
			expect(
				activity.items.find(item => item.eventId === row.activityEventId),
			).toMatchObject({
				frequencyHz: row.frequencyHz,
				recording: { id: row.key, durationMs: row.durationMs },
			})
		for (const query of [
			"channelHz=446006250",
			"minHz=446006249&maxHz=446006251",
			"nearHz=446006251",
			"q=446.00625",
		]) {
			const page = await target.app.inject({
				method: "GET",
				url: "/api/recordings?" + query,
			})
			expect(page.json()).toMatchObject({ items: [rows[0]], matched: 1 })
			if (query.startsWith("nearHz"))
				expect(page.json()).toMatchObject({
					matchedByChannel: [{ frequencyHz: 446_006_250, count: 1 }],
				})
		}
		return rows
	}
	hz = 155_000_000
	await check(h)
	await h.close()
	const reopened = await open()
	const rows = await check(reopened)
	await reopened.keeps.keep(rows[0]!.id)
	reopened.runtime.recordingLinks!()!.link({
		type: "unlink",
		recordingIds: [first, second],
	})
	await expect.poll(() => reopened.links.activityEventId(first)).toBeNull()
	expect(reopened.inventory.itemsOfKeys!([first, second])).toMatchObject([
		{ key: first, frequencyHz: null, startedAt: null, activityEventId: null },
	])
	for (const [key, status] of [
		[first, 200],
		[second, 404],
	] as const) {
		const response = await reopened.app.inject({
			method: "GET",
			url: `/api/recordings/${encodeURIComponent(key)}/file`,
		})
		expect(response.statusCode).toBe(status)
	}
}, 30_000)

it("keeps slots separate, drops ambiguous copied voice and handles a rapid same-radio re-key in either end order", async () => {
	const h = await compose(true)
	const a = voice("a", 1)
	const b = voice("b", 2)
	const c = { ...a, callId: "c" }
	start(h, a)
	start(h, b)
	frames(99, 99)
	frames(11, 22)
	end(h, a, true)
	start(h, c)
	frames(33, 22)
	end(h, b)
	end(h, c, true)
	await h.wiring.stop()
	await expect
		.poll(async () => (await h.inventory.list({})).items.length)
		.toBe(3)
	const { items } = await h.runtime.service.search({
		query: { hasRecording: true },
	})
	expect(items).toHaveLength(3)
	for (const row of items) {
		const detail = await h.runtime.service.detail(row.eventId)
		const data = (
			detail?.payload as unknown as { decodedData: { callId: string } }
		).decodedData
		const sample = new Map([
			["a", 11],
			["b", 22],
			["c", 33],
		]).get(data.callId)
		expect(sample).toBeDefined()
		const file = await readFile(join(h.dir, row.recording!.id.slice(4)))
		expect(
			file
				.subarray(44)
				.equals(
					Buffer.from(
						new Int16Array(sample === 22 ? 19200 : 9600).fill(sample!).buffer,
					),
				),
		).toBe(true)
	}
}, 30_000)

it("never opens a writer on encryption, missing proof, skew, restart, replacement or a lost end, even past the cap", async () => {
	const h = await compose(true, { maxCallMs: 1000 })
	for (const id of [
		"encrypted",
		"revoked",
		"unknown",
		"restart",
		"replaced",
		"lost",
		"late",
		"mismatch",
		"malformed",
	]) {
		const a = voice(id, 1)
		if (id === "encrypted") a.encrypted = true
		if (id === "unknown") a.encryptionKnown = false
		if (id === "late") a.startedAt = new Date(Date.now() - 10_000).toISOString()
		start(h, a)
		frames(12, 0)
		if (id === "revoked")
			h.decoder.emit("voice-call", { ...a, encrypted: true })
		if (id === "restart") h.service.attachDecoder(DECODER, h.decoder)
		if (id === "malformed") h.decoder.emit("voice-call", {})
		if (id === "replaced" || id === "lost") continue
		end(h, id === "mismatch" ? { ...a, slot: 2 } : a)
	}
	await h.wiring.stop()
	expect(await readdir(h.dir)).toEqual([])
	expect(h.wiring.recorder?.counters()).toMatchObject({
		recorded: 0,
		active: 0,
		truncated: 0,
	})
	expect((await h.inventory.list({})).items).toEqual([])
}, 30_000)

it("marks a capped file, and releases unknown audio only on final clearance", async () => {
	const h = await compose(true, { maxCallMs: 1000 })
	const a = voice("cap", 1)
	start(h, { ...a, encryptionKnown: false })
	frames(11, 0)
	expect(await readdir(h.dir)).toEqual([])
	end(h, a, true)
	await h.wiring.stop()
	const files = await readdir(h.dir)
	expect(files).toHaveLength(1)
	expect(files[0]).toContain("_C.")
	expect((await readFile(join(h.dir, files[0]!))).length).toBe(44 + 16000)
	expect(h.wiring.recorder?.counters().truncated).toBe(1)
}, 30_000)

it("records YSF, D-STAR, P25 phase 1 and NXDN only with the protocol's final evidence", async () => {
	const h = await compose(true)
	for (const protocol of [
		"ysf",
		"dstar",
		"p25p1",
		"nxdn48",
		"p25p2",
		"dpmr",
		"provoice",
		"m17",
	]) {
		const a = voice(protocol, null, protocol)
		start(h, a)
		frames(321, 321)
		end(h, a)
	}
	await h.wiring.stop()
	expect(await readdir(h.dir)).toHaveLength(4)
	await expect
		.poll(async () => (await h.inventory.list({})).items.length)
		.toBe(4)
}, 30_000)

it.each(["dstar", "ysf"] as const)(
	"retains native %s replay and Keeps while new WAV-only calls use their own mono stream",
	async protocol => {
		const h = await compose(true, {}, protocol)
		const name = `20260102_030405_00001_${protocol.toUpperCase()}_GROUP_TGT_9_SRC_2001.wav`
		const key = "dsd~" + name
		const old = Buffer.concat([wavHeader(16000), Buffer.alloc(16000, 4)])
		await writeFile(join(h.nativeDir, name), old)
		await h.inventory.touchCallRecordings?.(DECODER)
		h.emit(callOutput("call_end", "old", { protocol, slot: null }))
		const links = h.runtime.recordingLinks?.()!
		links.link({
			type: "link-call",
			decoderId: DECODER,
			callId: "old",
			recording: { id: key, durationMs: 1000 },
		})
		await expect.poll(() => links.recordingEventId(key)).toBeTruthy()
		await h.keeps.keep(`dsd:0~${name}`)
		links.link({ type: "unlink", recordingIds: [key] })
		await expect.poll(() => links.recordingEventId(key)).toBeNull()
		const state = {
			...voice("new", null, protocol),
			encryptionKnown: undefined,
			clearEvidence: undefined,
		}
		h.emit(callOutput("call_start", "new", state))
		h.decoder.emit("voice-call", state)
		const marker = Buffer.alloc(320, 2)
		for (let i = 0; i < 60; i++) socket.emit("message", marker)
		const final = { ...state, active: false, endedAt: new Date().toISOString() }
		h.decoder.emit("voice-call", final)
		h.emit(callOutput("call_end", "new", { ...final, wavFile: name }))
		await h.wiring.stop()
		const { items } = await h.runtime.service.search({
			query: { hasRecording: true },
		})
		expect(items).toHaveLength(1)
		const newKey = items[0]!.recording!.id
		expect(newKey).not.toBe(key)
		for (const [id, pcm] of [
			[key, old.subarray(44)],
			[newKey, Buffer.alloc(19200, 2)],
		] as const) {
			const file = await h.app.inject({
				method: "GET",
				url: `/api/recordings/${encodeURIComponent(id)}/file`,
			})
			expect(file.statusCode).toBe(200)
			expect(file.rawPayload.subarray(44).equals(pcm)).toBe(true)
		}
	},
	30_000,
)

it("a checked D-STAR header starts on its own channel and cannot certify a withheld auto WAV", async () => {
	const stateDir = await mkdtemp(join(tmpdir(), "wk-dstar-"))
	cleanups.push(() => rm(stateDir, { recursive: true, force: true }))
	const native = join(stateDir, "native")
	await mkdir(native)
	const stamp = new Date(Math.floor(Date.now() / 1000) * 1000 - 9000)
	const pad = (n: number) => String(n).padStart(2, "0")
	const name = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}_12345_DSTAR__TGT_CQCQCQ___SRC_N0CALL__TEST.wav`
	const key = "dsd~" + name
	const old = Buffer.concat([wavHeader(16000), Buffer.alloc(16000, 4)])
	await writeFile(join(native, name), old)
	const keep = {
		key,
		keptAt: stamp.toISOString(),
		bytes: old.length,
		callClear: true,
	}
	await writeFile(
		join(stateDir, "recording-keeps.json"),
		JSON.stringify({ schemaVersion: 1, revision: 1, keeps: [keep] }),
	)
	const open = () => compose(true, {}, "dstar", DECODER, undefined, stateDir)
	const get = (h: Harness, id: string) =>
		h.app.inject({
			method: "GET",
			url: `/api/recordings/${encodeURIComponent(id)}/file`,
		})
	async function withheld(h: Harness) {
		expect(h.keeps.isDsdFmeFileProtected(name)).toBe(true)
		expect(h.keeps.isCallClearKept?.(key)).toBe(false)
		expect(h.links.activityEventId(key)).toBeNull()
		for (const id of [key, "dsd:0~" + name])
			expect((await get(h, id)).statusCode).toBe(404)
		expect(await readFile(join(native, name))).toEqual(old)
		expect(await readdir(stateDir)).not.toContain(
			"recording-call-proofs-v2.json",
		)
	}
	const h = await open()
	await withheld(h)
	const adapter = h.adapter!
	let tuned = 145_600_000
	adapter.callBinding = () => ({
		sourceId: "rtl",
		targetFrequenciesHz: [tuned],
		tuningTrust: "commanded",
	})
	const starts: unknown[] = []
	const remove = h.service.addCallTap({
		start: e => starts.push(e),
		end() {},
		state() {},
		drop() {},
		pcm() {},
	})
	const ends: unknown[] = []
	adapter.on("output", (o: DecoderOutput) => {
		if (o.type === "call_end") ends.push(o.data)
		h.emit(o)
	})
	adapter.on("voice-call", v => h.decoder.emit("voice-call", v))
	const parser = adapter as unknown as { handleOutputLine(line: string): void }
	let elapsed = 0
	const wall = vi
		.spyOn(Date, "now")
		.mockImplementation(() => stamp.getTime() + 3250 + elapsed)
	const mono = vi.spyOn(performance, "now").mockImplementation(() => elapsed)
	try {
		const sync = "03:04:05 Sync: +DSTAR VOICE "
		// A lone sync on the previous channel made a chain, but no call.
		parser.handleOutputLine(sync)
		tuned = 145_612_500
		elapsed += 420
		const block =
			"  RPT 2: DIRECT   RPT 1: DIRECT   DST: CQCQCQ   SRC: N0CALL  TEST"
		const marker = Buffer.alloc(320, 2)
		for (let i = 0; i < 5; i++) {
			if (i) {
				elapsed += 420
				tuned = 145_625_000
			}
			parser.handleOutputLine(
				i ? sync : "03:04:05 Sync: +DSTAR HEADER " + block + block,
			)
			for (let j = 0; j < 20; j++) socket.emit("message", marker)
		}
		// The new native file has not closed. A second header ends the first call.
		elapsed += 420
		parser.handleOutputLine("03:04:07 Sync: +DSTAR HEADER ")
	} finally {
		mono.mockRestore()
		wall.mockRestore()
	}
	await h.wiring.stop()
	remove()
	const { startedAt, endedAt } = ends[0] as {
		startedAt: string
		endedAt: string
	}
	expect(Date.parse(endedAt) - Date.parse(startedAt)).toBe(5 * 420)
	expect(starts).toMatchObject([
		{ channelHz: 145_612_500, startedAtMs: Date.parse(startedAt) },
	])
	expect(ends).toHaveLength(1)
	expect(ends[0]).toMatchObject({
		dstar: { my: "N0CALL", ur: "CQCQCQ" },
		flags: { encrypted: false },
	})
	expect(ends[0]).toMatchObject({ wavFile: undefined })
	const { items } = await h.runtime.service.search({
		query: { hasRecording: true },
	})
	expect(items).toHaveLength(1)
	const bound = items[0]!.recording!.id
	expect(boundCall(bound.slice(4))).not.toBeNull()
	await withheld(h)
	await h.close()
	const reopened = await open()
	await withheld(reopened)
	await reopened.inventory.list({})
	expect(reopened.inventory.itemsOfKeys!([bound])).toMatchObject([
		{
			frequencyHz: 145_612_500,
			startedAt,
		},
	])
	const file = await get(reopened, bound)
	expect(file.statusCode).toBe(200)
	expect(file.rawPayload.subarray(44).length).toBeGreaterThan(0)
	expect(file.rawPayload.subarray(44).every(b => b === 2)).toBe(true)
}, 30_000)

/** These fixtures have line arrival times and over intervals, no UDP payloads.
 * Replay the real parser and inject a marked 20 ms frame in each occupied slot.
 * Count live eligibility from active voice states independently of the recorder.
 */
it.each([
	{ minimum: 1000, written: 21, short: 8, liveFiles: 21, beforeTrim: 23 },
	{ minimum: 200, written: 27, short: 2, liveFiles: 27, beforeTrim: 27 },
	{ minimum: 100, written: 28, short: 1, liveFiles: 27, beforeTrim: 29 },
])(
	"accounts for live-clear calls on the synthetic direct and repeater DMR traces at $minimum ms",
	async ({ minimum, written, short, liveFiles, beforeTrim }) => {
		let untrimmed = 0
		const untrimmedShort: number[] = []
		const h = await compose(
			true,
			minimum === 200 ? {} : { minVoiceMs: minimum },
		)
		let writtenWhileLive = 0
		const noClearance: number[] = []
		const belowMinimum: number[] = []
		const root = "tests/mocks/fixtures/synthetic"
		const scenes = readdirSync(root)
			.filter(name => /^dv-latency-dmr-.*\.json$/.test(name))
			.sort()
		expect(scenes).toHaveLength(12)
		const results: {
			scene: string
			live: number
			final: number
			files: number
			short: number
		}[] = []
		vi.useFakeTimers({ toFake: ["Date"] })
		let epoch = T0
		for (const scene of scenes) {
			const trace = JSON.parse(readFileSync(join(root, scene), "utf8")) as {
				overs: {
					startMs: number
					endMs: number
					slot: number
					ids: { source: number }
					index: number
				}[]
				lines: { atMs: number; text: string }[]
			}
			vi.setSystemTime(epoch)
			const decoder = createDecoder()
			const active = new Map<string, DsdFmeVoiceCallState>()
			const live = new Set<string>()
			const final = new Set<string>()
			const ended = new Map<string, DsdFmeVoiceCallState>()
			const heard = new Map<string, number>()
			// Held samples can be cleared at the very end after the last live packet.
			// Count those separately from calls already clear during an over.
			const released = new Map<string, number>()
			const remove = h.service.addCallTap({
				start() {},
				end() {},
				state() {},
				drop() {},
				pcm(e) {
					released.set(e.callId, (released.get(e.callId) ?? 0) + e.voiced! / 8)
				},
			})
			decoder.on("output", h.emit)
			decoder.on("voice-call", (v: DsdFmeVoiceCallState) => {
				if (v.active) active.set(v.callId, v)
				else {
					active.delete(v.callId)
					ended.set(v.callId, v)
					if (
						v.protocol === "dmr" &&
						!v.encrypted &&
						v.encryptionKnown === true
					)
						final.add(v.callId)
				}
				h.decoder.emit("voice-call", v)
			})
			const parser = decoder as unknown as {
				handleOutputLine(line: string): void
				checkCallTimeoutAsync(): void
			}
			let i = 0
			const before = h.wiring.recorder!.counters()
			for (let ms = 0; ms <= trace.lines.at(-1)!.atMs + 6000; ms += 20) {
				while (i < trace.lines.length && trace.lines[i]!.atMs <= ms) {
					const line = trace.lines[i++]!
					vi.setSystemTime(epoch + line.atMs)
					parser.handleOutputLine(line.text)
				}
				vi.setSystemTime(epoch + ms)
				if (ms % 500 === 0) parser.checkCallTimeoutAsync()
				const busy = trace.overs.filter(o => ms >= o.startMs && ms < o.endMs)
				if (!busy.length) continue
				for (const v of active.values()) {
					if (
						v.protocol !== "dmr" ||
						!busy.some(o => v.slot === null || v.slot === o.slot)
					)
						continue
					heard.set(v.callId, (heard.get(v.callId) ?? 0) + 20)
					if (!v.encrypted && v.encryptionKnown === true) live.add(v.callId)
				}
				frames(
					(busy.find(o => o.slot === 1)?.index ?? -1) + 1,
					(busy.find(o => o.slot === 2)?.index ?? -1) + 1,
					1,
				)
			}
			await h.wiring.stop()
			remove()
			const after = h.wiring.recorder!.counters()
			const files = after.recorded - before.recorded
			const names = new Map(
				(await readdir(h.dir)).map(f => [boundCall(f)?.call, f]),
			)
			// Retain the original pre-trim baselines. The old counts included
			// packets of the next radio in the previous file.
			for (const id of final) {
				const ms = heard.get(id)
				if (ms === undefined) continue
				if (ms >= minimum) untrimmed++
				else untrimmedShort.push(ms)
			}
			const misses = []
			let matched = 0
			for (const id of new Set([...live, ...released.keys()])) {
				const verdict = ended.get(id)
				const name =
					verdict &&
					names.get(callTag(DECODER, verdict.protocol, verdict) ?? "")
				if (name) {
					matched++
					if (live.has(id)) writtenWhileLive++
					const duration = released.get(id)!
					expect(duration).toBeGreaterThanOrEqual(minimum)
					const wav = await readFile(join(h.dir, name))
					expect(wav.subarray(0, 44)).toEqual(wavHeader(wav.length - 44))
					expect(wav.length).toBeGreaterThanOrEqual(44 + duration * 16)
					expect(wav.subarray(44).some(b => b !== 0)).toBe(true)
					const markers = new Set(
						new Int16Array(
							wav.buffer,
							wav.byteOffset + 44,
							(wav.length - 44) / 2,
						),
					)
					markers.delete(0)
					const sources = [...markers].map(m => trace.overs[m - 1]!.ids.source)
					expect
						.soft(
							[...new Set(sources)],
							scene + " " + JSON.stringify([...markers]),
						)
						.toEqual([verdict!.source])
				} else
					misses.push({
						live: live.has(id),
						ms: released.get(id) ?? heard.get(id),
						why: !verdict
							? "missing end"
							: !final.has(id)
								? "no final clearance"
								: released.has(id)
									? "short"
									: "no released audio",
					})
			}
			for (const miss of misses) {
				if (miss.why === "no final clearance") noClearance.push(miss.ms!)
				else if (miss.why === "short") belowMinimum.push(miss.ms!)
				else throw new Error(miss.why)
			}
			expect(matched).toBe(files)
			expect(misses.filter(m => m.why === "short")).toHaveLength(
				after.tooShort - before.tooShort,
			)
			expect(
				misses.filter(m => m.why === "short").every(m => (m.ms ?? 0) < minimum),
			).toBe(true)
			expect(files).toBeLessThanOrEqual(final.size)
			expect(after.writeErrors).toBe(0)

			results.push({
				scene: scene.slice(15, -5),
				live: live.size,
				final: final.size,
				files,
				short: after.tooShort - before.tooShort,
			})
			await h.wiring.start()
			epoch += 60_000
		}
		vi.useRealTimers()
		expect(writtenWhileLive).toBe(liveFiles)
		expect(noClearance).toEqual([1840, 620])
		expect(untrimmed).toBe(beforeTrim)
		expect(belowMinimum).toEqual(
			[540, 980, 900, 980, 320, 120, 220, 40].filter(ms => ms < minimum),
		)
		expect(untrimmedShort).toEqual(
			[700, 900, 320, 120, 220, 180].filter(ms => ms < minimum),
		)
		expect(results.reduce((n, r) => n + r.live, 0)).toBe(30)
		expect(results.reduce((n, r) => n + r.files, 0)).toBe(written)
		expect(results.reduce((n, r) => n + r.short, 0)).toBe(short)
		expect(results.some(r => r.files > 0 && r.scene.startsWith("direct"))).toBe(
			true,
		)
		expect(
			results.some(r => r.files > 0 && r.scene.startsWith("repeater")),
		).toBe(true)
	},
	30_000,
)

it("isolates the primary and activity workers and saves both calls under the public decoder", async () => {
	const h = await compose(true, {}, undefined, VOICE)
	const primary = socket
	const f = passCostManager()
	cleanups.push(() => f.manager.destroy())
	f.manager.setPlacementVoice(h.service)
	f.manager.on("decoder:output", (id, o) => {
		if (id === VOICE) h.emit(o)
	})
	await f.manager.startAll()
	await f.advance(5000)
	vi.useRealTimers()
	const workers = [...f.decoders.keys()].filter(id =>
		id.startsWith(VOICE + "#"),
	)
	expect(workers.length).toBeGreaterThan(0)
	const ports = h.service.getStatus().decoders
	expect(new Set(ports.map(d => d.udpPort)).size).toBe(workers.length + 1)
	const worker = workers[0]!
	const other = sockets.get(ports.find(d => d.decoderId === worker)!.udpPort)!
	const sub = f.decoders.get(worker)!
	const w = {
		...h,
		decoder: sub,
		emit: (o: DecoderOutput) => {
			sub.emit("output", o)
		},
	}
	const a = voice("primary", 1),
		b = voice("secondary", 1)
	start(w, b)
	start(h, a)
	frames(42, 0, 60, other)
	frames(69, 0, 60, primary)
	end(w, b)
	end(h, a)
	await h.wiring.stop()
	expect(await readdir(h.dir)).toHaveLength(2)
	await expect
		.poll(
			async () =>
				(await h.runtime.service.search({ query: { hasRecording: true } }))
					.items.length,
		)
		.toBe(2)
	const rows = await h.runtime.service.search({ query: { hasRecording: true } })
	expect(rows.items).toHaveLength(2)
	for (const row of rows.items) {
		const file = await readFile(join(h.dir, row.recording!.id.slice(4)))
		const tag = boundCall(row.recording!.id.slice(4))!.call
		const mark = tag === callTag(VOICE, "dmr", a) ? 69 : 42
		expect(
			file
				.subarray(44)
				.equals(Buffer.from(new Int16Array(9600).fill(mark).buffer)),
		).toBe(true)
	}
	await f.manager.removeDecoder(worker)
	expect(sockets.has(other.port)).toBe(false)
}, 30000)

it("trims a backdated end before a new caller's samples", async () => {
	const h = await compose(true)
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(T0)
	const a = voice("trim", 1)
	start(h, a)
	frames(31, 0)
	vi.setSystemTime(T0 + 1300)
	frames(71, 0, 3)
	end(h, a)
	vi.useRealTimers()
	await h.wiring.stop()
	const [name] = await readdir(h.dir)
	const wav = await readFile(join(h.dir, name!))
	expect(
		wav.subarray(44).equals(Buffer.from(new Int16Array(9600).fill(31).buffer)),
	).toBe(true)
}, 30000)

it("reports recording outcomes and records even when HTTP stops", async () => {
	const h = await compose(true)
	await h.service.stop()
	for (const [id, n] of [
		["zero", 0],
		["short", 4],
		["ok", 20],
		["late", 60],
		["lost", 60],
		["unknown", 60],
	] as const) {
		const a = voice(id, 1)
		if (id === "late") a.startedAt = new Date(Date.now() - 10000).toISOString()
		if (id === "unknown") a.encryptionKnown = false
		start(h, a)
		frames(11, 0, n)
		if (id !== "lost") end(h, a)
	}
	await h.wiring.stop()
	const status = await h.app.inject({
		method: "GET",
		url: "/api/digital-voice/status",
	})
	expect(status.json()).toMatchObject({
		running: false,
		recordings: {
			seen: 6,
			clear: 5,
			saved: 1,
			lost: {
				noSamples: 1,
				skew: 1,
				noEnd: 1,
				tooShort: 1,
				noClearance: 1,
				quota: 0,
				disk: 0,
				memory: 0,
				portNotListening: 0,
			},
		},
	})
	expect(await readdir(h.dir)).toHaveLength(1)
}, 30000)

it.each(["removed", "slow"])(
	"links a completed call even if the decoder or catalogue is %s",
	async kind => {
		const h = await compose(true)
		const a = voice(kind, 1)
		start(h, a)
		frames(29, 0)
		const refresh = h.inventory.touchCallRecordings!.bind(h.inventory)
		const inventory = h.inventory as Required<typeof h.inventory>
		vi.spyOn(inventory, "touchCallRecordings").mockImplementation(async id => {
			await refresh(id)
			if (kind === "slow") h.advance(30000)
		})
		end(h, a)
		if (kind === "removed") h.removeMember()
		await h.wiring.stop()
		expect(h.wiring.recorder?.counters().recorded).toBe(1)
		expect(h.wiring.unknownDecoder()).toBe(0)
		await expect
			.poll(
				async () =>
					(await h.runtime.service.search({ query: { hasRecording: true } }))
						.items.length,
			)
			.toBe(1)
		const rows = await h.runtime.service.search({
			query: { hasRecording: true },
		})
		expect(rows.items).toHaveLength(1)
		expect((await h.inventory.list({})).items).toHaveLength(1)
	},
	30000,
)

it("checks stale free space again before creating a WAV", async () => {
	let free = 10 * GIB
	const h = await compose(true, {}, undefined, DECODER, () => free)
	h.advance(61000)
	free = 0
	const a = voice("no-room", 1)
	start(h, a)
	frames(4, 0)
	end(h, a)
	await h.wiring.stop()
	vi.useRealTimers()
	expect(await readdir(h.dir)).toEqual([])
	expect(h.service.getStatus()).toMatchObject({
		recordings: { lost: { disk: 1 } },
	})
}, 30000)

it("rechecks age hourly without new calls and cancels maintenance on stop", async () => {
	const free = vi.fn(() => 10 * GIB)
	const h = await compose(true, {}, undefined, DECODER, free)
	await h.wiring.stop()
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
	await h.wiring.start()
	const before = free.mock.calls.length
	await vi.advanceTimersByTimeAsync(3600000)
	await h.wiring.stop()
	expect(free.mock.calls.length).toBe(before + 1)
	expect(vi.getTimerCount()).toBe(0)
}, 30000)

it("counts unavailable audio ports and throttles each loss warning for an hour", async () => {
	const h = await compose(true)
	const spy = vi.spyOn(
		(h.service as unknown as { log: typeof logger }).log,
		"warn",
	)
	vi.useFakeTimers({ toFake: ["performance"] })
	for (let i = 0; i < 2; i++)
		h.service.noteCallOutput("absent", callOutput("call_start", "missing" + i))
	h.service.countRecording("quota")
	expect(spy).toHaveBeenCalledTimes(2)
	vi.advanceTimersByTime(3600000)
	h.service.noteCallOutput("absent", callOutput("call_start", "missing3"))
	expect(spy).toHaveBeenCalledTimes(3)
	expect(h.service.getStatus().recordings?.lost.portNotListening).toBe(3)
	spy.mockRestore()
}, 30000)

it.each([false, true])(
	"keeps live probe audio with record=%s and respects the probe recording choice",
	async record => {
		const h = await compose(true)
		const probe = poolHarness({ digitalVoice: h.service })
		cleanups.push(() => probe.pool.destroy())
		const req = probe.pool.request(
			probeRequest({ record, protocols: ["dmr"], holdMs: 60000 }),
		)
		if (!("started" in req)) throw new Error("probe did not start")
		const id = await confirmingDecoder(probe.pool, req.started)
		const decoder = probe.decoders.created.get(id)!
		const live: number[] = []
		cleanups.push(
			h.service.addVoiceTap({
				frame: (owner, pcm) => {
					if (owner === id) live.push(pcm.readInt16LE(0))
				},
				call() {},
				detach() {},
			}),
		)
		const spy = vi.spyOn(
			(h.service as unknown as { log: typeof logger }).log,
			"warn",
		)
		cleanups.push(() => {
			spy.mockRestore()
		})
		const probeCall = {
			...h,
			decoder,
			emit: (output: DecoderOutput) => h.service.noteCallOutput(id, output),
		}
		const a = voice("probe", 1)
		start(probeCall, a)
		frames(42, 42)
		end(probeCall, a)
		await h.wiring.stop()
		expect(live).toEqual(Array<number>(60).fill(42))
		expect(await readdir(h.dir)).toHaveLength(record ? 1 : 0)
		const result = await h.app.inject({
			method: "GET",
			url: "/api/digital-voice/status",
		})
		expect(result.json()).toMatchObject({
			recordings: {
				seen: 1,
				saved: record ? 1 : 0,
				lost: { off: record ? 0 : 1 },
			},
		})
		expect(spy).not.toHaveBeenCalled()
	},
	30000,
)

it("retunes the primary and VFO worker in place and fences their recordings", async () => {
	const h = await compose(true, {}, undefined, VOICE)
	const primary = socket
	const f = passCostManager()
	cleanups.push(() => f.manager.destroy())
	let hz = CENTRE + 21700
	const worker = () => ({
		...otherPlacement(VOICE, hz + 50000),
		origin: "vfo" as const,
		primary: false,
	})
	f.planner.mockImplementation(() => ({
		wanted: [
			{ ...otherPlacement(VOICE, hz), origin: "band", options: {} },
			worker(),
		],
		unplaced: new Map(),
	}))
	f.manager.setPlacementVoice(h.service)
	f.manager.on("decoder:output", (id, o) => {
		if (id === VOICE) h.emit(o)
	})
	await f.manager.startAll()
	await f.advance(500)
	const main = f.decoders.get(VOICE)!
	const sub = f.decoders.get(worker().key)!
	const oldPort = h.service
		.getStatus()
		.decoders.find(d => d.decoderId === worker().key)!.udpPort
	const other = sockets.get(oldPort)!
	const w = {
		...h,
		decoder: sub,
		emit: (o: DecoderOutput) => {
			sub.emit("output", o)
		},
	}
	const a = voice("old-a", 1),
		b = voice("old-b", 1)
	start(h, a)
	start(w, b)
	frames(10, 0, 60, primary)
	frames(20, 0, 60, other)
	hz += 12500
	f.manager.notifyBandplansChanged()
	await f.advance(500)
	vi.useRealTimers()
	expect.soft(main.stops).toBe(0)
	expect.soft(sub.stops).toBe(0)
	expect.soft(h.service.getStatus().recordings?.lost.noEnd).toBe(2)
	expect(
		h.service.getStatus().decoders.find(d => d.decoderId === worker().key)
			?.udpPort,
	).toBe(oldPort)
	end(h, a)
	end(w, b)
	const c = voice("new-a", 1),
		d = voice("new-b", 1)
	start(h, c)
	start(w, d)
	frames(30, 0, 60, primary)
	frames(40, 0, 60, other)
	end(h, c)
	end(w, d)
	await h.wiring.stop()
	const files = await readdir(h.dir)
	expect(files).toHaveLength(2)
	for (const [state, mark] of [
		[c, 30],
		[d, 40],
	] as const) {
		const name = files.find(
			n => boundCall(n)?.call === callTag(VOICE, "dmr", state),
		)!
		const wav = await readFile(join(h.dir, name))
		expect(
			wav
				.subarray(44)
				.equals(Buffer.from(new Int16Array(9600).fill(mark).buffer)),
		).toBe(true)
	}
}, 30000)
