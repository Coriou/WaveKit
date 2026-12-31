import type * as ChildProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import type * as Net from "node:net"
import { PassThrough, Readable } from "node:stream"
import pino from "pino"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ax25UiFrame } from "../../../../scripts/fixtures/aprs-afsk.mjs"
import { FanoutManager } from "../../../../src/core/fanout-manager.js"
import type { SourceManager } from "../../../../src/core/source-manager.js"
import {
	ProbePool,
	REPLAY_END_GRACE_MS,
	offsetTransport,
	probeModesFor,
	type ProbeRequest,
} from "../../../../src/core/scanner/probes/probe-pool.js"
import { createReplayTransport } from "../../../../src/core/scanner/probes/replay-transport.js"
import {
	DIREWOLF_CAPS,
	DirewolfDecoder,
} from "../../../../src/decoders/builtin/direwolf.js"
import {
	createMultimonDecoder,
	MULTIMON_CAPS,
} from "../../../../src/decoders/builtin/multimon-ng.js"
import { DecoderManager } from "../../../../src/decoders/manager.js"
import type * as ProcessTools from "../../../../src/decoders/process-tools.js"
import { DecoderRegistry } from "../../../../src/decoders/registry.js"
import type { DecoderOutput } from "../../../../src/decoders/types.js"
import {
	createKissFrame,
	parsePacketLine,
} from "../../../mocks/fixtures/aprs/index.js"
import { FakeSources, iqCaps } from "../../../mocks/rate-fakes.js"
import { testSettings } from "../../../mocks/scanner/engine-fakes.js"
import {
	FakeEngineView,
	flushAsync,
	probeRequest,
} from "../../../mocks/scanner/probe-fakes.js"

const iq = readFileSync("fixtures/aprs/aprs_144800_c144600_cnr20.cu8")
const packet = parsePacketLine(
	readFileSync("fixtures/aprs/aprs_msg.txt", "utf8").trim(),
)!
const kiss = createKissFrame(Buffer.from(ax25UiFrame(packet).slice(0, -2)))
const logger = pino({ level: "silent" })

class TestDirewolf extends DirewolfDecoder {
	get retryPending(): boolean {
		return this.reconnectTimer !== null
	}

	protected override writeInstanceConfig(): Promise<void> {
		return Promise.resolve()
	}
}

class KissSocket extends EventEmitter {
	connecting = true
	destroy = vi.fn(() => this.emit("close"))
}

// Model the shell pipeline as a single child. IQ is opaque here, including on
// replay. The one fixture packet goes only to clients connected when it ends.
class Pipeline extends EventEmitter {
	readonly stdin = new PassThrough()
	readonly stdout = null
	readonly stderr = null
	readonly sockets: KissSocket[] = []
	readonly chunks: Buffer[] = []
	client: KissSocket | null = null
	bytes = 0
	exited = false

	constructor() {
		super()
		this.stdin.on("data", (chunk: Buffer) => {
			this.chunks.push(chunk)
			this.bytes += chunk.length
			// Socket delivery can trail the child's exit at replay EOF.
			const client = this.client
			if (client && this.bytes === iq.length) {
				if (Buffer.concat(this.chunks).equals(iq))
					setTimeout(() => client.emit("data", kiss), 1)
			}
		})
		this.stdin.on("end", () => this.exit(null))
	}

	exit(signal: string | null) {
		if (this.exited) return
		this.exited = true
		this.emit("exit", signal ? null : 0, signal)
	}

	connect(ready: () => void): KissSocket {
		const socket = new KissSocket()
		this.sockets.push(socket)
		socket.once("connect", () => {
			socket.connecting = false
			this.client = socket
			ready()
		})
		return socket
	}
}

let child: Pipeline
vi.mock("node:child_process", async importOriginal => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawn: () => {
		const proc = new Pipeline()
		child = proc
		queueMicrotask(() => proc.emit("spawn"))
		return proc
	},
}))
vi.mock("../../../../src/decoders/process-tools.js", async importOriginal => ({
	...(await importOriginal<typeof ProcessTools>()),
	signalDecoder: (proc: Pipeline, signal: string) => {
		if (signal === "SIGTERM") proc.exit(signal)
	},
}))
vi.mock("node:net", async importOriginal => ({
	...(await importOriginal<typeof Net>()),
	createConnection: (_options: unknown, ready: () => void) =>
		child.connect(ready),
}))

let manager: DecoderManager
let pool: ProbePool
let engine: FakeEngineView
let replay: Readable
let reports: DecoderOutput[]
const replayEnd = vi.fn()

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	reports = []
	replayEnd.mockClear()
	engine = new FakeEngineView({
		centreHz: 144_600_000,
		sampleRateHz: 1_024_000,
	})
	replay = Readable.from([iq], { objectMode: false })
	const registry = new DecoderRegistry()
	registry.register("direwolf", c => new TestDirewolf(c, logger), DIREWOLF_CAPS)
	registry.register("multimon-ng", createMultimonDecoder, MULTIMON_CAPS)
	manager = new DecoderManager(registry, new FanoutManager(logger), logger, {
		validateVersions: false,
	})
	const sources = new FakeSources()
	sources.caps.set("rtl", { ...iqCaps(1_024_000), centerFreq: 144_600_000 })
	manager.setSourceManager(sources as unknown as SourceManager)
	manager.on("decoder:output", (_, out) => reports.push(out))
	let port = 40_000
	const settings = testSettings()
	pool = new ProbePool({
		decoders: manager,
		digitalVoice: null,
		engines: () => engine,
		settings: () => settings,
		transports: [
			offsetTransport,
			createReplayTransport({ openReplay: () => replay }),
		],
		cpu: { normalisedPercent: null },
		engineCount: () => 1,
		storageDir: settings.storage.dir!,
		allocatePort: () => Promise.resolve(port++),
		logger,
	})
	pool.on("replay-end", replayEnd)
})

afterEach(async () => {
	await pool.destroy()
	await manager.destroy()
	replay.destroy()
	child?.stdin.destroy()
	vi.useRealTimers()
})

async function startTrial(live = false, overrides: Partial<ProbeRequest> = {}) {
	const result = pool.request(
		probeRequest({
			cls: "afsk-fm",
			targetHz: 144_800_000,
			preRollFromSample: 0,
			holdMs: 3000,
			...(live ? {} : { replay: { captureId: "short" } }),
			...overrides,
		}),
	)
	if (!("started" in result)) throw new Error(result.deferred)
	await flushAsync()
	expect(pool.status()[0]?.state).toBe("confirming")
	return result.started
}

function expectPacket() {
	expect(reports).toHaveLength(1)
	expect(reports[0]).toMatchObject({
		type: "aprs",
		data: {
			source: "N0CALL-1",
			destination: "APRS",
			path: ["WIDE1-1"],
			dataType: "Position",
			lat: 49 + 3.5 / 60,
			lon: -(72 + 1.75 / 60),
			symbol: "/-",
			comment: "WaveKit synthetic test",
			raw: packet.info,
		},
	})
}

describe("Direwolf scanner startup", () => {
	it("reproduces the lost packet with the regular decoder's 2 s delay", async () => {
		const decoder = new TestDirewolf(
			{ id: "regular", type: "direwolf", enabled: true, options: {} },
			logger,
		)
		decoder.on("output", out => reports.push(out))
		try {
			await decoder.start()
			decoder.attachInput(replay)
			await flushAsync()
			expect(child.bytes).toBe(iq.length)
			expect(child.sockets).toHaveLength(0)
			await vi.advanceTimersByTimeAsync(2000)
			expect(child.sockets).toHaveLength(1)
			child.sockets[0]!.emit("connect")
			expect(reports).toEqual([])
		} finally {
			await decoder.stop()
		}
	})

	it("retries a refusal and accepts the replay frame arriving after exit during grace", async () => {
		const evidence = vi.fn()
		pool.on("evidence", evidence)
		await startTrial()
		expect(child.bytes).toBe(0)
		expect(replay.readableEnded).toBe(false)
		child.sockets[0]!.emit(
			"error",
			Object.assign(new Error(), { code: "ECONNREFUSED" }),
		)
		child.sockets[0]!.emit("close")
		await vi.advanceTimersByTimeAsync(100)
		expect(child.bytes).toBe(0)
		child.sockets[1]!.emit("connect")
		await flushAsync()
		expect(child.bytes).toBe(iq.length)
		expect(child.stdin.writableFinished).toBe(true)
		expect(child.exited).toBe(true)
		expect(reports).toHaveLength(0)
		await vi.advanceTimersByTimeAsync(1)
		expectPacket()
		expect(evidence).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(REPLAY_END_GRACE_MS - 1)
		expectPacket()
		expect(evidence).toHaveBeenCalledTimes(1)
		expect(evidence.mock.calls[0]![2]).toMatchObject({
			protocol: "aprs",
			identity: { kind: "aprs-call", value: "N0CALL-1" },
		})
		expect(replayEnd).toHaveBeenCalledTimes(1)
		expect(pool.status()).toEqual([])
		expect(child.sockets[1]!.destroy).toHaveBeenCalledOnce()
	})

	it("keeps live pre-roll and the tap in order while connecting", async () => {
		const split = 512_000
		engine.edge = split / 2
		vi.spyOn(engine, "readRing").mockReturnValue({
			startSample: 0,
			bytes: iq.subarray(0, split),
		})
		const tap = vi.spyOn(engine, "tap")
		const id = await startTrial(true)
		tap.mock.calls[0]![0](engine.edge, iq.subarray(split))
		expect(child.bytes).toBe(0)
		child.sockets[0]!.emit("connect")
		await flushAsync()
		await vi.advanceTimersByTimeAsync(1)
		expectPacket()
		await pool.release(id)
		expect(engine.tapCount).toBe(0)
		expect(child.exited).toBe(true)
	})

	it("ignores a late connect and frame after cancellation", async () => {
		const id = await startTrial()
		const socket = child.sockets[0]!
		await pool.release(id)
		socket.emit("connect")
		socket.emit("data", kiss)
		socket.emit("close")
		await vi.advanceTimersByTimeAsync(5000)
		expect(child.bytes).toBe(0)
		expect(child.sockets).toHaveLength(1)
		expect(socket.destroy).toHaveBeenCalledOnce()
		expect(child.exited).toBe(true)
		expect(replay.destroyed).toBe(true)
		expect(reports).toEqual([])
		expect(replayEnd).not.toHaveBeenCalled()
	})

	it("discards queued live bytes and cancels a pending retry on release", async () => {
		engine.push(512)
		const id = await startTrial(true)
		engine.push(512)
		child.sockets[0]!.emit("close")
		await pool.release(id)
		await vi.advanceTimersByTimeAsync(5000)
		expect(child.sockets).toHaveLength(1)
		expect(child.bytes).toBe(0)
		expect(engine.tapCount).toBe(0)
		expect(child.exited).toBe(true)
	})

	it("does not feed a replay to a child that exited before KISS was ready", async () => {
		await startTrial()
		child.exit(null)
		child.sockets[0]!.emit("connect")
		await vi.advanceTimersByTimeAsync(REPLAY_END_GRACE_MS)
		expect(replay.readableEnded).toBe(false)
		expect(replay.destroyed).toBe(true)
		expect(replayEnd).not.toHaveBeenCalled()
		expect(pool.status()).toEqual([])
	})

	it("hands a live turn to multimon-ng when KISS stays closed", async () => {
		engine.push(512)
		const id = await startTrial(true, {
			cls: "fsk2-wide",
			holdMs: 4400,
			modes: [
				...probeModesFor("afsk-fm", ["aprs"]),
				...probeModesFor("fsk2-wide", ["pocsag"]),
			],
		})
		const aprs = child
		aprs.sockets[0]!.emit("close")
		await vi.advanceTimersByTimeAsync(2999)
		expect(aprs.exited).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		await flushAsync()
		expect(aprs.exited).toBe(true)
		expect(aprs.bytes).toBe(0)
		expect(aprs.sockets[1]!.destroy).toHaveBeenCalledOnce()
		expect(pool.fullHoldCovers(id)).not.toContain("aprs")
		expect(pool.status()).toMatchObject([
			{ probeId: id, decoderType: "multimon-ng", state: "confirming" },
		])
		engine.push(512)
		await flushAsync()
		expect(child.bytes).toBe(1024)
		await pool.release(id)
		expect(engine.tapCount).toBe(0)
	})

	it.each(["before", "after"])(
		"never reconnects when the live socket closes %s child exit",
		async order => {
			const id = await startTrial(true)
			const decoder = manager.getDecoder(id) as TestDirewolf
			const socket = child.sockets[0]!
			socket.emit("connect")
			if (order === "before") {
				socket.emit("close")
				expect(decoder.retryPending).toBe(true)
			}
			child.exit(null)
			if (order === "after") socket.emit("close")
			expect(decoder.retryPending).toBe(false)
			await vi.advanceTimersByTimeAsync(2500)
			expect(child.sockets).toHaveLength(1)
			await pool.release(id)
		},
	)

	it("drops an in-flight reconnect on exit even if its connect event arrives late", async () => {
		const id = await startTrial(true)
		child.sockets[0]!.emit("connect")
		child.sockets[0]!.emit("close")
		await vi.advanceTimersByTimeAsync(2000)
		const pending = child.sockets[1]!
		child.exit(null)
		expect(pending.destroy).toHaveBeenCalledOnce()
		pending.emit("connect")
		pending.emit("data", kiss)
		expect(reports).toEqual([])
		await pool.release(id)
	})

	it("ends an unanswered trial at the original deadline without a replay verdict", async () => {
		await startTrial()
		await vi.advanceTimersByTimeAsync(2999)
		expect(pool.status()).toHaveLength(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(pool.status()).toEqual([])
		expect(child.exited).toBe(true)
		expect(replay.destroyed).toBe(true)
		expect(child.sockets[0]!.destroy).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(5000)
		expect(child.sockets).toHaveLength(1)
		expect(child.bytes).toBe(0)
		expect(reports).toEqual([])
		expect(replayEnd).not.toHaveBeenCalled()
	})

	it("frees the tap, child and slot when an APRS-only live trial never connects", async () => {
		engine.push(512)
		await startTrial(true)
		child.sockets[0]!.emit("close")
		await vi.advanceTimersByTimeAsync(3000)
		await flushAsync()
		expect(pool.status()).toEqual([])
		expect(engine.tapCount).toBe(0)
		expect(child.exited).toBe(true)
		expect(child.bytes).toBe(0)
	})
})
