/**
 * Shared harness for the WidebandAnalogRecorder tests: a fake engine ring, fake analog
 * operations with the store's admission rules, synthetic NFM input and track snapshots.
 *
 * NFM chain path: the recorder's chains come from the process runtime, which under vitest looks for
 * wideband-nfm.wasm next to the module source and so runs the JS chain. To run these tests on the
 * built kernel, point WAVEKIT_RECORDER_DSP_WASM at it, and add WAVEKIT_REQUIRE_NFM_WASM=1 so a
 * missing, invalid or stale artefact fails instead of falling back (recorder-dsp-required.ts):
 *
 *   native/wavekit-nfm/build.sh
 *   WAVEKIT_RECORDER_DSP_WASM=$PWD/dist/wideband-nfm.wasm WAVEKIT_REQUIRE_NFM_WASM=1 \
 *     pnpm exec vitest run --maxWorkers=1 tests/unit/core/scanner
 */
import type { TxRefusalCode } from "../../../../src/core/transmissions/types.js"
import "./recorder-dsp-required.js"
import pino from "pino"
import type { Logger } from "../../../../src/utils/logger.js"
import {
	WidebandAnalogRecorder,
	type RecordingCpuReading,
	type VoiceProofAnswer,
	type VoiceProofRequest,
	type WidebandEngineView,
	type WidebandTrackInput,
} from "../../../../src/core/scanner/channel/wideband-analog-recorder.js"
import {
	MAX_ACTIVE_ANALOG_OPERATIONS,
	analogPerSourceLimit,
	type AnalogCut,
	type AnalogFinishFacts,
	type AnalogHandle,
	type AnalogInput,
	type AnalogReceipt,
} from "../../../../src/core/scanner/store/analog-operations.js"
import type { RecordingBinding } from "../../../../src/core/scanner/store/recording-operation.js"
import type { NoiseQuarantineFacts } from "../../../../src/core/scanner/store/noise-quarantine.js"
import type { DecodedLabel } from "../../../../src/core/scanner/channel/voice-veto.js"
import type { VoicePrior } from "../../../../src/core/scanner/channel/recording-verdict.js"
import type { ScannerProtocol } from "../../../../src/core/scanner/types.js"
import { IqRing } from "../../../../src/core/spectrum/iq-ring.js"
import type { TrackSnapshot } from "../../../../src/core/spectrum/types.js"
import { NfmSource } from "./wideband-nfm-fixtures.js"
import type { CopyDetector } from "../../../../src/core/scanner/channel/copy-detector.js"
import type { RasterFit } from "../../../../src/core/scanner/channel/copy-intermod.js"

export const FS = 1_024_000
/** The recorder's wall clock (ms): fixed, or at sample 0 with `liveClock`. */
export const HARNESS_T0 = 1_700_000_000_000
export const CENTRE = 100_000_000
export const OFFSET = 50_000

/** A low rate for the long (> 120 s) cases: the chain needs at least 48 kHz. */
export const LOW_FS = 96_000
export const LOW_OFFSET = 20_000

export class FakeEngine implements WidebandEngineView {
	readonly format = "U8_IQ"
	epoch = {
		stream: 1,
		epoch: 1,
		startSample: 0 as number | null,
		centreHz: CENTRE,
		sampleRateHz: FS,
		tuningTrust: "commanded" as "commanded" | "relay" | "unverified",
	}
	private readonly ring: IqRing
	/** `ringSeconds`: the real ring capacity (ringSeconds × fs), as the engine sizes it. */
	constructor(fs = FS, ringSeconds = 3) {
		this.epoch.sampleRateHz = fs
		this.ring = new IqRing({
			bytesPerSample: 2,
			capacitySamples: Math.round(ringSeconds * fs),
		})
	}
	/** Oldest sample the ring still holds (test inspection only; not in WidebandEngineView). */
	get oldestSample(): number {
		return this.ring.oldestSample
	}
	private readonly taps = new Set<(s: number, b: Uint8Array) => void>()
	currentEpoch() {
		return { ...this.epoch }
	}
	liveEdge(): number {
		return this.ring.newestSample
	}
	readRing(from: number, to: number) {
		return this.ring.read(from, to)
	}
	tap(listener: (s: number, b: Uint8Array) => void): () => void {
		this.taps.add(listener)
		return () => this.taps.delete(listener)
	}
	/** Appends IQ `skip` samples after the newest one (a skip leaves a ring gap). */
	write(bytes: Uint8Array, skip = 0): void {
		const at = this.ring.newestSample + skip
		this.ring.write(at, bytes)
		for (const t of this.taps) t(at, bytes)
	}
	get tapCount(): number {
		return this.taps.size
	}
}

export interface FakeOp {
	input: AnalogInput
	frames: number
	cut: AnalogCut | null
	/** The finish's AnalogFinishFacts.cutActive; absent when it gave none. */
	cutActive?: boolean
	content?: AnalogFinishFacts["content"]
	possibleSpeech?: boolean
	signal?: AnalogFinishFacts["signal"]
	/** The finish's verdict facts (keptBy, speechHeard, startedAt) as given. */
	verdict?: Pick<AnalogFinishFacts, "keptBy" | "speechHeard" | "startedAt">
	cancelled: AnalogCut | null
	/** A noise cancel's quarantine facts (AnalogHandle.cancel `noise`); absent: none given. */
	noise?: NoiseQuarantineFacts
	/** Settled outcome; "failed" when the binding was no longer live at the finish. */
	outcome: "finalized" | "aborted" | "failed" | null
	denied: boolean
	/** Gaps reported through addGap. */
	gaps: number
	/** The finish's AnalogFinishFacts.txIds; absent when it gave none. */
	txIds?: readonly string[]
}

export const microtasks = async (n: number): Promise<void> => {
	for (let i = 0; i < n; i++) await Promise.resolve()
}

/**
 * Fake analog operations with the store's rules: at most the admission's per-source limit
 * (analogPerSourceLimit: the wideband recorder asks for the ceiling, 6; absent, 2) active per source and MAX_ACTIVE_ANALOG_OPERATIONS (8) over all sources (a slot is held until the operation settles), the binding must be live at
 * admission and again at the finish, and the finish takes a few turns (I/O) to settle.
 */
export function fakeOps(
	live: (b: RecordingBinding) => boolean,
	opts: {
		refuse?: boolean
		hold?: Promise<void>
		/** Admission (readiness) waits for this. */
		readyHold?: Promise<void>
	} = {},
) {
	const ops: FakeOp[] = []
	const active = new Set<FakeOp>()
	const begin = (input: AnalogInput): AnalogHandle => {
		const op: FakeOp = {
			input,
			frames: 0,
			cut: null,
			cancelled: null,
			outcome: null,
			denied: false,
			gaps: 0,
		}
		ops.push(op)
		let resolveSettled!: (r: AnalogReceipt) => void
		const settled = new Promise<AnalogReceipt>(r => {
			resolveSettled = r
		})
		const settle = (outcome: "finalized" | "aborted" | "failed") => {
			if (op.outcome !== null) return
			op.outcome = outcome
			active.delete(op)
			resolveSettled({ outcome } as unknown as AnalogReceipt)
		}
		const sameSource = [...active].filter(
			o => o.input.binding.sourceId === input.binding.sourceId,
		).length
		const capacity =
			active.size < MAX_ACTIVE_ANALOG_OPERATIONS &&
			sameSource < analogPerSourceLimit(input.perSourceLimit)
		if (capacity) active.add(op)
		else op.denied = true
		const ready =
			opts.refuse || !capacity
				? Promise.reject(new Error("admission-denied"))
				: Promise.resolve(opts.readyHold)
						.then(() => microtasks(2))
						.then(() => {
							if (!live(input.binding)) throw new Error("invalid-binding")
						})
		ready.catch(() => settle("aborted"))
		let admitted = false
		void ready.then(
			() => {
				admitted = true
			},
			() => undefined,
		)
		return {
			operationId: `op-${ops.length}`,
			ready,
			settled,
			push: pcm => {
				if (!admitted || op.cut !== null || op.cancelled !== null)
					return Promise.reject(new Error("write-failed"))
				op.frames += pcm.length
				return Promise.resolve()
			},
			addGap: () => {
				op.gaps++
			},
			finish: async (cut = "completed", facts) => {
				op.cut = cut
				if (facts?.cutActive !== undefined) op.cutActive = facts.cutActive
				if (facts?.txIds !== undefined) op.txIds = facts.txIds
				if (facts?.content) op.content = facts.content
				if (facts?.possibleSpeech) op.possibleSpeech = true
				if (facts?.signal) op.signal = facts.signal
				if (facts !== undefined)
					op.verdict = {
						...(facts.keptBy === undefined ? {} : { keptBy: facts.keptBy }),
						...(facts.speechHeard === undefined
							? {}
							: { speechHeard: facts.speechHeard }),
						...(facts.startedAt === undefined
							? {}
							: { startedAt: facts.startedAt }),
					}
				await opts.hold
				await microtasks(3)
				settle(live(input.binding) ? "finalized" : "failed")
				return { outcome: op.outcome } as unknown as AnalogReceipt
			},
			cancel: (cut = "cancelled", noise) => {
				if (op.outcome !== null) return
				op.cancelled = cut
				if (noise !== undefined) op.noise = noise
				settle("aborted")
			},
		}
	}
	return { ops, begin }
}

export function harness(
	opts: {
		/** Deliver processed blocks and epoch drains explicitly in reordering tests. */
		manualReports?: boolean
		hangMs?: number
		refuse?: boolean
		budget?: number
		fs?: number
		offset?: number
		hold?: Promise<void>
		readyHold?: Promise<void>
		source?: Partial<ConstructorParameters<typeof NfmSource>[0]>
		reserveCores?: (cores: number) => (() => void) | null
		/** The efficiency gate's CPU reading (WidebandAnalogDeps.recordingCpu); default absent (the floor, 2). */
		recordingCpu?: () => RecordingCpuReading | null
		/** The store's analog operations over all sources (WidebandAnalogDeps.analogActive); default absent. */
		analogActive?: () => number
		/** The store's analog operations on a source (WidebandAnalogDeps.analogActiveOn); default absent. */
		analogActiveOn?: (sourceId: string) => number
		/** The recorder's wall clock (WidebandAnalogDeps.now), driven by the test; wins over `liveClock`. */
		now?: () => number
		/** The recorder's refused:tuning report (WidebandAnalogDeps.tuningRefused). */
		tuningRefused?: (sourceId: string) => void
		/** The recorder's per-turn budget clock (milliseconds); default performance.now. */
		clock?: () => number
		/**
		 * The discovery's (or its merge owner's) decoded protocol, decoded now and citing no
		 * observation (WidebandAnalogDeps.decodedLabel); `decodedLabel` wins when both are given.
		 */
		decodedProtocol?: (discoveryId: string) => string | null
		/** The discovery's (or its merge owner's) decoded label (WidebandAnalogDeps). */
		decodedLabel?: (discoveryId: string) => DecodedLabel | null
		/** The discovery's standing prior (WidebandAnalogDeps.voicePrior). */
		voicePrior?: (discoveryId: string) => VoicePrior | null
		/**
		 * The recorder's wall clock follows the fake engine's live edge (HARNESS_T0 at sample 0)
		 * instead of standing still at HARNESS_T0.
		 */
		liveClock?: boolean
		/**
		 * settings().ringSeconds and the FakeEngine's real ring capacity; default absent (the
		 * recorder assumes 3 s, the FakeEngine's default ring).
		 */
		ringSeconds?: number
		/** settings().admission.enabled (scanner.admission); default absent (enabled). */
		admission?: boolean
		/** The recorder's logger; default silent. */
		logger?: Logger
		/** The observation's open transmission (WidebandAnalogDeps.txOf); default absent. */
		txOf?: (observationId: string) => string | null
		/** The recorder's transmission refusals (WidebandAnalogDeps.txRefusal); default absent. */
		txRefusal?: (observationId: string, code: TxRefusalCode) => void
		/** Copy detection (WidebandAnalogDeps.copies); default absent (no fingerprint). */
		copies?: CopyDetector
		/** The raster fit of a frequency (WidebandAnalogDeps.rasterOf); default absent. */
		rasterOf?: (sourceId: string, hz: number) => RasterFit
		/** Voice proof (WidebandAnalogDeps.proveVoice); default absent (no proof). */
		proveVoice?: (request: VoiceProofRequest) => VoiceProofAnswer
		/**
		 * The engine the recorder sees for a source (WidebandAnalogDeps.engine), given the harness's
		 * fake (which `feed` writes); default that fake. An engine swap returns another view.
		 */
		engine?: (
			sourceId: string,
			fake: FakeEngine,
		) => WidebandEngineView | undefined
		/** Wraps the fake store's beginAnalog (failure injection: a throw, a rejected push). */
		beginWrap?: (
			begin: (input: AnalogInput) => AnalogHandle,
		) => (input: AnalogInput) => AnalogHandle
	} = {},
) {
	const fs = opts.fs ?? FS
	const engine = new FakeEngine(fs, opts.ringSeconds ?? 3)
	const engineOf = opts.engine
	let rec!: WidebandAnalogRecorder
	const { ops, begin } = fakeOps(b => rec.bindingLive(b), opts)
	const queue: (() => void)[] = []
	const tones: { observationId: string; hz: number }[] = []
	/** Provisional files' grace timers (WidebandAnalogDeps.timer): `fire` runs the due ones. */
	const timers: { ms: number; run: () => void; live: boolean }[] = []
	const warnings: unknown[] = []
	const logger = opts.logger ?? pino({ level: "silent" })
	const now = opts.now
		? opts.now
		: opts.liveClock
			? () => HARNESS_T0 + (engine.liveEdge() * 1000) / fs
			: () => HARNESS_T0
	const legacy = opts.decodedProtocol
	const decodedLabel =
		opts.decodedLabel ??
		(legacy === undefined
			? undefined
			: (id: string): DecodedLabel | null => {
					const protocol = legacy(id)
					return protocol === null
						? null
						: {
								protocol: protocol as ScannerProtocol,
								at: now(),
								observationId: null,
							}
				})
	const sources = new Set(["rtl"])
	rec = new WidebandAnalogRecorder({
		engine: sourceId => {
			sources.add(sourceId)
			return engineOf ? engineOf(sourceId, engine) : engine
		},
		settings: () => ({
			preRollMs: 300,
			hangMs: opts.hangMs ?? 2000,
			cpuBudgetCores: opts.budget ?? 1,
			...(opts.ringSeconds !== undefined
				? { ringSeconds: opts.ringSeconds }
				: {}),
			...(opts.admission !== undefined
				? { admission: { enabled: opts.admission } }
				: {}),
		}),
		beginAnalog: opts.beginWrap ? opts.beginWrap(begin) : begin,
		recordTone: (observationId, hz) => tones.push({ observationId, hz }),
		...(opts.reserveCores ? { reserveCores: opts.reserveCores } : {}),
		...(opts.recordingCpu ? { recordingCpu: opts.recordingCpu } : {}),
		...(opts.analogActive ? { analogActive: opts.analogActive } : {}),
		...(opts.analogActiveOn ? { analogActiveOn: opts.analogActiveOn } : {}),
		...(opts.tuningRefused ? { tuningRefused: opts.tuningRefused } : {}),
		...(decodedLabel ? { decodedLabel } : {}),
		...(opts.voicePrior ? { voicePrior: opts.voicePrior } : {}),
		...(opts.txOf ? { txOf: opts.txOf } : {}),
		...(opts.txRefusal ? { txRefusal: opts.txRefusal } : {}),
		...(opts.copies ? { copies: opts.copies } : {}),
		...(opts.rasterOf ? { rasterOf: opts.rasterOf } : {}),
		...(opts.proveVoice ? { proveVoice: opts.proveVoice } : {}),
		timer: (ms, run) => {
			const t = { ms, run, live: true }
			timers.push(t)
			return () => {
				t.live = false
			}
		},
		logger,
		now,
		schedule: run => queue.push(run),
		...(opts.clock ? { clock: opts.clock } : {}),
	})
	const origWarn = (rec as unknown as { warn(e: unknown): void }).warn.bind(rec)
	;(rec as unknown as { warn(e: unknown): void }).warn = e => {
		warnings.push(e)
		origWarn(e)
	}
	const src = new NfmSource({
		fs,
		offsetHz: opts.offset ?? OFFSET,
		...opts.source,
	})
	// Normally the fake pipeline processes reports synchronously before each drain.
	let previous = engine.currentEpoch()
	const reports = () => {
		if (opts.manualReports) return
		const current = engine.currentEpoch()
		for (const source of sources) {
			if (
				current.stream !== previous.stream ||
				current.epoch !== previous.epoch
			)
				rec.reportsThrough(source, previous, Infinity)
			rec.reportsThrough(source, current, engine.liveEdge())
		}
		previous = current
	}
	let pumps = 0
	const pump = async (): Promise<void> => {
		reports()
		for (let i = 0; i < 1000 && queue.length > 0; i++) {
			queue.shift()!()
			await microtasks(8)
		}
		// A long scene runs only microtasks: every 1 s of signal (40 chunks) one macrotask turn
		// lets the test worker answer its runner (vitest's onTaskUpdate RPC times out after
		// 60 s otherwise). The recorder's work stays on `queue`, so the yield runs none of it.
		if (++pumps % 40 === 0) await new Promise(r => setImmediate(r))
	}
	/**
	 * One event-loop turn: runs only the drain tasks queued before it (one per session), like
	 * setImmediate callbacks queued during a check phase run on the next turn.
	 */
	const turn = async (): Promise<void> => {
		reports()
		for (const run of queue.splice(0)) run()
		await microtasks(8)
	}
	/** Feeds seconds of IQ in 25 ms chunks, running the recorder in between. */
	const feed = async (
		seconds: number,
		on: boolean,
		each?: () => void,
	): Promise<void> => {
		const chunk = fs / 40
		for (let i = 0; i < Math.round((seconds * fs) / chunk); i++) {
			engine.write(src.next(chunk, on))
			each?.()
			await pump()
		}
	}
	/** Runs every pending grace timer (the grace ended), then lets the finishes settle. */
	const fire = async (): Promise<void> => {
		for (const t of timers.splice(0)) if (t.live) t.run()
		await microtasks(16)
	}
	return {
		engine,
		timers,
		fire,
		ops,
		begin,
		rec,
		tones,
		warnings,
		feed,
		pump,
		turn,
		src,
		fs,
		now,
	}
}

// Exercise the same segment boundary without generating two minutes of FM.
export function shortRoll(h: ReturnType<typeof harness>, seconds = 2) {
	type View = {
		sessions: Map<string, { seg: { o: { maxSegmentSamples: number } } }>
	}
	for (const s of (h.rec as unknown as View).sessions.values())
		s.seg.o.maxSegmentSamples = Math.round(seconds * h.fs)
}

export function snapshot(
	id: string,
	start: number,
	last: number,
	extra: Partial<TrackSnapshot> = {},
): TrackSnapshot {
	return {
		trackId: id,
		sourceId: "rtl",
		stream: 1,
		epoch: 1,
		startSample: start,
		lastSample: last,
		centreHz: CENTRE + OFFSET,
		obwHz: 11_000,
		obwMethod: "-20dB",
		peakDbfs: -20,
		meanDbfs: -25,
		snrDb: 30,
		floorDbfs: -60,
		thresholdDb: 10,
		blocks: 10,
		maxBlockSnrDb: 30,
		dutyCycle: 1,
		spectralShape: "peaked",
		flags: {
			overload: false,
			gap: false,
			truncated: false,
			edge: false,
			skirt: false,
			obwBiased: false,
			burst: false,
			iqImage: false,
			spur: false,
		},
		tuningTrust: "commanded",
		...extra,
	}
}

export function input(
	observationId: string,
	track: TrackSnapshot,
	extra: Partial<WidebandTrackInput> = {},
): WidebandTrackInput {
	return {
		observationId,
		discoveryId: "d_1",
		sourceId: "rtl",
		track,
		analogFm: true,
		encrypted: false,
		recordAllowed: true,
		channelOwned: false,
		...extra,
	}
}

/** One transmission [onset, onset + seconds), reported 100 ms late, closed 600 ms late. */
export async function transmission(
	h: ReturnType<typeof harness>,
	id: string,
	seconds: number,
	extra: Partial<WidebandTrackInput> = {},
	track: Partial<TrackSnapshot> = {},
): Promise<void> {
	const onset = h.engine.liveEdge()
	const end = onset + seconds * h.fs
	await h.feed(seconds, true, () => {
		const edge = h.engine.liveEdge()
		if (edge - onset >= 0.1 * h.fs)
			h.rec.track(
				input(id, snapshot(id, onset, Math.min(edge, end), track), extra),
			)
	})
	await h.feed(0.6, false)
	h.rec.closed(id, snapshot(id, onset, end, track), null)
}

export const LOW = { centreHz: CENTRE + LOW_OFFSET }
