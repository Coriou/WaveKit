import { ENGINE_STATE_VERSION } from "../state-versions.js"
import { performance } from "node:perf_hooks"
import { WaveKitError } from "../../utils/errors.js"
import { segment } from "./emissions/segmenter.js"
import type { Segment, SegmentOptions } from "./emissions/segmenter.js"
import { FRAME_POWER_FLOOR, Tracker } from "./emissions/tracker.js"
import type { GateTrace, TrackerBlock } from "./emissions/tracker.js"
import { blockTrackOf, isFrameTrackId } from "./frame-tracks.js"
import type { TrackAssociation } from "./frame-tracks.js"
import { createComponentLogger, createLogger } from "../../utils/logger.js"
import type { Logger } from "../../utils/logger.js"
import { flagIqImages } from "./emissions/iq-image.js"
import type {
	BlockSummary,
	EngineState,
	FreqRange,
	MaskRaster,
	PendingEpoch,
	PipelineConfig,
	PipelineEvent,
	PipelineInput,
	PipelineStats,
	SettleMode,
	TrackSnapshot,
	TuningTrust,
} from "./types.js"
import {
	dcGuardBins,
	exclusionBins,
	defaultK,
	Detector,
	shortK,
	usableEdgeBins,
} from "./detector.js"
import type { CfarRange } from "./detector.js"
import {
	accumulateShiftedPower,
	binPowerDb,
	dbThresholdBracket,
	Fft,
	hannWindow,
	powerScale,
	powerToDb,
} from "./fft.js"
import { FrameKernel, FRAME_KERNEL_ERRORS } from "./frame-wasm.js"
import type { FrameWasmModule } from "./frame-wasm.js"
import { bytesPerSample, FrameSource } from "./frame-source.js"
import type { Frame } from "./frame-source.js"
import { NoiseFloor } from "./noise-floor.js"
import { SpurMap } from "./spur-map.js"
import { ACTIVITY_HOLD_MS } from "./artefacts.js"
import type { ArtefactMasks, ArtefactSpurLine } from "./artefacts.js"
import {
	BLANK_RISE,
	BLANK_TINY,
	blankSpan,
	ImpulseBlanker,
} from "./impulse-blanker.js"
import type { FrameVerdict } from "./impulse-blanker.js"
import { PROVISIONAL_WINDOW_MS, ProvisionalSpurs } from "./provisional-spurs.js"
import type { BinRange } from "./provisional-spurs.js"
import {
	ALARM_FEATURE_MARGIN_DB,
	alarmWaitBlocksOf,
	classifyAlarm,
	untrackedRetuneAlarm,
	vanishedFeatures,
} from "./retune-alarm.js"
import type { AlarmSuspect } from "./retune-alarm.js"
import type { PersistentFeature, SegmentRange } from "./retune-alarm.js"
import { createChannelGate } from "./channel-gate.js"
import type { ChannelGate, ChannelGateReading } from "./channel-gate.js"
import {
	CHANNEL_GATE_K_DB,
	CHANNEL_GATE_MARGIN_DB,
	CHANNEL_GATE_MIN_DURATION_MS,
	type ChannelPlan,
} from "../scanner/scanner-redesign-contract.js"
import type { WorkerPipelineInput } from "./worker-protocol.js"

/**
 * The whole tier-1 pipeline for one source (decision D1): bytes → frames → blocks → floor →
 * detector → segmenter → tracker, with epoch resolution (marker / timer, spec §4.6), the stale
 * check, gap accounting (§4.1), block summaries and periodic stats. Pure and synchronous: every
 * input returns the events it caused. Runs inside the spectrum worker (Task 32) and in tests.
 */

type MasksInput = Omit<Extract<PipelineInput, { kind: "masks" }>, "kind">

const SKIRT_DB = 30
/** Far skirts (§6.2, P18): regrowth and phase noise sit ≥ 50 dB down one or two channels out; intermod products (≈ 40 dBc) stay. */
const FAR_SKIRT_DB = 50
const FAR_SKIRT_REACH_HZ = 31_250 // ±2 channels of a 12.5 kHz raster plus half a channel
/**
 * Dip split smoothing: 2 kHz, under a third of the narrowest 6.25 kHz raster so the gap
 * between two adjacent narrow channels survives, and wide enough (3 bins at a 1 kHz bin) that one
 * bin of 50 ms FFT scatter (about ±1.5 dB) cannot fake a 6 dB dip.
 */
export const DIP_SMOOTH_HZ = 2_000
/**
 * Sidebands: a split piece more than 10 dB below a neighbour peaking within
 * `FAR_SKIRT_REACH_HZ` (31.25 kHz) stays with it. AM voice sidebands sit 10 to 20 dB under the
 * carrier (30 to 60 % modulation: 20·log10(m / 2)), and adjacent-channel splatter lower still;
 * two emitters of similar level (within 10 dB) still split.
 */
export const SIDEBAND_DB = 10
/**
 * One-channel rule: peaks closer than 0.8 of the coarsest raster channel are one emitter
 * unless a deep valley parts them. 0.8 × 12.5 kHz = 10 kHz holds the two lobes of a ±4.5 kHz
 * POCSAG carrier (9 kHz apart); channel neighbours sit a full channel (12.5 kHz) apart, which
 * leaves 2.5 kHz for drift.
 */
export const CHANNEL_PEAK_FRACTION = 0.8
/**
 * Pair reach in a burst range without a channel raster (ISM): pieces of one emission whose peaks
 * are up to 150 kHz apart join when they start together (the tracker's `FSK_PAIR_DB`). 150 kHz
 * holds the two tones of an FSK sensor deviating up to ±75 kHz and the pieces of a 125 kHz LoRa
 * chirp cut at channel edges (peaks up to 125 kHz apart). Rastered ranges use the one-channel
 * limit instead.
 */
export const FSK_PAIR_MAX_HZ = 150_000
/**
 * Local floor: a track's local floor is the median of 12.5 kHz (one land-mobile channel)
 * of bins each side of its segment, so a raised plateau of busy channels is its own floor.
 */
export const LOCAL_FLOOR_HZ = 12_500
const STATS_INTERVAL_S = 5
const STALE_MAX_MS = 1000
const STUCK_TEST_MODE_S = 0.5
const FLOOR_TAU_S = 30
const SPUR_MIN_OBSERVED_MS = 600_000
const SPUR_ON_FRACTION = 0.95
const SPUR_MAX_WIDTH_BINS = 3
const CFAR_BUCKET_HZ = 2_000_000
const KNOWN_RF_MAX = 1024
const GAP_TOLERANCE_HZ = 2000
const NO_FLOOR_DBFS = -200
const DEFAULT_SHORT_INTEGRATION_MS = 5
const BURST_DILUTION_DB = 6 // long-path peak this far below the short max-hold → energy in ≤ ¼ of the block
const BURST_MAX_ON_MS = 15 // a burst block has the short path on for at most this long
const SPEC_PAD_BINS = 2
const OVERLAP_EDOF_GAIN = 1.89 // Welch equivalent independent frames, Hann at 50 % overlap
const PERSISTENT_TRACK_S = 10
/** Require sustained strength before a disappearance can imply receiver motion. */
const ALARM_FEATURE_WINDOW_MS = 1000
/** WG10 req 2.9: a track this far above the floor (best block SNR) is a strong transmission. */
export const ALARM_STRONG_SNR_DB = 30
/** WG10 req 2.9: tracks starting within this of a strong track's start are its images/IM lines. */
export const ALARM_CO_BIRTH_S = 1
const IMAGE_TOLERANCE_HZ = 1000
const IMAGE_MIN_REJECTION_DB = 20
const IMAGE_MAX_REJECTION_DB = 65
/**
 * Fresh kernel instances after a trap or a kernel error before the worker keeps the JS frame path.
 * Each fault discards the open block; a deterministic fault therefore costs at most 3 blocks.
 */
export const FRAME_KERNEL_MAX_RESTARTS = 2
/** wasm verdict codes (native/wavekit-frame VERDICT_*). */
const KERNEL_VERDICTS: readonly FrameVerdict[] = ["keep", "blank", "pending"]

/** Which frame path a pipeline runs, and why (spectrum-worker.ts logs it once). */
export interface FramePathInfo {
	path: "wasm" | "js"
	reason: string
}
/** Returned when `publishGate` asks and the gate has not been created yet. */
const IDLE_GATE: ChannelGateReading = {
	state: "pending",
	channelSnrDb: Number.NEGATIVE_INFINITY,
	passedSample: null,
	runStartSample: null,
	minDurationMs: CHANNEL_GATE_MIN_DURATION_MS,
	kDb: CHANNEL_GATE_K_DB,
	marginDb: CHANNEL_GATE_MARGIN_DB,
	valid: false,
}

/**
 * Stage names recorded by an opt-in pipeline profile (R 9.2). `gate` stays 0 until a channel plan is
 * set. On the wasm frame path `fft` holds the whole kernel call (convert to track sums, with the
 * blanker and tracker replay) and `window` the raw framing, counter scan and staging. Every span is
 * charged to exactly one stage, so the stages sum to `busyMs` on both paths.
 */
export const PIPELINE_PROFILE_STAGES = [
	"window",
	"fft",
	"power",
	"floor",
	"detector",
	"gate",
	"tracker",
	"wire",
] as const

export type PipelineProfileStage = (typeof PIPELINE_PROFILE_STAGES)[number]

/** Aggregated `performance.now()` spans for blocks sampled one in `sampleEvery`. */
export interface PipelineProfile {
	blocks: number
	busyMs: number
	stages: Record<PipelineProfileStage, number>
}

/** Main-thread listeners a bench can time. Null sink: the hot path does not call `performance.now()`. */
export type SpectrumMainSpan = "tap-feed" | "summary-decode" | "frame-build"

type SpectrumMainSpanSink = (name: SpectrumMainSpan, ms: number) => void

let spectrumMainSpan: SpectrumMainSpanSink | null = null

export function installSpectrumMainSpanSink(
	sink: SpectrumMainSpanSink | null,
): void {
	spectrumMainSpan = sink
}

export function spectrumMainSpanSink(): SpectrumMainSpanSink | null {
	return spectrumMainSpan
}

interface EpochState {
	epoch: number
	stream: number
	centreHz: number
	tuningTrust: TuningTrust
	absKey: string
	settledStart: number | null
	settleMode: SettleMode
	staleLeft: number
	staleRef: Uint8Array | null
	/**
	 * Bins of the old key's receiver-line candidates alive at the retune (SpurMap candidates, comb
	 * lines, provisional lines under the 6 dB slot level; none on a confirmed real signal), ±1 bin
	 * of Hann skirt: old track bins there are no stale evidence (lineCandidates).
	 */
	staleLines: Uint8Array | null
}

/**
 * Id prefixes of the main and the wideband tracker. Ids are prefix + base-36 sequence, so the wideband prefix
 * extends the main one with a character outside base 36 ("w" alone made main track 1153 "…-w1").
 */
export function trackIdPrefixes(
	sourceId: string,
	atMs: number,
): { main: string; wideband: string } {
	const main = `${sourceId}-${atMs.toString(36)}-`
	return { main, wideband: `${main}w-` }
}

function parseKey(key: string): FreqRange {
	const [a, b] = key.split(":")
	return { startHz: Number(a ?? 0), endHz: Number(b ?? 0) }
}

/** Maximal runs of 1s in a bin mask. */
function runsOf(mask: Uint8Array): BinRange[] {
	const out: BinRange[] = []
	for (let i = 0; i < mask.length; ) {
		if (mask[i] !== 1) {
			i++
			continue
		}
		let j = i
		while (j < mask.length && mask[j] === 1) j++
		out.push({ startBin: i, endBin: j })
		i = j
	}
	return out
}

export class SpectrumPipeline {
	private readonly n: number
	private readonly fs: number
	private readonly binHz: number
	private readonly framesPerBlock: number
	private readonly hop: number
	private readonly expectedFrames: number
	private readonly framesPerShort: number
	private readonly burstMaxOnFrames: number
	private readonly shortK: number
	private readonly shortDetector: Detector | null
	private readonly blockSamples: number
	private readonly blockMs: number
	private readonly bytesPerSample: number
	private readonly gapBins: number
	/** `DIP_SMOOTH_HZ` in bins, odd, at least 1. */
	private readonly dipSmoothBins: number
	private readonly edgeBins: number
	/** Bins from each end inside which a segment is flagged `edge` (≥ edgeBins; cfg.edgeFraction). */
	private readonly flagEdgeBins: number
	private readonly dcBins: number
	private readonly dcGuardHz: number
	private readonly maxStaleBlocks: number
	private readonly hangSamples: number
	private readonly fft: Fft
	private readonly floor: NoiseFloor
	private readonly spurs: SpurMap
	private readonly detector: Detector
	private readonly tracker: Tracker
	private readonly wideband: Tracker
	private frames: FrameSource

	private readonly frameAcc: Float64Array
	private readonly blockAcc: Float64Array
	/** `powerToDb` scale of one frame; Tracker.frame reads frameAcc in linear power (§ 4.10). */
	private readonly frameScale: number
	private readonly powerDb: Float32Array
	private readonly floorDb: Float32Array
	private readonly on: Uint8Array
	private readonly extra: Uint8Array
	private readonly learnMask: Uint8Array
	private readonly joined: Uint8Array
	private readonly lastTrackBins: Uint8Array
	private readonly exclusionMask: Uint8Array
	private readonly shortAcc: Float64Array
	private readonly shortRing: Float64Array
	private shortSlot = 0
	private shortFill = 0
	private shortNext = -1
	/** `powerToDb` scale of the T_short sum; with the brackets below, the short path stays linear (§ 4.10). */
	private readonly shortScale: number
	/** Per block: `floor + k_short` (on) and `floor + k_short − h` (stay on) bracketed in shortAcc units. */
	private readonly shortOnLo: Float64Array
	private readonly shortOnHi: Float64Array
	private readonly shortOffLo: Float64Array
	private readonly shortOffHi: Float64Array
	/** The short detector's hysteresis state and output (the Detector's own state is unused). */
	private readonly shortOn: Uint8Array
	private readonly burstCount: Uint8Array
	/** Block peak of shortAcc; 0 reads NO_FLOOR_DBFS, like a NaN or non-positive sum. */
	private readonly burstPeakAcc: Float64Array
	private readonly burstCountDone: Uint8Array
	private readonly burstPeakDone: Float32Array
	private readonly burstOn: Uint8Array
	private readonly mergedDb: Float32Array
	private floorReady = false
	private prevPersistent: PersistentFeature[] = []
	/**
	 * Start sample of the block whose features are `prevPersistent` (the alarm's reference): an
	 * untracked move lies after it, however many blocks a pending alarm was held.
	 */
	private prevPersistentStart = 0
	private readonly alarmStrength = new Map<string, number>()
	/** WG10 req 2.9: open and just-closed tracks for the transmission-end classifier. */
	private readonly trackInfo = new Map<
		string,
		{
			centreHz: number
			obwHz: number
			startSample: number
			maxSnrDb: number
			closedBlock: number | null
		}
	>()
	/** WG10 req 2.9: blocks finished (monotonic; ages trackInfo closes). */
	private blocksSeen = 0
	/**
	 * WG10 R1 M2: consecutive alarm blocks held while a strong track that would explain them is
	 * still open (in its hang). Past alarmWaitBlocks the alarm is external-control.
	 */
	private alarmWaitedBlocks = 0
	private readonly alarmWaitBlocks: number
	private exclusionEdges: number[] = []
	private rasterEdges: number[] = []
	/** Channel-edge bins of the coarsest raster in the window (sorted). */
	private channelEdges: number[] = []
	/**
	 * One-channel limit per bin: `CHANNEL_PEAK_FRACTION` of the channel-plan slot raster of the
	 * entry covering the bin (the finest where entries overlap); 0 = no rastered entry there.
	 */
	private channelPeakBins = new Uint16Array(0)
	/**
	 * FSK pair reach per bin for the tracker: the larger of the one-channel limit of a rastered
	 * entry and `FSK_PAIR_MAX_HZ` of a raster-less burst entry covering the bin; 0 = none.
	 */
	private pairReachBins = new Uint16Array(0)
	private masks: MasksInput = {
		exclusions: [],
		cfarRanges: [],
		burstRanges: [],
		rasters: [],
		obwHz: [],
		inWindow: true,
	}
	private feed = false

	private ep: EpochState | null = null
	private resolving: PendingEpoch | null = null
	/** The resolving epoch's `proof-floor` (PendingEpoch.awaitProofFloor), or null before it. */
	private proofFloor: number | null = null
	private epochCounter = 0
	private stream = 0
	private gaps: { start: number; end: number }[] = []
	private knownRf: { rfHz: number; obwHz: number }[] = []

	private blockIndex = -1
	private blockFrames = 0
	private firstFrame: number | undefined
	private blockClipped = 0
	/** Index of the epoch's last block that recorded noise edges; the detector's history is valid only for the next one. */
	private noiseEdgeBlock = -1

	private overloadedBlocks = 0
	private gapSamples = 0
	private staleAfterSettle = 0
	private settledSamples = 0
	private observedSamples = 0
	private nextStatsAt: number
	private stuck = false
	private lastFloorDbfs = NO_FLOOR_DBFS
	// artefact rejection (spec § 4.9, Task 7a)
	private readonly blanker: ImpulseBlanker
	private readonly provisional: ProvisionalSpurs
	private readonly lineMask: Uint8Array
	/** This block's spur + provisional + comb core bins (withoutLines); the summary reports them. */
	private readonly lineScratch: Uint8Array
	/** This block's verified, unprotected baseband spur bins (SpurMap.mask). */
	private readonly spurBins: Uint8Array
	/** Bins of signals the scanner confirmed real (masks.realRanges, ±1 bin): no spur mask covers them. */
	private readonly realMask: Uint8Array
	/** The detector mask without spurs (DC, edges, exclusions) for this epoch: where a line can be seen. */
	private readonly baseUsable: Uint8Array
	/** Line bins for the baseband learner: detector output, and spur-masked bins re-tested. */
	private readonly lineOn: Uint8Array
	/** Key whose per-bin floor `floorDb` holds (null before the first block). */
	private floorKey: string | null = null
	/** Blocks in which a spur mask met a confirmed signal and was suspended there, and how often that began. */
	private spurSuspendedBlocks = 0
	private spurSuspensions = 0
	private spurSuspendedLast = false
	private readonly lastActive: Float64Array
	private lastActivityEnd = 0
	/** IQ-image tracks of the last block, for artefactMasks() and the block summary's `iqImage` (emitWithImages). */
	private imageTracks: { centreHz: number; obwHz: number }[] = []
	private out: PipelineEvent[] = []
	private logger: Logger | null
	private warnedTrackId = false
	/** Opt-in stage profile. Off: no `performance.now()` and export-state has no `profile` key. */
	private readonly profileOn: boolean
	private readonly sampleEvery: number
	private profileOrdinal = 0
	private profileBlocks = 0
	private profileBusyMs = 0
	private sampling = false
	private pendingWindowMs = 0
	/** Frameless chunk time held for the next frame while the block is not sampled. */
	private leadWindowMs = 0
	/** Set when this handle finished a sampled block; the worker charges encode + post. */
	private wirePending = false
	private readonly profileClock: () => number
	private stageWindow = 0
	private stageFft = 0
	private stagePower = 0
	private stageFloor = 0
	private stageDetector = 0
	private stageTracker = 0
	private stageGate = 0
	private stageWire = 0
	private gate: ChannelGate | null = null
	/** Last block index whose gate run was continued. −1 starts a fresh run. */
	private gateBlock = -1
	private readonly gatePower: Float64Array
	private readonly gateMask: Uint8Array
	private channelPlan: ChannelPlan | null = null
	private planActive = false
	private readonly gateNow: (() => number) | undefined
	/** The wasm frame kernel; null runs the JS frame path (the reference). */
	private kernel: FrameKernel | null = null
	private framePathReason: string
	private kernelFaultLogged = false

	constructor(
		private readonly cfg: PipelineConfig,
		/**
		 * `provisionalWindowMs` (default 30 s) is a test knob: P24 runs the comb property at 3 s.
		 * `profile` samples one finished block in `sampleEvery` (R 9.2). Absent: no profile.
		 */
		deps: {
			now?: () => number
			provisionalWindowMs?: number
			logger?: Logger
			profile?: { sampleEvery: number }
			/** Profile spans. Default `performance.now`. Not called when profiling is off. */
			profileNow?: () => number
			/** The compiled frame kernel (frame-wasm.ts); absent or null runs the JS frame path. */
			frameWasm?: FrameWasmModule | null
			/** Why there is no `frameWasm`, for `framePath` (the worker's selection). */
			frameWasmReason?: string
			/** Frames per kernel call (default one block's); a test knob for batch cuts. */
			frameBatchFrames?: number
		} = {},
	) {
		this.logger = deps.logger ?? null
		this.profileClock = deps.profileNow ?? (() => performance.now())
		const every = deps.profile?.sampleEvery
		if (every === undefined) {
			this.profileOn = false
			this.sampleEvery = 1
		} else if (!Number.isInteger(every) || every < 1) {
			throw new WaveKitError(
				`spectrum profile sampleEvery must be a positive integer, got ${String(every)}`,
				"SCANNER_PIPELINE_PROFILE",
			)
		} else {
			this.profileOn = true
			this.sampleEvery = every
		}
		this.gateNow = deps.now
		const now = deps.now ?? Date.now
		this.n = cfg.fftSize
		this.fs = cfg.sampleRateHz
		this.binHz = this.fs / this.n
		const overlap = cfg.overlap ?? 0
		this.hop = this.n * (1 - overlap)
		this.framesPerBlock = Math.max(
			1,
			Math.round((cfg.integrationMs * this.fs) / (this.n * 1000)),
		)
		this.blockSamples = this.framesPerBlock * this.n
		this.expectedFrames = this.blockSamples / this.hop
		const shortMs =
			cfg.shortIntegrationMs === undefined
				? DEFAULT_SHORT_INTEGRATION_MS
				: cfg.shortIntegrationMs
		this.framesPerShort =
			shortMs === null
				? 0
				: Math.max(1, Math.round((shortMs * this.fs) / (this.hop * 1000)))
		// a burst of ≤ BURST_MAX_ON_MS keeps the sliding window on for at most its length + T_short − 1 frame
		this.burstMaxOnFrames =
			shortMs === null
				? 0
				: Math.round((BURST_MAX_ON_MS * this.fs) / (this.hop * 1000)) +
					this.framesPerShort -
					1
		this.shortK = shortK(this.fs / this.n)
		this.blockMs = (this.blockSamples / this.fs) * 1000
		this.bytesPerSample = bytesPerSample(cfg.format)
		this.gapBins = Math.max(1, Math.round(GAP_TOLERANCE_HZ / this.binHz))
		this.dipSmoothBins =
			2 * Math.floor(Math.max(1, Math.round(DIP_SMOOTH_HZ / this.binHz)) / 2) +
			1
		this.edgeBins = usableEdgeBins(this.n, cfg.usableFraction)
		this.flagEdgeBins = Math.max(
			this.edgeBins,
			usableEdgeBins(this.n, cfg.edgeFraction ?? cfg.usableFraction),
		)
		this.dcBins = dcGuardBins(cfg.dcGuardHz, this.binHz, this.binHz)
		this.dcGuardHz = Math.max(cfg.dcGuardHz, 2 * this.binHz)
		this.maxStaleBlocks = Math.ceil(STALE_MAX_MS / this.blockMs)
		const hangBlocks = Math.max(1, Math.round(cfg.trackHangMs / this.blockMs))
		this.hangSamples = hangBlocks * this.blockSamples
		// The strong track closes one hang after it vanished; its close is visible a block later.
		this.alarmWaitBlocks = alarmWaitBlocksOf(
			cfg.trackHangMs,
			this.blockSamples,
			this.fs,
		)
		this.fft = new Fft(this.n)
		this.floor = new NoiseFloor({
			fftSize: this.n,
			framesPerBlock:
				overlap > 0
					? Math.round(OVERLAP_EDOF_GAIN * this.framesPerBlock)
					: this.framesPerBlock,
			tauBlocks: Math.max(1, Math.round((FLOOR_TAU_S * 1000) / this.blockMs)),
		})
		this.spurs = new SpurMap({
			fftSize: this.n,
			minObservedMs: SPUR_MIN_OBSERVED_MS,
			onFraction: SPUR_ON_FRACTION,
			maxWidthBins: SPUR_MAX_WIDTH_BINS,
		})
		this.detector = new Detector({
			fftSize: this.n,
			hysteresisDb: cfg.hysteresisDb,
			faTargetPerMhzMin: cfg.faTargetPerMhzMin,
			pinnedK: cfg.thresholdDb,
			rbwHz: this.binHz,
			integrationMs: cfg.integrationMs,
		})
		this.shortDetector =
			shortMs === null
				? null
				: new Detector({
						fftSize: this.n,
						hysteresisDb: cfg.hysteresisDb,
						faTargetPerMhzMin: cfg.faTargetPerMhzMin,
						pinnedK: this.shortK,
						rbwHz: this.binHz,
						integrationMs: shortMs,
					})
		const idPrefix = trackIdPrefixes(cfg.sourceId, now())
		const maxTrackBlocks = Math.max(1, Math.ceil(cfg.maxTrackMs / this.blockMs))
		this.tracker = new Tracker({
			sourceId: cfg.sourceId,
			binHz: this.binHz,
			blockMs: this.blockMs,
			hangBlocks,
			maxTracks: Math.max(1, cfg.maxTracks - 1), // one slot is the wideband tracker's (P11)
			maxTrackBlocks,
			idPrefix: idPrefix.main,
			localBins: Math.max(1, Math.round(LOCAL_FLOOR_HZ / this.binHz)),
		})
		this.wideband = new Tracker({
			sourceId: cfg.sourceId,
			binHz: this.binHz,
			blockMs: this.blockMs,
			hangBlocks,
			maxTracks: 1,
			maxTrackBlocks,
			idPrefix: idPrefix.wideband,
		})
		const span = blankSpan({
			fftSize: this.n,
			usableStartBin: this.edgeBins,
			usableEndBin: this.n - this.edgeBins + 1,
		})
		this.framePathReason = deps.frameWasmReason ?? "no kernel given"
		const kernel = deps.frameWasm
			? this.createKernel(deps.frameWasm, span, deps.frameBatchFrames)
			: null
		this.kernel = kernel
		this.frames = new FrameSource({
			format: cfg.format,
			fftSize: this.n,
			overlap,
			raw: kernel !== null,
		})
		this.frameAcc = kernel?.frameAcc ?? new Float64Array(this.n)
		this.blockAcc = kernel?.blockAcc ?? new Float64Array(this.n)
		this.gatePower = new Float64Array(this.n)
		this.gateMask = new Uint8Array(this.n)
		this.frameScale = powerScale(this.n, 1)
		this.powerDb = new Float32Array(this.n)
		this.floorDb = new Float32Array(this.n)
		this.on = new Uint8Array(this.n)
		this.extra = new Uint8Array(this.n)
		this.learnMask = new Uint8Array(this.n)
		this.joined = new Uint8Array(this.n)
		this.lastTrackBins = new Uint8Array(this.n)
		this.exclusionMask = new Uint8Array(this.n)
		this.shortAcc = kernel?.shortAcc ?? new Float64Array(this.n)
		this.shortRing =
			kernel?.shortRing ??
			new Float64Array(this.n * Math.max(1, this.framesPerShort))
		this.shortScale = powerScale(this.n, this.framesPerShort)
		this.shortOnLo = kernel?.onLo ?? new Float64Array(this.n)
		this.shortOnHi = kernel?.onHi ?? new Float64Array(this.n)
		this.shortOffLo = kernel?.offLo ?? new Float64Array(this.n)
		this.shortOffHi = kernel?.offHi ?? new Float64Array(this.n)
		this.shortOn = kernel?.shortOn ?? new Uint8Array(this.n)
		this.burstCount = kernel?.burstCount ?? new Uint8Array(this.n)
		this.burstPeakAcc = kernel?.burstPeak ?? new Float64Array(this.n)
		this.burstCountDone = new Uint8Array(this.n)
		this.burstPeakDone = new Float32Array(this.n).fill(NO_FLOOR_DBFS)
		this.burstOn = new Uint8Array(this.n)
		this.mergedDb = new Float32Array(this.n)
		this.nextStatsAt = STATS_INTERVAL_S * this.fs
		this.blanker = new ImpulseBlanker({
			fftSize: this.n,
			usableStartBin: this.edgeBins,
			usableEndBin: this.n - this.edgeBins + 1,
			sampleRateHz: this.fs,
			...(kernel ? { storage: { raw: kernel.raw, ref: kernel.ref } } : {}),
		})
		this.provisional = new ProvisionalSpurs({
			fftSize: this.n,
			windowMs: deps.provisionalWindowMs ?? PROVISIONAL_WINDOW_MS,
		})
		this.lineMask = new Uint8Array(this.n)
		this.lineScratch = new Uint8Array(this.n)
		this.spurBins = new Uint8Array(this.n)
		this.realMask = new Uint8Array(this.n)
		this.baseUsable = new Uint8Array(this.n)
		this.lineOn = new Uint8Array(this.n)
		this.lastActive = new Float64Array(this.n).fill(Number.NEGATIVE_INFINITY)
		const persisted = cfg.persistedEngine
		if (persisted) {
			this.floor.importState({ absoluteFloors: persisted.absoluteFloors })
			// Trusted: this same receiver's own lines from a resumed strong-key namespace (SpurMap).
			const trusted = cfg.persistedEngineTrusted === true
			this.spurs.importState({ spurs: persisted.spurs }, { trusted })
			// Only lines saved verified: an unflagged one (older file, take-over, adoption) is not.
			if (trusted)
				this.spurs.trustLines(
					(persisted.provisionalSpurs ?? []).filter(l => l.verified === true),
				)
			this.detector.importK(
				persisted.kByRange.map(e => ({
					key: `${e.startHz}:${e.endHz}`,
					k: e.k,
				})),
			)
			this.provisional.importState(persisted)
		}
	}

	/** The frame path this pipeline runs now, and why. */
	get framePath(): FramePathInfo {
		return this.kernel
			? { path: "wasm", reason: "kernel instantiated" }
			: { path: "js", reason: this.framePathReason }
	}

	/** Test hook: the live kernel (null on the JS path). */
	frameKernelForTest(): FrameKernel | null {
		return this.kernel
	}

	private createKernel(
		module: FrameWasmModule,
		span: { lo: number; hi: number; need: number },
		batchFrames: number | undefined,
	): FrameKernel | null {
		// A block holds at most blockSamples / hop frames: frames start hop apart inside it.
		const framesPerBlock = this.blockSamples / this.hop
		const made = FrameKernel.create(
			module,
			{
				format: this.cfg.format,
				fftSize: this.n,
				pendingCap: framesPerBlock,
				shortFrames: this.framesPerShort,
				batchCap: Math.max(
					1,
					Math.min(framesPerBlock, batchFrames ?? framesPerBlock),
				),
				trackCap: Math.max(1, this.cfg.maxTracks - 1),
			},
			{
				window: hannWindow(this.n),
				fillFftTables: (cos, sin, rev) =>
					new Fft(this.n).copyTables(cos, sin, rev),
				hop: this.hop,
				blank: { ...span, rise: BLANK_RISE, tiny: BLANK_TINY },
				frameScale: powerScale(this.n, 1),
				trackFloor: FRAME_POWER_FLOOR,
				shortDb: (i, a, was) =>
					this.shortOnInDb(this.shortDetector!, i, a, was),
			},
		)
		if (!made.ok) {
			this.framePathReason = made.reason
			return null
		}
		return made.kernel
	}

	handle(input: WorkerPipelineInput): PipelineEvent[] {
		this.out = []
		this.wirePending = false
		switch (input.kind) {
			case "bytes":
				try {
					this.onBytes(input.startSample, input.bytes)
				} catch (err) {
					// Even a partially consumed input can leave frames in the next summary.
					this.gaps.push({
						start: input.startSample,
						end: input.startSample + input.bytes.length / this.bytesPerSample,
					})
					throw err
				}
				break
			case "gap":
				this.onGap(input.startSample, input.samples)
				break
			case "pending-epoch":
				this.onPending(input.pending)
				break
			case "new-stream":
				this.onNewStream(input)
				break
			case "masks": {
				const { kind: _kind, ...masks } = input
				this.masks = masks
				this.applyMasks()
				break
			}
			case "spectrum-feed":
				this.feed = input.enabled
				break
			case "measure-from":
				this.tracker.measureFrom(input)
				this.wideband.measureFrom(input)
				break
			case "proof-floor":
				this.onProofFloor(input.epoch, input.sample)
				break
			case "proof-slack":
				this.onProofSlack(input.epoch, input.samples)
				break
			case "channel-plan":
				this.channelPlan = input.plan
				this.planActive = input.plan !== null
				this.applyChannelPeaks()
				this.tracker.setGatePlan(this.planActive)
				this.wideband.setGatePlan(this.planActive)
				if (this.gate) {
					this.gate.setPlan(this.planActive ? this.channelPlan : null)
					this.pushFaTargets()
				}
				break
		}
		return this.out
	}

	/**
	 * Test hook for each track's own gate run. Production leaves it unset
	 * and the tracker allocates nothing. Both trackers share the callback.
	 */
	setGateTrace(fn: ((e: GateTrace) => void) | null): void {
		this.tracker.setGateTrace(fn)
		this.wideband.setGateTrace(fn)
	}

	exportEngineState(): EngineState {
		const state: EngineState = {
			version: ENGINE_STATE_VERSION,
			absoluteFloors: this.floor.exportState().absoluteFloors,
			spurs: this.spurs.exportState().spurs,
			provisionalSpurs: this.provisional.exportState(this.spurs)
				.provisionalSpurs,
			kByRange: this.detector.stats().map(s => {
				const r = parseKey(s.key)
				return { startHz: r.startHz, endHz: r.endHz, k: s.k }
			}),
		}
		if (!this.profileOn) return state
		return Object.assign(state, { profile: this.profileSnapshot() })
	}

	/** `gate` is charged only while a channel plan is set and this block is sampled. */
	private profileSnapshot(): PipelineProfile {
		return {
			blocks: this.profileBlocks,
			busyMs: this.profileBusyMs,
			stages: {
				window: this.stageWindow,
				fft: this.stageFft,
				power: this.stagePower,
				floor: this.stageFloor,
				detector: this.stageDetector,
				gate: this.stageGate,
				tracker: this.stageTracker,
				wire: this.stageWire,
			},
		}
	}

	private mark(sample: boolean): number {
		return sample ? this.profileClock() : 0
	}

	private take(sample: boolean, stage: PipelineProfileStage, t0: number): void {
		if (!sample) return
		const dt = this.profileClock() - t0
		if (!(dt > 0)) return
		if (stage === "window") this.stageWindow += dt
		else if (stage === "fft") this.stageFft += dt
		else if (stage === "power") this.stagePower += dt
		else if (stage === "floor") this.stageFloor += dt
		else if (stage === "detector") this.stageDetector += dt
		else if (stage === "gate") this.stageGate += dt
		else if (stage === "tracker") this.stageTracker += dt
		else this.stageWire += dt
	}

	/** One finished block in `sampleEvery`. The window span of this frame is already in `pendingWindowMs`. */
	private armSample(): void {
		this.profileOrdinal++
		this.sampling = this.profileOrdinal % this.sampleEvery === 0
	}

	/** Counts a sampled block. Busy time is charged per synchronous frame, not across chunk waits. */
	private closeSample(): void {
		this.profileBlocks++
		this.sampling = false
	}

	private chargeBusy(dt: number): void {
		if (dt > 0) this.profileBusyMs += dt
	}

	/**
	 * True after this handle finished a sampled block. The worker times
	 * `encodeEventsForWire` and `postMessage` only then, so profiling off
	 * never reads the clock.
	 */
	wireSpanOpen(): boolean {
		return this.wirePending
	}

	/** Charge one encode + post span. Does not read the clock. */
	chargeWireSpan(ms: number): void {
		if (!this.wirePending) return
		this.wirePending = false
		if (!(ms > 0)) return
		this.stageWire += ms
		this.profileBusyMs += ms
	}

	/**
	 * Spec § 4.9: the current epoch's artefacts as plain data (structured-clone safe, so the worker can
	 * post them) for the pure `artefactOf` (identify mode, § 10.8; Task 35a carries them to the main thread).
	 */
	artefactMasks(): ArtefactMasks {
		const report = this.blanker.rfi()
		const rfi = {
			active: report.active,
			periodMs: report.periodMs,
			blankedFrames: this.blanker.blankedFrames,
		}
		const base = {
			sourceId: this.cfg.sourceId,
			binHz: this.binHz,
			dcGuardHz: this.dcGuardHz,
			rfi,
		}
		const ep = this.ep
		if (!ep)
			return {
				...base,
				epoch: 0,
				centreHz: 0,
				usable: { startHz: 0, endHz: 0 },
				spurs: [],
				images: [],
				activity: [],
			}
		const n = this.n
		// only lines that mask now (verified, quiet, not on a confirmed signal) are artefacts
		const lines = this.provisional
			.lines(ep.absKey)
			.filter(
				l =>
					this.spurs.masks(ep.absKey, l.startBin, l.endBin) &&
					!this.realMask.subarray(l.startBin, l.endBin).includes(1),
			)
		const spurs = lines.map(
			(l): ArtefactSpurLine => ({
				startHz: this.rfLow(ep, Math.max(0, l.startBin - 1)),
				endHz: this.rfLow(ep, Math.min(n, l.endBin + 1)),
				origin: l.comb ? "comb" : "provisional",
			}),
		)
		const baseband = new Uint8Array(n)
		this.spurs.mask(ep.absKey, baseband, this.realMask)
		for (const run of runsOf(baseband)) {
			// a promoted comb tooth is listed once, as its comb line
			if (
				lines.some(
					l =>
						l.comb &&
						l.startBin - 1 < run.endBin &&
						l.endBin + 1 > run.startBin,
				)
			)
				continue
			spurs.push({
				startHz: this.rfLow(ep, run.startBin),
				endHz: this.rfLow(ep, run.endBin),
				origin: "baseband",
			})
		}
		const horizon = this.lastActivityEnd - (ACTIVITY_HOLD_MS * this.fs) / 1000
		const active = new Uint8Array(n)
		for (let i = 0; i < n; i++)
			active[i] =
				(this.lastActive[i] ?? Number.NEGATIVE_INFINITY) >= horizon ? 1 : 0
		return {
			...base,
			epoch: ep.epoch,
			centreHz: ep.centreHz,
			usable: {
				startHz: this.rfLow(ep, this.edgeBins),
				endHz: this.rfLow(ep, n - this.edgeBins + 1),
			},
			spurs,
			images: this.imageTracks.map(t => ({
				centreHz: t.centreHz,
				obwHz: t.obwHz,
				partnerHz: 2 * ep.centreHz - t.centreHz,
			})),
			activity: runsOf(active).map(r => ({
				startHz: this.rfLow(ep, r.startBin),
				endHz: this.rfLow(ep, r.endBin),
			})),
		}
	}

	// ---- inputs ----

	private onBytes(startSample: number, bytes: Uint8Array): void {
		const samples = Math.floor(bytes.length / this.bytesPerSample)
		this.observedSamples += samples
		if (this.ep) {
			this.frames.push(startSample, bytes)
			this.drain()
			this.checkMarkerTimeout(startSample + samples)
			const run = this.frames.activeCounterRun
			if (run && run.samples > STUCK_TEST_MODE_S * this.fs) this.stuck = true
		}
		this.maybeStats()
	}

	private onGap(startSample: number, samples: number): void {
		this.observedSamples += samples
		this.gapSamples += samples
		this.frames.gap(startSample, samples)
		this.gaps.push({ start: startSample, end: startSample + samples })
		if (samples >= this.hangSamples) {
			this.emit(this.tracker.closeAll("gap"))
			this.emit(this.wideband.closeAll("gap"))
		}
		this.drain()
		// Blocks finished above still belong to the run. Anything after the hole does not.
		this.prevPersistent = []
		this.alarmStrength.clear()
		this.interruptGate()
		this.checkMarkerTimeout(startSample + samples)
		this.maybeStats()
	}

	private onPending(p: PendingEpoch): void {
		this.checkRate(p.sampleRateHz)
		this.discardBlock()
		const staleRef =
			this.ep && p.centreChanged ? Uint8Array.from(this.lastTrackBins) : null
		const absKey = this.absKey(p.gainKey)
		const staleLines =
			staleRef && this.ep ? this.lineCandidates(this.ep.absKey) : null
		this.lastTrackBins.fill(0)
		const epoch = p.epoch > this.epochCounter ? p.epoch : this.epochCounter + 1
		this.epochCounter = epoch
		const info = {
			stream: this.stream,
			epoch,
			centreHz: p.centreHz,
			tuningTrust: p.tuningTrust,
			...(p.verifiedFromSample !== undefined
				? { verifiedFromSample: p.verifiedFromSample }
				: {}),
		}
		this.emit(this.tracker.beginEpoch(info))
		this.emit(this.wideband.beginEpoch(info))
		this.ep = {
			epoch,
			stream: this.stream,
			centreHz: p.centreHz,
			tuningTrust: p.tuningTrust,
			absKey,
			settledStart: null,
			settleMode: p.expectMarker ? "marker" : "timer",
			staleLeft: staleRef ? this.staleBlocksFor(p) : 0,
			staleRef,
			staleLines,
		}
		this.startEpochState()
		this.resolving = p
		this.proofFloor = null
		if (!p.expectMarker && p.awaitProofFloor !== true)
			this.resolve(
				p.commandSample + p.bufferedSamples + p.settleSamples,
				"timer",
			)
	}

	/**
	 * The resolving hop's proof floor: a timer hop starts at the later of it and its timer start;
	 * a marker hop keeps it for its marker timeout (a timer start then, whose boundary is the full
	 * settle). Another epoch's floor, or one after the start, changes nothing.
	 */
	private onProofFloor(epoch: number, sample: number): void {
		const p = this.resolving
		if (!p || p.epoch !== epoch || !Number.isSafeInteger(sample)) return
		this.proofFloor = sample
		if (!p.expectMarker)
			this.resolve(
				Math.max(p.commandSample + p.bufferedSamples + p.settleSamples, sample),
				"timer",
			)
	}

	/**
	 * The resolving marker hop's slack grew (SpectrumEngine: a gap or an upstream loss since it was
	 * posted): its marker start takes the larger slack. Another epoch's, a smaller one, or one for
	 * a hop already started changes nothing.
	 */
	private onProofSlack(epoch: number, samples: number): void {
		const p = this.resolving
		if (!p || p.epoch !== epoch || !p.expectMarker) return
		if (!Number.isSafeInteger(samples) || samples <= (p.proofSlackSamples ?? 0))
			return
		this.resolving = { ...p, proofSlackSamples: samples }
	}

	/**
	 * Receiver-line candidates of the pre-retune key `key` alive now: SpurMap's candidate bins and
	 * the comb lines' core bins, verified or not, and a non-comb provisional line's core bins only
	 * while its 12.5 kHz slot level in the last measured block is under SPUR_MAX_LEVEL_DB (the
	 * channel gate's 6 dB pass level, SpurMap.quiet). No line overlapping a signal the scanner
	 * confirmed real (realMask) counts. Each line is widened by ±1 bin of Hann skirt (the footprint
	 * withoutLines drops once a line masks); only that footprint is exempt, never bins beside it.
	 * A candidate sits at the same baseband bins under every centre, so seeing it again after a
	 * retune says nothing about stale samples. A real carrier parked ≥ 30 s is a provisional line
	 * too, but one at the gate's pass level is no exemption: its old-centre samples stay stale.
	 * The old key alone: the pre-retune track bins were seen under it, whatever gain comes next.
	 */
	private lineCandidates(key: string): Uint8Array {
		const n = this.n
		const core = new Uint8Array(n)
		this.spurs.candidates(key, core)
		for (const l of this.provisional.lines(key)) {
			if (!l.comb && !this.spurs.quiet(l.startBin, l.endBin)) continue
			core.fill(1, Math.max(0, l.startBin), Math.min(n, l.endBin))
		}
		const out = new Uint8Array(n)
		for (let i = 0; i < n; ) {
			if (core[i] !== 1) {
				i++
				continue
			}
			let j = i
			while (j < n && core[j] === 1) j++
			// one run of line bins and its ±1-bin skirt; dropped whole when a bin is on a real signal
			if (!this.realMask.subarray(i, j).includes(1))
				out.fill(1, Math.max(0, i - 1), Math.min(n, j + 1))
			i = j
		}
		return out
	}

	/** WG9 req 3.4: a non-scanner retune caps the stale discard at its own `staleMaxMs`. */
	private staleBlocksFor(p: PendingEpoch): number {
		if (p.staleMaxMs === undefined) return this.maxStaleBlocks
		return Math.min(this.maxStaleBlocks, Math.ceil(p.staleMaxMs / this.blockMs))
	}

	private onNewStream(
		input: Extract<PipelineInput, { kind: "new-stream" }>,
	): void {
		this.checkRate(input.sampleRateHz)
		this.discardBlock()
		this.emit(this.tracker.closeAll("gap"))
		this.emit(this.wideband.closeAll("gap"))
		this.frames = new FrameSource({
			format: this.cfg.format,
			fftSize: this.n,
			overlap: this.cfg.overlap ?? 0,
			raw: this.kernel !== null,
		})
		this.gaps = []
		this.resolving = null
		this.stream = input.stream
		this.lastTrackBins.fill(0)
		const epoch = ++this.epochCounter
		const info = {
			stream: input.stream,
			epoch,
			centreHz: input.centreHz,
			tuningTrust: input.tuningTrust,
		}
		this.emit(this.tracker.beginEpoch(info))
		this.emit(this.wideband.beginEpoch(info))
		this.ep = {
			epoch,
			stream: input.stream,
			centreHz: input.centreHz,
			tuningTrust: input.tuningTrust,
			absKey: this.absKey(input.gainKey),
			settledStart: 0,
			settleMode: "none",
			staleLeft: 0,
			staleRef: null,
			staleLines: null,
		}
		this.startEpochState()
		this.out.push({
			kind: "epoch-started",
			epoch,
			startSample: 0,
			settleMode: "none",
		})
	}

	// ---- epoch resolution ----

	private checkRate(sampleRateHz: number): void {
		if (sampleRateHz !== this.fs) {
			throw new WaveKitError(
				`spectrum pipeline built for ${this.fs} S/s cannot take ${sampleRateHz} S/s`,
				"SCANNER_PIPELINE_RATE",
			)
		}
	}

	private absKey(gainKey: string): string {
		return `${this.fs}:${gainKey}:${this.n}`
	}

	private startEpochState(): void {
		const ep = this.ep
		if (!ep) return
		this.detector.reset()
		this.shortDetector?.reset()
		this.shortOn.fill(0)
		this.resetShort()
		this.resetArtefacts()
		this.floorReady = false
		this.prevPersistent = []
		this.alarmStrength.clear()
		this.alarmWaitedBlocks = 0
		this.floor.useKey(ep.absKey)
		this.applyMasks()
		this.gateBlock = -1
		this.openGate(ep.centreHz)
	}

	private checkMarkerTimeout(atSample: number): void {
		const p = this.resolving
		if (!p) return
		const timerStart = p.commandSample + p.bufferedSamples + p.settleSamples
		if (!p.expectMarker) {
			// A hop waiting for its proof floor that data reached the timer start without one: it
			// starts there (no receipt to place; the ledger labels its blocks).
			if (p.awaitProofFloor === true && atSample >= timerStart)
				this.resolve(timerStart, "timer")
			return
		}
		if (atSample < p.commandSample + p.markerTimeoutSamples) return
		this.resolve(Math.max(timerStart, atSample, this.proofFloor ?? 0), "timer")
	}

	private resolve(
		startSample: number,
		mode: SettleMode,
		markerRunSamples?: number,
		proofSlackSamples = 0,
	): void {
		this.resolving = null
		const ep = this.ep
		if (!ep) return
		ep.settledStart = startSample
		ep.settleMode = mode
		this.discardBlock()
		this.out.push(
			markerRunSamples === undefined
				? {
						kind: "epoch-started",
						epoch: ep.epoch,
						startSample,
						settleMode: mode,
					}
				: {
						kind: "epoch-started",
						epoch: ep.epoch,
						startSample,
						settleMode: mode,
						markerRunSamples,
						proofSlackSamples,
					},
		)
	}

	private drain(): void {
		if (!this.profileOn) {
			this.frames.drain(
				f => this.onFrame(f),
				r => this.onCounterRun(r),
			)
			this.flushFrames()
			return
		}
		// U8 conversion and windowing run inside FrameSource. A chunk that
		// yields no frame still did that work; account it so chunk boundaries
		// do not bias a sampled block.
		let cursor = this.profileClock()
		this.frames.drain(
			f => {
				this.pendingWindowMs =
					this.leadWindowMs + (this.profileClock() - cursor)
				this.leadWindowMs = 0
				this.onFrame(f)
				cursor = this.profileClock()
			},
			r => this.onCounterRun(r),
		)
		// The tail (framing after the last frame) ends before the kernel flush, which charges its
		// own span to `fft` and busy: counting the flush here too would charge it twice.
		const tail = this.profileClock() - cursor
		if (tail > 0) {
			if (this.sampling) {
				this.stageWindow += tail
				this.chargeBusy(tail)
			} else this.leadWindowMs += tail
		}
		this.flushFrames()
	}

	private onCounterRun(run: { startSample: number; endSample: number }): void {
		const samples = run.endSample - run.startSample
		this.gapSamples += samples
		if (samples > STUCK_TEST_MODE_S * this.fs) this.stuck = true
		const p = this.resolving
		if (p?.expectMarker && run.startSample >= p.commandSample) {
			const slack = p.proofSlackSamples ?? 0
			this.resolve(
				run.endSample + p.pllSettleSamples + slack,
				"marker",
				samples,
				slack,
			)
			return
		}
		this.gaps.push({ start: run.startSample, end: run.endSample }) // another engine's marker
	}

	// ---- frames and blocks ----

	/**
	 * A frame's block: −1 drops the frame (no epoch, still resolving, before the settled start, or
	 * handled again under the epoch its block's finalisation raised); otherwise the block before f's
	 * is finished if f opens a new one, and f's block end is returned.
	 */
	private enterFrame(f: Frame): number {
		const ep = this.ep
		if (!ep) return -1
		if (this.resolving) {
			this.checkMarkerTimeout(f.startSample)
			if (this.resolving) return -1
		}
		const s0 = ep.settledStart
		if (s0 === null || f.startSample < s0) return -1
		// A frame belongs to the block it starts in. After a seam (or with overlap) the last frame of a block
		// may overhang into the next one (same epoch only: frames before s0 are dropped above, and nothing
		// past a command is ever pushed before it).
		const bi = Math.floor((f.startSample - s0) / this.blockSamples)
		const blockEnd = s0 + (bi + 1) * this.blockSamples
		if (bi !== this.blockIndex) {
			// on the wasm path this flushes the kernel, which can fault and fall back to JS (onFrame)
			if (this.blockFrames > 0) this.finishBlock()
			if (this.ep !== ep) {
				this.onFrame(f) // finishBlock raised an untracked-retune epoch that starts at or before f
				return -1
			}
			this.blockIndex = bi
			if (this.profileOn) this.armSample()
		}
		return blockEnd
	}

	private onFrame(f: Frame): void {
		const blockEnd = this.enterFrame(f)
		if (blockEnd < 0) return
		// Frames start on the input grid, which may be offset from the settled
		// block grid. Only consecutive hops can certify a continuous interval.
		if (!this.blockFrames) this.firstFrame = f.startSample
		else if (
			this.firstFrame !== undefined &&
			f.startSample !== this.firstFrame + this.blockFrames * this.hop
		)
			this.firstFrame = undefined
		const sample = this.profileOn && this.sampling
		const frameStart = sample ? this.profileClock() : 0
		if (this.pendingWindowMs > 0) {
			if (sample) {
				this.stageWindow += this.pendingWindowMs
				this.chargeBusy(this.pendingWindowMs)
			}
			this.pendingWindowMs = 0
		}
		const k = this.kernel
		if (k) {
			// wasm: stage the raw frame; the kernel runs the rest at the next flush (a full batch, a
			// block end, a discard or the end of this chunk), in order, before anything reads its state
			this.blockFrames++
			this.frames.copyFrame(k.staging, k.count * k.frameBytes)
			k.starts[k.count] = f.startSample
			k.count++
			// staging is the wasm path's framing: charged to `window` and busy, so stages sum to busy;
			// the flush charges itself (to `fft`), so the frame's own span ends before it
			if (sample) {
				const dt = this.profileClock() - frameStart
				if (dt > 0) {
					this.stageWindow += dt
					this.chargeBusy(dt)
				}
			}
			if (k.count === k.batchCap) this.flushFrames()
			if (f.startSample + this.hop >= blockEnd) this.finishBlock()
			return
		}
		// f was emitted raw when the kernel fell back to JS since (a fault in the flush above): convert it
		// now, so it counts as on the JS path; only the discarded block's frames are lost
		const clipped = this.frames.convertRawFrame() ?? f.clipped
		if (!sample) {
			this.fft.transform(f.re, f.im)
			this.frameAcc.fill(0)
			accumulateShiftedPower(f.re, f.im, this.frameAcc)
		} else {
			let t = this.mark(true)
			this.fft.transform(f.re, f.im)
			this.take(true, "fft", t)
			t = this.mark(true)
			this.frameAcc.fill(0)
			accumulateShiftedPower(f.re, f.im, this.frameAcc)
			this.take(true, "power", t)
		}
		this.blockClipped += clipped
		this.blockFrames++
		// § 4.9 (Task 7a): a blanked frame, or a pending one in an epoch's first block, is neither integrated,
		// short-pathed nor enveloped; the frame after it is a seam for shortFrame, so the 5 ms window restarts
		let ft = this.mark(sample)
		if (this.blanker.offer(this.frameAcc, f.startSample) === "keep") {
			for (let i = 0; i < this.n; i++)
				this.blockAcc[i] = (this.blockAcc[i] ?? 0) + (this.frameAcc[i] ?? 0)
			this.take(sample, "power", ft)
			ft = this.mark(sample)
			this.shortFrame(f.startSample)
			this.take(sample, "tracker", ft)
			if (this.tracker.openCount > 0) {
				ft = this.mark(sample)
				this.tracker.frame(this.frameAcc, this.frameScale, f.startSample)
				this.take(sample, "tracker", ft)
			}
		} else {
			this.take(sample, "power", ft)
		}
		// Frame time stops here. Finalization charges itself, including when a
		// later frame calls it after a gap (before that frame's clock starts).
		if (sample) this.chargeBusy(this.profileClock() - frameStart)
		if (f.startSample + this.hop >= blockEnd) this.finishBlock()
	}

	/**
	 * Runs the staged frames through the kernel, then replays what JS keeps per frame: the
	 * blanker's timing and pending list, and Tracker.frame's envelope step from the kernel's sums.
	 * A flush at any point gives the same state as the JS path frame by frame, so it is safe
	 * wherever JS is about to read or change frame-path state.
	 */
	private flushFrames(): void {
		const k = this.kernel
		if (!k || k.count === 0) return
		const sample = this.profileOn && this.sampling
		const t0 = sample ? this.profileClock() : 0
		const count = k.count
		const trackCount =
			this.tracker.openCount > 0
				? this.tracker.frameBins(k.trackBins, k.trackCap)
				: 0
		if (trackCount < 0) {
			this.kernelFault("tracks")
			return
		}
		if (this.shortDetector) k.mask.set(this.shortDetector.unmasked())
		const pendingBefore = this.blanker.pendingCount
		let status: number
		try {
			status = k.run({
				pendingCount: pendingBefore,
				hasRef: this.blanker.hasReference,
				shortSlot: this.shortSlot,
				shortFill: this.shortFill,
				shortNext: this.shortNext,
				floorReady: this.floorReady,
				trackCount,
			})
		} catch {
			this.kernelFault("trap")
			return
		}
		if (status !== 0) {
			this.kernelFault(FRAME_KERNEL_ERRORS[status] ?? "error")
			return
		}
		k.count = 0
		this.shortSlot = k.shortSlot
		this.shortFill = k.shortFill
		this.shortNext = k.shortNext
		this.blockClipped += k.clipped
		let pend = pendingBefore
		for (let j = 0; j < count; j++) {
			const verdict = KERNEL_VERDICTS[k.verdict[j]!] ?? "keep"
			const start = k.starts[j]!
			this.blanker.noteOffer(
				start,
				verdict,
				verdict === "pending" ? (k.pending[pend++] ?? null) : null,
			)
			if (verdict === "keep" && trackCount > 0)
				this.tracker.frameSums(k.sums, j * k.trackCap, start, this.n)
		}
		if (sample) {
			const dt = this.profileClock() - t0
			if (dt > 0) {
				this.stageFft += dt
				this.chargeBusy(dt)
			}
		}
	}

	/**
	 * A trap or a kernel error: the staged frames are lost and the kernel's state is suspect, so the
	 * open block is discarded and the short window restarts (as after a seam). A fresh instance takes
	 * over up to FRAME_KERNEL_MAX_RESTARTS times; after that this worker keeps the JS frame path,
	 * which runs on the same arrays; a frame already emitted raw when that happens (the fault came
	 * from finishing the block before it) is converted and runs on JS, so only the discarded block's
	 * frames are lost. One warn line at the first fault and one at the switch to JS.
	 */
	private kernelFault(fault: string): void {
		const k = this.kernel
		if (!k) return
		k.count = 0
		const restart = k.restarts < FRAME_KERNEL_MAX_RESTARTS && k.recreate()
		if (!restart) {
			this.kernel = null
			this.framePathReason = `kernel fault (${fault}) after ${k.restarts} restarts`
			this.frames.setRaw(false)
		}
		this.logger ??= createComponentLogger(
			createLogger({ level: "warn" }),
			"SpectrumPipeline",
		)
		if (!this.kernelFaultLogged || !restart) {
			this.logger.warn(
				{ fault, restarts: k.restarts, path: restart ? "wasm" : "js" },
				restart
					? "spectrum frame kernel fault; open block discarded, kernel restarted"
					: "spectrum frame kernel fault; open block discarded, JS frame path from now on",
			)
			this.kernelFaultLogged = true
		}
		this.discardFaultedBlock()
	}

	/** A kernel fault's reset: the open block is discarded and the short window restarts. */
	private discardFaultedBlock(): void {
		this.shortOn.fill(0)
		this.resetShort()
		this.discardBlock()
	}

	/**
	 * Short path (spec § 4.10): the same frame powers (no extra FFT) summed over a sliding T_short window
	 * that is evaluated on every frame, so a burst is integrated whole wherever it starts, across a block
	 * edge too (fixed sub-blocks would split a straddling burst and dilute each half by up to 3 dB).
	 * O(N) per frame: a ring of the last framesPerShort frame powers and a running sum. The window
	 * restarts on a seam (a frame that does not follow its predecessor) and at each epoch.
	 */
	private shortFrame(startSample: number): void {
		const d = this.shortDetector
		if (!d) return
		if (startSample !== this.shortNext) this.resetShort()
		this.shortNext = startSample + this.hop
		const w = this.framesPerShort
		const base = this.shortSlot * this.n
		for (let i = 0; i < this.n; i++) {
			const p = this.frameAcc[i] ?? 0
			this.shortAcc[i] =
				(this.shortAcc[i] ?? 0) + p - (this.shortRing[base + i] ?? 0)
			this.shortRing[base + i] = p
		}
		this.shortSlot = (this.shortSlot + 1) % w
		if (this.shortSlot === 0) this.resumShort() // exact once per window: the running sum never drifts
		if (this.shortFill < w) this.shortFill++
		if (this.shortFill < w || !this.floorReady) return
		// Detector.detect in linear power: the bracket decides; only a sum inside it (or NaN) takes a log
		const mask = d.unmasked()
		for (let i = 0; i < this.n; i++) {
			const a = this.shortAcc[i]!
			if (a > this.burstPeakAcc[i]!) this.burstPeakAcc[i] = a
			if (mask[i] !== 1) {
				this.shortOn[i] = 0
				continue
			}
			const was = this.shortOn[i] === 1
			const on =
				a > (was ? this.shortOffHi[i]! : this.shortOnHi[i]!) ||
				(!(a < (was ? this.shortOffLo[i]! : this.shortOnLo[i]!)) &&
					this.shortOnInDb(d, i, a, was))
			this.shortOn[i] = on ? 1 : 0
			// on-window frames of this block (saturating; only the comparison with burstMaxOnFrames matters)
			if (on && (this.burstCount[i] ?? 0) < 255)
				this.burstCount[i] = (this.burstCount[i] ?? 0) + 1
		}
	}

	/** Detector.detect's comparison for one bin, on the Float32 dB value `powerToDb` would store. */
	private shortOnInDb(
		d: Detector,
		i: number,
		a: number,
		was: boolean,
	): boolean {
		const p = Math.fround(binPowerDb(a, this.shortScale))
		const t = this.floorDb[i]! + d.kFor(i)
		return was ? p >= t - this.cfg.hysteresisDb : p > t
	}

	/** Brackets this block's short thresholds once (fft.ts dbThresholdBracket), after the floor moves. */
	private setShortThresholds(): void {
		const d = this.shortDetector
		if (!d) return
		const h = this.cfg.hysteresisDb
		for (let i = 0; i < this.n; i++) {
			const t = this.floorDb[i]! + d.kFor(i)
			dbThresholdBracket(t, this.shortScale, this.shortOnLo, this.shortOnHi, i)
			dbThresholdBracket(
				t - h,
				this.shortScale,
				this.shortOffLo,
				this.shortOffHi,
				i,
			)
		}
	}

	private resetShort(): void {
		this.shortRing.fill(0)
		this.shortAcc.fill(0)
		this.shortSlot = 0
		this.shortFill = 0
	}

	private resumShort(): void {
		this.shortAcc.fill(0)
		for (let s = 0; s < this.framesPerShort; s++) {
			const base = s * this.n
			for (let i = 0; i < this.n; i++)
				this.shortAcc[i] =
					(this.shortAcc[i] ?? 0) + (this.shortRing[base + i] ?? 0)
		}
	}

	private resetBlock(): void {
		this.blockAcc.fill(0)
		this.blockFrames = 0
		this.blockClipped = 0
		this.burstCount.fill(0) // the sliding window (shortAcc, shortRing) spans blocks and is not reset here
		this.burstPeakAcc.fill(0)
		this.blanker.dropBlock()
	}

	private discardBlock(): void {
		this.flushFrames()
		if (this.sampling) this.closeSample()
		this.resetBlock()
		this.blockIndex = -1
		this.noiseEdgeBlock = -1
	}

	/** Block finalization is timed once on every path, then offered to the worker as wire. */
	private finishBlock(): void {
		this.flushFrames()
		const sample = this.sampling
		const t0 = sample ? this.profileClock() : 0
		this.finishBlockWork()
		if (!sample) return
		this.wirePending = true
		this.chargeBusy(this.profileClock() - t0)
	}

	private finishBlockWork(): void {
		const ep = this.ep
		const s0 = ep?.settledStart
		const frames = this.blockFrames
		if (!ep || s0 === null || s0 === undefined || frames === 0) {
			this.resetBlock()
			if (this.sampling) this.closeSample()
			return
		}
		const sample = this.sampling
		const blockStart = s0 + this.blockIndex * this.blockSamples
		const blockEnd = blockStart + this.blockSamples
		this.blocksSeen++
		for (const [id, t] of this.trackInfo) {
			if (t.closedBlock !== null && t.closedBlock < this.blocksSeen - 1)
				this.trackInfo.delete(id)
		}
		const gap =
			frames < this.expectedFrames ||
			this.gaps.some(g => g.start < blockEnd && g.end > blockStart)
		const overload =
			this.blockClipped / (frames * this.n) > this.cfg.clipFraction
		const blanking = this.blanker.endBlock(this.blockAcc) // § 4.9: blanked frames are not integrated
		let t = this.mark(sample)
		powerToDb(this.blockAcc, blanking.integrated, this.powerDb)
		this.take(sample, "power", t)
		const integrated = blanking.integrated
		if (this.planActive) {
			const tCopy = this.mark(sample)
			this.gatePower.set(this.blockAcc)
			this.take(sample, "gate", tCopy)
		}
		this.burstCountDone.set(this.burstCount)
		for (let i = 0; i < this.n; i++)
			this.burstPeakDone[i] = binPowerDb(this.burstPeakAcc[i]!, this.shortScale) // max commutes with the monotone dB map
		this.resetBlock()
		this.gaps = this.gaps.filter(g => g.end > blockEnd)

		t = this.mark(sample)
		// Slot levels against the key's last per-bin floor: a line at the gate's pass level is no spur.
		this.spurs.measure(
			this.powerDb,
			this.floorKey === ep.absKey ? this.floorDb : null,
			this.binHz,
		)
		this.spurBins.fill(0)
		const suspended = this.spurs.mask(ep.absKey, this.spurBins, this.realMask)
		this.extra.set(this.exclusionMask)
		for (let i = 0; i < this.n; i++)
			if (this.spurBins[i] === 1) this.extra[i] = 1
		const masks = {
			dcGuardBins: this.dcBins,
			edgeBins: this.edgeBins,
			extra: this.extra,
		}
		this.detector.setMasks(masks)
		this.shortDetector?.setMasks(masks)
		const unmasked = this.detector.unmasked()
		const blockFloor = this.floor.blockFloor(this.powerDb, unmasked)
		const effective = this.floor.effectiveFloor(blockFloor, ep.absKey)
		this.floor.perBinFloor(this.floorDb, effective)
		this.setShortThresholds()
		this.floorReady = true
		this.floorKey = ep.absKey
		this.take(sample, "floor", t)
		// recordNoiseEdges assumes adjacent blocks: after a skipped, stale, gap, overload or excluded block, start afresh
		if (this.blockIndex !== this.noiseEdgeBlock + 1) this.detector.reset()
		t = this.mark(sample)
		this.detector.detect(this.powerDb, this.floorDb, this.on)
		const k = this.detector.kFor(this.n / 2)
		this.take(sample, "detector", t)
		const floorOccupied = this.floor.occupied(blockFloor, k, ep.absKey)
		const segOpts: SegmentOptions = {
			gapBins: this.gapBins,
			usableStartBin: this.edgeBins,
			usableEndBin: this.n - this.edgeBins + 1,
			edgeStartBin: this.flagEdgeBins,
			edgeEndBin: this.n - this.flagEdgeBins + 1,
			exclusionEdges: this.exclusionEdges,
			rasterBinEdges: this.rasterEdges,
			dipSplit: { smoothBins: this.dipSmoothBins },
			channelEdges: this.channelEdges,
			sideband: {
				db: SIDEBAND_DB,
				reachBins: Math.floor(FAR_SKIRT_REACH_HZ / this.binHz),
			},
			channel: { minPeakBins: 0, perBin: this.channelPeakBins },
			skirtDb: SKIRT_DB,
			inWindow: this.masks.inWindow,
			farSkirt: {
				reachBins: Math.floor(FAR_SKIRT_REACH_HZ / this.binHz),
				minDb: FAR_SKIRT_DB,
				dcBin: this.n / 2,
			},
		}
		t = this.mark(sample)
		const segs = this.withoutLines(
			ep,
			segment(this.on, this.powerDb, this.floorDb, segOpts),
			suspended,
		)
		this.take(sample, "tracker", t)

		if (ep.staleLeft > 0) {
			if (this.isStale(segs, ep)) {
				ep.staleLeft--
				this.staleAfterSettle++
				this.detector.reset()
				this.shortDetector?.reset()
				this.shortOn.fill(0)
				// the sliding short window spans blocks and frames stay contiguous through a stale discard: restart it,
				// or the first accepted block opens a burst ghost at the previous hop's emitters (spec § 4.6)
				this.resetShort()
				this.prevPersistent = []
				this.alarmStrength.clear()
				this.out.push({ kind: "stale-discard", epoch: ep.epoch, blocks: 1 })
				this.interruptGate()
				if (sample) this.closeSample()
				return
			}
			ep.staleLeft = 0
			ep.staleRef = null
			ep.staleLines = null
		}

		if (gap || overload || blanking.excluded) {
			this.prevPersistent = []
			this.alarmStrength.clear()
		}
		const segRanges = segs.map(s => this.segmentRf(s, ep))
		let holdPersistent = false
		if (
			!gap &&
			!overload &&
			!blanking.excluded &&
			this.prevPersistent.length > 0
		) {
			const alarm = untrackedRetuneAlarm(this.prevPersistent, segRanges, {
				toleranceHz: this.binHz,
				visible: hz => this.visibleRf(hz, ep),
			})
			if (!alarm) this.alarmWaitedBlocks = 0
			else {
				let suspected = this.classify(ep, segRanges, alarm.deltaHz)
				if (suspected === "pending") {
					this.alarmWaitedBlocks++
					if (this.alarmWaitedBlocks > this.alarmWaitBlocks)
						suspected = "external-control"
				}
				if (suspected !== "pending") this.alarmWaitedBlocks = 0
				if (suspected === "pending") {
					// WG10 R1 M2: wait for the strong track's close (positive end evidence); the old
					// features stay the reference so the next block is judged against them.
					holdPersistent = true
				} else if (suspected === "signal-change") {
					// No new epoch: the ended transmission's features leave the persistent set
					// (held through this block so its trailing edge does not fire again).
					holdPersistent = true
					const gone = new Set(
						vanishedFeatures(this.prevPersistent, segRanges, {
							toleranceHz: this.binHz,
							visible: hz => this.visibleRf(hz, ep),
						}),
					)
					this.prevPersistent = this.prevPersistent.filter(f => !gone.has(f))
					this.out.push({
						kind: "untracked-retune",
						epoch: ep.epoch,
						startSample: blockEnd,
						referenceStartSample: this.prevPersistentStart,
						stream: ep.stream,
						deltaHz: null,
						suspected,
						newEpoch: false,
					})
				} else {
					// WG10 R1 M1: a suspected byte slip is only a label. A dense-band retune can look
					// mirrored, and an automatic one-byte re-align on an aligned stream would swap
					// I/Q for good: every alarm but signal-change is the frozen untracked epoch.
					this.startUntrackedEpoch(
						ep,
						blockEnd,
						alarm.deltaHz,
						suspected,
						this.prevPersistentStart,
					)
					if (sample) this.closeSample()
					return
				}
			}
		}

		const learn = !gap && !overload
		if (learn && !blanking.excluded) {
			for (let i = 0; i < this.n; i++)
				this.learnMask[i] = unmasked[i] === 1 && this.on[i] !== 1 ? 1 : 0
			t = this.mark(sample)
			this.floor.update(
				this.powerDb,
				this.learnMask,
				segs.length === 0,
				ep.absKey,
			)
			this.take(sample, "floor", t)
			// A bin the spur mask hid is re-tested against the detector's held threshold, so a
			// masked line is still seen (or missed) under every centre.
			const h = this.cfg.hysteresisDb
			for (let i = 0; i < this.n; i++) {
				let lineOn = 0
				if (this.baseUsable[i] === 1) {
					if (unmasked[i] === 1) lineOn = this.on[i] ?? 0
					else if (this.spurBins[i] === 1) {
						const held = (this.floorDb[i] ?? 0) + this.detector.kFor(i) - h
						lineOn = (this.powerDb[i] ?? -Infinity) >= held ? 1 : 0
					}
				}
				this.lineOn[i] = lineOn
			}
			this.spurs.observe(
				ep.absKey,
				{ epoch: ep.epoch, centreHz: ep.centreHz, binHz: this.binHz },
				this.on,
				this.blockMs,
				{ on: this.lineOn, observable: this.baseUsable },
			)
			this.observeLines(ep)
		}
		t = this.mark(sample)
		const { trackSegs, burstSet } = this.mergeBursts(segs, segOpts)
		const block: TrackerBlock = {
			endSample: blockEnd,
			powerDb: burstSet.size > 0 ? this.mergedPower(burstSet) : this.powerDb,
			floorDb: this.floorDb,
			blockFloorDb: effective,
			thresholdDb: k,
			gap,
			overload,
			burstSegments: burstSet,
			mergeRules: segOpts,
			// Pairing reads the channel plan's reach; without a plan the tracker skips it.
			...(this.planActive ? { pairReachBins: this.pairReachBins } : {}),
		}
		const gateFrom = this.out.length
		this.emit(this.tracker.flagSpurs(this.lineMask))
		this.noteActivity(trackSegs, blockEnd)
		// A gap, a skip or an exclusion resets in-progress runs before the
		// tracker counts a miss as an off block. Passed state stays.
		const holdGate = gap || blanking.excluded
		this.prepareGate(holdGate)
		this.emitWithImages(this.tracker.block(trackSegs, block), ep)
		this.emit(
			this.wideband.block(floorOccupied ? [this.widebandSegment()] : [], {
				...block,
				powerDb: this.powerDb,
			}),
		)
		this.take(sample, "tracker", t)
		this.applyChannelGate(
			blockEnd,
			integrated,
			gateFrom,
			// Overload still measures. A clipped block is the emission (a 7 dB
			// NFM in U8 clips) and must be able to pass. A gap or an excluded
			// block is not a measurement, so it cannot continue a run.
			holdGate,
		)
		this.tracker.trackBinsMask(this.lastTrackBins, 1)
		if (!gap && !overload && !blanking.excluded) {
			// Qualification follows every valid block, even while classification holds
			// the old reference scene. A returning feature must earn a fresh window.
			const currentPersistent = this.persistentFeatures(trackSegs, ep)
			if (!holdPersistent) {
				this.prevPersistent = currentPersistent
				this.prevPersistentStart = blockStart
			}
		}
		if (learn) {
			this.tracker.trackBinsMask(this.joined, 2)
			let usable = 0
			for (let i = 0; i < this.n; i++) usable += unmasked[i] ?? 0
			if (!blanking.excluded) {
				t = this.mark(sample)
				this.detector.recordNoiseEdges(
					this.on,
					this.joined,
					this.blockMs / 60_000,
					(usable * this.binHz) / 1e6,
				)
				this.take(sample, "detector", t)
				this.noiseEdgeBlock = this.blockIndex
			}
			this.settledSamples += this.blockSamples
		}
		if (overload) this.overloadedBlocks++
		this.lastFloorDbfs = effective
		if (this.feed) {
			t = this.mark(sample)
			const summary = this.summary(
				ep,
				blockEnd,
				effective,
				k,
				trackSegs,
				floorOccupied,
				overload,
				burstSet,
			)
			this.take(sample, "wire", t)
			this.out.push({
				kind: "block-summary",
				summary,
				...(gap || this.firstFrame === undefined
					? {}
					: { analysedFrom: this.firstFrame, blockStart }),
			})
		}
		if (sample) this.closeSample()
	}

	/**
	 * Spec § 4.10: short-path segments that were on for ≤ BURST_MAX_ON_MS (≤ burstMaxOnFrames on-window
	 * frames in the block) and are either unseen by the long path or ≥ BURST_DILUTION_DB stronger than its
	 * peak replace the overlapping long segments and are marked as bursts; everything else stays with the long path.
	 * A short-path segment wholly on this block's spur lines is dropped as `withoutLines` drops a long one
	 * (§ 4.9): the short detector masks a line's own bins but not the ±1 bin of skirt `lineMask` adds, so
	 * a voice's wandering skirt spills a one-block piece onto that skirt bin, which would open a track of
	 * its own that `flagSpurs` then flags.
	 */
	private mergeBursts(
		segs: Segment[],
		segOpts: SegmentOptions,
	): { trackSegs: Segment[]; burstSet: Set<Segment> } {
		const burstSet = new Set<Segment>()
		if (!this.shortDetector) return { trackSegs: segs, burstSet }
		for (let i = 0; i < this.n; i++)
			this.burstOn[i] = (this.burstCountDone[i] ?? 0) > 0 ? 1 : 0
		const candidates = segment(
			this.burstOn,
			this.burstPeakDone,
			this.floorDb,
			segOpts,
		)
		if (candidates.length === 0) return { trackSegs: segs, burstSet }
		const replaced = new Set<Segment>()
		for (const b of candidates) {
			let onFrames = 0
			for (let i = b.startBin; i < b.endBin; i++)
				onFrames = Math.max(onFrames, this.burstCountDone[i] ?? 0)
			if (onFrames > this.burstMaxOnFrames || this.onLines(b)) continue
			const overlapping = segs.filter(
				s => s.startBin < b.endBin && s.endBin > b.startBin,
			)
			const longPeak = overlapping.reduce(
				(m, s) => Math.max(m, s.peakDb),
				-Infinity,
			)
			if (longPeak > b.peakDb - BURST_DILUTION_DB) continue
			for (const s of overlapping) replaced.add(s)
			burstSet.add(b)
		}
		if (burstSet.size === 0) return { trackSegs: segs, burstSet }
		const trackSegs = [...segs.filter(s => !replaced.has(s)), ...burstSet].sort(
			(a, b) => a.startBin - b.startBin,
		)
		return { trackSegs, burstSet }
	}

	/** Block PSD for the tracker: long-path power, with the short-path max-hold over burst segments. */
	private mergedPower(burstSet: ReadonlySet<Segment>): Float32Array {
		this.mergedDb.set(this.powerDb)
		for (const b of burstSet) {
			for (
				let i = Math.max(0, b.startBin - SPEC_PAD_BINS);
				i < Math.min(this.n, b.endBin + SPEC_PAD_BINS);
				i++
			) {
				this.mergedDb[i] = this.burstPeakDone[i] ?? NO_FLOOR_DBFS
			}
		}
		return this.mergedDb
	}

	/**
	 * Spec §4.6: a segment at the baseband bins of a pre-epoch track that no known emitter explains.
	 * Bins of a receiver-line candidate alive at the retune (staleLines) are no such evidence: the
	 * line is under every centre, so an unverified comb or a weak line never discards a block,
	 * while a segment reaching old track bins off the lines' ±1-bin footprint (a real emitter), or
	 * on a provisional line at the gate's pass level (a parked carrier), still does.
	 */
	private isStale(segs: Segment[], ep: EpochState): boolean {
		const ref = ep.staleRef
		if (!ref) return false
		const lines = ep.staleLines
		for (const s of segs) {
			let overlaps = false
			for (let i = s.startBin; i < s.endBin && !overlaps; i++)
				overlaps = ref[i] === 1 && (lines === null || lines[i] !== 1)
			if (!overlaps) continue
			const rf = ep.centreHz + (s.centroidBin - this.n / 2) * this.binHz
			const explained = this.knownRf.some(
				k => Math.abs(k.rfHz - rf) <= Math.max(2 * this.binHz, k.obwHz / 2),
			)
			if (!explained) return true
		}
		return false
	}

	private segmentRf(s: Segment, ep: EpochState): SegmentRange {
		const rf = (bin: number): number =>
			ep.centreHz + (bin - this.n / 2) * this.binHz
		return {
			startHz: rf(s.startBin - 0.5),
			endHz: rf(s.endBin - 0.5),
			centreHz: rf(s.centroidBin),
		}
	}

	/**
	 * Inside the usable span, not masked (DC, exclusions, baseband spurs) and not on this block's spur lines:
	 * withoutLines drops provisional lines from the segments without masking them in the detector.
	 */
	private visibleRf(hz: number, ep: EpochState): boolean {
		const bin = Math.round((hz - ep.centreHz) / this.binHz + this.n / 2)
		if (bin < this.edgeBins || bin > this.n - this.edgeBins) return false
		return this.detector.unmasked()[bin] === 1 && this.lineMask[bin] !== 1
	}

	/** WG10 req 2.9: remembers each track's start and best SNR; closes age out after two blocks. */
	private noteTrack(t: TrackSnapshot, closed: boolean): void {
		const prev = this.trackInfo.get(t.trackId)
		this.trackInfo.set(t.trackId, {
			centreHz: t.centreHz,
			obwHz: t.obwHz,
			startSample: t.startSample,
			maxSnrDb: Math.max(prev?.maxSnrDb ?? -Infinity, t.maxBlockSnrDb),
			closedBlock: closed ? this.blocksSeen : null,
		})
	}

	/**
	 * WG10 req 2.9: classify a fired alarm. A vanished feature "ended" when it is a strong track
	 * that closed (WG10 R1 M2: an open track is no end evidence) or a track born within
	 * ALARM_CO_BIRTH_S of one (its images and intermodulation lines). Features without a track
	 * (RF carriers) never count. `pending`: signal-change once the open strong tracks near the
	 * vanished features close; the caller waits (bounded) for that close.
	 */
	private classify(
		ep: EpochState,
		segRanges: SegmentRange[],
		deltaHz: number | null,
	): AlarmSuspect | "pending" {
		const tol = this.binHz
		const visible = (hz: number): boolean => this.visibleRf(hz, ep)
		const vanished = vanishedFeatures(this.prevPersistent, segRanges, {
			toleranceHz: tol,
			visible,
		})
		const near = (f: PersistentFeature) =>
			[...this.trackInfo.values()].filter(
				t => Math.abs(t.centreHz - f.rfHz) <= Math.max(tol, t.obwHz / 2),
			)
		const tracks = [...this.trackInfo.values()]
		const closed = tracks.filter(
			t => t.maxSnrDb >= ALARM_STRONG_SNR_DB && t.closedBlock !== null,
		)
		const open = tracks.filter(
			t =>
				t.maxSnrDb >= ALARM_STRONG_SNR_DB &&
				t.closedBlock === null &&
				vanished.some(f => near(f).includes(t)),
		)
		const coBirth = ALARM_CO_BIRTH_S * this.fs
		// Co-birth is measured from the strong track's own start. A closed strong track always
		// credits its co-born tracks; an open one (only for `pending`) never when it was born in
		// the epoch's first ALARM_CO_BIRTH_S (everything opens then).
		const startup = (ep.settledStart ?? 0) + coBirth
		const credits = (s: (typeof tracks)[number]): boolean =>
			s.closedBlock !== null || s.startSample > startup
		const judge = (strong: typeof tracks): AlarmSuspect =>
			classifyAlarm({
				features: this.prevPersistent,
				segments: segRanges,
				centreHz: ep.centreHz,
				toleranceHz: tol,
				visible,
				deltaHz,
				ended: f =>
					near(f).some(
						t =>
							strong.includes(t) ||
							strong.some(
								s =>
									credits(s) &&
									t.startSample >= s.startSample - coBirth &&
									t.startSample <= s.startSample + coBirth,
							),
					),
			})
		const now = judge(closed)
		if (now !== "external-control" || open.length === 0) return now
		return judge([...closed, ...open]) === "signal-change" ? "pending" : now
	}

	/** Minimum margin over a full second of consecutive present, strong blocks. */
	private persistentFeatures(
		segs: Segment[],
		ep: EpochState,
	): PersistentFeature[] {
		const candidates = this.tracker.longLived(0)
		for (const c of this.spurs.rfCarriers()) {
			if (!this.visibleRf(c.rfHz, ep)) continue
			const bin = (c.rfHz - ep.centreHz) / this.binHz + this.n / 2
			const segment = segs.find(s => bin >= s.startBin && bin < s.endBin)
			if (!segment) continue
			if (
				candidates.some(
					f =>
						f.ageSamples >= PERSISTENT_TRACK_S * this.fs &&
						Math.abs(f.rfHz - c.rfHz) <= this.binHz,
				)
			)
				continue
			candidates.push({
				trackId: `rf:${c.rfHz}`,
				rfHz: c.rfHz,
				widthHz: c.widthBins * this.binHz,
				startBin: segment.startBin,
				endBin: segment.endBin,
				ageSamples: Infinity,
			})
		}
		const present = new Set<string>()
		const out: PersistentFeature[] = []
		for (const f of candidates) {
			present.add(f.trackId)
			let marginDb = -Infinity
			for (let bin = f.startBin; bin < f.endBin; bin++) {
				if (this.detector.unmasked()[bin] !== 1 || this.lineMask[bin] === 1)
					continue
				marginDb = Math.max(
					marginDb,
					(this.powerDb[bin] ?? -Infinity) -
						(this.floorDb[bin] ?? Infinity) -
						this.detector.kFor(bin),
				)
			}
			// A consecutive threshold run is equivalent to requiring the window minimum
			// to meet the margin, without storing or rescanning a ring of measurements.
			const blocks =
				marginDb >= ALARM_FEATURE_MARGIN_DB
					? Math.min(
							(this.alarmStrength.get(f.trackId) ?? 0) + 1,
							Math.ceil(ALARM_FEATURE_WINDOW_MS / this.blockMs),
						)
					: 0
			this.alarmStrength.set(f.trackId, blocks)
			if (
				blocks * this.blockMs >= ALARM_FEATURE_WINDOW_MS &&
				f.ageSamples >= PERSISTENT_TRACK_S * this.fs
			)
				out.push({
					rfHz: f.rfHz,
					widthHz: f.widthHz,
					marginDb: ALARM_FEATURE_MARGIN_DB,
				})
		}
		for (const key of this.alarmStrength.keys())
			if (!present.has(key)) this.alarmStrength.delete(key)
		return out
	}

	/**
	 * Spec § 4.7: the scene moved without a command we saw. Close tracks ("retune"), start an
	 * unverified epoch at the end of the alarm block with the caps centre unchanged (Δ is reported,
	 * not applied), and announce it. Persistent features re-arm only after new 10 s tracks.
	 */
	private startUntrackedEpoch(
		ep: EpochState,
		startSample: number,
		deltaHz: number | null,
		suspected: AlarmSuspect,
		referenceStartSample: number,
	): void {
		const epoch = ++this.epochCounter
		const info = {
			stream: ep.stream,
			epoch,
			centreHz: ep.centreHz,
			tuningTrust: "unverified" as const,
		}
		this.emit(this.tracker.beginEpoch(info))
		this.emit(this.wideband.beginEpoch(info))
		this.ep = {
			...ep,
			epoch,
			tuningTrust: "unverified",
			settledStart: startSample,
			settleMode: "none",
			staleLeft: 0,
			staleRef: null,
			staleLines: null,
		}
		this.blockIndex = -1
		this.noiseEdgeBlock = -1
		this.lastTrackBins.fill(0)
		this.startEpochState()
		this.out.push({
			kind: "untracked-retune",
			epoch,
			stream: ep.stream,
			startSample,
			referenceStartSample,
			deltaHz,
			suspected,
		})
		this.out.push({
			kind: "epoch-started",
			epoch,
			startSample,
			settleMode: "none",
		})
	}

	/**
	 * Spec § 4.9: drops segments that lie wholly on a spur line (baseband, provisional or comb), ±1 bin of Hann skirt.
	 * Also drops segments that only hysteresis holds on (§ 4.5): no bin over floor + k in this block.
	 */
	private withoutLines(
		ep: EpochState,
		segs: Segment[],
		spurSuspended: number,
	): Segment[] {
		this.lineScratch.set(this.spurBins)
		const suspended =
			spurSuspended +
			this.provisional.mask(
				ep.absKey,
				this.lineScratch,
				this.spurs,
				this.realMask,
			)
		if (suspended > 0) {
			this.spurSuspendedBlocks++
			if (!this.spurSuspendedLast) this.spurSuspensions++
		}
		this.spurSuspendedLast = suspended > 0
		this.lineMask.fill(0)
		for (let i = 0; i < this.n; i++) {
			if (this.lineScratch[i] === 1)
				this.lineMask.fill(1, Math.max(0, i - 1), Math.min(this.n, i + 2))
		}
		return segs.filter(s => this.crossesK(s) && !this.onLines(s))
	}

	/**
	 * Every bin of `s` lies on this block's spur lines (`lineMask`, set by `withoutLines`): the
	 * segment is only a line, or the Hann skirt of one.
	 */
	private onLines(s: Segment): boolean {
		for (let i = s.startBin; i < s.endBin; i++)
			if (this.lineMask[i] !== 1) return false
		return true
	}

	/**
	 * Hysteresis keeps an emission's bins on through a dip; it does not make an emission. Without this, the
	 * held noise bins just after an emission ends extend its track (diluting its mean PSD and OBW) or open
	 * ghost tracks that never crossed k (P4).
	 */
	private crossesK(s: Segment): boolean {
		for (let i = s.startBin; i < s.endBin; i++) {
			if (
				this.on[i] === 1 &&
				(this.powerDb[i] ?? -Infinity) >
					(this.floorDb[i] ?? 0) + this.detector.kFor(i)
			)
				return true
		}
		return false
	}

	/** Spec § 4.9 fast path: lines on ≥ 95 % for 30 s become provisional spurs; combs become baseband spurs at once. */
	private observeLines(ep: EpochState): void {
		const promoted = this.provisional.observe(
			ep.absKey,
			this.on,
			this.powerDb,
			this.detector.unmasked(),
			this.blockMs,
			this.spurs,
		)
		if (promoted.length > 0) this.spurs.promote(ep.absKey, this.binHz, promoted)
	}

	/** Bins of this block's tracked segments (after blanking and line filtering), for artefactMasks().activity. */
	private noteActivity(segs: readonly Segment[], blockEnd: number): void {
		for (const s of segs) this.lastActive.fill(blockEnd, s.startBin, s.endBin)
		this.lastActivityEnd = blockEnd
	}

	/** Epoch start: the blanker's reference, the activity and the image list describe the old window. */
	private resetArtefacts(): void {
		this.blanker.reset()
		this.lastActive.fill(Number.NEGATIVE_INFINITY)
		this.imageTracks = []
	}

	private rfiStats(): PipelineStats["broadbandRfi"] {
		const r = this.blanker.rfi()
		return r.active && r.periodMs !== null ? { periodMs: r.periodMs } : null
	}

	private widebandSegment(): Segment {
		const start = this.edgeBins
		const end = this.n - this.edgeBins + 1
		let peakBin = start
		let peakDb = -Infinity
		for (let i = start; i < end; i++) {
			const p = this.powerDb[i] ?? -Infinity
			if (p > peakDb) {
				peakDb = p
				peakBin = i
			}
		}
		return {
			startBin: start,
			endBin: end,
			peakBin,
			peakDb,
			centroidBin: this.n / 2,
			flags: { truncated: false, skirt: false, edge: true },
		}
	}

	private emit(events: PipelineEvent[]): void {
		const ep = this.ep
		for (const e of events) {
			if (
				ep &&
				(e.kind === "track-open" ||
					e.kind === "track-update" ||
					e.kind === "track-close")
			) {
				const t = e.track
				const bin = Math.round(
					(t.centreHz - ep.centreHz) / this.binHz + this.n / 2,
				)
				t.thresholdDb = t.flags.burst
					? this.shortK
					: this.detector.kFor(Math.min(this.n - 1, Math.max(0, bin)))
				if (Math.abs(t.centreHz - ep.centreHz) - t.obwHz / 2 < this.dcGuardHz)
					t.flags.obwBiased = true
				this.noteTrack(t, e.kind === "track-close")
				if (e.kind === "track-close" && t.blocks >= 2) {
					this.knownRf.push({ rfHz: t.centreHz, obwHz: t.obwHz })
					if (this.knownRf.length > KNOWN_RF_MAX) this.knownRf.shift()
				}
			}
			this.out.push(e)
		}
	}

	/**
	 * Spec § 4.9: flag IQ images among the open tracks in the block where both are open, so every
	 * snapshot of an image carries `iqImage` (events of this block are patched; tracks flagged now
	 * that emitted nothing this block get an immediate track-update).
	 */
	private emitWithImages(events: PipelineEvent[], ep: EpochState): void {
		const candidates = this.tracker.openCandidates()
		const images = flagIqImages(candidates, ep.centreHz, {
			rbwHz: this.binHz,
			toleranceHz: IMAGE_TOLERANCE_HZ,
			minRejectionDb: IMAGE_MIN_REJECTION_DB,
			maxRejectionDb: IMAGE_MAX_REJECTION_DB,
			dcGuardHz: this.dcGuardHz,
		})
		this.imageTracks = candidates
			.filter(c => images.has(c.trackId))
			.map(c => ({ centreHz: c.centreHz, obwHz: c.obwHz })) // § 4.9 artefact masks (Task 7a)
		if (images.size === 0) {
			this.emit(events)
			return
		}
		const raised = this.tracker.raiseFlag(images, "iqImage")
		const reported = new Set<string>()
		for (const e of events) {
			if (
				e.kind !== "track-open" &&
				e.kind !== "track-update" &&
				e.kind !== "track-close"
			)
				continue
			if (images.has(e.track.trackId)) e.track.flags.iqImage = true
			reported.add(e.track.trackId)
		}
		this.emit(events)
		for (const id of raised) {
			if (reported.has(id)) continue
			const track = this.tracker.snapshotOf(id)
			if (track) this.emit([{ kind: "track-update", track }])
		}
	}

	// ---- masks, summaries, stats ----

	/** Pinned detector k minus the table k. null keeps adaptive kCh. */
	private pinnedOffsetDb(): number | null {
		if (this.cfg.thresholdDb === null) return null
		return this.cfg.thresholdDb - defaultK(this.binHz, this.cfg.integrationMs)
	}

	private openGate(centreHz: number): void {
		if (this.gate) {
			this.gate.recentre(centreHz)
			this.gate.setPinnedOffsetDb(this.pinnedOffsetDb())
			this.pushFaTargets()
			return
		}
		const gate = createChannelGate(
			this.gateNow
				? {
						binHz: this.binHz,
						blockMs: this.blockMs,
						centreHz,
						bins: this.n,
						now: this.gateNow,
					}
				: {
						binHz: this.binHz,
						blockMs: this.blockMs,
						centreHz,
						bins: this.n,
					},
		)
		gate.setPinnedOffsetDb(this.pinnedOffsetDb())
		gate.setPlan(this.planActive ? this.channelPlan : null)
		this.gate = gate
		this.pushFaTargets()
	}

	/** CFAR targets: rounded mask keys, plus a plan entry's rangeKey on the same span. */
	private pushFaTargets(): void {
		const gate = this.gate
		if (!gate) return
		const map = new Map<string, number>()
		for (const r of this.masks.cfarRanges) {
			if (r.faTargetPerMhzMin === undefined) continue
			map.set(
				`${Math.round(r.startHz)}:${Math.round(r.endHz)}`,
				r.faTargetPerMhzMin,
			)
			const plan = this.channelPlan
			if (!plan) continue
			for (const e of plan.entries) {
				if (e.startHz === r.startHz && e.endHz === r.endHz)
					map.set(e.rangeKey, r.faTargetPerMhzMin)
			}
		}
		gate.setFaTargets(map, this.cfg.faTargetPerMhzMin)
	}

	/**
	 * Detector mask (unmasked inverted) plus spur/exclusion `extra` plus image
	 * bins. Same 1e-9 edge slack as the channel gate's bin span.
	 */
	private fillGateMask(): void {
		const mask = this.gateMask
		const unmasked = this.detector.unmasked()
		const extra = this.extra
		const n = this.n
		for (let i = 0; i < n; i++)
			mask[i] = unmasked[i] === 0 || extra[i] === 1 ? 1 : 0
		const ep = this.ep
		if (!ep) return
		const half = n / 2
		const binHz = this.binHz
		const centre = ep.centreHz
		for (const image of this.imageTracks) {
			const lo = image.centreHz - image.obwHz / 2
			const hi = image.centreHz + image.obwHz / 2
			const i0 = Math.max(0, Math.ceil((lo - centre) / binHz + half - 1e-9))
			const i1 = Math.min(n, Math.ceil((hi - centre) / binHz + half - 1e-9))
			for (let i = i0; i < i1; i++) mask[i] = 1
		}
	}

	/** Reused by `readGate`. One reading per observed track, no allocation. */
	private readonly gateScratch: ChannelGateReading = {
		state: "pending",
		channelSnrDb: Number.NEGATIVE_INFINITY,
		passedSample: null,
		runStartSample: null,
		minDurationMs: CHANNEL_GATE_MIN_DURATION_MS,
		kDb: CHANNEL_GATE_K_DB,
		marginDb: CHANNEL_GATE_MARGIN_DB,
		valid: false,
	}

	/** Bound once. `publishGate` calls it per observed track, not per block allocation. */
	private readonly readGate = (
		centreHz: number,
		obwHz: number,
	): ChannelGateReading => {
		const gate = this.gate
		return gate ? gate.gateInto(centreHz, obwHz, this.gateScratch) : IDLE_GATE
	}

	/**
	 * A gap, a skipped or stale block, an exclusion, a retune or a new epoch
	 * ends every slot run and every open track's in-progress run. A track
	 * that already passed stays passed. kCh stays. An overload block is still
	 * measured: clipping does not erase the emission.
	 */
	private interruptGate(): void {
		this.gate?.resetRuns()
		this.tracker.resetGateRuns()
		this.wideband.resetGateRuns()
		this.gateBlock = -1
	}

	/**
	 * Runs before `tracker.block`. A miss on a reset block must not be the
	 * tolerated off that completes a pass. `hold` is a gap or an exclusion.
	 */
	private prepareGate(hold: boolean): void {
		if (!this.planActive) return
		const jumped = this.blockIndex !== this.gateBlock + 1
		if (!jumped && !hold) return
		this.gate?.resetRuns()
		this.tracker.resetGateRuns()
		this.wideband.resetGateRuns()
		this.tracker.noteGateBreak()
		this.wideband.noteGateBreak()
	}

	private applyChannelGate(
		blockEnd: number,
		integrated: number,
		gateFrom: number,
		hold: boolean,
	): void {
		if (!this.planActive) return
		const gate = this.gate
		const ep = this.ep
		if (!gate || !ep) return
		const sample = this.sampling
		const t0 = this.mark(sample)
		this.gateBlock = this.blockIndex
		if (!hold) {
			this.fillGateMask()
			gate.blockLinear(
				this.gatePower,
				integrated,
				this.floorDb,
				this.gateMask,
				blockEnd,
			)
		}
		// The linear-power copy is the earlier `gate` step. This span is the
		// block measurement plus per-track geometry, run stepping and painting.
		const mainExtra = this.tracker.publishGate(
			this.readGate,
			this.out,
			gateFrom,
			!hold,
		)
		const wideExtra = this.wideband.publishGate(
			this.readGate,
			this.out,
			gateFrom,
			!hold,
		)
		if (mainExtra.length > 0) this.emit(mainExtra)
		if (wideExtra.length > 0) this.emit(wideExtra)
		this.take(sample, "gate", t0)
	}

	/**
	 * The one-channel limit follows the channel grid the gate measures (the plan entry's slot
	 * raster: 8.33 kHz on airband, 12.5 kHz on land mobile), not the coarsest raster of the
	 * window, so adjacent 8.33 kHz airband channels never join by it.
	 */
	private applyChannelPeaks(): void {
		const ep = this.ep
		const n = this.n
		if (this.channelPeakBins.length !== n)
			this.channelPeakBins = new Uint16Array(n)
		this.channelPeakBins.fill(0)
		if (this.pairReachBins.length !== n) this.pairReachBins = new Uint16Array(n)
		this.pairReachBins.fill(0)
		const plan = this.channelPlan
		if (!ep || !plan) return
		const binOf = (hz: number): number =>
			(hz - ep.centreHz) / this.binHz + n / 2
		const fskReach = Math.min(65_535, Math.round(FSK_PAIR_MAX_HZ / this.binHz))
		for (const e of plan.entries) {
			if (e.rasterHz !== null && e.rasterHz > 0) continue
			if (!e.burst) continue
			const first = Math.max(0, Math.ceil(binOf(e.startHz)))
			const last = Math.min(n - 1, Math.floor(binOf(e.endHz)))
			if (first <= last) this.pairReachBins.fill(fskReach, first, last + 1)
		}
		for (const e of plan.entries) {
			if (e.rasterHz === null || !(e.rasterHz > 0)) continue
			// A raster far wider than its slot only places one channel: the slot is the channel.
			const grid = e.rasterHz > 4 * e.widthHz ? e.widthHz : e.rasterHz
			const limit = Math.max(
				1,
				Math.min(
					65_535,
					Math.round((CHANNEL_PEAK_FRACTION * grid) / this.binHz),
				),
			)
			const first = Math.max(0, Math.ceil(binOf(e.startHz)))
			const last = Math.min(n - 1, Math.floor(binOf(e.endHz)))
			for (let i = first; i <= last; i++) {
				const cur = this.channelPeakBins[i]!
				if (cur === 0 || limit < cur) this.channelPeakBins[i] = limit
			}
		}
		for (let i = 0; i < n; i++)
			if (this.channelPeakBins[i]! > this.pairReachBins[i]!)
				this.pairReachBins[i] = this.channelPeakBins[i]!
	}

	private applyMasks(): void {
		const ep = this.ep
		if (!ep) return
		const n = this.n
		const c = ep.centreHz
		const binOf = (hz: number): number => (hz - c) / this.binHz + n / 2
		this.exclusionMask.fill(0)
		this.exclusionEdges = []
		for (const x of this.masks.exclusions) {
			const [first, last] = exclusionBins(x, c, this.binHz, n)
			if (first > last) continue
			this.exclusionMask.fill(1, first, last + 1)
			this.exclusionEdges.push(first, last + 1)
		}
		const lo = this.edgeBins
		const hi = n - this.edgeBins + 1
		const edges = new Set<number>()
		const half = this.fs / 2
		let coarsest = 0
		// Per range, the coarsest raster's edges bound prominence merges.
		const widest = new Map<string, number>()
		const keyOf = (r: MaskRaster): string =>
			`${r.startHz ?? ""}:${r.endHz ?? ""}`
		for (const r of this.masks.rasters)
			if (r.spacingHz > (widest.get(keyOf(r)) ?? 0))
				widest.set(keyOf(r), r.spacingHz)
		const channel = new Set<number>()
		for (const r of this.masks.rasters) {
			if (r.spacingHz <= 0) continue
			// A bounded raster cuts only inside its range.
			const from = Math.max(c - half, r.startHz ?? -Infinity)
			const to = Math.min(c + half, r.endHz ?? Infinity)
			if (!(from < to)) continue
			if (r.spacingHz > coarsest) coarsest = r.spacingHz
			const isWidest = widest.get(keyOf(r)) === r.spacingHz
			const kFirst = Math.floor((from - r.firstChannelHz) / r.spacingHz) - 1
			const kLast = Math.ceil((to - r.firstChannelHz) / r.spacingHz) + 1
			for (let k = kFirst; k <= kLast; k++) {
				const hz = r.firstChannelHz + (k + 0.5) * r.spacingHz
				if (hz < from || hz > to) continue
				const b = Math.ceil(binOf(hz))
				if (b > lo && b < hi) {
					edges.add(b)
					if (isWidest) channel.add(b)
				}
			}
		}
		this.rasterEdges = [...edges].sort((a, b) => a - b)
		this.channelEdges = [...channel].sort((a, b) => a - b)
		this.applyChannelPeaks()
		this.detector.setMasks({
			dcGuardBins: this.dcBins,
			edgeBins: this.edgeBins,
			extra: this.exclusionMask,
		})
		this.baseUsable.set(this.detector.unmasked())
		this.realMask.fill(0)
		for (const x of this.masks.realRanges ?? []) {
			const first = Math.max(0, Math.ceil(binOf(x.startHz)) - 1)
			const last = Math.min(n - 1, Math.floor(binOf(x.endHz)) + 1)
			if (first <= last) this.realMask.fill(1, first, last + 1)
		}
		this.shortDetector?.setMasks({
			dcGuardBins: this.dcBins,
			edgeBins: this.edgeBins,
			extra: this.exclusionMask,
		})
		this.detector.setCfarRanges(this.cfarRanges(c))
		this.pushFaTargets()
	}

	/** Per-range CFAR buckets over the usable span: bandplan/job ranges first, else 2 MHz RF buckets. */
	private cfarRanges(centreHz: number): CfarRange[] {
		const out: CfarRange[] = []
		for (let i = this.edgeBins; i < this.n - this.edgeBins + 1; i++) {
			const rf = centreHz + (i - this.n / 2) * this.binHz
			const r = this.masks.cfarRanges.find(x => rf >= x.startHz && rf < x.endHz)
			const bucket = Math.floor(rf / CFAR_BUCKET_HZ) * CFAR_BUCKET_HZ
			const key = r
				? `${Math.round(r.startHz)}:${Math.round(r.endHz)}`
				: `${bucket}:${bucket + CFAR_BUCKET_HZ}`
			const burst = this.masks.burstRanges.some(
				x => rf >= x.startHz && rf < x.endHz,
			)
			const faTarget = r?.faTargetPerMhzMin
			const last = out.at(-1)
			if (
				last &&
				last.key === key &&
				last.burst === burst &&
				last.endBin === i &&
				last.faTarget === faTarget
			)
				last.endBin = i + 1
			else
				out.push({
					startBin: i,
					endBin: i + 1,
					key,
					burst,
					...(faTarget !== undefined ? { faTarget } : {}),
				})
		}
		return out
	}

	/** RF of the low edge of FFT-shifted `bin` in `ep` (a bin's centre sits half a bin above it). */
	private rfLow(ep: EpochState, bin: number): number {
		return ep.centreHz + (bin - this.n / 2 - 0.5) * this.binHz
	}

	private summary(
		ep: EpochState,
		endSample: number,
		floorDbfs: number,
		k: number,
		segs: Segment[],
		floorOccupied: boolean,
		overload: boolean,
		burstSet: ReadonlySet<Segment> = new Set(),
	): BlockSummary {
		const lo = this.edgeBins
		const hi = this.n - this.edgeBins + 1
		const d = Math.max(1, Math.ceil((hi - lo) / this.cfg.spectrumBins))
		const bins: number[] = []
		for (let a = lo; a < hi; a += d) {
			let m = -Infinity
			for (let i = a; i < Math.min(hi, a + d); i++)
				m = Math.max(m, this.powerDb[i] ?? -Infinity)
			bins.push(Math.round(m * 2) / 2)
		}
		// Baseband, provisional and comb spur bins as RF ranges (display only): the mask withoutLines built for this block.
		const spurRanges: FreqRange[] = runsOf(this.lineScratch).map(r => ({
			startHz: this.rfLow(ep, r.startBin),
			endHz: this.rfLow(ep, r.endBin),
		}))
		return {
			sourceId: this.cfg.sourceId,
			stream: ep.stream,
			epoch: ep.epoch,
			endSample,
			centreHz: ep.centreHz,
			sampleRateHz: this.fs,
			binHz: d * this.binHz,
			startHz: this.rfLow(ep, lo),
			bins,
			floorDbfs,
			thresholdDb: k,
			// WG11 req 5.1: the tracker's own association of each segment in this block (no geometry).
			tracks: segs.map(s => {
				const assoc = this.frameAssociation(s)
				// Surfaced rule uses the spectrum detection config's minSurfaceBlocks (the scanner may use runtime settings).
				return blockTrackOf(
					this.rfLow(ep, s.startBin),
					this.rfLow(ep, s.endBin),
					{
						burst: burstSet.has(s),
						iqImage: this.imageTracks.some(
							t =>
								t.centreHz >= this.rfLow(ep, s.startBin) &&
								t.centreHz <= this.rfLow(ep, s.endBin),
						),
						edge: s.flags.edge,
					},
					assoc,
					this.fs,
					this.cfg.minSurfaceBlocks,
				)
			}),
			masks: { dcHz: ep.centreHz, dcGuardHz: this.dcGuardHz, spurRanges },
			floorOccupied,
			overload,
		}
	}

	/**
	 * The tracker's association of a segment with the frame `trackId`: the tracker id without
	 * this pipeline's own `${sourceId}-` prefix (ids are `${sourceId}-${ms base36}-${seq base36}`,
	 * trackIdPrefixes), cut by its known length, never by a search in the id. The rest is
	 * `<8 base36>-<seq base36>` (8 chars until 2059), ≤ FRAME_TRACK_ID_MAX_CHARS = 30 while
	 * seq < 36^21, in the frame id charset. The spectrum service rebuilds the chain's current full id as
	 * `${frame.sourceId}-${trackerId ?? trackId}` for the identity lookup.
	 */
	private frameAssociation(s: Segment): TrackAssociation | null {
		const a = this.tracker.associationOf(s)
		if (a === null) return null
		a.trackId = a.trackId.slice(this.cfg.sourceId.length + 1)
		a.trackerId = a.trackerId.slice(this.cfg.sourceId.length + 1)
		if (
			!this.warnedTrackId &&
			(!isFrameTrackId(a.trackId) || !isFrameTrackId(a.trackerId))
		)
			this.warnTrackIdBound()
		return a
	}

	/** One fixed-text warning per pipeline (unreachable by the bound above); never echoes the id. */
	private warnTrackIdBound(): void {
		this.warnedTrackId = true
		this.logger ??= createComponentLogger(
			createLogger({ level: "warn" }),
			"SpectrumPipeline",
		)
		this.logger.warn(
			"track id suffixes exceed the frame track id bound; frame track fields omitted",
		)
	}

	private maybeStats(): void {
		if (this.observedSamples < this.nextStatsAt) return
		while (this.nextStatsAt <= this.observedSamples)
			this.nextStatsAt += STATS_INTERVAL_S * this.fs
		const stats: PipelineStats = {
			sourceId: this.cfg.sourceId,
			floorDbfs: this.lastFloorDbfs,
			absoluteFloorDbfs: this.ep
				? this.floor.absoluteFloor(this.ep.absKey)
				: null,
			kByRange: this.detector.stats().map(s => ({
				range: parseKey(s.key),
				k: s.k,
				faPerMhzMin: s.faPerMhzMin,
			})),
			overloadedBlocks: this.overloadedBlocks,
			gapSamples: this.gapSamples,
			staleAfterSettle: this.staleAfterSettle,
			stuckTestMode: this.stuck,
			settledSamples: this.settledSamples,
			observedSamples: this.observedSamples,
			blankedFrames: this.blanker.blankedFrames,
			broadbandRfi: this.rfiStats(),
			spurMask: {
				suspensions: this.spurSuspensions,
				suspendedBlocks: this.spurSuspendedBlocks,
			},
		}
		this.out.push({ kind: "stats", stats })
		const run = this.frames.activeCounterRun
		this.stuck = run !== null && run.samples > STUCK_TEST_MODE_S * this.fs
	}
}
