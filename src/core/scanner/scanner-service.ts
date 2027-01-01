import {
	anchorHzOf,
	CHANNEL_ANCHOR_PROTOCOLS,
	DECODE_ANCHOR_PROTOCOLS,
	decodeAnchorKey,
} from "./store/decode-anchor.js"
import { rasterCaptureCentreHz, rasterChannelOf } from "./replay-channel.js"
import { narrowestPriors, withScannerOverlays } from "./classify/priors.js"
import { judgeAnalogResult } from "../iq-capture/analog-result.js"
import { AnalogAdmission } from "./analog-admission.js"
import { buildCoverageIndex } from "./discovery-coverage.js"
import type { CoverageIndex } from "./discovery-coverage.js"
import {
	ConsolidationEventQueue,
	applyConsolidationSlices,
	emitWhenListened,
} from "./consolidation-events.js"
import { protocolsForFrequency } from "./plan/protocols.js"
import { applyRangePatch } from "./plan/range-edits.js"
import {
	isRangeEnabled,
	type ScanRangeLive,
	type StoredRangeLive,
	type StoredScanJobSpec,
} from "./plan/range-contract.js"
import {
	ResumeActivity,
	type OperatorActivityPort,
	type ResumeStatus,
} from "./auto-resume.js"
/**
 * Composition root of the scanner (spec § 3): engines per source, the
 * arbiter, the probe pool, ambient evidence, the discovery/evidence stores
 * and persistence, job drivers, passive jobs, runtime settings, boot restore
 * and shutdown. Routes and WS (Tasks 36, 37) use only the public methods and
 * events listed in the plan. Events: "job", "progress", "activity",
 * "discovery", "status" and "identify"(ScannerIdentifyEventData, Task 35a).
 */
import { EventEmitter } from "node:events"
import { readdir } from "node:fs/promises"
import { existsSync, lstatSync } from "node:fs"
import { join } from "node:path"
import { ZodError } from "zod"
import type {
	DiscoveryCompactPage,
	RecordingContent,
	ScanJobCompact,
	TunePreemptionWaiter,
} from "@wavekit/api-types"
import type {
	Bandplan as BandplanDto,
	ScanJob,
	ScanJobHit,
	ScanJobHitStats,
	ScanJobHitsResponse,
	ScannerActivityEventData,
	ScannerCapture,
	DiscoveryStoreMeta,
	ScannerDiscoveryEventData,
	ScannerEngineStatus,
	ScannerIdentifyRequest,
	ScannerProgressEventData,
	ScannerSettingsView,
	ScannerRecordingsQuotaStatus,
	ScannerStatus,
	SpectrumBinsCapView,
	SpectrumFrameTrackScanner,
	SpectrumSourceStatus,
	ScannerProbeDecoderType,
	ScannerTrialOutcome,
	DiscoveryTrialMemory,
	ScannerLeaseRefusal,
	ScannerPassiveReason,
	ScannerRecorderDiscovery,
	ScannerRecorderStatus,
	AnalogTrialRefusal,
	ScannerAnalogTrialsStatus,
} from "@wavekit/api-types"
import {
	RECORDING_KEEPS_FILE_NAME,
	SCANNER_DISCOVERY_HOLDS_KEPT_CODE,
	SOURCE_PAUSED_MESSAGE,
	TUNE_WAITERS_MAX,
} from "@wavekit/api-types"
import { backupStatusOf, type StateBackupOutcome } from "../state-backup.js"
import type {
	RecordingProtection,
	ScannerRecordingDeleter,
} from "../recordings/contract.js"
import { createScannerRecordingDeleter } from "./recording-delete.js"
import {
	holdsKeptWithAliases,
	recordingFolderDiscovery,
} from "./recording-aliases.js"
import { recordingFolderIdsOf } from "../recordings/names.js"
import type { SourceCaps } from "../../config.js"
import type { DecoderConfig } from "../../decoders/types.js"
import type { DecoderManager } from "../../decoders/manager.js"
import { createComponentLogger, type Logger } from "../../utils/logger.js"
import { WaveKitError } from "../../utils/errors.js"
import type { DigitalVoiceService } from "../digital-voice.js"
import type { LiveDemodulator } from "../live-demodulator.js"
import type { SourceFanoutRouter } from "../source-fanout-router.js"
import type { SourceConfig, SourceManager } from "../source-manager.js"
import type { TunerController } from "../tuner-controller.js"
import { sourceScannerConfig } from "../../config.js"
import {
	priorsFor,
	type Bandplan,
	type BandRegionCode,
} from "./bandplan/index.js"
import { CopyDetector } from "./channel/copy-detector.js"
import type { RasterFit } from "./channel/copy-intermod.js"
import type { CopyFacts } from "./store/copy-facts.js"
import { builtinBandplansFor } from "../bandplans/builtin-supplement.js"
import {
	createBandRangeCache,
	withBandBurstPrior,
} from "./band-scan-burst-prior.js"
import {
	classifySpectral,
	familyOf,
	leakOrIntermod,
} from "./classify/classifier.js"
import { identityFitsProtocol } from "./classify/label-from-evidence.js"
import { ScannerApiError } from "./errors.js"
import {
	CaptureRecorder,
	type CaptureCloseInfo,
} from "./evidence/capture-recorder.js"
import { CaptureStore } from "./evidence/capture-store.js"
import { ulid } from "./ids.js"
import {
	IQ_CAPTURE_ORPHAN_TTL_MS,
	IQ_CAPTURE_PREROLL_MAX_MS,
} from "./iq-capture-contract.js"
import type {
	IqCaptureDiscardReason,
	IqCapturePort,
	IqCaptureRefusal,
	IqCaptureRequest,
	IqCaptureView,
	IqReplayPlanInput,
	IqReplayTrial,
	IqReplayResult,
} from "./iq-capture-contract.js"
import {
	createPoolReplayProbes,
	type ReplayPoolAdapter,
} from "../iq-capture/pool-adapter.js"
import { safeErrorFields } from "../../decoders/safe-error-fields.js"
import { probeReplayShapes } from "../iq-capture/shapes.js"
import { captureRateFor } from "../iq-capture/rates.js"
import type { IqReplayShapes } from "../iq-capture/service.js"
import {
	createIqReplayQueue,
	IQ_REPLAY_QUEUE_HOLDER,
	type IqReplayQueue,
} from "../iq-capture/replay-queue.js"
import {
	captureRemovedRelease,
	captureServiceIsOn,
	gatePassCapture,
	needsLiveConfirm,
	replayConfirmInput,
	replayEvidenceCalls,
	replayOutcomeSummary,
} from "../iq-capture/replay-first.js"
import type {
	AnalogTrialRunner,
	ProofTrialInput,
} from "./scanner-redesign-contract.js"
import { replayMissEligible } from "../iq-capture/replay-miss.js"
import { createKnownProtocolMemory } from "./known-protocol.js"
import { digitalClass, ownerDecoded } from "./channel/voice-veto.js"
import { narrowRasterAt } from "./narrow-digital.js"
import { planReplayTrials } from "./replay-plan.js"
import { TrialMemory, type TrialMemoryEntry } from "./trial-memory.js"
import { syllabicHeard } from "./analog-trial.js"
import { analogTrialsHeard } from "./channel/recording-verdict.js"
import { PendingCaptureLimiter, admittedAtClose } from "./pending-capture.js"
import {
	ACTIVITY_MAX_HISTORY,
	ACTIVITY_WARM_HOLD_MS,
	replayTrialWeight,
	type ChannelActivityRanker,
} from "./channel-activity.js"
import type { AnalogEvidenceLog } from "./analog-evidence.js"
import {
	createLiveAudioEvidence,
	type LiveAudioEvidence,
} from "./live-audio-evidence.js"
import type { JobActivityView } from "./scanner-redesign-contract.js"
import { JobHits, emptyHitStats } from "./job-hits.js"
import {
	IDENTIFY_KEEP_JOBS,
	IDENTIFY_MAX_ALIVE_JOBS,
	IdentifyRunner,
	identifyFullNextStep,
	identifyNextStep,
	identifyTargetNextStep,
	inWindow,
	normaliseIdentify,
	type NormalisedIdentify,
} from "./identify.js"
import { artefactOf, type ArtefactKind } from "../spectrum/artefacts.js"
import { isTerminal, type JobEvent } from "./job-state.js"
import {
	liveAudioListen,
	type ListenResult,
	type ListenStrategy,
} from "./listen.js"
import {
	JobRunner,
	jobTrialModes,
	chooseLeaseHolder,
	impactGrew,
	undecodedForProbe,
	type JobDriver,
	type JobRecord,
	type LiveObservation,
	type ProbeOutcome,
} from "./job-runner.js"
import { CPU_COST } from "./plan/cost.js"
import {
	planJob,
	previewPlan,
	type PreviewContext,
} from "./plan/plan-preview.js"
import {
	AmbientEvidence,
	type AmbientEvidenceEvent,
	type AmbientTarget,
} from "./probes/ambient.js"
import { resolveAmbientTargets } from "./probes/ambient-target.js"
import { pickChannelObservation } from "./probes/ambient-channel.js"
import {
	placeAmbientDecode,
	ADSB_IDENTIFY_MIN_WIDTH_HZ,
	ambientReachHz,
} from "./probes/ambient-placement.js"
import {
	AmbientObservationIndex,
	AmbientObservationMap,
} from "./probes/ambient-index.js"
import { isTrusted } from "./probes/ambient-trust.js"
import { ConfirmMemory } from "./probes/confirm/confirm-memory.js"
import type { AmbientPairContext } from "./probes/ambient.js"
import {
	ProbePool,
	REPLAY_PROBE_PRIORITY,
	offsetTransport,
	probeModesFor,
	type ProbeMode,
	type ProbeRecordings,
	type ProbeRequest,
	type ProbeUnavailableStop,
	type TransportStrategy,
} from "./probes/probe-pool.js"
import { createReplayTransport } from "./probes/replay-transport.js"
import {
	DEFAULT_TUNING,
	USABLE_FRACTION,
	faTargetForSensitivity,
	isScannerIqFormat,
	type EngineEpoch,
	type EngineStreamReason,
	type EngineTuning,
	type HostCentreReader,
	type SpectrumEngine,
} from "../spectrum/spectrum-engine.js"
import { SpectrumService } from "../spectrum/spectrum-service.js"
import type { SpectrumPersistence } from "../spectrum/spectrum-service.js"
import { MAX_REAL_RANGES } from "../spectrum/spur-map.js"
import { confirmedRealRange } from "./real-ranges.js"
import {
	DiscoveryStore,
	EditReceipt,
	estimateFrequencyError,
	type DiscoveryFilter,
	type RecordingCommitPlan,
	type StoreChange,
	type VoiceProofStoreRefusal,
} from "./store/discovery-store.js"
import {
	DISCOVERY_ID,
	EvidenceStore,
	probeLinkCandidates,
	type StorageCaps,
} from "./store/evidence-store.js"
import {
	SCANNER_JOURNAL_BACKLOG_CODE,
	SCANNER_SNAPSHOT_DEFERRED_CODE,
	ScannerPersistence,
	startupStateIssue,
	type ConsolidationPlanFile,
	type LoadedState,
	type PersistedJob,
	type PersistedLease,
	type RuntimeSettingsOverrides,
} from "./store/persistence.js"
import { deadlineSliceClock } from "./store/slices.js"
import type { SliceClock } from "./store/slices.js"
import {
	HOLE_STREAK_RESET_MS,
	snapshotIntervalMs,
} from "./store/snapshot-cadence.js"
import { LastReasons, leaseRefusal, safeReasonCode } from "./last-reason.js"
import { MEASURING_REASON, PassiveGuard } from "./passive-guard.js"
import { PASSIVE_COST_LIMIT_DEFAULT } from "./passive-cost-contract.js"
import {
	SCANNER_SETTINGS_BOUNDS,
	ScannerSettingsPatchSchema,
	applySettingsPatch,
	mergeScannerSettings,
	type EffectiveScannerSettings,
} from "./settings.js"
import {
	TunerArbiter,
	type Lease,
	type LeaseLostReason,
} from "./tuner-arbiter.js"
import type {
	BlockSummary,
	EngineState,
	FreqRange,
	MaskRaster,
	ObservationEndReason,
	PipelineEvent,
	TrackSnapshot,
	TuningTrust,
} from "../spectrum/types.js"
import type {
	Classification,
	DecodeEvidence,
	Discovery,
	Hop,
	HopPlan,
	Identity,
	Impact,
	BandPlanSkipRange,
	BandPlanSkipSource,
	DecodedElsewhereRange,
	DecoderCoverageView,
	LockoutExclusion,
	NormalisedJobSpec,
	Observation,
	PlanIssue,
	PlanPreview,
	ScanJobSpec,
	ScanRange,
	ScannerClass,
	ScannerProtocol,
	ScannerSettings,
	UndecodedReason,
} from "./types.js"
import type { StoreMutation } from "./store/schemas.js"
import { AMBIENT_PAIR_MS } from "./types.js"
import {
	DQ_ANALOG_EARLY_CAPTURE_MS,
	DQ_DC_ADMIT_HZ,
} from "./detection-quality-contract.js"
import {
	coverageFingerprint,
	createCoverageRefresh,
	type CoverageRefresh,
} from "./plan/coverage-refresh.js"

import type { ChannelProvider } from "../channelizer/types.js"
import type { CleanupOutcome } from "../channelizer/settlement-observer.js"
import {
	ScannerLifecycleOwner,
	type ScannerStopHandle,
} from "./channel/consumer-lifecycle.js"
import { ChannelTaps, type ChannelTapHandle } from "./channel/channel-tap.js"
import {
	RecordingProducers,
	type RecordingGrantIdentity,
	type RecordingNativeOutcome,
	type RecordingProducerHandle,
} from "./channel/recording-producer.js"
import {
	WidebandAnalogRecorder,
	widebandToneEvidence,
	type RecordingCpuReading,
	type VoiceProofAnswer,
	type VoiceProofRequest,
} from "./channel/wideband-analog-recorder.js"
import type {
	ObservedDecoderEligibility,
	ScannerChannelOwnership,
	ScannerChannelProfile,
	ScannerChannelTier,
} from "./channel/consumer-types.js"
import { recordingEngineInstanceId } from "./store/recording-operation.js"
import { extractChannelFeatures } from "./classify/channel-features.js"
import { refineChannelClassification } from "./classify/channel-tier.js"
import { updateChannelAdmission } from "./plan/resource-admission.js"
import { channelGateMinDurationMs } from "../spectrum/channel-gate.js"
import {
	isStorageBytesRefusal,
	isStorageCountRefusal,
	type AnalogCut,
	type AnalogHandle,
	type AnalogCommitExtra,
	type AnalogInput,
	type AnalogRoomShort,
} from "./store/analog-operations.js"
import type {
	TxEndReason,
	TxRefusalCode,
	TxScannerPort,
} from "../transmissions/types.js"
import { TX_ROLLOVER_HOLD_MS } from "../transmissions/registry.js"
import type { IdentifyAnalogEvidence } from "./identify-analog-contract.js"
import {
	CHANNEL_GATE_DEFAULT_WIDTH_HZ,
	CHANNEL_GATE_MAX_WIDTH_HZ,
	CHANNEL_GATE_MIN_WIDTH_HZ,
	type ChannelPlan,
	type ChannelPlanEntry,
} from "./scanner-redesign-contract.js"

/**
 * WG11 req 6: the IQ capture service as the scanner uses it (the port plus the epoch flush). The
 * scanner hands it the replay shapes (from the probe channel requests) when it is constructed, so
 * the composition root never imports the probe channel modules.
 */
export type ScannerIqCapture = IqCapturePort & {
	/** Review M2: a capture held for `holder` from the start (identify's own request). */
	captureFor(
		req: IqCaptureRequest,
		holder: string,
	): { captureId: string } | { refused: IqCaptureRefusal }
	/** A ready capture's view (any holder), else null. */
	view(captureId: string): IqCaptureView | null
	/** The replay queue's port (the scanner owns the queue): finished captures, holders, discard. */
	onFinished(listener: (view: IqCaptureView) => void): () => void
	/** Safety: a capture left the store (any reason). */
	onRemoved(
		listener: (captureId: string, observationId: string | null) => void,
	): () => void
	holderOf(captureId: string): string | null | undefined
	discard(
		captureId: string,
		reason: IqCaptureDiscardReason,
		holder?: string,
	): boolean
	counters?(): NonNullable<ScannerStatus["iqCapture"]>
	setShapes(shapes: IqReplayShapes): void
	flush(
		sourceId: string,
		next?: { epoch?: number; centerHz?: number; sampleRateHz?: number },
	): void
	attachSource(
		sourceId: string,
		source: {
			sampleRateHz: number
			centerHz: number
			epoch: number
			engine: Pick<SpectrumEngine, "tap" | "liveEdge">
		},
	): void
	detachSource(sourceId: string): void
	/**
	 * WG12: `"on"` while capture runs. Absent, or any other state, means capture
	 * is not running (off, legacy, missing binary), so confirm keeps today's path.
	 */
	state?(): "idle" | "off" | "not-protected" | "unavailable" | "on" | "stopped"
}

/** Review m3: planned replay trials kept per capture (the queue holds one at a time; slack for races). */
const REPLAY_PLANS_MAX = 64
/** closed observation spans kept for late replay results. */
const REPLAY_SPANS_MAX = 1024

/**
 * Stage 2 (not consulted in Stage 1): the question a detection capture will ask the decoder
 * placements. Stage 1 has no trustworthy onset time (blocks are stamped when processed, not when
 * their samples arrived), so a track is never treated as covered and is always captured within
 * the existing capture budget. Stage 2 needs engine sample-arrival timestamps to fill `onsetMonoMs`.
 */
export interface ChannelLiveCoverageQuery {
	sourceId: string
	hz: number
	/** The track's occupied bandwidth. */
	widthHz: number
	protocols: readonly ScannerProtocol[]
	/**
	 * The track's onset on the monotonic clock, from a sample-arrival timestamp of the engine
	 * (Stage 2). Never a processing time minus a span: queued samples would place it too late.
	 */
	onsetMonoMs: number
}
export type ChannelLiveCoverage = (
	q: ChannelLiveCoverageQuery,
) => "covered" | "uncovered" | "uncertain"
/** Frequency attribution of a replay decode: half a 12.5 kHz paging/DMR raster. */
export const REPLAY_ATTRIBUTION_HALF_RASTER_HZ = 6_250

/**
 * A channel tap begun at engine epoch `start` is still current at `now`: the same stream, epoch,
 * rate, centre, gain and label, and the same trusted run. The tap takes live samples from its
 * start on, never back: it stays inside the trusted run it began in (a run that broke and
 * resumed starts later: not this one), so a doubt or a re-proof ends it.
 */
export function channelTapEpochCurrent(
	start: EngineEpoch,
	now: EngineEpoch,
): boolean {
	return (
		now.stream === start.stream &&
		now.epoch === start.epoch &&
		now.sampleRateHz === start.sampleRateHz &&
		now.centreHz === start.centreHz &&
		now.gainKey === start.gainKey &&
		now.tuningTrust === start.tuningTrust &&
		now.trustedFromSample === start.trustedFromSample
	)
}

/**
 * The coverage predicate's containment rule: the track's [hz ± widthHz/2] lies inside the decoder
 * channel's usable passband [channelHz ± passbandHz/2]. A non-finite or non-positive input: false.
 */
export function trackWithinPassband(
	channelHz: number,
	passbandHz: number,
	hz: number,
	widthHz: number,
): boolean {
	if (
		![channelHz, passbandHz, hz, widthHz].every(Number.isFinite) ||
		passbandHz <= 0 ||
		widthHz < 0
	)
		return false
	return Math.abs(hz - channelHz) + widthHz / 2 <= passbandHz / 2
}

/** Discoveries whose last decode time is kept for the ranker (the trial memory's 2 048). */
export const DECODE_TIMES_MAX = 2_048

/**
 * Refused anchor and channel decode warnings already logged (ScannerService.firstRefusal): one key
 * per decoder and reason, at most three per decoder (its id for ADS-B, `channel` and
 * `channel-trust` for ACARS and VDL2), so 256 keys cover 85 decoders at once (85 x 3 = 255).
 * Placement decoders come and go with retunes under fresh ids and announce no removal, so at the
 * bound the oldest key is dropped: a new decoder still warns once, and a dropped key warns at most
 * once more when its decoder is refused again, never once per decode.
 */
export const REFUSED_LOGGED_MAX = 256

/**
 * User-deleted discovery ids a voice proof refuses (`deleted`) when a recording session still
 * names one (VoiceProofRequest.discoveryId): its observations may have aged out of `recent`, so
 * their `evidenceDeleted` mark is gone, and a joined one would prove the deleted row back. Ids are
 * never reused, and only a session alive when its discovery was deleted can name one, so the
 * newest 1 024 user deletions cover every such session unless the user deletes over a thousand
 * discoveries while one session lasts; about 40 bytes each (40 KiB at the bound). Oldest dropped
 * past it (noteDeletedProofId).
 */
export const PROOF_DELETED_IDS_MAX = 1_024

/**
 * Remembers `id` as user-deleted in `ids` (insertion order: oldest first), dropping the oldest
 * while the set holds more than PROOF_DELETED_IDS_MAX: at the bound all are kept, one past it the
 * oldest goes. A repeated id moves to the newest end.
 */
export function noteDeletedProofId(ids: Set<string>, id: string): void {
	ids.delete(id)
	ids.add(id)
	while (ids.size > PROOF_DELETED_IDS_MAX) {
		const oldest = ids.values().next()
		if (oldest.done === true) break
		ids.delete(oldest.value)
	}
}

export interface ScannerServiceDeps {
	readonly stateIssue?: ScannerStatus["stateIssue"]
	readonly startupBackup?: StateBackupOutcome | undefined
	readonly persistence?: ScannerPersistence
	settings: ScannerSettings
	/**
	 * True once this core lost private ownership: another owner may hold the scanner's state and
	 * the tuner, and the scanner has no lock of its own. From then on it restores no lease and
	 * writes no state, while its close still ends sockets, children and listeners.
	 */
	readonly lostOwnership?: () => boolean
	/**
	 * Namespaces learned engine state per receiver (ReceiverLearnedState.attach). Gets
	 * the store, the gated persistence used without it, and the same write gate.
	 */
	readonly learnedState?: (
		store: ScannerPersistence,
		gated: SpectrumPersistence,
		writable: () => boolean,
	) => SpectrumPersistence
	/** WG11 req 6: IQ capture on detection and replay; absent keeps today's behaviour. */
	readonly analogTrial?: AnalogTrialRunner
	readonly iqCapture?: ScannerIqCapture
	/**
	 * Transmission identity: each gate-passed observation claims a txId at its start, the files
	 * recorded over it carry it, and the kept event names it. Absent: no txId anywhere, behaviour
	 * unchanged.
	 */
	readonly transmissions?: TxScannerPort
	/**
	 * Activity-ranked decoder channels: the ranker this service feeds (blocks, gated tracks,
	 * decodes, replay outcomes, history). Absent: nothing is fed and the planner keeps its order.
	 */
	readonly channelActivity?: ChannelActivityRanker
	/** WG10 req 3: the live demodulator's transmission evidence for identify; absent keeps today's behaviour. */
	readonly analogEvidence?: IdentifyAnalogEvidence
	/** WG9 req 2.5-2.6: the recording deletion decision; absent keeps today's behaviour. */
	readonly recordingProtection?: RecordingProtection
	readonly construction?: ScannerLifecycleOwner
	readonly channels?: ChannelProvider | null
	readonly channelUsableFraction?: number
	readonly channelTier?: ScannerChannelTier
	readonly channelProfile?: ScannerChannelProfile | null
	readonly channelOwnership?: ScannerChannelOwnership
	readonly observedDecoderEligible?: ObservedDecoderEligibility
	sourceConfigs: readonly SourceConfig[]
	decoderConfigs: readonly DecoderConfig[]
	region: BandRegionCode
	/** Effective plans from the band-plan stack, read per call. Absent: builtinBandplansFor(region). */
	bandplans?: () => readonly Bandplan[]
	stateDir: string
	sources: SourceManager
	routing: SourceFanoutRouter
	tuner: TunerController
	decoders: DecoderManager
	digitalVoice: DigitalVoiceService | null
	liveDemod: LiveDemodulator | null
	logger: Logger
	now?: () => number
	engineHost?: "thread" | "inline"
	transports?: readonly TransportStrategy[]
	/** Default liveAudioListen; Task 46 passes the monitor strategy. */
	listen?: ListenStrategy
	/**
	 * The decoder efficiency gate's latest CPU classification while fresh (its `cpuState`), for
	 * the analog recorder's per-source limit (widebandRecordingLimit): a calm reading with spare
	 * cores lets a source record more than 2 voices at once. Absent or null: 2.
	 */
	recordingCpu?: () => RecordingCpuReading | null
	cpuMeter?: {
		start(): void
		stop(): void
		readonly normalisedPercent: number | null
		readonly mode?: "os" | "cgroup"
	}
	tickMs?: number
	operatorActivity?: OperatorActivityPort
	hostCentre?: HostCentreReader
	/**
	 * WG6 req 1.1: the decoders plans may treat as covering frequencies elsewhere, read once per
	 * plan. Absent: no `decodedElsewhere` and plans exactly as before. A throw counts as none.
	 */
	decoderCoverage?: () => readonly DecoderCoverageView[]
	/**
	 * WG8 req 5.4: the host bins cap resolved once at startup, handed to the spectrum service
	 * (client bound, `limits.binsCap`, engine summary budget). Absent: the frozen 2048 floor.
	 */
	spectrumBinsCap?: () => SpectrumBinsCapView
	/**
	 * WG7 req 6.2: the skip-marked band-plan segments, read once per plan. Absent: no
	 * `bandPlanSkips` and plans exactly as before. A throw counts as none.
	 */
	bandPlanSkips?: () => readonly BandPlanSkipSource[]
	/**
	 * WG7 req 1.3: reception trust of a config-owned ambient decoder whose decode at `hz` lies
	 * on `sourceId` (the source its ambient target names). Absent: ambient AIS, ACARS, VDL2 and
	 * LoRa decodes are never evidence. Only `commanded`/`relay` count; a throw counts as none.
	 */
	ambientTrust?: (
		decoderId: string,
		hz: number,
		sourceId: string,
		placement?: { sourceId: string; channelHz: number | null },
	) => TuningTrust | undefined
}

/** WG7 req 7.1: decoder manager events after which decoded-elsewhere ranges are refreshed. */
const COVERAGE_EVENTS = [
	"decoder:created",
	"decoder:started",
	"decoder:stopped",
	"decoder:error",
	"decoder:restarting",
	"decoder:max-restarts",
	"decoder:removed",
	"decoder:health",
	"decoder:status-changed",
] as const

const MAINTENANCE_EVERY_MS = 5 * 60_000
/**
 * A storage-cap admission refusal (of the bytes or of the operation inventory), or an admission
 * that left the store short of room for the next one (AnalogHandle.roomShort), asks for the next
 * maintenance pass (retention) at the next tick instead of up to MAINTENANCE_EVERY_MS later: at
 * most once per this window, and only while the last pass did not already find nothing
 * removable for that shortage (`recordingsQuota` for bytes, `operationsHeldFull` for count).
 */
export const EARLY_RETENTION_EVERY_MS = 30_000
const STATUS_EVERY_MS = 1_000
/** A sweep whose plan does not fit is planned again at most this often without an edit. */
const REFUSED_PLAN_RETRY_MS = 5 * 60_000
/** Per-item quarantine lines one analog recovery logs; the rest are one suppressed count. */
export const QUARANTINE_LOG_LINES = 32
/** WG15 DQ 7.8: consolidation groups applied per event-loop turn at start-up. */
const CONSOLIDATE_SLICE_GROUPS = 16
const RECENT_KEEP_MS = 10_000
const RECONFIRM_AFTER_MS = 15 * 60_000
/** Task 29 review, finding 6: bound on waiting for the source caps to show a restored tuning. */
const RESTORE_CAPS_TIMEOUT_MS = 1_000
/** Track ids closed by the service (real or synthesized), kept to ignore their late events (R2). */
const CLOSED_TRACKS_KEEP = 4096
/**
 * Max-duration rollovers remembered (the predecessor's txId for its successor, and the
 * successor's predecessor): 8 sources × the spectrum's default 512 tracks. The successor
 * normally opens in the same block, so an entry is consumed at once; the oldest goes first.
 */
const ROLLOVER_TX_KEEP = 4096
/**
 * An unconsumed rollover entry expires after the registry's rollover hold (1 000 ms): past it
 * the predecessor's transmission has closed `max-duration` and no `continues` can join it, so
 * the entry is useless. One engine block is ≤ 200 ms, so a same-block successor always finds it.
 */
const ROLLOVER_TX_MAX_AGE_MS = TX_ROLLOVER_HOLD_MS
const BURST_PROTOCOLS: ReadonlySet<ScannerProtocol> = new Set([
	"ism",
	"pocsag",
	"aprs",
])
/** § 7.4: re-key when the estimate moves by more than half the smallest raster tolerance (rasterToleranceHz ≥ 1 kHz). */
const REKEY_MIN_CHANGE_HZ = 500

const storageLimits = ScannerSettingsPatchSchema.shape.storage.unwrap().required()

function storageCaps(s: ScannerSettings): StorageCaps {
	return {
		maxRecordingsMb: s.storage.maxRecordingsMb,
		maxEvidenceMb: s.storage.maxEvidenceMb,
		maxAgeDays: s.storage.maxAgeDays,
		minFreeDiskMb: s.storage.minFreeDiskMb,
	}
}

function emptyLoadedState(): LoadedState {
	return {
		discoveries: [],
		observations: [],
		corrections: [],
		lastSeq: 0,
		entries: [],
		jobs: [],
		leases: [],
		settings: {},
		engines: {},
		droppedLines: 0,
		recoveryHealth: "degraded",
	}
}

function intersectRanges(sets: FreqRange[][]): FreqRange[] {
	if (sets.length === 0) return []
	let acc = sets[0]!
	for (const set of sets.slice(1)) {
		const next: FreqRange[] = []
		for (const a of acc) {
			for (const b of set) {
				const startHz = Math.max(a.startHz, b.startHz)
				const endHz = Math.min(a.endHz, b.endHz)
				if (startHz <= endHz) next.push({ startHz, endHz })
			}
		}
		acc = next
	}
	return acc
}

function linkOf(cfg: SourceConfig): "local" | "network" {
	const host = cfg.host ?? "127.0.0.1"
	return host === "127.0.0.1" || host === "localhost" || host === "::1"
		? "local"
		: "network"
}

/**
 * R3 overload hint: broadband impulse blanking that keeps rising while the gain is manual
 * suggests the front end is overloaded at that gain (a gain A/B confirms it). It reuses the
 * blanker's cumulative `blankedFrames` and the pipeline's `observedSamples` from the 5 s stats
 * snapshot, read at the status cadence (1 s): no per-sample or per-frame work.
 *
 * Threshold: over a window of at least OVERLOAD_HINT_MIN_WINDOW_S of stream samples (trimmed to
 * about OVERLOAD_HINT_WINDOW_S), frames offered = Δsamples / hop (hop = fftSize × (1 − overlap)).
 * The hint shows when Δblanked ≥ OVERLOAD_HINT_BLANKED_FRACTION × frames and
 * Δblanked ≥ OVERLOAD_HINT_MIN_BLANKED. Example: 2.4 Msps, fftSize 2048, no overlap → 1172
 * frames/s, 35,156 frames in 30 s; 5 % is 1,758 blanked frames (about 59/s). Sporadic impulses
 * (ignition, switching) blank a few frames a minute, far below that.
 *
 * Fails closed (no hint): missing stats or engine config, AGC or unknown gain mode, unknown
 * gain, or a tuner read that throws. A gain or frame-size change, or a counter that goes
 * backwards (a restarted pipeline), starts a new window.
 */
export const OVERLOAD_HINT_BLANKED_FRACTION = 0.05
export const OVERLOAD_HINT_MIN_BLANKED = 50
export const OVERLOAD_HINT_WINDOW_S = 30
export const OVERLOAD_HINT_MIN_WINDOW_S = 10
export const OVERLOAD_HINT_REASON = "front end may be overloaded at this gain"
/** Snapshots kept per source: 30 s of 5 s stats needs 7; the cap only bounds odd cadences. */
const OVERLOAD_HINT_MAX_SNAPSHOTS = 16

export interface OverloadHintInput {
	stats: { observedSamples: number; blankedFrames: number } | null
	sampleRateHz: number | null
	hopSamples: number | null
	/** null when the gain mode is unknown. */
	gainMode: "manual" | "agc" | null
	/** Tenths of a dB; null when unknown. */
	gain: number | null
}

interface OverloadHintWindow {
	gain: number
	sampleRateHz: number
	hopSamples: number
	/** After a gain/config change the cached snapshot may predate it; skip reads up to it. */
	staleSamples: number
	snapshots: { observedSamples: number; blankedFrames: number }[]
}

export class OverloadHintTracker {
	private readonly windows = new Map<string, OverloadHintWindow>()

	/** The hint for this status read, or null. */
	update(
		sourceId: string,
		input: OverloadHintInput,
	): NonNullable<ScannerEngineStatus["overloadHint"]> | null {
		const { stats, sampleRateHz: fs, hopSamples: hop, gain } = input
		if (
			stats === null ||
			input.gainMode !== "manual" ||
			gain === null ||
			fs === null ||
			hop === null ||
			!(fs > 0) ||
			!(hop > 0) ||
			!Number.isFinite(stats.observedSamples) ||
			!Number.isFinite(stats.blankedFrames)
		) {
			// Keep a closed marker so the next manual window skips the cached snapshot too.
			if (stats === null) this.windows.delete(sourceId)
			else
				this.windows.set(sourceId, {
					gain: Number.NaN,
					sampleRateHz: Number.NaN,
					hopSamples: Number.NaN,
					staleSamples: -1,
					snapshots: [],
				})
			return null
		}
		let w = this.windows.get(sourceId)
		if (
			!w ||
			w.gain !== gain ||
			w.sampleRateHz !== fs ||
			w.hopSamples !== hop
		) {
			w = {
				gain,
				sampleRateHz: fs,
				hopSamples: hop,
				// A first window has no earlier setting to leak in; its first read is a fine baseline.
				staleSamples: w ? stats.observedSamples : -1,
				snapshots: [],
			}
			this.windows.set(sourceId, w)
		}
		// A counter reset reopens the stats epoch; that snapshot is fresh.
		if (stats.observedSamples < w.staleSamples) w.staleSamples = -1
		if (stats.observedSamples <= w.staleSamples) return null
		const last = w.snapshots.at(-1)
		if (
			last &&
			(stats.observedSamples < last.observedSamples ||
				stats.blankedFrames < last.blankedFrames)
		)
			w.snapshots = []
		const newest = w.snapshots.at(-1)
		if (!newest || stats.observedSamples > newest.observedSamples)
			w.snapshots.push({
				observedSamples: stats.observedSamples,
				blankedFrames: stats.blankedFrames,
			})
		const end = w.snapshots.at(-1)!
		// Drop the oldest while the rest still spans the full window.
		while (
			w.snapshots.length > OVERLOAD_HINT_MAX_SNAPSHOTS ||
			(w.snapshots.length > 2 &&
				end.observedSamples - w.snapshots[1]!.observedSamples >=
					OVERLOAD_HINT_WINDOW_S * fs)
		)
			w.snapshots.shift()
		const start = w.snapshots[0]!
		const span = end.observedSamples - start.observedSamples
		if (span < OVERLOAD_HINT_MIN_WINDOW_S * fs) return null
		const frames = span / hop
		const blanked = end.blankedFrames - start.blankedFrames
		if (
			blanked < OVERLOAD_HINT_MIN_BLANKED ||
			blanked < OVERLOAD_HINT_BLANKED_FRACTION * frames
		)
			return null
		return {
			reason: OVERLOAD_HINT_REASON,
			gain,
			blankedPercent: Math.round((1000 * blanked) / frames) / 10,
		}
	}
}

/** A class other than analog FM (unknown and carrier may still be analog FM). */
function nonAnalogFmClass(c: ScannerClass): boolean {
	return c !== "analog-fm" && c !== "unknown" && c !== "carrier"
}

/**
 * Definitely not analog FM for the wideband recorder (a shadow recording of it is discarded,
 * none starts): another class backed by more than the spectrum, i.e. the channel tier's
 * refinement or a verified decode of this observation. A spectral class alone is not: a weak or
 * low-deviation NFM over can read as a narrow digital class (gmsk-narrow, fsk4-6k25) for its
 * whole length, and its shadow may be classed by its own audio instead
 * (speech over a stable standard CTCSS tone, WidebandAnalogRecorder.classByTone; a class of the
 * recorder only). Such a shadow has the lowest slot priority and is discarded when it is not
 * voiced within 3 s or not classed within 12 s of in-track audio (WIDEBAND_DIGITAL_*_MS).
 */
/** A remembered rollover link and when it was written (ROLLOVER_TX_MAX_AGE_MS). */
interface Remembered {
	readonly value: string
	readonly atMs: number
}

/**
 * An observation's end as a transmission end. A `gap` (the stream lost samples) is a lost
 * source, never a complete over; `job-end` is an operator stop.
 */
export function txEndReasonOf(
	endReason: ObservationEndReason | undefined,
): TxEndReason {
	switch (endReason) {
		case "max-duration":
		case "hop":
		case "retune":
			return endReason
		case "gap":
			return "source-lost"
		case "job-end":
			return "stopped"
		default:
			return "ended"
	}
}

/** An observation input's `txId` member: present only while the observation holds a claim. */
function txOf(tx: { txId: string } | undefined): { txId?: string } {
	return tx === undefined ? {} : { txId: tx.txId }
}

/** A voice proof's ingest (ScannerService.proveVoice): the session's tuning and the protected records. */
interface VoiceProofIngest {
	readonly tunedCentreHz: number
	readonly tunedSampleRateHz: number
	readonly protect: ReadonlySet<string>
}

/** What the store answered an ingest (ScannerService.ingest). */
interface IngestedResult {
	readonly discoveryId: string | null
	readonly change: StoreChange
	readonly voiceProofRefused?: VoiceProofStoreRefusal
}

function definitelyNotAnalogFm(live: LiveObservation): boolean {
	return (
		nonAnalogFmClass(live.classification.class) &&
		(live.classification.tier !== "spectral" || live.decoded)
	)
}

interface RecordingReplay {
	at: number
	protocol: ScannerProtocol
	sourceId: string
	start: number
	end: number
}

/**
 * Only a confirmed decode of this observation can name the protocol. A
 * discovery's previous pages and a neighbouring channel prove nothing here.
 * A later part of the same observation must have its own decode.
 */
function keptContent(
	observation: Observation,
	extra: AnalogCommitExtra | undefined,
	replay: RecordingReplay | undefined,
): RecordingContent {
	const signal = extra?.signal
	const audio = extra?.content ?? "unknown"
	if (!signal) return audio
	const from = Date.parse(signal.startedAt)
	const to = from + signal.durationMs
	let decoded: RecordingContent | undefined
	for (const d of observation.decode ?? []) {
		if (
			!d.crcClean ||
			!Number.isFinite(d.at) ||
			d.epoch !== observation.sampleRange.epoch ||
			!identityFitsProtocol(d.protocol, d.identity) ||
			!(d.at >= from && d.at < to)
		)
			continue
		// A replay is dated at capture finish, clamped to the observation. It
		// supplies no packet offset. Require the whole capture in this part.
		if (d.transport === "replay") {
			const span = extra?.signalSamples
			if (
				!span ||
				!replay ||
				replay.at !== d.at ||
				replay.protocol !== d.protocol ||
				replay.sourceId !== observation.sourceId ||
				!(
					replay.start >= observation.sampleRange.start &&
					replay.start >= span.start &&
					replay.end > replay.start &&
					replay.end <= span.end &&
					(observation.sampleRange.end === undefined ||
						replay.end <= observation.sampleRange.end)
				)
			)
				continue
		}
		const family = familyOf(d.protocol)
		if (family !== "pager" && family !== "packet" && family !== "ism") continue
		if (extra?.possibleSpeech || audio === "speech") return "unknown"
		const name =
			d.protocol === "pocsag" || d.protocol === "flex" || d.protocol === "aprs"
				? d.protocol
				: "decoded-data"
		if (decoded && decoded !== name) return "decoded-data"
		decoded = name
	}
	return decoded ?? audio
}

/** `recording-kept` event data (ScannerService.emitRecordingKept). */
export interface ScannerRecordingKept {
	/** The scanner recording id (`<discoveryId>~<file>.wav`); its keep key is `scan:<id>`. */
	recordingId: string
	/** The discovery whose folder holds the file. */
	discoveryId: string
	observationId: string
	sourceId: string | null
	frequencyHz: number | null
	/** ISO start of the recorded observation. */
	observationStartedAt: string
	durationMs: number
	/** Epoch ms of the commit. */
	at: number
	/**
	 * The channel the file was kept on: the discovery owning it at the commit and that
	 * discovery's frequency (the raster channel, as the recordings catalogue reports it).
	 */
	channel: { discoveryId: string; frequencyHz: number }
	/** The transmission open at the file's first sample; absent without one. */
	txId?: string
	/** The other transmissions open while the file was (at most 7). */
	moreTxIds?: string[]
	/** Wall time of the file's own first sample (ISO, the receipt's); absent when unknown. */
	startedAt?: string
	/** Detected span of this part, excluding pre-roll and hang. */
	signal?: { startedAt: string; durationMs: number }
	content: RecordingContent
	/** No clear voice in the file (recording-verdict.ts noClearVoice); absent when not measured. */
	noClearVoice?: boolean
}

export class ScannerService extends EventEmitter {
	private readonly consumerLifecycle: ScannerLifecycleOwner
	private readonly channelTaps: ChannelTaps | undefined
	private readonly channelProducers: RecordingProducers
	/** Default-on analog recordings from the wideband IQ ring (no channel tier needed). */
	private readonly widebandAnalog: WidebandAnalogRecorder
	// Effective producer adoption requires Main's exact assembled runtime acceptance.
	private readonly channelProducerAdopted: boolean = false
	private readonly channelRecordingOwners = new Map<
		object,
		{
			readonly identity: RecordingGrantIdentity
			readonly tap: ChannelTapHandle
			readonly observationId: string
			producer: RecordingProducerHandle | undefined
			offProof: (() => void) | undefined
			nativeClosed: boolean
			componentClosed: boolean
			inspect: (() => void) | undefined
		}
	>()
	private readonly channelSubscriptions: (() => void)[] = []
	private probeComponentDrain: Promise<void> | undefined
	private channelAdmissionRevision = 0
	private readonly channelEngineStarts = new Map<string, SpectrumEngine>()
	/** Six arbiter registrations plus the pool's sole constructor registration. */
	private readonly constructorListeners: {
		remove: () => void
		settled: boolean
	}[] = []
	private readonly ownConstructorListener = (remove: () => void): boolean => {
		if (
			this.consumerLifecycle.admissionSealed ||
			this.constructorListeners.length >= 7
		)
			return false
		this.constructorListeners.push({ remove, settled: false })
		return true
	}
	private readonly channelTier: ScannerChannelTier
	/** Refused-decode warnings already logged (firstRefusal), at most REFUSED_LOGGED_MAX. */
	private readonly refusedAnchors = new Set<string>()
	private readonly log: Logger
	/** Band inspection UX req 3.2: consolidation events raised before a listener attached. */
	private readonly consolidationEvents = new ConsolidationEventQueue()
	/** Band inspection UX req 1.4: over-long decoder ids already logged (bounded). */
	private readonly coverageSkipLogged = new Set<string>()
	private readonly now: () => number
	private readonly storageDir: string
	private readonly persistence: ScannerPersistence
	private readonly store: DiscoveryStore
	private readonly evidence: EvidenceStore
	/** WG10 req 1.1: the scanner side of a `scan:` recording delete. */
	private readonly recordingDeleter: ScannerRecordingDeleter
	private readonly arbiter: TunerArbiter
	private readonly probes: ProbePool
	private readonly ambient: AmbientEvidence
	/** Core spectrum service (engines, frames, occupancy); also served at /api/spectrum. */
	readonly spectrum: SpectrumService
	private readonly analogAttempted = new WeakSet<LiveObservation>()
	private readonly analogCounts = new Map<string, number>()
	private readonly analogJobs = new Map<
		string,
		{
			controller: AbortController
			channelKey: string
			discoveryId: string | null
			sourceId: string
		}
	>()
	/** At most 128 held captures; each expires with the capture store's ten-minute TTL. */
	private readonly analogDeferred = new Map<
		string,
		{
			live: LiveObservation
			track: TrackSnapshot
			captureId: string | null
			at: number
		}
	>()
	/** Per closed reason: the last logged refusal's time, suppressed since, lifetime total. */
	private readonly analogRefusals = new Map<
		AnalogTrialRefusal,
		{ at: number; suppressed: number; total: number }
	>()
	/** Gated tracks that closed without ever passing the channel gate (status().analogTrials). */
	private gateNeverPassedTracks = 0

	private refuseAnalog(
		live: {
			sourceId: string
			observationId: string | null
			discoveryId: string | null
		},
		reason: AnalogTrialRefusal,
	): void {
		const safeId = (id: string | null): string | null =>
			id !== null && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : null
		const now = this.now()
		const prior = this.analogRefusals.get(reason)
		if (prior) prior.total++
		if (prior && now - prior.at < 60_000) {
			prior.suppressed++
			this.log.debug(
				{
					sourceId: safeId(live.sourceId),
					observationId: safeId(live.observationId),
					discoveryId: safeId(live.discoveryId),
					reason,
					total: prior.total,
				},
				"Analog trial refusal suppressed",
			)
			return
		}
		this.analogRefusals.set(reason, {
			at: now,
			suppressed: 0,
			total: prior?.total ?? 1,
		})
		this.log.info(
			{
				sourceId: safeId(live.sourceId),
				observationId: safeId(live.observationId),
				discoveryId: safeId(live.discoveryId),
				reason,
				activeSource: this.analogCounts.get(live.sourceId) ?? 0,
				activeTotal: this.analogJobs.size,
				activeDiscovery: [...this.analogJobs.values()].filter(
					trial =>
						trial.sourceId === live.sourceId &&
						trial.discoveryId === live.discoveryId,
				).length,
				total: prior?.total ?? 1,
				deferred: this.analogDeferred.size,
				suppressed: prior?.suppressed ?? 0,
			},
			"Analog trial refused",
		)
	}

	private deferAnalog(live: LiveObservation, track: TrackSnapshot): void {
		const pending = this.analogDeferred.get(live.observationId)
		if (pending?.captureId != null) return
		// DQ 1.4e: a retry re-enters here with the track kept at deferral; the edge flag is sticky
		// and may have risen since, so the latest snapshot decides.
		if (track.flags.edge || live.lastTrack?.flags.edge === true) {
			this.analogDeferred.delete(live.observationId)
			this.refuseAnalog(live, "edge")
			return
		}
		const port = this.deps.iqCapture
		if (!port) {
			this.refuseAnalog(live, "capture-unavailable")
			return
		}
		if (!pending && this.analogDeferred.size >= 128) {
			this.refuseAnalog(live, "deferred-full")
			return
		}
		const result = port.captureFor(
			{
				sourceId: live.sourceId,
				observationId: live.observationId,
				epoch: track.epoch,
				rfHz: track.centreHz,
				tuningTrust: track.tuningTrust,
				fromSample: track.startSample,
				reason: "detection",
			},
			`analog-${live.observationId}`,
		)
		if ("refused" in result) {
			this.refuseAnalog(live, `capture-${result.refused}`)
			if (["busy", "full", "rate-limited"].includes(result.refused))
				this.analogDeferred.set(live.observationId, {
					live,
					track,
					captureId: null,
					at: pending?.at ?? this.now(),
				})
			return
		}
		this.analogDeferred.set(live.observationId, {
			live,
			track,
			captureId: result.captureId,
			at: this.now(),
		})
		if (live.endedAt !== undefined) port.end(result.captureId)
	}

	private retryAnalog(): void {
		if (this.consumerLifecycle.admissionSealed) return
		for (const [id, pending] of this.analogDeferred) {
			const port = this.deps.iqCapture
			if (pending.captureId === null) {
				if (
					this.now() - pending.at >= IQ_CAPTURE_PREROLL_MAX_MS ||
					(pending.live.endReason !== undefined &&
						pending.live.endReason !== "quiet" &&
						pending.live.endReason !== "max-duration") ||
					this.discoveryLockedOut(pending.live.discoveryId)
				) {
					this.analogDeferred.delete(id)
					this.refuseAnalog(
						pending.live,
						this.discoveryLockedOut(pending.live.discoveryId)
							? "lockout"
							: "capture-preroll-expired",
					)
				} else this.deferAnalog(pending.live, pending.track)
				continue
			}
			if (
				!port ||
				port.holderOf(pending.captureId) === undefined ||
				this.now() - pending.at >= IQ_CAPTURE_ORPHAN_TTL_MS ||
				this.discoveryLockedOut(pending.live.discoveryId) ||
				(pending.live.endReason !== undefined &&
					pending.live.endReason !== "quiet" &&
					pending.live.endReason !== "max-duration")
			) {
				const reason =
					!port || port.holderOf(pending.captureId) === undefined
						? "capture-gone"
						: this.discoveryLockedOut(pending.live.discoveryId)
							? "lockout"
							: this.now() - pending.at >= IQ_CAPTURE_ORPHAN_TTL_MS
								? "deferred-ttl"
								: "observation-ended"
				this.analogDeferred.delete(id)
				port?.settle(pending.captureId, `analog-${id}`)
				this.refuseAnalog(pending.live, reason)
			} else if (port.view(pending.captureId))
				this.requestJobAnalog(pending.live, pending.track)
		}
	}
	private readonly captures: CaptureStore
	private readonly recorder: CaptureRecorder
	private readonly jobs = new Map<string, JobRecord>()
	private readonly drivers = new Map<string, JobDriver>()
	// Only Identify runners can hold resume. Keep their order and query trials
	// live: an earlier driver in the same tick may have changed them.
	private readonly identifyDrivers = new Map<string, IdentifyRunner>()
	/** WG2 req 13: per-job hit statistics (in memory; reset on start, dropped with the job). */
	private readonly hits = new Map<string, JobHits>()
	/** Store changes raised inside one ingest, emitted after its hits are counted (WG2 req 13.2). */
	private ingestChanges:
		| [string, StoreChange, readonly string[] | undefined][]
		| null = null
	/** WG15 DQ 8: the passive guard's windows, baselines and trials per source. */
	private readonly passiveGuard = new PassiveGuard()
	private readonly ambientObservations =
		new AmbientObservationIndex<LiveObservation>()
	private readonly live = new AmbientObservationMap(this.ambientObservations)
	private recent: LiveObservation[] = []
	/** User-deleted discovery ids a voice proof never binds or proves again (PROOF_DELETED_IDS_MAX). */
	private readonly proofDeletedIds = new Set<string>()
	/**
	 * The observation whose close the recorder is told of now (widebandAnalog.closed), with its
	 * end reason: a voice proof made inside that call (a parked session's promotion) ingests the
	 * close, since `endedAt` and `endReason` are set on the observation only after it.
	 */
	private closingProof: {
		readonly observationId: string
		readonly endReason: ObservationEndReason
	} | null = null
	private readonly bestPsd = new Map<
		string,
		{ startHz: number; binHz: number; bins: number[]; snrDb: number }
	>()
	private readonly lastConfirm = new Map<string, number>()
	/** trial choice 3a: identity pairing shared by every probe and ambient decoder, per discovery. */
	private readonly confirmMemory = new ConfirmMemory(() => this.now())
	/** WG11 req 1.7: the known protocol follows the published label. */
	private readonly knownProtocols = createKnownProtocolMemory({
		discovery: id => this.store.identityOf(id),
	})
	/** per-discovery replay trial outcomes, persisted; orders the replay trials. */
	private trialMemory: TrialMemory = new TrialMemory({ now: () => Date.now() })
	/** the bounded share of detection captures for not-yet-admitted tracks. */
	private readonly pendingCaptures = new PendingCaptureLimiter(() => this.now())
	/** WG11 req 1.4: the band-plan ranges of the sweep ISM fill, rebuilt only when the plans change. */
	private readonly bandBurstRanges = createBandRangeCache()
	private readonly persistedLeases = new Map<string, PersistedLease>()
	private unregisteredJobs: PersistedJob[] = []
	private bootJobSave: { requested: boolean } | null = null
	private readonly bootResume = new Map<string, string[]>()
	/** Boot resumes dispatched and not yet answered: a refusal for no data puts them back. */
	private readonly bootResumeInFlight = new Map<string, string>()
	/** Sources whose free lease could not be handed to a waiter for lack of data: done when data returns. */
	private readonly handBackOwed = new Set<string>()
	private readonly passiveDisabled = new Map<string, string>()
	private readonly passiveStartFailures = new LastReasons<{
		code: string
		at: string
	}>()
	private readonly leaseRefusals = new LastReasons<ScannerLeaseRefusal>()
	private readonly probeOutcomes = new Map<string, ProbeTrialBook>()
	/**
	 * probeChannel's index: probe decoder id → its request's discovery. Built from the pool's
	 * status on the first lookup after a probe starts or stops (at most maxProbes.offset +
	 * maxProbes.channel = 16 + 64 = 80 records), so a lookup between is one Map read plus the
	 * store reads that resolve the discovery (one `get`, a copy of the record; two and a
	 * `survivorOf` after a merge).
	 */
	private probeDiscoveries: Map<string, string | null> | null = null
	/** WG11 req 6.3: observations a detection capture was tried for (once each) and their capture ids. */
	private readonly iqTried = new Set<string>()
	private readonly iqCaptureLifecycle = new Map<
		string,
		{ captureId: string; sourceId: string }
	>()
	private readonly iqCaptureOf = new Map<
		string,
		{ captureId: string; sourceId: string }
	>()
	/** WG12: detection captures the port refused, or that were dropped before a result. */
	private readonly iqRefused = new Set<string>()
	/** WG12: replay applied for an observation, and whether that result decoded. */
	private readonly replaySettled = new Map<string, boolean>()
	/** True while a replay result is applied: its decode is not a live confirmation. */
	private applyingReplay = false
	/** Review m3: each queued capture's planned trials until its result (bounded, oldest evicted). */
	private readonly replayPlans = new Map<string, readonly IqReplayTrial[]>()
	/**
	 * DQ 1.4e: captures discarded because their track turned edge. A replay already running when
	 * the discard lands still ends with a result; it is dropped (bounded, oldest evicted).
	 */
	private readonly edgeFencedReplays = new Set<string>()
	/** The engine each source is attached to in the capture service. */
	private readonly iqEngines = new Map<string, SpectrumEngine>()
	/** Engine identity for the activity ranker: one id per engine object (weak, no bound needed). */
	private readonly activityEngineIds = new WeakMap<object, string>()
	private activityEngineSeq = 0
	/** Last applied decode time per discovery (service clock), least recently set dropped. */
	private readonly decodeTimes = new Map<string, number>()

	private noteDecoded(
		discoveryId: string,
		sourceId: string,
		protocol: ScannerProtocol,
	): void {
		this.decodeTimes.delete(discoveryId)
		this.decodeTimes.set(discoveryId, this.now())
		while (this.decodeTimes.size > DECODE_TIMES_MAX) {
			const oldest = this.decodeTimes.keys().next()
			if (oldest.done === true) break
			this.decodeTimes.delete(oldest.value)
		}
		const hz = this.store.get(discoveryId)?.frequencyHz
		if (hz !== undefined)
			this.feedActivity(r => r.noteDecode(sourceId, hz, protocol))
	}

	private activityEngineId(sourceId: string): string | null {
		const engine = this.spectrum.engine(sourceId)
		if (!engine) return null
		let id = this.activityEngineIds.get(engine)
		if (id === undefined) {
			id = `e${++this.activityEngineSeq}`
			this.activityEngineIds.set(engine, id)
		}
		return id
	}

	/** Feeds the ranker; a ranker failure never disturbs the pipeline. */
	private feedActivity(fn: (r: ChannelActivityRanker) => void): void {
		const r = this.deps.channelActivity
		if (!r) return
		try {
			fn(r)
		} catch (err: unknown) {
			this.log.warn(
				{ err: safeErrorFields(err) },
				"Channel activity feed failed",
			)
		}
	}

	/**
	 * History for the ranker (pulled at most every 2 s per source by the ranker): decoded
	 * discoveries and remembered replay successes in the tuned window, and the rolling-hour
	 * occupancy duty. Ages are on this service's clock.
	 */
	private activityHistory(
		sourceId: string,
		window: { lowHz: number; highHz: number },
	): {
		decodes: { hz: number; protocol: string; ageMs: number }[]
		successes: { hz: number; protocol: string; ageMs: number }[]
		occupancy: { hz: number; duty: number }[]
		analog: { hz: number; ageMs: number }[]
	} {
		const now = this.now()
		const decodes: { hz: number; protocol: string; ageMs: number }[] = []
		const successes: { hz: number; protocol: string; ageMs: number }[] = []
		// Analog FM proof the scanner already holds, within the ranker's 15 min
		// analog window: the nearest ACTIVITY_MAX_HISTORY = 512 to the window
		// centre (the store's order, |Δf| first), its own count.
		const analog: { hz: number; ageMs: number }[] = []
		// Decodes and analog proof both full: stop (successes stop with the
		// decodes, as before the analog list existed).
		const full = () =>
			decodes.length >= 512 && analog.length >= ACTIVITY_MAX_HISTORY
		const mid = (window.lowHz + window.highHz) / 2
		for (const d of this.store.activityNear(
			mid,
			(window.highHz - window.lowHz) / 2,
			sourceId,
		)) {
			if (full()) break
			// The time of the last applied decode, never the discovery's activity time.
			const decodedAt = this.decodeTimes.get(d.id)
			if (
				d.confidence !== "decoded" &&
				d.protocol === "analog-fm" &&
				(d.proof?.kind === "analog-voice" || d.proof?.kind === "analog-tone") &&
				analog.length < ACTIVITY_MAX_HISTORY
			) {
				// A malformed or future proof time is no evidence.
				const ageMs = now - Date.parse(d.proof.at)
				if (
					Number.isFinite(ageMs) &&
					ageMs >= 0 &&
					ageMs < ACTIVITY_WARM_HOLD_MS
				)
					analog.push({ hz: d.frequencyHz, ageMs })
			}
			if (
				d.confidence === "decoded" &&
				decodedAt !== undefined &&
				decodes.length < 512
			)
				decodes.push({
					hz: d.frequencyHz,
					protocol: d.protocol,
					ageMs: Math.max(0, now - decodedAt),
				})
			for (const t of this.trialMemory.view(d.id))
				if (t.lastDecodedAt !== undefined && successes.length < 512)
					successes.push({
						hz: d.frequencyHz,
						protocol: t.protocol,
						ageMs: Math.max(0, now - t.lastDecodedAt),
					})
		}
		const occupancy: { hz: number; duty: number }[] = []
		const occ = this.spectrum.occupancyQuery(
			sourceId,
			{ startHz: window.lowHz, endHz: window.highHz },
			3_600_000,
		)
		for (const b of occ?.buckets ?? []) {
			if (occupancy.length >= 512) break
			if (b.observedMs > 0)
				occupancy.push({
					hz: b.startHz + occ!.bucketHz / 2,
					duty: b.activeMs / b.observedMs,
				})
		}
		return { decodes, successes, occupancy, analog }
	}
	private readonly frequencyErrors = new Map<
		string,
		{ hz: number; ppm: number; n: number }
	>()
	/** R3: front-end overload hint windows, read at the status cadence. */
	private readonly overloadHints = new OverloadHintTracker()
	/** Latest block summary per source (identify measurements when no track resolved, § 10.8). */
	private readonly lastSummaries = new Map<string, BlockSummary>()
	/** Per source: track events of streams below this one are late (the stream ended, R2). */
	private readonly streamFloor = new Map<string, number>()
	private readonly lateVeto = new WeakMap<LiveObservation, () => void>()
	private readonly closedTracks = new Set<string>()
	/** Each live observation's transmission claim (only with a `transmissions` port). */
	private readonly liveTx = new Map<
		string,
		{ txId: string; claimant: number }
	>()
	/**
	 * A track closed `max-duration`: its trackId → its txId (≤ ROLLOVER_TX_KEEP, each at most
	 * ROLLOVER_TX_MAX_AGE_MS old). Only with a `transmissions` port.
	 */
	private readonly rolloverTx = new Map<string, Remembered>()
	/** A rollover successor's trackId → its predecessor's (same bounds). */
	private readonly rolloverOf = new Map<string, Remembered>()
	/** Registry calls that threw (claim, end, attach): the observation goes on without an id. */
	private txPortFailures = 0
	private passiveChain: Promise<void> = Promise.resolve()
	/** Maintenance and passive-cost checks started by the tick (finding 5). */
	private readonly background = new Set<Promise<void>>()
	private overrides: RuntimeSettingsOverrides = {}
	private effective: EffectiveScannerSettings
	private disk: "ok" | "disk-low" = "ok"
	/** The load-time folder migration's counts (status `folders`); null until it ran. */
	private folderMigration: NonNullable<ScannerStatus["folders"]> | null = null
	private dirty = false
	/** False when the persisted state could not be read: the journal and snapshot are not written this run. */
	private stateLoaded = false
	private stateIssue: ScannerStatus["stateIssue"]
	private readonly reading = new AbortController()
	readonly unavailable = new Set<string>()
	private recordingRecoveryHealthy = false
	/** Exact prepared/inverse entries only; the normal mutation listener remains the sole writer. */
	private readonly recordingAppends = new Map<
		Parameters<ScannerPersistence["append"]>[0],
		Promise<number> | null
	>()
	/**
	 * False when even jobs, settings and engine state could not be read (`loadConfig` rejected): their
	 * files are never written this run, and sweeps and settings changes are refused (503).
	 */
	private configLoaded = true
	/** Lease arbitration per source, serialised (P16). */
	private readonly arbitrations = new Map<string, Promise<void>>()
	/** Queued arbitration per source and its candidate filter; null = all waiters (R3). */
	private readonly arbitrationQueued = new Map<
		string,
		((r: JobRecord) => boolean) | null
	>()
	/** A sweep displaced in an earlier operator generation must wait for idle or explicit resume. */
	private readonly displaced = new WeakMap<JobRecord, number>()
	/** A rejected held-rate plan stays usable at its original rate. Edits replace the plan. */
	private readonly refusedPlans = new WeakMap<
		HopPlan,
		{ rate: number; dcGuardHz: number; ppmMargin: number; at: number }
	>()
	private timer: NodeJS.Timeout | null = null
	/**
	 * Monotonic ms for the snapshot cadence, so a wall-clock step back cannot delay snapshots
	 * (`savedAt` in the snapshot stays wall time).
	 */
	private snapshotClock: () => number = () => performance.now()
	/** Deadline slicing of the journal replay at start-up (8 ms slices); tests inject a fake. */
	private loadSliceClock: () => SliceClock = () => deadlineSliceClock()
	/** Start of the last snapshot on `snapshotClock`; none yet: the first is due at once. */
	private lastSnapshotAt = Number.NEGATIVE_INFINITY
	/** The cadence snapshot still being written: no second clone + stringify while it lags. */
	private snapshotInFlight = false
	/** A journal hole asked for a snapshot sooner than the journal trigger or the age ceiling. */
	private snapshotRequested = false
	/** Consecutive failed snapshots, for the failure retry (`snapshotRetryMs`); 0 after a success. */
	private snapshotFailures = 0
	/**
	 * Consecutive successful hole snapshots in this episode (`holeSnapshotSpacingMs`) and when the
	 * last one ended; a hole requested `HOLE_STREAK_RESET_MS` after it starts a new episode.
	 */
	private holeStreak = 0
	private lastHoleCoveredAt = Number.NEGATIVE_INFINITY
	/**
	 * The last snapshot was deferred by the main-thread rest (its worker request overflowed or its
	 * commit failed): the retry is a main-thread build, so the rest applies to it.
	 */
	private snapshotNeedsMain = false
	/**
	 * The last main-thread snapshot build (`persistence.mainSnapshotBuild`): its synchronous time and
	 * when it ended, which the cadence's duty budget spaces the next main-thread snapshot from.
	 */
	private mainSnapshotBuildMs = 0
	private mainSnapshotEndAt = 0
	/** Maintenance still running behind a slow disk: the next one waits for it. */
	private maintenanceInFlight = false
	private lastMaintenanceAt = 0
	/** requestRetentionSoon: when it last brought maintenance forward (-∞: never). */
	private earlyRetentionAt = Number.NEGATIVE_INFINITY
	private lastStatusAt = 0
	private lastStatusJson = ""
	private startupAttempted = false
	private started = false
	private startPromise: Promise<void> | null = null

	constructor(private readonly deps: ScannerServiceDeps) {
		super()
		deps.channelActivity?.setHistory((sourceId, window) =>
			this.started ? this.activityHistory(sourceId, window) : null,
		)
		// WG11 req 6.7: the replay shapes come from the probe channel requests this module owns.
		deps.iqCapture?.setShapes(probeReplayShapes())
		if (
			deps.construction &&
			deps.channelOwnership &&
			deps.construction !== deps.channelOwnership.construction
		)
			throw new WaveKitError(
				"Scanner construction owner mismatch",
				"SCANNER_OWNER_MISMATCH",
			)
		const external = deps.construction ?? deps.channelOwnership?.construction
		this.consumerLifecycle = external ?? new ScannerLifecycleOwner()
		this.channelTier = Object.freeze({
			enabled: deps.channelTier?.enabled ?? false,
			minMs: deps.channelTier?.minMs ?? 500,
		})
		if (
			!Number.isInteger(this.channelTier.minMs) ||
			this.channelTier.minMs < 300 ||
			this.channelTier.minMs > 2000
		)
			throw new WaveKitError(
				"Invalid scanner channel tier",
				"SCANNER_CHANNEL_TIER_INVALID",
			)
		if (
			!this.consumerLifecycle.ownCleanup("service", () =>
				this.cleanupServiceComponents(),
			) ||
			!this.consumerLifecycle.ownCleanup("probes", async () => {
				await this.drainProbeComponents()
				return { ok: true }
			}) ||
			!this.consumerLifecycle.ownCleanup(
				"tap",
				async () => this.channelTaps?.stop() ?? { ok: true },
			) ||
			!this.consumerLifecycle.ownCleanup("producer", async () => {
				const results = (await this.channelProducers?.stop()) ?? []
				return results.some(result => !result.componentClosed)
					? {
							ok: false,
							state: "failed",
							detail: "Scanner analog producer cleanup failed",
						}
					: { ok: true }
			}) ||
			!this.consumerLifecycle.ownCleanup("grants", async () => {
				let outcome: CleanupOutcome = { ok: true }
				try {
					if (this.channelTaps) outcome = await this.channelTaps.stop()
				} catch {
					outcome = {
						ok: false,
						state: "unknown",
						detail: "Scanner channel component cleanup unknown",
					}
				}
				const retained: (() => void)[] = []
				for (const off of this.channelSubscriptions) {
					try {
						off()
					} catch {
						retained.push(off)
						if (outcome.ok)
							outcome = {
								ok: false,
								state: "unknown",
								detail: "Scanner channel subscription cleanup unknown",
							}
					}
				}
				this.channelSubscriptions.splice(
					0,
					this.channelSubscriptions.length,
					...retained,
				)
				return outcome
			})
		)
			throw new WaveKitError(
				"Scanner cleanup ownership unavailable",
				"SCANNER_OWNER_UNAVAILABLE",
			)
		try {
			this.log = createComponentLogger(deps.logger, "ScannerService")
			this.now = deps.now ?? Date.now
			this.storageDir =
				deps.settings.storage.dir || join(deps.stateDir, "scanner")
			this.trialMemory = new TrialMemory({
				dir: this.storageDir,
				logger: this.log,
				now: () => this.now(),
				canWrite: () => !this.stateIssue && !this.ownershipLost(),
			})
			this.effective = mergeScannerSettings({
				config: deps.settings,
				sources: deps.sourceConfigs,
				overrides: {},
			})
			const storage = {
				dir: this.storageDir,
				logger: deps.logger,
				now: this.now,
				// The retention pass's guard, for the prunes a write past the journal cap queues too:
				// after a lost lock, batches already queued must not delete a new owner's lines.
				canPrune: () => this.stateLoaded && !this.ownershipLost(),
				canPublish: () => !this.ownershipLost(),
				// The recording keep store (RecordingKeepStore, `<stateDir>`) goes into the backup's outside/.
				backup: { keepsFile: join(deps.stateDir, RECORDING_KEEPS_FILE_NAME) },
			}
			this.persistence = deps.persistence ?? new ScannerPersistence(storage)
			this.spectrum = new SpectrumService({
				sources: deps.sources,
				routing: deps.routing,
				tuner: deps.tuner,
				sourceConfigs: deps.sourceConfigs,
				settings: () => this.settings(),
				tuning: sourceId => this.engineTuning(sourceId),
				// Engine state keeps the config-load gate (Task 35): never written when jobs and settings could not be read.
				persistence: this.learnedPersistence(deps, {
					writeEngine: (sourceId, state) =>
						this.writeEngineState(sourceId, state),
					loadEngine: sourceId => this.persistence.loadEngine(sourceId),
					// Occupancy keeps the same gate (S1-B final review, Info 2).
					writeOccupancy: (sourceId, state) =>
						this.configLoaded && !this.ownershipLost()
							? this.persistence.writeOccupancy(sourceId, state)
							: Promise.resolve(false as const),
					loadOccupancy: sourceId => this.persistence.loadOccupancy(sourceId),
				}),
				logger: deps.logger,
				now: this.now,
				engineHost: deps.engineHost ?? "thread",
				...(deps.hostCentre ? { hostCentre: deps.hostCentre } : {}),
				...(deps.spectrumBinsCap ? { binsCap: deps.spectrumBinsCap } : {}),
				engineRemoved: engine => this.widebandAnalog.engineRemoved(engine),
				// From the open, so the pool's lag guard sees every stream boundary (Task 34).
				engineCreated: (sourceId, engine) => {
					// This hook runs BEFORE engine.start; revoke queued capabilities before extra work.
					this.channelEngineStarts.set(sourceId, engine)
					this.invalidateChannelAdmission()
					this.probes.watchEngine(sourceId, engine)
					// Before synthetic closes can drain, even when only a display remains.
					const onStream = (_stream: number, reason: EngineStreamReason) => {
						if (reason === "restart") this.widebandAnalog.endStream(engine)
					}
					const onIncomplete = () =>
						this.widebandAnalog.reportsIncomplete(engine)
					engine.prependListener("stream", onStream)
					engine.on("reports-incomplete", onIncomplete)
					// WG11 batch review R1 3: any stop of this engine (job release, display close, source
					// removal) detaches it from the capture service, not only a fatal failure.
					if (deps.iqCapture)
						engine.on("stream", (_stream: number, reason: string) => {
							if (reason === "stop") this.detachIqEngine(sourceId, engine)
						})
					return () => {
						engine.off("stream", onStream)
						engine.off("reports-incomplete", onIncomplete)
					}
				},
			})
			// WG11 req 5.3: frame tracks carry the scanner's identity of a live track (null-safe,
			// owned here so the entry-point composition is unchanged).
			this.spectrum.setTrackIdentityLookup((sourceId, trackId) =>
				this.trackIdentity(sourceId, trackId),
			)
			this.store = new DiscoveryStore({
				maxDiscoveries: deps.settings.storage.maxDiscoveries,
				now: this.now,
				newId: () => ulid(this.now()),
				rasters: (sourceId, hz) => this.rastersAt(sourceId, hz),
				channelRasters: (sourceId, hz) => this.channelRastersAt(sourceId, hz),
				hintScope: () => ({
					region: this.deps.region,
					ranges: withScannerOverlays(
						(
							this.deps.bandplans?.() ?? builtinBandplansFor(this.deps.region)
						).flatMap(p => p.ranges),
					),
				}),
				logger: this.log,
				observationOpen: (id: string) => this.isOpenObservation(id),
				...(deps.recordingProtection
					? {
							discoveryHoldsKept: (id: string) =>
								deps.recordingProtection
									? holdsKeptWithAliases(
											deps.recordingProtection,
											alias => this.store.aliasesOf(alias),
											id,
										)
									: true,
						}
					: {}),
			})
			this.evidence = new EvidenceStore({
				dir: this.storageDir,
				caps: storageCaps(deps.settings),
				logger: deps.logger,
				now: this.now,
				isDiscoveryLive: id => this.store.has(id),
				// The keep retention reads (maintenance: operator.keep), live for admission eviction.
				// An alias folder (a merged-away id) is its survivor's: kept when the survivor is.
				isDiscoveryKept: id =>
					this.store.isKept(this.store.aliasOwner(id) ?? id),
				aliases: {
					aliasOwner: id => this.store.aliasOwner(id),
					aliasesOf: id => this.store.aliasesOf(id),
					releaseAliases: id => this.store.releaseAliases(id),
					heldFileNames: (id, removing) =>
						this.store.heldFileNames(id, removing),
					heldRecordingListers: id => this.store.heldRecordingListers(id),
					heldRecordingHolders: id => this.store.heldRecordingHolders(id),
					heldRecordingOwner: id => this.store.heldRecordingOwner(id),
					heldRecordingHolder: id => this.store.heldRecordingHolder(id),
					heldFolderUnknown: id => this.store.heldFolderUnknown(id),
				},
				...(deps.recordingProtection
					? { protection: deps.recordingProtection }
					: {}),
			})
			// A merge past the alias bound never releases an alias that owns a folder on disk.
			this.store.setFolderLookup(id => this.evidence.folders.holds(id))
			// WG10 req 1.6: a capacity eviction removes the evicted folders like an inactive prune.
			this.store.on("evicted", this.onStoreEvicted)
			// No recording is removed while a pre-migration backup is still linking recordings in.
			this.evidence.setDeletionGate(() => this.persistence.backupPending())
			this.recordingDeleter = createScannerRecordingDeleter({
				evidence: this.evidence,
				discovery: this.store,
				logger: deps.logger,
			})
			this.evidence.configureAnalog({
				authorityHealthy: () =>
					this.stateLoaded && this.recordingRecoveryHealthy,
				// Effective channel consumer adoption is separately gated. No grant is inferred here.
				bindingLive: binding =>
					(this.channelProducerAdopted &&
						this.channelProducers?.bindingLive(binding) === true) ||
					this.widebandAnalog?.bindingLive(binding) === true,
				association: (discoveryId, observationId, binding) =>
					this.store.recordingAssociation(discoveryId, observationId, binding),
				// A finalized file outlives its observation: it follows its folder's live owner.
				retainedOwner: (discoveryId, observationId, alias) =>
					this.store.retainedRecordingOwner(discoveryId, observationId, alias),
				prepare: metadata =>
					this.acknowledgeRecordingMutation(beforeEmit => {
						this.store.prepareRecording(metadata, beforeEmit)
					}),
				inverse: operationId =>
					this.acknowledgeRecordingMutation(beforeEmit => {
						this.store.removePreparedRecording(operationId, beforeEmit)
					}),
				buildCommitPlan: operationId =>
					this.store.buildRecordingCommitPlan(operationId),
				commitPlanCurrent: plan => this.store.recordingCommitPlanCurrent(plan),
				publishCommit: (plan, extra) => {
					try {
						this.store.publishRecordingCommit(plan)
					} finally {
						// The commit is irrevocable here (after any provisional hold): never a discarded file.
						this.emitRecordingKept(plan, extra)
					}
				},
			})
			// Copy (ghost) detection over the kept files: the store writes its sidecars, its removals
			// reach the detector and its mark changes the recordings catalogue (`recording-copy-changed`,
			// `recording-copies-loaded` once recovery loaded the marks).
			const copies = new CopyDetector({
				write: (operationId, copy) =>
					this.evidence.writeCopy(operationId, copy),
				logger: deps.logger,
			})
			// An analog admission's eviction removed files: the same as retention's `deleted`.
			this.evidence.onRecordingsEvicted(artifacts => {
				this.recordingsRemoved(artifacts)
			})
			this.evidence.onAnalogNotice(n => {
				if (n.kind === "removed") copies.forget(n.operationId)
				else if (n.kind === "copies-loaded")
					this.emit("recording-copies-loaded")
				else this.emit("recording-copy-changed", n.alias)
			})
			this.widebandAnalog = new WidebandAnalogRecorder({
				copies,
				rasterOf: (sourceId, hz, obwHz) =>
					this.rasterFit(sourceId, hz, obwHz ?? null),
				// A classed, voiced session the store never admitted proves its own discovery.
				proveVoice: request => this.proveVoice(request),
				engine: sourceId => this.spectrum.engine(sourceId),
				settings: () => ({
					...this.settings().hold,
					cpuBudgetCores: this.settings().cpuBudgetCores,
					ringSeconds: this.settings().ringSeconds,
					admission: this.settings().admission,
				}),
				beginAnalog: input => this.beginAnalogRecording(input),
				...(this.deps.transmissions
					? {
							txOf: (observationId: string) =>
								this.deps.transmissions?.openTxOf(`obs:${observationId}`) ??
								null,
							txRefusal: (observationId: string, code: TxRefusalCode) => {
								this.deps.transmissions?.noteRefusal(
									`obs:${observationId}`,
									code,
								)
							},
						}
					: {}),
				// The store's analog operations over all sources (its overall limit).
				analogActive: () => this.evidence.analogActiveCount,
				// And per source, the channel tier's included (the store's per-source limit).
				analogActiveOn: sourceId => this.evidence.analogActiveCountOn(sourceId),
				recordTone: (observationId, ctcssHz, at) =>
					void this.store.recordAnalog(
						observationId,
						widebandToneEvidence(ctcssHz, at),
					),
				// Recordings share the probes' and live audio's CPU budget (cpuBudgetCores).
				reserveCores: cores => this.probes.reserveExternal(cores),
				// The efficiency gate's CPU reading: more voices at once only while it reads calm.
				recordingCpu: () => this.deps.recordingCpu?.() ?? null,
				tuningRefused: sourceId => this.tuningRefused(sourceId, "recording"),
				// The decoded label (and its decode's time) of a discovery, or of the live one it
				// was merged into.
				decodedLabel: discoveryId => ownerDecoded(this.store, discoveryId),
				// Its standing prior (any time; co-channel included): refuses, holds or keeps a file,
				// with the owner's analog FM replay trials (a channel they never heard voice on).
				voicePrior: discoveryId => {
					// Live jobs write the final trial row before recordAnalog.
					// The capture lifecycle spans queueing through applyReplayResult.
					const prior = this.store.voicePrior(
						discoveryId,
						id =>
							this.analogDeferred.has(id) ||
							this.analogJobs.has(id) ||
							this.iqCaptureLifecycle.has(id) ||
							this.widebandAnalog.tonePending(id),
					)
					if (prior === undefined) return null
					const owner = prior.id ?? discoveryId
					return {
						...prior,
						// The owner's trials; a linked co-channel partner's trial that heard counts.
						analogTrials: () =>
							analogTrialsHeard(
								this.trialMemory.analogFmTrials(owner),
								(prior.partnerIds ?? []).map(id =>
									this.trialMemory.analogFmTrials(id),
								),
							),
						// The owner's own trials alone (the class by speech: trialsVoiceChannel).
						ownAnalogTrials: () =>
							analogTrialsHeard(this.trialMemory.analogFmTrials(owner)),
					}
				},
				logger: deps.logger,
				now: this.now,
			})
			this.captures = new CaptureStore({
				dir: join(this.storageDir, "captures"),
				logger: deps.logger,
				now: this.now,
			})
			this.recorder = new CaptureRecorder({
				store: this.captures,
				engines: sourceId => this.spectrum.engine(sourceId),
				diskOk: () => this.disk === "ok",
				logger: deps.logger,
				now: this.now,
			})
			// Each capture can be ~100 MB: enforce the cap at once, not only at the 5 min maintenance.
			// DQ 10.3: a committed or discarded burst capture no longer holds its discovery.
			this.recorder.on("discarded", (observationId: string) =>
				this.burstInFlight.delete(observationId),
			)
			this.recorder.on("captured", (capture: { observationId: string }) => {
				this.burstInFlight.delete(capture.observationId)
				if (this.persistence.retentionPaused) return
				const retain = (): Promise<unknown> =>
					this.captures.retention(
						this.settings().storage.maxCapturesMb * 1024 * 1024,
					)
				// Captures are linked into a pending state backup too: none is removed before.
				const gate = this.persistence.backupPending()
				;(gate ? gate.then(retain) : retain()).catch((err: unknown) =>
					this.log.warn({ err }, "Capture retention failed"),
				)
			})
			this.arbiter = new TunerArbiter({
				ownConstructorListener: this.ownConstructorListener,
				tuner: deps.tuner,
				sources: deps.sources,
				epochs: sourceId => this.spectrum.engine(sourceId),
				settings: () => this.settings(),
				link: sourceId => {
					const cfg = deps.sourceConfigs.find(c => c.id === sourceId)
					return cfg ? linkOf(cfg) : "network"
				},
				persistLease: (sourceId, lease) => this.onPersistLease(sourceId, lease),
				impactSources: {
					liveDemod: deps.liveDemod,
					digitalVoice: deps.digitalVoice,
					decoders: deps.decoders,
				},
				scannerJobsOn: (sourceId, except) =>
					[...this.jobs.values()]
						.filter(
							j =>
								j.spec.sourceId === sourceId &&
								!j.passive &&
								j.id !== except &&
								!isTerminal(j.state) &&
								// For a job's own resume: a sweep already blocked on
								// resume has no lease or automatic return to interrupt.
								// One being resumed keeps that reason after it took the lease.
								!(
									except !== undefined &&
									j.spec.mode === "sweep" &&
									j.state === "paused" &&
									j.reason === "resume-blocked" &&
									this.arbiter.holder(sourceId)?.jobId !== j.id
								),
						)
						.map(j => j.id),
				// Ruling R1: `preempted-job` is invalid from `starting`; the new job gets 409 and retries.
				canHandOver: jobId => this.jobs.get(jobId)?.state !== "starting",
				logger: deps.logger,
				now: this.now,
			})
			this.probes = new ProbePool({
				ownConstructorListener: this.ownConstructorListener,
				decoders: deps.decoders,
				digitalVoice: deps.digitalVoice,
				engines: sourceId => this.spectrum.engine(sourceId),
				settings: () => this.settings(),
				transports: [
					...(deps.transports ?? [offsetTransport]),
					...(deps.iqCapture ? [createReplayTransport(deps.iqCapture)] : []),
				],
				cpu: {
					get normalisedPercent() {
						return deps.cpuMeter?.normalisedPercent ?? null
					},
				},
				engineCount: () => this.spectrum.sourceIds().length,
				storageDir: this.storageDir,
				allocatePort: () => this.allocatePort(),
				logger: deps.logger,
				now: this.now,
				confirm: {
					memory: this.confirmMemory,
					scopeOf: req => this.probeConfirmScope(req),
				},
			})
			this.ambient = new AmbientEvidence({
				decoders: deps.decoders,
				targetOf: (id, sourceId) => this.ambientTarget(id, sourceId),
				epochOf: sourceId =>
					this.spectrum.engine(sourceId)?.currentEpoch().epoch ?? null,
				logger: deps.logger,
				now: this.now,
				sampleRateOf: sourceId => deps.sources.getCaps(sourceId)?.sampleRate,
				centreOf: sourceId => deps.sources.getCaps(sourceId)?.centerFreq,
				...(deps.ambientTrust ? { tuningTrustOf: deps.ambientTrust } : {}),
				confirm: {
					memory: this.confirmMemory,
					scopeOf: ctx => this.ambientConfirmScope(ctx),
				},
			})
			this.channelTaps = deps.channelOwnership
				? new ChannelTaps({
						channels: deps.channels,
						ownership: deps.channelOwnership,
						profile: deps.channelProfile,
						maxSources: Math.max(1, deps.sourceConfigs.length),
						now: () => performance.now(),
					})
				: undefined
			this.channelProducers = new RecordingProducers({
				enabled: this.channelTier.enabled,
				profileReady: Boolean(
					deps.channelProfile && deps.channelOwnership?.ledger,
				),
				adoptionReady: this.channelProducerAdopted,
				maxOwners: Math.max(1, deps.sourceConfigs.length),
				isCurrentCommitted: identity => {
					const owner = this.channelRecordingOwners.get(identity.token)
					return (
						owner !== undefined &&
						owner.identity.provider === identity.provider &&
						identity.provider === deps.channels &&
						owner.tap.current &&
						Object.entries(owner.identity.binding).every(
							([key, value]) => Reflect.get(identity.binding, key) === value,
						)
					)
				},
				beginAnalogComponent: identity =>
					this.channelRecordingOwners.get(identity.token)?.tap.beginAnalog() ===
					true,
				beginAnalog: input => this.beginAnalogRecording(input),
				releaseLogical: identity =>
					this.channelRecordingOwners
						.get(identity.token)
						?.tap.releaseLogical() ??
					Promise.reject(
						new WaveKitError(
							"Scanner recording owner missing",
							"SCANNER_CHANNEL_CLEANUP_PENDING",
						),
					),
			})
			if (deps.channelOwnership) {
				this.channelSubscriptions.push(
					deps.channelOwnership.observer.subscribeGrants(handle => {
						if (this.consumerLifecycle.admissionSealed) handle.cancel()
					}),
				)
				this.channelSubscriptions.push(
					deps.channelOwnership.observer.subscribeEnded(() => {
						this.channelTaps?.tick()
					}),
				)
			}
			if (!external) this.consumerLifecycle.completeConstruction({ ok: true })
		} catch (error) {
			if (!external) {
				this.consumerLifecycle.completeConstruction({
					ok: false,
					state: "failed",
					detail: "Scanner construction failed",
				})
				void this.consumerLifecycle
					.beginStop()
					.producerSettled.catch(() => undefined)
			}
			throw error
		}
	}

	get enabled(): boolean {
		return this.settings().enabled
	}

	settings(): ScannerSettings {
		return this.effective.settings
	}

	// === lifecycle ===

	start(): Promise<void> {
		if (this.consumerLifecycle.admissionSealed)
			return Promise.reject(
				new WaveKitError("Scanner admission is sealed", "SCANNER_STOPPED"),
			)
		if (this.startPromise) return this.startPromise
		if (this.started) return Promise.resolve()
		this.startupAttempted = true
		this.started = true
		this.startPromise = this.startUp()
			.then(() => {
				if (!this.stateIssue) this.startReplayQueue()
			})
			.catch((err: unknown) => {
				// The caller stops a scanner whose start failed, which disposes the arbiter (S1-B final
				// review, Info 3): say plainly that no persisted lease is restored this boot (H4).
				this.log.error(
					{ err, pendingLeases: [...this.persistedLeases.keys()] },
					"Scanner start failed: crash recovery of persisted tuner leases does not run this boot; a tuner may stay on a scan frequency until the next start",
				)
				throw err
			})
		return this.startPromise
	}

	private async startUp(): Promise<void> {
		this.stateIssue = this.deps.stateIssue
		if (!this.deps.startupBackup)
			this.stateIssue ??= await startupStateIssue(this.storageDir)
		if (!this.deps.persistence)
			this.stateIssue ??= await this.persistence.checkHistory(
				this.reading.signal,
			)
		if (this.consumerLifecycle.admissionSealed) {
			this.configLoaded = false
			return
		}
		if (!this.stateIssue || this.deps.startupBackup) {
			const backup = await this.persistence.prepareBackup(
				this.deps.startupBackup,
			)
			if (backup.kind === "pending" || backup.kind === "skipped")
				this.stateIssue = "state-marker-unavailable"
			if (backup.kind === "pending")
				void this.stateBackupSettled()
					.then(() => this.emitStatus(true))
					.catch((err: unknown) =>
						this.log.warn({ err }, "Could not report scanner backup completion"),
					)
		}
		this.stateIssue ??= await this.persistence.secureHistory(this.reading.signal)
		if (this.stateIssue) {
			await this.trialMemory.load()
			// No job starts, leases, timers, recovery or recording listeners. Spectrum keeps its
			// normal read ports, but both learned-state and shutdown writes stay gated.
			this.configLoaded = false
			this.store.off("evicted", this.onStoreEvicted)
			const { jobs, settings } = await this.persistence.readOnlyConfig()
			if (settings) this.applyOverrides(settings)
			else this.unavailable.add("settings")
			if (jobs) {
				for (const job of jobs as PersistedJob[])
					this.restoreJob(
						isTerminal(job.state)
							? job
							: { ...job, state: "paused", reason: "core-restart" },
					)
			} else this.unavailable.add("jobs")
			this.unavailable.add("captures")
			this.unavailable.add("discoveries")
			try {
				const data =
					this.stateIssue === "state-unreadable"
						? this.persistence.takeSalvage()
						: await this.persistence.readOnlyDiscoveries(this.reading.signal)
				if (data) {
					await this.store.restoreInSlices(data.snapshot)
					const slice = this.loadSliceClock()
					for (const entry of data.entries) {
						if (slice.due()) await slice.yield()
						this.store.replay(entry)
					}
					this.unavailable.delete("discoveries")
				}
			} catch {
				// Keep the spectrum available even when history cannot be read.
			}
			return this.spectrum.start()
		}
		this.startLiveAudioEvidence()
		// A restarted service must not publish during its new recovery barrier.
		this.store.stopAnchorExpiry()
		this.store.off("change", this.onStoreChange)
		let loaded: LoadedState
		await this.trialMemory.load()
		try {
			loaded = await this.persistence.load()
			this.stateLoaded = true
		} catch (err) {
			// The spectrum service and new jobs still start (S1-A Task 16 carry). The persistence refuses
			// journal and snapshot writes until a load succeeds, which keeps the unread files intact.
			this.log.error(
				{ err, storageDir: this.storageDir },
				"Reading the scanner state failed; starting without discoveries, and without the discovery journal and snapshot this run",
			)
			loaded = emptyLoadedState()
			try {
				loaded = { ...loaded, ...(await this.persistence.loadConfig()) }
			} catch (configErr) {
				this.configLoaded = false
				this.log.error(
					{ err: configErr, storageDir: this.storageDir },
					"Reading the scanner jobs and settings failed; they are not written this run, and sweeps and settings changes are refused",
				)
			}
		}
		// Shutdown saves even after a failed start. Keep the input until registration completes.
		this.unregisteredJobs = loaded.jobs
		// A lease whose job was deleted is persisted unattached: its recovery still runs (H4).
		const leases = [
			...loaded.jobs.flatMap(j => (j.lease ? [j.lease] : [])),
			...loaded.leases,
		]
		for (const lease of leases) this.persistedLeases.set(lease.sourceId, lease)
		this.recordingRecoveryHealthy =
			this.stateLoaded && this.persistence.recoveryHealth() === "healthy"
		this.evidence.recovery = this.persistence.recovery
		const publicSnapshot = {
			discoveries: loaded.discoveries,
			observations: loaded.observations,
			corrections: loaded.corrections,
			...(loaded.aliases ? { aliases: loaded.aliases } : {}),
			...(loaded.heldRecordings
				? { heldRecordings: loaded.heldRecordings }
				: {}),
			...(loaded.heldOverflow ? { heldOverflow: loaded.heldOverflow } : {}),
		}
		try {
			// In slices with event-loop turns between them (SCANNER_LOAD_SLICE_ITEMS): a large
			// store must not hold the main thread while other services start beside it.
			await this.store.restoreInSlices({
				...publicSnapshot,
				...(loaded.recordingOperations
					? { recordingOperations: loaded.recordingOperations }
					: {}),
			})
		} catch (err: unknown) {
			this.recordingRecoveryHealthy = false
			this.log.warn(
				{ err },
				"Scanner recording authority could not be restored",
			)
			// Preserve S1's public fallback; it is never evidence of Task42 authority.
			this.store.restore(publicSnapshot)
		}
		// In deadline slices (SCANNER_LOAD_SLICE_MS): one entry can cost ~0.3 ms, so a count bounds nothing.
		const slice = this.loadSliceClock()
		for (const entry of loaded.entries) {
			if (slice.due()) await slice.yield()
			try {
				this.store.replay(entry)
			} catch (err: unknown) {
				this.recordingRecoveryHealthy = false
				this.log.warn(
					{ err },
					"Scanner recording journal authority is unavailable",
				)
			}
		}
		// Recovery inverses need the sole append writer before any public change listener.
		this.store.off("mutation", this.onStoreMutation)
		this.store.on("mutation", this.onStoreMutation)
		// WG15 DQ 7.3 to 7.6: consolidate legacy duplicates before any ingest (journaled, resumable).
		if (this.stateLoaded) await this.consolidateAtLoad()
		if (loaded.droppedLines > 0)
			this.log.warn(
				{ droppedLines: loaded.droppedLines },
				"Dropped torn journal lines",
			)
		this.applyOverrides(loaded.settings)
		// § 7.4: report the restored estimate; re-keying waits for the next decoded upgrade (rasters need the jobs).
		for (const cfg of this.deps.sourceConfigs)
			this.updateFrequencyError(cfg.id, { rekey: false })
		// Before analog recovery: a migrated folder's WAV is re-attached, not quarantined.
		await this.migrateOrphanFolders()
		await this.evidence
			.recoverAnalog()
			.then(results => {
				const quarantined = results.filter(
					result => result.status === "quarantined",
				).length
				if (quarantined > 0)
					this.log.warn(
						{ quarantined },
						"Scanner recording recovery quarantined artifacts",
					)
				// One line per quarantined operation (schema-validated ids, a closed reason), at most
				// QUARANTINE_LOG_LINES per recovery; the rest as one suppressed count.
				const items = this.evidence.analogQuarantine()
				for (const item of items.slice(0, QUARANTINE_LOG_LINES))
					this.log.warn(
						{
							operationId: item.operationId,
							discoveryId: item.discoveryId,
							reason: item.reason,
						},
						"Scanner recording quarantined",
					)
				if (items.length > QUARANTINE_LOG_LINES)
					this.log.warn(
						{ suppressed: items.length - QUARANTINE_LOG_LINES },
						"Scanner recording quarantine lines suppressed",
					)
				if (!this.evidence.analogAuthorityReady)
					this.log.warn(
						"Scanner recording inventory or authority is unavailable",
					)
			})
			.catch((err: unknown) => {
				this.recordingRecoveryHealthy = false
				this.log.warn({ err }, "Scanner recording recovery is unavailable")
			})
		// Probes are never persisted: recordings/dv/probe-* folders are crash leftovers (before any probe starts).
		await this.evidence
			.removeOrphanProbeDirs()
			.catch((err: unknown) =>
				this.log.warn({ err }, "Orphaned probe folder cleanup failed"),
			)
		this.store.on("change", this.onStoreChange)
		this.store.startAnchorExpiry()
		this.spectrum.on("pipeline", this.onSpectrumPipeline)
		this.spectrum.on("stream", this.onEngineStream)
		this.spectrum.on("released", this.onEngineReleased)
		this.spectrum.on("fatal", this.onEngineFatal)
		await this.spectrum.start()
		// A deferred backup can still need a capture that has no sidecar yet.
		await this.captures
			.init(!this.persistence.backupPending())
			.catch((err: unknown) =>
				this.log.warn({ err }, "Reading the burst captures failed"),
			)
		this.arbiter.on("lease-lost", this.onLeaseLost)
		this.arbiter.on("operator-takeover", this.onOperatorTakeover)
		this.arbiter.on("source-down", this.onSourceDown)
		this.arbiter.on("source-up", this.onSourceUp)
		this.arbiter.on("recovered", this.onRecovered)
		this.deps.sources.on("source-removed", this.onSourceRemoved)
		// Boot-time caps are absent until SourceManager.connect(): passive jobs are (re)built when a source becomes usable.
		this.deps.sources.on("connected", this.onSourceConnected)
		this.deps.sources.on("caps-changed", this.onCapsChanged)
		this.probes.on("evidence", this.onProbeEvidence)
		this.probes.on("recordings", this.onProbeRecordings)
		this.probes.on("probe-state", this.onProbeState)
		this.probes.on("live-input-ready", this.onLiveInputReady)
		this.probes.on("replay-end", this.onReplayEnd)
		this.ambient.on("evidence", this.onAmbientEvidence)
		this.startCoverageRefresh()
		this.arbiter.recoverPersistedLeases(leases)
		// Register synchronously before any boot transition can yield to a lease write.
		const boot = loaded.jobs.map(pj => this.restoreJob(pj))
		this.unregisteredJobs = []
		const save = { requested: false }
		this.bootJobSave = save
		try {
			for (const driver of boot) if (driver) await this.bootJob(driver)
		} finally {
			this.bootJobSave = null
		}
		// Queue the complete snapshot now. Only shutdown needs to wait for this write.
		if (save.requested)
			this.track(this.persistJobs(), "Saving jobs after restart failed")
		this.disk = await this.evidence.diskState().catch((err: unknown) => {
			this.log.warn({ err }, "Free disk check failed")
			return "ok" as const
		})
		// Disabled: jobs are listed (paused core-restart) but nothing resumes, ticks or touches the tuner.
		if (!this.consumerLifecycle.admissionSealed && this.settings().enabled) {
			await this.ensurePassiveJobs()
			if (this.consumerLifecycle.admissionSealed) return
			this.operatorActivityOff = this.deps.operatorActivity?.onChange(() => {
				for (const record of this.jobs.values()) this.emitResumeChange(record)
			})
			this.ambient.start()
			this.deps.cpuMeter?.start()
			this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 100)
			this.timer.unref()
		}
		this.log.info(
			{
				jobs: this.jobs.size,
				discoveries: loaded.discoveries.length,
				storageDir: this.storageDir,
			},
			"Scanner started",
		)
	}

	/**
	 * WG15 DQ 7.6: resumes an interrupted plan, or plans and applies a new one; the plan file is
	 * removed only after a snapshot written after the last group is durable. Never throws.
	 */
	private async consolidateAtLoad(): Promise<void> {
		try {
			if (this.ownershipLost()) return
			const read = await this.persistence.readConsolidationPlan()
			// An invalid file was moved aside by the reader: no resume and no new plan this load (7.9).
			if (read.kind === "invalid") return
			let groups: ConsolidationPlanFile["groups"]
			let resumed = false
			let truncated = 0
			if (read.kind === "ok") {
				groups = read.plan.groups
				resumed = true
			} else {
				const plan = this.store.consolidationPlan()
				truncated = plan.truncated
				if (plan.groups.length === 0) return
				groups = plan.groups
				if (this.ownershipLost()) return
				await this.persistence.writeConsolidationPlan({
					createdAt: new Date(this.now()).toISOString(),
					groups,
				})
			}
			// DQ 7.8: slices of 16 groups, yielding between them (no ingest runs yet). Band inspection
			// UX req 3.2: per-group merged events, or one resync past 256 groups.
			const applied = await applyConsolidationSlices({
				groups,
				sliceGroups: CONSOLIDATE_SLICE_GROUPS,
				apply: slice => this.store.applyConsolidation({ groups: slice }),
				survivor: id => this.store.get(id),
				emit: e =>
					emitWhenListened(
						this,
						this.consolidationEvents,
						e.event === "discovery"
							? { ...e, data: this.stampDiscoveryEvent(e.data) }
							: e,
					),
				yieldTurn: () => new Promise<void>(resolve => setImmediate(resolve)),
			})
			this.log.info(
				{
					resumed,
					planned: groups.length,
					groups: applied.groups,
					absorbed: applied.absorbed,
					truncated,
				},
				"Consolidated duplicate discoveries",
			)
			// Unfinished as far as disk knows: the owner's next load resumes the plan.
			if (this.ownershipLost()) return
			await this.persistence.writeSnapshotOf(this.store)
			// A loss during that write: the plan may be the new owner's now.
			if (this.ownershipLost()) return
			await this.persistence.removeConsolidationPlan()
		} catch (err: unknown) {
			this.log.warn(
				{ err },
				"Discovery consolidation did not complete; the plan resumes at the next start",
			)
		}
	}

	sealAdmission(
		_reason: "shutdown" | "source-loss" | "provider-change" = "shutdown",
	): void {
		this.reading.abort()
		this.store.stopAnchorExpiry()
		this.consumerLifecycle.sealAdmission()
		for (const [id, pending] of this.analogDeferred)
			if (pending.captureId !== null)
				this.deps.iqCapture?.settle(pending.captureId, `analog-${id}`)
		this.analogDeferred.clear()
		for (const { controller } of this.analogJobs.values()) controller.abort()
		this.started = false
		if (this.timer) clearInterval(this.timer)
		this.timer = null
		this.channelTaps?.sealAdmission()
		this.probes?.sealAdmission()
	}

	beginStop(): Readonly<ScannerStopHandle> {
		this.sharedAnalog?.stop()
		this.replayStopped = true
		this.sealAdmission()
		return this.consumerLifecycle.beginStop()
	}

	finalizeStopNative(): Promise<void> {
		return this.consumerLifecycle.finalizeStopNative(
			this.deps.channelOwnership?.observer,
			this.deps.channelOwnership?.lifetime,
			() => {
				// The owner invokes this once AFTER phase40 and BEFORE its immutable core inspection.
				// Each synchronous sweep is independent; unknown facts keep their exact reference.
				let unknown = false
				for (const owner of this.channelRecordingOwners.values()) {
					try {
						owner.inspect?.()
					} catch {
						unknown = true
					}
				}
				try {
					this.channelTaps?.sweepSettledReferences()
				} catch {
					unknown = true
				}
				return unknown
					? {
							ok: false,
							state: "unknown",
							detail: "Scanner final references remain unknown",
						}
					: { ok: true }
			},
		)
	}

	async stop(): Promise<void> {
		this.stopLiveAudioEvidence()
		const handle = this.beginStop()
		await handle.producerSettled.catch(() => undefined)
		await this.finalizeStopNative()
		await handle.completed
	}

	/** EACH independent actual component settles before an aggregate failure; no native66 wait. */
	private async cleanupServiceComponents(): Promise<CleanupOutcome> {
		this.store.stopAnchorExpiry()
		this.stopLiveAudioEvidence()
		let failed = false
		const attempt = async (
			cleanup: () => unknown | Promise<unknown>,
		): Promise<void> => {
			try {
				await cleanup()
			} catch {
				failed = true
			}
		}
		await attempt(async () => {
			await this.startPromise
		})
		this.startPromise = null
		// These owned components do not depend on probe publication, lease restoration or native66.
		// Initiate EACH before waiting for any of those independent original owners.
		const independentStops = [
			attempt(() => this.ambient?.stop()),
			attempt(() => this.deps.cpuMeter?.stop()),
			attempt(() => this.recorder?.stop()),
			attempt(() =>
				this.stateIssue || this.ownershipLost()
					? undefined
					: this.trialMemory.flush(),
			),
		]
		for (const registration of this.constructorListeners) {
			if (registration.settled) continue
			await attempt(() => {
				registration.remove()
				registration.settled = true
			})
		}
		await attempt(() => this.stopCoverageRefresh())
		await attempt(() =>
			this.deps.sources.off("connected", this.onSourceConnected),
		)
		await attempt(() =>
			this.deps.sources.off("caps-changed", this.onCapsChanged),
		)
		await attempt(() =>
			this.deps.sources.off("source-removed", this.onSourceRemoved),
		)
		if (this.arbiter) {
			await attempt(() =>
				this.arbiter.off("operator-takeover", this.onOperatorTakeover),
			)
			await attempt(() => this.arbiter.off("source-down", this.onSourceDown))
			await attempt(() => this.arbiter.off("source-up", this.onSourceUp))
			await attempt(() => this.arbiter.off("recovered", this.onRecovered))
		}
		// Probe teardown may emit cleanup-only recording settlement. Wait that actual component
		// before snapshotting its publication chains; this never depends on native phase66.
		await attempt(() => {
			this.operatorActivityOff?.()
			this.operatorActivityOff = undefined
		})
		await attempt(() => this.drainProbeComponents())
		for (const outcome of await Promise.allSettled([
			...this.background,
			this.passiveChain,
			...[...this.drivers.values()].map(driver => attempt(() => driver.idle())),
			...this.arbitrations.values(),
		]))
			if (outcome.status === "rejected") failed = true
		// After a lost ownership the tuner may be another owner's: its tuning stays as it is.
		if (this.spectrum && this.arbiter && !this.ownershipLost()) {
			await Promise.all(
				this.spectrum.sourceIds().map(sourceId =>
					attempt(async () => {
						const lease = this.arbiter.holder(sourceId)
						if (!lease) return
						const result = await this.arbiter.release(lease, { restore: true })
						if (result.restored.length > 0)
							await this.awaitRestoredCaps(
								sourceId,
								lease.snapshot,
								result.restored,
							)
					}),
				),
			)
		}
		await Promise.all(independentStops)
		// Keep the recorder and evidence store live through the last worker
		// reports and synthetic closes. An incomplete drain grants no clearance.
		if (this.spectrum)
			await attempt(() =>
				this.spectrum.stop(engine => {
					if (!failed) this.widebandAnalog?.reportsDrained(engine)
				}),
			)
		if (this.widebandAnalog) await attempt(() => this.widebandAnalog.stop())
		if (this.evidence) await attempt(() => this.evidence.stopAnalog())
		await Promise.all(
			[...this.drivers.values()].map(driver => attempt(() => driver.dispose())),
		)
		if (this.spectrum) {
			await attempt(() =>
				this.spectrum.off("pipeline", this.onSpectrumPipeline),
			)
			await attempt(() => this.spectrum.off("stream", this.onEngineStream))
			await attempt(() => this.spectrum.off("released", this.onEngineReleased))
			await attempt(() => this.spectrum.off("fatal", this.onEngineFatal))
		}
		if (this.arbiter) await attempt(() => this.arbiter.dispose())
		if (this.stateLoaded && !this.ownershipLost())
			await attempt(() => this.persistence.writeSnapshotOf(this.store))
		await attempt(() => this.persistence.closeSnapshotWorker())
		if (this.startupAttempted && this.persistence)
			await attempt(() => this.persistJobs())
		return failed
			? {
					ok: false,
					state: this.constructorListeners.some(
						registration => !registration.settled,
					)
						? "unknown"
						: "failed",
					detail: "Scanner component cleanup failed",
				}
			: { ok: true }
	}

	private ownershipLost(): boolean {
		return this.deps.lostOwnership?.() === true
	}

	private drainProbeComponents(): Promise<void> {
		this.probeComponentDrain ??= Promise.resolve().then(async () => {
			// WG11 req 6.4: the replay queue stops (its replay cancelled) before the probes drain.
			await this.stopReplayQueue()
			if (this.probes) await this.probes.destroy()
		})
		return this.probeComponentDrain
	}

	// === status and settings ===

	/** `status().enabled` alone: the status poll needs no engine, probe or recorder rows. */
	scannerEnabled(): boolean {
		return this.settings().enabled
	}

	/** A slow copy may settle while the scanner remains read-only until restart. */
	stateBackupSettled(): Promise<void> {
		return this.persistence.backupSettled()
	}

	status(): ScannerStatus {
		const captureCounters = this.deps.iqCapture?.counters?.()
		const s = this.settings()
		const probes = this.probes.status()
		const spectrum = this.spectrum.status().sources
		const engines: ScannerEngineStatus[] = this.deps.sourceConfigs.map(cfg =>
			this.engineStatus(
				cfg,
				spectrum.find(x => x.sourceId === cfg.id),
			),
		)
		return {
			...(captureCounters
				? {
						iqCapture: {
							...(captureCounters.trialCaptures
								? { trialCaptures: captureCounters.trialCaptures }
								: {}),
							toolFailures: captureCounters.toolFailures,
							...(typeof captureCounters.rateFallbacks === "number"
								? { rateFallbacks: captureCounters.rateFallbacks }
								: {}),
							lastToolFailure: captureCounters.lastToolFailure,
						},
					}
				: {}),
			recorder: this.widebandAnalog.diagnostics(),
			enabled: s.enabled,
			...(this.stateIssue ? { stateIssue: this.stateIssue } : {}),
			...(this.persistence.retentionPaused ? { retentionPaused: true } : {}),
			...(this.persistence.recovery
				? { historyRecovery: this.persistence.recovery.data.generation }
				: {}),
			channelizerAvailable: false,
			engines,
			budgets: {
				cpuBudgetCores: s.cpuBudgetCores,
				cpuCoresInUse:
					this.spectrum.sourceIds().length * CPU_COST.engine +
					probes.reduce((sum, p) => sum + p.cores, 0) +
					// Recordings and analog trials hold cores in the same budget (reserveExternal).
					this.probes.externalCoresInUse(),
				maxProbes: { offset: s.maxProbes.offset, channel: s.maxProbes.channel },
				probesInUse: {
					offset: probes.filter(p => p.transport === "offset").length,
					channel: probes.filter(p => p.transport === "channel").length,
				},
			},
			cpuGuard: {
				percent: this.deps.cpuMeter?.normalisedPercent ?? null,
				limitPercent: s.cpuGuardPercent,
				source: this.deps.cpuMeter?.mode ?? "os",
			},
			disk: this.disk,
			...(this.folderMigration ? { folders: { ...this.folderMigration } } : {}),
			...withBackup(backupStatusOf(this.persistence.preMigrationBackup())),
			...this.recordingsQuotaStatus(),
			...this.analogOperationsStatus(),
			analogTrials: this.analogTrialsStatus(),
			jobs: this.unavailable.has("jobs")
				? { active: null, total: null }
				: {
						active: [...this.jobs.values()].filter(j => !isTerminal(j.state))
							.length,
						total: this.jobs.size,
					},
		}
	}

	/** `status().analogTrials`: lifetime refusal totals per closed reason and gate-lost tracks. */
	private analogTrialsStatus(): ScannerAnalogTrialsStatus {
		const refused: Partial<Record<AnalogTrialRefusal, number>> = {}
		for (const [reason, r] of this.analogRefusals) refused[reason] = r.total
		return { refused, gateNeverPassedTracks: this.gateNeverPassedTracks }
	}

	settingsView(): ScannerSettingsView {
		return {
			effective: this.effective.settings,
			passiveBySource: this.effective.passiveBySource,
			provenance: this.effective.provenance,
			bounds: SCANNER_SETTINGS_BOUNDS,
		}
	}

	async patchSettings(
		patch: RuntimeSettingsOverrides | { acceptRecoveredHistory: string },
	): Promise<ScannerSettingsView> {
		if (!this.configLoaded) throw this.stateUnavailable()
		if ("acceptRecoveredHistory" in patch) {
			if (
				Object.keys(patch).length !== 1 ||
				!this.stateLoaded ||
				this.persistence.recovery?.data.generation !==
					patch.acceptRecoveredHistory
			)
				throw new ScannerApiError(
					"Scanner history has changed. Refresh and check it again.",
					"SCANNER_STATE_UNAVAILABLE",
					409,
				)
			try {
				await this.persistence.acceptHistory(
					patch.acceptRecoveredHistory,
					this.store,
				)
				this.evidence.recovery = null
			} catch {
				throw this.stateUnavailable()
			}
			this.emitStatus(true)
			return this.settingsView()
		}
		let next: RuntimeSettingsOverrides
		try {
			next = applySettingsPatch(this.overrides, patch)
		} catch (err) {
			if (err instanceof ZodError)
				throw new ScannerApiError(
					"Invalid scanner settings patch",
					"SCANNER_SETTINGS_INVALID",
					400,
					{ issues: err.issues },
				)
			throw err
		}
		// A partial save would silently reset every other unreadable limit.
		const paused = this.persistence.retentionPaused
		if (paused && !storageLimits.safeParse(patch.storage).success)
			throw new ScannerApiError(
				"Restore scanner settings and restart or save all storage limits together",
				"SCANNER_STATE_UNAVAILABLE",
				503,
			)
		const previous = this.overrides
		// During recovery the file writer orders full saves. Only publish its successes.
		if (!paused) this.applyOverrides(next)
		try {
			if (this.ownershipLost())
				throw new WaveKitError(
					"This core no longer owns its state",
					"ACCESS_UNAVAILABLE",
				)
			await this.persistence.writeSettings(next)
		} catch (err) {
			if (!paused) this.applyOverrides(previous)
			this.log.warn({ err }, "Writing settings.json failed; patch not applied")
			throw new ScannerApiError(
				"Saving the scanner settings failed",
				"SCANNER_SETTINGS_WRITE_FAILED",
				500,
			)
		}
		if (paused) this.applyOverrides(next)
		await this.refreshPassive()
		this.emitStatus(true)
		return this.settingsView()
	}

	bandplans(): BandplanDto[] {
		return this.deps.bandplans
			? [...this.deps.bandplans()]
			: builtinBandplansFor(this.deps.region)
	}

	// === jobs ===

	preview(spec: StoredScanJobSpec): PlanPreview {
		return previewPlan(spec, this.previewContext())
	}

	async createJob(spec: ScanJobSpec): Promise<ScanJob> {
		if (this.stateIssue) throw this.stateUnavailable()
		if (!this.settings().enabled)
			throw new ScannerApiError(
				"The scanner is disabled",
				"SCANNER_DISABLED",
				503,
			)
		if (spec.kind === "identify")
			throw new ScannerApiError(
				"Identify jobs are created with POST /api/scanner/identify",
				"SCANNER_IDENTIFY_VIA_JOBS",
				400,
			)
		if (spec.kind === "monitor") {
			throw new ScannerApiError(
				"Listen-scan jobs need the channelizer",
				"SCANNER_MONITOR_UNAVAILABLE",
				400,
			)
		}
		const preview = this.preview(spec)
		this.rejectErrors(preview.issues)
		const n = preview.spec
		this.assertFeedLive(n.sourceId)
		if (!this.persistence.jobsWritable())
			throw new ScannerApiError(
				"Scanner jobs could not be read or set aside. Check jobs.json and restart",
				"SCANNER_STATE_UNAVAILABLE",
				503,
			)
		if (n.mode === "sweep" && !this.configLoaded) throw this.stateUnavailable()
		if (n.mode === "sweep") {
			const impact = this.arbiter.impact(n.sourceId, n)
			if (this.impactNonEmpty(impact) && !n.takeover) {
				throw new ScannerApiError(
					"This sweep disturbs other consumers; resend with takeover",
					"SCANNER_TAKEOVER_REQUIRED",
					409,
					{ impact },
				)
			}
		}
		const now = this.now()
		const record: JobRecord = {
			id: `j_${ulid(now)}`,
			name: spec.name ?? null,
			passive: false,
			rawSpec: spec,
			spec: n,
			plan: preview.plan,
			issues: preview.issues,
			impact: n.mode === "sweep" ? this.arbiter.impact(n.sourceId, n) : null,
			consentedImpact:
				n.mode === "sweep" && n.takeover
					? this.arbiter.impact(n.sourceId, n)
					: null,
			state: "pending",
			createdAt: now,
			updatedAt: now,
			unrestorable: [],
			counts: { observations: 0, transients: 0 },
			...(preview.lockoutExclusions
				? { lockoutExclusions: preview.lockoutExclusions }
				: {}),
			...(preview.decodedElsewhere
				? { decodedElsewhere: preview.decodedElsewhere }
				: {}),
			...(preview.bandPlanSkips
				? { bandPlanSkips: preview.bandPlanSkips }
				: {}),
		}
		const driver = this.createDriver(record)
		this.jobs.set(record.id, record)
		this.drivers.set(record.id, driver)
		// WG2 req 13.4: hit counts start with the job (a resume keeps them).
		this.hits.delete(record.id)
		try {
			await driver.start()
		} catch (err) {
			this.jobs.delete(record.id)
			this.hits.delete(record.id)
			this.drivers.delete(record.id)
			// The start's own error is what the caller gets.
			await driver
				.dispose()
				.catch((disposeErr: unknown) =>
					this.log.warn(
						{ err: disposeErr, jobId: record.id },
						"Disposing a job that failed to start failed",
					),
				)
			// A start that took the lease by hand-over and then failed frees it: the preempted job gets it back (P16).
			await this.arbitrate(n.sourceId)
			throw err
		}
		this.updateMasks(n.sourceId)
		await this.persistJobs()
		const dto = this.toDto(record)
		this.emit("job", dto)
		return dto
	}

	/**
	 * The job holding the source's tuner lease, else null. Only a lease moves the tuner:
	 * passive and in-window jobs never take one, and an operator pause keeps it.
	 */
	tunerLeaseHolder(sourceId: string): string | null {
		return this.arbiter.holder(sourceId)?.jobId ?? null
	}

	/** The holder as POST /api/tuner/:sourceId/tune names it, and the resume rule it would meet. */
	tunerLeaseJob(sourceId: string): {
		jobId: string
		name: string | null
		autoAfterIdleMs: number | null
		starting: boolean
		reason: string | null
		waiters: TunePreemptionWaiter[]
	} | null {
		const jobId = this.tunerLeaseHolder(sourceId)
		if (jobId === null) return null
		const record = this.jobs.get(jobId)
		return {
			jobId,
			name: record?.name ?? null,
			autoAfterIdleMs: record?.spec.resume.autoAfterIdleMs ?? null,
			starting: record?.state === "starting",
			reason: record?.state === "paused" ? (record.reason ?? null) : null,
			waiters: this.tunerLeaseWaiters(sourceId, jobId),
		}
	}

	/**
	 * Who can take the tuner once it is idle: a sweep that lost it to another job (`resumeIdleWaiters`)
	 * or to an operator or relay (its runner's tick) and has an automatic resume. The soonest first;
	 * ties by id, so the answer is stable.
	 */
	private tunerLeaseWaiters(
		sourceId: string,
		holderId: string,
	): TunePreemptionWaiter[] {
		const waiters: TunePreemptionWaiter[] = []
		for (const job of this.jobs.values()) {
			const autoAfterIdleMs = job.spec.resume.autoAfterIdleMs
			if (
				job.id !== holderId &&
				job.spec.sourceId === sourceId &&
				job.spec.mode === "sweep" &&
				isPreempted(job) &&
				autoAfterIdleMs !== null
			)
				waiters.push({ jobId: job.id, jobName: job.name, autoAfterIdleMs })
		}
		return waiters
			.sort(
				(a, b) =>
					a.autoAfterIdleMs - b.autoAfterIdleMs ||
					a.jobId.localeCompare(b.jobId),
			)
			.slice(0, TUNE_WAITERS_MAX)
	}

	listJobs(): ScanJob[] {
		return [...this.jobs.values()].map(r => this.toDto(r))
	}

	/** One small row per job: no plan, no driver progress, no probe list. */
	jobRows(): ScanJobCompact[] {
		return Array.from(this.jobs.values(), record => ({
			id: record.id,
			name: record.name,
			kind: record.spec.kind,
			state: record.state,
			reason: record.reason ?? null,
			sourceId: record.spec.sourceId,
			updatedAt: new Date(record.updatedAt).toISOString(),
		}))
	}

	getJob(id: string): ScanJob | undefined {
		const r = this.jobs.get(id)
		return r ? this.toDto(r) : undefined
	}

	async patchJob(
		id: string,
		patch: ScanJobSpec,
	): Promise<{ job: ScanJob; plan: HopPlan; issues: PlanIssue[] }> {
		const record = this.requireJob(id)
		if (isTerminal(record.state))
			throw new ScannerApiError("Job has ended", "SCANNER_JOB_TERMINAL", 409)
		if (record.spec.kind === "identify")
			throw new ScannerApiError(
				"Identify jobs cannot be edited",
				"SCANNER_IDENTIFY_NOT_EDITABLE",
				409,
			)
		const allowed: (keyof ScanJobSpec)[] = [
			"thresholdDb",
			"sensitivity",
			"exclusions",
			"hold",
			"revisit",
			"record",
			"protocols",
			"capture",
			"signalsOnly",
			"skipDecodedElsewhere",
			"skipBandPlanSkips",
		]
		// S1-B final review, finding 7: the operator's own input, not the normalised spec, so derived
		// fields (integration, dwell, …) follow the patch and keep honest provenance. Only the source
		// and the mode are pinned (`auto` never flips a running job's mode).
		const merged: StoredScanJobSpec = {
			...record.rawSpec,
			sourceId: record.spec.sourceId,
			mode: record.spec.mode,
		}
		for (const key of allowed)
			if (patch[key] !== undefined) Object.assign(merged, { [key]: patch[key] })
		// SF1 req 1: `ranges` is the full state of the effective ranges; only their live fields change,
		// stored as `rangeLive` (never merged into the operator's `ranges`, so band-plan ranges and the
		// plan-id re-check stay as admitted). Without `ranges`, an earlier `rangeLive` is kept (6.3).
		if (patch.ranges !== undefined) {
			const edited = applyRangePatch(record.spec.ranges, patch.ranges)
			this.rejectErrors(edited.issues)
			// The locked identity of each range goes with its entry (R1 finding 1).
			merged.rangeLive = withIdentity(edited.rangeLive, record.spec.ranges)
		}
		let preview = this.preview(merged)
		this.rejectErrors(preview.issues)
		// Reported with this PATCH's answer only, never stored on the job.
		const notices: PlanIssue[] = []
		const stale = staleRangeLive(preview.issues)
		if (stale) {
			// R2 finding 1: the band plan under the job changed since the client read its ranges, so
			// an edit this PATCH sent would land nowhere. Refuse; the client re-reads and retries.
			if (patch.ranges !== undefined)
				this.rejectErrors([
					{
						code: "range-locked",
						severity: "error",
						message:
							"the job's ranges changed since they were read; read the job again and resend",
						details: {
							reason: "range-plan-changed",
							dropped: stale.dropped,
							expected: stale.expected,
							received: stale.received,
						},
					},
				])
			// R2 finding 2: keep what still applies, aligned with the current list, so the warning
			// is reported once rather than on every later PATCH.
			merged.rangeLive = withIdentity(
				applyRangePatch(preview.spec.ranges, preview.spec.ranges).rangeLive,
				preview.spec.ranges,
			)
			preview = this.preview(merged)
			this.rejectErrors(preview.issues)
			notices.push(stale.issue)
		}
		record.rawSpec = merged
		record.issues = preview.issues
		record.updatedAt = this.now()
		setLockouts(record, preview.lockoutExclusions)
		setDecodedElsewhere(record, preview.decodedElsewhere)
		setBandPlanSkips(record, preview.bandPlanSkips)
		const recovered =
			(!record.plan.hops.length || this.refusedPlans.has(record.plan)) &&
			preview.plan.hops.length > 0
		this.requireDriver(id).replan(preview.spec, preview.plan)
		if (recovered) this.reconsiderWaiter(record)
		const { sourceId } = record.spec
		// The lease holder's tuning drives the engine (finding 2); its scheduler follows on the next own epoch.
		if (this.arbiter.holder(sourceId)?.jobId === id)
			await this.spectrum.refreshTuning(sourceId)
		this.updateMasks(sourceId)
		await this.persistJobs()
		const job = this.toDto(record)
		this.emit("job", job)
		return {
			job,
			plan: preview.plan,
			issues: [...preview.issues, ...notices],
		}
	}

	async pauseJob(id: string): Promise<ScanJob> {
		return this.lifecycle(id, { type: "pause" })
	}

	async resumeJob(id: string, opts: { takeover: boolean }): Promise<ScanJob> {
		const record = this.requireJob(id)
		this.assertFeedLive(record.spec.sourceId)
		if (record.spec.mode === "sweep" && !this.configLoaded)
			throw this.stateUnavailable()
		// Retry an oversized or refused plan before acquiring the tuner. A failed
		// retry leaves the job paused and editable.
		if (
			record.state === "paused" &&
			record.spec.mode === "sweep" &&
			(!record.plan.hops.length || this.refusedPlans.has(record.plan))
		) {
			const plan = this.replanSweep(record, this.sweepRate(record.spec))
			record.issues = []
			this.requireDriver(id).replan(record.spec, plan)
		}
		if (record.spec.mode === "sweep" && isPreempted(record))
			return this.resumePreempted(record, opts.takeover)
		return this.lifecycle(id, { type: "resume", takeover: opts.takeover })
	}

	/**
	 * A paused receiver feed takes no new or resumed job: it could not tune. Jobs running when
	 * the feed paused wait in paused(source-down) and continue on resume, as after a dropout.
	 */
	private assertFeedLive(sourceId: string): void {
		// Optional call: test doubles of the source manager predate pause / resume.
		if (this.deps.sources.isPaused?.(sourceId) !== true) return
		throw new ScannerApiError(SOURCE_PAUSED_MESSAGE, "SOURCE_PAUSED", 409, {
			reason: "source-paused",
		})
	}

	async cancelJob(id: string): Promise<ScanJob> {
		return this.lifecycle(id, { type: "cancel" })
	}

	deleteJob(id: string): void {
		const record = this.requireJob(id)
		if (!isTerminal(record.state))
			throw new ScannerApiError(
				"Only ended jobs can be deleted",
				"SCANNER_JOB_NOT_TERMINAL",
				409,
			)
		this.jobs.delete(id)
		this.hits.delete(id)
		this.resumeViews.delete(id)
		this.identifyDrivers.delete(id)
		this.drivers.delete(id)
		void this.persistJobs()
	}

	// === identify (spec § 10.8) ===

	async identify(req: ScannerIdentifyRequest): Promise<ScanJob> {
		return (await this.identifyOrJoin(req)).job
	}

	/**
	 * The job that answers `req`: a new one, or (`joined`) a running one that already asks the same
	 * thing (identifyRequestJoins). Refusals come first, so a window that moved never joins.
	 */
	async identifyOrJoin(
		req: ScannerIdentifyRequest,
	): Promise<{ job: ScanJob; joined: boolean }> {
		if (!this.settings().enabled)
			throw new ScannerApiError(
				"The scanner is disabled",
				"SCANNER_DISABLED",
				503,
			)
		const identify = normaliseIdentify(req)
		const rawSpec: ScanJobSpec = {
			...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
			mode: "in-window",
			kind: "identify",
			protocols: [],
			priority: 100,
			record: {
				voice: identify.record,
				analog: identify.record,
				data: identify.record,
			},
			stop: { onFirstDecoded: false },
			resume: { autoAfterIdleMs: null, onBoot: false },
		}
		const preview = this.preview(rawSpec)
		this.rejectErrors(preview.issues)
		const n = preview.spec
		this.assertFeedLive(n.sourceId)
		// Identify never acquires a lease (in-window), so the arbiter's refusal details do not apply; the holder does.
		const holder = this.arbiter.holder(n.sourceId)
		if (holder) {
			throw new ScannerApiError(
				`A sweep (scanner job ${holder.jobId}) holds this source's tuner; identify works in a still window`,
				"SCANNER_SOURCE_BUSY",
				409,
				{
					reason: "held",
					holderJobId: holder.jobId,
					...this.identifyBusyNext(n.sourceId, identify.target),
				},
			)
		}
		const target = identify.target
		if (!("all" in target)) {
			const window = this.identifyWindow(n.sourceId)
			if (
				!window ||
				!inWindow(
					target.frequencyHz,
					target.bandwidthHz ?? 0,
					window,
					USABLE_FRACTION,
				)
			) {
				const half = window ? (window.sampleRateHz * USABLE_FRACTION) / 2 : 0
				throw new ScannerApiError(
					"The target is outside the tuned window; tune first",
					"OUT_OF_WINDOW",
					409,
					{
						...(window
							? {
									window: {
										startHz: window.centreHz - half,
										endHz: window.centreHz + half,
									},
								}
							: {}),
						next: identifyTargetNextStep(n.sourceId, target, window, false),
					},
				)
			}
		}
		const running = this.runningIdentifyFor(n.sourceId, identify)
		if (running) return { job: this.toDto(running), joined: true }
		const alive = this.aliveIdentifyJobs(n.sourceId)
		if (alive.length >= IDENTIFY_MAX_ALIVE_JOBS)
			throw new ScannerApiError(
				"Too many identify jobs are running on this source",
				"SCANNER_IDENTIFY_BUSY",
				409,
				{ next: identifyFullNextStep(alive.map(r => r.id)) },
			)
		const now = this.now()
		const record: JobRecord = {
			id: `j_${ulid(now)}`,
			name:
				"all" in target
					? "Identify (window)"
					: `Identify ${(target.frequencyHz / 1e6).toFixed(5)} MHz`,
			passive: false,
			rawSpec,
			spec: n,
			plan: preview.plan,
			issues: preview.issues,
			impact: null,
			consentedImpact: null,
			state: "pending",
			createdAt: now,
			updatedAt: now,
			unrestorable: [],
			counts: { observations: 0, transients: 0 },
		}
		const driver = this.createIdentifyDriver(record, identify)
		this.jobs.set(record.id, record)
		this.drivers.set(record.id, driver)
		this.identifyDrivers.set(record.id, driver)
		// WG2 req 13.4: hit counts start with the job (a resume keeps them).
		this.hits.delete(record.id)
		try {
			await driver.start()
		} catch (err) {
			this.jobs.delete(record.id)
			this.hits.delete(record.id)
			this.drivers.delete(record.id)
			this.identifyDrivers.delete(record.id)
			this.resumeViews.delete(record.id)
			await driver.dispose()
			throw err
		}
		this.pruneIdentifyJobs()
		const dto = this.toDto(record)
		this.emit("job", dto)
		return { job: dto, joined: false }
	}

	/** At most the identify jobs alive on the source: the ended ones fail on their state first. */
	private runningIdentifyFor(
		sourceId: string,
		identify: NormalisedIdentify,
	): JobRecord | null {
		for (const record of this.aliveIdentifyJobs(sourceId)) {
			const driver = this.drivers.get(record.id)
			if (driver instanceof IdentifyRunner && driver.joins(identify))
				return record
		}
		return null
	}

	private aliveIdentifyJobs(sourceId: string): JobRecord[] {
		return [...this.jobs.values()].filter(
			record =>
				record.spec.sourceId === sourceId &&
				record.spec.kind === "identify" &&
				["pending", "starting", "running"].includes(record.state),
		)
	}

	/** `details.next` of a held tuner. A window target names its frequency; the whole window, the centre it stays on. */
	private identifyBusyNext(
		sourceId: string,
		target: NormalisedIdentify["target"],
	): { next?: Record<string, unknown> } {
		const window = this.identifyWindow(sourceId)
		if (!("all" in target))
			return { next: identifyTargetNextStep(sourceId, target, window, true) }
		return window
			? { next: identifyNextStep(sourceId, window.centreHz, true) }
			: {}
	}

	// === discoveries and evidence ===

	listDiscoveries(filter: DiscoveryFilter): {
		items: Discovery[]
		nextCursor: string | null
	} & DiscoveryStoreMeta {
		return { ...this.store.list(filter), ...this.storeMeta() }
	}

	/**
	 * `listDiscoveries` for the API: it yields during the read. The epoch and revision are taken
	 * first, a conservative start stamp: every change up to it is in the rows, while a record
	 * changed during a yield can come back with a newer revision than the stamp.
	 */
	async listDiscoveriesPaced(filter: DiscoveryFilter): Promise<
		{
			items: Discovery[]
			nextCursor: string | null
		} & DiscoveryStoreMeta
	> {
		const meta = this.storeMeta()
		return { ...(await this.store.listPaced(filter)), ...meta }
	}

	/** GET /api/scanner/discoveries?view=compact: one pass over the recorder memory per page. */
	async listDiscoveriesCompact(
		filter: DiscoveryFilter,
	): Promise<DiscoveryCompactPage> {
		const meta = this.storeMeta()
		const page = await this.store.listCompactPaced(filter)
		const last = this.widebandAnalog.discoveryLastDecisions(
			new Set(page.items.map(row => row.id)),
		)
		return {
			items: page.items.map(row => {
				const decision = last.get(row.id)
				return { ...row, recorder: decision ? { last: decision } : null }
			}),
			nextCursor: page.nextCursor,
			...meta,
		}
	}

	/** Records in the store, O(1). */
	discoveryCount(): number | null {
		if (this.unavailable.has("discoveries")) return null
		return this.store.recordCounts().discoveries
	}

	/** Band inspection UX req 3.3: the store's epoch and its revision now. */
	storeMeta(): DiscoveryStoreMeta {
		return {
			storeEpoch: this.store.storeEpoch,
			storeRevision: this.store.currentRevision(),
		}
	}

	getDiscovery(id: string): Discovery | undefined {
		const d = this.store.get(id)
		return d ? { ...d, ...this.storeMeta() } : undefined
	}

	/**
	 * Requirement 3: the live discovery whose recordings `folderId`'s folder holds, resolved through
	 * merge aliases (recordingFolderDiscovery), so a recording made under a discovery merged since
	 * carries its owner's frequency. Undefined for a folder no live discovery owns. The recordings
	 * inventory's `discoveryCentreHz` reads this, not getDiscovery (which answers live ids only).
	 */
	recordingFolderDiscovery(folderId: string): Discovery | undefined {
		const d = recordingFolderDiscovery(this.store, folderId)
		return d ? { ...d, ...this.storeMeta() } : undefined
	}

	/**
	 * Copy detection: the copy mark of a kept analog file's operation (memory only, the store's
	 * index), or null. The recordings catalogue reads this, never the mark's file.
	 */
	recordingCopyOf(operationId: string): CopyFacts | null {
		return this.evidence.copyOf(operationId)
	}

	/**
	 * The Activity channel of a reception from scanner probe `decoderId` (the activity ingress
	 * `channel` lookup): the discovery the probe was started for, followed to the survivor a merge
	 * absorbed it into (recording aliases first, then the absorbed-id index, as resolveDiscovery),
	 * with that discovery's raster frequency. Memory only: one Map read and one or two store `get` calls (each copies the small discovery
	 * record), plus an index rebuild of
	 * at most 80 records after a probe started or stopped. Null for a decoder that is not a
	 * running probe, a probe with no discovery, or a discovery no longer live.
	 */
	probeChannel(
		decoderId: string,
	): { discoveryId: string; frequencyHz: number } | null {
		let index = this.probeDiscoveries
		if (index === null) {
			index = new Map()
			for (const p of this.probes?.status() ?? [])
				index.set(p.decoderId, p.discoveryId)
			this.probeDiscoveries = index
		}
		const id = index.get(decoderId)
		if (id === undefined || id === null) return null
		const ownerId = this.store.get(id) ? id : this.store.survivorOf(id)
		const owner = ownerId === undefined ? undefined : this.store.get(ownerId)
		if (owner === undefined || !Number.isFinite(owner.frequencyHz)) return null
		return { discoveryId: owner.id, frequencyHz: owner.frequencyHz }
	}

	/**
	 * Band inspection UX req 3.1: the live record of `id`, or of the survivor a merge absorbed
	 * `id` into (recording aliases first, then the bounded absorbed-id index), with
	 * `absorbedInto`/`requestedId`. Undefined for an unknown or evicted id.
	 */
	resolveDiscovery(id: string): Discovery | undefined {
		const live = this.store.get(id)
		if (live) return { ...live, ...this.storeMeta() }
		const survivor = this.store.survivorOf(id)
		if (survivor === undefined) return undefined
		const record = this.store.get(survivor)
		return record
			? {
					...record,
					absorbedInto: survivor,
					requestedId: id,
					...this.storeMeta(),
				}
			: undefined
	}

	/**
	 * Band inspection UX req 1.4: one coverage index over every decoder placement, built per
	 * request. Null when decoder status is unavailable (the field is then omitted).
	 */
	discoveryCoverage(): CoverageIndex | null {
		let statuses: unknown
		try {
			statuses = this.deps.decoders.getAllStatus()
		} catch (err: unknown) {
			this.log.debug(
				{ err },
				"Decoder status unavailable for discovery coverage",
			)
			return null
		}
		return buildCoverageIndex(statuses, {
			onSkippedDecoderId: decoderId => {
				if (this.coverageSkipLogged.has(decoderId)) return
				if (this.coverageSkipLogged.size >= 64) return
				this.coverageSkipLogged.add(decoderId)
				this.log.warn(
					{ decoderIdLength: decoderId.length },
					"Decoder id is not 1-64 characters; left out of discovery coverage",
				)
			},
		})
	}

	discoveryObservations(
		id: string,
		cursor: string | null,
		limit: number,
	): { items: Observation[]; nextCursor: string | null } {
		if (!this.store.get(id))
			throw new ScannerApiError(
				`Discovery ${id} not found`,
				"SCANNER_DISCOVERY_NOT_FOUND",
				404,
			)
		return this.store.observations(id, cursor, limit)
	}

	private uncertainEdit(): ScannerApiError {
		return new ScannerApiError(
			"Discovery changed, but not confirmed as saved",
			"SCANNER_DISCOVERY_WRITE_UNCERTAIN",
			503,
		)
	}

	/** Whether every journal line of an edit is written within 5 s. */
	private async editWritten({ lines, appends }: EditReceipt): Promise<boolean> {
		if (!lines || lines !== appends.length) return false
		const written = Promise.all(appends).then(
			() => true,
			() => false,
		)
		const deadline = Promise.withResolvers<boolean>()
		const timer = setTimeout(() => deadline.resolve(false), 5_000)
		return Promise.race([written, deadline.promise]).finally(() =>
			clearTimeout(timer),
		)
	}

	async patchDiscovery(
		id: string,
		patch: Partial<NonNullable<Discovery["operator"]>>,
	): Promise<Discovery> {
		if (this.stateIssue) throw this.stateUnavailable()
		if (!this.store.get(id))
			throw new ScannerApiError(
				`Discovery ${id} not found`,
				"SCANNER_DISCOVERY_NOT_FOUND",
				404,
			)
		const receipt = new EditReceipt()
		// band inspection UX req 3.3: the answer carries the revision of this edit, taken now
		const d: Discovery = {
			...this.store.setOperator(id, patch, receipt),
			...this.storeMeta(),
		}
		const written = this.editWritten(receipt)
		if (patch.lockout) {
			for (const trial of this.analogJobs.values())
				if (trial.discoveryId === id) trial.controller.abort()
			await Promise.all(
				this.probes
					.status()
					.filter(p => p.discoveryId === id)
					.map(p => this.probes.release(p.probeId)),
			)
		}
		// WG2 req 12.1, 12.5: Ignore skips sweeps; setting or clearing it replans the sweeps it touches.
		if (patch.lockout !== undefined) await this.replanLockouts(d.sourceIds)
		if (!(await written)) throw this.uncertainEdit()
		return d
	}

	private lockoutReplanQueued = false

	/** WG7 req 7: decoded-elsewhere refresh on decoder changes (only with a coverage view). */
	private coverageRefresh: CoverageRefresh | null = null

	private readonly onCoverageEvent = (): void => {
		this.coverageRefresh?.notify()
	}

	private startCoverageRefresh(): void {
		const coverage = this.deps.decoderCoverage
		if (!coverage || this.coverageRefresh) return
		this.coverageRefresh = createCoverageRefresh({
			fingerprint: () => coverageFingerprint(coverage()),
			onRefresh: () => this.scheduleLockoutReplan(),
			onError: err =>
				this.log.warn(
					{ errName: err instanceof Error ? err.name : typeof err },
					"Decoded-elsewhere refresh failed",
				),
		})
		for (const event of COVERAGE_EVENTS)
			this.deps.decoders.on(event, this.onCoverageEvent)
	}

	private stopCoverageRefresh(): void {
		for (const event of COVERAGE_EVENTS)
			this.deps.decoders.off(event, this.onCoverageEvent)
		this.coverageRefresh?.dispose()
		this.coverageRefresh = null
	}

	private scheduleLockoutReplan(): void {
		if (this.lockoutReplanQueued) return
		this.lockoutReplanQueued = true
		queueMicrotask(() => {
			this.lockoutReplanQueued = false
			this.replanLockouts().catch((err: unknown) =>
				this.log.warn({ err }, "Lockout replan after a store change failed"),
			)
		})
	}

	/**
	 * WG2 req 12: replans every live sweep job on one of `sourceIds` (all sources when omitted)
	 * whose lockout exclusions
	 * changed, through the same driver replan a live exclusion PATCH uses. The stored spec is not
	 * touched (12.2), so nothing is persisted.
	 */
	private async replanLockouts(sourceIds?: readonly string[]): Promise<void> {
		const ctx = this.previewContext()
		const touched = new Set<string>()
		const retune = new Set<string>()
		for (const record of [...this.jobs.values()]) {
			if (
				record.passive ||
				record.spec.mode !== "sweep" ||
				record.spec.kind === "identify" ||
				isTerminal(record.state) ||
				(sourceIds !== undefined && !sourceIds.includes(record.spec.sourceId))
			)
				continue
			const driver = this.drivers.get(record.id)
			if (!driver) continue
			let next: ReturnType<typeof planJob>
			try {
				next = planJob(record.spec, ctx)
				if (!next.plan.hops.length)
					throw new ScannerApiError(
						"No sweep fits the current sample rate",
						"SCANNER_PLAN_INVALID",
						400,
					)
			} catch (err) {
				const issue = refusedSweep(err)
				if (record.state === "paused" && issue) {
					// A temporary exclusion may have made this saved sweep fit.
					// Invalidate its cached hops so resume must plan before tuning.
					record.plan = { ...record.plan, hops: [] }
					if (isPreempted(record)) {
						const rate = this.sweepRate(record.spec)
						if (rate) this.noteRefusedPlan(record.plan, rate)
					}
					setLockouts(record, undefined)
					setDecodedElsewhere(record, undefined)
					setBandPlanSkips(record, undefined)
					record.issues = [
						...record.issues.filter(i => i.code !== "plan-empty"),
						issue,
					]
					this.emitJob(record)
					continue
				}
				this.log.warn(
					{ err, jobId: record.id },
					"Lockout replan failed; the job keeps its plan",
				)
				continue
			}
			const recovered =
				(!record.plan.hops.length || this.refusedPlans.has(record.plan)) &&
				next.plan.hops.length > 0
			if (recovered)
				record.issues = record.issues.filter(i => i.code !== "plan-empty")
			const lockoutsSame =
				JSON.stringify(next.lockoutExclusions ?? []) ===
				JSON.stringify(record.lockoutExclusions ?? [])
			if (
				!recovered &&
				lockoutsSame &&
				JSON.stringify(next.decodedElsewhere ?? []) ===
					JSON.stringify(record.decodedElsewhere ?? []) &&
				JSON.stringify(next.bandPlanSkips ?? []) ===
					JSON.stringify(record.bandPlanSkips ?? [])
			)
				continue
			setLockouts(record, next.lockoutExclusions)
			setDecodedElsewhere(record, next.decodedElsewhere)
			setBandPlanSkips(record, next.bandPlanSkips)
			record.updatedAt = this.now()
			// WG6/WG7: only the decoded-elsewhere or band-plan skip list changed and the plan did not
			// (skip off, or not applied): reported only, the job keeps its hop position.
			if (
				lockoutsSame &&
				JSON.stringify(next.plan) === JSON.stringify(record.plan)
			) {
				this.emitJob(record)
				continue
			}
			driver.replan(record.spec, next.plan)
			if (recovered) this.reconsiderWaiter(record)
			const { sourceId } = record.spec
			touched.add(sourceId)
			if (this.arbiter.holder(sourceId)?.jobId === record.id)
				retune.add(sourceId)
			this.emitJob(record)
		}
		// As patchJob: the lease holder's tuning drives the engine.
		for (const sourceId of retune) await this.spectrum.refreshTuning(sourceId)
		for (const sourceId of touched) this.updateMasks(sourceId)
	}

	async deleteDiscovery(id: string): Promise<boolean> {
		if (this.stateIssue) throw this.stateUnavailable()
		requireDiscoveryIdFormat(id)
		const discovery = this.store.get(id)
		if (!discovery) {
			try {
				if (!(await this.evidence.hasAnalogCleanup(id))) return false
			} catch {
				throw this.recordingCleanupPending()
			}
			this.refuseIfHoldsKept(id)
			try {
				await this.evidence.removeDiscovery(id)
				return true
			} catch (err: unknown) {
				// The per-file deletion decision refused (a Keep committed after the pre-check).
				if (err instanceof ScannerApiError) throw err
				throw this.recordingCleanupPending()
			}
		}
		// WG9 req 2.6: refuse before any mutation; no cascade to kept media.
		this.refuseIfHoldsKept(id)
		// Fence producer intake before the deletion mutation can notify reentrant readers.
		for (const owner of this.channelRecordingOwners.values()) {
			if (this.store.discoveryIdOf(owner.observationId) === id) {
				owner.producer?.cancel("discovery-deleted")
				owner.tap.cancel()
			}
		}
		if (!this.store.delete(id)) return false
		noteDeletedProofId(this.proofDeletedIds, id)
		this.lastConfirm.delete(id)
		this.emitDiscovery(
			{ change: "deleted", discovery },
			this.store.currentRevision(),
		)
		for (const o of [...this.live.values(), ...this.recent])
			if (o.discoveryId === id) {
				o.discoveryId = null
				o.evidenceDeleted = true
			}
		// WG2 req 12.5: a deleted lockout no longer skips sweeps.
		if (discovery.operator?.lockout === true)
			await this.replanLockouts(discovery.sourceIds)
		try {
			await this.evidence.removeDiscovery(id)
		} catch (err: unknown) {
			if (
				err instanceof Error &&
				"code" in err &&
				err.code === "SCANNER_EVIDENCE_CLEANUP_PENDING"
			)
				throw this.recordingCleanupPending()
			throw err
		}
		return true
	}

	/** WG10 req 1.1: what Main passes to the keep service as `scannerDeleter`. */
	scannerRecordingDeleter(): ScannerRecordingDeleter {
		return this.recordingDeleter
	}

	recordingPath(recordingId: string): string | null {
		if (
			/~analog-[0-9a-f-]{36}\.wav$/i.test(recordingId) &&
			!this.evidence.analogAuthorityReady
		)
			throw this.recordingEvidenceUnavailable()
		return this.evidence.recordingPath(recordingId)
	}

	async evidencePath(
		discoveryId: string,
		kind: "psd" | "iq",
	): Promise<string | null> {
		// Before any path join: an id is never a path fragment (Task 36 review).
		requireDiscoveryIdFormat(discoveryId)
		if (!this.store.get(discoveryId)) return null
		const dir = join(this.storageDir, "evidence", discoveryId)
		if (kind === "psd") {
			const path = join(dir, "psd.json")
			return existsSync(path) ? path : null
		}
		const files = await readdir(dir).catch(() => [] as string[])
		if (!this.store.get(discoveryId)) return null
		const iq = files
			.filter(f => f.startsWith("iq-") && f.endsWith(".cu8"))
			.sort()
		return iq.length > 0 ? join(dir, iq[iq.length - 1]!) : null
	}

	listCaptures(): ScannerCapture[] {
		return this.captures.list()
	}

	capturePath(id: string, kind: "cu8" | "json"): string | null {
		return this.captures.path(id, kind)
	}

	deleteCapture(id: string): Promise<boolean> {
		// Not before a pending state backup has linked the capture in (setDeletionGate).
		const gate = this.persistence.backupPending()
		return gate
			? gate.then(() => this.captures.delete(id))
			: this.captures.delete(id)
	}

	/**
	 * WG11 req 5.3: the scanner identity of a live track of `sourceId`, for the spectrum service's
	 * frame tracks. O(1): one `live` map lookup, then `discoveryIdOf` (the merge survivor) and
	 * `identityOf` (scalars, no clone). Never throws; null when the track is unknown, of another source, ended, or has no discovery. `trackId` is the full
	 * tracker id of the chain's current track (after a max-duration rollover, the successor's).
	 * Keyed on it with the same-source check, two sources' equal suffixes never cross-match.
	 */
	trackIdentity(
		sourceId: string,
		trackId: string,
	): SpectrumFrameTrackScanner | null {
		try {
			const live = this.live.get(trackId)
			if (
				!live ||
				live.sourceId !== sourceId ||
				live.endedAt !== undefined ||
				!live.discoveryId
			)
				return null
			const id = this.store.discoveryIdOf(live.observationId)
			if (id === undefined) return null
			const d = this.store.identityOf(id)
			if (!d || !d.protocol || !d.confidence) return null
			return {
				discoveryId: d.id,
				protocol: d.protocol,
				confidence: d.confidence,
			}
		} catch {
			return null
		}
	}

	async listen(discoveryId: string): Promise<ListenResult> {
		const discovery = this.store.get(discoveryId)
		if (!discovery)
			throw new ScannerApiError(
				`Discovery ${discoveryId} not found`,
				"SCANNER_DISCOVERY_NOT_FOUND",
				404,
			)
		if (discovery.operator?.lockout) {
			throw new ScannerApiError(
				"The discovery is locked out",
				"SCANNER_DISCOVERY_LOCKED_OUT",
				409,
			)
		}
		const sourceId = discovery.sourceIds[0]
		const caps = sourceId ? this.deps.sources.getCaps(sourceId) : undefined
		const strategy = this.deps.listen ?? liveAudioListen
		return strategy(discovery, {
			caps,
			usableHalfSpanHz: caps ? (caps.sampleRate * USABLE_FRACTION) / 2 : 0,
			liveDemod: this.deps.liveDemod,
		})
	}

	// === engines (SpectrumService consumers) ===

	private async openEngine(
		sourceId: string,
		jobId: string,
	): Promise<SpectrumEngine> {
		const engine = await this.spectrum.acquire(sourceId, `job:${jobId}`)
		// A display-opened engine emitted no stream event to the scanner (R2): the floor would still
		// hold an earlier instance's stop. Never above the live stream, so this is safe unconditionally.
		this.streamFloor.set(sourceId, engine.accounting().stream)
		await this.spectrum.refreshTuning(sourceId)
		this.updateMasks(sourceId)
		return engine
	}

	/** The engine's re-emitted "stop" (last consumer) or "released" (it stays up) closes the job's observations (R2). */
	private async closeEngine(sourceId: string, jobId: string): Promise<void> {
		await this.spectrum.release(sourceId, `job:${jobId}`)
	}

	/**
	 * R2 / I3: a new stream (restart, reconnect boundary, rate change, reconfigure) or the engine's
	 * stop ends every open track of the old stream. A recreated pipeline never closes them itself.
	 */
	private readonly onEngineStream = (
		sourceId: string,
		stream: number,
		reason: EngineStreamReason,
	): void => {
		this.cancelChannelSource(sourceId)
		if (reason === "stop") {
			this.detachIqEngine(sourceId)
			this.feedActivity(r => r.stop(sourceId))
		}
		this.streamFloor.set(sourceId, reason === "stop" ? stream + 1 : stream)
		// A summary of an ended stream never measures for identify.
		this.lastSummaries.delete(sourceId)
		this.closeLiveOn(sourceId, reason === "stop" ? "job-end" : "gap")
	}

	/** R2: a job released an engine that stays up (display or other jobs): observations end with the last job. */
	private readonly onEngineReleased = (sourceId: string): void => {
		const jobs =
			this.spectrum.allocation().consumers[sourceId]?.jobs.length ?? 0
		if (jobs === 0) this.closeLiveOn(sourceId, "job-end")
	}

	private readonly onSpectrumPipeline = (
		sourceId: string,
		ev: PipelineEvent,
		epoch: EngineEpoch,
	): void => this.onPipelineEvent(sourceId, ev, epoch)

	/**
	 * Synthesizes `track-close` from `live.lastTrack` for every live observation of the source.
	 * Idempotent: a closed track's later events are ignored (`closedTracks`).
	 */
	private closeLiveOn(sourceId: string, endReason: ObservationEndReason): void {
		for (const live of [...this.live.values()]) {
			if (live.sourceId !== sourceId || !live.lastTrack) continue
			this.onTrack(
				sourceId,
				{ kind: "track-close", track: live.lastTrack, endReason },
				true,
			)
		}
	}

	private engineTuning(sourceId: string): EngineTuning {
		const holder = this.arbiter.holder(sourceId)
		const spec = holder ? this.jobs.get(holder.jobId)?.spec : undefined
		if (!spec) return DEFAULT_TUNING
		return {
			fftSize: spec.fftSize,
			integrationMs: spec.integrationMs,
			thresholdDb: spec.thresholdDb,
			sensitivity: spec.sensitivity,
		}
	}

	/**
	 * Confirmed real signals per source (real-ranges.ts), by discovery id: seeded from the store
	 * once it is restored, then kept by every discovery event. The engine's spur masks never
	 * cover them; it gets the most recently seen MAX_REAL_RANGES.
	 */
	private readonly realRanges = new Map<
		string,
		Map<string, { startHz: number; endHz: number; seenMs: number }>
	>()
	/** Suspensions the source's pipeline last reported (stats `spurMask`), for the log. */
	private readonly spurSuspensionsSeen = new Map<string, number>()

	/** Seeds a source's confirmed real signals from the store; false while the store restores. */
	private seedRealRanges(sourceId: string): boolean {
		if (this.realRanges.has(sourceId)) return true
		if (this.store.isRestoring()) return false
		const m = new Map<
			string,
			{ startHz: number; endHz: number; seenMs: number }
		>()
		for (const r of this.store.confirmedRealRanges(sourceId))
			m.set(r.id, { startHz: r.startHz, endHz: r.endHz, seenMs: r.seenMs })
		this.realRanges.set(sourceId, m)
		return true
	}

	private pushRealRanges(sourceId: string): void {
		const engine = this.spectrum.engine(sourceId)
		const m = this.realRanges.get(sourceId)
		if (!engine || !m) return
		const ranges = [...m.values()]
			.sort((a, b) => b.seenMs - a.seenMs)
			.slice(0, MAX_REAL_RANGES)
			.map(r => ({ startHz: r.startHz, endHz: r.endHz }))
		engine.setRealRanges(ranges)
	}

	/** A discovery event: a record that is (or stops being) confirmed real changes its sources' list. */
	private noteRealRange(data: ScannerDiscoveryEventData): void {
		const d = data.discovery
		const range = data.change === "deleted" ? null : confirmedRealRange(d)
		for (const [sourceId, m] of this.realRanges) {
			let dirty = false
			for (const id of data.mergedIds ?? []) if (m.delete(id)) dirty = true
			if (range === null || !d.sourceIds.includes(sourceId)) {
				if (m.delete(d.id)) dirty = true
			} else {
				const prev = m.get(d.id)
				if (
					prev === undefined ||
					prev.startHz !== range.startHz ||
					prev.endHz !== range.endHz
				)
					dirty = true
				m.set(d.id, { ...range, seenMs: Date.parse(d.lastSeenAt) })
			}
			if (dirty) this.pushRealRanges(sourceId)
		}
		if (range !== null)
			for (const sourceId of d.sourceIds)
				if (!this.realRanges.has(sourceId) && this.seedRealRanges(sourceId))
					this.pushRealRanges(sourceId)
	}

	private updateMasks(sourceId: string): void {
		const engine = this.spectrum.engine(sourceId)
		if (!engine) return
		if (!this.realRanges.has(sourceId) && this.seedRealRanges(sourceId))
			this.pushRealRanges(sourceId)
		const specs = [...this.jobs.values()]
			.filter(j => j.spec.sourceId === sourceId && !isTerminal(j.state))
			.map(j => j.spec)
		const ranges = specs.flatMap(s => s.ranges.filter(isRangeEnabled))
		const targets = this.cfarTargets(sourceId, ranges)
		engine.setMasks({
			exclusions: intersectRanges(specs.map(s => s.exclusions)),
			cfarRanges: ranges.map(r => {
				const fa = targets.get(`${r.startHz}:${r.endHz}`)
				return {
					startHz: r.startHz,
					endHz: r.endHz,
					...(fa !== undefined ? { faTargetPerMhzMin: fa } : {}),
				}
			}),
			burstRanges: ranges
				.filter(r => (r.protocols ?? []).some(p => BURST_PROTOCOLS.has(p)))
				.map(r => ({ startHz: r.startHz, endHz: r.endHz })),
			rasters: this.maskRasters(sourceId, ranges),
			obwHz: [...new Set(ranges.flatMap(r => r.obwHz ?? []))],
			// § 6.2: in-window while no sweep lease holds the source (truncated segments → `edge`).
			inWindow: this.arbiter.holder(sourceId) === undefined,
		})
		// WG12 R 2.1: the channel gate follows every mask change (start, stop, range edit, lease).
		this.spectrum.setChannelPlan(sourceId, this.channelPlanOf(sourceId))
		this.updateRing(sourceId)
	}

	/**
	 * WG12 R 2.1: one channel-plan entry per enabled range of the source's running jobs, plus
	 * the band-plan view's ranges while the source's passive job runs (the gate clips entries
	 * to the tuned window). Null when no job runs on the source.
	 */
	channelPlanOf(sourceId: string): ChannelPlan | null {
		const records = [...this.jobs.values()].filter(
			j => j.spec.sourceId === sourceId && !isTerminal(j.state),
		)
		if (records.length === 0) return null
		const ranges = records.flatMap(j => j.spec.ranges.filter(isRangeEnabled))
		if (records.some(j => j.passive))
			for (const b of this.deps.bandplans?.() ??
				builtinBandplansFor(this.deps.region))
				ranges.push(...b.ranges.filter(isRangeEnabled))
		const entries = ranges.map((r): ChannelPlanEntry => {
			const raster = slotRasterOf(r)
			const width =
				r.obwHz?.[0] ?? raster?.spacingHz ?? CHANNEL_GATE_DEFAULT_WIDTH_HZ
			return {
				startHz: r.startHz,
				endHz: r.endHz,
				widthHz: Math.min(
					CHANNEL_GATE_MAX_WIDTH_HZ,
					Math.max(CHANNEL_GATE_MIN_WIDTH_HZ, width),
				),
				rasterHz: raster?.spacingHz ?? null,
				firstChannelHz: raster?.firstChannelHz ?? null,
				// A11: the same burst rule as the masks' burstRanges.
				burst: (r.protocols ?? []).some(p => BURST_PROTOCOLS.has(p)),
				rangeKey: `${Math.round(r.startHz)}:${Math.round(r.endHz)}`,
			}
		})
		return { sourceId, entries, defaultWidthHz: CHANNEL_GATE_DEFAULT_WIDTH_HZ }
	}

	/**
	 * SF1 req 2.5: the CFAR false-alarm target per `start:end` of the enabled ranges that set a
	 * sensitivity. Ranges sharing a span take the largest target (the most sensitive); a range
	 * without one counts as the pipeline target. A span whose target equals the pipeline's gets
	 * no entry, so jobs without per-range sensitivity send exactly today's masks.
	 */
	private cfarTargets(
		sourceId: string,
		ranges: readonly ScanRange[],
	): Map<string, number> {
		const settingsFa = this.settings().detection.faTargetPerMhzMin
		const pipelineFa = faTargetForSensitivity(
			this.engineTuning(sourceId).sensitivity ??
				this.settings().detection.sensitivity,
			settingsFa,
		)
		const spans = new Map<string, { fa: number; set: boolean }>()
		for (const r of ranges) {
			const key = `${r.startHz}:${r.endHz}`
			const set = r.sensitivity !== undefined
			const fa = r.sensitivity
				? faTargetForSensitivity(r.sensitivity, settingsFa)
				: pipelineFa
			const prev = spans.get(key)
			spans.set(key, {
				fa: prev ? Math.max(prev.fa, fa) : fa,
				set: set || (prev?.set ?? false),
			})
		}
		const out = new Map<string, number>()
		for (const [key, span] of spans)
			if (span.set && span.fa !== pipelineFa) out.set(key, span.fa)
		return out
	}

	/**
	 * trial choice: segment-split rasters, each bounded to its range. The passive job adds the band
	 * plans' rasters, as `channelPlanOf` adds their channel slots, so busy bands split at
	 * channel edges even though the passive job's own range has no raster.
	 */
	private maskRasters(
		sourceId: string,
		ranges: readonly ScanRange[],
	): MaskRaster[] {
		const all = [...ranges]
		const passive = [...this.jobs.values()].some(
			j => j.spec.sourceId === sourceId && !isTerminal(j.state) && j.passive,
		)
		if (passive)
			for (const b of this.deps.bandplans?.() ??
				builtinBandplansFor(this.deps.region))
				all.push(...b.ranges.filter(isRangeEnabled))
		const out: MaskRaster[] = []
		const seen = new Set<string>()
		for (const r of all)
			for (const x of r.rasters ?? []) {
				const key = `${x.spacingHz}:${x.firstChannelHz}:${r.startHz}:${r.endHz}`
				if (seen.has(key)) continue
				seen.add(key)
				out.push({ ...x, startHz: r.startHz, endHz: r.endHz })
			}
		return out
	}

	/**
	 * Placement rasters at `hz`: the running jobs' ranges, plus (trial choice, follow-up 6.1) the band
	 * plans' ranges while the source's passive job runs, so a passive record keys to its channel.
	 */
	private rastersAt(sourceId: string, hz: number) {
		const jobs = [...this.jobs.values()].filter(
			j => j.spec.sourceId === sourceId && !isTerminal(j.state),
		)
		const out = jobs
			.flatMap(j => j.spec.ranges)
			.filter(r => isRangeEnabled(r) && hz >= r.startHz && hz <= r.endHz)
			.flatMap(r => r.rasters ?? [])
		if (jobs.some(j => j.passive))
			out.push(...this.channelRastersAt(sourceId, hz))
		return out
	}

	/**
	 * Copy detection's raster fit of `hz` (a raw centre): the discovery placement's rasters and the
	 * source's learned frequency correction (DiscoveryStore.rasterFit), unknown with no raster.
	 */
	private rasterFit(
		sourceId: string,
		hz: number,
		obwHz: number | null,
	): RasterFit {
		return this.store.rasterFit(sourceId, hz, obwHz)
	}

	/**
	 * Amendment 10 (DQ 1.16): while the source's passive job runs, every raster of each band plan
	 * range at `hz`. The store keeps, per observation, only the rasters at least half its OBW
	 * wide, then snaps to the nearest and otherwise keys to the nearest channel of the finest:
	 * a 3 kHz airband carrier keys to its 8.33 kHz channel, a 50 kHz VDL2 burst to its 25 kHz one.
	 */
	private channelRastersAt(sourceId: string, hz: number) {
		const passive = [...this.jobs.values()].some(
			j => j.spec.sourceId === sourceId && !isTerminal(j.state) && j.passive,
		)
		if (!passive) return []
		const out: NonNullable<ScanRange["rasters"]> = []
		for (const b of this.deps.bandplans?.() ??
			builtinBandplansFor(this.deps.region))
			for (const r of b.ranges) {
				if (!isRangeEnabled(r) || hz < r.startHz || hz > r.endHz) continue
				for (const x of r.rasters ?? []) if (x.spacingHz > 0) out.push(x)
			}
		return out
	}

	// === pipeline events → observations ===

	/** O(1) per event plus O(tracks) per block inside the ranker. */
	private feedPipeline(sourceId: string, ev: PipelineEvent): void {
		if (!this.deps.channelActivity) return
		if (
			ev.kind !== "epoch-started" &&
			ev.kind !== "block-summary" &&
			ev.kind !== "track-close"
		)
			return
		const engineId = this.activityEngineId(sourceId)
		if (engineId === null) return
		this.feedActivity(r => {
			if (ev.kind === "epoch-started")
				r.ingestEpoch(sourceId, engineId, ev.epoch)
			else if (ev.kind === "block-summary")
				r.ingestBlock(sourceId, engineId, ev.summary)
			else r.ingestTrack(sourceId, engineId, ev.track)
		})
	}

	private onPipelineEvent(
		sourceId: string,
		ev: PipelineEvent,
		epoch: EngineEpoch,
	): void {
		const drivers = this.driversOn(sourceId)
		this.feedPipeline(sourceId, ev)
		switch (ev.kind) {
			case "epoch-started":
				this.widebandAnalog.epochStarted(sourceId, epoch)
				this.recorder.epochChanged(sourceId, ev.epoch, ev.startSample)
				this.store.clearPending(sourceId) // DQ 1.5: a retune drops pending evidence
				this.syncIqCapture(sourceId, epoch)
				this.probes
					.onEpoch(sourceId, ev.epoch, epoch.centreHz)
					.catch((err: unknown) =>
						this.log.warn({ err }, "Probe epoch change failed"),
					)
				for (const d of drivers) d.onEpochStarted(epoch)
				return
			case "stale-discard":
				for (const d of drivers) d.onStale(ev.blocks)
				return
			case "track-open":
			case "track-update":
			case "track-close":
				this.onTrack(sourceId, ev)
				return
			case "transient":
				for (const d of drivers)
					if (d.covers(sourceId, ev.centreHz)) d.record.counts.transients += 1
				return
			case "block-summary":
				if (ev.analysedFrom !== undefined)
					this.widebandAnalog.reportsThrough(
						sourceId,
						ev.summary,
						ev.summary.endSample,
						ev.analysedFrom,
						ev.blockStart,
					)
				this.lastSummaries.set(sourceId, ev.summary)
				this.onBlockSummary(sourceId, ev.summary)
				// LO-locked spurs: the dwell's clock and the engine's receiver mask lines (flag only).
				this.store.noteReceiverLines(
					sourceId,
					ev.summary.centreHz,
					ev.summary.sampleRateHz,
					ev.summary.masks.spurRanges,
				)
				for (const d of drivers)
					d.onBlock(ev.summary.endSample, ev.summary.overload)
				return
			case "untracked-retune":
				// § 4.7: the engine already marked the epoch unverified; sweeps re-send their hop,
				// in-window jobs continue with unverified observations.
				// DT (R 1.2): the holder's next same-centre retune must write, not no-op.
				this.arbiter.distrust(sourceId)
				for (const d of drivers) d.onUntrackedRetune()
				return
			case "stats": {
				// A spur mask met a confirmed signal and was suspended on its bins (counted by the pipeline).
				const n = ev.stats.spurMask?.suspensions
				if (
					n !== undefined &&
					n > (this.spurSuspensionsSeen.get(sourceId) ?? 0)
				)
					this.log.info(
						{
							sourceId,
							suspensions: n,
							suspendedBlocks: ev.stats.spurMask?.suspendedBlocks,
						},
						"Spur mask suspended on a confirmed signal",
					)
				if (n !== undefined) this.spurSuspensionsSeen.set(sourceId, n)
				return
			}
		}
	}

	/**
	 * `synthetic`: a close built by closeLiveOn (no probe decisions). An event of a stream that
	 * already ended (late, thread host) never reopens anything: a track seen first there is closed
	 * right away like the rest of its stream (R2).
	 */
	private onTrack(
		sourceId: string,
		ev: Extract<
			PipelineEvent,
			{ kind: "track-open" | "track-update" | "track-close" }
		>,
		synthetic = false,
	): void {
		const track = ev.track
		const final = !synthetic && ev.kind === "track-close"
		if (this.closedTracks.has(track.trackId)) {
			// A real close after a synthetic one can extend an already barred span.
			this.widebandAnalog.notePrivacy(track, false, true, final)
			return
		}
		const now = this.now()
		if (
			this.deps.transmissions &&
			ev.kind === "track-open" &&
			ev.rolloverFrom !== undefined
		)
			this.remember(this.rolloverOf, track.trackId, ev.rolloverFrom, now)
		const covering = this.driversOn(sourceId).filter(d =>
			d.covers(sourceId, track.centreHz),
		)
		let live = this.live.get(track.trackId)
		const opened = !live
		if (!live) {
			// A refused track may still overlap another file's pre-roll or hang.
			if (
				covering.length === 0 ||
				(track.gate !== undefined && track.gate !== "passed")
			)
				this.widebandAnalog.notePrivacy(
					track,
					false,
					covering.length === 0 ||
						covering.some(d => d.record.spec.record.analog),
					final,
				)
			if (covering.length === 0) return
			// Only gate-accepted emissions become observations and receive trials.
			if (track.gate !== undefined && track.gate !== "passed") {
				this.refuseAnalog(
					{ sourceId, observationId: null, discoveryId: null },
					`gate-${track.gate}`,
				)
				if (ev.kind === "track-close") this.gateNeverPassedTracks++
				if (ev.kind === "track-close" && track.gate === "below")
					for (const d of covering) d.record.counts.transients += 1
				this.noteCandidate(sourceId, ev, covering)
				return
			}
			live = {
				observationId: `o_${ulid(now)}`,
				sourceId,
				trackId: track.trackId,
				epoch: track.epoch,
				jobIds: [],
				discoveryId: null,
				startedAt: now,
				classification: this.classify(track, sourceId),
				probeIds: new Set(),
				lastActivityAt: now,
				lastIngestAt: 0,
				lastTrack: track,
				decoded: false,
				encrypted: false,
			}
			this.live.set(track.trackId, live)
			this.claimTx(live, track)
			this.emitActivity(live, track, true)
		}
		if (
			track.gate === "passed" &&
			live.epoch === track.epoch &&
			live.gatePassedAt === undefined
		)
			live.gatePassedAt = now
		for (const d of covering)
			if (!live.jobIds.includes(d.record.id)) live.jobIds.push(d.record.id)
		// After the job ids: the capture-enabled covering job decides (Task 34a).
		if (opened) this.openCapture(live, track)
		live.lastTrack = track
		this.ambientObservations.upsert(live)
		if (track.flags.edge) this.dropEdgeIqCapture(live.observationId)
		live.lastActivityAt = now
		if (ev.kind !== "track-open")
			live.classification = this.classify(track, sourceId)
		const late = track.stream < (this.streamFloor.get(sourceId) ?? 0)
		const endReason: ObservationEndReason | undefined =
			ev.kind === "track-close"
				? this.endReason(sourceId, ev.endReason)
				: late
					? "gap"
					: undefined
		const closing = endReason !== undefined
		const throttledIngest =
			closing ||
			(now - live.startedAt >= 1000 && now - live.lastIngestAt >= 1000)
		const everIngested = live.lastIngestAt !== 0
		const pendingBeforeIngest = live.discoveryId === null
		if (throttledIngest) this.ingest(live, track, endReason)
		// WG12 req 4.3: first gate pass. Inside the first second the throttle has
		// not materialized a discovery, so ingest once, then ask. A later pass
		// does not ask again. WG11 6.3 bounds stay inside requestIqCapture.
		const captureAtGate = gatePassCapture({
			synthetic,
			late,
			closing,
			gate: track.gate,
			hasDiscovery: live.discoveryId !== null,
			ingestedThisSnapshot: throttledIngest,
			everIngested: everIngested || throttledIngest,
			alreadyRequested: this.iqTried.has(live.observationId),
		})
		if (captureAtGate.materialize) this.ingest(live, track)
		if (
			!synthetic &&
			!late &&
			(!closing || endReason === "quiet" || endReason === "max-duration") &&
			(track.gate === undefined || track.gate === "passed")
		)
			this.requestJobAnalog(live, track)
		else if (
			!synthetic &&
			!late &&
			track.gate !== undefined &&
			track.gate !== "passed"
		)
			this.refuseAnalog(live, `gate-${track.gate}`)
		if (captureAtGate.request && !this.analogDeferred.has(live.observationId)) {
			this.requestIqCapture(live, track)
		} else if (
			admittedAtClose({
				synthetic,
				late,
				endReason,
				gate: track.gate,
				pendingBefore: pendingBeforeIngest,
				hasDiscovery: live.discoveryId !== null,
				alreadyRequested: this.iqTried.has(live.observationId),
				analogDeferred: this.analogDeferred.has(live.observationId),
			})
		) {
			// A burst the store admitted only on its closing ingest (a short packet or over promoted
			// by pending or airtime evidence) never asked as an admitted track: ask now, before the
			// close below ends the capture. The port's 2 s ring still holds a burst that closed
			// within it, so the first packet can be replayed; the port's own budgets apply.
			this.requestIqCapture(live, track)
		}
		const needs =
			!synthetic && !late && this.needsConfirm(live, track, !closing)
		for (const d of covering) d.onTrack(live, track, needs)
		if (!closing) {
			this.endAnalogCaptureEarly(live, track)
			this.refineLiveChannel(live, track)
			this.recordWideband(live, track)
			return
		}
		this.closingProof =
			endReason === undefined
				? null
				: { observationId: live.observationId, endReason }
		try {
			const veto = this.widebandAnalog.closed(
				live.observationId,
				track,
				endReason === "quiet" || endReason === "max-duration"
					? null
					: endReason === "retune" || endReason === "hop"
						? "epoch-changed"
						: endReason === "gap"
							? "stream-changed"
							: "track-ended",
				{
					analogFm: live.classification.class === "analog-fm",
					nonAnalog: definitelyNotAnalogFm(live),
					spectralDigital:
						nonAnalogFmClass(live.classification.class) &&
						!definitelyNotAnalogFm(live),
					digitalClass: digitalClass(live.classification.class),
					discoveryId: this.store.discoveryIdOf(live.observationId) ?? null,
					// Encrypted evidence may arrive after the last update: vetoed here too.
					encrypted: live.encrypted,
					recordAllowed: this.widebandRecordAllowed(live),
				},
				final,
			)
			if (veto) this.lateVeto.set(live, veto)
		} finally {
			this.closingProof = null
		}
		if (
			(endReason !== "quiet" && endReason !== "max-duration") ||
			!this.finishChannelRecording(live.observationId)
		)
			this.cancelChannelObservation(
				sourceId,
				live.observationId,
				endReason === "gap" ? "stream-changed" : "cancelled",
			)
		if (endReason !== "quiet" && endReason !== "max-duration")
			this.analogJobs.get(live.observationId)?.controller.abort()
		this.rememberClosed(track.trackId)
		const deferredAnalog = this.analogDeferred.get(live.observationId)
		if (deferredAnalog?.captureId != null)
			this.deps.iqCapture?.end(deferredAnalog.captureId)
		this.endIqCapture(live)
		for (const jobId of live.jobIds)
			this.drivers.get(jobId)?.onTrackClosed(track.trackId)
		this.probes.trackClosed(track.trackId)
		if (live.gatePassedAt === undefined && track.gate !== undefined)
			this.gateNeverPassedTracks++
		const closed = live
		// DQ 1.4e: a burst capture whose track turned edge after it opened is never kept (the flag
		// is sticky, so the closing snapshot holds it). Closing at the lowest sample index leaves
		// the recorder an empty window, which it discards (staging file removed) and never commits.
		this.recorder.close(
			live.observationId,
			track.flags.edge ? Number.MIN_SAFE_INTEGER : track.lastSample,
			() => this.captureCloseInfo(closed, track),
		)
		this.live.delete(track.trackId)
		live.endedAt = now
		if (endReason !== undefined) live.endReason = endReason
		this.recent.push(live)
		this.ambientObservations.upsert(live)
		this.emitActivity(live, track, false)
		this.endTx(live, track, endReason, now)
		if (live.probeIds.size === 0 && live.discoveryId)
			this.markRecording(live.observationId, "none")
		this.writePsdEvidence(live).catch((err: unknown) =>
			this.log.warn(
				{ err, observationId: live.observationId },
				"PSD evidence write failed",
			),
		)
	}

	/**
	 * Tells the covering sweeps about a track the gate has not answered: its dwell listens for the
	 * answer (SweepScheduler.onCandidate). Not for a track of a stream that already ended.
	 */
	private noteCandidate(
		sourceId: string,
		ev: Extract<
			PipelineEvent,
			{ kind: "track-open" | "track-update" | "track-close" }
		>,
		covering: readonly JobDriver[],
	): void {
		const track = ev.track
		if (track.stream < (this.streamFloor.get(sourceId) ?? 0)) return
		if (ev.kind === "track-close") {
			for (const d of covering) d.onCandidateClosed?.(track)
			return
		}
		const sweeps = covering.filter(d => d.record.spec.mode === "sweep")
		if (sweeps.length === 0) return
		const minMs = channelGateMinDurationMs(
			this.channelPlanOf(sourceId)?.entries ?? [],
			track.centreHz,
			track.obwHz,
		)
		for (const d of sweeps) d.onCandidate?.(track, minMs)
	}

	/**
	 * A file's transmission: the producer's (the wideband recorder resolves it at the file's first
	 * sample), else the observation's while its transmission is open. A file begun once that
	 * transmission closed carries none (counted).
	 */
	private withTx(input: AnalogInput): AnalogInput {
		const port = this.deps.transmissions
		if (!port || input.txId !== undefined) return input
		const txId = port.openTxOf(`obs:${input.observationId}`)
		if (txId === null) {
			port.noteFileWithoutTx()
			return input
		}
		return { ...input, txId }
	}

	/** The observation's claim at its start (a rollover successor continues its predecessor). */
	private claimTx(live: LiveObservation, track: TrackSnapshot): void {
		const port = this.deps.transmissions
		if (!port) return
		const now = this.now()
		const pred = this.consume(this.rolloverOf, track.trackId, now)
		const continues =
			pred === undefined ? undefined : this.consume(this.rolloverTx, pred, now)
		try {
			const res = port.claim({
				origin: "scanner-observation",
				kind: "voice-analog",
				sourceId: live.sourceId,
				hz: track.centreHz,
				halfWidthHz: track.obwHz / 2,
				epoch: track.epoch,
				stream: track.stream,
				sample: track.startSample,
				...(continues !== undefined ? { continues } : {}),
				atMs: live.startedAt,
				alias: `obs:${live.observationId}`,
			})
			if (res !== null) this.liveTx.set(live.observationId, res)
		} catch {
			// The registry never blocks the track handler: the observation goes out without an id.
			this.noteTxPortFailure("claim")
		}
	}

	/** A registry call threw: counted and logged with the call name and count only. */
	private noteTxPortFailure(call: "claim" | "end" | "attach"): void {
		this.txPortFailures += 1
		this.log.debug(
			{ call, failures: this.txPortFailures },
			"Transmission registry call failed",
		)
	}

	/** The observation's claim ends with it; a max-duration close is remembered for its successor. */
	private endTx(
		live: LiveObservation,
		track: TrackSnapshot,
		endReason: ObservationEndReason | undefined,
		now: number,
	): void {
		const tx = this.liveTx.get(live.observationId)
		if (tx === undefined) return
		this.liveTx.delete(live.observationId)
		const reason = txEndReasonOf(endReason)
		try {
			this.deps.transmissions?.end(tx.claimant, now, reason)
		} catch {
			this.noteTxPortFailure("end")
		}
		if (reason === "max-duration")
			this.remember(this.rolloverTx, track.trackId, tx.txId, now)
	}

	/** Insertion order is age order: stale heads are dropped on every write (and read). */
	private remember(
		map: Map<string, Remembered>,
		key: string,
		value: string,
		now: number,
	): void {
		this.pruneRemembered(map, now)
		map.delete(key)
		map.set(key, { value, atMs: now })
		if (map.size > ROLLOVER_TX_KEEP) {
			const oldest = map.keys().next()
			if (oldest.done !== true) map.delete(oldest.value)
		}
	}

	private consume(
		map: Map<string, Remembered>,
		key: string,
		now: number,
	): string | undefined {
		this.pruneRemembered(map, now)
		const hit = map.get(key)
		if (hit === undefined) return undefined
		map.delete(key)
		return hit.value
	}

	private pruneRemembered(map: Map<string, Remembered>, now: number): void {
		for (const [key, r] of map) {
			if (now - r.atMs <= ROLLOVER_TX_MAX_AGE_MS) break
			map.delete(key)
		}
	}

	/** Rollover bookkeeping sizes (tests). */
	rolloverTxSizes(): { rolloverTx: number; rolloverOf: number } {
		return {
			rolloverTx: this.rolloverTx.size,
			rolloverOf: this.rolloverOf.size,
		}
	}

	private rememberClosed(trackId: string): void {
		this.closedTracks.add(trackId)
		if (this.closedTracks.size > CLOSED_TRACKS_KEEP) {
			const oldest = this.closedTracks.values().next()
			if (oldest.done !== true) this.closedTracks.delete(oldest.value)
		}
	}

	private endReason(
		sourceId: string,
		reason: ObservationEndReason,
	): ObservationEndReason {
		if (reason !== "retune") return reason
		const holder = this.arbiter.holder(sourceId)
		return sweepDrivesTuner(holder ? this.jobs.get(holder.jobId) : undefined)
			? "hop"
			: "retune"
	}

	/**
	 * WG2 req 13.2: the store's discovery changes raised by this ingest are emitted once its hits are
	 * counted, so the event of the attributed discovery carries `jobHits`.
	 */
	private ingest(
		live: LiveObservation,
		track: TrackSnapshot,
		endReason?: ObservationEndReason,
		decode?: DecodeEvidence,
		voiceProof?: VoiceProofIngest,
	): IngestedResult | null {
		const outer = this.ingestChanges
		const changes: [string, StoreChange, readonly string[] | undefined][] = []
		this.ingestChanges = changes
		let reported = new Map<string, Set<string>>()
		let result: IngestedResult | null = null
		try {
			const out = this.ingestTracked(live, track, endReason, decode, voiceProof)
			reported = out.reported
			result = out.result
		} finally {
			this.ingestChanges = outer
			for (const [id, change, mergedIds] of changes) {
				const jobIds = reported.get(id)
				this.emitDiscoveryChange(
					id,
					change,
					jobIds ? this.jobHitsOf([...jobIds], id) : [],
					mergedIds,
				)
			}
		}
		return result
	}

	/**
	 * Returns, per discovery, the jobs whose hits its events report: the observation's jobs on the
	 * discovery it is attributed to, plus every job the store newly credited in this ingest.
	 */
	private ingestTracked(
		live: LiveObservation,
		track: TrackSnapshot,
		endReason?: ObservationEndReason,
		decode?: DecodeEvidence,
		voiceProof?: VoiceProofIngest,
	): { reported: Map<string, Set<string>>; result: IngestedResult } {
		const reported = new Map<string, Set<string>>()
		const now = this.now()
		const sweep = live.jobIds.some(
			id => this.jobs.get(id)?.spec.mode === "sweep",
		)
		const last = this.lastSummaries.get(live.sourceId)
		// The tuning of the track's own window: epochs restart at 0 on every new stream, so match both.
		// A voice proof carries its recording session's own tuning (the window may have moved since).
		const window =
			last !== undefined &&
			last.stream === track.stream &&
			last.epoch === track.epoch
				? last
				: undefined
		const tuned =
			voiceProof !== undefined
				? {
						centreHz: voiceProof.tunedCentreHz,
						sampleRateHz: voiceProof.tunedSampleRateHz,
					}
				: window
		const dcCentred =
			tuned !== undefined &&
			dcCentredOf(track.centreHz, track.obwHz, tuned.centreHz)
		const waived = this.artefactKept(live, track)
		const res = this.store.ingest(
			{
				...(dcCentred ? { dcCentred: true } : {}),
				...(tuned !== undefined
					? {
							tunedCentreHz: tuned.centreHz,
							tunedSampleRateHz: tuned.sampleRateHz,
						}
					: {}),
				id: live.observationId,
				sourceId: live.sourceId,
				jobIds: live.jobIds,
				track,
				classification: live.classification,
				startedAt: live.startedAt,
				...txOf(this.liveTx.get(live.observationId)),
				...(endReason ? { endedAt: live.endedAt ?? now, endReason } : {}),
				...(live.hopIndex !== undefined ? { hopIndex: live.hopIndex } : {}),
				singleBlockSurfacingAllowed: sweep,
			},
			{
				...(decode ? { decode } : {}),
				...(waived ? { artefactWaived: true } : {}),
				...(voiceProof ? { voiceProof: { protect: voiceProof.protect } } : {}),
			},
		)
		const result: IngestedResult = {
			discoveryId: res.discoveryId,
			change: res.change,
			...(res.voiceProofRefused === undefined
				? {}
				: { voiceProofRefused: res.voiceProofRefused }),
		}
		live.lastIngestAt = now
		if (res.change === "transient" || res.discoveryId === null) {
			// A re-ingest that raised truncated/iqImage unlinks the observation (StoreMutation.removedObservations):
			// drop the link so evidence, recordings and activity events no longer point at the discovery.
			live.discoveryId = null
			// A refused voice proof is not another transient of its jobs: its close counted it.
			if (endReason && voiceProof === undefined)
				for (const id of live.jobIds) {
					const r = this.jobs.get(id)
					if (r) r.counts.transients += 1
				}
			return { reported, result }
		}
		if (live.discoveryId === null) {
			for (const id of live.jobIds) {
				const r = this.jobs.get(id)
				if (r) r.counts.observations += 1
			}
		}
		const report = (discoveryId: string, jobIds: readonly string[]): void => {
			let set = reported.get(discoveryId)
			if (!set) {
				set = new Set()
				reported.set(discoveryId, set)
			}
			for (const j of jobIds) set.add(j)
		}
		report(res.discoveryId, live.jobIds)
		// WG2 req 13.1: one hit per (observation, job) the store newly credits, including jobs joining
		// a placed observation and every pending observation a single-block promotion attaches.
		for (const a of res.attributed ?? []) {
			for (const jobId of a.jobIds) {
				if (!this.jobs.has(jobId)) continue
				const hits = this.hitsOf(jobId)
				hits.record(a.observationId, a.discoveryId, now, a.created)
				// WG6 req 2.1: an observation credited after it ended (a single-block promotion
				// attaching closed pending hits, or this ingest's own close) has its duration now.
				const ended = this.store.endedDurationOf(a.observationId)
				if (ended !== undefined)
					hits.ended(a.observationId, a.discoveryId, ended)
			}
			report(a.discoveryId, a.jobIds)
		}
		// WG6 req 2.1: a closing observation sets its duration on every job entry it is the
		// latest credit of (JobHits ignores jobs whose entry moved on or never credited it).
		if (endReason) {
			const durationMs =
				this.store.endedDurationOf(live.observationId) ?? now - live.startedAt
			for (const jobId of live.jobIds)
				this.hits
					.get(jobId)
					?.ended(live.observationId, res.discoveryId, durationMs)
		}
		// A capture taken while the observation was pending is an admitted track's capture now:
		// its pending slot goes back (pending-capture.ts).
		if (live.discoveryId === null)
			this.pendingCaptures.admitted(live.sourceId, live.observationId)
		live.discoveryId = res.discoveryId
		// A discovery proof belongs to its original transmission.
		live.decoded = live.acceptedIdentity !== undefined
		if (live.undecodedReason) {
			this.markUndecoded(live, live.undecodedReason)
			delete live.undecodedReason
		}
		this.dirty = true
		return { reported, result }
	}

	/**
	 * Voice proof (WidebandAnalogDeps.proveVoice): a classed, voiced recording session whose owner
	 * observation the store never admitted asks for its discovery. The owner's discovery when it
	 * has one, or the session's current one while the store holds it; `deleted` when the session's
	 * current discovery is one the user deleted (proofDeletedIds) or any of its observations found
	 * carries a user-deleted discovery's evidence. Otherwise it proves from the
	 * owner, or from its newest joined observation live or recent (request.joinedIds) when the
	 * owner aged out of `recent`, and refuses (a closed reason) unless that observation is live or recent with its last
	 * snapshot of the session's stream and epoch, classed analog-fm and not definitely another class,
	 * with no digital class and no accepted decode (rule six), not encrypted, with a covering job
	 * that records analog (or none), on a known tuning (the session's own) off the DC pedestal, its
	 * last snapshot not flagged spur, image or truncated, and the store not restoring. Then the
	 * ordinary ingest (this.ingest, so events and job hits follow) with IngestOptions.voiceProof:
	 * only the SNR and duration rules are bypassed (a band-edge track still needs its own 15 dB),
	 * and room is never made by evicting a discovery with an open analog operation (`store-full`).
	 * A store refusal carries the rule that refused (VoiceProofStoreRefusal); `store-refused` only
	 * when the store names none.
	 */
	private proveVoice(request: VoiceProofRequest): VoiceProofAnswer {
		if (this.store.isRestoring()) return { refused: "restoring" }
		// A session whose discovery the user deleted never proves it back, even once the
		// observations that carried the deletion aged out of `recent`.
		const held = request.discoveryId
		if (held !== undefined && held !== null && this.proofDeletedIds.has(held))
			return { refused: "deleted" }
		// A known discovery binds at once: the owner's, else the session's current one while the
		// store still holds it (its observations may have aged out of `recent` since).
		const known = this.store.discoveryIdOf(request.observationId)
		if (known !== undefined) return { discoveryId: known, created: false }
		if (held !== undefined && held !== null && this.store.has(held))
			return { discoveryId: held, created: false }
		// The owner, else the newest joined observation still live or recent (the owner aged out).
		const found: LiveObservation[] = []
		for (const id of [request.observationId, ...(request.joinedIds ?? [])]) {
			const o = this.findObservation(id)
			if (o !== undefined && o.sourceId === request.sourceId) found.push(o)
		}
		// A user-deleted discovery's evidence never comes back through a proof.
		if (found.some(o => o.evidenceDeleted)) return { refused: "deleted" }
		const first = found[0]
		if (first === undefined) return { refused: "no-observation" }
		const sameEpoch = (o: LiveObservation): boolean =>
			o.lastTrack !== null &&
			o.lastTrack.stream === request.stream &&
			o.lastTrack.epoch === request.epoch
		const live =
			first.observationId === request.observationId
				? first
				: found.find(sameEpoch)
		if (live === undefined || !sameEpoch(live))
			return { refused: "epoch-changed" }
		const joinedKnown = this.store.discoveryIdOf(live.observationId)
		if (joinedKnown !== undefined)
			return { discoveryId: joinedKnown, created: false }
		const track = live.lastTrack
		if (track === null) return { refused: "epoch-changed" }
		const cls = live.classification.class
		if (cls !== "analog-fm" || definitelyNotAnalogFm(live))
			return { refused: "not-analog" }
		if (
			digitalClass(cls) ||
			live.decoded ||
			live.acceptedIdentity !== undefined
		)
			return { refused: "digital" }
		if (live.encrypted) return { refused: "encrypted" }
		if (!this.widebandRecordAllowed(live)) return { refused: "not-allowed" }
		if (
			!Number.isFinite(request.tunedCentreHz) ||
			!Number.isFinite(request.tunedSampleRateHz) ||
			!(request.tunedSampleRateHz > 0)
		)
			return { refused: "tuning-unknown" }
		if (dcCentredOf(track.centreHz, track.obwHz, request.tunedCentreHz))
			return { refused: "dc-centred" }
		// Read defensively: a partial snapshot may carry no flags.
		const flags = track.flags as TrackSnapshot["flags"] | undefined
		if (
			flags === undefined ||
			flags.iqImage ||
			flags.spur === true ||
			flags.truncated
		)
			return { refused: "flagged" }
		// A discovery with an open analog operation (or the survivor of its folder id) is never
		// evicted for the proof's room: at most MAX_ACTIVE_ANALOG_OPERATIONS ids, and their owners.
		const protect = new Set<string>()
		for (const id of this.evidence.analogActiveDiscoveryIds()) {
			protect.add(id)
			const owner = this.store.aliasOwner(id)
			if (owner !== undefined) protect.add(owner)
		}
		const closing =
			this.closingProof?.observationId === live.observationId
				? this.closingProof.endReason
				: undefined
		const res = this.ingest(
			live,
			track,
			live.endedAt === undefined ? closing : live.endReason,
			undefined,
			{
				tunedCentreHz: request.tunedCentreHz,
				tunedSampleRateHz: request.tunedSampleRateHz,
				protect,
			},
		)
		const id = this.store.discoveryIdOf(live.observationId)
		if (id !== undefined)
			return { discoveryId: id, created: res?.change === "created" }
		return { refused: res?.voiceProofRefused ?? "store-refused" }
	}

	/**
	 * Whether `track`'s spur or IQ-image flag is not the artefact verdict for `live`: a placed
	 * observation whose classed, voiced recording the recorder still keeps over it, asked with what
	 * its next track() or closed() call for this snapshot will be given (keepsOverArtefact: every
	 * recorder veto checked first; a veto or refusal of the recording ends the waiver). Then neither
	 * the store's retraction nor the analog trial's `spur-image` refusal applies, and the recording
	 * keeps its association. A flag before the voice or before placement, a truncated track, or one
	 * the recorder would not keep is still the verdict. Asked anew on every flagged snapshot: there
	 * is no service-side copy of the answer.
	 */
	private artefactKept(live: LiveObservation, track: TrackSnapshot): boolean {
		// Read defensively: a partial snapshot (a test's, a replayed one) may carry no flags.
		const flags = track.flags as TrackSnapshot["flags"] | undefined
		if (flags === undefined || (!flags.iqImage && flags.spur !== true))
			return false
		return (
			live.discoveryId !== null &&
			!flags.truncated &&
			this.widebandAnalog.keepsOverArtefact(live.observationId, track, {
				analogFm: live.classification.class === "analog-fm",
				nonAnalog: definitelyNotAnalogFm(live),
				digitalClass: digitalClass(live.classification.class),
				encrypted: live.encrypted,
				recordAllowed: this.widebandRecordAllowed(live),
			})
		)
	}

	private hitsOf(jobId: string): JobHits {
		let h = this.hits.get(jobId)
		if (!h) {
			h = new JobHits(jobId)
			this.hits.set(jobId, h)
		}
		return h
	}

	/** One entry per job of the observation that tracks the discovery (WG2 req 13.2). */
	private jobHitsOf(
		jobIds: readonly string[],
		discoveryId: string,
	): ScanJobHit[] {
		const out: ScanJobHit[] = []
		for (const id of jobIds) {
			const hit = this.hits.get(id)?.entry(discoveryId)
			if (hit) out.push(hit)
		}
		return out
	}

	/** WG2 req 13.3: GET /api/scanner/jobs/:id/hits, most recent first. */
	jobHits(id: string, limit: number): ScanJobHitsResponse {
		this.requireJob(id)
		const h = this.hits.get(id)
		return {
			jobId: id,
			stats: h ? h.stats() : emptyHitStats(),
			hits: h ? h.list(limit) : [],
		}
	}

	private classifierContext(
		sourceId: string,
		centreHz: number,
	): {
		priors: Partial<Record<ScannerProtocol, number>>
		protocols: ScannerProtocol[]
	} {
		const specs = this.driversOn(sourceId)
			.filter(d => d.covers(sourceId, centreHz))
			.map(d => d.record.spec)
		const selections = specs.map(s => protocolsForFrequency(s, centreHz))
		const all = selections.length === 0 || selections.some(p => p.length === 0)
		const protocols = all ? [] : [...new Set(selections.flat())]
		const priors: Partial<Record<ScannerProtocol, number>> = {}
		const bandProtocols = specs
			.flatMap(s => s.ranges)
			.filter(
				r =>
					isRangeEnabled(r) &&
					centreHz >= r.startHz &&
					centreHz <= r.endHz &&
					(r.protocols ?? []).length > 0,
			)
			.flatMap(r => r.protocols ?? [])
		if (bandProtocols.length > 0) {
			for (const p of probeProtocols)
				if (!bandProtocols.includes(p)) priors[p] = 0.5
		}
		if (!all)
			for (const p of probeProtocols) if (!protocols.includes(p)) priors[p] = 0
		// WG11 req 1.4: a sweep silent at this frequency takes the band plan's ISM prior, so a young
		// land-mobile track is not an ISM burst (no probe) at the sweep's dwell decision.
		return {
			priors: withBandBurstPrior(
				{
					hz: centreHz,
					priors,
					protocols,
					rangesListProtocols: bandProtocols.length > 0,
					sweep: specs.some(s => s.mode === "sweep"),
				},
				() =>
					priorsFor(
						this.bandBurstRanges(
							this.deps.bandplans?.() ?? builtinBandplansFor(this.deps.region),
						),
						centreHz,
					),
			),
			protocols,
		}
	}

	private classify(track: TrackSnapshot, sourceId: string): Classification {
		// trial choice: on a rastered band a piece is at most its channel, never "wideband".
		let widest = 0
		for (const r of this.rastersAt(sourceId, track.centreHz))
			if (r.spacingHz > widest) widest = r.spacingHz
		const seen =
			widest > 0 && track.obwHz > widest ? { ...track, obwHz: widest } : track
		const c = classifySpectral(
			seen,
			this.classifierContext(sourceId, track.centreHz),
		)
		// § 4.7: unverified RF: spectral evidence alone never lifts a discovery past `candidate`.
		if (track.tuningTrust !== "unverified") return c
		this.tuningRefused(sourceId, "identification")
		return { ...c, tier: "spectral" }
	}

	/** A refusal the source's unproven tuning caused (GET /api/sources `tuningUnproven`). */
	private tuningRefused(
		sourceId: string,
		kind: "recording" | "identification",
	): void {
		try {
			;(
				this.deps.sources as Partial<Pick<SourceManager, "tuningUnproven">>
			).tuningUnproven?.noteRefusal(sourceId, kind)
		} catch {
			// Diagnostics only: a count is never worth a failed classification.
		}
	}

	/**
	 * Default-on analog recording; a job owning the observation may opt out (record.analog). A
	 * track not classed yet may start a shadow session where analog FM may be (`analogFmPossible`).
	 */
	private recordWideband(live: LiveObservation, track: TrackSnapshot): void {
		const analogFm = live.classification.class === "analog-fm"
		this.widebandAnalog.track({
			observationId: live.observationId,
			discoveryId: this.store.discoveryIdOf(live.observationId) ?? null,
			sourceId: live.sourceId,
			track,
			analogFm,
			nonAnalog: definitelyNotAnalogFm(live),
			digitalClass: digitalClass(live.classification.class),
			// A spectral class other than analog FM alone: its shadow has the lowest slot priority.
			spectralDigital:
				nonAnalogFmClass(live.classification.class) &&
				!definitelyNotAnalogFm(live),
			shadowAllowed:
				!analogFm &&
				!this.widebandAnalog.owns(live.observationId) &&
				this.analogFmPossible(track.centreHz),
			encrypted: live.encrypted,
			recordAllowed: this.widebandRecordAllowed(live),
			channelOwned: [...this.channelRecordingOwners.values()].some(
				owner => owner.observationId === live.observationId,
			),
		})
	}

	/** No covering job, or a covering job with record.analog. */
	private widebandRecordAllowed(live: LiveObservation): boolean {
		const specs = live.jobIds.flatMap(id => this.jobs.get(id)?.spec ?? [])
		return specs.length === 0 || specs.some(spec => spec.record.analog)
	}

	/**
	 * Read-only band plan lookup: some enabled range at `hz` lists analog-fm, or no range there
	 * lists any protocol (no band plan entry). O(band plan ranges) per call, only for tracks not
	 * yet recording or classed.
	 */
	private analogFmPossible(hz: number): boolean {
		let listed = false
		for (const b of this.deps.bandplans?.() ??
			builtinBandplansFor(this.deps.region))
			for (const r of b.ranges) {
				if (!isRangeEnabled(r) || hz < r.startHz || hz > r.endHz) continue
				const protocols = r.protocols ?? []
				if (protocols.includes("analog-fm")) return true
				if (protocols.length > 0) listed = true
			}
		return !listed
	}

	private refineLiveChannel(live: LiveObservation, track: TrackSnapshot): void {
		const ownership = this.deps.channelOwnership,
			profile = this.deps.channelProfile
		if (
			!this.channelTier.enabled ||
			!this.channelTaps ||
			!ownership?.ledger ||
			!profile ||
			this.consumerLifecycle.admissionSealed ||
			live.encrypted ||
			track.tuningTrust === "unverified" ||
			!Number.isFinite(track.obwHz) ||
			track.obwHz > 16_000 ||
			track.flags.truncated ||
			track.flags.edge ||
			track.flags.iqImage ||
			track.flags.spur
		)
			return
		const source = this.deps.sourceConfigs.find(
			config => config.id === live.sourceId,
		)
		if (!source || source.type === "recording") return
		const engine = this.spectrum.engine(live.sourceId)
		if (!engine || engine.format !== "U8_IQ") return
		const epoch = engine.currentEpoch()
		const caps = this.deps.sources.getCaps(live.sourceId)
		if (
			!caps ||
			caps.kind !== "iq" ||
			caps.format !== "U8_IQ" ||
			caps.sampleRate !== epoch.sampleRateHz ||
			caps.centerFreq !== epoch.centreHz
		)
			return
		const offsetCount = this.probes
			.status()
			.filter(probe => probe.transport === "offset").length
		if (
			!this.probes.channelBaselineKnown ||
			profile.baselineEngineCount !== this.spectrum.sourceIds().length ||
			profile.baselineOffsetCount !== offsetCount ||
			![...this.channelEngineStarts].every(
				([id, started]) => this.spectrum.engine(id) === started,
			)
		)
			return
		const admission = ownership.ledger.admissionSnapshot()
		if (
			!updateChannelAdmission(
				ownership.ledger,
				admission.version,
				profile.baseline,
				{
					cpu: Math.min(profile.limits.cpu, this.settings().cpuBudgetCores),
					bytes: profile.limits.bytes,
				},
			)
		)
			return
		const identity = Object.freeze({})
		const admissionRevision = this.channelAdmissionRevision
		const captureCurrent = (): boolean => {
			const now = engine.currentEpoch()
			const currentCaps = this.deps.sources.getCaps(live.sourceId)
			return (
				this.channelAdmissionRevision === admissionRevision &&
				this.probes.channelBaselineKnown &&
				profile.baselineEngineCount === this.spectrum.sourceIds().length &&
				profile.baselineOffsetCount ===
					this.probes.status().filter(probe => probe.transport === "offset")
						.length &&
				currentCaps?.kind === "iq" &&
				currentCaps.format === "U8_IQ" &&
				currentCaps.sampleRate === epoch.sampleRateHz &&
				currentCaps.centerFreq === epoch.centreHz &&
				!this.consumerLifecycle.admissionSealed &&
				this.spectrum.engine(live.sourceId) === engine &&
				channelTapEpochCurrent(epoch, now) &&
				!live.encrypted
			)
		}
		const current = (): boolean =>
			captureCurrent() &&
			this.live.get(live.trackId) === live &&
			!live.evidenceDeleted
		this.channelTaps.begin({
			attempt: Object.freeze({
				observationId: live.observationId,
				trackId: live.trackId,
				identity,
				sourceId: live.sourceId,
				decoderId: `scanner-tap-${ulid(this.now())}`,
				engine,
				engineInstanceId: recordingEngineInstanceId(engine),
				stream: epoch.stream,
				epoch: epoch.epoch,
				captureRateHz: epoch.sampleRateHz,
				captureCentreHz: epoch.centreHz,
				targetHz: track.centreHz,
				tuningTrust: epoch.tuningTrust,
				gainKey: epoch.gainKey,
			}),
			current: captureCurrent,
			minMs: this.channelTier.minMs,
			collected: (result, tap) => {
				try {
					if (!current() || !tap.current) return
					const features = extractChannelFeatures(result.samples, {
						outputRateHz: result.outputRateHz,
						format: result.format,
						snrDb: track.snrDb,
						minMs: this.channelTier.minMs,
						gaps: result.gaps,
					})
					const refined = refineChannelClassification(
						live.classification,
						features,
						{
							...this.classifierContext(live.sourceId, track.centreHz),
							rfTrusted: epoch.tuningTrust !== "unverified",
							obwHz: track.obwHz,
						},
					)
					const discoveryId = this.store.discoveryIdOf(live.observationId)
					if (
						refined.kind !== "refined" ||
						!discoveryId ||
						!current() ||
						!tap.current
					)
						return
					this.store.applyClassification(discoveryId, refined.classification)
					if (
						current() &&
						tap.current &&
						this.store.discoveryIdOf(live.observationId) === discoveryId
					)
						live.classification = refined.classification
				} finally {
					// Classifier F is settled by ChannelTaps after this callback returns.
					void Promise.resolve()
						.then(() => this.startChannelRecording(live, tap, current))
						.catch(() => {
							tap.cancel()
						})
				}
			},
		})
	}

	private async startChannelRecording(
		live: LiveObservation,
		tap: ChannelTapHandle,
		current: () => boolean,
	): Promise<void> {
		const binding = tap.prepared.lifecycle.binding
		const channels = this.deps.channels
		const job = live.jobIds
			.map(id => this.jobs.get(id)?.spec)
			.find(spec => spec?.record.analog)
		const discoveryId = this.store.discoveryIdOf(live.observationId)
		if (
			!this.channelProducerAdopted ||
			this.widebandAnalog.owns(live.observationId) ||
			!current() ||
			!binding ||
			!channels ||
			!job ||
			!discoveryId ||
			live.classification.class !== "analog-fm" ||
			live.encrypted
		) {
			await tap.finish()
			return
		}
		const attempt = tap.prepared.lifecycle.attempt
		const token = tap.prepared.handle.requestToken
		const identity: RecordingGrantIdentity = Object.freeze({
			provider: channels,
			token,
			binding: Object.freeze({
				sourceId: attempt.sourceId,
				engineInstanceId: attempt.engineInstanceId,
				stream: attempt.stream,
				epoch: attempt.epoch,
				channelId: binding.channelId,
				channelGeneration: binding.generation,
				inputFormat: "cf32" as const,
				inputSampleRateHz: 48000,
				groupDelayInputSamples: binding.realised.groupDelaySamples,
				targetHz: attempt.targetHz,
				captureCentreHz: attempt.captureCentreHz,
				tuningTrust: attempt.tuningTrust,
			}),
		})
		let resolveNative!: (outcome: RecordingNativeOutcome) => void
		const nativeOwnershipSettled = new Promise<RecordingNativeOutcome>(
			resolve => {
				resolveNative = resolve
			},
		)
		const owner = {
			identity,
			tap,
			observationId: live.observationId,
			producer: undefined as RecordingProducerHandle | undefined,
			offProof: undefined as (() => void) | undefined,
			nativeClosed: false,
			componentClosed: false,
			inspect: undefined as (() => void) | undefined,
		}
		// One source slot already owns this exact token, including its pending/closing liabilities.
		if (this.channelRecordingOwners.has(token)) {
			tap.cancel()
			return
		}
		this.channelRecordingOwners.set(token, owner)
		const inspect = (): void => {
			const state = tap.prepared.handle.snapshot()
			if (
				!owner.nativeClosed &&
				state.logical === "terminal" &&
				state.native === "settled"
			) {
				owner.nativeClosed = true
				resolveNative(
					Object.freeze({ status: "released", provider: channels, token }),
				)
			}
			if (
				owner.nativeClosed &&
				owner.componentClosed &&
				state.local === "settled" &&
				Object.values(state.components).every(value => value === "settled")
			) {
				owner.offProof?.()
				owner.offProof = undefined
				if (this.channelRecordingOwners.get(token) === owner)
					this.channelRecordingOwners.delete(token)
			}
		}
		owner.inspect = inspect
		owner.offProof = tap.prepared.handle.onChange(inspect)
		try {
			if (!current() || !tap.current)
				throw new WaveKitError(
					"Scanner recording grant ended",
					"SCANNER_CHANNEL_UNAVAILABLE",
				)
			const producer = this.channelProducers.begin({
				...identity,
				discoveryId,
				observationId: live.observationId,
				recordAudio: true,
				analogFm: true,
				encrypted: false,
				thresholdDbfs: job.thresholdDb,
				nativeOwnershipSettled,
			})
			owner.producer = producer
			const settled = producer.settled.then(result => {
				owner.componentClosed = result.componentClosed
				inspect()
				return result.componentClosed
					? { ok: true as const }
					: {
							ok: false as const,
							state: "failed" as const,
							detail: "Scanner analog producer cleanup failed",
						}
			})
			if (
				!tap.attachAnalog({
					push: samples => {
						void producer.push(samples).catch(() => {
							producer.cancel("channel-invalidated")
							tap.cancel()
						})
					},
					cancel: () => producer.cancel("channel-invalidated"),
					settled,
					filesystemSettled: producer.settled.then(result => result.filesystem),
					operationSettled: producer.settled.then(result => result.operation),
				})
			)
				producer.cancel("channel-invalidated")
			inspect()
		} catch {
			tap.cancel()
			// No manufactured component/native proof: a begun but missing owner remains unknown.
		}
	}

	private finishChannelRecording(observationId: string): boolean {
		for (const owner of this.channelRecordingOwners.values()) {
			if (owner.observationId !== observationId || !owner.producer) continue
			owner.tap.sealIntake()
			void owner.producer.finish("track-ended").catch(() => owner.tap.cancel())
			return true
		}
		return false
	}

	private cancelChannelSource(
		sourceId: string,
		cut: AnalogCut = "source-lost",
	): void {
		this.channelProducers?.cancelSource(sourceId, cut)
		this.channelTaps?.cancelSource(sourceId)
	}

	private cancelChannelObservation(
		sourceId: string,
		observationId: string,
		cut: AnalogCut,
	): void {
		for (const owner of this.channelRecordingOwners.values()) {
			if (
				owner.observationId !== observationId ||
				owner.identity.binding.sourceId !== sourceId
			)
				continue
			owner.producer?.cancel(cut)
			owner.tap.cancel()
		}
		this.channelTaps?.cancelObservation(sourceId, observationId)
	}

	/** Revoke before newly uncovered workload/limits can reach an atomic core dequeue. */
	private invalidateChannelAdmission(): void {
		this.channelAdmissionRevision++
		this.channelTaps?.invalidateCoverage()
		for (const owner of this.channelRecordingOwners.values())
			owner.producer?.cancel("cancelled")
		const ledger = this.deps.channelOwnership?.ledger
		const profile = this.deps.channelProfile
		if (!ledger || !profile || !this.effective) return
		// No unknown coefficient or reduced baseline credit: retain the last conservative baseline.
		const state = ledger.admissionSnapshot()
		updateChannelAdmission(ledger, state.version, state.baseline, {
			cpu: Math.min(profile.limits.cpu, this.settings().cpuBudgetCores),
			bytes: profile.limits.bytes,
		})
	}

	private protocolsFor(
		live: LiveObservation,
		centreHz: number,
	): ScannerProtocol[] {
		const specs = live.jobIds
			.map(id => this.jobs.get(id)?.spec)
			// SF1 req 3.3: a signals-only job never widens the probe protocols of the others.
			.filter(
				(s): s is NormalisedJobSpec =>
					s !== undefined && s.signalsOnly !== true,
			)
		const selections = specs.map(s => protocolsForFrequency(s, centreHz))
		if (selections.length === 0 || selections.some(p => p.length === 0))
			return []
		return [...new Set(selections.flat())]
	}

	private discoveryLockedOut(discoveryId: string | null): boolean {
		return Boolean(discoveryId && this.store.isLockedOut(discoveryId))
	}

	private needsConfirm(
		live: LiveObservation,
		track: TrackSnapshot,
		open = true,
	): boolean {
		// § 10.8: an active identify job owns the confirmation of the tracks it is identifying.
		const identifying = live.jobIds.some(id => {
			const d = this.drivers.get(id)
			return (
				d instanceof IdentifyRunner && d.owns(live.sourceId, track.centreHz)
			)
		})
		if (identifying) return false
		// WG12 R 4.1: confirm candidates are gated tracks only (absent gate: no plan, today's rule).
		if (track.gate !== undefined && track.gate !== "passed") return false
		if (
			track.flags.truncated ||
			track.flags.edge ||
			track.flags.iqImage ||
			track.flags.spur
		)
			return false
		if (this.discoveryLockedOut(live.discoveryId)) return false
		const d = live.discoveryId
			? this.store.confirmationOf(live.discoveryId)
			: undefined
		if (
			jobTrialModes(
				live.classification.class,
				this.protocolsFor(live, track.centreHz),
				track.obwHz,
			).length === 0
		)
			return false
		// WG12 req 4.1–4.2: a live hold only for a passed gate, and only in the
		// replay-first cases. The reconfirm interval below is today's path once
		// needsLiveConfirm allows it.
		const onAir = open && live.endedAt === undefined
		if (
			!needsLiveConfirm(
				replayConfirmInput({
					serviceOn: this.iqCaptureOn(),
					refused: this.iqRefused.has(live.observationId),
					pendingCapture:
						this.iqCaptureLifecycle.has(live.observationId) ||
						this.iqCaptureOf.has(live.observationId),
					replaySettled: this.replaySettled.has(live.observationId),
					replayDecoded: this.replaySettled.get(live.observationId) === true,
					acceptedIdentity: live.acceptedIdentity !== undefined,
					gate: track.gate,
					trackOpen: onAir,
					discoveryDecoded: d?.confidence === "decoded",
					emitterOnAir: onAir,
				}),
			)
		)
			return false
		if (!d || d.confidence !== "decoded") return true
		const last = this.lastConfirm.get(d.id) ?? 0
		return (
			this.now() - last >= RECONFIRM_AFTER_MS ||
			d.class !== live.classification.class
		)
	}

	/** `port.state()`, not a detached method: the service reads `this.st`. */
	private iqCaptureOn(): boolean {
		return captureServiceIsOn(this.deps.iqCapture, err => {
			this.log.warn({ err: safeErrorFields(err) }, "IQ capture state failed")
		})
	}

	/** No replay is coming, so live confirm may use today's path. */
	private giveUpIqCapture(observationId: string): void {
		this.iqCaptureLifecycle.delete(observationId)
		// A late abort still releases the capture, but close ended live fallback.
		if (this.iqTried.has(observationId) && !this.replaySettled.has(observationId))
			this.iqRefused.add(observationId)
	}

	/**
	 * A capture left the store with no replay result (native abort or error).
	 * Drop that pending entry and give up, so the next confirm sees capture
	 * not running and falls back to today's live path.
	 */
	private releaseRemovedCapture(
		captureId: string,
		observationId: string | null,
	): void {
		const release = captureRemovedRelease({
			removedCaptureId: captureId,
			removedObservationId: observationId,
			pending: [
				...new Map([...this.iqCaptureOf, ...this.iqCaptureLifecycle]),
			].map(([id, hit]) => ({
				observationId: id,
				captureId: hit.captureId,
			})),
			settledObservationIds: this.replaySettled,
		})
		if (release === null) return
		this.iqCaptureOf.delete(release)
		this.iqCaptureLifecycle.delete(release)
		this.giveUpIqCapture(release)
	}

	private noteReplaySettled(observationId: string, decoded: boolean): void {
		this.iqCaptureLifecycle.delete(observationId)
		this.replaySettled.delete(observationId)
		this.replaySettled.set(observationId, decoded)
		while (this.replaySettled.size > REPLAY_SPANS_MAX) {
			const oldest = this.replaySettled.keys().next().value
			if (oldest === undefined) break
			this.replaySettled.delete(oldest)
		}
	}

	/** Best-SNR PSD slice per open observation (§ 8 evidence). */
	private onBlockSummary(sourceId: string, summary: BlockSummary): void {
		for (const live of this.live.values()) {
			const t = live.lastTrack
			if (live.sourceId !== sourceId || !t) continue
			// DQ 1.4e: an edge track keeps no PSD slice (the flag is sticky: drop any held one).
			if (t.flags.edge) {
				this.bestPsd.delete(live.observationId)
				continue
			}
			const best = this.bestPsd.get(live.observationId)
			if (best && best.snrDb >= t.snrDb) continue
			const lo = Math.max(
				0,
				Math.floor(
					(t.centreHz - 2 * t.obwHz - summary.startHz) / summary.binHz,
				),
			)
			const hi = Math.min(
				summary.bins.length,
				Math.ceil(
					(t.centreHz + 2 * t.obwHz - summary.startHz) / summary.binHz,
				) + 1,
			)
			if (hi - lo < 2) continue
			this.bestPsd.set(live.observationId, {
				startHz: summary.startHz + lo * summary.binHz,
				binHz: summary.binHz,
				bins: summary.bins.slice(lo, hi),
				snrDb: t.snrDb,
			})
		}
	}

	private async writePsdEvidence(live: LiveObservation): Promise<void> {
		const best = this.bestPsd.get(live.observationId)
		this.bestPsd.delete(live.observationId)
		if (!best || !live.discoveryId || live.lastTrack?.flags.edge === true)
			return
		const wants = live.jobIds.some(id => this.jobs.get(id)?.spec.evidence.psd)
		if (!wants) return
		const release = this.holdEvidence([live.discoveryId])
		try {
			const written = await this.evidence
				.writePsd(live.discoveryId, best)
				.catch((err: unknown) => {
					this.log.warn(
						{ err, discoveryId: live.discoveryId },
						"PSD evidence write failed",
					)
					return false
				})
			if (written) this.store.setEvidenceFlags(live.discoveryId, { psd: true })
		} finally {
			release()
		}
	}

	// Only the recorder knows whether "unknown" includes weak or joined speech.
	// Keep eligibility in memory, never infer it from an older recording's label.
	private readonly unnamedParts = new Map<
		string,
		{ owner: string; extra: AnalogCommitExtra }
	>()

	// Only the latest replay per observation can supply the missing bounds.
	// An evicted capture or an unavailable view cannot prove a title.
	private readonly recordingReplays = new Map<string, RecordingReplay>()

	private nameDecodedParts(o: Observation): void {
		if (!o.decode?.length) return
		for (const id of o.recordingIds) {
			const part = this.unnamedParts.get(id)
			if (part?.owner !== o.id) continue
			const content = keptContent(
				o,
				part.extra,
				this.recordingReplays.get(o.id),
			)
			if (content === "unknown") continue
			this.unnamedParts.delete(id)
			try {
				this.emit("recording-named", id, content)
			} catch (err) {
				this.log.warn(
					{ err: safeErrorFields(err) },
					"Recording name listener failed",
				)
			}
		}
	}

	/**
	 * `recording-kept`: an analog recording committed for good (its provisional hold, if any, is
	 * over and the file kept). A file discarded at its finish or after its hold never commits, so it
	 * is never announced. Activity writes its `recording-change` row from this.
	 */
	private emitRecordingKept(
		plan: RecordingCommitPlan,
		extra?: AnalogCommitExtra,
	): void {
		const m = plan.metadata
		const out = m.expectedOutput
		const [txId, ...moreTxIds] = extra?.txIds ?? []
		// The kept file is an artefact of every transmission it spans (alias index only).
		if (this.deps.transmissions)
			for (const id of extra?.txIds ?? [])
				try {
					this.deps.transmissions.attach(id, `rec:scan:${m.alias}`)
				} catch {
					this.noteTxPortFailure("attach")
				}
		const kept: ScannerRecordingKept = {
			recordingId: m.alias,
			discoveryId: m.discoveryId,
			observationId: m.observationId,
			sourceId: m.binding.sourceId,
			frequencyHz: m.binding.targetHz ?? plan.observation.centerHz,
			observationStartedAt: plan.observation.startedAt,
			durationMs: Math.round((out.outputFrames * 1000) / out.sampleRateHz),
			at: this.now(),
			channel: {
				discoveryId: plan.discovery.id,
				frequencyHz: plan.discovery.frequencyHz,
			},
			...(txId !== undefined ? { txId } : {}),
			...(txId !== undefined && moreTxIds.length > 0 ? { moreTxIds } : {}),
			...(extra?.startedAt != null ? { startedAt: extra.startedAt } : {}),
			...(extra?.signal ? { signal: extra.signal } : {}),
			content: keptContent(
				plan.observation,
				extra,
				this.recordingReplays.get(m.observationId),
			),
			...(extra?.noClearVoice === undefined
				? {}
				: { noClearVoice: extra.noClearVoice }),
		}
		if (
			kept.content === "unknown" &&
			extra?.signal &&
			extra.content === "unknown" &&
			!extra.possibleSpeech
		) {
			this.unnamedParts.set(m.alias, { owner: m.observationId, extra })
			if (this.unnamedParts.size > 1024)
				this.unnamedParts.delete(this.unnamedParts.keys().next().value!)
		}
		try {
			this.emit("recording-kept", kept)
		} catch (err) {
			this.log.warn(
				{ err: safeErrorFields(err) },
				"Recording kept listener failed",
			)
		}
	}

	private markRecording(
		observationId: string,
		state: "linked" | "cut" | "encrypted-dropped" | "none",
		recordingIds: string[] = [],
	): void {
		this.store.attachRecordings(observationId, recordingIds, state)
	}

	/** Task 34a: a burst capture for a new observation of a capture-enabled covering job. */
	/**
	 * DQ 1.4e: the track (centre ± OBW / 2; a non-finite OBW counts as its centre alone) lies inside
	 * the usable 0.8 span of its own, current epoch.
	 */
	private trackInUsableSpan(sourceId: string, track: TrackSnapshot): boolean {
		const epoch = this.spectrum.engine(sourceId)?.currentEpoch()
		if (!epoch || epoch.epoch !== track.epoch) return false
		return inWindow(
			track.centreHz,
			Number.isFinite(track.obwHz) ? track.obwHz : 0,
			epoch,
			USABLE_FRACTION,
		)
	}

	private openCapture(live: LiveObservation, track: TrackSnapshot): void {
		const job = live.jobIds
			.map(id => this.jobs.get(id))
			.find(j => j?.spec.capture.enabled)
		if (!job) return
		if (this.discoveryLockedOut(live.discoveryId)) return
		// DQ 1.4e: no capture for an edge track or one reaching past the usable 0.8 span.
		if (track.flags.edge || !this.trackInUsableSpan(live.sourceId, track))
			return
		const opened = this.recorder.open({
			observationId: live.observationId,
			jobId: job.id,
			sourceId: live.sourceId,
			stream: track.stream,
			epoch: track.epoch,
			startSample: track.startSample,
			targetHz: track.centreHz,
			spec: job.spec.capture,
		})
		// DQ 10.3: held against folding until the recorder commits or discards it.
		if (opened) this.burstInFlight.add(live.observationId)
	}

	/**
	 * Evaluated when a capture is kept (after a late decode too). The expected payload comes from
	 * this observation's own accepted evidence (CaptureRecorder.evidence); the discovery-wide
	 * metadata LRU is never used, since its values may belong to other transmissions.
	 */
	private captureCloseInfo(
		live: LiveObservation,
		track: TrackSnapshot,
	): CaptureCloseInfo {
		const d = live.discoveryId ? this.store.get(live.discoveryId) : undefined
		const protocol =
			d?.protocol ?? live.classification.hypotheses[0]?.protocol ?? "unknown"
		const mode = probeModesFor(
			d?.class ?? live.classification.class,
			protocol === "unknown" ? [] : [protocol],
		)[0]
		return {
			discoveryId: live.discoveryId,
			protocol,
			...(d?.identity ? { identity: d.identity } : {}),
			metadata: {
				talkgroups: live.talkgroup ? [live.talkgroup] : [],
				sources: live.source ? [live.source] : [],
				capcodes: [],
				callsigns: [],
				ismModels: [],
			},
			encrypted: live.encrypted,
			tuningTrust: track.tuningTrust,
			decoderType: mode?.decoderType ?? null,
			decoderOptions: mode?.options ?? {},
		}
	}

	/** Ring ≥ max(ringSeconds, preMs/1000 + 1) while a capture job is active on the source. */
	private updateRing(sourceId: string): void {
		const engine = this.spectrum.engine(sourceId)
		if (!engine) return
		const capturing = [...this.jobs.values()].filter(
			j =>
				j.spec.sourceId === sourceId &&
				!isTerminal(j.state) &&
				j.spec.capture.enabled,
		)
		const preMs = capturing.reduce(
			(max, j) => Math.max(max, j.spec.capture.preMs),
			0,
		)
		engine.setRingSeconds(capturing.length > 0 ? preMs / 1000 + 1 : 0)
	}

	private emitActivity(
		live: LiveObservation,
		track: TrackSnapshot,
		active: boolean,
	): void {
		const top = live.classification.hypotheses[0]
		const txId = this.liveTx.get(live.observationId)?.txId
		const data: ScannerActivityEventData = {
			sourceId: live.sourceId,
			observationId: live.observationId,
			...(live.discoveryId ? { discoveryId: live.discoveryId } : {}),
			jobIds: live.jobIds,
			frequencyHz: track.centreHz,
			active,
			peakDbfs: track.peakDbfs,
			...(top ? { hypothesis: top } : {}),
			...(txId !== undefined ? { txId } : {}),
		}
		this.emit("activity", data)
	}

	// === evidence ===

	private readonly onProbeEvidence = (
		probeId: string,
		req: ProbeRequest,
		ev: DecodeEvidence,
	): void => {
		const outcome = this.probeOutcomes.get(probeId)
		if (outcome) {
			outcome.output = true
			if (!ev.crcClean) outcome.crcFailures += 1
			if (ev.identity || ev.encrypted !== undefined) outcome.confirmed = true
			const trial = outcome.modes.at(-1)
			if (trial && !trial.closed) {
				trial.output = true
				if (!ev.crcClean) trial.crcFailures += 1
				if (ev.identity || ev.encrypted !== undefined) trial.confirmed = true
				if (ev.identity) trial.identity = true
			}
		}
		// WG11 req 6.4: a queue replay's decode lands once, through the queue's sink (applyReplayResult).
		if (req.replay && req.jobId === IQ_REPLAY_QUEUE_HOLDER) return
		// An identify replay's ACARS or VDL2 decode proves only through a trusted capture (its tuning
		// trust, re-read now), as a queue replay's does (applyReplayResult): an untrusted capture
		// lands nowhere, on a stored record or a live one.
		if (
			req.replay &&
			CHANNEL_ANCHOR_PROTOCOLS.includes(ev.protocol) &&
			!isTrusted(this.replayTrust(req.replay.captureId))
		)
			return
		const found = this.findObservation(req.observationId)
		if (req.replay) {
			// a replay's evidence carries the capture's time, not the processing time.
			ev = {
				...ev,
				at: this.replayEvidenceAt(
					req.replay.captureId,
					found,
					req.observationId,
					ev,
				),
				transport: "replay",
			}
			if (!found) {
				// the observation left live/recent: its stored discovery takes it, once.
				const discoveryId = this.store.discoveryIdOf(req.observationId)
				if (discoveryId)
					this.applyStoredReplay(req.observationId, discoveryId, ev)
				return
			}
		}
		const live = found
		if (!live || ev.epoch !== live.epoch) return
		live.probeIds.add(probeId)
		// An identify replay is applied here (identify has no other path to the store) but is no live confirmation.
		const wasReplaying = this.applyingReplay
		if (req.replay) this.applyingReplay = true
		try {
			this.applyEvidence(live, ev)
		} finally {
			this.applyingReplay = wasReplaying
		}
		for (const jobId of live.jobIds)
			this.drivers.get(jobId)?.onEvidence(probeId, ev)
	}

	private readonly ambientAmbiguityLogged = new WeakSet<object>()

	/**
	 * The observations an ambient decode names. A channel decode (rtl433) names the one
	 * observation inside its passband (pickChannelObservation). A point decode names the
	 * unique discovery whose occupied span contains it (placeAmbientDecode), allowing
	 * a small measured-centre tolerance and preferring nested channel fragments.
	 * Shared-confirmation reads are silent; only emitted evidence logs ambiguity.
	 */
	private placeAmbient(
		e: {
			sourceId: string
			epoch: number
			hz: number
			at: number
			protocol: DecodeEvidence["protocol"] | null
			passband?: AmbientEvidenceEvent["passband"]
			freqHz?: number | undefined
			decodeToken?: object
			minimumWidthHz?: number
		},
		logAmbiguity = true,
	): LiveObservation[] {
		const ambiguous = (message: string): void => {
			if (!logAmbiguity) return
			if (e.decodeToken) {
				if (this.ambientAmbiguityLogged.has(e.decodeToken)) return
				this.ambientAmbiguityLogged.add(e.decodeToken)
			}
			this.log.debug({ reason: "ambiguous" }, message)
		}
		const now = this.now()
		// Closed tracks stay indexed across retunes. Exclude old epochs before
		// resolving ambiguity, both for confirmation and for the emitted evidence.
		const observations = this.ambientObservations.window(
			e.sourceId,
			e.passband?.centreHz ?? e.hz,
			e.passband?.halfHz ?? ambientReachHz(e.protocol, 0),
			!e.passband && e.protocol !== "adsb",
			e.epoch,
		)
		if (e.passband) {
			const picked = pickChannelObservation(
				observations,
				{
					sourceId: e.sourceId,
					passband: e.passband,
					at: e.at,
					freqHz: e.freqHz,
				},
				now,
				AMBIENT_PAIR_MS,
				() => ambiguous("Ambient decode matches multiple observations"),
			)
			return picked ? [picked] : []
		}
		return placeAmbientDecode(
			observations,
			{ ...e },
			now,
			AMBIENT_PAIR_MS,
			() => ambiguous("Ambient decode matches multiple discoveries"),
		)
	}

	/** Confirm-memory scope of an observation: its discovery, else the observation itself. */
	private confirmScopeOf(observationId: string): string {
		return this.scopeOfObservation(
			this.findObservation(observationId),
			observationId,
		)
	}

	/** confirmScopeOf for an observation already in hand: no linear observation lookup. */
	private scopeOfObservation(
		o: LiveObservation | undefined,
		observationId: string,
	): string {
		const discoveryId =
			o?.discoveryId ?? this.store.discoveryIdOf(observationId)
		return discoveryId ? `d:${discoveryId}` : `o:${observationId}`
	}

	/** trial choice 3a: a live probe's decodes share acceptance with its discovery; a replay keeps its own. */
	private probeConfirmScope(req: ProbeRequest): string | null {
		if (req.replay) return null
		return this.confirmScopeOf(req.observationId)
	}

	/**
	 * The pairing scope of a channel-anchored decode (ACARS, VDL2): its source, protocol and
	 * channel, the same key its anchor discovery has. Null for any other protocol or a channel
	 * that may not anchor (anchorHzOf).
	 */
	private channelAnchorScope(ctx: AmbientPairContext): string | null {
		const protocol = ctx.protocol
		if (protocol === undefined || !CHANNEL_ANCHOR_PROTOCOLS.includes(protocol))
			return null
		const hz = anchorHzOf(protocol, ctx.hz)
		return hz === undefined
			? null
			: `a:${decodeAnchorKey(ctx.sourceId, protocol, hz)}`
	}

	/**
	 * trial choice 3a: an ambient decode shares acceptance with the discovery it would be placed on
	 * (placeAmbient). No single placement (none, or a tie): null, its decoder decides alone. A
	 * channel-anchored decode (ACARS, VDL2) always pairs on its channel, whatever placement it
	 * finds: each short burst is its own observation and most open no track at all, so a scope
	 * that followed placement would flip between the channel, an observation and a discovery
	 * from one message to the next, and two valid messages would never pair. Where the confirmed
	 * decode lands (a placed discovery, else the channel) is onAmbientEvidence's choice.
	 */
	private ambientConfirmScope(ctx: AmbientPairContext): string | null {
		const channel = this.channelAnchorScope(ctx)
		if (channel !== null) return channel
		const placed = this.placeAmbient(
			{
				sourceId: ctx.sourceId,
				epoch: ctx.epoch,
				hz: ctx.hz,
				at: ctx.at,
				protocol: ctx.protocol ?? null,
				...(ctx.passband ? { passband: ctx.passband } : {}),
				...(ctx.freqHz !== undefined ? { freqHz: ctx.freqHz } : {}),
			},
			false,
		)
		const scopes = new Set(
			placed.map(o => this.scopeOfObservation(o, o.observationId)),
		)
		if (scopes.size !== 1) return null
		const [scope] = scopes
		return scope ?? null
	}

	/**
	 * Whether a refused decode's warning (`key`: decoder and reason) is logged for the first time:
	 * noted then, so it warns once, not per decode. At REFUSED_LOGGED_MAX keys the oldest is
	 * dropped (insertion order) to make room.
	 */
	private firstRefusal(key: string): boolean {
		if (this.refusedAnchors.has(key)) return false
		if (this.refusedAnchors.size >= REFUSED_LOGGED_MAX) {
			const oldest = this.refusedAnchors.values().next()
			if (!oldest.done) this.refusedAnchors.delete(oldest.value)
		}
		this.refusedAnchors.add(key)
		return true
	}

	/**
	 * The tuning trust of a channel decode (ACARS, VDL2) re-read at the placement the decode was
	 * trusted at, when it is about to prove something: a retune since its acceptance makes it
	 * untrusted. A throw counts as none (fail closed).
	 */
	private channelDecodeTrust(e: AmbientEvidenceEvent): TuningTrust | undefined {
		const placement = e.placement
		try {
			return this.deps.ambientTrust?.(
				e.decoderId,
				placement?.channelHz ?? e.hz,
				e.sourceId,
				placement
					? { sourceId: placement.sourceId, channelHz: placement.channelHz }
					: undefined,
			)
		} catch {
			return undefined
		}
	}

	/**
	 * A confirmed ACARS block or VDL2 frame that no placed discovery took: it proves the one
	 * stored spectrum discovery at its channel, else anchors there (store.anchorDecode), with the
	 * trust re-read at the placement the decode was trusted at (channelDecodeTrust).
	 * Identity-less, unclean or untrusted evidence never anchors nor proves (canAnchor). Returns
	 * the discovery that took the decode, else null.
	 */
	private anchorChannelDecode(
		e: AmbientEvidenceEvent,
		trust: TuningTrust | undefined,
		ambiguousTargetId?: string,
	): string | null {
		if (!e.ev.identity || !e.ev.crcClean) return null
		const anchored = this.store.anchorDecode(
			e.sourceId,
			e.hz,
			e.ev,
			trust,
			ambiguousTargetId,
		)
		if (!anchored.discoveryId) {
			if (this.firstRefusal(`channel\u0000${e.decoderId}`)) {
				this.log.warn(
					{ protocol: e.ev.protocol },
					"Channel anchor evidence refused",
				)
			}
			return null
		}
		const decoderType = this.deps.decoders.getStatus(e.decoderId)?.type
		const proved = this.store.get(anchored.discoveryId)
		if (proved && proved.anchor !== "decode") {
			// An existing spectrum discovery took the decode (its decoded-proof path).
			this.dirty = true
			if (proved.confidence !== "decoded" || proved.protocol !== e.ev.protocol)
				return proved.id
			this.knownProtocols.recordDecode(proved.id)
			this.noteDecoded(proved.id, e.sourceId, e.ev.protocol)
			this.lastConfirm.set(proved.id, this.now())
			if (decoderType)
				this.trialMemory.record(
					proved.id,
					e.ev.protocol,
					decoderType,
					"decoded",
				)
			return proved.id
		}
		if (
			decoderType &&
			!this.trialMemory
				.view(anchored.discoveryId)
				.some(
					entry =>
						entry.protocol === e.ev.protocol &&
						entry.decoder === decoderType &&
						entry.lastOutcome === "decoded",
				)
		)
			this.trialMemory.record(
				anchored.discoveryId,
				e.ev.protocol,
				decoderType,
				"decoded",
			)
		return anchored.discoveryId
	}

	private readonly onAmbientEvidence = (e: AmbientEvidenceEvent): void => {
		if (DECODE_ANCHOR_PROTOCOLS.includes(e.ev.protocol)) {
			const anchored = this.store.anchorDecode(
				e.sourceId,
				e.hz,
				e.ev,
				this.deps.ambientTrust?.(e.decoderId, e.hz, e.sourceId, {
					sourceId: e.sourceId,
					channelHz: null,
				}),
			)
			if (!anchored.discoveryId) {
				if (this.firstRefusal(e.decoderId))
					this.log.warn("ADS-B anchor evidence refused")
				return
			}
			const decoderType = this.deps.decoders.getStatus(e.decoderId)?.type
			if (
				decoderType &&
				!this.trialMemory
					.view(anchored.discoveryId)
					.some(
						entry =>
							entry.protocol === e.ev.protocol &&
							entry.decoder === decoderType &&
							entry.lastOutcome === "decoded",
					)
			)
				this.trialMemory.record(
					anchored.discoveryId,
					e.ev.protocol,
					decoderType,
					"decoded",
				)
			// Identify receives the confirmation without applying identity to a spectrum discovery.
			for (const live of this.placeAmbient({
				sourceId: e.sourceId,
				epoch: e.ev.epoch,
				hz: e.hz,
				at: e.ev.at,
				protocol: e.ev.protocol,
				minimumWidthHz: ADSB_IDENTIFY_MIN_WIDTH_HZ,
			})) {
				let accepted = false
				for (const jobId of live.jobIds) {
					const driver = this.drivers.get(jobId)
					if (
						driver instanceof IdentifyRunner &&
						driver.covers(e.sourceId, e.hz) &&
						driver.onAmbientEvidence(live.observationId, e.ev)
					)
						accepted = true
				}
				if (accepted && live.discoveryId && decoderType)
					this.trialMemory.record(
						live.discoveryId,
						e.ev.protocol,
						decoderType,
						"decoded",
					)
			}
			return
		}
		const candidates = this.placeAmbient({
			sourceId: e.sourceId,
			epoch: e.ev.epoch,
			hz: e.hz,
			at: e.ev.at,
			protocol: e.ev.protocol,
			...(e.passband ? { passband: e.passband } : {}),
			...(e.freqHz !== undefined ? { freqHz: e.freqHz } : {}),
			...(e.decodeToken ? { decodeToken: e.decodeToken } : {}),
		})
		const channelAnchored = CHANNEL_ANCHOR_PROTOCOLS.includes(e.ev.protocol)
		let channelTrust: TuningTrust | undefined
		let anchorOwns = false
		if (channelAnchored) {
			// Every path a channel decode proves through re-reads trust at its placement first.
			channelTrust = this.channelDecodeTrust(e)
			if (!isTrusted(channelTrust)) {
				if (this.firstRefusal(`channel-trust\u0000${e.decoderId}`)) {
					this.log.warn(
						{ protocol: e.ev.protocol },
						"Channel decode refused: tuning not trusted at its placement",
					)
				}
				return
			}
			// A channel anchor in reach owns the channel: the decode is its own, never a spectrum
			// record's beside it (the store refuses that too), and the record is not opened for it.
			const channelHz = anchorHzOf(e.ev.protocol, e.hz)
			anchorOwns =
				channelHz !== undefined &&
				this.store.channelAnchorNear(e.sourceId, channelHz) !== undefined
		}
		if (channelAnchored && candidates.length !== 1) {
			// Several point matches share a discovery but cannot identify a transmission.
			// Never attach one block to both observations or bypass a placement cap.
			const identity = e.ev.identity
			if (
				identity &&
				!candidates.some(o => o.evidenceDeleted || this.capFor(o, identity))
			)
				this.anchorChannelDecode(
					e,
					channelTrust,
					candidates[0]?.discoveryId ?? undefined,
				)
			return
		}
		let placedOnDiscovery = false

		// WG11 batch review R1 4 (req 1.8): an ambient identity the observation accepted on a decoded
		// discovery resets its miss count, once per discovery for this evidence item (identify's ambient
		// trials leave the count to this path).
		const counted = new Set<string>()
		for (const live of candidates) {
			if (anchorOwns) {
				for (const jobId of live.jobIds)
					this.drivers.get(jobId)?.onAmbientEvidence?.(live.observationId, e.ev)
				continue
			}
			const before = live.acceptedIdentity
			const accepted = this.applyEvidence(live, e.ev)
			const discoveryId = live.discoveryId
			if (discoveryId && this.store.get(discoveryId)) placedOnDiscovery = true
			if (
				accepted &&
				e.ev.identity &&
				discoveryId &&
				live.acceptedIdentity !== before &&
				!counted.has(discoveryId)
			) {
				counted.add(discoveryId)
				this.knownProtocols.recordDecode(discoveryId)
				const decoderType = this.deps.decoders.getStatus(e.decoderId)?.type
				if (decoderType)
					this.trialMemory.record(
						discoveryId,
						e.ev.protocol,
						decoderType,
						"decoded",
					)
			}
			// WG7 req 1.5: identify jobs pairing this observation may decode an ambient trial.
			for (const jobId of live.jobIds)
				this.drivers.get(jobId)?.onAmbientEvidence?.(live.observationId, e.ev)
		}
		// An observation-only placement (its track never became a discovery) holds no proof: the
		// confirmed decode proves the stored discovery at its channel, else anchors there. An
		// anchor that took it holds those still open, so their later ingests (their close
		// included) open no second discovery at the channel (store.holdForAnchor). A closed one
		// never ingests again, so holding it would only use up the bound.
		if (channelAnchored && (anchorOwns || !placedOnDiscovery)) {
			const tookId = this.anchorChannelDecode(e, channelTrust)
			if (tookId !== null)
				for (const live of candidates)
					if (live.discoveryId === null && live.endedAt === undefined)
						this.store.holdForAnchor(live.sourceId, live.observationId, tookId)
		}
	}

	/** Returns whether the observation accepted the evidence (§ 7.1; replay results count only then). */
	private applyEvidence(live: LiveObservation, ev: DecodeEvidence): boolean {
		if (live.evidenceDeleted) return false
		if (ev.metadata.talkgroups?.[0]) live.talkgroup = ev.metadata.talkgroups[0]
		if (ev.metadata.sources?.[0]) live.source = ev.metadata.sources[0]
		if (ev.encrypted) {
			live.encrypted = true
			const veto = this.lateVeto.get(live)
			if (veto) veto()
			else if (live.endedAt === undefined && live.lastTrack)
				this.widebandAnalog.notePrivacy(live.lastTrack, true, true)
		}
		// An accepted identity decode places a track whose gate has not passed
		// (a short AIS, VDL2 or LoRa burst never passes the burst gate).
		if (!live.discoveryId && live.lastTrack)
			this.ingest(live, live.lastTrack, live.endReason, ev)
		const discoveryId = live.discoveryId
		if (!discoveryId) return false
		// § 6.2: leak/intermod caps are decided before the decode is applied or routed, so a capped
		// decode never reaches `decoded`, here or on a channel owner it is redirected to.
		const cap = ev.identity ? this.capFor(live, ev.identity) : undefined
		// § 7.1: the observation keeps its own accepted evidence (Observation.decode; A1/A3 metrics).
		const accepted = this.store.appendObservationEvidence(
			live.observationId,
			ev,
			cap ? { cap } : {},
		)
		if (accepted) {
			this.dirty = true
			this.recorder.evidence(live.observationId, ev)
		}
		const wasDecoded = this.store.get(discoveryId)?.confidence === "decoded"
		const wasLiveDecoded = live.decoded
		const applied = this.store.applyEvidenceResult(
			discoveryId,
			ev,
			cap ? { cap } : {},
		)
		// The decode may have merged the discovery (identity key): follow the survivor.
		const survivor = this.store.discoveryIdOf(live.observationId) ?? discoveryId
		live.discoveryId = survivor
		this.dirty = true
		if (!ev.identity || this.store.get(survivor)?.confidence !== "decoded")
			return accepted
		live.decoded = true
		// Only a decode the store accepted dates the decode history; a valid repeat of what the
		// record already holds (no change) refreshes it too.
		if (applied.accepted && ev.crcClean)
			this.noteDecoded(survivor, live.sourceId, ev.protocol)
		if (!wasLiveDecoded && !this.applyingReplay) this.confirmIqLive(live)
		if (accepted && live.lastTrack)
			live.acceptedIdentity = {
				identity: ev.identity,
				stream: live.lastTrack.stream,
				epoch: ev.epoch,
			}
		this.recorder.decoded(live.observationId)
		this.lastConfirm.set(survivor, this.now())
		if (!wasDecoded) this.updateFrequencyError(live.sourceId, { rekey: true })
		return accepted
	}

	private capFor(
		live: LiveObservation,
		identity: Identity,
	): Classification["cap"] {
		const track = live.lastTrack
		if (!track) return undefined
		const others = [...this.live.values()]
			.filter(
				o =>
					o !== live &&
					o.sourceId === live.sourceId &&
					o.epoch === live.epoch &&
					o.lastTrack,
			)
			.map(o => o.lastTrack!)
		const cfg = this.spectrum.engine(live.sourceId)?.config()
		return leakOrIntermod(track, others, id => this.decodedAt(id, live), {
			identity,
			...(cfg ? { rbwHz: cfg.sampleRateHz / cfg.fftSize } : {}),
		})
	}

	/**
	 * § 7.4: per-source frequency error (median measured offset over ≥ 5 agreeing decoded
	 * discoveries). Reported in engine status; when it moves by more than REKEY_MIN_CHANGE_HZ the
	 * store re-keys the source's discoveries with the new correction (subtracted before snapping).
	 */
	private updateFrequencyError(
		sourceId: string,
		opts: { rekey: boolean },
	): void {
		const est = estimateFrequencyError(
			this.allDiscoveries({ sourceId, minConfidence: "decoded" }),
			sourceId,
		)
		if (!est) {
			this.frequencyErrors.delete(sourceId)
			return
		}
		this.frequencyErrors.set(sourceId, est)
		if (
			!opts.rekey ||
			Math.abs(est.hz - this.store.correction(sourceId)) <= REKEY_MIN_CHANGE_HZ
		)
			return
		const { merged } = this.store.rekey(sourceId, est.hz)
		for (const o of [...this.live.values(), ...this.recent]) {
			if (o.sourceId === sourceId)
				o.discoveryId =
					this.store.discoveryIdOf(o.observationId) ?? o.discoveryId
		}
		this.dirty = true
		this.log.info(
			{
				sourceId,
				correctionHz: est.hz,
				ppm: est.ppm,
				n: est.n,
				merged: merged.length,
			},
			"Frequency error estimate moved; discoveries re-keyed",
		)
	}

	/** H3: the discovery stays at its classification tier with an explicit `undecodedReason`. */
	private markUndecoded(live: LiveObservation, reason: UndecodedReason): void {
		if (live.decoded) return
		if (live.discoveryId === null) {
			live.undecodedReason = reason
			return
		}
		if (this.store.setUndecodedReason(live.discoveryId, reason))
			this.dirty = true
	}

	private decodedAt(
		identity: Identity,
		live: LiveObservation,
	): { centreHz: number; peakDbfs: number }[] {
		const target = live.lastTrack
		const engine = this.spectrum.engine(live.sourceId)
		const epoch = engine?.currentEpoch()
		const cfg = engine?.config()
		if (
			!target ||
			!epoch ||
			!cfg ||
			target.stream !== epoch.stream ||
			target.epoch !== epoch.epoch
		)
			return []
		// Track updates within one integration block can arrive together in a worker batch. No
		// retained best-power/identity, closed track or older sample window proves simultaneous RF.
		const blockSamples = Math.max(
			cfg.fftSize,
			Math.round((cfg.sampleRateHz * cfg.integrationMs) / 1000),
		)
		const half = (cfg.sampleRateHz * USABLE_FRACTION) / 2
		return [...this.live.values()].flatMap(o => {
			const t = o.lastTrack
			const accepted = o.acceptedIdentity
			if (
				o === live ||
				o.evidenceDeleted ||
				o.endedAt !== undefined ||
				o.sourceId !== live.sourceId ||
				o.epoch !== live.epoch ||
				!t ||
				!accepted ||
				accepted.identity.kind !== identity.kind ||
				accepted.identity.value !== identity.value ||
				accepted.stream !== epoch.stream ||
				accepted.epoch !== epoch.epoch ||
				t.stream !== epoch.stream ||
				t.epoch !== epoch.epoch ||
				t.flags.gap ||
				Math.abs(t.lastSample - target.lastSample) > blockSamples ||
				t.lastSample < target.startSample ||
				target.lastSample < t.startSample ||
				Math.abs(t.centreHz - epoch.centreHz) > half ||
				!Number.isFinite(t.peakDbfs)
			)
				return []
			return [{ centreHz: t.centreHz, peakDbfs: t.peakDbfs }]
		})
	}

	private readonly onProbeRecordings = (r: ProbeRecordings): void => {
		const observations = [...this.live.values(), ...this.recent].filter(
			o =>
				o.trackId === r.req.trackId &&
				o.sourceId === r.req.sourceId &&
				!o.evidenceDeleted &&
				o.discoveryId !== null &&
				this.store.get(o.discoveryId) !== undefined,
		)
		// Every call the probe reported can claim its file, not only the observation's latest pair.
		const candidates = probeLinkCandidates(
			observations.map(o => ({
				observationId: o.observationId,
				discoveryId: o.discoveryId!,
				...(o.talkgroup ? { talkgroup: o.talkgroup } : {}),
				...(o.source ? { source: o.source } : {}),
				startedAt: o.startedAt,
				endedAt: o.endedAt ?? this.now(),
				encrypted: o.encrypted,
			})),
			r.calls,
		)
		const release = this.holdEvidence(candidates.map(c => c.discoveryId))
		const publication = this.evidence
			.linkProbeRecordings(r.probeDir, candidates)
			.then(res => {
				for (const l of res.linked)
					if (this.evidence.recordingPath(l.recordingId))
						this.markRecording(l.observationId, "linked", [l.recordingId])
				for (const id of res.cut) this.markRecording(id, "cut")
				for (const id of res.droppedEncrypted)
					this.markRecording(id, "encrypted-dropped")
			})
			.catch((err: unknown) =>
				this.log.warn(
					{ err, probeId: r.probeId },
					"Linking probe recordings failed",
				),
			)
			.finally(release)
		this.track(publication, "Probe recording settlement failed")
	}

	private readonly onProbeState = (
		probeId: string,
		state: string,
		req: ProbeRequest,
		terminal?: ProbeUnavailableStop,
	): void => {
		// "starting" occurs synchronously before launch's first allocation/effect.
		if (state === "starting" || state === "stopped") {
			this.invalidateChannelAdmission()
			this.probeDiscoveries = null
		}
		if (req.replay && this.replayOrders.has(req.replay.captureId)) {
			this.emitProgressFor(null)
			return
		}
		// Mode stepping re-emits "starting" on the same probe id. The request hold
		// stays on the first start; each mode takes its own trial.
		if (state === "starting") {
			let book = this.probeOutcomes.get(probeId)
			if (book === undefined) {
				book = {
					startedAt: this.now(),
					holdMs: req.holdMs,
					output: false,
					crcFailures: 0,
					confirmed: false,
					modes: [],
				}
				this.probeOutcomes.set(probeId, book)
			}
			const rows: ProofTrialInput[] = []
			this.finishMode(req, book, "step", rows)
			this.openMode(req, book, rows)
			this.store.recordTrials(req.observationId, rows)
		}
		if (state === "stopped") {
			const book = this.probeOutcomes.get(probeId)
			this.probeOutcomes.delete(probeId)
			if (book) {
				const unavailable =
					terminal?.outcome === "unsupported" &&
					terminal.reason === "decoder-unavailable"
				// A missing program is not a decode failure and not a known-protocol miss.
				this.finishMode(req, book, unavailable ? "unavailable" : "stop")
				if (
					!unavailable &&
					(req.replay || book.modes.some(mode => mode.inputReady))
				) {
					const reason = undecodedForProbe(book, this.now())
					const live = reason
						? this.findObservation(req.observationId)
						: undefined
					if (live && reason) this.markUndecoded(live, reason)
				}
			}
		}
		this.emitProgressFor(null)
	}

	/** The pool emits this before "stopped" when a replay decoder finished cleanly. */
	private readonly onReplayEnd = (probeId: string): void => {
		const trial = this.probeOutcomes.get(probeId)?.modes.at(-1)
		if (trial && !trial.closed) trial.replayEnded = true
	}

	private readonly onLiveInputReady = (probeId: string): void => {
		const trial = this.probeOutcomes.get(probeId)?.modes.at(-1)
		if (trial !== undefined && !trial.closed) trial.inputReady = true
	}

	/** One trial for the mode that is starting. `running` is replaced when it ends. */
	private openMode(
		req: ProbeRequest,
		book: ProbeTrialBook,
		rows: ProofTrialInput[],
	): void {
		const mode = probeModeAt(req, book.modes.length)
		if (mode === undefined) return
		const driver = this.drivers.get(req.jobId)
		if (driver instanceof JobRunner) driver.noteTrialStarted(req, mode)
		const trial: ProbeModeTrial = {
			order: this.store.nextTrialOrder(),
			protocol: mode.protocol,
			decoder: mode.decoderType,
			output: false,
			crcFailures: 0,
			confirmed: false,
			identity: false,
			replayEnded: false,
			inputReady: false,
			closed: false,
		}
		book.modes.push(trial)
		this.recordProbeTrial(req.observationId, trial, "running", rows)
	}

	/** Close the mode that is open. A later row for its order replaces `running`. */
	private finishMode(
		req: ProbeRequest,
		book: ProbeTrialBook,
		how: "step" | "stop" | "unavailable",
		rows?: ProofTrialInput[],
	): void {
		const trial = book.modes.at(-1)
		if (trial === undefined || trial.closed) return
		trial.closed = true
		if (how === "unavailable") {
			this.recordProbeTrial(req.observationId, trial, "unsupported")
			const type = probeDecoderType(trial.decoder)
			if (type !== undefined)
				this.store.recordUnavailable(req.observationId, type)
			return
		}
		const outcome =
			req.replay !== undefined
				? replayTrialOutcome(trial)
				: how === "step"
					? completedModeOutcome(trial)
					: liveStopOutcome(book, trial, this.now())
		this.recordProbeTrial(req.observationId, trial, outcome, rows)
	}

	/** One trial row. A later outcome replaces `running` on the same order. */
	private recordProbeTrial(
		observationId: string,
		trial: ProbeModeTrial,
		outcome: ScannerTrialOutcome,
		rows?: ProofTrialInput[],
	): void {
		const row: ProofTrialInput = {
			protocol: trial.protocol,
			decoder: trial.decoder,
			outcome,
			order: trial.order,
			at: this.now(),
		}
		if (rows) rows.push(row)
		else this.store.recordTrial(observationId, row)
	}

	// === WG11 req 6: IQ capture on detection, replay results ===

	/** A18: classification and measured bandwidth never exclude an allowed analog trial. */
	/**
	 * DQ 1.4e: an automatic analog trial needs its whole channel and the track's centre inside
	 * the usable 0.8 span of the track's epoch; the detection span reaches 0.95, trials do not.
	 * The measured width is not used: analog admission ignores it (scanner-redesign 6.7).
	 */
	private analogChannelInWindow(
		sourceId: string,
		track: TrackSnapshot,
		channelHz: number,
		spacingHz: number,
	): boolean {
		const epoch = this.spectrum.engine(sourceId)?.currentEpoch()
		if (!epoch || epoch.epoch !== track.epoch) return false
		return (
			inWindow(channelHz, spacingHz, epoch, USABLE_FRACTION) &&
			inWindow(track.centreHz, 0, epoch, USABLE_FRACTION)
		)
	}

	private requestJobAnalog(live: LiveObservation, track: TrackSnapshot): void {
		const runner = this.admittedAnalog()
		const protocols = this.protocolsFor(live, track.centreHz)
		const eligible = live.jobIds.some(id => {
			const job = this.jobs.get(id)
			return (
				job !== undefined &&
				!isTerminal(job.state) &&
				job.spec.signalsOnly !== true
			)
		})
		// A historical discovery can contain several measured channels after overload.
		// Ownership follows this emission's centre, never that merged median.
		const raster = this.rastersAt(live.sourceId, track.centreHz).sort(
			(a, b) => a.spacingHz - b.spacingHz,
		)[0]
		const spacingHz = raster?.spacingHz ?? 6250
		const originHz = raster?.firstChannelHz ?? 0
		const channelHz =
			originHz + Math.round((track.centreHz - originHz) / spacingHz) * spacingHz
		const channelKey = `${spacingHz}:${channelHz}`
		const owned = [...this.analogJobs.values()].some(
			trial =>
				trial.sourceId === live.sourceId &&
				live.discoveryId !== null &&
				trial.discoveryId === live.discoveryId &&
				trial.channelKey === channelKey,
		)
		const outside = !this.analogChannelInWindow(
			live.sourceId,
			track,
			channelHz,
			spacingHz,
		)
		// A late spur or image flag a voiced recording keeps over is not this trial's verdict either.
		const artefact =
			(track.flags.spur === true || track.flags.iqImage) &&
			!this.artefactKept(live, track)
		const reason = !eligible
			? "not-allowed"
			: this.discoveryLockedOut(live.discoveryId)
				? "lockout"
				: live.discoveryId === null
					? "no-discovery"
					: artefact
						? "spur-image"
						: track.flags.edge
							? "edge"
							: outside
								? "out-of-window"
								: !runner?.runLive
									? "runner-unavailable"
									: protocols.length > 0 && !protocols.includes("analog-fm")
										? "not-allowed"
										: this.analogAttempted.has(live)
											? "attempted"
											: owned
												? "discovery-owned"
												: (this.analogCounts.get(live.sourceId) ?? 0) >= 2
													? "capacity"
													: undefined
		if (reason) {
			this.refuseAnalog(live, reason)
			if (reason !== "capacity" && reason !== "discovery-owned") {
				const pending = this.analogDeferred.get(live.observationId)
				this.analogDeferred.delete(live.observationId)
				if (pending?.captureId != null)
					this.deps.iqCapture?.settle(
						pending.captureId,
						`analog-${live.observationId}`,
					)
			}
			if (reason === "capacity" || reason === "discovery-owned")
				this.deferAnalog(live, track)
			return
		}
		if (!runner?.runLive) return
		const deferred = this.analogDeferred.get(live.observationId)
		const deferredCaptureId = deferred?.captureId ?? undefined
		if (
			deferred &&
			(deferredCaptureId === undefined ||
				!this.deps.iqCapture?.view(deferredCaptureId))
		)
			return
		this.analogDeferred.delete(live.observationId)
		this.analogCounts.set(
			live.sourceId,
			(this.analogCounts.get(live.sourceId) ?? 0) + 1,
		)
		this.analogAttempted.add(live)
		const controller = new AbortController()
		this.analogJobs.set(live.observationId, {
			controller,
			channelKey,
			discoveryId: live.discoveryId,
			sourceId: live.sourceId,
		})
		const order = this.store.nextTrialOrder()
		const row = {
			protocol: "analog-fm" as const,
			decoder: "analog-demod",
			order,
			at: this.now(),
		}
		this.store.recordTrial(live.observationId, { ...row, outcome: "running" })
		controller.signal.addEventListener(
			"abort",
			() => {
				this.store.recordTrial(live.observationId, {
					...row,
					at: this.now(),
					outcome: "cancelled",
				})
			},
			{ once: true },
		)
		const run = (
			deferredCaptureId !== undefined
				? runner.run(deferredCaptureId, "nfm", controller.signal)
				: runner.runLive(
						{
							sourceId: live.sourceId,
							observationId: live.observationId,
							epoch: track.epoch,
							rfHz: track.centreHz,
							tuningTrust: track.tuningTrust,
							fromSample: track.startSample,
							reason: "detection",
						},
						"nfm",
						controller.signal,
					)
		)
			.then(raw => {
				if (controller.signal.aborted) return
				const judged = judgeAnalogResult(raw, "nfm")
				this.store.recordTrial(live.observationId, {
					...row,
					at: this.now(),
					outcome: judged.outcome,
				})
				const analog = judged.analog
				if (analog)
					this.store.recordAnalog(live.observationId, {
						outcome: analog.outcome,
						mode: "nfm",
						voice: analog.voice,
						tone: analog.tones,
						transport: "live",
						at: this.now(),
					})
			})
			.catch(() => {
				this.store.recordTrial(live.observationId, {
					...row,
					outcome: "cancelled",
				})
			})
			.finally(() => {
				if (deferredCaptureId !== undefined)
					this.deps.iqCapture?.settle(
						deferredCaptureId,
						`analog-${live.observationId}`,
					)
				this.analogJobs.delete(live.observationId)
				const remaining = (this.analogCounts.get(live.sourceId) ?? 1) - 1
				if (remaining === 0) this.analogCounts.delete(live.sourceId)
				else this.analogCounts.set(live.sourceId, remaining)
				this.retryAnalog()
				if (!this.consumerLifecycle.admissionSealed)
					for (const pending of this.live.values())
						if (
							pending.sourceId === live.sourceId &&
							pending.lastTrack !== null &&
							(pending.lastTrack.gate === undefined ||
								pending.lastTrack.gate === "passed")
						)
							this.requestJobAnalog(pending, pending.lastTrack)
			})
		this.track(run, "Analog trial settlement failed")
	}

	/**
	 * Req 6.3: once per observation, when its track surfaced (it has a discovery), has no confirmed result
	 * for this transmission, is no spur or image and lies in the usable span. The caller asks on the first
	 * gate pass (WG12 req 4.3). The port enforces the per-source rate, the concurrency, the cap and protected mode.
	 */
	private requestIqCapture(live: LiveObservation, track: TrackSnapshot): void {
		const port = this.deps.iqCapture
		if (
			!port ||
			live.acceptedIdentity !== undefined ||
			track.flags.iqImage ||
			track.flags.spur ||
			track.flags.edge ||
			this.iqTried.has(live.observationId)
		)
			return
		// a gate-passed track the store has not admitted yet is captured too (bounded share
		// of the per-source budget), so its first transmission can still be replayed and decoded.
		const pending = live.discoveryId === null
		if (pending && track.gate !== "passed") return
		const epoch = this.spectrum.engine(live.sourceId)?.currentEpoch()
		if (
			!epoch ||
			epoch.epoch !== track.epoch ||
			!inWindow(track.centreHz, track.obwHz, epoch, USABLE_FRACTION)
		)
			return
		if (
			pending &&
			!this.pendingCaptures.take(live.sourceId, live.observationId)
		)
			return
		this.iqTried.add(live.observationId)
		try {
			const res = port.capture({
				sourceId: live.sourceId,
				observationId: live.observationId,
				epoch: track.epoch,
				// An ACARS/VDL2 channel is captured centred on its raster channel (replay-channel.ts).
				rfHz: rasterCaptureCentreHz(track.centreHz),
				tuningTrust: track.tuningTrust,
				fromSample: track.startSample,
				reason: "detection",
				// The rate the protocols this capture may hold need (ISM: 96 kHz).
				rateHz: captureRateFor({
					rfHz: track.centreHz,
					priors: this.priorsAt(track.centreHz),
					track,
				}),
			})
			if ("captureId" in res) {
				this.iqCaptureLifecycle.set(live.observationId, {
					captureId: res.captureId,
					sourceId: live.sourceId,
				})
				this.iqCaptureOf.set(live.observationId, {
					captureId: res.captureId,
					sourceId: live.sourceId,
				})
			} else {
				if (pending) this.pendingCaptures.release(live.sourceId)
				this.giveUpIqCapture(live.observationId)
			}
		} catch (err: unknown) {
			if (pending) this.pendingCaptures.release(live.sourceId)
			this.giveUpIqCapture(live.observationId)
			this.log.warn({ err: safeErrorFields(err) }, "IQ capture request failed")
		}
	}

	/**
	 * DQ 1.4e: the captured track turned edge after its IQ capture opened: the capture is discarded
	 * at once (never finished, replayed or kept). A capture another holder already took is left to
	 * the replay planner, which plans no trial for an edge track.
	 */
	private dropEdgeIqCapture(observationId: string): void {
		this.dropFinishedEdgeCaptures(observationId)
		const hit = this.iqCaptureOf.get(observationId)
		if (!hit) return
		try {
			if (!this.deps.iqCapture?.discard(hit.captureId, "invalid")) return
		} catch (err: unknown) {
			this.log.warn({ err: safeErrorFields(err) }, "IQ capture discard failed")
			return
		}
		this.iqCaptureOf.delete(observationId)
		this.giveUpIqCapture(observationId)
	}

	/**
	 * DQ 1.4e: the observation's finished, stored captures (left `iqCaptureOf` when they finished)
	 * are discarded too, also while the replay queue holds one with its trials already planned:
	 * the queue finds the capture gone before its next trial and runs none. A capture an identify
	 * job holds is left to that job.
	 */
	private dropFinishedEdgeCaptures(observationId: string): void {
		const port = this.deps.iqCapture
		const pins = this.spanPins.get(observationId)
		if (!port || !pins) return
		for (const captureId of [...pins]) {
			try {
				const holder = port.holderOf(captureId)
				if (holder === undefined) continue
				if (holder !== null && holder !== IQ_REPLAY_QUEUE_HOLDER) continue
				if (port.discard(captureId, "invalid", holder ?? undefined))
					this.fenceEdgeReplay(captureId)
			} catch (err: unknown) {
				this.log.warn(
					{ err: safeErrorFields(err) },
					"IQ capture discard failed",
				)
			}
		}
	}

	private fenceEdgeReplay(captureId: string): void {
		this.edgeFencedReplays.delete(captureId)
		this.edgeFencedReplays.add(captureId)
		if (this.edgeFencedReplays.size <= REPLAY_PLANS_MAX) return
		// A fence whose capture still has a replay plan stays until its result settles; only
		// fences of captures with no plan left (never queued, or plan evicted) are dropped, oldest
		// first. Planned fences are at most REPLAY_PLANS_MAX, so the set stays bounded.
		for (const id of this.edgeFencedReplays) {
			if (this.edgeFencedReplays.size <= REPLAY_PLANS_MAX) break
			if (!this.replayPlans.has(id)) this.edgeFencedReplays.delete(id)
		}
	}

	/**
	 * DQ 1.4e: a replay result whose track turned edge while it ran (the observation's track is
	 * edge now, or the scanner discarded the capture for it) is dropped whole: no identity, no
	 * trial memory, no miss, no keep. Its progress rows read cancelled.
	 */
	private dropEdgeReplayResult(
		result: IqReplayResult,
		live: LiveObservation | undefined,
	): boolean {
		const fenced = this.edgeFencedReplays.delete(result.captureId)
		if (!fenced && live?.lastTrack?.flags.edge !== true) return false
		const orders = this.replayOrders.get(result.captureId)
		const plan = this.replayPlans.get(result.captureId)
		if (result.observationId && orders && plan) {
			const at = this.now()
			this.store.recordTrials(
				result.observationId,
				plan.map((trial, index) => ({
					protocol: trial.protocol,
					decoder:
						trial.kind === "analog" ? "analog-demod" : trial.mode.decoderType,
					order: orders[index]!,
					at,
					outcome: "cancelled",
				})),
			)
		}
		if (result.observationId)
			this.noteReplaySettled(result.observationId, false)
		this.replayPlans.delete(result.captureId)
		this.replayOrders.delete(result.captureId)
		return true
	}

	/** The captured track closed: the capture finishes now. */
	/**
	 * Early analog classification: an open detection capture of a track classed `analog-fm` ends
	 * once the track has been on for `DQ_ANALOG_EARLY_CAPTURE_MS`, so its analog trial answers
	 * while the over is still on (a long voice ID was otherwise classified only after the 4 s
	 * capture cap, or at its close). The capture is not asked again for this observation.
	 */
	private endAnalogCaptureEarly(
		live: LiveObservation,
		track: TrackSnapshot,
	): void {
		if (live.classification.class !== "analog-fm") return
		const hit = this.iqCaptureOf.get(live.observationId)
		if (!hit) return
		const epoch = this.spectrum.engine(live.sourceId)?.currentEpoch()
		if (!epoch || epoch.epoch !== track.epoch || !(epoch.sampleRateHz > 0))
			return
		const onMs =
			((track.lastSample - track.startSample) * 1000) / epoch.sampleRateHz
		if (!(onMs >= DQ_ANALOG_EARLY_CAPTURE_MS)) return
		this.iqCaptureOf.delete(live.observationId)
		try {
			this.deps.iqCapture?.end(hit.captureId)
		} catch (err: unknown) {
			this.log.warn({ err: safeErrorFields(err) }, "IQ capture end failed")
		}
	}

	private endIqCapture(live: LiveObservation): void {
		const hit = this.iqCaptureOf.get(live.observationId)
		this.iqCaptureOf.delete(live.observationId)
		this.iqTried.delete(live.observationId)
		this.iqRefused.delete(live.observationId)
		if (!hit) return
		try {
			this.deps.iqCapture?.end(hit.captureId)
		} catch (err: unknown) {
			this.log.warn({ err: safeErrorFields(err) }, "IQ capture end failed")
		}
	}

	/**
	 * Epoch change: open captures end with the old epoch (the bookkeeping of the source goes with them). The
	 * first epoch of an engine (or a recreated engine) attaches the source to the capture service; later ones
	 * flush it with the new epoch, centre and rate. Only IQ engines are attached.
	 */
	private syncIqCapture(sourceId: string, epoch: EngineEpoch): void {
		const port = this.deps.iqCapture
		if (!port) return
		for (const [observationId, hit] of this.iqCaptureOf)
			if (hit.sourceId === sourceId) {
				this.iqCaptureOf.delete(observationId)
				this.giveUpIqCapture(observationId)
			}
		try {
			const engine = this.spectrum.engine(sourceId)
			const next = {
				epoch: epoch.epoch,
				centerHz: epoch.centreHz,
				sampleRateHz: epoch.sampleRateHz,
			}
			if (!engine || engine.format !== "U8_IQ") {
				if (this.iqEngines.delete(sourceId)) port.detachSource(sourceId)
			} else if (this.iqEngines.get(sourceId) !== engine) {
				this.iqEngines.set(sourceId, engine)
				port.attachSource(sourceId, { ...next, engine })
			} else port.flush(sourceId, next)
		} catch (err: unknown) {
			this.log.warn(
				{ err: safeErrorFields(err) },
				"IQ capture epoch sync failed",
			)
		}
	}

	/**
	 * WG11 batch review R1 3: the source leaves the capture service (its capture child, slot and ring go)
	 * when its engine stops or the source is removed. With `engine`, only while that engine is the attached
	 * one (a replacement already attached stays).
	 */
	private detachIqEngine(sourceId: string, engine?: SpectrumEngine): void {
		const port = this.deps.iqCapture
		if (!port) return
		const attached = this.iqEngines.get(sourceId)
		if (!attached || (engine !== undefined && attached !== engine)) return
		this.iqEngines.delete(sourceId)
		for (const [observationId, hit] of this.iqCaptureOf)
			if (hit.sourceId === sourceId) {
				this.iqCaptureOf.delete(observationId)
				this.giveUpIqCapture(observationId)
			}
		try {
			port.detachSource(sourceId)
		} catch (err: unknown) {
			this.log.warn({ err: safeErrorFields(err) }, "IQ capture detach failed")
		}
	}

	/** A live decode on the observation: its captures whose replay has not started are discarded. */
	private confirmIqLive(live: LiveObservation): void {
		try {
			this.deps.iqCapture?.confirmLive(live.sourceId, live.observationId)
		} catch (err: unknown) {
			this.log.warn(
				{ err: safeErrorFields(err) },
				"IQ capture live confirmation failed",
			)
		}
	}

	/**
	 * The replay queue's sink (requirement 6.4): decode evidence on the capture's observation in the capture's
	 * epoch (through the normal evidence path, so H2 and the P17 rules apply), otherwise the undecoded reason.
	 * The known-protocol memory counts the decode or the known protocol's full-hold miss (requirements 1.7, 1.8).
	 */
	/** WG11 req 6.4: the replay queue and its pool adapter, owned here (created at start, stopped first). */
	private replayQueue: IqReplayQueue | null = null
	private replayAdapter: ReplayPoolAdapter | null = null
	private sharedAnalog: AnalogAdmission | null = null

	private admittedAnalog(): AnalogAdmission | undefined {
		if (!this.deps.analogTrial) return undefined
		this.sharedAnalog ??= new AnalogAdmission(this.deps.analogTrial, cores =>
			this.probes.reserveExternal(cores),
		)
		return this.sharedAnalog
	}

	private readonly replayTrialHooks: {
		analog?: AnalogTrialRunner
		reserveCores?: (cores: number) => (() => void) | null
	} = {}
	/** WG12 req 6.3: closed live-audio transmissions recorded onto nearby discoveries. */
	private liveAudio: LiveAudioEvidence | null = null

	/** set by stop; a start still pending then never creates the queue. */
	private replayStopped = false

	private startReplayQueue(): void {
		const port = this.deps.iqCapture
		if (
			!port ||
			this.replayQueue ||
			this.replayStopped ||
			this.consumerLifecycle.admissionSealed
		)
			return
		const probes = this.replayProbes()
		if (this.deps.analogTrial)
			this.replayTrialHooks.analog = this.deps.analogTrial
		this.replayTrialHooks.reserveCores = cores =>
			this.admittedAnalog()?.reserve(cores) ?? null
		const { analog, reserveCores } = this.replayTrialHooks
		const queue = createIqReplayQueue({
			port,
			probes,
			planner: input => this.planReplay(input),
			progress: (capture, trials, done, running) =>
				this.recordReplayProgress(capture, trials, done, running),
			sink: result => this.applyReplayResult(result),
			planInput: capture => this.replayPlanInput(capture),
			skip: capture => this.replaySkip(capture),
			logger: this.deps.logger,
			// Analog trials share the probe pool core budget.
			...(analog ? { analog } : {}),
			reserveCores,
		})
		this.replayAdapter = probes
		this.replayQueue = queue
		const offFinished = port.onFinished(view => this.pinSpan(view))
		const offRemoved = port.onRemoved((captureId, observationId) => {
			this.releaseRemovedCapture(captureId, observationId)
			this.unpinSpan(captureId, observationId)
		})
		this.offSpanPins = () => {
			offFinished()
			offRemoved()
		}
		this.setReplayRecheck(() => queue.recheck())
		queue.start()
	}

	private async stopReplayQueue(): Promise<void> {
		this.replayStopped = true
		this.offSpanPins?.()
		this.offSpanPins = null
		this.replayTracks.clear()
		const queue = this.replayQueue
		const probes = this.replayAdapter
		this.replayQueue = null
		this.replayAdapter = null
		this.setReplayRecheck(null)
		try {
			await queue?.stop()
		} finally {
			probes?.dispose()
			this.replayPlans.clear()
			this.replayOrders.clear()
			this.edgeFencedReplays.clear()
		}
	}

	/** The replay queue's view of the probe pool (WG11 req 6.4): replay probes under the queue's own job. */
	replayProbes(): ReplayPoolAdapter {
		return createPoolReplayProbes(this.probes, {
			priority: REPLAY_PROBE_PRIORITY,
			jobId: IQ_REPLAY_QUEUE_HOLDER,
		})
	}

	/**
	 * The replay queue's planner (WG11 req 6.4): lane ID's `planReplayTrials`, reached through the scanner so
	 * the index bundle gains no identify/probe runtime module.
	 */
	private readonly replayOrders = new Map<string, number[]>()

	private recordReplayProgress(
		capture: IqCaptureView,
		trials: readonly IqReplayTrial[],
		done: IqReplayResult["trials"],
		running: number | null,
	): void {
		if (!capture.observationId) return
		const orders = this.replayOrders.get(capture.captureId)
		if (!orders) return
		this.store.recordTrials(
			capture.observationId,
			trials.map((trial, index) => ({
				protocol: trial.protocol,
				decoder:
					trial.kind === "analog" ? "analog-demod" : trial.mode.decoderType,
				order: orders[index]!,
				at: this.now(),
				outcome:
					done[index]?.outcome ??
					(running === index
						? "running"
						: running === null
							? "cancelled"
							: "pending"),
			})),
		)
	}

	planReplay(input: IqReplayPlanInput): readonly IqReplayTrial[] {
		const trials = planReplayTrials(input)
		const id = input.capture.captureId
		this.replayPlans.delete(id)
		this.replayPlans.set(id, trials)
		const orders = trials.map(() => this.store.nextTrialOrder())
		this.replayOrders.set(id, orders)
		if (input.capture.observationId)
			this.store.recordTrials(
				input.capture.observationId,
				trials.map((trial, index) => ({
					protocol: trial.protocol,
					decoder:
						trial.kind === "analog" ? "analog-demod" : trial.mode.decoderType,
					order: orders[index]!,
					at: this.now(),
					outcome: "pending",
				})),
			)
		while (this.replayPlans.size > REPLAY_PLANS_MAX) {
			const oldest = this.replayPlans.keys().next().value
			if (oldest === undefined) break
			this.replayPlans.delete(oldest)
			this.replayOrders.delete(oldest)
		}
		return trials
	}

	/**
	 * spans of observations that left `recent`, so a replay result arriving later is
	 * still stamped inside its observation. Bounded (oldest evicted); a replay comes within the 10 min
	 * orphan TTL of its capture, far fewer than REPLAY_SPANS_MAX observations close in that time.
	 */
	private readonly replaySpans = new Map<
		string,
		{ startedAt: number; endedAt?: number }
	>()

	private rememberReplaySpan(o: LiveObservation): void {
		this.replaySpans.delete(o.observationId)
		this.replaySpans.set(o.observationId, {
			startedAt: o.startedAt,
			...(o.endedAt !== undefined ? { endedAt: o.endedAt } : {}),
		})
		// the oldest span no stored capture needs goes; pinned ones stay.
		while (this.replaySpans.size > REPLAY_SPANS_MAX) {
			let evicted = false
			for (const id of this.replaySpans.keys())
				if (!this.spanPinned(id)) {
					this.replaySpans.delete(id)
					evicted = true
					break
				}
			if (!evicted) break
		}
	}

	/**
	 * observations whose finished captures are still stored (pinned by the capture
	 * service's finished events, released by its removal events, r7 B4; `spanPinned` also drops a
	 * pin whose capture `holderOf` no longer knows). Bound:
	 * one pin per stored capture; a finished capture holds ≥ 4 800 samples × 8 B = 38 400 B, so at
	 * most 256 MiB / 38 400 B = 6 990 pins at the largest cap (174 full 4 s captures); the detection
	 * rate (6 per minute per source over the 10 min orphan TTL: 60 per source) keeps it far lower.
	 */
	private readonly spanPins = new Map<string, Set<string>>()
	/**
	 * WG11 batch review R1 1: the track of each stored finished capture, taken when it finished and
	 * released with its removal (same bound as the pins), so a capture queued past its observation's
	 * `recent` life is still planned from its track (bandplan priors, alternative trials).
	 */
	private readonly replayTracks = new Map<string, TrackSnapshot>()
	private offSpanPins: (() => void) | null = null

	/**
	 * r7 B4: a removed capture releases its pin at once, so pins ≤ stored captures at all times
	 * (a pin is only taken for a capture still stored; every removal is announced).
	 */
	private unpinSpan(captureId: string, observationId: string | null): void {
		this.forgetWritingCapture(captureId)
		this.replayTracks.delete(captureId)
		if (!observationId) return
		const set = this.spanPins.get(observationId)
		if (!set) return
		set.delete(captureId)
		if (set.size === 0) this.spanPins.delete(observationId)
	}

	private pinSpan(view: IqCaptureView): void {
		if (view.observationId) {
			const hit = this.iqCaptureOf.get(view.observationId)
			if (hit?.captureId === view.captureId)
				this.iqCaptureLifecycle.set(view.observationId, hit)
		}
		this.forgetWritingCapture(view.captureId)
		if (!view.observationId) return
		let stored = false
		try {
			stored = this.deps.iqCapture?.holderOf(view.captureId) !== undefined
		} catch {
			stored = false
		}
		if (!stored) return
		const set = this.spanPins.get(view.observationId) ?? new Set<string>()
		set.add(view.captureId)
		this.spanPins.set(view.observationId, set)
		// WG11 batch review R1 1: the captured track stays with the stored capture for its planning.
		const track = this.findObservation(view.observationId)?.lastTrack
		if (track) this.replayTracks.set(view.captureId, track)
	}

	private spanPinned(observationId: string): boolean {
		const set = this.spanPins.get(observationId)
		if (!set) return false
		for (const captureId of [...set]) {
			let stored = false
			try {
				stored = this.deps.iqCapture?.holderOf(captureId) !== undefined
			} catch {
				stored = false
			}
			if (!stored) set.delete(captureId)
		}
		if (set.size === 0) this.spanPins.delete(observationId)
		return set.size > 0
	}

	/** the replay queue's re-check of the captures it parked for identify. */
	private replayRecheck: (() => void) | null = null

	setReplayRecheck(fn: (() => void) | null): void {
		this.replayRecheck = fn
	}

	private recheckReplays(): void {
		try {
			this.replayRecheck?.()
		} catch (err: unknown) {
			this.log.warn({ err: safeErrorFields(err) }, "Replay recheck failed")
		}
	}

	/**
	 * Review M2: the replay queue leaves a capture alone while an identify job works on its
	 * observation (that job claims it); a throw is answered true by the queue (fail closed).
	 */
	replaySkip(capture: IqCaptureView): boolean {
		for (const d of this.drivers.values())
			if (d instanceof IdentifyRunner && d.worksOn(capture)) return true
		return false
	}

	/**
	 * Review m3: a known protocol's replay trial without a decode is a miss only when the capture
	 * holds the decoder's whole hold without a gap: gapSamples 0 and durationMs ≥ the trial mode's
	 * holdMs (e.g. DMR on dsd-fme auto: 1 800 ms of the at most 4 000 ms capture). A shorter or
	 * gapped capture, or a capture whose plan or view is gone, is no miss.
	 */
	/** The trial is the known protocol's: flagged by the queue, or planned as `knownProtocol`. */
	private isKnownProtocolTrial(
		captureId: string,
		trial: IqReplayResult["trials"][number],
	): boolean {
		if (trial.known) return true
		return (
			this.replayPlans
				.get(captureId)
				?.some(
					p =>
						p.knownProtocol === true &&
						p.protocol === trial.protocol &&
						p.mode.decoderType === trial.decoderType,
				) === true
		)
	}

	private replayFullHold(
		captureId: string,
		trial: IqReplayResult["trials"][number],
	): boolean {
		const view = this.deps.iqCapture?.view(captureId)
		const planned = this.replayPlans
			.get(captureId)
			?.find(
				p =>
					(p.known || p.knownProtocol === true) &&
					p.protocol === trial.protocol &&
					p.mode.decoderType === trial.decoderType,
			)
		return replayMissEligible(view, planned?.mode.holdMs)
	}

	/** The planner input of a finished capture: the captured track when the scanner still holds it. */
	/** The band-plan priors at `hz` (the replay plan's priors). */
	private priorsAt(hz: number): Partial<Record<ScannerProtocol, number>> {
		const ranges = (
			this.deps.bandplans?.() ?? builtinBandplansFor(this.deps.region)
		).flatMap(b => b.ranges)
		return narrowestPriors(withScannerOverlays(ranges), hz)
	}

	replayPlanInput(capture: IqCaptureView): IqReplayPlanInput {
		const live = capture.observationId
			? this.findObservation(capture.observationId)
			: undefined
		const ranges = (
			this.deps.bandplans?.() ?? builtinBandplansFor(this.deps.region)
		).flatMap(b => b.ranges)
		// Minor: the stored discovery once the observation left live/recent.
		const discoveryId =
			live?.discoveryId ??
			(capture.observationId
				? (this.store.discoveryIdOf(capture.observationId) ?? null)
				: null)
		return {
			capture,
			track:
				live?.lastTrack ?? this.replayTracks.get(capture.captureId) ?? null,
			knownProtocol: discoveryId
				? this.knownProtocols.known(discoveryId)
				: null,
			priors: narrowestPriors(withScannerOverlays(ranges), capture.rfHz),
			narrowRaster: narrowRasterAt(ranges, capture.rfHz),
			trialMemory: discoveryId ? this.trialMemory.view(discoveryId) : null,
			nowMs: this.now(),
		}
	}

	/**
	 * Every replay trial outcome is remembered on the discovery (non-attempts ignored), resolved
	 * after the evidence was applied: the observation's current discovery, else the stored one.
	 */
	private rememberReplayTrials(
		result: IqReplayResult,
		live: LiveObservation | undefined,
		fallback: string | null,
	): void {
		const discoveryId =
			live?.discoveryId ??
			(result.observationId
				? this.store.discoveryIdOf(result.observationId)
				: undefined) ??
			fallback
		if (!discoveryId) return
		// The analog trial's frames: a failed one that saw speech-like modulation is remembered
		// (analog-trial.ts syllabicHeard; recording-verdict.ts analogTrialsHeard).
		const syllabic = syllabicHeard(result.analog?.stats)
		for (const t of result.trials)
			this.trialMemory.record(
				discoveryId,
				t.protocol,
				t.mode !== undefined ? "analog-demod" : t.decoderType,
				t.outcome,
				t.mode !== undefined && syllabic,
			)
	}

	/** the discovery's remembered replay trial outcomes. */
	trialMemoryOf(discoveryId: string): readonly TrialMemoryEntry[] {
		return this.trialMemory.view(discoveryId)
	}

	/** `ScannerStatus.recorder` alone (read-only), for the recorder decisions route and the status verdict. */
	recorderStatus(): ScannerRecorderStatus {
		return this.widebandAnalog.diagnostics()
	}

	/** `Discovery.recorder` of a detail read: the analog recorder's decisions, or null when none. */
	discoveryRecorder(discoveryId: string): ScannerRecorderDiscovery | null {
		return this.widebandAnalog.discoveryDecisions(discoveryId)
	}

	/** `Discovery.trialMemory` of a detail read: `trialMemoryOf` with ISO times; [] when none. */
	discoveryTrialMemory(discoveryId: string): DiscoveryTrialMemory[] {
		const iso = (ms: number): string | undefined => {
			const d = new Date(ms)
			return Number.isFinite(d.getTime()) ? d.toISOString() : undefined
		}
		const out: DiscoveryTrialMemory[] = []
		for (const e of this.trialMemoryOf(discoveryId)) {
			const lastAt = iso(e.lastAt)
			if (lastAt === undefined) continue
			const lastDecodedAt =
				e.lastDecodedAt !== undefined ? iso(e.lastDecodedAt) : undefined
			out.push({
				protocol: e.protocol,
				decoder: e.decoder,
				attempts: e.attempts,
				decoded: e.decoded,
				consecutiveFailures: e.consecutiveFailures,
				lastOutcome: e.lastOutcome,
				lastAt,
				...(lastDecodedAt !== undefined ? { lastDecodedAt } : {}),
			})
		}
		return out
	}

	applyReplayResult(result: IqReplayResult): void {
		const live = result.observationId
			? this.findObservation(result.observationId)
			: undefined
		if (this.dropEdgeReplayResult(result, live)) return
		const summary = replayOutcomeSummary(result)
		const rfHz = this.replayRfHz(result)
		this.feedReplayTrials(result, rfHz)
		if (result.observationId) {
			this.noteReplaySettled(result.observationId, summary.replayDecoded)
			try {
				replayEvidenceCalls(
					result,
					result.observationId,
					this.replayOrders.has(result.captureId)
						? {
								nextTrialOrder: () => this.store.nextTrialOrder(),
								recordTrial: () => false,
								recordAnalog: (id, row) => this.store.recordAnalog(id, row),
								recordUnavailable: (id, type) =>
									this.store.recordUnavailable(id, type),
							}
						: this.store,
					this.replayEvidenceAt(result.captureId, live, result.observationId),
				)
			} catch (err: unknown) {
				this.log.warn({ err: safeErrorFields(err) }, "Replay evidence failed")
			}
		}
		const ownDiscovery =
			live?.discoveryId ??
			(result.observationId
				? this.store.discoveryIdOf(result.observationId)
				: undefined) ??
			null
		// A channel anchor in reach owns every ACARS or VDL2 decode at its channel, one replayed on
		// an observation with a spectrum record of its own too (the store refuses it there).
		if (
			rfHz !== null &&
			(ownDiscovery === null || this.channelAnchorOwnsReplay(result, rfHz)) &&
			this.applyReplayAtChannel(result, rfHz, live)
		)
			return
		// Attribution by frequency: an observation that left live/recent without a discovery
		// (a pending capture) gives its decode to the one stored discovery on its channel.
		const byFrequency =
			!live && ownDiscovery === null && result.decoded && rfHz !== null
				? this.discoveryOnChannel(
						result.sourceId,
						rfHz,
						result.decoded.protocol,
					)
				: null
		const discoveryId = ownDiscovery ?? byFrequency
		// A replayed ACARS or VDL2 decode proves a record only through a trusted capture (its
		// placement's trust, re-read now): otherwise it lands nowhere, as at the channel.
		if (
			result.decoded &&
			CHANNEL_ANCHOR_PROTOCOLS.includes(result.decoded.protocol) &&
			!isTrusted(this.replayTrust(result.captureId))
		) {
			this.rememberReplayTrials(result, live, discoveryId)
			this.replayPlans.delete(result.captureId)
			this.replayOrders.delete(result.captureId)
			return
		}
		if (result.decoded) {
			const ev: DecodeEvidence = {
				protocol: result.decoded.protocol,
				identity: result.decoded.identity,
				metadata: {},
				crcClean: true,
				at: this.now(),
				epoch: result.epoch,
				origin: "probe",
				transport: "replay",
			}
			let applied = false
			ev.at = this.replayEvidenceAt(
				result.captureId,
				live,
				result.observationId,
				ev,
			)
			if (live) {
				if (live.epoch === result.epoch) {
					this.applyingReplay = true
					try {
						// Only evidence the observation accepted counts.
						applied = this.applyEvidence(live, ev)
					} finally {
						this.applyingReplay = false
					}
				}
			} else if (byFrequency !== null) {
				if (this.store.get(byFrequency)) {
					const { accepted } = this.store.applyEvidenceResult(
						byFrequency,
						ev,
						{},
					)
					this.dirty = true
					applied = true
					if (
						accepted &&
						ev.identity &&
						ev.crcClean &&
						this.store.get(byFrequency)?.confidence === "decoded"
					)
						this.noteDecoded(byFrequency, result.sourceId, ev.protocol)
				}
			} else if (result.observationId && discoveryId)
				// the observation closed and left `recent` (10 s) before its replay
				// ended; the discovery it fed is still stored: the decode lands there.
				applied = this.applyStoredReplay(result.observationId, discoveryId, ev)
			// The memory counts a decode only where it was applied.
			const counted = live?.discoveryId ?? discoveryId
			if (applied && counted) this.knownProtocols.recordDecode(counted)
			// resolved after the evidence: a decode may just have admitted a pending observation.
			this.rememberReplayTrials(result, live, discoveryId)
			this.replayPlans.delete(result.captureId)
			this.replayOrders.delete(result.captureId)
			return
		}
		this.rememberReplayTrials(result, live, discoveryId)
		const ran = summary.unsuccessful
		if (discoveryId)
			for (const t of ran)
				if (
					this.isKnownProtocolTrial(result.captureId, t) &&
					this.replayFullHold(result.captureId, t)
				)
					this.knownProtocols.recordMiss(discoveryId, t.protocol)
		this.replayPlans.delete(result.captureId)
		this.replayOrders.delete(result.captureId)
		if (
			live &&
			live.epoch === result.epoch &&
			ran.length > 0 &&
			!summary.replayDecoded
		) {
			const reason = ran.some(t => t.outcome === "crc-errors")
				? "crc-errors"
				: ran.some(t => t.outcome === "timeout")
					? "timeout"
					: "no-sync"
			this.markUndecoded(live, reason)
		}
	}

	/**
	 * A decoded ACARS or VDL2 replay whose observation holds no discovery of its own lands at its
	 * raster channel (rasterChannelOf) as a live channel decode does (store.anchorDecode): it proves
	 * the one spectrum discovery at the channel, else the channel anchor, so no second discovery
	 * opens beside an anchor. An observation still live goes this way only when a channel anchor
	 * (either protocol) already holds the channel: the anchor owns every decode there (otherwise
	 * its own admission is the discovery at the channel). The capture's tuning trust is the trust
	 * (canAnchor fails closed without it).
	 * False when it did not apply: the caller's path runs.
	 */
	private applyReplayAtChannel(
		result: IqReplayResult,
		rfHz: number,
		live: LiveObservation | undefined,
	): boolean {
		const decoded = result.decoded
		if (!decoded || !CHANNEL_ANCHOR_PROTOCOLS.includes(decoded.protocol))
			return false
		const channelHz = rasterChannelOf(decoded.protocol, rfHz)
		if (channelHz === null) return false
		// A channel anchor (either protocol, restored or not) owns its channel and every decode
		// there (as onAmbientEvidence routes a live decode): the decode goes to the channel, and the
		// anchor then holds the live observation. Otherwise the observation's own admission is the
		// record at the channel.
		if (
			live &&
			this.store.channelAnchorNear(result.sourceId, channelHz) === undefined
		)
			return false
		const trust = this.replayTrust(result.captureId)
		const ev: DecodeEvidence = {
			protocol: decoded.protocol,
			identity: decoded.identity,
			metadata: {},
			crcClean: true,
			at: this.replayEvidenceAt(result.captureId, live, result.observationId),
			epoch: result.epoch,
			origin: "probe",
			transport: "replay",
		}
		const anchored = this.store.anchorDecode(
			result.sourceId,
			channelHz,
			ev,
			trust,
		)
		const id = anchored.discoveryId
		if (id === null) return false
		this.dirty = true
		// An anchor that took the decode holds the capture's observation while it is open: its
		// later ingests, its close included, open no second discovery at the channel
		// (store.holdForAnchor). A replay landing after the close holds nothing (no ingest follows).
		if (
			result.observationId !== null &&
			live !== undefined &&
			live.endedAt === undefined
		)
			this.store.holdForAnchor(result.sourceId, result.observationId, id)
		const d = this.store.get(id)
		if (
			d &&
			d.anchor !== "decode" &&
			d.confidence === "decoded" &&
			d.protocol === decoded.protocol
		) {
			this.knownProtocols.recordDecode(id)
			this.noteDecoded(id, result.sourceId, decoded.protocol)
			this.lastConfirm.set(id, this.now())
		}
		this.rememberReplayTrials(result, live, id)
		this.replayPlans.delete(result.captureId)
		this.replayOrders.delete(result.captureId)
		return true
	}

	/** A decoded ACARS or VDL2 replay whose raster channel a channel anchor (either protocol) holds. */
	private channelAnchorOwnsReplay(
		result: IqReplayResult,
		rfHz: number,
	): boolean {
		const decoded = result.decoded
		if (!decoded || !CHANNEL_ANCHOR_PROTOCOLS.includes(decoded.protocol))
			return false
		const channelHz = rasterChannelOf(decoded.protocol, rfHz)
		return (
			channelHz !== null &&
			this.store.channelAnchorNear(result.sourceId, channelHz) !== undefined
		)
	}

	/** The capture's tuning trust, the trust of its replayed decodes; a throw counts as none. */
	private replayTrust(captureId: string): TuningTrust | undefined {
		try {
			return this.deps.iqCapture?.view(captureId)?.tuningTrust
		} catch {
			return undefined
		}
	}

	/** The captured channel: the result's own frequency, else the capture's view. */
	private replayRfHz(result: IqReplayResult): number | null {
		if (typeof result.rfHz === "number" && Number.isFinite(result.rfHz))
			return result.rfHz
		try {
			const hz = this.deps.iqCapture?.view(result.captureId)?.rfHz
			return typeof hz === "number" && Number.isFinite(hz) ? hz : null
		} catch {
			return null
		}
	}

	/**
	 * Replay outcomes for the activity ranker, at the captured channel. A failure counts only when
	 * the capture held the trial's whole hold without a gap; cancelled, skipped, unsupported and
	 * not-needed trials count for nothing.
	 */
	private feedReplayTrials(result: IqReplayResult, rfHz: number | null): void {
		if (!this.deps.channelActivity || rfHz === null) return
		let view: IqCaptureView | null | undefined
		try {
			view = this.deps.iqCapture?.view(result.captureId)
		} catch {
			view = null
		}
		const plan = this.replayPlans.get(result.captureId)
		for (const t of result.trials) {
			if (t.mode !== undefined) continue
			const hold = plan?.find(
				p => p.protocol === t.protocol && p.mode.decoderType === t.decoderType,
			)?.mode.holdMs
			const weight = replayTrialWeight(
				t.outcome,
				replayMissEligible(view, hold),
			)
			this.feedActivity(r =>
				r.noteReplayTrial(result.sourceId, rfHz, t.protocol, weight),
			)
		}
	}

	/**
	 * The one stored discovery of `sourceId` within half a 12.5 kHz raster (6 250 Hz) of `hz`, when
	 * it can take a `protocol` decode (same protocol, or not decoded yet). Uniqueness is decided over
	 * every discovery in reach first: two or more, or a single incompatible one, give none.
	 */
	private discoveryOnChannel(
		sourceId: string,
		hz: number,
		protocol: ScannerProtocol,
	): string | null {
		const hits = this.store.near(
			hz,
			REPLAY_ATTRIBUTION_HALF_RASTER_HZ,
			sourceId,
		)
		if (hits.length !== 1) return null
		const d = hits[0]!
		return d.protocol === protocol || d.confidence !== "decoded" ? d.id : null
	}

	/**
	 * A replay decode of an observation the scanner no longer holds (closed and out of `recent`): the
	 * observation's evidence and the stored discovery take it, in the capture's epoch (carried by the
	 * evidence). False when the discovery is gone (nothing applied).
	 */
	private applyStoredReplay(
		observationId: string,
		discoveryId: string,
		ev: DecodeEvidence,
	): boolean {
		if (!this.store.get(discoveryId)) return false
		// The observation's own rules decide (epoch, not after a retune/hop end): refused, nothing lands.
		if (!this.store.appendObservationEvidence(observationId, ev)) return false
		const { accepted } = this.store.applyEvidenceResult(discoveryId, ev, {})
		this.dirty = true
		const d = this.store.get(discoveryId)
		const sourceId = Array.isArray(d?.sourceIds) ? d.sourceIds[0] : undefined
		if (
			accepted &&
			ev.identity &&
			ev.crcClean &&
			d?.confidence === "decoded" &&
			sourceId !== undefined
		)
			this.noteDecoded(discoveryId, sourceId, ev.protocol)
		return true
	}

	/**
	 * a replay decode's timestamp is the capture's: its finish (`capturedAtMs` is the
	 * finish time, so the decoded signal lies at or before it), clamped inside the observation's span
	 * [startedAt, endedAt) when the scanner still holds it. The processing time when the view is gone.
	 */
	private replayEvidenceAt(
		captureId: string,
		live: LiveObservation | undefined,
		observationId: string | null,
		decode?: DecodeEvidence,
	): number {
		let at = this.now()
		let view: IqCaptureView | null | undefined
		try {
			view = this.deps.iqCapture?.view(captureId)
			if (view && Number.isFinite(view.capturedAtMs)) at = view.capturedAtMs
		} catch {
			// keep the processing time
		}
		const span =
			live ?? (observationId ? this.replaySpans.get(observationId) : undefined)
		if (span) {
			at = Math.max(at, span.startedAt)
			// The store refuses at >= endedAt (retune/hop end, strict): the last ms inside is endedAt - 1.
			if (span.endedAt !== undefined) at = Math.min(at, span.endedAt - 1)
		}
		if (decode && observationId) {
			this.recordingReplays.delete(observationId)
			if (
				view?.sampleRange &&
				view.observationId === observationId &&
				view.epoch === decode.epoch &&
				view.gapSamples === 0 &&
				decode.crcClean &&
				identityFitsProtocol(decode.protocol, decode.identity)
			) {
				this.recordingReplays.set(observationId, {
					...view.sampleRange,
					at,
					protocol: decode.protocol,
					sourceId: view.sourceId,
				})
				if (this.recordingReplays.size > REPLAY_SPANS_MAX)
					this.recordingReplays.delete(
						this.recordingReplays.keys().next().value!,
					)
			}
		}
		return at
	}

	/**
	 * An observation still tracked and not closed (the store's anchor-hold sweep): one id lookup,
	 * so a sweep of the ANCHOR_HELD_MAX holds is O(holds), not O(holds x live).
	 */
	private isOpenObservation(observationId: string): boolean {
		const o = this.live.byObservationId(observationId)
		return o !== undefined && o.endedAt === undefined
	}

	private findObservation(observationId: string): LiveObservation | undefined {
		return (
			this.live.byObservationId(observationId) ??
			this.recent.find(o => o.observationId === observationId)
		)
	}

	/**
	 * The ambient target of a config-owned decoder (WG7 resolveAmbientTargets; the existing types
	 * unchanged). The manager's current config wins, so decoders created after start resolve; the
	 * startup configs remain the fallback for managers without that view.
	 */
	private ambientTarget(
		decoderId: string,
		placementSource?: string,
	): AmbientTarget | null {
		const cfg =
			this.liveDecoderConfig(decoderId) ??
			this.deps.decoderConfigs.find(c => c.id === decoderId)
		if (!cfg) return null
		return resolveAmbientTargets(cfg, {
			// An explicit source still wins. The planner can put an unpinned decoder
			// on a receiver other than the routing default.
			defaultSourceId: () =>
				placementSource ?? this.deps.routing.getDefaultSourceId(),
			caps: sourceId => this.deps.sources.getCaps(sourceId),
			inputKind: id => this.deps.decoders.getDecoder(id)?.caps.input,
		})
	}

	private liveDecoderConfig(decoderId: string): DecoderConfig | undefined {
		const decoders = this.deps.decoders as Partial<
			Pick<DecoderManager, "getConfiguredDecoderConfigs">
		>
		if (typeof decoders.getConfiguredDecoderConfigs !== "function")
			return undefined
		return decoders.getConfiguredDecoderConfigs().find(c => c.id === decoderId)
	}

	// === arbiter and source events ===

	/** A waiter can still hold its decoder key between leases. Queue behind any pending lease loss. */
	private readonly onOperatorTakeover = (sourceId: string): void => {
		this.holdBootResumes(sourceId)
		this.releaseWaiters(sourceId)
	}

	private releaseWaiters(sourceId: string): void {
		for (const d of this.driversOn(sourceId)) {
			if (!this.displaced.has(d.record) || isTerminal(d.record.state)) continue
			d.dispatch({ type: "preemptor-lost" }).catch((err: unknown) =>
				this.log.debug(
					{ err, jobId: d.record.id },
					"preemptor-lost could not be applied",
				),
			)
		}
	}

	private readonly onLeaseLost = (
		lease: Lease,
		reason: LeaseLostReason,
	): void => {
		const driver = this.drivers.get(lease.jobId)
		if (driver && reason === "preempted-job")
			this.displaced.set(
				driver.record,
				this.arbiter.operatorGeneration(lease.sourceId),
			)
		// SF1 req 4.3: the arbiter recorded the new holder before this event; jobs that stay preempted
		// show their new preemptor now rather than on the next tick.
		for (const d of this.driversOn(lease.sourceId))
			if (
				d.record.id !== lease.jobId &&
				d.record.state === "paused" &&
				d.record.reason === "preempted-job"
			)
				this.emitResumeChange(d.record)
		if (!driver) return
		// The event is chosen inside the job's dispatch chain, from its state then (R1).
		driver
			.leaseLost(lease, reason)
			.catch((err: unknown) => {
				const invalid =
					err instanceof ScannerApiError &&
					err.code === "SCANNER_INVALID_TRANSITION"
				this.log[invalid ? "debug" : "warn"](
					{ err, jobId: lease.jobId, reason },
					"Lease loss could not be applied to the job",
				)
			})
			.finally(() => {
				this.updateMasks(lease.sourceId)
			})
	}

	private readonly onEngineFatal = (sourceId: string, err: Error): void => {
		this.feedActivity(r => r.stop(sourceId))
		if (this.iqEngines.delete(sourceId))
			this.deps.iqCapture?.detachSource(sourceId)
		this.cancelChannelSource(sourceId, "engine-failed")
		if (!this.started) return
		this.lastSummaries.delete(sourceId)
		this.closeLiveOn(sourceId, "gap")
		for (const d of this.driversOn(sourceId))
			if (!isTerminal(d.record.state))
				void d
					.dispatch({ type: "engine-failed" })
					.catch((error: unknown) =>
						this.log.warn(
							{ err: error, cause: err, jobId: d.record.id },
							"Failed engine job cleanup failed",
						),
					)
	}

	private readonly onSourceDown = (sourceId: string): void => {
		this.feedActivity(r => r.stop(sourceId))
		this.cancelChannelSource(sourceId)
		if (!this.started) return
		for (const o of this.live.values())
			if (o.sourceId === sourceId) delete o.acceptedIdentity
		// A paused feed (not a dropout): a starting sweep waits for resume instead of failing, and an
		// identify job (starting or running) ends cancelled(source-paused).
		const feedPaused = this.deps.sources.isPaused?.(sourceId) === true
		for (const d of this.driversOn(sourceId)) {
			if (
				d.record.state === "starting" ||
				d.record.state === "running" ||
				d.record.state === "holding"
			)
				d.dispatch(
					feedPaused
						? { type: "source-down", feedPaused: true }
						: d.record.state !== "starting"
							? { type: "source-down" }
							: { type: "engine-failed" },
				).catch((err: unknown) =>
					this.log.warn({ err, jobId: d.record.id }, "source-down failed"),
				)
		}
	}

	/**
	 * `plainResume`: the paused feed came back without retuning (another client may hold the
	 * receiver): every sweep on it that would write tuning without the operator (paused through the
	 * pause, a waiter that auto-resumes, a pending boot resume) waits in paused(resumed-without-retune)
	 * for an explicit resume; a Stay-here pause stays as it is. In-window and passive jobs never tune:
	 * they resume as after a dropout.
	 */
	private readonly onSourceUp = (
		sourceId: string,
		info?: { plainResume?: boolean },
	): void => {
		if (!this.started) return
		const plain = info?.plainResume === true
		const boot = new Set(plain ? this.pendingBootResumes(sourceId) : [])
		for (const d of this.driversOn(sourceId)) {
			const { record } = d
			if (isTerminal(record.state)) continue
			if (!plain) this.retryRefusedPlan(d, "reconnect")
			const hold = plain && record.spec.mode === "sweep"
			const event: JobEvent = hold
				? { type: "source-up", plain: true }
				: { type: "source-up" }
			const resumes =
				record.state === "paused" &&
				(record.reason === "source-down" ||
					(hold &&
						(record.reason === "preempted-operator" ||
							record.reason === "preempted-relay" ||
							record.reason === "preempted-job" ||
							(record.reason === "core-restart" && boot.has(record.id)))))
			if (!resumes) {
				this.recheckSourceUp(d, event)
				continue
			}
			d.dispatch(event).catch((err: unknown) =>
				this.log.warn({ err, jobId: record.id }, "source-up failed"),
			)
		}
		if (plain) this.holdBootResumes(sourceId)
		if (!this.persistedLeases.has(sourceId)) this.runBootResumes(sourceId)
		// arbitrate() waits for the holds dispatched above, and never rejects.
		if (this.handBackOwed.delete(sourceId)) void this.arbitrate(sourceId)
		this.onSourceAvailable(sourceId)
	}

	/**
	 * A job's source-down can still be queued behind work in flight when the source returns, so it
	 * looks running here and only lands afterwards. Nothing would send source-up again: send it once
	 * the job has applied what is queued, unless the source dropped again meanwhile.
	 */
	private recheckSourceUp(d: JobDriver, event: JobEvent): void {
		const { record } = d
		d.idle()
			.then(() => {
				const missed =
					this.started &&
					record.state === "paused" &&
					record.reason === "source-down" &&
					this.arbiter.isConnected(record.spec.sourceId)
				return missed ? d.dispatch(event) : undefined
			})
			.catch((err: unknown) => {
				if (
					err instanceof ScannerApiError &&
					err.code === "SCANNER_INVALID_TRANSITION"
				)
					return
				this.log.warn({ err, jobId: record.id }, "source-up recheck failed")
			})
	}

	/** A plain resume: the source's pending boot resumes of sweeps wait for the operator (onSourceUp). */
	private holdBootResumes(sourceId: string): void {
		for (const [id, source] of this.bootResumeInFlight)
			if (source === sourceId && this.jobs.get(id)?.spec.mode === "sweep")
				this.bootResumeInFlight.delete(id)
		const ids = this.bootResume.get(sourceId)
		if (!ids) return
		const rest = ids.filter(id => this.jobs.get(id)?.spec.mode !== "sweep")
		if (rest.length > 0) this.bootResume.set(sourceId, rest)
		else this.bootResume.delete(sourceId)
	}

	/** The source's boot resumes not yet applied: waiting, or dispatched and not yet answered. */
	private pendingBootResumes(sourceId: string): string[] {
		const pending = [...(this.bootResume.get(sourceId) ?? [])]
		for (const [id, source] of this.bootResumeInFlight)
			if (source === sourceId) pending.push(id)
		return pending
	}

	/** Boot-time caps are absent until SourceManager.connect(): the source's passive job is (re)built then. */
	private readonly onSourceConnected = (sourceId: string): void => {
		this.onSourceAvailable(sourceId)
	}

	/**
	 * S1-B final review, finding 6: the scanner's own retunes change the caps on every sweep hop; the
	 * source's passive job is not re-evaluated while the scanner holds its lease.
	 */
	private readonly onCapsChanged = (sourceId: string): void => {
		this.cancelChannelSource(sourceId, "epoch-changed")
		if (this.arbiter.holder(sourceId)) return
		this.onSourceAvailable(sourceId)
	}

	/** Re-evaluates one source's passive job (finding 6: only the source the event is about). */
	private onSourceAvailable(sourceId: string): void {
		if (!this.started || !this.settings().enabled) return
		// refreshPassive logs a failure on the chain itself.
		this.refreshPassive(sourceId).catch(() => undefined)
	}

	/** ensurePassiveJobs (of one source, or all), serialised on passiveChain (stop() awaits it). */
	private refreshPassive(sourceId?: string): Promise<void> {
		const run = this.passiveChain.then(() => this.ensurePassiveJobs(sourceId))
		this.passiveChain = run.catch((err: unknown) =>
			this.log.warn({ err }, "Refreshing passive jobs failed"),
		)
		return run
	}

	/** Recovery settled (restored, or adopted by a job's acquire with empty lists, Task 33). */
	private readonly onRecovered = (sourceId: string): void => {
		if (!this.started) return
		// An adopting holder's lease stays persisted (its release restores the pre-crash state).
		if (!this.arbiter.holder(sourceId)) this.persistedLeases.delete(sourceId)
		this.runBootResumes(sourceId)
	}

	private readonly onSourceRemoved = (sourceId: string): void => {
		this.feedActivity(r => r.stop(sourceId))
		this.cancelChannelSource(sourceId)
		this.detachIqEngine(sourceId)
		this.store.clearPending(sourceId) // DQ 1.5
		if (!this.started) return
		for (const d of this.driversOn(sourceId)) {
			if (!isTerminal(d.record.state))
				d.dispatch({ type: "source-removed" }).catch((err: unknown) =>
					this.log.warn({ err, jobId: d.record.id }, "source-removed failed"),
				)
		}
	}

	private runBootResumes(sourceId: string): void {
		if (!this.started || !this.settings().enabled) return
		// A recovery can settle after a new dropout: keep the list for the next source-up.
		if (!this.arbiter.isConnected(sourceId)) return
		const ids = this.bootResume.get(sourceId)
		if (!ids) return
		this.bootResume.delete(sourceId)
		for (const id of ids) {
			this.bootResumeInFlight.set(id, sourceId)
			this.lifecycle(id, { type: "resume", takeover: false }).then(
				() => {
					this.bootResumeInFlight.delete(id)
				},
				(err: unknown) => {
					// Gone already: a plain resume put this sweep on hold for the operator (holdBootResumes).
					const wanted = this.bootResumeInFlight.delete(id)
					if (
						err instanceof ScannerApiError &&
						err.code === "SCANNER_SOURCE_DOWN"
					) {
						if (wanted) this.requeueBootResume(sourceId, id)
						else this.log.warn({ err, jobId: id }, "Boot resume refused")
					} else {
						this.leaseRefusals.set(
							sourceId,
							leaseRefusal("boot-resume", err, Date.now()),
						)
						this.log.warn({ err, jobId: id }, "Boot resume refused")
					}
				},
			)
		}
	}

	/**
	 * The source dropped between a boot resume's dispatch and its turn, so the job is still waiting and
	 * the next source-up must find it. Each pass needs the source connected and each refusal needs it
	 * disconnected, so this runs at most once per dropout.
	 */
	private requeueBootResume(sourceId: string, id: string): void {
		const record = this.jobs.get(id)
		if (
			!this.started ||
			record?.state !== "paused" ||
			record.reason !== "core-restart"
		)
			return
		const list = this.bootResume.get(sourceId) ?? []
		if (!list.includes(id)) list.push(id)
		this.bootResume.set(sourceId, list)
		// Data can return before this refusal lands, and that source-up found nothing to run.
		if (!this.persistedLeases.has(sourceId)) this.runBootResumes(sourceId)
	}

	private async onPersistLease(
		sourceId: string,
		lease: PersistedLease | null,
	): Promise<void> {
		if (lease) this.persistedLeases.set(sourceId, lease)
		else this.persistedLeases.delete(sourceId)
		await this.persistJobs()
	}

	/** Task 29 review, finding 6: resolves once the caps show the restored fields, or after a bounded wait. */
	private awaitRestoredCaps(
		sourceId: string,
		snapshot: Lease["snapshot"],
		restored: readonly string[],
	): Promise<void> {
		const want: { centerFreq?: number; sampleRate?: number } = {}
		if (restored.includes("frequency") && snapshot.frequency !== undefined)
			want.centerFreq = snapshot.frequency
		if (restored.includes("sampleRate") && snapshot.sampleRate !== undefined)
			want.sampleRate = snapshot.sampleRate
		const matches = (caps: SourceCaps | undefined): boolean =>
			caps !== undefined &&
			(want.centerFreq === undefined || caps.centerFreq === want.centerFreq) &&
			(want.sampleRate === undefined || caps.sampleRate === want.sampleRate)
		if (matches(this.deps.sources.getCaps(sourceId))) return Promise.resolve()
		return new Promise(resolve => {
			const done = (): void => {
				clearTimeout(timer)
				this.deps.sources.off("caps-changed", onCaps)
				resolve()
			}
			const onCaps = (id: string, caps: SourceCaps): void => {
				if (id === sourceId && matches(caps)) done()
			}
			const timer = setTimeout(() => {
				this.log.warn(
					{ sourceId, want, caps: this.deps.sources.getCaps(sourceId) },
					"Source caps did not show the restored tuning in time; releasing the decoder hold anyway",
				)
				done()
			}, RESTORE_CAPS_TIMEOUT_MS)
			timer.unref()
			this.deps.sources.on("caps-changed", onCaps)
		})
	}

	// === job plumbing ===

	/** A plan skipped at the last hand-back fits again. */
	private reconsiderWaiter(record: JobRecord): void {
		const { sourceId } = record.spec
		if (
			record.reason === "preempted-job" &&
			this.canHandBack(record) &&
			!this.arbiter.holder(sourceId)
		)
			this.queueArbitration(sourceId)
	}

	private replanSweep(record: JobRecord, rate?: number): HopPlan {
		const ctx = this.previewContext()
		if (rate !== undefined) {
			const source = ctx.sources.find(s => s.id === record.spec.sourceId)
			if (source) source.sampleRateHz = rate
		}
		const next = planJob(record.spec, ctx)
		if (!next.plan.hops.length)
			throw new ScannerApiError(
				"No sweep fits the current sample rate",
				"SCANNER_PLAN_INVALID",
				400,
			)
		setLockouts(record, next.lockoutExclusions)
		setDecodedElsewhere(record, next.decodedElsewhere)
		setBandPlanSkips(record, next.bandPlanSkips)
		return next.plan
	}

	private sweepRate({
		sourceId,
		tuner,
	}: NormalisedJobSpec): number | undefined {
		return (
			tuner.sampleRateHz ??
			this.deps.tuner.getState(sourceId)?.sampleRate ??
			this.deps.sources.getCaps(sourceId)?.sampleRate
		)
	}

	private noteRefusedPlan(plan: HopPlan, rate: number): void {
		const { dcGuardHz, ppmMargin } = this.settings().detection
		const at = performance.now()
		this.refusedPlans.set(plan, { rate, dcGuardHz, ppmMargin, at })
	}

	/**
	 * Passive measurements can move a lockout without an edit. Check the plan in
	 * memory before letting the waiter compete for a lease. A new plan replaces
	 * the key of the refusal, even when a previous edit emptied the hops.
	 */
	private retryRefusedPlan(
		driver: JobDriver,
		trigger: "tick" | "reconnect" | "hand-back",
	): void {
		const { record } = driver
		const failed = this.refusedPlans.get(record.plan)
		if (!failed || !isPreempted(record)) return
		if (trigger === "tick" && this.arbiter.holder(record.spec.sourceId)) return
		const rate = this.sweepRate(record.spec)
		if (!rate) return
		const { dcGuardHz, ppmMargin } = this.settings().detection
		if (
			trigger !== "reconnect" &&
			failed.rate === rate &&
			failed.dcGuardHz === dcGuardHz &&
			failed.ppmMargin === ppmMargin &&
			performance.now() - failed.at < REFUSED_PLAN_RETRY_MS
		)
			return

		let plan: HopPlan
		try {
			plan = this.replanSweep(record, rate)
		} catch (err) {
			this.noteRefusedPlan(record.plan, rate)
			if (!refusedSweep(err))
				this.log.warn({ err, jobId: record.id }, "Sweep replan failed")
			return
		}
		record.issues = record.issues.filter(i => i.code !== "plan-empty")
		driver.replan(record.spec, plan)
		if (trigger !== "hand-back") this.reconsiderWaiter(record)
		this.emitJob(record)
	}

	private createDriver(record: JobRecord): JobDriver {
		return new JobRunner({
			record,
			planAtHeldRate: half => {
				// A lockout edit during acquisition can invalidate even a pinned plan.
				if (!record.plan.hops.length) return this.replanSweep(record)
				if (record.spec.tuner.sampleRateHz !== null) return
				const fs = this.sweepRate(record.spec)
				if (!fs || (fs * USABLE_FRACTION) / 2 === half) return
				try {
					return this.replanSweep(record, fs)
				} catch (err) {
					if (refusedSweep(err)) this.noteRefusedPlan(record.plan, fs)
					throw err
				}
			},
			leaseAnalogSession: sourceId =>
				this.deps.analogTrial?.leaseSession?.(sourceId),
			autoResumeReady: () => this.autoResumeReady(record),
			operatorGuard: () => this.operatorGuard(record.spec.sourceId),
			canHandBack: () => this.canHandBack(record),
			acquired: () => {
				this.displaced.delete(record)
				this.releaseWaiters(record.spec.sourceId)
			},
			handBack: holding => {
				const { sourceId } = record.spec
				if (
					!this.started ||
					!this.driversOn(sourceId).some(
						d =>
							d.record !== record &&
							this.canHandBack(d.record) &&
							!isTerminal(d.record.state),
					)
				)
					return false
				void this.arbitrate(sourceId, holding ? record.id : undefined)
				return true
			},
			bootResumePending: () =>
				this.pendingBootResumes(record.spec.sourceId).includes(record.id),
			knownProtocols: this.knownProtocols,
			arbiter: this.arbiter,
			probes: this.probes,
			decoders: this.deps.decoders,
			settings: () => this.settings(),
			openEngine: sourceId => this.openEngine(sourceId, record.id),
			closeEngine: sourceId => this.closeEngine(sourceId, record.id),
			engine: sourceId => this.spectrum.engine(sourceId),
			refreshTuning: sourceId => this.spectrum.refreshTuning(sourceId),
			activitySeed: (() => {
				const seed = this.spectrum.activitySeed(record.spec.sourceId)
				return (hop: Hop) => seed(hop.covered)
			})(),
			impact: () =>
				this.arbiter.impact(record.spec.sourceId, record.spec, record.id),
			undecoded: (live, reason) => this.markUndecoded(live, reason),
			discoveryCounts: jobId => this.store.countsByJob(jobId),
			awaitRestoredCaps: (sourceId, snapshot, restored) =>
				this.awaitRestoredCaps(sourceId, snapshot, restored),
			// Batch only driver requests. onPersistLease still writes and waits immediately.
			persist: () => {
				if (this.bootJobSave) this.bootJobSave.requested = true
				else void this.persistJobs()
			},
			changed: kind => {
				if (kind !== "state") {
					this.emitProgressFor(record)
					return
				}
				this.emitJob(record)
			},
			logger: this.deps.logger,
			now: this.now,
			activity: jobId => this.jobActivity(jobId),
			// A sweep keeps its hop while the wideband recorder records voice in that hop's window.
			recordingActive: (sourceId, at) =>
				this.widebandAnalog.recordingActive(sourceId, at),
		})
	}

	/**
	 * WG12 req 7. Open detection captures, the running replay probe, and the
	 * captures waiting on or held by the replay queue for a discovery of this job.
	 * The queue exposes the active analog or digital trial; span pins give per-job depth.
	 */
	private jobActivity(jobId: string): JobActivityView {
		return {
			capturing: this.capturingOf(jobId),
			replaying: this.replayingOf(jobId),
			replayQueueDepth: this.replayQueueDepthOf(jobId),
		}
	}

	private capturingOf(jobId: string): number {
		let count = 0
		for (const observationId of this.iqCaptureOf.keys()) {
			try {
				const live = this.findObservation(observationId)
				if (live?.jobIds.includes(jobId)) {
					count += 1
					continue
				}
				const discoveryId =
					live?.discoveryId ?? this.store.discoveryIdOf(observationId)
				if (!discoveryId) continue
				if (this.store.get(discoveryId)?.jobIds.includes(jobId)) count += 1
			} catch {
				// One unreadable observation does not zero the activity view.
			}
		}
		return count
	}

	/**
	 * The earliest running replay probe whose observation belongs to a discovery
	 * of this job, including an active analog trial.
	 */
	private replayingOf(jobId: string): JobActivityView["replaying"] {
		const active = this.replayQueue?.active()
		if (active?.observationId) {
			const discoveryId = this.discoveryIdForActivity(active.observationId)
			if (discoveryId && this.discoveryInJob(discoveryId, jobId))
				return {
					protocol: active.protocol,
					decoder: active.decoder,
					discoveryId,
				}
		}
		let probes: ReturnType<ProbePool["status"]>
		try {
			probes = this.probes.status()
		} catch {
			return null
		}
		const running = probes
			.filter(
				probe =>
					probe.transport === "replay" &&
					probe.jobId === IQ_REPLAY_QUEUE_HOLDER &&
					probe.state !== "stopping",
			)
			.sort(
				(a, b) =>
					a.startedAt - b.startedAt || a.probeId.localeCompare(b.probeId),
			)
		for (const probe of running) {
			const discoveryId = this.discoveryIdForActivity(probe.observationId)
			if (!discoveryId || !this.discoveryInJob(discoveryId, jobId)) continue
			return {
				protocol: probe.protocol,
				decoder: probe.decoderType,
				discoveryId,
			}
		}
		return null
	}

	/**
	 * Finished captures still stored for a discovery of this job, waiting (no
	 * holder, including parked for identify) or held by the replay queue.
	 * Identify's own holder and a capture the store has dropped are excluded.
	 */
	private replayQueueDepthOf(jobId: string): number {
		const port = this.deps.iqCapture
		if (!port) return 0
		let count = 0
		for (const [observationId, captures] of this.spanPins) {
			const discoveryId = this.discoveryIdForActivity(observationId)
			if (!discoveryId || !this.discoveryInJob(discoveryId, jobId)) continue
			for (const captureId of captures) {
				let holder: string | null | undefined
				try {
					holder = port.holderOf(captureId)
				} catch {
					continue
				}
				if (holder === null || holder === IQ_REPLAY_QUEUE_HOLDER) count += 1
			}
		}
		return count
	}

	private discoveryIdForActivity(observationId: string): string | null {
		if (!observationId) return null
		try {
			const live = this.findObservation(observationId)
			return (
				live?.discoveryId ?? this.store.discoveryIdOf(observationId) ?? null
			)
		} catch {
			return null
		}
	}

	private discoveryInJob(discoveryId: string, jobId: string): boolean {
		try {
			return this.store.get(discoveryId)?.jobIds.includes(jobId) === true
		} catch {
			return false
		}
	}

	/** A finished or removed capture is no longer an open detection writer. */
	private forgetWritingCapture(captureId: string): void {
		for (const [observationId, hit] of this.iqCaptureOf)
			if (hit.captureId === captureId) this.iqCaptureOf.delete(observationId)
	}

	/**
	 * WG12 req 6.3: subscribe the in-memory analog evidence sink to closed
	 * live-audio transmissions. A log without `subscribe` (older fakes) is skipped.
	 * The store is passed as-is; `near` and `recordAnalog` land with the evidence lane.
	 */
	private startLiveAudioEvidence(): void {
		if (this.liveAudio) return
		const log = this.deps.analogEvidence
		if (!log || !("subscribe" in log) || typeof log.subscribe !== "function")
			return
		this.liveAudio = createLiveAudioEvidence({
			store: this.store,
			analogLog: log as AnalogEvidenceLog,
			trust: sourceId => this.liveAudioTrust(sourceId),
			logger: this.deps.logger,
			now: () => this.now(),
		})
		this.liveAudio.start()
	}

	private stopLiveAudioEvidence(): void {
		this.liveAudio?.stop()
		this.liveAudio = null
	}

	/** The tuning ledger's label of the live edge; fail closed: no ledger, or a throw. */
	private liveAudioTrust(sourceId: string): TuningTrust {
		try {
			const ledger = (
				this.deps.sources as Partial<Pick<SourceManager, "tuningLedger">>
			).tuningLedger
			return ledger?.trustNow(sourceId).trust ?? "unverified"
		} catch {
			return "unverified"
		}
	}

	/**
	 * WG12 req 6.1: an open track of this source whose gate passed within
	 * `toleranceHz` of `hz`. A track gated at or after `jobStartedMs` is preferred
	 * over a nearer track that gated earlier, so an old carrier cannot hide a
	 * transmission that opened with this job. Within that set the nearest centre
	 * wins, and a distance tie breaks toward the smaller track id. At most 256
	 * open tracks of this source are scanned. `startSample` is the gate-passed
	 * sample. `atMs` is the wall-clock receipt of the first gate pass.
	 */
	private gatedTransmission(
		sourceId: string,
		hz: number,
		toleranceHz: number,
		jobStartedMs: number,
	): { startSample: number; atMs: number } | null {
		if (
			!Number.isFinite(hz) ||
			!Number.isFinite(toleranceHz) ||
			toleranceHz < 0
		)
			return null
		let scanned = 0
		const jobStart = Number.isFinite(jobStartedMs) ? jobStartedMs : null
		let best: {
			trackId: string
			distance: number
			startSample: number
			atMs: number
			fresh: boolean
		} | null = null
		for (const live of this.live.values()) {
			if (live.sourceId !== sourceId || live.endedAt !== undefined) continue
			const track = live.lastTrack
			if (!track) continue
			scanned += 1
			if (scanned > 256) break
			if (track.gate !== "passed") continue
			const sample = track.gatePassedSample
			if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 0)
				continue
			if (!Number.isFinite(track.centreHz)) continue
			const distance = Math.abs(track.centreHz - hz)
			if (distance > toleranceHz) continue
			const atMs = live.gatePassedAt
			if (atMs === undefined || live.epoch !== track.epoch) continue
			if (!Number.isFinite(atMs)) continue
			const fresh = jobStart !== null && atMs >= jobStart
			const nearer =
				best !== null &&
				(distance < best.distance ||
					(distance === best.distance && track.trackId < best.trackId))
			if (
				best === null ||
				(fresh && !best.fresh) ||
				(fresh === best.fresh && nearer)
			) {
				best = {
					trackId: track.trackId,
					distance,
					startSample: sample,
					atMs,
					fresh,
				}
			}
		}
		return best === null
			? null
			: { startSample: best.startSample, atMs: best.atMs }
	}

	private createIdentifyDriver(
		record: JobRecord,
		identify: NormalisedIdentify,
	): IdentifyRunner {
		const ranges = (
			this.deps.bandplans?.() ?? builtinBandplansFor(this.deps.region)
		).flatMap(b => b.ranges)
		return new IdentifyRunner({
			record,
			identify,
			inner: this.createDriver(record),
			probes: this.probes,
			engine: sourceId => this.identifyEngine(sourceId),
			artefactAt: (sourceId, hz) => this.artefactAt(sourceId, hz),
			liveTracks: sourceId =>
				[...this.live.values()].flatMap(o =>
					o.sourceId === sourceId && o.lastTrack
						? [
								{
									observationId: o.observationId,
									trackId: o.trackId,
									epoch: o.epoch,
									discoveryId: o.discoveryId,
									track: o.lastTrack,
								},
							]
						: [],
				),
			// Only a summary of the current epoch measures the target's window (never a former one).
			lastSummary: sourceId => {
				const summary = this.lastSummaries.get(sourceId)
				const epoch = this.identifyEngine(sourceId)?.currentEpoch().epoch
				return summary && summary.epoch === epoch ? summary : null
			},
			discoveryOf: observationId => {
				const id = this.store.discoveryIdOf(observationId)
				return id ? this.store.get(id) : undefined
			},
			anchorAt: (sourceId, hz) => this.store.decodeAnchorFor(sourceId, hz),
			priorsAt: hz => narrowestPriors(withScannerOverlays(ranges), hz),
			narrowRasterAt: hz => narrowRasterAt(ranges, hz),
			knownProtocols: this.knownProtocols,
			format: sourceId =>
				this.identifyEngine(sourceId)?.format ??
				this.deps.sources.getCaps(sourceId)?.format ??
				"",
			// [S2] Task 40 replaces this with Boolean(this.deps.channels): parallel channel trials.
			channelizer: () => false,
			// WG7 req 1.5: running config-owned ambient decoders covering the target. Without a trust
			// source no ambient decode can ever count, so no ambient trial is planned (as before WG7).
			...(this.deps.ambientTrust
				? {
						ambient: (sourceId: string, hz: number, toleranceHz: number) =>
							this.ambient.coverageAt(sourceId, hz, toleranceHz),
					}
				: {}),
			...(this.deps.analogEvidence
				? { analogEvidence: this.deps.analogEvidence }
				: {}),
			...(this.deps.analogTrial ? { analogTrial: this.admittedAnalog()! } : {}),
			...(this.deps.iqCapture ? { iqCapture: this.deps.iqCapture } : {}),
			settings: () => this.settings(),
			gatedAt: (sourceId, hz, toleranceHz) =>
				this.gatedTransmission(
					sourceId,
					hz,
					toleranceHz,
					record.startedAt ?? record.createdAt,
				),
			emit: data => {
				this.emit("identify", data)
				// a target or job that ended may release captures the queue parked.
				this.recheckReplays()
			},
			logger: this.deps.logger,
			now: this.now,
		})
	}

	/** The source's spectrum engine for identify. */
	private identifyEngine(sourceId: string): SpectrumEngine | undefined {
		return this.spectrum.engine(sourceId)
	}

	/**
	 * § 4.9: `artefactOf` on the worker's current masks (Task 32's request/response message). Right after a retune
	 * the main-thread epoch runs ahead of the worker's masks: "stale" makes the runner ask again on a later tick.
	 */
	private async artefactAt(
		sourceId: string,
		hz: number,
	): Promise<ArtefactKind | null | "stale"> {
		const engine = this.identifyEngine(sourceId)
		if (!engine) return null
		const masks = await engine.artefactMasks()
		if (!masks) return null
		const epoch = engine.currentEpoch().epoch
		return masks.epoch === epoch ? artefactOf(hz, epoch, masks) : "stale"
	}

	/** The tuned window: the engine's epoch, or the source caps before any engine is open. */
	private identifyWindow(
		sourceId: string,
	): { centreHz: number; sampleRateHz: number } | null {
		const epoch = this.identifyEngine(sourceId)?.currentEpoch()
		if (epoch)
			return { centreHz: epoch.centreHz, sampleRateHz: epoch.sampleRateHz }
		const caps = this.deps.sources.getCaps(sourceId)
		const centreHz = caps?.centerFreq
		const sampleRateHz = caps?.sampleRate
		return typeof centreHz === "number" && typeof sampleRateHz === "number"
			? { centreHz, sampleRateHz }
			: null
	}

	/** Identify jobs are not persisted; only the newest IDENTIFY_KEEP_JOBS ended ones stay listed. */
	private pruneIdentifyJobs(): void {
		const ended = [...this.jobs.values()]
			.filter(j => j.spec.kind === "identify" && isTerminal(j.state))
			.sort((a, b) => a.createdAt - b.createdAt)
		for (const j of ended.slice(
			0,
			Math.max(0, ended.length - IDENTIFY_KEEP_JOBS),
		)) {
			this.jobs.delete(j.id)
			this.hits.delete(j.id)
			this.drivers.delete(j.id)
			this.identifyDrivers.delete(j.id)
			this.resumeViews.delete(j.id)
		}
	}

	private async lifecycle(
		id: string,
		e: Parameters<JobDriver["dispatch"]>[0],
	): Promise<ScanJob> {
		const record = this.requireJob(id)
		// WG11 req 1.6: cancelling an ended job changes nothing, so it skips arbitration and masks.
		if (e.type === "cancel" && isTerminal(record.state)) {
			this.requireDriver(id)
			return this.toDto(record)
		}
		if (e.type === "resume" && record.spec.mode === "sweep")
			e.current = this.operatorGuard(record.spec.sourceId)
		try {
			await this.requireDriver(id).dispatch(e)
		} finally {
			// A release scheduled its own round. Join only after the driver has settled.
			await this.arbitrations.get(record.spec.sourceId)
		}
		this.updateMasks(record.spec.sourceId)
		return this.toDto(record)
	}

	private arbitrationFailed(sourceId: string, err: unknown): void {
		this.leaseRefusals.set(
			sourceId,
			leaseRefusal("arbitration", err, Date.now()),
		)
		this.log.warn({ err, sourceId }, "Lease arbitration failed")
	}

	/** Runs arbitrateLeases on the source's serialised chain; never rejects. */
	private arbitrate(sourceId: string, outgoing?: string): Promise<void> {
		return this.onArbitrationChain(sourceId, async () => {
			try {
				await this.arbitrateLeases(sourceId)
			} finally {
				if (!this.arbiter.holder(sourceId)) this.releaseWaiters(sourceId)
				if (outgoing && this.arbiter.holder(sourceId)?.jobId !== outgoing)
					await this.deps.decoders.releaseSource(sourceId, outgoing)
			}
		}).catch((err: unknown) => this.arbitrationFailed(sourceId, err))
	}

	/** Runs `fn` on the source's serialised arbitration chain; its result or error goes to the caller only. */
	private onArbitrationChain<T>(
		sourceId: string,
		fn: () => Promise<T>,
	): Promise<T> {
		const run = (this.arbitrations.get(sourceId) ?? Promise.resolve()).then(fn)
		this.arbitrations.set(
			sourceId,
			run.then(
				() => undefined,
				() => undefined,
			),
		)
		return run
	}

	/**
	 * Like arbitrate, from a callback; coalesced while one is queued for the source. An unfiltered
	 * request widens a queued filtered one (R3).
	 */
	private queueArbitration(
		sourceId: string,
		eligible?: (r: JobRecord) => boolean,
	): void {
		if (!this.started) return
		if (this.arbitrationQueued.has(sourceId)) {
			if (!eligible) this.arbitrationQueued.set(sourceId, null)
			return
		}
		this.arbitrationQueued.set(sourceId, eligible ?? null)
		void this.onArbitrationChain(sourceId, () => {
			const filter = this.arbitrationQueued.get(sourceId) ?? null
			this.arbitrationQueued.delete(sourceId)
			return this.arbitrateLeases(sourceId, filter ?? undefined)
		}).catch((err: unknown) => this.arbitrationFailed(sourceId, err))
	}

	/**
	 * Explicit resume of a preempted sweep: on the arbitration chain, at once (no idle
	 * wait; the resume is the consent). It gets the lease only when no job holds it and it is the
	 * best waiter (`chooseLeaseHolder`, P16); otherwise 409 with its state unchanged.
	 */
	private async resumePreempted(
		record: JobRecord,
		takeover: boolean,
	): Promise<ScanJob> {
		const { sourceId } = record.spec
		const current = this.operatorGuard(sourceId)
		await this.onArbitrationChain(sourceId, async () => {
			await Promise.all(this.driversOn(sourceId).map(d => d.idle()))
			if (isPreempted(record)) {
				const holder = this.arbiter.holder(sourceId)
				if (holder)
					throw new ScannerApiError(
						`Lease held by scanner job ${holder.jobId}; stop that job or wait for it to end, then resume. This job stays paused with its progress.`,
						"SCANNER_SOURCE_BUSY",
						409,
						{ reason: "held", holderJobId: holder.jobId },
					)
				const best = chooseLeaseHolder(
					this.candidates(
						sourceId,
						j => j === record || !this.refusedPlans.has(j.plan),
					),
				)
				if (best !== record.id)
					throw new ScannerApiError(
						`Scanner job ${best} waits for the lease with a better claim; stop it or wait for it, then resume. This job stays paused with its progress.`,
						"SCANNER_SOURCE_BUSY",
						409,
						{ reason: "held", waiter: best },
					)
			}
			await this.requireDriver(record.id).dispatch({
				type: "resume",
				takeover,
				current,
			})
		})
		this.updateMasks(sourceId)
		return this.toDto(record)
	}

	private operatorGuard(sourceId: string): () => boolean {
		const generation = this.arbiter.operatorGeneration(sourceId)
		return () =>
			this.started && generation === this.arbiter.operatorGeneration(sourceId)
	}

	private candidates(sourceId: string, eligible?: (r: JobRecord) => boolean) {
		return [...this.jobs.values()]
			.filter(
				j =>
					j.spec.sourceId === sourceId &&
					j.spec.mode === "sweep" &&
					isPreempted(j) &&
					j.plan.hops.length > 0 &&
					(eligible?.(j) ?? true),
			)
			.map(j => ({
				jobId: j.id,
				priority: j.spec.priority,
				createdAt: j.createdAt,
			}))
	}

	private canHandBack(
		record: JobRecord,
		generation = this.arbiter.operatorGeneration(record.spec.sourceId),
	): boolean {
		return this.displaced.get(record) === generation
	}

	/**
	 * P16: hand a free lease to the best runnable job that lost it to another job. Waits for the
	 * source's jobs to apply what is already queued (a preempted-job dispatch may still be pending).
	 * The idle tick supplies its own filter. Immediate hand-back requires an uninterrupted wait.
	 */
	private async arbitrateLeases(
		sourceId: string,
		eligible?: (r: JobRecord) => boolean,
	): Promise<void> {
		if (!this.started) return
		await Promise.all(this.driversOn(sourceId).map(d => d.idle()))
		if (this.arbiter.holder(sourceId)) return
		// No data: a job handed the lease now would run with nothing to hop on. A narrowed run comes back
		// on the next tick; any other is owed to the next source-up.
		if (!this.arbiter.isConnected(sourceId)) {
			if (!eligible) this.handBackOwed.add(sourceId)
			return
		}
		const current = this.operatorGuard(sourceId)
		// A retry may have come due while the outgoing sweep held the tuner.
		if (!eligible)
			for (const d of this.driversOn(sourceId))
				this.retryRefusedPlan(d, "hand-back")
		const ready = (j: JobRecord) =>
			j.state === "paused" &&
			j.reason === "preempted-job" &&
			j.plan.hops.length > 0 &&
			!this.refusedPlans.has(j.plan) &&
			(eligible ? eligible(j) : this.canHandBack(j))
		// Freeze membership, not eligibility. A changed plan or failed decoder hold
		// gets one more attempt, except on the idle tick, which comes back by itself.
		// Neither can restart the round.
		let waiting = this.candidates(sourceId, ready)
		while (current() && !this.arbiter.holder(sourceId)) {
			const best = chooseLeaseHolder(waiting)
			if (!best) break
			waiting = waiting.filter(c => c.jobId !== best)
			const record = this.jobs.get(best)
			if (!record) continue
			for (
				let attempt = 0;
				attempt < (eligible ? 1 : 2) && current() && ready(record);
				attempt++
			) {
				const plan = record.plan
				try {
					await this.requireDriver(best).dispatch({
						type: "preemptor-idle",
						current: () =>
							current() && !this.arbiter.holder(sourceId) && ready(record),
						impactGrew: impactGrew(
							this.arbiter.impact(sourceId, record.spec, record.id),
							record.consentedImpact,
						),
					})
					break
				} catch (err) {
					if (
						err instanceof ScannerApiError &&
						err.code === "SCANNER_SOURCE_DOWN"
					) {
						// Payload can return between refusal and this catch.
						if (!eligible) {
							if (this.arbiter.isConnected(sourceId))
								this.queueArbitration(sourceId)
							else this.handBackOwed.add(sourceId)
						}
						return
					}
					this.leaseRefusals.set(
						sourceId,
						leaseRefusal("hand-back", err, Date.now()),
					)
					this.log.warn({ err, jobId: best }, "Lease hand-back refused")
					const holdFailed =
						err instanceof WaveKitError && err.code === "SCANNER_HOLD_FAILED"
					if (
						this.arbiter.holder(sourceId) ||
						(!holdFailed && plan === record.plan)
					)
						break
				}
			}
		}
		this.updateMasks(sourceId)
	}

	/**
	 * § 10.3 auto-resume for jobs waiting on another job's lease: when the lease is free after an
	 * operator or relay write, the best `preempted-job` waiter whose `resume.autoAfterIdleMs` has
	 * elapsed since the operator's last command gets it.
	 */
	private resumeIdleWaiters(now: number): void {
		const sources = new Set(
			[...this.jobs.values()]
				.filter(
					j =>
						j.spec.mode === "sweep" &&
						j.state === "paused" &&
						j.reason === "preempted-job",
				)
				.map(j => j.spec.sourceId),
		)
		for (const sourceId of sources) {
			if (this.arbiter.holder(sourceId)) continue
			const idleSince = this.arbiter.operatorIdleSince(sourceId)
			if (idleSince === null) continue
			const current = this.operatorGuard(sourceId)
			const ready = (r: JobRecord): boolean =>
				current() &&
				r.plan.hops.length > 0 &&
				!this.refusedPlans.has(r.plan) &&
				r.spec.resume.autoAfterIdleMs !== null &&
				now - idleSince >= r.spec.resume.autoAfterIdleMs
			const any = [...this.jobs.values()].some(
				j =>
					j.spec.sourceId === sourceId &&
					j.state === "paused" &&
					j.reason === "preempted-job" &&
					ready(j),
			)
			if (any) this.queueArbitration(sourceId, ready)
		}
	}

	/** Register every saved job, returning only drivers that need a boot transition. */
	private restoreJob(pj: PersistedJob): JobDriver | undefined {
		if (pj.id.startsWith("passive-")) return
		let plan: HopPlan
		let lockoutExclusions: LockoutExclusion[] | undefined
		let decodedElsewhere: DecodedElsewhereRange[] | undefined
		let bandPlanSkips: BandPlanSkipRange[] | undefined
		let failed = false
		const issues: PlanIssue[] = []
		try {
			;({ plan, lockoutExclusions, decodedElsewhere, bandPlanSkips } = planJob(
				pj.spec,
				this.previewContext(),
			))
		} catch (err) {
			const issue = oversizedSweep(err)
			if (issue) {
				if (!isTerminal(pj.state)) issues.push(issue)
			} else {
				this.log.warn(
					{ err, jobId: pj.id },
					"Persisted job no longer plans; marking failed",
				)
				failed = true
			}
			plan = { hops: [], usableHalfSpanHz: 0, dcGuardHz: 0, ppmMarginHz: 0 }
		}
		const record: JobRecord = {
			id: pj.id,
			name: pj.rawSpec.name ?? null,
			passive: false,
			rawSpec: pj.rawSpec,
			spec: pj.spec,
			plan,
			issues,
			impact: null,
			consentedImpact: null,
			...(failed
				? { state: "failed" as const, reason: "invalid" as const }
				: { state: pj.state, ...(pj.reason ? { reason: pj.reason } : {}) }),
			createdAt: Date.parse(pj.createdAt),
			updatedAt: failed ? this.now() : Date.parse(pj.updatedAt),
			...(failed ? { endedAt: this.now() } : {}),
			unrestorable: [],
			counts: { observations: 0, transients: 0 },
			...(lockoutExclusions && !failed ? { lockoutExclusions } : {}),
			...(decodedElsewhere && !failed ? { decodedElsewhere } : {}),
			...(bandPlanSkips && !failed ? { bandPlanSkips } : {}),
		}
		if (issues.length) {
			record.state = "paused"
			record.reason = "resume-blocked"
		}
		const driver = this.createDriver(record)
		this.jobs.set(record.id, record)
		this.drivers.set(record.id, driver)
		if (isTerminal(record.state)) return
		// An explicit Stay-here choice survives restart, even with onBoot enabled, as does a sweep
		// held after a plain resume (it hops again only on the operator's resume) and a blocked one
		// (its consent gate stays: core-restart has none, and an onBoot resume would pass it unasked).
		if (
			record.state === "paused" &&
			(record.reason === "operator" ||
				record.reason === "resumed-without-retune" ||
				record.reason === "resume-blocked")
		)
			return
		return driver
	}

	private async bootJob(driver: JobDriver): Promise<void> {
		const { record } = driver
		await driver
			.dispatch({ type: "boot" })
			.catch((err: unknown) =>
				this.log.warn({ err, jobId: record.id }, "Boot transition failed"),
			)
		if (record.spec.resume.onBoot && this.settings().enabled) {
			const list = this.bootResume.get(record.spec.sourceId) ?? []
			list.push(record.id)
			this.bootResume.set(record.spec.sourceId, list)
		}
	}

	private async ensurePassiveJobs(only?: string): Promise<void> {
		const s = this.settings()
		for (const cfg of this.deps.sourceConfigs) {
			// Finding 5: never (re)start a passive job once stop() began.
			if (!this.started) return
			if (only !== undefined && cfg.id !== only) continue
			const id = `passive-${cfg.id}`
			const caps = this.deps.sources.getCaps(cfg.id) ?? cfg.caps
			const eligible =
				s.enabled &&
				s.passive.enabled &&
				this.effective.passiveBySource[cfg.id] === true &&
				isScannerIqFormat(caps) &&
				// Finding 6: a permanently removed source (M1) until it connects again.
				this.spectrum.eligibleSources().includes(cfg.id) &&
				!this.passiveDisabled.has(cfg.id)
			let existing = this.jobs.get(id)
			if (existing && isTerminal(existing.state)) {
				// An ended passive job (e.g. its source was removed) is rebuilt once the source is eligible again.
				this.jobs.delete(id)
				this.hits.delete(id)
				this.drivers.delete(id)
				existing = undefined
			}
			if (!eligible && existing) {
				if (!isTerminal(existing.state))
					await this.requireDriver(id)
						.dispatch({ type: "cancel" })
						.catch((err: unknown) =>
							this.log.warn(
								{ err, jobId: id },
								"Cancelling a passive job failed",
							),
						)
				this.jobs.delete(id)
				this.hits.delete(id)
				this.drivers.delete(id)
				continue
			}
			if (!eligible || existing) continue
			// WG10 req 4.2: without caps (boot, ahead of `connected`) the engine cannot start; the
			// `connected` event rebuilds the job.
			if (this.deps.sources.getCaps(cfg.id) === undefined) {
				this.log.debug(
					{ sourceId: cfg.id },
					"Passive job skipped until the source has caps",
				)
				continue
			}
			const rawSpec: ScanJobSpec = {
				name: `Passive ${cfg.id}`,
				sourceId: cfg.id,
				mode: "in-window",
				protocols: [],
				priority: 0,
				resume: { onBoot: true },
			}
			const preview = this.preview(rawSpec)
			if (preview.issues.some(i => i.severity === "error")) {
				this.log.info(
					{ sourceId: cfg.id, issues: preview.issues },
					"Passive job not created",
				)
				continue
			}
			const now = this.now()
			const record: JobRecord = {
				id,
				name: rawSpec.name ?? null,
				passive: true,
				rawSpec,
				spec: preview.spec,
				plan: preview.plan,
				issues: preview.issues,
				impact: null,
				consentedImpact: null,
				state: "pending",
				createdAt: now,
				updatedAt: now,
				unrestorable: [],
				counts: { observations: 0, transients: 0 },
			}
			const driver = this.createDriver(record)
			this.jobs.set(id, record)
			this.drivers.set(id, driver)
			this.hits.delete(id)
			try {
				await driver.start()
				this.passiveStartFailures.delete(cfg.id)
			} catch (err) {
				// The start rolled back (no lease, hold or engine kept). Drop the job so the next
				// connected / caps-changed / source-up rebuilds it (boot-time caps are often absent).
				this.passiveStartFailures.set(cfg.id, {
					code: safeReasonCode(err),
					at: new Date().toISOString(),
				})
				this.log.warn(
					{ err, sourceId: cfg.id },
					"Passive job failed to start; retrying when the source changes",
				)
				this.jobs.delete(id)
				this.hits.delete(id)
				this.drivers.delete(id)
				await driver.dispose()
			}
		}
	}

	private applyOverrides(overrides: RuntimeSettingsOverrides): void {
		this.overrides = overrides
		this.effective = mergeScannerSettings({
			config: this.deps.settings,
			sources: this.deps.sourceConfigs,
			overrides: this.overrides,
		})
		this.invalidateChannelAdmission()
		// Runtime storage settings reach the stores (§ 12.1 PATCH settings).
		const s = this.effective.settings
		const evictionPaused = this.persistence.retentionPaused
		const { maxDiscoveries } = s.storage
		this.store.setLimits({ maxDiscoveries, evictionPaused })
		const caps = storageCaps(s)
		// Keep the free-space check, orphan cleanup and fixed operation count.
		if (evictionPaused)
			caps.maxAgeDays = caps.maxEvidenceMb = caps.maxRecordingsMb = Infinity
		this.evidence.setCaps(caps)
	}

	private previewContext(): PreviewContext {
		const tuner = this.deps.tuner
		return {
			sources: this.deps.sourceConfigs.map(cfg => {
				const caps = this.deps.sources.getCaps(cfg.id) ?? cfg.caps
				const state = tuner.getState(cfg.id)
				return {
					id: cfg.id,
					kind: caps.kind,
					format: caps.format,
					sampleRateHz: caps.sampleRate,
					centreHz: caps.centerFreq ?? null,
					controllable:
						this.deps.sources.isRtlTcpSource(cfg.id) && state !== undefined,
					controlMode: state?.controlMode ?? null,
					role: sourceScannerConfig(cfg).role,
					link: linkOf(cfg),
				}
			}),
			channelizerAvailable: false,
			usableFraction: USABLE_FRACTION,
			settings: this.settings(),
			measured: {
				settleMs: { local: null, network: null },
				probeStartMs: null,
				markerSupported: Object.fromEntries(
					this.spectrum
						.sourceIds()
						.map(id => [id, this.spectrum.engine(id)?.markerSupported ?? null]),
				),
			},
			impactFor: (sourceId, spec) => this.arbiter.impact(sourceId, spec),
			region: this.deps.region,
			bandplans:
				this.deps.bandplans?.() ?? builtinBandplansFor(this.deps.region),
			tunerRange: () => ({ startHz: 24_000_000, endHz: 1_766_000_000 }),
			lockouts: sourceId => this.store.lockouts(sourceId),
			// The seed the job's scheduler starts with, so the preview's revisits match the sweep's.
			activitySeed: sourceId => {
				const seed = this.spectrum.activitySeed(sourceId)
				return (hop: Hop) => seed(hop.covered)
			},
			...(this.deps.decoderCoverage
				? { decoderCoverage: this.deps.decoderCoverage }
				: {}),
			...(this.deps.bandPlanSkips
				? { bandPlanSkips: this.bandPlanSkipsRead }
				: {}),
		}
	}

	/** WG7 req 6.6: a throwing band-plan view counts as none (fail closed: nothing skipped). */
	private readonly bandPlanSkipsRead = (): readonly BandPlanSkipSource[] => {
		try {
			return this.deps.bandPlanSkips?.() ?? []
		} catch (err) {
			this.log.warn(
				{ errName: err instanceof Error ? err.name : typeof err },
				"Band-plan skip view failed; planning without band-plan skips",
			)
			return []
		}
	}

	private rejectErrors(issues: PlanIssue[]): void {
		const errors = issues.filter(i => i.severity === "error")
		if (errors.length === 0) return
		const busy = errors.find(i => i.code === "source-busy")
		if (busy)
			throw new ScannerApiError(busy.message, "SCANNER_SOURCE_BUSY", 409, {
				reason: "relay",
				issues,
			})
		const control = errors.find(i => i.code === "no-tuner-control")
		if (control)
			throw new ScannerApiError(
				control.message,
				"SCANNER_NO_TUNER_CONTROL",
				409,
				{ issues },
			)
		throw new ScannerApiError(
			"The job spec has errors",
			"SCANNER_PLAN_INVALID",
			400,
			{ issues },
		)
	}

	private impactNonEmpty(i: Impact): boolean {
		return (
			i.liveAudioClients > 0 ||
			i.digitalVoiceListeners > 0 ||
			i.runningDecoders.length > 0 ||
			i.pinnedDecoders.length > 0 ||
			i.scannerJobs.length > 0 ||
			i.unrestorable.length > 0
		)
	}

	private requireJob(id: string): JobRecord {
		const r = this.jobs.get(id)
		if (!r)
			throw new ScannerApiError(
				`Job ${id} not found`,
				"SCANNER_JOB_NOT_FOUND",
				404,
			)
		return r
	}

	private requireDriver(id: string): JobDriver {
		const d = this.drivers.get(id)
		if (!d)
			throw new ScannerApiError(
				`Job ${id} not found`,
				"SCANNER_JOB_NOT_FOUND",
				404,
			)
		return d
	}

	private driversOn(sourceId: string): JobDriver[] {
		return [...this.drivers.values()].filter(
			d => d.record.spec.sourceId === sourceId,
		)
	}

	private allDiscoveries(filter: DiscoveryFilter): Discovery[] {
		const out: Discovery[] = []
		let cursor: string | null = null
		do {
			const page = this.store.list({
				...filter,
				includeReceiverSpurs: true,
				limit: 500,
				cursor,
			})
			out.push(...page.items)
			cursor = page.nextCursor
		} while (cursor)
		return out
	}

	private readonly resumeActivities = new Map<string, ResumeActivity>()
	private readonly resumeViews = new Map<
		string,
		ResumeStatus & Pick<ScanJob, "preemptedBy">
	>()
	private operatorActivityOff: (() => void) | undefined

	private resumeStatus(record: JobRecord, prospective = false): ResumeStatus {
		const sourceId = record.spec.sourceId
		let operator: ReturnType<OperatorActivityPort["current"]> = {
			audio: false,
			recording: false,
		}
		try {
			operator = this.deps.operatorActivity?.current() ?? operator
		} catch {
			operator = { audio: false, recording: true }
		}
		if (
			operator.sourceId !== undefined &&
			operator.sourceId !== null &&
			operator.sourceId !== sourceId
		)
			operator = { audio: false, recording: false }
		let identify = false
		for (const driver of this.identifyDrivers.values()) {
			if (driver.record.spec.sourceId === sourceId && driver.hasActiveTrials()) {
				identify = true
				break
			}
		}
		let activity = this.resumeActivities.get(sourceId)
		if (!activity) {
			activity = new ResumeActivity()
			this.resumeActivities.set(sourceId, activity)
		}
		const status = activity.status(
			{ ...operator, identify },
			this.arbiter.operatorIdleSince(sourceId),
			record.spec.resume.autoAfterIdleMs ?? 0,
			this.now(),
		)
		return prospective ||
			(record.state === "paused" &&
				(record.reason === "preempted-operator" ||
					record.reason === "preempted-relay") &&
				record.spec.resume.autoAfterIdleMs !== null &&
				this.arbiter.isConnected(sourceId))
			? status
			: { resumeAt: null, resumeHeldBy: null }
	}

	private autoResumeReady(record: JobRecord): boolean {
		if (this.refusedPlans.has(record.plan)) return false
		// External control remains an arbiter refusal, rather than a new activity hold.
		if (this.arbiter.operatorIdleSince(record.spec.sourceId) === null)
			return true
		const status = this.resumeStatus(record, true)
		return (
			status.resumeHeldBy === null &&
			(record.spec.resume.autoAfterIdleMs === null ||
				(status.resumeAt !== null && this.now() >= Date.parse(status.resumeAt)))
		)
	}

	private toDto(record: JobRecord): ScanJob {
		const driver = this.drivers.get(record.id)
		return {
			id: record.id,
			...this.resumeStatus(record),
			name: record.name,
			state: record.state,
			...(record.reason ? { reason: record.reason } : {}),
			...this.preemptedByOf(record),
			passive: record.passive,
			spec: record.spec,
			plan: record.plan,
			issues: record.issues,
			impact: record.impact,
			unrestorable: record.unrestorable,
			...(record.lockoutExclusions
				? { lockoutExclusions: record.lockoutExclusions }
				: {}),
			...(record.decodedElsewhere
				? { decodedElsewhere: record.decodedElsewhere }
				: {}),
			...(record.bandPlanSkips ? { bandPlanSkips: record.bandPlanSkips } : {}),
			consentedImpact: record.consentedImpact ?? null,
			progress: driver
				? { ...driver.progress(), hitStats: this.hitStatsOf(record.id) }
				: {
						sweepIndex: 0,
						hopIndex: 0,
						hopCount: 0,
						sweepPeriodMs: null,
						coverage: 0,
						holdingOn: null,
						settleMode: null,
						probes: [],
						counts: {
							observations: 0,
							transients: 0,
							discoveries: {
								activity: 0,
								candidate: 0,
								classified: 0,
								decoded: 0,
							},
						},
					},
			createdAt: new Date(record.createdAt).toISOString(),
			updatedAt: new Date(record.updatedAt).toISOString(),
			...(record.startedAt !== undefined
				? { startedAt: new Date(record.startedAt).toISOString() }
				: {}),
			...(record.endedAt !== undefined
				? { endedAt: new Date(record.endedAt).toISOString() }
				: {}),
			...(driver instanceof IdentifyRunner ? { identify: driver.view() } : {}),
		}
	}

	/** Why the cost guard holds `sourceId`'s passive scanning off; null when it does not. Read only. */
	passiveHoldReason(sourceId: string): ScannerPassiveReason | null {
		const reason = this.passiveDisabled.get(sourceId)
		if (reason === undefined) return null
		if (reason === MEASURING_REASON) return "measuring-baseline"
		if (reason.startsWith("passive-cpu")) return "passive-cost"
		if (reason.startsWith("engine-cpu")) return "engine-cost"
		return "unknown"
	}

	private hitStatsOf(jobId: string): ScanJobHitStats {
		return this.hits.get(jobId)?.stats() ?? emptyHitStats()
	}

	private preemptedByOf(record: JobRecord): Pick<ScanJob, "preemptedBy"> {
		return preemptedByFor(
			record,
			this.arbiter.holder(record.spec.sourceId)?.jobId,
			id => this.jobs.get(id)?.name,
		)
	}

	/** A deleted (or replaced) job emits nothing more (S1-B final review, finding 4). */
	private emitJob(record: JobRecord): void {
		if (this.jobs.get(record.id) !== record) return
		const dto = this.toDto(record)
		this.resumeViews.set(record.id, {
			resumeAt: dto.resumeAt,
			resumeHeldBy: dto.resumeHeldBy,
			...(dto.preemptedBy ? { preemptedBy: { ...dto.preemptedBy } } : {}),
		})
		this.emit("job", dto)
	}

	private emitProgressFor(record: JobRecord | null): void {
		const records = record
			? [record]
			: [...this.jobs.values()].filter(r => !isTerminal(r.state))
		for (const r of records) {
			const p = this.drivers.get(r.id)?.progress(false)
			if (!p) continue
			const stats = this.hitStatsOf(r.id)
			const hop = r.plan.hops[p.hopIndex]
			const data: ScannerProgressEventData = {
				jobId: r.id,
				state: r.state,
				sweepIndex: p.sweepIndex,
				hopIndex: p.hopIndex,
				hopCount: p.hopCount,
				centerHz:
					hop?.centreHz ??
					this.spectrum.engine(r.spec.sourceId)?.currentEpoch().centreHz ??
					0,
				...(p.holdingOn ? { holdingOn: p.holdingOn } : {}),
				coverage: p.coverage,
				probes: p.probes.length,
				hits: stats.hits,
				newDiscoveries: stats.newDiscoveries,
				...(p.phase !== undefined ? { phase: p.phase } : {}),
				...(p.parked !== undefined ? { parked: p.parked } : {}),
				...(p.holding !== undefined ? { holding: p.holding } : {}),
				...(p.trial !== undefined ? { trial: p.trial } : {}),
				...(p.replayQueueDepth !== undefined
					? { replayQueueDepth: p.replayQueueDepth }
					: {}),
			}
			this.emit("progress", data)
		}
	}

	private engineStatus(
		cfg: SourceConfig,
		spectrumStatus: SpectrumSourceStatus | undefined,
	): ScannerEngineStatus {
		const s = this.settings()
		const engine = this.spectrum.engine(cfg.id)
		const pc = engine?.config() ?? null
		const stats = engine?.stats() ?? null
		const link = linkOf(cfg)
		const frequencyError = this.frequencyErrors.get(cfg.id)
		const disabledReason = this.passiveDisabled.get(cfg.id)
		const reasonCode = this.passiveHoldReason(cfg.id)
		const disabledAt = this.passiveGuard.status(cfg.id).disabledAt
		const error = spectrumStatus?.lastError
		const overloadHint = this.overloadHints.update(cfg.id, {
			stats,
			sampleRateHz: pc?.sampleRateHz ?? null,
			hopSamples: pc ? pc.fftSize * (1 - (pc.overlap ?? 0)) : null,
			...this.knownGain(cfg.id),
		})
		const startFailure = this.passiveStartFailures.get(cfg.id)
		const leaseRefused = this.leaseRefusals.get(cfg.id)
		return {
			sourceId: cfg.id,
			state: engine
				? engine.isRunning
					? "running"
					: "stopped"
				: error
					? "error"
					: "idle",
			rbwHz: pc ? pc.sampleRateHz / pc.fftSize : null,
			fftSize: pc?.fftSize ?? null,
			kByRange: (stats?.kByRange ?? []).map(k => ({
				startHz: k.range.startHz,
				endHz: k.range.endHz,
				k: k.k,
				faPerMhzMin: k.faPerMhzMin,
			})),
			floorDbfs: stats?.floorDbfs ?? null,
			floorOccupied: spectrumStatus?.floorOccupied ?? false,
			// The latest block, not the pipeline's cumulative count (Task 37a review finding 2).
			overload: this.lastSummaries.get(cfg.id)?.overload ?? false,
			settleMode: engine?.currentEpoch().settleMode ?? null,
			settleMs: s.sweep.settleMs[link],
			settleMeasured: false,
			markerSupported: engine?.markerSupported ?? null,
			stuckTestMode: stats?.stuckTestMode ?? false,
			staleAfterSettle: stats?.staleAfterSettle ?? 0,
			blankedFrames: stats?.blankedFrames ?? 0,
			broadbandRfi: stats?.broadbandRfi ?? null,
			passive: {
				enabled: this.jobs.has(`passive-${cfg.id}`),
				...(disabledReason ? { disabledReason } : {}),
				...(reasonCode !== null ? { reasonCode } : {}),
				...(disabledAt !== null
					? { disabledAt: new Date(disabledAt).toISOString() }
					: {}),
			},
			frequencyError: frequencyError
				? {
						hz: frequencyError.hz,
						ppm: frequencyError.ppm,
						discoveries: frequencyError.n,
					}
				: null,
			...(error ? { lastError: error } : {}),
			...(overloadHint ? { overloadHint } : {}),
			...(startFailure ? { lastPassiveStartFailure: startFailure } : {}),
			...(leaseRefused ? { lastLeaseRefusal: leaseRefused } : {}),
		}
	}

	/** R3: the tuner's gain mode and gain, null where unknown or the read throws. */
	private knownGain(sourceId: string): {
		gainMode: "manual" | "agc" | null
		gain: number | null
	} {
		try {
			const state = this.deps.tuner.getState(sourceId)
			if (!state) return { gainMode: null, gain: null }
			const unknown = state.unknownFields ?? []
			return {
				gainMode: unknown.includes("gainMode") ? null : state.gainMode,
				gain: unknown.includes("gain") ? null : state.gain,
			}
		} catch {
			return { gainMode: null, gain: null }
		}
	}

	private emitStatus(force: boolean): void {
		const status = this.status()
		const json = JSON.stringify(status)
		if (!force && json === this.lastStatusJson) return
		this.lastStatusJson = json
		this.emit("status", status)
	}

	// === persistence and cadence ===

	private readonly onStoreMutation = (
		entry: Parameters<ScannerPersistence["append"]>[0],
		receipt?: EditReceipt,
	): void => {
		this.dirty = true
		if (!this.stateLoaded || this.ownershipLost()) return
		// Recording operations (at most 16 in flight) are reserved: never refused by the byte cap.
		const recording = this.recordingAppends.has(entry)
		const appended = this.persistence.append(
			entry,
			recording ? { reserved: true } : {},
		)
		receipt?.appends.push(appended)
		if (recording) this.recordingAppends.set(entry, appended)
		void appended.catch((err: unknown) => {
			// Persistence logs a refusal episode once and a failed batch once; a snapshot carries
			// the mutation, so request it now rather than warn per line.
			if (
				err instanceof WaveKitError &&
				(err.code === SCANNER_JOURNAL_BACKLOG_CODE ||
					err.code === "SCANNER_PERSIST_FAILED")
			) {
				this.requestSnapshot()
				return
			}
			this.log.warn({ err }, "Journal append failed")
		})
		// The last safe number belongs to this edit. Refuse the next one before it
		// changes the store or removes evidence, even while this append is pending.
		if (this.persistence.journalExhausted) {
			this.stateIssue = "state-unreadable"
			this.configLoaded = false
			this.stateLoaded = false
			this.store.off("evicted", this.onStoreEvicted)
			this.sealAdmission()
		}
		// The store publishes detached observations with their accepted evidence.
		if (entry.op === "evidence" && this.unnamedParts.size) {
			const { observations } = entry.payload as StoreMutation
			for (const o of observations) this.nameDecodedParts(o)
		}
	}

	private async acknowledgeRecordingMutation(
		mutate: (
			beforeEmit: (entry: Parameters<ScannerPersistence["append"]>[0]) => void,
		) => void,
	): Promise<void> {
		if (!this.stateLoaded || !this.recordingRecoveryHealthy)
			throw this.recordingEvidenceUnavailable()
		let registered: Parameters<ScannerPersistence["append"]>[0] | null = null
		try {
			mutate(entry => {
				if (registered !== null || this.recordingAppends.size >= 16)
					throw this.recordingEvidenceUnavailable()
				registered = entry
				this.recordingAppends.set(entry, null)
			})
			const appended =
				registered === null ? null : this.recordingAppends.get(registered)
			if (!appended) throw this.recordingEvidenceUnavailable()
			await appended
		} finally {
			if (registered !== null) this.recordingAppends.delete(registered)
		}
	}

	/** Fail closed: a throwing port refuses. Fixed text; the id is not echoed. */
	private refuseIfHoldsKept(id: string): void {
		const port = this.deps.recordingProtection
		if (!port) return
		// WG10 req 1.5: any merge alias holding a kept key counts (fail closed).
		const holds = holdsKeptWithAliases(port, a => this.store.aliasesOf(a), id)
		if (holds)
			throw new ScannerApiError(
				"Discovery holds kept recordings",
				SCANNER_DISCOVERY_HOLDS_KEPT_CODE,
				409,
			)
	}

	private recordingCleanupPending(): ScannerApiError {
		return new ScannerApiError(
			"Scanner evidence cleanup is pending",
			"SCANNER_EVIDENCE_CLEANUP_PENDING",
			503,
		)
	}

	private recordingEvidenceUnavailable(): ScannerApiError {
		return new ScannerApiError(
			"Scanner recording evidence is unavailable",
			"SCANNER_EVIDENCE_UNAVAILABLE",
			503,
		)
	}

	/** WG10 req 1.6: as `maintenance` does for pruned ids (kept holders are never evicted). */
	private readonly onStoreEvicted = (evicted: Discovery[]): void => {
		for (const discovery of evicted) {
			this.lastConfirm.delete(discovery.id)
			this.knownProtocols.forget(discovery.id)
			this.trialMemory.forget(discovery.id)
			this.decodeTimes.delete(discovery.id)
			// the store stamped each copy with the revision of its removal
			this.emitDiscovery({ change: "deleted", discovery })
		}
		this.dirty = true
		this.track(
			(async () => {
				let failed = 0
				for (const discovery of evicted)
					await this.evidence.removeDiscovery(discovery.id).catch(() => {
						failed++
					})
				if (failed > 0)
					this.log.warn({ failed }, "Removing evicted evidence failed")
			})(),
			"Removing evicted evidence failed",
		)
	}

	private readonly onStoreChange = (
		id: string,
		change: StoreChange,
		mergedIds?: readonly string[],
	): void => {
		// WG11 req 1.7: a deleted discovery drops its known-protocol miss count. A merge reports
		// the merged-away discovery as `deleted` and the survivor (which keeps its count) as `merged`.
		if (change === "deleted") {
			this.knownProtocols.forget(id)
			this.trialMemory.forget(id)
			this.decodeTimes.delete(id)
		}
		// WG2: eviction and age pruning never remove a lockout, and operator deletion
		// replans itself; a merge can move one (the survivor inherits `lockout`), so only a
		// locked survivor schedules a replan (no-op when no job's lockout list changes).
		if (change === "merged" && this.store.get(id)?.operator?.lockout === true)
			this.scheduleLockoutReplan()
		const absorbed = mergedIds === undefined ? undefined : [...mergedIds]
		if (this.ingestChanges) {
			this.ingestChanges.push([id, change, absorbed])
			return
		}
		this.emitDiscoveryChange(id, change, [], absorbed)
	}

	private emitDiscoveryChange(
		id: string,
		change: StoreChange,
		jobHits: ScanJobHit[],
		mergedIds?: readonly string[],
	): void {
		if (change === "transient") return
		const discovery = this.store.get(id)
		if (!discovery) return
		this.emitDiscovery({
			change,
			discovery,
			...(jobHits.length > 0 ? { jobHits } : {}),
			...(change === "merged" && mergedIds !== undefined
				? { mergedIds: [...mergedIds] }
				: {}),
		})
	}

	/**
	 * Band inspection UX req 3.3: every `discovery` event carries the store's epoch and the
	 * revision of its change: `revision` when given (a removal), else the record's own.
	 */
	private stampDiscoveryEvent(
		data: ScannerDiscoveryEventData,
		revision?: number,
	): ScannerDiscoveryEventData {
		return {
			...data,
			revision:
				revision ?? data.discovery.revision ?? this.store.currentRevision(),
			storeEpoch: this.store.storeEpoch,
		}
	}

	private emitDiscovery(
		data: ScannerDiscoveryEventData,
		revision?: number,
	): void {
		this.noteRealRange(data)
		this.emit("discovery", this.stampDiscoveryEvent(data, revision))
	}

	/** Never rejects (a failed write is logged). */
	private async persistJobs(): Promise<void> {
		if (!this.persistence.jobsWritable()) return
		if (!this.configLoaded || this.ownershipLost()) return
		// Identify jobs are never persisted: a 15 s question does not survive a restart (§ 10.8).
		const persisted = [...this.jobs.values()].filter(
			r => !r.passive && r.spec.kind !== "identify",
		)
		const jobs: PersistedJob[] = persisted.map(r => {
			const lease = this.persistedLeases.get(r.spec.sourceId)
			return {
				id: r.id,
				spec: r.spec,
				rawSpec: r.rawSpec,
				state: r.state,
				...(r.reason ? { reason: r.reason } : {}),
				createdAt: new Date(r.createdAt).toISOString(),
				updatedAt: new Date(r.updatedAt).toISOString(),
				...(lease && lease.jobId === r.id ? { lease } : {}),
			}
		})
		// Preserve jobs registration never reached, using current lease state as above.
		for (const saved of this.unregisteredJobs) {
			if (this.jobs.has(saved.id)) continue
			const job = { ...saved }
			const lease = this.persistedLeases.get(job.spec.sourceId)
			if (lease?.jobId === job.id) job.lease = lease
			else delete job.lease
			jobs.push(job)
		}
		// H4 (S1-B final review, finding 1): the lease of a deleted job keeps its recovery record.
		const ids = new Set(jobs.map(r => r.id))
		const unattached = [...this.persistedLeases.values()].filter(
			l => !ids.has(l.jobId),
		)
		await this.persistence
			.writeJobs(jobs, unattached)
			.catch((err: unknown) => this.log.warn({ err }, "jobs.json write failed"))
	}

	/** Re-emits a job whose resume hold or preemptor changed while its state did not (SF1 req 4.3). */
	private emitResumeChange(record: JobRecord): void {
		// Always advance the shared source clock, even for jobs with a hidden resume time.
		const status = this.resumeStatus(record)
		const { preemptedBy } = this.preemptedByOf(record)
		const last = this.resumeViews.get(record.id)
		if (
			last &&
			last.resumeAt === status.resumeAt &&
			last.resumeHeldBy === status.resumeHeldBy &&
			last.preemptedBy?.jobId === preemptedBy?.jobId &&
			last.preemptedBy?.name === preemptedBy?.name
		)
			return
		this.emitJob(record)
	}

	private tick(): void {
		this.retryAnalog()
		if (this.consumerLifecycle.admissionSealed) return
		this.channelTaps?.tick()
		const now = this.now()
		for (const d of this.drivers.values()) {
			this.retryRefusedPlan(d, "tick")
			this.emitResumeChange(d.record)
			d.tick(now)
		}
		this.resumeIdleWaiters(now)
		// cpu- and budget-deferred probe requests start once the meter drops, not only when another probe stops
		this.probes.pump()
		this.recent = this.recent.filter(o => {
			const keep = (o.endedAt ?? now) > now - RECENT_KEEP_MS
			// a late replay decode still needs the span to stamp inside it.
			if (!keep && this.deps.iqCapture) this.rememberReplaySpan(o)
			if (!keep) this.ambientObservations.remove(o.observationId)
			return keep
		})
		if (now - this.lastStatusAt >= STATUS_EVERY_MS) {
			this.lastStatusAt = now
			this.emitStatus(false)
			this.emitProgressFor(null)
			this.track(this.checkPassiveCost(now), "Passive cost check failed")
		}
		const snapshotAt = this.snapshotClock()
		if (
			this.dirty &&
			snapshotAt - this.lastSnapshotAt >= this.snapshotInterval()
		)
			this.startSnapshot(snapshotAt)
		if (
			!this.maintenanceInFlight &&
			now - this.lastMaintenanceAt >= MAINTENANCE_EVERY_MS
		) {
			this.lastMaintenanceAt = now
			this.maintenanceInFlight = true
			this.track(
				this.maintenance().finally(() => {
					this.maintenanceInFlight = false
				}),
				"Scanner maintenance failed",
			)
		}
	}

	/**
	 * Single-flight compaction: no second clone + stringify while one is being written. A
	 * failed write leaves the state dirty, so it is retried after 10 s, doubling per consecutive
	 * failure up to 2 h and never sooner than the write-budget floor (5 min for a hole:
	 * `snapshotRetryMs`); one a journal hole
	 * requested stays requested. A successful hole snapshot extends the hole streak
	 * (`holeSnapshotSpacingMs`). One persistence deferred (a main-thread build inside the rest) is
	 * no failure: it stays pending until the rest has passed. A main-thread build is noted for the
	 * duty budget: one built at once ends `ms` after `now`, a worker fallback built later by the
	 * time the write settles. `now` is on `snapshotClock`.
	 */
	private startSnapshot(now: number): void {
		if (!this.stateLoaded || this.snapshotInFlight || this.ownershipLost())
			return
		const requested = this.snapshotRequested
		this.lastSnapshotAt = now
		this.dirty = false
		this.snapshotRequested = false
		this.snapshotInFlight = true
		const before = this.persistence.mainSnapshotBuild().count
		const write = this.persistence.writeSnapshotOf(this.store, {
			deferWithinMainRest: true,
		})
		const built = this.noteMainSnapshotBuild(before, now, true)
		write
			.finally(() => {
				this.noteMainSnapshotBuild(built, this.snapshotClock(), false)
			})
			.then(
				() => {
					this.snapshotFailures = 0
					this.snapshotNeedsMain = false
					if (!requested) return
					this.holeStreak += 1
					this.lastHoleCoveredAt = this.snapshotClock()
				},
				(err: unknown) => {
					// Refused journal lines rely on a later snapshot: retry.
					this.dirty = true
					if (requested) this.snapshotRequested = true
					if (
						err instanceof WaveKitError &&
						err.code === SCANNER_SNAPSHOT_DEFERRED_CODE
					) {
						this.snapshotNeedsMain = true
						return
					}
					this.snapshotFailures += 1
					this.log.warn(
						{ err, failures: this.snapshotFailures },
						"Snapshot write failed",
					)
				},
			)
			.finally(() => {
				this.snapshotInFlight = false
			})
	}

	/** Records a main-thread build made since `count` (ending `ms` after `at` when `addMs`); returns the new count. */
	private noteMainSnapshotBuild(
		count: number,
		at: number,
		addMs: boolean,
	): number {
		const build = this.persistence.mainSnapshotBuild()
		if (build.count !== count) {
			this.mainSnapshotBuildMs = build.ms
			this.mainSnapshotEndAt = addMs ? at + build.ms : at
		}
		return build.count
	}

	/**
	 * A journal hole (refused or failed lines) blocks every append, recording operations
	 * included, until a snapshot covers it: snapshot now instead of at the next journal trigger
	 * or age ceiling, still single-flight and spaced by `snapshotIntervalMs` (1 s; backing off from the
	 * 6th consecutive hole snapshot of an episode, 2 s doubling to 5 min; 10 s doubling after
	 * failed snapshots; and for one the main thread builds no sooner than 9 x the last main-thread
	 * build after it ended, so recurring holes keep main-thread snapshots under 10 % of the
	 * thread); the tick picks a deferred request up. A hole requested 10 min or more after the last
	 * hole snapshot ended starts a new episode.
	 */
	private requestSnapshot(): void {
		this.dirty = true
		const now = this.snapshotClock()
		if (
			!this.snapshotRequested &&
			now - this.lastHoleCoveredAt >= HOLE_STREAK_RESET_MS
		)
			this.holeStreak = 0
		this.snapshotRequested = true
		if (now - this.lastSnapshotAt >= this.snapshotInterval())
			this.startSnapshot(now)
	}

	/**
	 * Compaction cadence (store/snapshot-cadence.ts): the journal covers every mutation between
	 * snapshots, so the store is rewritten once its journal tail passes the trigger, after 24 h of
	 * changes, or at once for a hole; never sooner than the write-budget floor (1.5 GB a day) but
	 * for a hole, and within the main-thread duty budget.
	 */
	private snapshotInterval(): number {
		const cadence = this.persistence.snapshotCadence()
		return snapshotIntervalMs({
			...cadence,
			onWorker: cadence.onWorker && !this.snapshotNeedsMain,
			maxJournalBytes: this.settings().storage.maxJournalMb * 1024 * 1024,
			requested: this.snapshotRequested,
			failures: this.snapshotFailures,
			holeStreak: this.holeStreak,
			mainBuildMs: this.mainSnapshotBuildMs,
			mainBuildEndOffsetMs: this.mainSnapshotEndAt - this.lastSnapshotAt,
		})
	}

	/** Background work stop() awaits (S1-B final review, finding 5). Never rejects. */
	private track(work: Promise<void>, failure: string): void {
		const run: Promise<void> = work
			.catch((err: unknown) => this.log.warn({ err }, failure))
			.finally(() => this.background.delete(run))
		this.background.add(run)
	}

	/**
	 * DQ 10.3: may a fragment be merged away or retired? Only when nothing outside the store holds
	 * evidence for it or for any of its aliases: no evidence folder (PSD/IQ files land before the
	 * store's flags, and a merged-away id's evidence folder is not reachable from its survivor), no
	 * dv or analog recording folder, no burst capture naming it, and no remembered replay trial
	 * (trial memory is forgotten for a deleted or merged-away id, and analog proof is memory-only).
	 * Merging a fragment that carries such evidence would need the evidence folder and the trial
	 * memory moved to the survivor first: future work, so such records are refused for now.
	 * Synchronous; the store asks once per record per pass and at most FRAGMENT_FOLD_CHECK_MAX
	 * (1 024) times, each a few lstatSync calls. A throw keeps the record (the store fails closed).
	 */
	private foldCheck(): (discoveryId: string) => boolean {
		const captured = new Set<string>(this.evidenceInFlight.keys())
		for (const c of this.captures.list())
			if (c.discoveryId !== null) captured.add(c.discoveryId)
		// Burst captures still recording, parked or committing (not yet in the capture index).
		for (const observationId of this.burstInFlight) {
			const id =
				this.findObservation(observationId)?.discoveryId ??
				this.store.discoveryIdOf(observationId)
			if (id) captured.add(id)
		}
		// Only a confirmed ENOENT/ENOTDIR counts as absent: existsSync reports false on EACCES, which
		// would fail open, so any other stat error counts as present (refuse the fold).
		const mayExist = (path: string): boolean => {
			try {
				lstatSync(path)
				return true
			} catch (err: unknown) {
				const code = (err as NodeJS.ErrnoException).code
				return code !== "ENOENT" && code !== "ENOTDIR"
			}
		}
		const holdsEvidence = (id: string): boolean =>
			captured.has(id) ||
			this.trialMemory.view(id).length > 0 ||
			mayExist(join(this.storageDir, "evidence", id)) ||
			mayExist(join(this.storageDir, "recordings", "dv", id)) ||
			mayExist(join(this.storageDir, "recordings", "analog", id))
		return id => {
			for (const x of [id, ...this.store.aliasesOf(id)])
				if (holdsEvidence(x)) return false
			return true
		}
	}

	/**
	 * DQ 10.3: discovery ids with an evidence write in flight (PSD, probe recording link), counted
	 * per id; the fold check refuses them. One entry per concurrent operation's id, released when
	 * the operation settles, so the map holds at most the ids of operations in flight.
	 */
	private readonly evidenceInFlight = new Map<string, number>()
	/**
	 * DQ 10.3: observations whose burst capture the recorder holds (recording, parked or
	 * committing), until it reports `captured` or `discarded`; bounded by the recorder's own caps.
	 */
	private readonly burstInFlight = new Set<string>()

	private holdEvidence(ids: readonly string[]): () => void {
		const held = [...new Set(ids)]
		for (const id of held)
			this.evidenceInFlight.set(id, (this.evidenceInFlight.get(id) ?? 0) + 1)
		let released = false
		return () => {
			if (released) return
			released = true
			for (const id of held) {
				const n = (this.evidenceInFlight.get(id) ?? 1) - 1
				if (n <= 0) this.evidenceInFlight.delete(id)
				else this.evidenceInFlight.set(id, n)
			}
		}
	}

	/** `status().analogOperations`: crash-residue folders set aside; absent while none is held. */
	private analogOperationsStatus(): Pick<ScannerStatus, "analogOperations"> {
		const held = this.evidence.analogOperationsStatus()
		return held ? { analogOperations: held } : {}
	}

	/**
	 * `status().recordingsQuota`: present while the last retention pass left the recordings quota
	 * exceeded with nothing more it may remove (counts from the evidence store only).
	 */
	private recordingsQuotaStatus(): {
		recordingsQuota?: ScannerRecordingsQuotaStatus
	} {
		const q = this.evidence.recordingsQuotaExceeded
		if (q === null) return {}
		return {
			recordingsQuota: {
				state: "exceeded",
				reason: "storage-cap",
				capBytes: q.capBytes,
				usedBytes: q.usedBytes,
				overBytes: q.overBytes,
			},
		}
	}

	/**
	 * Load-time migration of folders whose merge alias was released past the bound before
	 * folders were checked: each is re-attached to its owner (journal alias listings, then the
	 * observations listing its recordings), journaled; nothing moves or is deleted. The counts
	 * are logged once and kept for `status().folders`. Without a loaded state only the folder
	 * index is built (no journal write).
	 */
	private async migrateOrphanFolders(): Promise<void> {
		let folderIds: string[]
		try {
			folderIds = await this.evidence.loadFolderIndex()
		} catch (err: unknown) {
			this.log.warn({ err }, "Listing the scanner folders failed")
			return
		}
		if (!this.stateLoaded) return
		const orphans = folderIds.filter(
			id => this.store.folderOwner(id) === undefined,
		)
		if (orphans.length === 0) {
			this.folderMigration = { reattached: 0, unresolved: 0 }
			return
		}
		try {
			const history = await this.persistence.aliasHistory(new Set(orphans))
			const result = this.store.reattachOrphanFolders(orphans, history)
			const left = orphans.filter(
				id => this.store.folderOwner(id) === undefined,
			)
			const noAlias = left.filter(id => !history.has(id)).length
			const unresolvedBy = { noAlias, aliasWithoutOwner: left.length - noAlias }
			this.folderMigration = { ...result, unresolvedBy }
			this.log.info(
				{
					reattached: result.reattached,
					unresolved: result.unresolved,
					unresolvedBy,
				},
				"Scanner folders without an owner re-attached; the rest are kept in place",
			)
		} catch (err: unknown) {
			this.log.warn({ err }, "Re-attaching scanner folders failed")
		}
	}

	/**
	 * The recorders' store admission: a storage-cap refusal of the bytes or of the operation
	 * inventory, or an admission that left less than one more recording's room (roomShort), asks
	 * for retention soon, so a full store frees room before the next transmission is refused.
	 */
	private beginAnalogRecording(input: AnalogInput): AnalogHandle {
		const handle = this.evidence.beginAnalog(this.withTx(input))
		// Not the metadata bounds: they share the code, and retention cannot clear them.
		void handle.ready.then(
			() => {
				const short = handle.roomShort
				if (short) this.requestRetentionSoon(short)
			},
			(err: unknown) => {
				if (isStorageBytesRefusal(err))
					this.requestRetentionSoon({ bytes: true, count: false })
				else if (isStorageCountRefusal(err))
					this.requestRetentionSoon({ bytes: false, count: true })
			},
		)
		return handle
	}

	/**
	 * Brings the next maintenance pass (whose retention frees room oldest first) forward to the
	 * next tick: at most once per EARLY_RETENTION_EVERY_MS (30 s), and not for a shortage the
	 * last pass already left with nothing removable (bytes: the quota stayed exceeded and the
	 * analog inventory has not changed since that pass, recordingsQuotaInventoryChanged; count:
	 * the held operations alone fill the inventory); the regular 5 min cadence retries those.
	 */
	private requestRetentionSoon(short: AnalogRoomShort): void {
		const bytes =
			short.bytes &&
			(this.evidence.recordingsQuotaExceeded === null ||
				this.evidence.recordingsQuotaInventoryChanged)
		const count = short.count && !this.evidence.operationsHeldFull
		if (!bytes && !count) return
		const now = this.now()
		if (now - this.earlyRetentionAt < EARLY_RETENTION_EVERY_MS) return
		this.earlyRetentionAt = now
		this.lastMaintenanceAt = Math.min(
			this.lastMaintenanceAt,
			now - MAINTENANCE_EVERY_MS,
		)
	}

	/**
	 * A pass ended short of room with removable files left (EvidenceStore.retention `again`):
	 * the next pass is due as soon as the early-retention debounce allows (at most once per
	 * EARLY_RETENTION_EVERY_MS, counted from the last early request), never later than the
	 * regular cadence.
	 */
	private retentionAgain(): void {
		const due = Math.max(
			this.now(),
			this.earlyRetentionAt + EARLY_RETENTION_EVERY_MS,
		)
		this.earlyRetentionAt = due
		this.lastMaintenanceAt = Math.min(
			this.lastMaintenanceAt,
			due - MAINTENANCE_EVERY_MS,
		)
	}

	private async maintenance(): Promise<void> {
		if (this.stateIssue || this.ownershipLost()) return
		await this.spectrum.persist()
		if (this.stateIssue || this.ownershipLost()) return
		const s = this.settings()
		// § 8 storage.discoveryMaxAgeDays (never operator `keep` or `lockout`)
		const all = new Map(this.allDiscoveries({}).map(d => [d.id, d] as const))
		const pruned = this.store.pruneInactive(s.storage.discoveryMaxAgeDays, {
			canFold: this.foldCheck(),
		})
		// band inspection UX req 3.3: one operation removed them all, at this revision
		const prunedAt = this.store.currentRevision()
		for (const id of pruned) {
			const discovery = all.get(id)
			all.delete(id)
			this.lastConfirm.delete(id)
			if (discovery)
				this.emitDiscovery({ change: "deleted", discovery }, prunedAt)
			await this.evidence
				.removeDiscovery(id)
				.catch((err: unknown) =>
					this.log.warn(
						{ err, discoveryId: id },
						"Removing pruned evidence failed",
					),
				)
		}
		if (pruned.length > 0) {
			this.dirty = true
			this.log.info(
				{ pruned: pruned.length, maxAgeDays: s.storage.discoveryMaxAgeDays },
				"Pruned inactive discoveries",
			)
		}
		// A pass the loss caught midway deletes nothing more.
		if (this.ownershipLost()) return
		const keep = new Set(
			[...all.values()].filter(d => d.operator?.keep).map(d => d.id),
		)
		const retained = await this.evidence
			.retention(keep)
			.catch((err: unknown) => {
				this.log.warn({ err }, "Retention failed")
				return null
			})
		// Retention removes files without changing a discovery's recording count: the recordings
		// catalogue hears it here (folder ids only).
		// Short of room with files the pass did not try still removable: another pass, soon.
		if (retained?.again === true) this.retentionAgain()
		this.recordingsRemoved(retained?.deleted ?? [])
		const { storage } = this.settings()
		if (!this.persistence.retentionPaused)
			await this.captures
				.retention(storage.maxCapturesMb * 1024 * 1024)
				.catch((err: unknown) =>
					this.log.warn({ err }, "Capture retention failed"),
				)
		if (this.stateLoaded && !this.ownershipLost()) {
			await this.persistence
				.pruneJournal({
					maxBytes: this.settings().storage.maxJournalMb * 1024 * 1024,
					maxAgeDays: this.settings().storage.maxAgeDays,
				})
				.catch((err: unknown) => this.log.warn({ err }, "Journal prune failed"))
		}
		this.disk = await this.evidence.diskState().catch((err: unknown) => {
			this.log.warn({ err }, "Free disk check failed")
			return this.disk
		})
	}

	/**
	 * Files retention or an analog admission's eviction removed (root-relative artifacts): the
	 * recordings catalogue hears their folder ids, and ownership of recordings listed in other
	 * folders ends with their files (pruneHeldRecordings; a folder the last listing did not find
	 * holds nothing, so its overflow mark ends).
	 */
	private recordingsRemoved(deleted: readonly string[]): void {
		if (deleted.length > 0) {
			const folderIds = recordingFolderIdsOf(deleted)
			if (folderIds.length > 0) this.emit("recordings-removed", folderIds)
		}
		if (!this.ownershipLost())
			this.store.pruneHeldRecordings(
				id => this.evidence.recordingFileExists(id),
				id => this.evidence.folders.holds(id),
			)
	}

	/**
	 * § 10.7 / WG11 req 2 / WG15 DQ 8: the passive cost guard, on every status tick (1 s). A sole
	 * passive engine is judged on its whole utilization (WG11); a shared one on passive's marginal
	 * cost over a measured baseline, with the saturation and baseline-window rules of DQ 8.4.
	 */
	private async checkPassiveCost(now: number): Promise<void> {
		const limit =
			this.settings().passive.maxEngineUtilization ?? PASSIVE_COST_LIMIT_DEFAULT
		const sources = new Set<string>(this.spectrum.sourceIds())
		for (const sourceId of this.passiveDisabled.keys()) sources.add(sourceId)
		const consumers = this.spectrum.allocation().consumers
		for (const sourceId of sources) {
			const engine = this.spectrum.engine(sourceId)
			const worker = engine?.eluSample() ?? null
			const action = this.passiveGuard.tick(
				sourceId,
				{
					engine: engine ?? null,
					openedAt: engine ? this.spectrum.openedAt(sourceId) : null,
					consumers: consumers[sourceId] ?? null,
					sample:
						worker === null
							? null
							: {
									idle: worker.elu.idle,
									active: worker.elu.active,
									generation: worker.generation,
								},
					tracked: this.jobs.has(`passive-${sourceId}`),
				},
				now,
				limit,
			)
			if (action.kind === "none") continue
			if (action.kind === "disable") {
				this.passiveDisabled.set(sourceId, action.reason)
				this.log.warn(
					{ sourceId, row: action.result.row, value: action.result.value },
					"Passive scanning disabled: passive costs too much of the spectrum engine on this host",
				)
			} else if (action.kind === "measure") {
				this.passiveDisabled.set(sourceId, action.reason)
				this.log.info(
					{ sourceId },
					"Passive scanning paused for one minute to measure the spectrum engine without it",
				)
			} else {
				this.passiveDisabled.delete(sourceId)
				this.log.info(
					{ sourceId, why: action.why },
					"Passive scanning re-enabled",
				)
			}
			await this.refreshPassive()
		}
	}

	/** The per-receiver wrapper when wired, else the gated persistence as before. */
	private learnedPersistence(
		deps: ScannerServiceDeps,
		gated: SpectrumPersistence,
	): SpectrumPersistence {
		return deps.learnedState
			? deps.learnedState(
					this.persistence,
					gated,
					() => this.configLoaded && !this.ownershipLost(),
				)
			: gated
	}

	/** Engine state is never written when the persisted state could not be read at all. */
	private async writeEngineState(
		sourceId: string,
		state: EngineState,
	): Promise<void> {
		if (!this.configLoaded || this.ownershipLost()) return
		await this.persistence
			.writeEngine(sourceId, state)
			.catch((err: unknown) =>
				this.log.warn({ err, sourceId }, "Engine state write failed"),
			)
	}

	private stateUnavailable(): ScannerApiError {
		return new ScannerApiError(
			"The scanner state could not be read; sweeps and settings changes are unavailable until a restart reads it",
			"SCANNER_STATE_UNAVAILABLE",
			503,
		)
	}

	private allocatePort(): Promise<number> {
		return new Promise((resolve, reject) => {
			import("node:net").then(net => {
				const server = net.createServer()
				server.on("error", reject)
				server.listen(0, "127.0.0.1", () => {
					const address = server.address()
					const port = typeof address === "object" && address ? address.port : 0
					server.close(() => resolve(port))
				})
			}, reject)
		})
	}
}

/** A discovery id becomes a folder name: anything but the S1-A `DISCOVERY_ID` format is not found. */
function requireDiscoveryIdFormat(id: string): void {
	if (!DISCOVERY_ID.test(id))
		throw new ScannerApiError(
			`Discovery ${id} not found`,
			"SCANNER_DISCOVERY_NOT_FOUND",
			404,
		)
}

/** Tags each stored range edit with the locked identity of its range (SF1 R1 finding 1). */
function withIdentity(
	live: readonly ScanRangeLive[],
	ranges: readonly ScanRange[],
): StoredRangeLive[] {
	return live.map((entry, i) => {
		const range = ranges[i]
		return range
			? {
					...entry,
					startHz: range.startHz,
					endHz: range.endHz,
					...(range.bandplanId !== undefined
						? { bandplanId: range.bandplanId }
						: {}),
				}
			: { ...entry }
	})
}

interface StaleRangeLive {
	issue: PlanIssue
	dropped: unknown
	expected: unknown
	received: unknown
}

/** The preview's stale range-edit warning (`range-live-stale`), when there is one. */
function staleRangeLive(
	issues: readonly PlanIssue[],
): StaleRangeLive | undefined {
	const issue = issues.find(
		i =>
			i.code === "range-locked" && i.details?.["reason"] === "range-live-stale",
	)
	if (!issue?.details) return undefined
	return {
		issue,
		dropped: issue.details["dropped"],
		expected: issue.details["expected"],
		received: issue.details["received"],
	}
}

/**
 * SF1 req 4.1-4.2 (Property 11): the job holding a `paused(preempted-job)` job's source lease, as
 * the DTO's `preemptedBy`. Absent in every other state or reason, when nobody else holds the lease,
 * and when the holder is not a known job. Derived at read time, never persisted (4.3).
 */
export function preemptedByFor(
	record: Pick<JobRecord, "id" | "state" | "reason">,
	holderJobId: string | undefined,
	nameOf: (jobId: string) => string | null | undefined,
): Pick<ScanJob, "preemptedBy"> {
	if (
		record.state !== "paused" ||
		record.reason !== "preempted-job" ||
		holderJobId === undefined ||
		holderJobId === record.id
	)
		return {}
	const name = nameOf(holderJobId)
	return name === undefined ? {} : { preemptedBy: { jobId: holderJobId, name } }
}

function refusedSweep(err: unknown): PlanIssue | undefined {
	if (err instanceof ScannerApiError && err.code === "SCANNER_PLAN_INVALID")
		return { code: "plan-empty", severity: "error", message: err.message }
	return oversizedSweep(err)
}

function oversizedSweep(err: unknown): PlanIssue | undefined {
	if (err instanceof ScannerApiError && err.code === "SCANNER_PLAN_TOO_LARGE")
		return { code: "plan-empty", severity: "error", message: err.message }
	return undefined
}

/** WG2 req 12.2: the record's runtime lockout exclusions follow its current plan. */
function setLockouts(
	record: JobRecord,
	lockoutExclusions: LockoutExclusion[] | undefined,
): void {
	if (lockoutExclusions) record.lockoutExclusions = lockoutExclusions
	else delete record.lockoutExclusions
}

/** WG6 req 1.2: the record's runtime decoded-elsewhere ranges follow its current plan. */
function setDecodedElsewhere(
	record: JobRecord,
	decodedElsewhere: DecodedElsewhereRange[] | undefined,
): void {
	if (decodedElsewhere) record.decodedElsewhere = decodedElsewhere
	else delete record.decodedElsewhere
}

/** WG7 req 6.3: the record's runtime band-plan skip ranges follow its current plan. */
function setBandPlanSkips(
	record: JobRecord,
	bandPlanSkips: BandPlanSkipRange[] | undefined,
): void {
	if (bandPlanSkips) record.bandPlanSkips = bandPlanSkips
	else delete record.bandPlanSkips
}

/**
 * Whether the lease holder's retunes are the scan's own hops: a sweep, except one held after a
 * plain resume (paused(resumed-without-retune)). That one keeps its lease but drives nothing, so a
 * retune then is another client's (SDR++), never the scanner's.
 */
type DriverRecord = Pick<JobRecord, "state" | "reason"> & {
	spec: Pick<JobRecord["spec"], "mode">
}

export function sweepDrivesTuner(record: DriverRecord | undefined): boolean {
	if (record?.spec.mode !== "sweep") return false
	return !(
		record.state === "paused" && record.reason === "resumed-without-retune"
	)
}

/** Paused by a lease loss (§ 10.1 preempted-*): waits for the lease. */
function isPreempted(r: JobRecord): boolean {
	return (
		r.state === "paused" &&
		(r.reason === "preempted-job" ||
			r.reason === "preempted-operator" ||
			r.reason === "preempted-relay")
	)
}

/** One decoder run inside a probe. The request hold stays on the book, not here. */
interface ProbeModeTrial {
	order: number
	protocol: ScannerProtocol
	decoder: string
	output: boolean
	crcFailures: number
	confirmed: boolean
	/** Accepted identity. Replay's decoded outcome needs this, not only encryption. */
	identity: boolean
	/** The pool reported `replay-end` while this mode was the open one. */
	replayEnded: boolean
	/** Live input was released to the decoder. A spawned process can still be waiting for KISS. */
	inputReady: boolean
	closed: boolean
}

/** Request-hold bookkeeping for markUndecoded, plus one trial per mode that started. */
interface ProbeTrialBook extends ProbeOutcome {
	modes: ProbeModeTrial[]
}

/** The mode a probe is starting. The pool reuses the probe id as it steps. */
function probeModeAt(req: ProbeRequest, index: number): ProbeMode | undefined {
	const modes = req.modes ?? probeModesFor(req.cls, req.protocols)
	return modes[index]
}

/** Stepping exhausts a turn even when its decoder never received input. */
function completedModeOutcome(trial: ProbeModeTrial): ScannerTrialOutcome {
	if (trial.confirmed) return "decoded"
	if (!trial.inputReady) return "cancelled"
	if (trial.crcFailures > 0) return "crc-errors"
	if (trial.output) return "timeout"
	return "no-sync"
}

/**
 * Live stop keeps the request-hold gate, measured from the probe's first start.
 * Counts are this mode's. `no-sync`, `crc-errors` and `timeout` need this mode's
 * input to have been released and the hold elapsed. A mode
 * that never started is cancelled. A stop before the hold is cancelled.
 */
function liveStopOutcome(
	book: ProbeTrialBook,
	trial: ProbeModeTrial,
	now: number,
): ScannerTrialOutcome {
	if (trial.confirmed) return "decoded"
	if (!trial.inputReady) return "cancelled"
	const reason = undecodedForProbe(
		{
			startedAt: book.startedAt,
			holdMs: book.holdMs,
			output: trial.output,
			crcFailures: trial.crcFailures,
			confirmed: false,
		},
		now,
	)
	if (reason === "no-sync" || reason === "crc-errors" || reason === "timeout")
		return reason
	return "cancelled"
}

/**
 * A replay row follows the pool's clean end, not elapsed time. `replay-end`
 * is that end (decoded, no-sync, crc-errors, or timeout). A run that never
 * ends cleanly, including a grace release, is cancelled.
 */
function replayTrialOutcome(trial: ProbeModeTrial): ScannerTrialOutcome {
	if (!trial.replayEnded) return "cancelled"
	if (trial.identity) return "decoded"
	if (trial.crcFailures > 0) return "crc-errors"
	if (trial.output) return "timeout"
	return "no-sync"
}

function probeDecoderType(
	decoder: string | undefined,
): ScannerProbeDecoderType | undefined {
	if (
		decoder === "dsd-fme" ||
		decoder === "multimon-ng" ||
		decoder === "direwolf" ||
		decoder === "rtl433" ||
		decoder === "dumpvdl2" ||
		decoder === "lora-meshtastic"
	)
		return decoder
	return undefined
}

/** Protocols a prior can be set on (every ScannerProtocol except the generic ones). */
const probeProtocols: readonly ScannerProtocol[] = [
	"analog-fm",
	"analog-am",
	"dmr",
	"p25p1",
	"p25p2",
	"nxdn48",
	"nxdn96",
	"ysf",
	"dstar",
	"dpmr",
	"pocsag",
	"flex",
	"aprs",
	"ism",
]

/**
 * trial choice: the raster that sizes a range's channel slots. An analog-am range with several
 * rasters uses its finest (airband 25 kHz and 8.33 kHz → 8.33 kHz): an AM voice channel occupies
 * about 6 kHz (2 × 3 kHz audio), so a 25 kHz slot adds 25 / 8.33 = 3 × the noise, 4.8 dB, and
 * a 4 to 6.5 dB carrier never reaches the 6 dB pass. Every 25 kHz channel sits on the 8.33 kHz
 * grid (exact thirds), so no channel loses its slot. Any other range keeps its first raster.
 */
export function slotRasterOf(
	r: ScanRange,
): NonNullable<ScanRange["rasters"]>[number] | undefined {
	const rasters = r.rasters ?? []
	const first = rasters[0]
	if (first === undefined || !(r.protocols ?? []).includes("analog-am"))
		return first
	let finest = first
	for (const x of rasters)
		if (x.spacingHz > 0 && x.spacingHz < finest.spacingHz) finest = x
	return finest
}

/**
 * DQ 1.15: the track's nearer edge (centre ± OBW / 2) lies within `DQ_DC_ADMIT_HZ` of the tuned
 * centre. A non-finite or non-positive OBW counts as zero width.
 */
export function dcCentredOf(
	centreHz: number,
	obwHz: number,
	tunedHz: number,
): boolean {
	const half = Number.isFinite(obwHz) && obwHz > 0 ? obwHz / 2 : 0
	return Math.abs(centreHz - tunedHz) - half <= DQ_DC_ADMIT_HZ
}

const withBackup = (
	b: ReturnType<typeof backupStatusOf>,
): { stateBackup?: NonNullable<ScannerStatus["stateBackup"]> } =>
	b === null ? {} : { stateBackup: b }
