import { makeTmpDir } from "../../helpers/tmp-dir.js"
import { ok } from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import type { PassThrough, Readable } from "node:stream"
import pino from "pino"
import { DirewolfDecoder } from "../../../src/decoders/builtin/direwolf.js"
import type { DecoderConfig } from "../../../src/decoders/types.js"
import type { DsdFmeLinkLine } from "../../../src/decoders/builtin/dsd-fme-link.js"
import type { DecoderOutputLike } from "../../../src/core/scanner/probes/confirm/double-match.js"
import {
	ProbePool,
	offsetTransport,
	type ProbeEngineView,
	type ProbePoolDeps,
	type ProbeRequest,
	type TransportStrategy,
} from "../../../src/core/scanner/probes/probe-pool.js"
import type { EngineEpoch } from "../../../src/core/spectrum/spectrum-engine.js"
import type {
	DecodeEvidence,
	ScannerSettings,
} from "../../../src/core/scanner/types.js"
import type { IqFormat } from "../../../src/core/spectrum/types.js"
import { testSettings } from "./engine-fakes.js"

export class FakeProbeDecoder extends EventEmitter {
	bytesIn = 0
	readonly chunks: Buffer[] = []
	constructor(
		readonly config: DecoderConfig,
		public input: Readable | null,
	) {
		super()
		input?.on("data", (chunk: Buffer) => {
			this.bytesIn += chunk.length
			this.chunks.push(chunk)
		})
	}
	get id(): string {
		return this.config.id
	}
	received(): Buffer {
		return Buffer.concat(this.chunks)
	}
}

export class FakeDecoderManager extends EventEmitter {
	readonly created = new Map<string, FakeProbeDecoder>()
	readonly removed: string[] = []
	/** Removed decoders stay reachable so tests can emit late lines on them. */
	readonly retired = new Map<string, FakeProbeDecoder>()
	failNext: Error | null = null

	createEphemeralDecoder(
		config: DecoderConfig,
		opts: { owner: "scanner"; jobId: string; input?: Readable },
	): Promise<FakeProbeDecoder> {
		if (this.failNext) {
			const err = this.failNext
			this.failNext = null
			return Promise.reject(err)
		}
		const decoder = new FakeProbeDecoder(config, opts.input ?? null)
		this.created.set(config.id, decoder)
		this.emit("decoder:created", config.id)
		return Promise.resolve(decoder)
	}

	/** While set, removals wait for it (a decoder that takes time to stop). */
	removeGate: Promise<void> | null = null

	async removeEphemeralDecoder(id: string): Promise<void> {
		if (this.removeGate) await this.removeGate
		const decoder = this.created.get(id)
		if (decoder && this.created.delete(id)) {
			this.retired.set(id, decoder)
			this.removed.push(id)
			this.emit("decoder:removed", id)
		}
	}

	getDecoder(id: string): FakeProbeDecoder | undefined {
		return this.created.get(id)
	}

	emitOutput(id: string, out: DecoderOutputLike): void {
		this.emit("decoder:output", id, out)
	}

	emitLink(id: string, line: DsdFmeLinkLine): void {
		;(this.created.get(id) ?? this.retired.get(id))?.emit("link", line)
	}
}

/** Hold the fake live decoder's KISS handshake until the test opens it. */
export function gateDirewolf(manager: FakeDecoderManager) {
	let decoder: FakeProbeDecoder
	const gate = {
		ready: undefined as (() => void) | undefined,
		feed: () => (decoder.input as PassThrough).write(Buffer.from([128, 128])),
		received: () => decoder.bytesIn,
	}
	manager.on("decoder:created", (id: string) => {
		const created = manager.created.get(id)!
		if (created.config.type !== "direwolf") return
		decoder = created
		Object.setPrototypeOf(decoder, DirewolfDecoder.prototype)
		Object.assign(decoder, {
			connectProbeOutput: (ready: () => void) => {
				gate.ready = ready
				return () => {
					gate.ready = undefined
				}
			},
		})
	})
	return gate
}

export class FakeEngineView extends EventEmitter implements ProbeEngineView {
	readonly sourceId: string
	format: IqFormat = "U8_IQ"
	epoch: EngineEpoch
	edge = 0
	/** The engine's own stream counter; `epoch.stream` lags it after newStream() until setEpoch. */
	stream = 0
	private ring = new Uint8Array(0)
	private ringBytes = 0
	private readonly taps = new Set<
		(startSample: number, bytes: Uint8Array) => void
	>()

	constructor(
		opts: {
			sourceId?: string
			centreHz?: number
			sampleRateHz?: number
			epoch?: number
		} = {},
	) {
		super()
		this.sourceId = opts.sourceId ?? "rtl"
		this.epoch = {
			stream: 0,
			epoch: opts.epoch ?? 1,
			startSample: 0,
			centreHz: opts.centreHz ?? 446_100_000,
			sampleRateHz: opts.sampleRateHz ?? 2_048_000,
			gainKey: "m:296",
			tuningTrust: "commanded",
			settleMode: "marker",
		}
	}
	currentEpoch(): EngineEpoch {
		return { ...this.epoch }
	}
	liveEdge(): number {
		return this.edge
	}
	readRing(
		from: number,
		to: number,
	): { startSample: number; bytes: Uint8Array } | null {
		const start = Math.max(0, from)
		if (start >= to) return null
		return {
			startSample: start,
			bytes: this.ring.slice(start * 2, Math.min(to * 2, this.ringBytes)),
		}
	}
	get tapCount(): number {
		return this.taps.size
	}
	tap(fn: (startSample: number, bytes: Uint8Array) => void): () => void {
		this.taps.add(fn)
		return () => this.taps.delete(fn)
	}
	/** Appends `samples` CU8 samples whose bytes encode their own index (mod 256). */
	push(samples: number): void {
		const bytes = new Uint8Array(samples * 2)
		for (let i = 0; i < samples; i++) {
			bytes[2 * i] = (this.edge + i) & 255
			bytes[2 * i + 1] = ((this.edge + i) >> 8) & 255
		}
		if (this.ringBytes + bytes.length > this.ring.length) {
			const grown = new Uint8Array(
				Math.max(2 * this.ring.length, this.ringBytes + bytes.length),
			)
			grown.set(this.ring.subarray(0, this.ringBytes))
			this.ring = grown
		}
		this.ring.set(bytes, this.ringBytes)
		this.ringBytes += bytes.length
		const start = this.edge
		this.edge += samples
		for (const t of this.taps) t(start, bytes)
	}
	setEpoch(epoch: number, centreHz: number, stream = this.epoch.stream): void {
		this.epoch = { ...this.epoch, epoch, centreHz, stream }
	}
	/**
	 * A reconnect boundary as SpectrumEngine.beginStream makes it: a fresh ring
	 * whose sample indices restart at 0, then `"stream"(stream, "restart")`.
	 * `currentEpoch()` keeps the old stream (a thread host's lag) until setEpoch.
	 */
	newStream(): void {
		this.stream += 1
		this.ring = new Uint8Array(0)
		this.ringBytes = 0
		this.edge = 0
		this.emit("stream", this.stream, "restart")
	}
}

/** Real recording dirs owned by this test file. */
export const PROBE_STORAGE_DIR = makeTmpDir("wk-probes-")

export function probeRequest(
	overrides: Partial<ProbeRequest> = {},
): ProbeRequest {
	return {
		jobId: "job-a",
		priority: 50,
		sourceId: "rtl",
		trackId: "t1",
		observationId: "o1",
		discoveryId: null,
		targetHz: 446_125_000,
		epoch: 1,
		cls: "tdma-ms",
		protocols: [],
		preRollFromSample: null,
		holdMs: 600,
		record: false,
		admission: { kind: "undecoded", snrDb: 20 },
		...overrides,
	}
}

/** Shared acceptance as the composed core has it, on the harness clock. */
export type PoolConfirm = (clock: {
	now: number
}) => NonNullable<ProbePoolDeps["confirm"]>

export function poolHarness(
	opts: {
		settings?: ScannerSettings
		cpuPercent?: number | null
		transports?: readonly TransportStrategy[]
		engines?: FakeEngineView[]
		digitalVoice?: ProbePoolDeps["digitalVoice"]
		confirm?: PoolConfirm
	} = {},
) {
	const decoders = new FakeDecoderManager()
	const engines = opts.engines ?? [new FakeEngineView()]
	const settings = opts.settings ?? testSettings()
	const clock = { now: 1_000_000 }
	const cpu = { normalisedPercent: opts.cpuPercent ?? null }
	let port = 40_000
	const pool = new ProbePool({
		decoders: decoders as never,
		digitalVoice: opts.digitalVoice ?? null,
		engines: id => engines.find(e => e.sourceId === id),
		settings: () => settings,
		transports: opts.transports ?? [offsetTransport],
		cpu,
		engineCount: () => engines.length,
		storageDir: PROBE_STORAGE_DIR,
		allocatePort: () => Promise.resolve(port++),
		logger: pino({ level: "silent" }),
		now: () => clock.now,
		...(opts.confirm ? { confirm: opts.confirm(clock) } : {}),
	})
	const evidence: { probeId: string; req: ProbeRequest; ev: DecodeEvidence }[] =
		[]
	const states: { probeId: string; state: string }[] = []
	pool.on(
		"evidence",
		(probeId: string, req: ProbeRequest, ev: DecodeEvidence) =>
			evidence.push({ probeId, req, ev }),
	)
	pool.on("probe-state", (probeId: string, state: string) =>
		states.push({ probeId, state }),
	)
	return {
		pool,
		decoders,
		engine: engines[0]!,
		settings,
		clock,
		cpu,
		evidence,
		states,
	}
}

export function linkLine(
	cc: number,
	at: number,
	crcErr = false,
): DsdFmeLinkLine {
	return { protocol: "dmr", cc, tg: "9", src: "2060945", slot: 1, crcErr, at }
}

/** A recording launch awaits mkdir. The mode timer alone cannot settle it. */
export async function confirmingDecoder(
	pool: ProbePool,
	probeId: string,
	previous?: string,
): Promise<string> {
	for (;;) {
		const probe = pool.status().find(p => p.probeId === probeId)
		ok(probe, "probe stopped before confirming")
		if (probe.state === "confirming" && probe.decoderId !== previous)
			return probe.decoderId
		await once(pool, "probe-state")
	}
}

export const flushAsync = (): Promise<void> =>
	new Promise(resolve => setImmediate(resolve))
