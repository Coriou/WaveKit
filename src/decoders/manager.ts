/**
 * Decoder Manager - Orchestrates decoder lifecycle
 *
 * Requirements:
 * - 4.1: WHEN a decoder is started, THE Decoder_Manager SHALL spawn the decoder process with appropriate arguments
 * - 4.2: WHEN a decoder process exits unexpectedly, THE Decoder_Manager SHALL restart it with exponential backoff
 * - 4.3: WHEN a decoder is stopped, THE Decoder_Manager SHALL send SIGTERM and wait, then SIGKILL if needed
 * - 4.4: WHEN a decoder produces output, THE Decoder_Manager SHALL parse it into structured DecoderOutput objects
 * - 4.5: WHEN requested, THE Decoder_Manager SHALL return status for all managed decoders including PID, uptime, and statistics
 * - 4.6: THE Decoder_Manager SHALL emit events for decoder output, errors, and exit conditions
 * - 20.1: WHEN a decoder is running and producing output, THE Decoder_Manager SHALL report health as "running"
 * - 20.2: WHEN a decoder is running but has not produced output for the configured timeout, THE Decoder_Manager SHALL report health as "idle"
 * - 20.3: WHEN a decoder has crashed and exceeded restart limits, THE Decoder_Manager SHALL report health as "faulted"
 * - 20.4: WHEN decoder health changes, THE Decoder_Manager SHALL emit a health event with the new status
 * - 27.1: WHEN a decoder is configured, THE Decoder_Manager SHALL validate the installed version against the pinned version
 * - 27.2: WHEN a version mismatch is detected, THE Decoder_Manager SHALL log a warning with upgrade instructions
 * - 27.3: THE Configuration SHALL support specifying minimum and maximum versions per decoder type
 */

import type { EfficiencyBudgetService } from "./enablement/budget-settings.js"
import { decoderInputMismatch } from "../core/decoder-input.js"
import { readChannelHz } from "./iq-decimate-decoder.js"
import { EventEmitter } from "node:events"
import { types } from "node:util"
import { z } from "zod"
import {
	PlacementLifecycle,
	PLACEMENT_STOP_TIMEOUT_MS,
} from "./placement-lifecycle.js"
import type { ChildProcess } from "node:child_process"
import { signalDecoder } from "./process-tools.js"
import type { DecoderEnablementOptions } from "./manager-options.js"
import type {
	PlannerInput,
	PlannerVfo,
	VfoChangeOrigin,
	WantedPlacement,
	ResolvedMode,
	RunningPlacement,
	AdmissionDecision,
} from "./enablement/contract.js"
import {
	EFFICIENCY_SAMPLE_MS,
	EFFICIENCY_RETRY_MS,
	EFFICIENCY_RETRY_MAX_MS,
	EFFICIENCY_PROBATION_MS,
	TUNED_RETRY_MAX_MS,
	lossRetryMs,
	CHANNEL_CAPABLE_TYPES,
	DECODER_BRANCH_STARTUP_BUFFER_S,
	DECODER_BRANCH_STARTUP_MS,
	DECODER_PROTOCOLS,
	placementOptionsKey,
	channelizerBranchId,
} from "./enablement/contract.js"
import type { PlannerCentreSlot } from "./enablement/contract.js"
import type { LossAttribution } from "./enablement/host-starvation.js"
import {
	TUNED_SETTLE_MS,
	bandContainsTuned,
	prioritiseTuned,
	tunedFrequencyHz,
} from "./enablement/tuned-band.js"
import { catalogueLoraSlots } from "./enablement/catalogue.js"
import { rtl433TargetRateHz } from "./builtin/rtl433.js"
import {
	ADSB_FREQUENCY_HZ,
	READSB_REACH_HZ,
	type ReadsbRateFacts,
} from "../core/rate-policy-contract.js"
import type {
	DecoderMode,
	DecoderPlacementView,
	DecoderEfficiencyDetail,
	DecoderEfficiencyView,
	DecoderHostBusy,
	DecoderOptionIssue,
	DecoderSettingValue,
} from "@wavekit/api-types"
import type { Readable } from "node:stream"
import type { DigitalVoiceService } from "../core/digital-voice.js"
import type {
	Decoder,
	DecoderBandAssessment,
	DecoderConfig,
	DecoderHealth,
	DecoderLastError,
	DecoderOutput,
	DecoderBandOverride,
	DecoderBandRegion,
	DecoderBandSettings,
	DecoderRateAssessment,
	DecoderStartMode,
	DecoderStatus,
	DecoderSuspensionReasonCode,
	DecoderSuspensionStatus,
	CoreSuspensionReason,
} from "./types.js"
import {
	assessDecoderRate,
	validateDeclaredRateRequirements,
	type DecoderRateContext,
} from "./rate-resolver.js"
import { assessDecoderBand, USABLE_WINDOW_FRACTION } from "./band-resolver.js"
import {
	loraCentrePassbandHz,
	parseLoraMeshtasticOptions,
} from "./builtin/lora-meshtastic.js"
import { multimonHasPaging } from "./builtin/multimon-ng.js"
import { DsdFmeDecoder } from "./builtin/dsd-fme.js"
import type { LoraMeshtasticOptions } from "./builtin/lora-meshtastic.js"
import { normalizeBandOverride, type ResolvedBand } from "./band-defaults.js"
import { BandOverrideStore } from "./band-override-store.js"
import {
	decoderBandTable,
	pagingRasterRanges,
	resolveDecoderBand,
} from "./enablement/paging-plan.js"
import {
	createDecoderExitError,
	createDecoderLastError,
	describeDecoderStatusFields,
	resolveDecoderTargetFrequencies,
} from "./status-fields.js"
import type { DecoderRegistry } from "./registry.js"
import {
	VFO_CHANNEL_TYPES,
	activityPlanQueries,
} from "./enablement/placement.js"
import {
	ACTIVITY_MOVE_WINDOW_MS,
	isActivityDecoder,
	readySnapshot,
} from "./enablement/activity-plan.js"
import type {
	ActivityIncumbent,
	ActivityPendingStart,
	PlannerActivity,
} from "./enablement/activity-plan.js"
import {
	DSD_DIGITAL_HOLD_MS,
	DSD_LISTEN_WARMUP_MS,
	DSD_VICTIM_STOP_KILL_MS,
	DsdChallengeEvidence,
	DsdChannelTiers,
	dsdChallengeKey,
	dsdGroupKey,
	dsdTierKey,
	isDsdActivitySync,
} from "./enablement/dsd-activity.js"
import { DsdMemory } from "./enablement/dsd-memory.js"
import { ACTIVITY_MAX_OBSERVED } from "./enablement/activity-contract.js"
import type {
	ActivitySnapshot,
	ObservedActivityCentre,
} from "./enablement/activity-contract.js"
import { SourceFanoutRouter } from "../core/source-fanout-router.js"
import type {
	ChannelAdmissionReason,
	ChannelInputMode,
	ChannelProvider,
	ChannelRequestResult,
	ChannelStats,
	DecoderChannelRequest,
	DecoderChannelRequestResult,
	DirectChannelPort,
	DirectChannelSocket,
	RealisedChannel,
} from "../core/channelizer/types.js"
import { isChannelAdmissionReason } from "../core/channelizer/types.js"
import { channelisedRatePlan } from "../core/channelizer/rate-plan.js"
import { isValidRtlSampleRate } from "../core/tuner-controller.js"
import type { FanoutManager } from "../core/fanout-manager.js"
import type { ActivityProvenanceLookup } from "../core/activity/types.js"
import type { SourceManager, SourceCaps } from "../core/source-manager.js"
import { iqFrameBytes } from "../core/source-manager.js"
import {
	decoderOptionDescriptors,
	validateDecoderOptions,
} from "./options/index.js"
import { WaveKitError } from "../utils/errors.js"
import { createComponentLogger, type Logger } from "../utils/logger.js"
import {
	validateDecoderVersion,
	getUpgradeInstructions,
	type VersionValidationResult,
} from "../utils/version.js"
import { safeErrorFields } from "./safe-error-fields.js"
import { processChannelInputMode } from "./channel-input-mode.js"
import {
	abandonDecoderOutput,
	decoderOutputDrained,
	stopDecoderWithKill,
} from "./base-decoder.js"
import {
	CHANNEL_FATE_MS,
	channelStatsDelta,
	directInputOf,
	directStep,
	isDirectInputLost,
	type DirectInputDecoder,
	type DirectPhase,
} from "./direct-channel-input.js"
import {
	DecoderCounterStore,
	type DecoderCounterEvent,
} from "./decoder-counters.js"

/**
 * Optional activity publication. Runs after the legacy `decoder:output`
 * listeners; a throw must not change health or that emit.
 */
export type ActivityPublisher = (
	decoderId: string,
	decoderType: string | undefined,
	output: DecoderOutput,
) => void

/**
 * Configuration for the Decoder Manager.
 */
export interface DecoderManagerConfig {
	enablement?: DecoderEnablementOptions
	/** Initial restart delay in milliseconds (default: 2000) */
	restartDelay: number
	/** Maximum restart delay in milliseconds (default: 30000) */
	maxRestartDelay: number
	/** Maximum number of restarts before giving up (0 = unlimited, default: 0) */
	maxRestarts: number
	/**
	 * Consecutive unstable runs before health becomes "faulted" (default: 5).
	 * Retries continue at the max backoff unless maxRestarts is exhausted.
	 */
	faultAfterFailures: number
	/** A run that lasts this long (or produces output) is stable (default: 30000) */
	stableRunMs: number
	/** Interval in milliseconds between health checks (default: 5000) */
	healthCheckInterval: number
	/** Timeout in milliseconds without output before marking decoder as idle (default: 30000) */
	idleTimeout: number
	/** Whether to validate decoder versions at startup (default: true) */
	validateVersions: boolean
	/**
	 * Suspend wanted decoders whose targets are all outside the tuned window
	 * (default: true). The band assessment is reported either way.
	 */
	bandSuspension: boolean
	/** Effective global band region (default: EU, source "default"). */
	bandRegion: DecoderBandRegion
	/**
	 * How channelised decoders get their channel (direct-channel-input.ts). Absent: WAVEKIT_CHANNEL_INPUT, read once
	 * per process (channel-input-mode.ts); tests set it here.
	 */
	channelInput?: ChannelInputMode
}

/**
 * Internal state for tracking decoder restart behavior.
 */
/** The planner input fields the tuned frequency is read from. */
interface TunedView {
	sources: readonly { id: string; centreHz: number | null }[]
	vfo: PlannerVfo | null
}

/** One stay of a placement in the tuned band, kept while it stays tuned. */
interface TunedEpisode {
	/** Monotonic ms since which the band has held the tuned frequency. */
	sinceMs: number
	/** Its holds were released (or it had none) once it had settled. */
	released: boolean
}

/**
 * A scanner hold of a source, kept after its release until the VFO settles
 * back at its pre-hold value (the restore observed) or the user settles it.
 */
interface ScanHold {
	/** The settled VFO when the first holder took the source. */
	preHoldVfo: PlannerVfo | null | undefined
	/** A VFO settled on the source while it was held (a hop). */
	settled: boolean
	/** Monotonic ms of the last holder's release; undefined while held. */
	releasedAtMs?: number
}

/**
 * Who moved the settled VFO there: a scanner hop on a held source, the
 * scanner's restore after its release, the user (a settle whose latest change
 * had a user origin), or anything else (startup, a source back after no VFO,
 * a reconnect's baseline reset or replay, a caps reconcile).
 */
type VfoSettleKind = "hop" | "restore" | "user" | "other"

/** Why a source caps change restarts a decoder (handleCapsChange). */
type CapsRestartCause =
	| "sample-rate"
	| "input-format"
	| "active-pipeline"
	| "channel-stale"
	| "reference-moved"

const sameVfo = (a: PlannerVfo | null | undefined, b: PlannerVfo | null) =>
	a?.sourceId === b?.sourceId && a?.frequencyHz === b?.frequencyHz

interface DecoderState {
	/** WG6: option problems found at creation; undefined = type has no schema */
	optionIssues?: DecoderOptionIssue[] | undefined
	decoder: Decoder
	config: DecoderConfig
	/**
	 * This state's listening-evidence source key (decoder-counters.ts), unique
	 * per manager and fixed for the state's life: a worker moved in place keeps
	 * it while its id changes, so a new worker at the old id never shares it.
	 */
	counterSource: string
	restartCount: number
	currentDelay: number
	restartTimer: ReturnType<typeof setTimeout> | null
	/** When restartTimer fires; null when no automatic restart is pending */
	nextRestartAt: Date | null
	/** An automatic restart fired and its respawn has not finished yet. */
	restartRunning?: boolean
	/** Manual non-placement restarts under way (stop then start). */
	manualRestarts?: number
	/** Unstable runs (or failed restarts) since the last stable run or explicit start */
	consecutiveFailures: number
	intentionallyStopped: boolean
	stopRevision: number
	inputCaps?: SourceCaps
	/** A detached raw mixer may still emit buffered output until its replacement starts. */
	rawMixerStale?: boolean
	branchId: string | null
	branchFanout: FanoutManager | null
	assignedSourceId: string | null
	/** Last known health state for change detection */
	lastHealth: DecoderHealth
	/** The last health sent on `decoder:health` (publishedHealth), for change detection. */
	lastPublishedHealth?: DecoderHealth
	/** Timestamp of last output received */
	lastOutputAt: Date | null
	/** Most recent failure; retained across auto-restarts, cleared by startDecoder */
	lastError: DecoderLastError | null
	/** When the current run started; scopes lastError to a run */
	lastStartedAt: Date | null
	/** Cached instance rate plan; recomputed on wire, caps change, connect/remove */
	ratePlan: DecoderRateAssessment | undefined
	/** Cached band check; recomputed with ratePlan */
	bandPlan: DecoderBandAssessment | undefined
	/** Operator intent: set by start, cleared by stop/remove */
	desiredRunning: boolean
	parentIntent?: { generation: number; supersede: () => void }
	/** Set while the source rate or band makes the instance unusable (reversible) */
	suspension: DecoderSuspension | null
	/** An in-flight suspend (stop pending or failed) or resume */
	transition: "suspending" | "resuming" | null
	/** Bumped by every rate transition, start, stop and remove */
	rateGeneration: number
	/** The channelizer channel feeding stdin (addendum §4); null on the raw path */
	channel: OpenChannelRef | null
	/** A terminal ref awaiting its batch notification/cleanup, never an adopted live identity. */
	endingChannel: OpenChannelRef | null
	/** The channel was invalidated under a wanted decoder; the worker restarts it */
	channelStale: boolean
	/** Direct channel input: its channel socket is the decoder's stdin; absent on the relay and raw paths. */
	direct?: DirectInputState
	/**
	 * Direct input: the decoder exited at its channel's end, so no stop() reached its adapter; the exit starts that
	 * adapter instance's own stop() (startDirectCleanup), and every later stop, start and replacement joins it. Kept
	 * until that instance starts again or is replaced.
	 */
	directCleanup?: DirectCleanup
	/**
	 * Direct input: a requested stop released a channel that had already ended; that run's exit is the channel's
	 * restart (no lastError, no accounting). Kept from the release until that exit is handled or the next start.
	 */
	directChannelStop?: true
	/**
	 * Set by the worker for a restart caused by a channel invalidation: the
	 * next start keeps restartCount, the backoff and lastError (Review Focus 3).
	 */
	keepFailureAccounting: boolean
	/**
	 * Who started the decoder: "operator" (REST start) is never
	 * band-suspended. Cleared to "auto" by stop; kept by restart.
	 */
	startMode: DecoderStartMode
	/** "scanner": a runtime-only probe owned by a scanner job (spec § 6.5). */
	owner: "config" | "scanner" | "placement"
	workerLog?: Array<{ stream: "stdout" | "stderr"; line: string }>
	originalConfig?: DecoderConfig
	effectiveConfig?: DecoderConfig
	loggedSuspension?: string | null
	/** R5: the input rate last warned about as suboptimal, so each rate warns once. */
	suboptimalRateWarned?: number
	parentId?: string
	placement?: WantedPlacement
	unplaced?: DecoderSuspensionReasonCode
	available?: boolean
	modeOverride?: ResolvedMode
	stopping?: boolean
	lifecycle?: PlacementLifecycle
	processStartPending?: boolean
	placementOutcome?: WireOutcome
	removalPending?: boolean
	admittedAtMs?: number
	admission?: AdmissionDecision
	/** Activates the deferred raw branch once the decoder has started. */
	branchReady?: () => void
	efficiencyBackoffMs?: number
	efficiencyLateShed?: boolean
	/** Shed as the tuned decoder for its own loss: TUNED_RETRY_MS backoff applies. */
	efficiencyTunedShed?: boolean
	/** Whose loss shed it (safe fields), for status and logs; cleared with the shed. */
	efficiencyAttribution?: LossAttribution
	/**
	 * An operator start cleared this placement's efficiency shed: the gate
	 * judges it as an automatic start (probation, then late shedding), so
	 * its own loss can shed it again. Cleared when the operator stops it.
	 */
	efficiencyOperatorProbation?: boolean
	/**
	 * An operator start cleared its loss shed (clearTunedLossShed): until it
	 * runs, a new loss shed or the operator stops it, the start answer reports
	 * what the gate says now. `due` is the due-now refusal stored when the
	 * gate would admit it (re-admitted on probation at the next evaluation).
	 */
	efficiencyCleared?: { due: AdmissionDecision | null }
	/** Owning scanner job of a probe; null for configured decoders. */
	scannerJobId: string | null
	/** Scanner-provided input used instead of a fanout branch (probes only). */
	input: Readable | null
	/** True while `input` is attached to the decoder. */
	inputAttached: boolean
	/** Scanner-only acquisition/startup identity; terminal tokens never become live again. */
	scannerChannelAttempt: ScannerChannelAttempt | null
	/**
	 * WG8: option values staged for the next start (`null` removes the key);
	 * null when nothing is staged. Configured decoders only.
	 */
	stagedOptions: Record<string, DecoderSettingValue | null> | null
}

/** Sends an adapter's pending local counts now, when it batches any (base-decoder.ts flushCounters). */
function flushDecoderCounters(decoder: Decoder): void {
	const flush = (decoder as Decoder & { flushCounters?: unknown }).flushCounters
	if (typeof flush === "function") flush.call(decoder)
}

/** A staged option value equals the current one (JSON values; absent = null). */
function sameJsonValue(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (a === undefined || a === null) return b === undefined || b === null
	if (b === undefined || b === null) return false
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false
		return a.every((v, i) => sameJsonValue(v, b[i]))
	}
	if (Array.isArray(b)) return false
	if (typeof a === "object" && typeof b === "object") {
		const ar = a as Record<string, unknown>
		const br = b as Record<string, unknown>
		const keys = new Set([...Object.keys(ar), ...Object.keys(br)])
		for (const k of keys) if (!sameJsonValue(ar[k], br[k])) return false
		return true
	}
	return false
}

/** A finite Date, else undefined. */
function validDate(at: Date | undefined): Date | undefined {
	return at instanceof Date && Number.isFinite(at.getTime()) ? at : undefined
}

/** The newer of two output times; an unreadable one counts as none. */
function newestOutput(
	a: Date | null | undefined,
	b: Date | null | undefined,
): Date | undefined {
	const x = validDate(a ?? undefined)
	const y = validDate(b ?? undefined)
	if (x === undefined) return y
	if (y === undefined) return x
	return y.getTime() > x.getTime() ? y : x
}

/** A non-negative finite count, else 0 (a malformed adapter counter adds nothing). */
function finiteCount(n: number | undefined): number {
	return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0
}

/** A parent placement start failed (fixed text, no cause). */
export class DecoderPlacementStartError extends WaveKitError {
	constructor() {
		super("Decoder placement start failed", "DECODER_PLACEMENT_START_FAILED")
	}
}

/** The rebuild of a decoder with staged options failed (fixed text, no cause). */
export class DecoderRebuildError extends WaveKitError {
	constructor() {
		super("Decoder rebuild failed", "DECODER_REBUILD_FAILED")
		this.name = "DecoderRebuildError"
	}
}

interface DecoderSuspension {
	reasonCode: CoreSuspensionReason
	since: Date
}

interface OpenChannelRef {
	/** Granted input centre. A placement retuned in place carries its new centre. */
	centerHz: number
	/** The provider that opened it; releases go back to it after a swap. */
	provider: ChannelProvider
	channelId: string
	sourceId: string
	generation: number
	realised: RealisedChannel
	stream: Readable
	binding: ScannerDecoderChannelBinding | null
	ending: { release: boolean; cleanupStarted: boolean } | null
}

type ChannelInvalidatedListener = (
	sourceId: string,
	generation: number,
	channelIds: string[],
	cause?: string,
) => void

/**
 * The adapter's own stop() for a direct run that exited at its channel's end, bound to the instance that exited: a
 * rebuild that replaces the adapter meanwhile never redirects it to the new instance.
 */
interface DirectCleanup {
	readonly decoder: Decoder
	/** The exited child's output read to its end, then the adapter's stop(). */
	readonly run: Promise<void>
	/**
	 * Settles PLACEMENT_STOP_TIMEOUT_MS after the cleanup started, fencing it first if the run is still going; every
	 * joiner races this one deadline. Never settles when the run ends first.
	 */
	readonly deadline: Promise<void>
	settled: boolean
	/**
	 * The run outlived its deadline: the instance never starts again and keeps no listener; the next start replaces
	 * it (replaceFencedDecoder), so a stop() that resumes late acts on the retired instance only.
	 */
	fenced: boolean
}

/** A decoder whose stdin is its channel's socket (direct-channel-input.ts). */
interface DirectInputState {
	readonly ref: OpenChannelRef
	readonly decoder: DirectInputDecoder
	phase: DirectPhase
	/** Set when the channel ended (not `client-gone`) while the decoder ran: its exit is then expected. */
	inputEnded: "channel" | null
	/** Output samples of the channel already added to the decoder's bytesIn. */
	countedSamples: number
	/** exit-pending: the deferred tail of handleDecoderExit, its guard and its fate timer. */
	pending?: DeferredExit
}

interface DeferredExit {
	readonly code: number | null
	readonly signal: string | null
	readonly now: number
	readonly currentCrash: boolean
	readonly actor: PlacementLifecycle | undefined
	readonly parent: DecoderState | undefined
	readonly parentGeneration: number
	readonly exitAtMs: number
	readonly rateGeneration: number
	readonly stopRevision: number
	timer: ReturnType<typeof setTimeout> | null
}

/** Internal lifecycle snapshot, not a capability or native-close/writer-drain receipt. */
export interface ScannerDecoderChannelBinding {
	readonly decoderId: string
	readonly sourceId: string
	readonly channelId: string
	readonly generation: number
	readonly realised: Readonly<RealisedChannel>
}

interface ScannerChannelAttempt {
	state: DecoderState
	rateGeneration: number
	sourceId: string
	provider: ChannelProvider
	terminal: boolean
	invalidated: Set<string>
}

/** A channel reason holding a wanted decoder back (addendum §5). */
interface ChannelHold {
	reasonCode: ChannelAdmissionReason
	detail: string
	/** A retune race, not an outage: logged at debug. */
	race?: true
}

/** How wiring ended: wired, superseded by a newer transition, or held for a channel reason. */
type WireOutcome =
	| { wired: true; scannerChannel?: OpenChannelRef }
	| { wired: false; superseded: true }
	| ({ wired: false; superseded: false } & ChannelHold)

/**
 * Requirement 3.15: a suspension interval starts when a decoder becomes
 * suspended or its reason changes; the prior `since` is kept only for the
 * same reason with no run in between (a run clears the suspension).
 */
function suspensionSince(
	prior: DecoderSuspension | null | undefined,
	reasonCode: CoreSuspensionReason,
): Date {
	return prior && prior.reasonCode === reasonCode ? prior.since : new Date()
}

/** The assessment's window half-width as a planner field (3.13: one window). */
function bandWindow(assessment: DecoderBandAssessment): {
	bandHalfWidthHz?: number
} {
	const half = assessment.windowHalfWidthHz
	return half !== undefined && Number.isFinite(half) && half > 0
		? { bandHalfWidthHz: half }
		: {}
}

/** Plan A3: channel reasons are not in the shared rate union yet; omit the object rather than emit a false code. */
function publicSuspension(s: DecoderSuspension | null): {
	suspension?: DecoderSuspensionStatus
} {
	if (!s) return {}
	const code = s.reasonCode
	if (isChannelAdmissionReason(code)) return {}
	return { suspension: { reasonCode: code, since: s.since } }
}

/** Rate and band plans for one caps snapshot, and what (if anything) blocks. */
interface Eligibility {
	rate: DecoderRateAssessment
	band: DecoderBandAssessment
	blockedBy: CoreSuspensionReason | null
}

/** Result of DecoderManager.previewRates. */
export type RatePreviewResult =
	| { ok: true; items: RatePreviewItem[] }
	| { ok: false; reason: "source-not-found" | "unsupported-rate" }

export interface RatePreviewItem {
	decoderId: string
	assessment: DecoderRateAssessment
}

function inputChanged(
	previous: SourceCaps | undefined,
	caps: SourceCaps,
): boolean {
	return (
		!previous ||
		previous.sampleRate !== caps.sampleRate ||
		previous.format !== caps.format ||
		previous.kind !== caps.kind ||
		previous.channels !== caps.channels
	)
}

interface PendingTimer {
	sourceId: string
	timer: ReturnType<typeof setTimeout>
}

/** A queued source evaluation. A caps event forces adaptation even at identical settings. */
interface PendingSourceEvaluation {
	caps: SourceCaps | null
	adapt: boolean
}

/**
 * Events emitted by the Decoder Manager.
 */
export interface DecoderManagerEvents {
	"decoder:scanner-channel-granted": (
		binding: ScannerDecoderChannelBinding,
	) => void
	"decoder:scanner-channel-ended": (
		binding: ScannerDecoderChannelBinding,
		reason: "invalidated" | "released",
	) => void
	/** Emitted when a decoder produces output */
	"decoder:output": (decoderId: string, output: DecoderOutput) => void
	/**
	 * A placed channel worker's `link` line (dsd-fme link control), under its parent's id with the
	 * placement binding. The parent decoder's own lines stay on the decoder (`getDecoder(id)`),
	 * with the binding as a non-enumerable `provenanceBinding` while it is placed.
	 */
	"decoder:placed-link": (
		decoderId: string,
		line: unknown,
		binding: { sourceId: string; channelHz: number | null },
	) => void
	/** Emitted when a decoder encounters an error */
	"decoder:error": (decoderId: string, error: Error) => void
	/** Emitted when a decoder starts */
	"decoder:started": (decoderId: string) => void
	/** Emitted when a decoder stops */
	"decoder:stopped": (decoderId: string) => void
	/** Emitted when a decoder is restarting */
	"decoder:restarting": (
		decoderId: string,
		attempt: number,
		delay: number,
	) => void
	/** Emitted when max restarts exceeded */
	"decoder:max-restarts": (decoderId: string, restartCount: number) => void
	/** Emitted when decoder health changes (Requirement 20.4) */
	"decoder:health": (decoderId: string, health: DecoderHealth) => void
	/** Emitted after stop/exit cleanup so status consumers read the final state */
	"decoder:status-changed": (decoderId: string) => void
	/** Emitted after a decoder (configured or probe) is added */
	"decoder:created": (decoderId: string) => void
	/** Emitted after a decoder is removed from management */
	"decoder:removed": (decoderId: string) => void
	/** An internal worker id retired on removal or in-place retargeting. */
	"decoder:placement-removed": (id: string) => void
	/** Emitted when decoder version validation fails (Requirement 27.2) */
	"decoder:version-mismatch": (
		decoderId: string,
		validation: VersionValidationResult,
	) => void
}

const DEFAULT_CONFIG: DecoderManagerConfig = {
	restartDelay: 2000,
	maxRestartDelay: 30000,
	maxRestarts: 0,
	faultAfterFailures: 5,
	stableRunMs: 30000,
	healthCheckInterval: 5000,
	idleTimeout: 30000,
	validateVersions: true,
	bandSuspension: true,
	bandRegion: { code: "EU", source: "default" },
}

/** Start intent; an omitted intent keeps the current start mode. */
export interface DecoderStartIntent {
	startMode: DecoderStartMode
	/**
	 * Throw SOURCE_HELD_BY_SCANNER instead of recording a suspended start when
	 * a scanner sweep holds the source (REST routes only, spec § 10.4).
	 */
	refuseIfHeld?: boolean
	/**
	 * An operator's start (REST): a tuned decoder shed by the efficiency gate
	 * for loss is re-admitted on probation instead of waiting out its backoff.
	 */
	clearEfficiencyShed?: boolean
}

/**
 * A just-spawned decoder reads slowly for its first moments: its raw branch
 * may buffer DECODER_BRANCH_STARTUP_BUFFER_S of the source's byte rate for
 * DECODER_BRANCH_STARTUP_MS before congestion counts as drops.
 */
export function startupBuffer(
	caps: SourceCaps | null | undefined,
): { highWaterMark: number; durationMs: number } | undefined {
	if (!caps || !Number.isFinite(caps.sampleRate) || caps.sampleRate <= 0)
		return undefined
	const channels = caps.channels ?? 1
	// IQ frames use the source's own frame size; audio frames are per channel.
	const bytesPerFrame =
		iqFrameBytes(caps) ??
		(caps.format === "S16LE"
			? 2 * channels
			: caps.format === "FLOAT32LE"
				? 4 * channels
				: 2) // "auto" and unknown: CU8
	return {
		highWaterMark: Math.ceil(
			caps.sampleRate * bytesPerFrame * DECODER_BRANCH_STARTUP_BUFFER_S,
		),
		durationMs: DECODER_BRANCH_STARTUP_MS,
	}
}

/**
 * LoRa decodes the capture centre (requirement 3.2, `centre` reach): its
 * region slot is the configured channel (frequency ± bw/2, the centre itself
 * with followCenter) and its passband the slot plus the largest placement offset
 * the wrapper shifts back exactly per side (loraCentrePassbandHz), bounded by the
 * source's usable window. Unparseable options yield no reach.
 */
function loraCentreReach(
	options: Record<string, unknown>,
	caps: SourceCaps | null | undefined,
): { slotHz: { minHz: number; maxHz: number }; passbandHz: number } | null {
	let parsed: LoraMeshtasticOptions
	try {
		parsed = parseLoraMeshtasticOptions(options)
	} catch {
		return null
	}
	const frequency =
		options["followCenter"] === true && caps?.centerFreq !== undefined
			? caps.centerFreq
			: parsed.frequency
	const usable =
		caps?.sampleRate !== undefined
			? caps.sampleRate * USABLE_WINDOW_FRACTION
			: Infinity
	return {
		slotHz: {
			minHz: frequency - parsed.bw / 2,
			maxHz: frequency + parsed.bw / 2,
		},
		// Centre-only demodulation: the slot plus the resampler room left after
		// the crystal margin on each side (340 kHz for LongFast at 869.525 MHz,
		// a slot at most 45 kHz off centre; arithmetic at loraMaxShiftHz).
		passbandHz: Math.min(loraCentrePassbandHz(parsed, frequency), usable),
	}
}

// Only the identity already published at call_start can survive a raw retune.
const RawCallStart = z.object({
	callId: z.string().min(1),
	txId: z.string().optional(),
	startedAt: z.string().optional(),
	protocol: z.string().nullish(),
	talkgroup: z.number().nullish(),
	source: z.number().nullish(),
	slot: z.number().nullish(),
	encrypted: z.boolean().optional(),
})
const RawCallEnd = z.object({
	callId: RawCallStart.shape.callId,
	encrypted: RawCallStart.shape.encrypted,
	endedAt: z.string().optional(),
	duration: z.number().optional(),
	flags: z
		.object({
			encrypted: z.boolean().optional(),
			timeout: z.boolean().optional(),
			wavFileUpdate: z.boolean().optional(),
		})
		.optional(),
})

const ObservedChannelsSchema = z
	.array(z.number().finite().int().positive())
	.max(ACTIVITY_MAX_OBSERVED)

const ObservedCentresSchema = z
	.array(
		z.object({
			actualHz: z.number().finite().int().positive(),
			candidateHz: z.number().finite().int().positive(),
		}),
	)
	.max(ACTIVITY_MAX_OBSERVED)

/** Test seam: the schemas the observed-activity guards are tested against. */
export const observedActivitySchemas = {
	channels: ObservedChannelsSchema,
	centres: ObservedCentresSchema,
} as const

/** A finite positive integer, as `z.number().finite().int().positive()` reads it. */
const observedHz = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value > 0

/**
 * The elements of a plain array of at most `max` data properties, read
 * without running any accessor, or undefined: a Proxy, another prototype,
 * a hole, an accessor, an extra own member or more than `max` elements.
 * At most `max` descriptor lookups.
 */
function plainElements(value: unknown, max: number): unknown[] | undefined {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length > max ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		return undefined
	const out = new Array<unknown>(value.length)
	for (let i = 0; i < value.length; i++) {
		const element = Object.getOwnPropertyDescriptor(value, i)
		if (element === undefined || !element.enumerable || !("value" in element))
			return undefined
		out[i] = element.value
	}
	return out
}

const CENTRE_KEYS: ReadonlySet<PropertyKey> = new Set([
	"actualHz",
	"candidateHz",
])

/**
 * Structural guards in front of the observed-activity schemas, as for
 * `createDecodeEnvelope`: a guard returns exactly what the schema returns
 * for a plain, well-formed list (a new array; centres as new objects with
 * the schema's members in its order) and undefined for anything else, which
 * then takes the schema path. So acceptance, all-or-nothing rejection and
 * the ACTIVITY_MAX_OBSERVED bound are the schema's.
 */
function guardObservedChannels(value: unknown): number[] | undefined {
	const elements = plainElements(value, ACTIVITY_MAX_OBSERVED)
	if (elements === undefined) return undefined
	for (const hz of elements) if (!observedHz(hz)) return undefined
	return elements as number[]
}

function guardObservedCentres(
	value: unknown,
): ObservedActivityCentre[] | undefined {
	const elements = plainElements(value, ACTIVITY_MAX_OBSERVED)
	if (elements === undefined) return undefined
	const out: ObservedActivityCentre[] = []
	for (const element of elements) {
		if (element === null || typeof element !== "object") return undefined
		if (types.isProxy(element)) return undefined
		const prototype: unknown = Object.getPrototypeOf(element)
		if (prototype !== Object.prototype && prototype !== null) return undefined
		const keys = Reflect.ownKeys(element)
		if (keys.length !== 2) return undefined
		for (const key of keys) {
			if (!CENTRE_KEYS.has(key)) return undefined
			const descriptor = Object.getOwnPropertyDescriptor(element, key)
			if (
				descriptor === undefined ||
				!descriptor.enumerable ||
				!("value" in descriptor) ||
				!observedHz(descriptor.value)
			)
				return undefined
		}
		const centre = element as ObservedActivityCentre
		out.push({ actualHz: centre.actualHz, candidateHz: centre.candidateHz })
	}
	return out
}

/** The serial caps worker's debounce of a source's caps changes. */
export const CAPS_CHANGE_DEBOUNCE_MS = 300

/**
 * An unchanged set of due efficiency decoders is queued again this long
 * after its source's last evaluation began: 2,000 - 300 = 1,700 ms, so
 * behind the caps debounce the next evaluation begins by EFFICIENCY_SAMPLE_MS.
 */
export const EFFICIENCY_REVIVE_MS =
	EFFICIENCY_SAMPLE_MS - CAPS_CHANGE_DEBOUNCE_MS

/**
 * How long a revive of a source waits before queueing an evaluation: 0 (now)
 * unless its due set `due` is the one its last evaluation began with and
 * that began less than EFFICIENCY_REVIVE_MS ago. A non-finite start or clock
 * waits for nothing (the safe answer: evaluate).
 */
export function efficiencyReviveWaitMs(
	last: { due: string; atMs: number } | undefined,
	due: string,
	now: number,
): number {
	if (
		last === undefined ||
		last.due !== due ||
		!Number.isFinite(last.atMs) ||
		!Number.isFinite(now)
	)
		return 0
	return Math.max(0, last.atMs + EFFICIENCY_REVIVE_MS - now)
}

/** A plain object or array the options comparison can vouch for, or false. */
function plainContainer(value: object): "array" | "object" | false {
	if (types.isProxy(value)) return false
	const prototype: unknown = Object.getPrototypeOf(value)
	if (Array.isArray(value))
		return prototype === Array.prototype ? "array" : false
	return prototype === Object.prototype || prototype === null ? "object" : false
}

/**
 * A copy of a decoder's options for `samePlacementOptions`, or null when the
 * comparison cannot vouch for them (an accessor, a non-enumerable or symbol
 * member, a Proxy, a non-plain object, a function, a symbol or a cycle): such
 * options are always passed again. The copy keeps every own member in its
 * order, `undefined` members and array holes; it is never handed out.
 */
function copyPlacementOptions(
	options: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | null {
	const ancestors = new Set<object>()
	const fail = Symbol("fail")
	const copy = (value: unknown): unknown => {
		switch (typeof value) {
			case "undefined":
			case "boolean":
			case "number":
			case "bigint":
			case "string":
				return value
			case "object":
				break
			default:
				return fail
		}
		if (value === null) return null
		const kind = plainContainer(value)
		if (kind === false || ancestors.has(value)) return fail
		ancestors.add(value)
		const out: object =
			kind === "array"
				? new Array<unknown>((value as unknown[]).length)
				: Object.create(null)
		for (const key of Reflect.ownKeys(value)) {
			if (kind === "array" && key === "length") continue
			if (typeof key !== "string") return fail
			const descriptor = Object.getOwnPropertyDescriptor(value, key)
			if (
				descriptor === undefined ||
				!descriptor.enumerable ||
				!("value" in descriptor)
			)
				return fail
			const member = copy(descriptor.value)
			if (member === fail) return fail
			Object.defineProperty(out, key, {
				value: member,
				enumerable: true,
				writable: false,
				configurable: false,
			})
		}
		ancestors.delete(value)
		return out
	}
	const result = copy(options)
	return result === fail ? null : (result as Readonly<Record<string, unknown>>)
}

/**
 * True when `options` are what `copy` recorded, as a merge tells options
 * apart: the same own members in the same order, each the same value
 * (`Object.is`: `undefined` and absent, `NaN`, `-0` and `0` as a merge sees
 * them), arrays of the same length with the same holes, objects of either
 * plain prototype. Anything `copyPlacementOptions` refuses compares false.
 * It builds no string or copy: it walks the copy and stops at the first
 * difference (a cycle in `options` meets a leaf of the finite copy, so it
 * ends and compares false).
 */
function samePlacementOptions(
	copy: Readonly<Record<string, unknown>>,
	options: Readonly<Record<string, unknown>>,
): boolean {
	const same = (a: unknown, b: unknown): boolean => {
		if (typeof a !== "object" || a === null || typeof b !== "object")
			return Object.is(a, b)
		if (b === null) return false
		const kind = plainContainer(b)
		if (kind === false || (kind === "array") !== Array.isArray(a)) return false
		if (kind === "array" && (a as unknown[]).length !== (b as unknown[]).length)
			return false
		const keysA = Reflect.ownKeys(a)
		const keysB = Reflect.ownKeys(b)
		if (keysA.length !== keysB.length) return false
		for (let i = 0; i < keysB.length; i++) {
			const key = keysB[i]!
			if (key !== keysA[i]) return false
			if (kind === "array" && key === "length") continue
			const descriptor = Object.getOwnPropertyDescriptor(b, key)
			if (
				descriptor === undefined ||
				!descriptor.enumerable ||
				!("value" in descriptor) ||
				!same((a as Record<PropertyKey, unknown>)[key], descriptor.value)
			)
				return false
		}
		return true
	}
	return same(copy, options)
}

/**
 * The placement options comparison the manager calls through, so a test
 * can count its steps: `copy` runs only when options are passed, `same` on
 * every pass.
 */
export const placementOptionsMemo = {
	copy: copyPlacementOptions,
	same: samePlacementOptions,
} as const

/**
 * A port's observed channels, or null when the list is refused (not an
 * array, more than ACTIVITY_MAX_OBSERVED, or any malformed entry).
 */
export function parseObservedChannels(value: unknown): number[] | null {
	if (!Array.isArray(value) || value.length > ACTIVITY_MAX_OBSERVED) return null
	const guarded = guardObservedChannels(value)
	if (guarded !== undefined) return guarded
	const parsed = ObservedChannelsSchema.safeParse(value)
	return parsed.success ? parsed.data : null
}

/** A port's observed centres, or null when refused, as `parseObservedChannels`. */
export function parseObservedCentres(
	value: unknown,
): ObservedActivityCentre[] | null {
	if (!Array.isArray(value) || value.length > ACTIVITY_MAX_OBSERVED) return null
	const guarded = guardObservedCentres(value)
	if (guarded !== undefined) return guarded
	const parsed = ObservedCentresSchema.safeParse(value)
	return parsed.success ? parsed.data : null
}

/**
 * Whose loss a loss refusal (drops, cpu, late-drops) reports: the shed's own
 * attribution, kept while later admission checks refuse it again.
 */
function lossCauseField(state: {
	admission?: AdmissionDecision
	efficiencyAttribution?: LossAttribution
}): { cause?: LossAttribution["cause"] } {
	const admission = state.admission
	if (admission?.admit !== false) return {}
	if (admission.cause) return { cause: admission.cause }
	const loss =
		admission.detail === "drops" ||
		admission.detail === "cpu" ||
		admission.detail === "late-drops"
	return loss && state.efficiencyAttribution
		? { cause: state.efficiencyAttribution.cause }
		: {}
}

/**
 * The safe efficiency detail code (budget, cpu, drops, late-drops, unknown) while the
 * efficiency gate refuses a decoder, as a log field; nothing otherwise.
 */
function efficiencyDetailField(state: {
	admission?: AdmissionDecision
	efficiencyAttribution?: LossAttribution
}): {
	efficiencyDetail?: Extract<AdmissionDecision, { admit: false }>["detail"]
} & Partial<LossAttribution> {
	return state.admission?.admit === false
		? {
				efficiencyDetail: state.admission.detail,
				...(state.efficiencyAttribution ?? {}),
			}
		: {}
}

/**
 * DecoderManager - Orchestrates decoder lifecycle and coordinates with other components.
 *
 * Handles:
 * - Creating decoders via the registry
 * - Starting/stopping/restarting decoders
 * - Auto-restart with exponential backoff on unexpected exits
 * - Wiring decoders to fanout branches for audio input
 * - Forwarding decoder events
 * - Periodic health checks (Requirements 20.1, 20.2, 20.3, 20.4)
 */
export class DecoderManager extends EventEmitter {
	private readonly log: Logger
	private readonly registry: DecoderRegistry
	private readonly fanout: FanoutManager
	private readonly config: DecoderManagerConfig
	private readonly decoders: Map<string, DecoderState> = new Map()
	/**
	 * Frame counters per decoder id; a placement worker's fold into its
	 * parent's, so they survive worker churn and adapter rebuilds.
	 */
	private readonly counterStore = new DecoderCounterStore()
	/** Last {@link DecoderState.counterSource} number handed out; bounded by MAX_SAFE_INTEGER. */
	private counterSourceSeq = 0
	private settledVfo: PlannerVfo | null | undefined
	/** Monotonic ms of the last VFO settle report. */
	private vfoSettledAtMs = -Infinity
	/**
	 * Provenance of the settled VFO, kept until the next settle report: only
	 * a "user" settle earns a tuned stay dwell credit from its settle time.
	 */
	private vfoSettleKind: VfoSettleKind = "other"
	/**
	 * Per placement key, its current stay in the tuned band as the placement
	 * reconciliations saw it, so `releaseTunedHolds` acts once per stay and
	 * only after TUNED_SETTLE_MS, even after a probation pass in between
	 * refreshed the placements' own flags.
	 */
	private tunedEpisodes = new Map<string, TunedEpisode>()
	/** Re-runs the reconciliation when a tuned stay reaches TUNED_SETTLE_MS. */
	private tunedSettleTimer: ReturnType<typeof setTimeout> | null = null
	/** Scanner holds per source, so a hop or the restore is never a user tune. */
	private readonly scanHolds = new Map<string, ScanHold>()
	/**
	 * Sources a scanner hold took since the user last settled the VFO on
	 * them: their tuned stays still have priority once released, but earn no
	 * hold release until the user's next settle there ("user", after the
	 * release) starts a fresh stay.
	 */
	private readonly scanTainted = new Set<string>()
	private reconcilingPlacements = false
	/** One band resolution per decoder state, only inside `withBandMemo`. */
	private bandMemo: Map<DecoderState, ResolvedBand> | null = null
	/**
	 * Per decoder instance, a copy (`placementOptionsMemo.copy`) of the
	 * options a placement pass last passed to `updateOptions`; any other
	 * options update drops it, so the next pass passes them again.
	 */
	private readonly placementOptionsApplied = new WeakMap<
		Decoder,
		Readonly<Record<string, unknown>>
	>()
	/** Bumped whenever a decoder state is added to or removed from `decoders`. */
	private decoderSetVersion = 0
	/**
	 * Per source: the due or stale efficiency decoders when its last
	 * evaluation began, and when (see `reviveDueEfficiency`).
	 */
	private readonly efficiencyEvaluations = new Map<
		string,
		{ due: string; atMs: number }
	>()
	private reviveTimer: ReturnType<typeof setTimeout> | null = null
	private reviveTimerAt: number | null = null
	/** A reconciliation was asked for while one ran: run another after it. */
	private reconcileDirty = false
	/** Stage 1 activity ranking: the change subscription, deadline timer and move history. */
	private activityUnsubscribe: (() => void) | null = null
	private activityTimer: ReturnType<typeof setTimeout> | null = null
	private activityTimerAt: number | null = null
	private activityPassTimer: ReturnType<typeof setTimeout> | null = null
	/** idle; scheduled (timer pending); busy (queued on capsWork or running). */
	private activityPassState: "idle" | "scheduled" | "busy" = "idle"
	private activityPassDirty = false
	/** At most this long from an activity notice or deadline to its pass (contract: 250 ms). */
	private static readonly ACTIVITY_PASS_COALESCE_MS = 100
	/** dsd-fme evidence tiers per RF channel (digital memory, escalating no-sync). */
	private readonly dsdChannelTiers = new DsdChannelTiers()
	private digitalMemory?: DsdMemory
	private recalling = true

	async loadDigitalMemory(dir: string, lostOwnership?: () => boolean) {
		if (!this.config.enablement?.activity) return
		const now = () => this.activityMonoNow()
		this.digitalMemory = new DsdMemory(dir, this.log, now, lostOwnership)
		await this.digitalMemory.load()
	}
	/**
	 * The last "connected" event per source (activity clock), one per
	 * configured source; deleted on "source-removed". A no-sync failure needs
	 * a full dwell since max(run start, this reconnect).
	 */
	private readonly sourceConnectedMono = new Map<string, number>()
	/** R2: repeat-and-span evidence of dsd-fme challengers (bounded, same clock). */
	private readonly dsdChallengeEvidence = new DsdChallengeEvidence()
	private activityMoves: { sourceId: string; atMonoMs: number }[] = []
	/** Per placement key: when it was first planned and when it was first seen running. */
	private readonly activitySince = new Map<
		string,
		{
			chosenMonoMs: number
			startedMonoMs: number | null
			cleanSyncMonoMs: number | null
			demoted: boolean
			/**
			 * dsd-fme listened-time cursor (DsdChannelTiers.account): set at the
			 * run's start, advanced by each pass, null once the run stopped.
			 */
			listenCursorMonoMs?: number | null
			liveAtCursor?: boolean
			connectedAtCursor?: boolean
		}
	>()
	private applyingCaps = false
	private healthCheckTimer: ReturnType<typeof setInterval> | null = null
	private sourceManager: SourceManager | null = null
	private sourceRouting: SourceFanoutRouter | null = null
	private ownsSourceRouting = false
	private sourceConnectedHandler: ((sourceId: string) => void) | null = null
	private sourceRemovedHandler: ((sourceId: string) => void) | null = null
	/** Forgets per-source scan state when a source is removed for good. */
	private sourceGoneHandler: ((sourceId: string) => void) | null = null
	/** Pause / resume of a source's feed re-evaluates its decoders ("source-paused"). */
	private sourceFeedHandler: ((sourceId: string) => void) | null = null
	private sourceConnectedEvaluation: ((sourceId: string) => void) | null = null
	private capsChangedHandler:
		| ((sourceId: string, caps: SourceCaps) => void)
		| null = null
	/** Tail of the serial caps worker; each drain runs after the previous one. */
	private capsWork: Promise<void> = Promise.resolve()
	private efficiencyTimer: ReturnType<typeof setTimeout> | null = null
	private lastEfficiencyWarningMs = -Infinity
	private probationPass: Promise<void> | undefined
	private probationRerun = false
	private destroying = false
	private readonly pendingCapsChanges = new Map<
		string,
		PendingSourceEvaluation & { timer: ReturnType<typeof setTimeout> }
	>()
	private readonly bandOverrides: BandOverrideStore
	/**
	 * Sources held by scanner sweeps, keyed by holder (scanner job id);
	 * configured decoders there stay suspended while any holder remains.
	 */
	private readonly heldSources = new Map<string, Set<string>>()
	private static readonly CAPS_CHANGE_DEBOUNCE_MS = CAPS_CHANGE_DEBOUNCE_MS
	/** Optional core channelizer (addendum §4); null keeps the raw fanout path. */
	private channelizer: ChannelProvider | null = null
	/** Optional activity publication; null leaves output handling unchanged. */
	private activityPublisher: ActivityPublisher | null = null
	/** Trust for a call's exact channel, read when the decoder first hears it. */
	callProvenance?: ActivityProvenanceLookup
	private placementVoice?: Pick<
		DigitalVoiceService,
		"preparePlacement" | "attachDecoder" | "removeChannel" | "resetCapture"
	>

	setPlacementVoice(voice: DigitalVoiceService): void {
		this.placementVoice = voice
	}
	/** Review Focus 4: one error line per outage, not one per decoder. */
	private channelizerUnavailableLogged = false
	/** Per source: one pending re-evaluation for decoders held for channelizer-unavailable. */
	private readonly channelRetryTimers = new Map<
		string,
		ReturnType<typeof setTimeout>
	>()
	private static readonly CHANNELIZER_RETRY_MS = 15_000
	private readonly pendingScannerChannels = new Map<
		DecoderState,
		ScannerChannelAttempt
	>()
	private channelInvalidatedHandler: ChannelInvalidatedListener | null = null
	/** `channel-stats` of the provider serving direct decoders: their bytesIn. Subscribed at the first direct grant. */
	private channelStatsSubscription: {
		provider: ChannelProvider
		listener: (stats: ChannelStats) => void
	} | null = null

	private modeFor(state: DecoderState): ResolvedMode {
		const parent = state.parentId ? this.decoders.get(state.parentId) : state
		return (
			parent?.modeOverride ??
			this.config.enablement?.resolveMode(
				parent?.config.id ?? state.config.id,
			) ?? { mode: "auto", source: "default" }
		)
	}

	private isUnavailable(state: DecoderState): boolean {
		const parent = state.parentId ? this.decoders.get(state.parentId) : state
		return (
			parent?.available === false ||
			(parent?.available !== true &&
				(this.config.enablement?.unavailable(
					parent?.config.id ?? state.config.id,
				) ??
					false))
		)
	}

	async applyDecoderMode(id: string, mode: DecoderMode): Promise<void> {
		const state = this.decoders.get(id)
		if (!state || state.owner !== "config" || !this.config.enablement) return
		const previousMode = this.modeFor(state).mode
		state.modeOverride = {
			mode,
			source: this.config.enablement.resolveMode(id).source,
		}
		if (previousMode !== mode)
			this.log.info({ decoderId: id, reasonCode: mode }, "Decoder mode changed")
		if (!this.usesPlacementPlanning(state)) {
			if (mode === "off") await this.stopDecoder(id)
			else if (!state.desiredRunning)
				await this.startDecoder(id, { startMode: "auto" })
			else {
				state.startMode = "auto"
				this.notifyBandplansChanged()
				await this.drainCapsChanges()
			}
			this.emitStatusChanged(state)
			return
		}
		const applying =
			mode === "off"
				? this.stopDecoder(id)
				: this.startDecoder(id, { startMode: "auto" })
		const request = state.parentIntent
		await applying
		if (state.parentIntent === request) this.emitStatusChanged(state)
	}

	/**
	 * The VFO tracker reports a VFO that held its value for VFO_SETTLE_MS,
	 * with the origin of the latest change that moved it there: "user" for
	 * the user's own tuning (REST tuner writes, live audio settings, relay
	 * retunes from SDR++), anything else (a reconnect's baseline reset or
	 * replay, a caps reconcile, the scanner, unknown) is not the user's. A
	 * settled move made by the user into the band of an operator-stopped
	 * `auto` decoder restarts it (see `scannerSettle`, `restartStoppedOnTune`).
	 */
	notifyVfoSettled(
		vfo: PlannerVfo | null,
		origin: VfoChangeOrigin = "other",
	): void {
		const previous = this.settledVfo
		const next = vfo ? { ...vfo } : null
		this.settledVfo = next
		this.vfoSettledAtMs = performance.now()
		this.vfoSettleKind = next ? this.scannerSettle(next, origin) : "other"
		if (next && this.vfoSettleKind === "user") {
			// The user's settle starts the source's stays afresh: earlier ones,
			// tuned before or by a sweep, were dropped while it was tainted.
			this.scanTainted.delete(next.sourceId)
		}
		if (
			next &&
			this.vfoSettleKind === "user" &&
			previous != null &&
			!sameVfo(previous, next)
		)
			this.restartStoppedOnTune(previous, next)
		this.notifyBandplansChanged()
	}

	/**
	 * Whether a settle is the scanner's. A settled VFO move is the user's tune
	 * only when it is "user" and moves a settled VFO: not the first settle
	 * (startup) or one from no VFO (a source back after a disconnect); not a
	 * settle whose latest change had no user origin; not a settle on a source
	 * a scanner sweep holds (a "hop"); not the scanner's "restore", a settle
	 * without a user origin back at the VFO from before the sweep (the restore
	 * retune is written with no user origin). A user-origin settle after the
	 * release is the user's tune however soon it comes. A tune made during a
	 * sweep pre-empts it and counts as the scanner's too: the safe answer
	 * leaves a stopped decoder stopped. The sweep's record is kept until the
	 * restore is observed or the user settles, so a restore reaching the VFO
	 * only on a later connection is still the restore.
	 */
	private scannerSettle(
		next: PlannerVfo,
		origin: VfoChangeOrigin,
	): VfoSettleKind {
		const scan = this.scanHolds.get(next.sourceId)
		if (this.isSourceHeld(next.sourceId)) {
			if (scan) scan.settled = true
			return "hop"
		}
		if (scan?.releasedAtMs !== undefined) {
			// The user's settle after the release is a tune, however soon it comes.
			if (origin === "user") {
				this.scanHolds.delete(next.sourceId)
				return "user"
			}
			if (sameVfo(scan.preHoldVfo, next)) {
				this.scanHolds.delete(next.sourceId)
				return "restore"
			}
			return "other"
		}
		return origin === "user" ? "user" : "other"
	}

	/**
	 * An `auto` decoder the operator stopped restarts when the user tunes into
	 * its band: from outside it (or from another source) to inside it, on its
	 * configured source or, without one, on any. It restarts through the
	 * parent intent with start mode "auto", so it is not pinned and the gate
	 * may still shed it; mode `off` or `always`, YAML `enabled: false` (mode
	 * off), a running decoder or one never stopped by the operator is left as
	 * it is.
	 */
	private restartStoppedOnTune(previous: PlannerVfo, next: PlannerVfo): void {
		if (!this.config.enablement || this.destroying) return
		for (const state of [...this.decoders.values()]) {
			if (
				state.owner !== "config" ||
				state.parentId !== undefined ||
				state.desiredRunning ||
				!state.intentionallyStopped ||
				this.modeFor(state).mode !== "auto" ||
				(state.config.sourceId !== undefined &&
					state.config.sourceId !== next.sourceId)
			)
				continue
			const band = this.resolveBand(state).requirements
			if (
				!bandContainsTuned(band, next.frequencyHz) ||
				(previous.sourceId === next.sourceId &&
					bandContainsTuned(band, previous.frequencyHz))
			)
				continue
			const id = state.config.id
			this.log.info(
				{ decoderId: id, sourceId: next.sourceId },
				"Tuned into the band of a stopped decoder; restarting it",
			)
			void this.startDecoder(id, { startMode: "auto" }).catch(
				(error: unknown) => {
					this.log.warn(
						{ err: safeErrorFields(error), decoderId: id },
						"Restart on tune failed",
					)
				},
			)
		}
	}

	/** Recheck capacity after a live budget change without clearing loss backoff. */
	notifyEfficiencyBudgetChanged(): void {
		if (!this.config.enablement || this.destroying) return
		const now = performance.now()
		for (const state of this.decoders.values()) {
			if (
				state.admission?.admit === false &&
				state.admission.detail === "budget"
			)
				state.admission = { ...state.admission, retryAtMs: now }
		}
		this.notifyBandplansChanged()
	}

	notifyBandplansChanged(): void {
		if (!this.config.enablement || this.destroying) return
		for (const source of this.sourceManager?.getAllStatus() ?? [])
			this.enqueueSourceEvaluation(source.id, {
				caps: this.sourceManager?.getCaps(source.id) ?? null,
				adapt: false,
			})
	}

	readsbRateFacts(sourceId: string): ReadsbRateFacts | null {
		for (const state of this.decoders.values()) {
			if (state.owner !== "config" || state.config.type !== "readsb") continue
			if (this.selectedSourceId(state) !== sourceId) continue
			return {
				mode: this.modeFor(state).mode,
				ownDevice:
					state.decoder.getBandDeclaration?.().ownSource === true ||
					state.decoder.caps.input === "external",
			}
		}
		return null
	}

	/**
	 * The efficiency gate governs built-in catalogue decoders only. A YAML
	 * decoder's placements (origin "config", whatever mode an operator set) are
	 * admitted without a gate verdict and never suspended by probation; their
	 * declared cost still counts in the budget and the efficiency view.
	 * Exception (3.18): generated secondary paging channels (`gated`) are
	 * admitted and probated like catalogue placements.
	 */
	private gateExempt(state: DecoderState): boolean {
		const enablement = this.config.enablement
		if (!enablement || !state.placement || state.placement.gated) return false
		const parent = state.parentId ? this.decoders.get(state.parentId) : state
		return (
			parent?.owner === "config" &&
			!enablement.isCatalogue(parent.originalConfig ?? parent.config)
		)
	}

	/** An `always` decoder's or an operator-started placement: never displaced. */
	private placementPinned(state: DecoderState): boolean {
		const owner = state.parentId ? this.decoders.get(state.parentId) : state
		return (
			owner !== undefined &&
			(this.modeFor(owner).mode === "always" || owner.startMode === "operator")
		)
	}

	/** Whether a planned placement's decoder band holds its source's tuned frequency. */
	private placementTuned(
		placement: WantedPlacement,
		input: TunedView,
	): boolean {
		const parent = this.decoders.get(placement.decoderId)
		// A scanner sweep's hops on a held source are not the user's tuning.
		// Once released, priority follows the current VFO whatever settled it
		// (a hop, the restore or the user); only releasing holds and undoing
		// a Stop wait for the user's settle (`releaseTunedHolds`).
		if (!parent || this.isSourceHeld(placement.sourceId)) return false
		const source = input.sources.find(item => item.id === placement.sourceId)
		return bandContainsTuned(
			this.resolveBand(parent).requirements,
			tunedFrequencyHz(
				placement.sourceId,
				source?.centreHz,
				input.vfo,
				this.sourceRouting?.getDefaultSourceId(),
			),
		)
	}

	/**
	 * A placement that became tuned-band (the operator tuned into its band)
	 * and stayed so for TUNED_SETTLE_MS drops any capacity hold it was
	 * waiting out, so it starts as soon as the source is usable rather than
	 * when an old budget retry expires. A loss backoff (drops, CPU, late
	 * drops) of a stopped placement is forgotten too: the operator asked for
	 * this band. An operator stop or mode off is never overridden here. Each
	 * stay in the band acts once, read against the stays the reconciliations
	 * saw, not the placements' flags, which every probation pass refreshes
	 * through `retuneFlags`. A stay tuned by the settled VFO began
	 * TUNED_SETTLE_MS before its settle report, unless the scanner settled it;
	 * any other stay is timed here and a timer re-runs the reconciliation when
	 * it has lasted long enough. On a source a scanner hold took since the
	 * user's last settle there (`scanTainted`) no stay is kept, so neither a
	 * hop, the restore nor dwell credit from before the sweep releases a
	 * hold: only a stay the user's next settle starts does.
	 */
	private releaseTunedHolds(wanted: readonly WantedPlacement[]): void {
		const gate = this.config.enablement?.gate
		const now = performance.now()
		const episodes = new Map<string, TunedEpisode>()
		let waitMs = Infinity
		// Nothing below adds, removes or re-keys a state.
		const byKey = this.statesByPlacementKey()
		for (const placement of wanted) {
			if (
				placement.tunedBand !== true ||
				this.scanTainted.has(placement.sourceId)
			)
				continue
			const episode = this.tunedEpisodes.get(placement.key) ?? {
				sinceMs:
					this.settledVfo?.sourceId === placement.sourceId &&
					this.vfoSettleKind === "user"
						? Math.min(now, this.vfoSettledAtMs - TUNED_SETTLE_MS)
						: now,
				released: false,
			}
			episodes.set(placement.key, episode)
			if (episode.released) continue
			const state = byKey.get(placement.key)
			// Without a hold to release now there is nothing to wait for: a
			// refusal later in the same stay is not released.
			if (
				!state ||
				state.decoder.getStatus().running ||
				state.admission?.admit !== false
			) {
				episode.released = true
				continue
			}
			const leftMs = episode.sinceMs + TUNED_SETTLE_MS - now
			if (leftMs > 0) {
				waitMs = Math.min(waitMs, leftMs)
				continue
			}
			episode.released = true
			// Acted on now: the source's next revive does not wait out a sample.
			this.efficiencyEvaluations.delete(placement.sourceId)
			// A `cpu` hold survives this forget: the settle releases the backoff,
			// not the hold, which ends only when own CPU releases it or on an
			// operator start (releaseCpuHold).
			gate?.forget(placement.key)
			delete state.efficiencyBackoffMs
			delete state.efficiencyLateShed
			delete state.efficiencyTunedShed
			delete state.efficiencyAttribution
			// Due now rather than gone: it stays a refusal the gate view lists
			// until the source evaluation re-admits or refuses it.
			state.admission = { ...state.admission, retryAtMs: now }
		}
		this.tunedEpisodes = episodes
		this.scheduleTunedSettle(waitMs)
	}

	/**
	 * An operator start of the tuned decoder (its band holds the tuned
	 * frequency, or no other decoder runs): each of its placements the gate
	 * refused for loss (drops, CPU or late drops) has
	 * the shed and its backoff forgotten and falls due now, so the next
	 * evaluation re-admits it on probation. Budget refusals, and an untuned
	 * decoder's placements, keep their state (the start response names why).
	 */
	private clearTunedLossShed(parent: DecoderState): void {
		const gate = this.config.enablement?.gate
		const now = performance.now()
		const tuned = this.tunedView()
		// The only decoder: nothing else runs, so it is protected as tuned.
		const alone = ![...this.decoders.values()].some(
			other =>
				other !== parent &&
				other.parentId !== parent.config.id &&
				other.decoder.getStatus().running,
		)
		for (const state of this.decoders.values()) {
			if (state !== parent && state.parentId !== parent.config.id) continue
			const placement = state.placement
			const admission = state.admission
			if (
				!placement ||
				admission?.admit !== false ||
				(admission.detail !== "drops" &&
					admission.detail !== "cpu" &&
					admission.detail !== "late-drops") ||
				!(
					alone ||
					placement.tunedBand === true ||
					this.placementTuned(placement, tuned)
				)
			)
				continue
			gate?.forget(placement.key)
			delete state.efficiencyBackoffMs
			delete state.efficiencyLateShed
			delete state.efficiencyTunedShed
			delete state.efficiencyAttribution
			// The gate's answer now, so the start reports the real state: due
			// now when it would admit (the next evaluation re-admits it on
			// probation), else its refusal (budget, CPU, source drops or an
			// unsettled source). The evaluation asks again before it starts.
			const running = this.runningPlacements()
			let decision: AdmissionDecision = { admit: true }
			try {
				if (gate)
					decision = gate.admit(
						this.admissionPlacement(placement, running),
						running,
						now,
					)
			} catch {
				/* The evaluation decides. */
			}
			state.admission = decision.admit
				? { admit: false, detail: "unknown", retryAtMs: now }
				: decision
			state.efficiencyCleared = { due: decision.admit ? state.admission : null }
			// Re-admitted on probation: an operator start must not exempt it
			// from the gate, or its own sustained loss would never shed it.
			state.efficiencyOperatorProbation = true
			this.log.info(
				{ decoderId: placement.decoderId, sourceId: placement.sourceId },
				"Operator start cleared an efficiency shed",
			)
		}
	}

	private scheduleTunedSettle(waitMs: number): void {
		if (this.tunedSettleTimer) clearTimeout(this.tunedSettleTimer)
		this.tunedSettleTimer = null
		if (!Number.isFinite(waitMs) || this.destroying) return
		this.tunedSettleTimer = setTimeout(() => {
			this.tunedSettleTimer = null
			this.notifyBandplansChanged()
		}, Math.ceil(waitMs))
		this.tunedSettleTimer.unref()
	}

	/**
	 * Every existing placement takes its tuned-band flag from this plan before
	 * any admission: a newly tuned worker is admitted while the loop below
	 * still holds the old placements, and a stale flag would keep the
	 * previously tuned one from yielding its budget.
	 */
	private refreshTunedFlags(wanted: readonly WantedPlacement[]): void {
		const tuned = new Map(
			wanted.map(placement => [placement.key, placement.tunedBand === true]),
		)
		for (const state of this.decoders.values()) {
			const placement = state.placement
			if (!placement) continue
			const flag = tuned.get(placement.key)
			if (flag === undefined || (placement.tunedBand === true) === flag)
				continue
			if (flag) state.placement = { ...placement, tunedBand: true }
			else {
				// eslint-disable-next-line @typescript-eslint/no-unused-vars
				const { tunedBand, ...plain } = placement
				state.placement = plain
			}
		}
	}

	/**
	 * Before every probation pass (efficiency timer or reconciliation), each
	 * existing placement takes its tuned-band flag from the tuned frequency
	 * now (the planner's filter and predicate), so a pass that sheds on loss
	 * evidence protects the band the operator just tuned rather than the one
	 * tuned at the last reconciliation, even inside the caps debounce.
	 */
	private retuneFlags(input: TunedView): void {
		this.withBandMemo(() => this.retuneFlagsNow(input))
	}

	private retuneFlagsNow(input: TunedView): void {
		for (const state of this.decoders.values()) {
			const placement = state.placement
			if (!placement) continue
			const parent = this.decoders.get(placement.decoderId)
			const flag =
				parent?.owner === "config" &&
				this.modeFor(parent).mode !== "off" &&
				this.placementTuned(placement, input)
			if ((placement.tunedBand === true) === flag) continue
			if (flag) state.placement = { ...placement, tunedBand: true }
			else {
				// eslint-disable-next-line @typescript-eslint/no-unused-vars
				const { tunedBand, ...plain } = placement
				state.placement = plain
			}
		}
	}

	/**
	 * The tuned frequency inputs of `plannerInput` alone (source centres and
	 * the VFO), cheap enough for every efficiency sample.
	 */
	private tunedView(): TunedView {
		const enablement = this.config.enablement!
		return {
			sources: (this.sourceManager?.getAllStatus() ?? []).map(source => ({
				id: source.id,
				centreHz: this.sourceManager?.getCaps(source.id)?.centerFreq ?? null,
			})),
			vfo: this.settledVfo === undefined ? enablement.vfo() : this.settledVfo,
		}
	}

	/**
	 * The fanout branch a placement reads, so late drops are charged to the
	 * placements whose own branch dropped: the channelizer's branch for a
	 * channel, else the decoder's raw branch (none when it is not wired).
	 */
	private placementInputBranch(
		state: DecoderState,
		sourceId: string,
	): Pick<RunningPlacement, "inputBranch"> {
		// A raw branch has its fanout; a channel's id is not a fanout branch.
		if (state.branchId && state.branchFanout)
			return { inputBranch: state.branchId }
		return state.channel || state.branchId
			? { inputBranch: channelizerBranchId(sourceId) }
			: {}
	}

	private runningPlacements(): RunningPlacement[] {
		return [...this.decoders.values()].flatMap(state => {
			const owner = state.parentId ? this.decoders.get(state.parentId) : state
			return state.placement &&
				(state.decoder.getStatus().running ||
					state.processStartPending ||
					(state.admission?.admit === true && state.desiredRunning))
				? [
						{
							...(owner
								? {
										mode: this.modeFor(owner).mode,
										// Re-admitted on probation after an operator cleared its shed.
										startMode: state.efficiencyOperatorProbation
											? ("auto" as const)
											: owner.startMode,
									}
								: {}),
							key: state.placement.key,
							sourceId: state.placement.sourceId,
							reach: state.placement.reach,
							costCores: state.placement.costCores,
							sampleRateHz: state.placement.sampleRateHz,
							...(state.placement.gated ? { gated: true as const } : {}),
							...(state.placement.tunedBand
								? { tunedBand: true as const }
								: {}),
							...this.placementInputBranch(state, state.placement.sourceId),
							admittedAtMs: state.stopping
								? performance.now() - EFFICIENCY_PROBATION_MS
								: (state.admittedAtMs ?? performance.now()),
						},
					]
				: []
		})
	}

	/**
	 * The only running decoder is protected like the tuned one: host
	 * starvation never sheds it, only its own sustained loss. Every placement
	 * of that decoder (one per source or channel) carries the flag; with two
	 * decoders running none does.
	 */
	private protectLone(
		running: readonly RunningPlacement[],
	): RunningPlacement[] {
		const decoderOf = this.placementDecoders()
		const decoders = new Set(running.map(p => decoderOf.get(p.key) ?? p.key))
		return decoders.size === 1
			? running.map(p =>
					p.tunedBand === true ? p : { ...p, tunedBand: true as const },
				)
			: [...running]
	}

	/**
	 * A newcomer as the gate admits it: when no other decoder runs it is the
	 * only decoder (see protectLone), so host starvation does not refuse it
	 * either (`alone`); its other admission rules stay its own.
	 */
	private admissionPlacement(
		placement: WantedPlacement,
		running: readonly RunningPlacement[],
	): WantedPlacement {
		if (placement.tunedBand === true) return placement
		const decoderOf = this.placementDecoders()
		return running.some(
			p => (decoderOf.get(p.key) ?? p.key) !== placement.decoderId,
		)
			? placement
			: { ...placement, alone: true }
	}

	/**
	 * The decoder of each current placement key, from the placement itself:
	 * keys are never parsed, since a source id may contain `#` or `@`. A key
	 * no state holds stands for a decoder of its own.
	 */
	private placementDecoders(): Map<string, string> {
		const decoders = new Map<string, string>()
		for (const state of this.decoders.values())
			if (state.placement)
				decoders.set(state.placement.key, state.placement.decoderId)
		return decoders
	}

	private budgetSettings: EfficiencyBudgetService | undefined

	setEfficiencyBudgetService(service: EfficiencyBudgetService): void {
		this.budgetSettings = service
	}

	efficiencyBudget(): EfficiencyBudgetService | undefined {
		return this.budgetSettings
	}

	efficiencyView(): DecoderEfficiencyView {
		const gate = this.config.enablement?.gate
		if (!gate) return { budgetCores: 0, cpuGuardPercent: 90, sources: [] }
		const mono = performance.now()
		const epoch = Date.now()
		// Malformed or out-of-range deadlines read as none rather than throwing.
		const rebaseCooldown = (value: string | null): string | null => {
			if (!value) return null
			const at = epoch + Date.parse(value) - mono
			const date = new Date(at)
			return Number.isNaN(date.getTime()) ? null : date.toISOString()
		}
		const view = gate.view(
			this.protectLone(this.runningPlacements()),
			[...this.decoders.values()].flatMap(state =>
				state.placement && state.admission?.admit === false
					? [{ placement: state.placement, decision: state.admission }]
					: [],
			),
			performance.now(),
		)
		const configured = (decoderId: string) => {
			const parent = this.decoders.get(decoderId)
			return (
				parent?.owner === "config" &&
				!this.config.enablement!.isCatalogue(
					parent.originalConfig ?? parent.config,
				)
			)
		}
		return {
			...view,
			sources: view.sources.map(source => ({
				...source,
				...(source.lateDrops
					? {
							lateDrops: {
								...source.lateDrops,
								cooldownUntil: rebaseCooldown(source.lateDrops.cooldownUntil),
							},
						}
					: {}),
				admitted: source.admitted.map(placement => {
					if (configured(placement.decoderId)) {
						// A YAML decoder is never gated, so never late-stopped: no L1 excuse applies to it.
						const { hostExcusedLoss: _excuse, ...rest } = placement
						return { ...rest, probation: false, detail: "configured" as const }
					}
					const excuse = placement.hostExcusedLoss
					if (!excuse) return placement
					const since = rebaseCooldown(excuse.since)
					if (since === null) {
						const { hostExcusedLoss: _excuse, ...rest } = placement
						return rest
					}
					return { ...placement, hostExcusedLoss: { ...excuse, since } }
				}),
				blocked: source.blocked.map(placement => ({
					...placement,
					...(placement.retryAt !== undefined
						? {
								retryAt: rebaseCooldown(placement.retryAt),
							}
						: {}),
				})),
			})),
		}
	}

	private scheduleEfficiencyEvaluation(): void {
		if (
			this.efficiencyTimer ||
			this.destroying ||
			!this.config.enablement?.gate
		)
			return
		if (
			![...this.decoders.values()].some(
				state =>
					this.staleEfficiencySuspension(state) ||
					(state.placement &&
						(state.decoder.getStatus().running ||
							(state.desiredRunning && state.admission?.admit === false))),
			)
		)
			return
		this.efficiencyTimer = setTimeout(() => {
			this.efficiencyTimer = null
			const work = this.capsWork.then(async () => {
				if (this.destroying) return
				await this.applyProbation()
				const now = performance.now()
				let due = false
				for (const state of this.decoders.values()) {
					// Nothing else would re-admit it: evaluate it now.
					if (this.staleEfficiencySuspension(state)) due = true
					if (!state.desiredRunning || state.admission?.admit !== false)
						continue
					// A tuned-band refusal is re-checked on every sample: a retry
					// falling due before the next sample is due now, not a sample
					// later.
					if (
						state.placement?.tunedBand === true &&
						state.admission.retryAtMs < now + EFFICIENCY_SAMPLE_MS
					)
						state.admission = {
							...state.admission,
							retryAtMs: Math.min(state.admission.retryAtMs, now),
						}
					if (state.admission.retryAtMs <= now) due = true
				}
				if (due) this.notifyBandplansChanged()
				this.scheduleEfficiencyEvaluation()
			})
			this.capsWork = work.catch(error => {
				this.log.warn(
					{ err: safeErrorFields(error) },
					"Efficiency sampling failed",
				)
			})
		}, EFFICIENCY_SAMPLE_MS)
		this.efficiencyTimer.unref()
	}

	/**
	 * One probation pass at a time. A caller arriving during a pass marks it
	 * dirty and shares its promise, which settles only after one follow-up pass
	 * has read the evidence available at that call; any number of joins during
	 * a pass coalesce into a single rerun.
	 */
	private applyProbation(): Promise<void> {
		if (this.probationPass) {
			this.probationRerun = true
			return this.probationPass
		}
		this.probationPass = (async () => {
			try {
				do {
					this.probationRerun = false
					await this.applyProbationNow()
				} while (this.probationRerun && !this.destroying)
			} finally {
				this.probationPass = undefined
				this.probationRerun = false
			}
		})()
		return this.probationPass
	}

	private async applyProbationNow(): Promise<void> {
		const gate = this.config.enablement?.gate
		if (!gate) return
		this.retuneFlags(this.tunedView())
		const now = performance.now()
		const running = this.runningPlacements()
		// Admission, probation and retry bookkeeping share the monotonic clock.
		// YAML placements are never on probation; their cost still counts for
		// admission through runningPlacements().
		// The only running decoder is protected like the tuned one: host
		// starvation never sheds it, only its own sustained loss.
		// No state is added, removed or re-keyed until the first await below.
		const byKey = this.statesByPlacementKey()
		const exemptKey = (key: string): boolean => {
			const state = byKey.get(key)
			return state !== undefined && this.gateExempt(state)
		}
		const verdicts = gate.probation(
			this.protectLone(running).filter(item => !exemptKey(item.key)),
			now,
		)
		const condemned = new Set(verdicts.map(verdict => verdict.key))
		for (const state of this.decoders.values()) {
			if (
				state.decoder.getStatus().running &&
				state.admittedAtMs !== undefined &&
				(state.efficiencyLateShed ||
					state.efficiencyTunedShed ||
					!(state.placement && condemned.has(state.placement.key))) &&
				now - state.admittedAtMs >=
					(state.efficiencyTunedShed
						? TUNED_RETRY_MAX_MS
						: state.efficiencyLateShed
							? EFFICIENCY_RETRY_MAX_MS
							: EFFICIENCY_PROBATION_MS)
			) {
				// Normal failures reset after 30 s; late-shed history needs 1,800,000 ms
				// since readmission. Earlier failures double 300k -> 600k -> 1.2M -> 1.8M.
				// A tuned shed's history resets after 240,000 ms (30k -> 60k -> 120k -> 240k).
				delete state.efficiencyLateShed
				delete state.efficiencyTunedShed
				delete state.efficiencyBackoffMs
				delete state.efficiencyAttribution
			}
		}
		// Each verdict belongs to the run the gate judged; a suspension awaited
		// below may let another placement stop or restart, so its verdict is
		// applied only while that same run is still live.
		const runningKeys = new Set(running.map(item => item.key))
		const judged = verdicts.flatMap(verdict => {
			if (!runningKeys.has(verdict.key)) return []
			const state = byKey.get(verdict.key)
			return state
				? [
						{
							verdict,
							state,
							admission: state.admission,
							admittedAtMs: state.admittedAtMs,
							run: state.lifecycle?.runGeneration,
						},
					]
				: []
		})
		for (const { verdict, state, admission, admittedAtMs, run } of judged) {
			if (
				this.destroying ||
				this.gateExempt(state) ||
				this.decoders.get(state.config.id) !== state ||
				state.placement?.key !== verdict.key ||
				!state.decoder.getStatus().running ||
				state.suspension !== null ||
				state.admission !== admission ||
				state.admittedAtMs !== admittedAtMs ||
				state.lifecycle?.runGeneration !== run
			)
				continue
			const why = gate.shedAttribution?.(verdict.key)
			const tuned = why?.tuned === true
			delete state.efficiencyCleared
			if (tuned) state.efficiencyTunedShed = true
			if (why) state.efficiencyAttribution = why.attribution
			else delete state.efficiencyAttribution
			if (tuned) gate.noteSuspended(verdict.key, verdict.detail, now, true)
			else gate.noteSuspended(verdict.key, verdict.detail, now)
			// Tuned: 30,000 ms doubling to 240,000 ms; else 300,000 ms doubling to 1,800,000 ms.
			state.efficiencyBackoffMs = lossRetryMs(state.efficiencyBackoffMs, tuned)
			if (verdict.detail === "late-drops") {
				state.efficiencyLateShed = true
				this.log.warn(
					{
						reasonCode: "efficiency-budget",
						detail: "late-drops",
						efficiencyDetail: "late-drops",
						sourceId: state.placement.sourceId,
						decoderId: state.placement.decoderId,
						...(why
							? {
									tuned,
									retryInMs: state.efficiencyBackoffMs,
									...why.attribution,
								}
							: {}),
					},
					"Late drops shed a decoder",
				)
			}
			state.admission = {
				admit: false,
				detail: verdict.detail,
				retryAtMs: now + state.efficiencyBackoffMs,
				...(why ? { cause: why.attribution.cause } : {}),
			}
			delete state.admittedAtMs
			await this.suspend(state, this.assessEligibility(state))
		}
		if (verdicts.length === 0 && now - this.lastEfficiencyWarningMs >= 60_000) {
			const view = this.efficiencyView()
			// The core's own CPU (the gate's classification) is decoder load;
			// host CPU alone is reported as "host-cpu". A gate without cpuState
			// falls back to the view's host CPU.
			let cpuState: ReturnType<NonNullable<typeof gate.cpuState>> = null
			try {
				cpuState = gate.cpuState?.(now) ?? null
			} catch {
				/* Warning only. */
			}
			const cpuDetail = (source: {
				cpu: { percent: number | null; limit: number }
			}): "cpu" | "host-cpu" | null => {
				if (gate.cpuState === undefined)
					return source.cpu.percent !== null &&
						source.cpu.percent > source.cpu.limit
						? "cpu"
						: null
				if (cpuState?.label === "own-over") return "cpu"
				if (
					cpuState?.label === "host-busy" ||
					cpuState?.label === "host-busy-unattributed"
				)
					return "host-cpu"
				return null
			}
			const over = view.sources.filter(
				source =>
					!running.some(
						placement =>
							placement.sourceId === source.sourceId &&
							now - placement.admittedAtMs < EFFICIENCY_PROBATION_MS,
					) &&
					(source.drops === "dropping" || cpuDetail(source) !== null),
			)
			if (over.length > 0) {
				this.lastEfficiencyWarningMs = now
				this.log.warn(
					{
						reasonCode: "efficiency-budget",
						// Drops outrank CPU, as in the gate's own verdicts.
						efficiencyDetail: over.some(source => source.drops === "dropping")
							? "drops"
							: over.some(source => cpuDetail(source) === "cpu")
								? "cpu"
								: "host-cpu",
						...(cpuState === null
							? {}
							: {
									ownCores:
										cpuState.ownCores === null
											? null
											: Math.round(cpuState.ownCores * 1000) / 1000,
									capacityCores: cpuState.capacityCores,
								}),
					},
					"Decoder efficiency drops or CPU limit exceeded",
				)
			}
		}
	}

	/**
	 * The channel bandwidth the planner places this decoder with (its channel request for the
	 * source's capture); undefined when it makes no valid request or throws.
	 */
	private plannedChannelWidthHz(
		state: DecoderState,
		caps: SourceCaps | undefined,
	): number | undefined {
		let request: DecoderChannelRequestResult | undefined
		try {
			request = state.decoder.getChannelRequest?.({
				sampleRateHz: caps?.sampleRate ?? 2_400_000,
				...(caps?.centerFreq !== undefined
					? { centerHz: caps.centerFreq }
					: {}),
			})
		} catch {
			return undefined
		}
		if (!request || "invalid" in request) return undefined
		const width = request.bandwidthHz
		return Number.isFinite(width) && width > 0 ? width : undefined
	}

	private placementViews(parent: DecoderState): DecoderPlacementView[] {
		return [...this.decoders.values()].flatMap(state => {
			const placement = state.placement
			if (
				!placement ||
				(state !== parent && state.parentId !== parent.config.id)
			)
				return []
			let channelWidthHz: number | undefined
			if (placement.reach === "channel") {
				const caps = this.sourceManager?.getCaps(placement.sourceId)
				channelWidthHz =
					this.plannedChannelWidthHz(state, caps) ??
					(state === parent
						? undefined
						: this.plannedChannelWidthHz(parent, caps))
			}
			const own = state.decoder.getStatus()
			const lastEventAt = newestOutput(own.lastOutputAt, state.lastOutputAt)
			return [
				{
					sourceId: placement.sourceId,
					...(placement.channelHz !== null
						? { channelHz: placement.channelHz }
						: {}),
					...(channelWidthHz !== undefined ? { channelWidthHz } : {}),
					reach: placement.reach,
					origin: placement.origin,
					primary: placement.primary,
					running: own.running,
					costCores: placement.costCores,
					// This placement's own worker: what it published, and when last.
					eventsOut: own.stats.eventsOut,
					lastEventAt: lastEventAt?.toISOString() ?? null,
					...(state.suspension
						? {
								suspension: {
									reasonCode: state.suspension
										.reasonCode as DecoderSuspensionReasonCode,
									since: state.suspension.since.toISOString(),
								},
							}
						: {}),
					...(state.admission?.admit === false
						? { efficiencyDetail: state.admission.detail }
						: {}),
					...(placement.activity
						? {
								activity: {
									ranking: placement.activity.ranking,
									...(placement.activity.state !== undefined
										? { state: placement.activity.state }
										: {}),
									...(placement.activity.score !== undefined
										? { score: placement.activity.score }
										: {}),
									...(placement.activity.live !== undefined
										? { live: placement.activity.live }
										: {}),
									...(placement.activity.reasons
										? { reasons: [...placement.activity.reasons] }
										: {}),
								},
							}
						: {}),
				},
			]
		})
	}

	/**
	 * Why a runtime `channelsHz` list would not place channels for this decoder, or null when
	 * it would (or the decoder is unknown). Only catalogue decoders and YAML decoders with
	 * `useChannelizer: true` get channel placements; any other decoder keeps one raw placement
	 * at the capture centre, so a list patched onto it would be stored and never decoded.
	 */
	channelListRefusal(id: string): string | null {
		const state = this.decoders.get(id)
		if (!state) return null
		const config = state.effectiveConfig ?? state.originalConfig ?? state.config
		const catalogue =
			this.config.enablement?.isCatalogue(config) === true ||
			this.config.enablement?.isCatalogue(
				state.originalConfig ?? state.config,
			) === true
		if (catalogue || config.useChannelizer === true) return null
		return "this decoder does not use channel placements (useChannelizer is not true)"
	}

	private configuredChannels(
		config: DecoderConfig,
		centreHz: number | undefined,
	): number[] {
		const channels = config.options["channelsHz"]
		if (Array.isArray(channels))
			return channels.filter(
				(hz): hz is number =>
					typeof hz === "number" && Number.isFinite(hz) && hz > 0,
			)
		const channel = config.options["channelHz"]
		if (typeof channel === "number" && Number.isFinite(channel) && channel > 0)
			return [channel]
		const offset = config.options["offsetHz"]
		if (
			typeof offset === "number" &&
			Number.isFinite(offset) &&
			centreHz !== undefined
		) {
			const hz = centreHz + offset
			if (Number.isFinite(hz) && hz > 0) return [hz]
		}
		return resolveDecoderTargetFrequencies(config) ?? []
	}

	/**
	 * 3.13/3.15: a suspended parent without a placement takes the reason and
	 * band verdict of this plan; a changed reason starts a new interval.
	 */
	private refreshUnplacedSuspension(state: DecoderState): void {
		const prior = state.suspension
		if (
			state.placement ||
			!prior ||
			!state.desiredRunning ||
			isChannelAdmissionReason(prior.reasonCode)
		)
			return
		const eligibility = this.assessEligibility(state)
		state.ratePlan = eligibility.rate
		state.bandPlan = eligibility.band
		if (
			eligibility.blockedBy !== null &&
			eligibility.blockedBy !== prior.reasonCode
		) {
			state.suspension = {
				reasonCode: eligibility.blockedBy,
				since: suspensionSince(prior, eligibility.blockedBy),
			}
			this.emitStatusChanged(state)
		}
	}

	/**
	 * 3.13: a removed placement's channel and adapter options leave the
	 * parent, so its band is assessed from the capture again, not from a
	 * stale channel centre.
	 */
	private restorePlacementOptions(state: DecoderState): void {
		const placement = state.placement
		if (!placement) return
		const original =
			state.effectiveConfig ?? state.originalConfig ?? state.config
		const keys = [
			...Object.keys(placement.options ?? {}),
			...(placement.channelHz !== null ? ["channelHz", "offsetHz"] : []),
		]
		const restored: Record<string, unknown> = {}
		if (state.unplaced === "source-rate-unknown") {
			delete state.inputCaps
			restored["inputCenterFreq"] = undefined
		}
		for (const key of keys) restored[key] = original.options[key]
		const options = { ...state.config.options }
		for (const key of keys)
			if (Object.hasOwn(original.options, key))
				options[key] = original.options[key]
			else delete options[key]
		state.config = { ...state.config, options }
		this.updateDecoderOptions(state.decoder, restored)
	}

	private logPlacement(
		placement: WantedPlacement,
		reasonCode: "started" | "moved" | "removed",
	): void {
		this.log.info(
			{
				decoderId: placement.decoderId,
				sourceId: placement.sourceId,
				placementKey: placement.key,
				channelHz: placement.channelHz,
				reasonCode,
			},
			"Decoder placement changed",
		)
	}

	private plannerInput(): PlannerInput {
		const enablement = this.config.enablement!
		return {
			decoders: [...this.decoders.values()]
				.filter(state => state.owner === "config")
				.map((state, order) => {
					const config =
						state.effectiveConfig ?? state.originalConfig ?? state.config
					const catalogue = enablement.isCatalogue(config)
					const sourceId = this.selectedSourceId(state)
					const caps = sourceId
						? this.sourceManager?.getCaps(sourceId)
						: undefined
					const request = state.decoder.getChannelRequest?.({
						sampleRateHz: caps?.sampleRate ?? 2_400_000,
						...(caps?.centerFreq !== undefined
							? { centerHz: caps.centerFreq }
							: {}),
					})
					const channel =
						request && !("invalid" in request) ? request : undefined
					const lora =
						config.type === "lora-meshtastic"
							? loraCentreReach(config.options, caps)
							: null
					const loraSlots = this.catalogueLoraSlotsOf(state)
					const centreSlots: PlannerCentreSlot[] = []
					for (const slot of loraSlots ?? []) {
						const options = { region: slot.region, frequency: slot.frequency }
						const reach = loraCentreReach(
							{ ...config.options, ...options },
							caps,
						)
						if (reach)
							centreSlots.push({
								slotHz: reach.slotHz,
								passbandHz: reach.passbandHz,
								options,
							})
					}
					const channelCapable = (
						CHANNEL_CAPABLE_TYPES as readonly string[]
					).includes(config.type)
					return {
						id: config.id,
						type: config.type,
						origin: catalogue ? ("catalogue" as const) : ("config" as const),
						order,
						mode: this.modeFor(state).mode,
						startMode: state.startMode,
						configuredSourceId: config.sourceId ?? null,
						input: state.decoder.caps.input,
						band: this.resolveBand(state).requirements,
						bandRegion: this.resolveBand(state).region.code,
						...bandWindow(this.assessBand(state)),
						// 3.13: either opt-out lifts the band policy in planning too.
						...(this.config.bandSuspension && this.decoderBandSuspension(state)
							? {}
							: { bandSuspension: false }),
						followVfo:
							![
								"channelHz",
								"channelsHz",
								"offsetHz",
								"frequency",
								"frequencies",
							].some(key => Object.hasOwn(config.options, key)) &&
							config.frequencies === undefined,
						rawChannelHz: VFO_CHANNEL_TYPES.includes(config.type)
							? readChannelHz(config.options)
							: undefined,
						configuredChannelsHz: this.configuredChannels(
							config,
							caps?.centerFreq,
						),
						reach:
							state.decoder.reach?.() ??
							(channelCapable || config.useChannelizer === true
								? ("channel" as const)
								: config.type === "lora-meshtastic"
									? ("centre" as const)
									: ("raw" as const)),
						channelBandwidthHz: channel?.bandwidthHz ?? 12_500,
						channelTransitionHz: channel?.transitionHz ?? 2_500,
						protocols: Object.hasOwn(DECODER_PROTOCOLS, config.type)
							? (DECODER_PROTOCOLS[
									config.type as keyof typeof DECODER_PROTOCOLS
								] ?? [])
							: [],
						channelPlacements: catalogue || config.useChannelizer === true,
						unavailable: this.isUnavailable(state),
						ownDevice:
							state.decoder.getBandDeclaration?.().ownSource === true ||
							state.decoder.caps.input === "external",
						centreSlotHz:
							config.type === "readsb"
								? {
										minHz: ADSB_FREQUENCY_HZ - READSB_REACH_HZ,
										maxHz: ADSB_FREQUENCY_HZ + READSB_REACH_HZ,
									}
								: (lora?.slotHz ?? null),
						centrePassbandHz: lora?.passbandHz ?? null,
						...(centreSlots.length ? { centreSlots } : {}),
						...(config.type === "rtl433"
							? { channelTargetRateHz: rtl433TargetRateHz(config.options) }
							: {}),
						// 3.18: the pager decoder's paging raster for its region, when
						// at least one of its modes is a paging mode.
						...(config.type === "multimon-ng" &&
						multimonHasPaging(config.options["modes"])
							? {
									pagingRaster: pagingRasterRanges(
										this.resolveBand(state).region.code,
									),
								}
							: {}),
					}
				}),
			sources: (this.sourceManager?.getAllStatus() ?? []).map(
				(source, order) => {
					const caps = this.sourceManager?.getCaps(source.id)
					const config = this.sourceManager?.getConfig?.(source.id)
					const exclusive = this.sourceManager
						?.getSourceAssignments?.(source.id)
						.find(assignment => assignment.wantsExclusiveSource)
					return {
						id: source.id,
						caps,
						centreHz: caps?.centerFreq ?? null,
						sampleRateHz: caps?.sampleRate ?? null,
						usableFraction: USABLE_WINDOW_FRACTION,
						dedicatedScanner: config?.scanner?.role === "dedicated",
						held: this.isSourceHeld(source.id),
						reservedBy: exclusive?.decoderId ?? null,
						channelizerAvailable: this.channelizer !== null,
						order,
					}
				},
			),
			vfo: this.settledVfo === undefined ? enablement.vfo() : this.settledVfo,
			bandplanChannels: enablement.bandplanChannels,
			...(enablement.bandplanRangeContains
				? { bandplanRangeContains: enablement.bandplanRangeContains }
				: {}),
			maxBandplanChannels: enablement.maxBandplanChannels,
		}
	}

	/** Workers (states with a parent) by placement key, in insertion order. */
	private workersByPlacementKey(): {
		version: number
		byKey: Map<string, DecoderState[]>
	} {
		const byKey = new Map<string, DecoderState[]>()
		for (const state of this.decoders.values()) {
			const key = state.placement?.key
			if (key === undefined || state.parentId === undefined) continue
			const list = byKey.get(key)
			if (list) list.push(state)
			else byKey.set(key, [state])
		}
		return { version: this.decoderSetVersion, byKey }
	}

	/**
	 * The first state holding each placement key, in insertion order: what
	 * `[...decoders.values()].find(s => s.placement?.key === key)` returns,
	 * for a synchronous section that adds, removes and re-keys nothing.
	 */
	private statesByPlacementKey(): Map<string, DecoderState> {
		const byKey = new Map<string, DecoderState>()
		for (const state of this.decoders.values()) {
			const key = state.placement?.key
			if (key !== undefined && !byKey.has(key)) byKey.set(key, state)
		}
		return byKey
	}

	/**
	 * Passes a placed state's options to its decoder unless they are the
	 * options the last pass passed to this decoder instance, unchanged
	 * (`placementOptionsMemo.same`) and with no other options update in
	 * between: a repeated merge of the same options is a no-op, and every
	 * `onOptionsUpdated` only re-parses the merged options. Each pass builds
	 * a fresh options object, so object identity proves nothing: the
	 * unchanged case is one walk over the options against the recorded copy,
	 * and only a pass that passes them copies them.
	 */
	private applyPlacementOptions(state: DecoderState): void {
		const options = state.config.options
		const last = this.placementOptionsApplied.get(state.decoder)
		if (last !== undefined && placementOptionsMemo.same(last, options)) return
		this.placementOptionsApplied.delete(state.decoder)
		// Copied before the decoder sees them, as they are passed.
		const copy = placementOptionsMemo.copy(options)
		state.decoder.updateOptions(options)
		if (copy !== null) this.placementOptionsApplied.set(state.decoder, copy)
	}

	/** Every options update but the placement pass's own: the next pass passes them again. */
	private updateDecoderOptions(
		decoder: Decoder,
		updates: Record<string, unknown>,
	): void {
		this.placementOptionsApplied.delete(decoder)
		decoder.updateOptions(updates)
	}

	/**
	 * Runs placement passes until none was asked for during the last one, so a
	 * request that arrives mid-pass is never dropped (bounded; a remaining
	 * request is queued as a source evaluation).
	 */
	private async reconcilePlacements(evaluatedSourceId?: string): Promise<void> {
		if (!this.config.enablement || this.destroying) return
		if (this.reconcilingPlacements) {
			this.reconcileDirty = true
			return
		}
		try {
			for (let pass = 0; pass < 4; pass++) {
				this.reconcileDirty = false
				await this.reconcilePlacementsPass()
				if (!this.reconcileDirty || this.destroying) return
			}
			this.reconcileDirty = false
			this.notifyBandplansChanged()
		} finally {
			this.reviveDueEfficiency(evaluatedSourceId)
		}
	}

	/**
	 * Suspended for the efficiency gate while holding no refusal from it, so
	 * the gate does not list it as blocked and no retry is pending: nothing
	 * would re-admit it, so it must be evaluated.
	 */
	private staleEfficiencySuspension(state: DecoderState): boolean {
		return (
			state.suspension?.reasonCode === "efficiency-budget" &&
			state.admission?.admit !== false &&
			this.awaitsEfficiency(state)
		)
	}

	/** Wanted, not running and not in a suspend or resume transition. */
	private awaitsEfficiency(state: DecoderState): boolean {
		return (
			state.transition === null &&
			state.desiredRunning &&
			!state.intentionallyStopped &&
			!state.decoder.getStatus().running
		)
	}

	/**
	 * The suspended decoders of each source whose efficiency refusal is due,
	 * or that hold none (stale), by id in insertion order.
	 */
	private dueEfficiencyBySource(now: number): Map<string, string[]> {
		const bySource = new Map<string, string[]>()
		for (const state of this.decoders.values()) {
			if (
				!this.staleEfficiencySuspension(state) &&
				!(
					state.suspension !== null &&
					state.admission?.admit === false &&
					state.admission.retryAtMs <= now &&
					this.awaitsEfficiency(state)
				)
			)
				continue
			const sourceId = this.selectedSourceId(state)
			if (sourceId === undefined) continue
			const ids = bySource.get(sourceId)
			if (ids) ids.push(state.config.id)
			else bySource.set(sourceId, [state.config.id])
		}
		return bySource
	}

	/**
	 * Queues a source evaluation (re-admission or a fresh refusal) for every
	 * suspended decoder whose refusal is due, or that holds none, except on
	 * the source the caller evaluates itself next: a pass that released a
	 * tuned-band hold is acted on now, not at the next sample.
	 *
	 * A request joins an evaluation already queued for the source (it starts
	 * after this request) and never postpones its debounce. A source whose
	 * due set is the one its last evaluation began with is queued again only
	 * EFFICIENCY_REVIVE_MS after that evaluation began (a timer asks then), so
	 * passes every 250 ms cost at most one evaluation per source per sample,
	 * and while they run a due refusal is asked again within
	 * EFFICIENCY_SAMPLE_MS (without passes the sampling timer asks: within a
	 * sample plus the caps debounce). Both bounds end where the evaluation is
	 * queued for the serial caps worker: other sources' evaluations queued
	 * ahead run first. A changed set (a decoder newly due) is queued at once.
	 * Caps changes keep re-arming the manager's one debounce, so a stream of
	 * them under it holds every source's evaluation until it stops.
	 */
	private reviveDueEfficiency(evaluatedSourceId?: string): void {
		if (this.destroying) return
		const now = performance.now()
		let wakeAt = Infinity
		for (const [sourceId, ids] of this.dueEfficiencyBySource(now)) {
			if (sourceId === evaluatedSourceId) continue
			const caps = this.sourceManager?.getCaps(sourceId)
			if (!caps) continue
			// Queued already: join it (it starts after this request).
			const waitMs = this.pendingCapsChanges.has(sourceId)
				? 0
				: efficiencyReviveWaitMs(
						this.efficiencyEvaluations.get(sourceId),
						JSON.stringify(ids),
						now,
					)
			if (waitMs > 0) {
				wakeAt = Math.min(wakeAt, now + waitMs)
				continue
			}
			this.enqueueSourceEvaluation(sourceId, { caps, adapt: false })
		}
		this.scheduleRevive(wakeAt)
	}

	/** One timer for the earliest deferred revive; it asks again when it fires. */
	private scheduleRevive(at: number): void {
		if (!Number.isFinite(at) || this.destroying) return
		if (
			this.reviveTimer &&
			this.reviveTimerAt !== null &&
			this.reviveTimerAt <= at
		)
			return
		if (this.reviveTimer) clearTimeout(this.reviveTimer)
		this.reviveTimerAt = at
		this.reviveTimer = setTimeout(
			() => {
				this.reviveTimer = null
				this.reviveTimerAt = null
				this.reviveDueEfficiency()
			},
			Math.max(0, Math.ceil(at - performance.now())),
		)
		this.reviveTimer.unref?.()
	}

	/** An evaluation of `sourceId` begins now with its current due set. */
	private noteEfficiencyEvaluation(sourceId: string): void {
		const now = performance.now()
		this.efficiencyEvaluations.set(sourceId, {
			due: JSON.stringify(this.dueEfficiencyBySource(now).get(sourceId) ?? []),
			atMs: now,
		})
	}

	private async reconcilePlacementsPass(): Promise<void> {
		const enablement = this.config.enablement
		if (!enablement || this.reconcilingPlacements || this.destroying) return
		this.reconcilingPlacements = true
		try {
			await this.applyProbation()
			// One synchronous section: one band resolution per decoder for the
			// planner input, the tuned order and the hold release.
			const { plan, wanted } = this.withBandMemo(() => {
				const input = this.withActivity(this.plannerInput())
				const plan = enablement.planner(input)
				// Tuned band: placements whose decoder's band holds the tuned
				// frequency are admitted first and shed last.
				const wanted = prioritiseTuned(
					plan.wanted.filter(placement => {
						const parent = this.decoders.get(placement.decoderId)
						return (
							parent?.owner === "config" && this.modeFor(parent).mode !== "off"
						)
					}),
					placement => this.placementTuned(placement, input),
				)
				this.releaseTunedHolds(wanted)
				this.refreshTunedFlags(wanted)
				return { plan, wanted }
			})
			// Read-only lookups over the plan (it does not change below), each
			// keeping the first match in plan order, as the scans did.
			const secondaryKeys = new Set<string>()
			const vfoSecondaries = new Map<string, WantedPlacement[]>()
			const primaries = new Map<string, WantedPlacement>()
			for (const placement of wanted) {
				if (placement.primary) {
					if (!primaries.has(placement.decoderId))
						primaries.set(placement.decoderId, placement)
					continue
				}
				secondaryKeys.add(placement.key)
				if (placement.origin !== "vfo") continue
				const list = vfoSecondaries.get(placement.decoderId)
				if (list) list.push(placement)
				else vfoSecondaries.set(placement.decoderId, [placement])
			}
			const victimKeys = new Set(
				(plan.activity?.moves ?? []).map(move => move.fromKey),
			)
			if (plan.activity) {
				for (const move of plan.activity.moves) {
					this.activityMoves.push({
						sourceId: move.sourceId,
						atMonoMs: move.atMonoMs,
					})
					const group = dsdGroupKey(move.decoderId, move.sourceId)
					if (move.kind === "analog-try")
						this.dsdChannelTiers.noteAnalogRetry(group, move.atMonoMs)
					// A move without a lane (an older plan) counts as a retry: the
					// longer gap, fail safe.
					const lane = move.lane ?? "retry"
					if (move.kind === "burst-trial")
						this.dsdChannelTiers.noteTrial(
							group,
							`burst:${lane}`,
							move.atMonoMs,
						)
					if (move.trial)
						this.dsdChannelTiers.noteTrial(
							group,
							`trial:${lane}`,
							move.atMonoMs,
						)
					if (move.kind === "reclaim") {
						const key = dsdTierKey(move.decoderId, move.sourceId, move.toHz)
						if (key !== null)
							this.dsdChannelTiers.noteReclaim(key, move.atMonoMs)
					}
				}
				// An activity move hands the victim's earned probation to its
				// replacement before the victim is removed below.
				for (const placement of wanted)
					if (placement.movedFrom)
						enablement.gate?.inherit?.(placement.movedFrom, placement.key)
				for (const move of plan.activity.moves)
					this.log.info(
						{
							decoderId: move.decoderId,
							sourceId: move.sourceId,
							fromHz: move.fromHz,
							toHz: move.toHz,
							...(move.kind ? { kind: move.kind } : {}),
							reasonCode: "activity-move",
						},
						"Decoder channel follows activity",
					)
				this.scheduleActivityDeadline(plan.activity.nextEvaluationMonoMs)
			}
			let victims: DecoderState[] | undefined
			for (const worker of [...this.decoders.values()]) {
				if (
					worker.owner !== "placement" ||
					// A worker holds only a secondary: when its channel becomes the
					// primary (the parent's), it goes, so no channel is decoded twice.
					(worker.placement !== undefined &&
						secondaryKeys.has(worker.placement.key)) ||
					(worker.placement !== undefined &&
						this.isSourceHeld(worker.placement.sourceId))
				)
					continue
				const moved =
					worker.parentId === undefined
						? undefined
						: vfoSecondaries
								.get(worker.parentId)
								?.find(
									placement =>
										worker.placement?.origin === "vfo" &&
										placement.sourceId === worker.placement.sourceId &&
										placement.channelHz !== worker.placement.channelHz,
								)
				if (moved && worker.channel && worker.decoder.getStatus().running) {
					const provider = worker.channel.provider as ChannelProvider & {
						retuneChannel?: (
							sourceId: string,
							channelId: string,
							centerHz: number,
						) => Promise<"retuned" | "refused">
					}
					if (provider.retuneChannel && moved.channelHz !== null) {
						let verdict: "retuned" | "refused" = "refused"
						try {
							verdict = await provider.retuneChannel(
								moved.sourceId,
								worker.channel.channelId,
								moved.channelHz,
							)
						} catch (error) {
							this.log.warn(
								{ err: safeErrorFields(error) },
								"Placement retune failed",
							)
						}
						if (this.decoders.get(worker.config.id) !== worker) continue
						if (verdict === "retuned") {
							const previousId = worker.config.id
							this.decoders.delete(previousId)
							this.decoderSetVersion++
							this.emit("decoder:placement-removed", worker.config.id)
							this.sourceManager?.unassignDecoder(worker.config.id)
							worker.config = { ...worker.config, id: moved.key }
							this.decoders.set(moved.key, worker)
							this.decoderSetVersion++
							this.logPlacement(moved, "moved")
							worker.placement = moved
							this.reserveSource(worker)
							worker.config.options = {
								...worker.config.options,
								channelHz: moved.channelHz,
							}
							this.updateDecoderOptions(worker.decoder, {
								channelHz: moved.channelHz,
							})
							this.startMovedListening(worker, previousId)
							continue
						}
					}
				}
				if (worker.placement) this.logPlacement(worker.placement, "removed")
				// A dsd-fme activity victim stops fast: its replacement starts only
				// after it exited (SIGTERM, SIGKILL after 1,000 ms). A victim
				// already stopping has its pending kill brought forward to 1 s
				// after its SIGTERM.
				const fastStop =
					worker.config.type === "dsd-fme" &&
					worker.placement !== undefined &&
					victimKeys.has(worker.placement.key)
				// A removal left pending (DECODER_STOP_PENDING) keeps the short
				// kill for the stop that arms it; other outcomes restore 5 s.
				if (fastStop) (victims ??= []).push(worker)
				else await this.removeDecoder(worker.config.id)
			}
			// Share one stop interval across simultaneous returns. Even on failure,
			// drain every stop before leaving this pass or admitting replacements.
			if (victims) {
				const results = await Promise.allSettled(
					victims.map(async worker => {
						const id = worker.config.id
						if (this.decoders.get(id) !== worker) return
						await stopDecoderWithKill(
							worker.decoder,
							DSD_VICTIM_STOP_KILL_MS,
							() => this.removeDecoder(id),
						)
					}),
				)
				for (const result of results)
					if (result.status === "rejected") throw result.reason
			}
			for (const parent of [...this.decoders.values()]) {
				if (parent.owner !== "config") continue
				const parentIntent = parent.parentIntent
				const primary = primaries.get(parent.config.id)
				const reason = plan.unplaced.get(parent.config.id)
				if (reason !== undefined) parent.unplaced = reason
				else delete parent.unplaced
				if (!primary) this.refreshUnplacedSuspension(parent)
				if (
					!primary &&
					parent.placement &&
					!this.isSourceHeld(parent.placement.sourceId)
				) {
					if (parent.decoder.getStatus().running || parent.lifecycle?.pending) {
						await this.stopPlacement(parent)
						if (parent.parentIntent !== parentIntent) continue
						if (parent.decoder.getStatus().running || parent.lifecycle?.pending)
							continue
					}
					enablement.gate?.forget(parent.placement.key)
					this.logPlacement(parent.placement, "removed")
					this.restorePlacementOptions(parent)
					delete parent.efficiencyBackoffMs
					delete parent.efficiencyLateShed
					delete parent.efficiencyTunedShed
					delete parent.efficiencyAttribution
					delete parent.admission
					delete parent.admittedAtMs
					delete parent.placement
					delete parent.lifecycle
					if (parent.desiredRunning) {
						const eligibility = this.assessEligibility(parent)
						if (eligibility.blockedBy) await this.suspend(parent, eligibility)
					}
				}
			}
			// Workers by placement key, in insertion order: rebuilt whenever a
			// decoder state was added or removed (a registration here, or any
			// await below), and re-checked on use, so a lookup picks what the
			// scan over every decoder picked (the first match in insertion order).
			let workers = this.workersByPlacementKey()
			for (const placement of wanted) {
				const parent = this.decoders.get(placement.decoderId)
				if (!parent || this.modeFor(parent).mode === "off") continue
				const parentIntent = parent.parentIntent
				if (workers.version !== this.decoderSetVersion)
					workers = this.workersByPlacementKey()
				let state = placement.primary
					? parent
					: workers.byKey
							.get(placement.key)
							?.find(
								worker =>
									worker.parentId === placement.decoderId &&
									worker.placement?.key === placement.key,
							)
				if (!state) {
					if (!parent.desiredRunning) continue
					const config =
						parent.effectiveConfig ?? parent.originalConfig ?? parent.config
					let child: DecoderConfig = {
						...config,
						id: placement.key,
						sourceId: placement.sourceId,
						useChannelizer: placement.reach === "channel",
						options: {
							...config.options,
							...placement.options,
							...(placement.channelHz !== null
								? { channelHz: placement.channelHz }
								: {}),
						},
					}
					const voice =
						child.type === "dsd-fme" ? this.placementVoice : undefined
					if (voice) {
						child = await voice.preparePlacement(child, parent.config.id)
						if (
							this.destroying ||
							parent.parentIntent !== parentIntent ||
							this.decoders.get(parent.config.id) !== parent
						) {
							await voice.removeChannel(child.id)
							continue
						}
					}
					try {
						const decoder = this.registerDecoder(child, null, parent.config.id)
						voice?.attachDecoder(child.id, decoder)
					} catch (err) {
						await voice?.removeChannel(child.id)
						throw err
					}
					state = this.decoders.get(placement.key)!
					state.desiredRunning = parent.desiredRunning
					state.intentionallyStopped = parent.intentionallyStopped
				}
				const rawOffsetHz =
					placement.reach === "raw" && placement.channelHz !== null
						? placement.channelHz -
							(this.sourceManager?.getCaps(placement.sourceId)?.centerFreq ??
								placement.channelHz)
						: undefined
				const optionsChanged =
					state.placement !== undefined &&
					placementOptionsKey(state.placement.options) !==
						placementOptionsKey(placement.options)
				let moved =
					state.placement !== undefined &&
					((state.rawMixerStale && state.decoder.getStatus().running) ||
						state.placement.key !== placement.key ||
						state.placement.channelHz !== placement.channelHz ||
						optionsChanged ||
						(rawOffsetHz !== undefined &&
							state.config.options["offsetHz"] !== rawOffsetHz))
				// A configured VFO move, or (3.16) a band channel whose centre moved at
				// the same rate, retunes in place; a changed rate restarts once.
				// rtl433 is excluded: its `-f` is the channel centre, so a moved
				// channel restarts it with the new reference instead.
				const sameRateMove =
					state.config.type !== "rtl433" &&
					state.placement?.origin === "band" &&
					placement.origin === "band" &&
					state.placement.reach === "channel" &&
					placement.reach === "channel" &&
					!optionsChanged &&
					placement.options !== undefined
				if (
					moved &&
					((this.gateExempt(state) &&
						state.placement?.origin === "vfo" &&
						placement.origin === "vfo") ||
						sameRateMove) &&
					state.channel &&
					state.decoder.getStatus().running &&
					placement.channelHz !== null &&
					state.placement?.sourceId === placement.sourceId
				) {
					const provider = state.channel.provider as ChannelProvider & {
						retuneChannel?: (
							sourceId: string,
							channelId: string,
							centerHz: number,
						) => Promise<"retuned" | "refused">
					}
					try {
						if (
							(await provider.retuneChannel?.(
								placement.sourceId,
								state.channel.channelId,
								placement.channelHz,
							)) === "retuned"
						) {
							if (parent.parentIntent !== parentIntent || this.destroying)
								continue
							this.logPlacement(placement, "moved")
							if (state.placement && state.placement.key !== placement.key) {
								enablement.gate?.forget(state.placement.key)
								// The gate restarts this placement's history; the manager's must match.
								delete state.efficiencyBackoffMs
								delete state.efficiencyLateShed
								delete state.efficiencyTunedShed
								delete state.efficiencyAttribution
							}
							state.placement = placement
							this.startMovedListening(state)
							moved = false
						}
					} catch (error) {
						this.log.warn(
							{ err: safeErrorFields(error) },
							"Placement retune failed",
						)
					}
				}
				const wasWanted = state.desiredRunning
				if (moved && state.placement) {
					enablement.gate?.forget(state.placement.key)
					delete state.efficiencyBackoffMs
					delete state.efficiencyLateShed
					delete state.efficiencyTunedShed
					delete state.efficiencyAttribution
					delete state.admission
					delete state.admittedAtMs
				}
				if (moved && state.decoder.getStatus().running) {
					state.intentionallyStopped = true
					await this.stopPlacement(state)
					if (parent.parentIntent !== parentIntent) continue
					this.unwireDecoderFromFanout(state)
					state.intentionallyStopped = false
				}
				if (state.owner === "config" && !state.originalConfig)
					state.originalConfig = state.config
				const original =
					state.effectiveConfig ?? state.originalConfig ?? state.config
				state.config = {
					...original,
					id: state.config.id,
					sourceId: placement.sourceId,
					useChannelizer: placement.reach === "channel",
					options: {
						...original.options,
						...placement.options,
						...(placement.channelHz !== null
							? {
									channelHz: placement.channelHz,
									...(rawOffsetHz !== undefined
										? { offsetHz: rawOffsetHz }
										: {}),
								}
							: {}),
					},
				}
				this.applyPlacementOptions(state)
				if (!state.placement || moved)
					this.logPlacement(placement, moved ? "moved" : "started")
				// A worker found above keeps its key; a new one was registered,
				// which bumped the version, so the next lookup rebuilds the index.
				state.placement = placement
				delete state.unplaced
				if (
					!state.decoder.getStatus().running &&
					parent.desiredRunning &&
					!parent.intentionallyStopped
				) {
					// A due refusal is cleared only by the start below or the source
					// evaluation, which re-admit or refuse it again: cleared here, a
					// suspended decoder would keep its suspension with no refusal.
					// A moved placement with a crash retry pending waits for that retry,
					// which starts it with the options set above (backoff honoured).
					// An exit still waiting for its channel's fate (direct input) is such a retry not yet scheduled.
					const retryPending =
						moved &&
						(state.restartTimer !== null ||
							state.restartRunning === true ||
							state.direct?.phase === "exit-pending")
					// A wanted worker whose start was already refused (suspended
					// before its lifecycle exists) is not started again on every
					// pass: the source evaluation resumes it once the reason
					// clears (hold release, caps change, due efficiency refusal).
					const refused =
						wasWanted && !state.lifecycle && state.suspension !== null
					if (
						!retryPending &&
						((state.owner === "placement" &&
							(!wasWanted || (!state.lifecycle && !refused))) ||
							moved)
					) {
						// A move is not a new start: crash accounting survives it.
						if (moved) state.keepFailureAccounting = true
						try {
							await this.startDecoderNow(
								state.config.id,
								{ startMode: parent.startMode },
								() =>
									parent.parentIntent === parentIntent && parent.desiredRunning,
							)
						} catch (error) {
							if (!moved) throw error
							// A rejected restart may emit no exit. Use the usual backoff
							// and keep wiring the other placements on this receiver.
							if (!state.restartTimer && parent.parentIntent === parentIntent)
								this.handleDecoderExit(state, null, null)
						} finally {
							state.keepFailureAccounting = false
						}
					}
				}
			}
		} finally {
			this.reconcilingPlacements = false
			if (this.config.enablement?.activity)
				this.refreshActivitySince(this.activityMonoNow())
			this.scheduleEfficiencyEvaluation()
		}
	}

	private onChannelsInvalidated(
		provider: ChannelProvider,
		sourceId: string,
		generation: number,
		channelIds: string[],
		cause?: string,
	): void {
		// Capture pending identities first, before any adopted-channel listener can reenter.
		for (const attempt of this.pendingScannerChannels.values()) {
			if (
				attempt.provider !== provider ||
				attempt.sourceId !== sourceId ||
				attempt.terminal
			)
				continue
			for (const id of channelIds) {
				const key = JSON.stringify([generation, id])
				if (attempt.invalidated.has(key)) continue
				if (attempt.invalidated.size === 64) {
					this.cancelScannerChannelAttempt(attempt.state, attempt)
					break
				}
				attempt.invalidated.add(key)
			}
		}
		// Direct decoders learn why their input ended in this same turn, before the claim below takes the channel. The
		// match is by (generation, id), which a centre move with the process kept reuses; ChannelizerManager reports a
		// late `client-gone` or socket error only for an id still in its open table (and its own socket), and grants
		// the id again only after the old `closed`, so an old channel's terminal event never reaches the new grant.
		const directEnded: Array<{ state: DecoderState; hold: boolean }> = []
		for (const state of [...this.decoders.values()]) {
			const ref = state.direct?.ref
			if (
				!ref ||
				state.channel !== ref ||
				ref.provider !== provider ||
				ref.sourceId !== sourceId ||
				ref.generation !== generation ||
				!channelIds.includes(ref.channelId)
			)
				continue
			const followUp = this.directChannelEnded(state, cause)
			if (followUp) directEnded.push({ state, hold: followUp === "hold" })
		}
		let affected = false
		const claimed: Array<{ state: DecoderState; ref: OpenChannelRef }> = []
		const bindings = [...this.decoders.values()].map(state => ({
			state,
			ref: state.channel,
		}))
		for (const { state, ref } of bindings) {
			if (
				!ref ||
				state.channel !== ref ||
				ref.provider !== provider ||
				ref.sourceId !== sourceId ||
				ref.generation !== generation ||
				!channelIds.includes(ref.channelId)
			)
				continue
			if (state.owner !== "scanner") affected = true
			this.claimChannel(state, ref, false)
			claimed.push({ state, ref })
		}
		for (const { state, ref } of claimed) this.finishChannelDrop(state, ref)
		for (const { state, hold } of directEnded)
			this.directExpectedExit(state, hold)
		// The serial worker restarts stale decoders (handleCapsChange); a
		// rejection there becomes a suspension, a later usable centre resumes.
		if (affected) this.recheckStaleChannel(sourceId)
	}

	constructor(
		registry: DecoderRegistry,
		fanout: FanoutManager,
		logger: Logger,
		config?: Partial<DecoderManagerConfig>,
		bandOverrides?: BandOverrideStore,
	) {
		super()
		this.registry = registry
		this.fanout = fanout
		this.log = createComponentLogger(logger, "DecoderManager")
		this.config = { ...DEFAULT_CONFIG, ...config }
		// Read (and validate) WAVEKIT_CHANNEL_INPUT now: an unknown value is a ConfigValidationError at startup, never
		// a silent fallback at the first channel decoder's start.
		if (this.config.channelInput === undefined)
			processChannelInputMode(this.log)
		this.bandOverrides = bandOverrides ?? BandOverrideStore.inMemory(logger)
		const activity = this.config.enablement?.activity
		if (activity) {
			try {
				this.activityUnsubscribe = activity.port.subscribe(() => {
					this.requestActivityPass()
				})
			} catch (error) {
				this.log.warn(
					{ err: safeErrorFields(error) },
					"Channel activity subscription failed",
				)
			}
		}

		// Start periodic health checks (Requirements 20.1, 20.2, 20.3, 20.4)
		this.startHealthChecks()
	}

	private activityMonoNow(): number {
		const read = this.config.enablement?.activity?.monoNow
		try {
			return read ? read() : performance.now()
		} catch {
			return performance.now()
		}
	}

	/**
	 * Stage 1: refreshes the dwell clock of every activity decoder placement
	 * (first planned, first seen running) and drops keys no longer present.
	 */
	private refreshActivitySince(now: number): void {
		const present = new Set<string>()
		for (const state of this.decoders.values()) {
			const placement = state.placement
			if (!placement || !isActivityDecoder(state.config.type)) continue
			present.add(placement.key)
			const since = this.activitySince.get(placement.key)
			const running = state.decoder.getStatus().running
			if (!since)
				this.activitySince.set(placement.key, {
					chosenMonoMs: now,
					startedMonoMs: running ? now : null,
					cleanSyncMonoMs: null,
					demoted: false,
					listenCursorMonoMs: running ? now : null,
					liveAtCursor: false,
					connectedAtCursor:
						this.sourceManager?.getStatus(placement.sourceId)?.connected ===
						true,
				})
			else if (running && since.startedMonoMs === null) {
				since.startedMonoMs = now
				since.listenCursorMonoMs ??= now
			} else if (!running && !state.processStartPending) {
				since.startedMonoMs = null
				since.cleanSyncMonoMs = null
				since.demoted = false
				since.listenCursorMonoMs = null
			}
		}
		for (const key of this.activitySince.keys())
			if (!present.has(key)) this.activitySince.delete(key)
	}

	/**
	 * dsd-fme listened-time tick of one running placement
	 * (DsdChannelTiers.account): from max(cursor, run start or last reconnect
	 * + DSD_LISTEN_WARMUP_MS) to now, counted only when the source was
	 * connected at the cursor and now, energized only when the channel was
	 * live at both. True when the channel decayed (its tier changed).
	 */
	private dsdListenTick(
		state: DecoderState,
		now: number,
		live: boolean,
	): boolean {
		const placement = state.placement
		if (state.config.type !== "dsd-fme" || !placement) return false
		const since = this.activitySince.get(placement.key)
		const cursor = since?.listenCursorMonoMs
		if (!since || cursor === null || cursor === undefined) return false
		const tierKey = dsdTierKey(
			placement.decoderId,
			placement.sourceId,
			placement.channelHz ?? Number.NaN,
		)
		const connected =
			this.sourceManager?.getStatus(placement.sourceId)?.connected === true
		const listenFrom =
			Math.max(
				since.startedMonoMs ?? cursor,
				this.sourceConnectedMono.get(placement.sourceId) ??
					Number.NEGATIVE_INFINITY,
			) + DSD_LISTEN_WARMUP_MS
		const changed =
			tierKey !== null &&
			since.connectedAtCursor === true &&
			connected &&
			this.dsdChannelTiers.account(
				tierKey,
				Math.max(cursor, listenFrom),
				now,
				since.liveAtCursor === true && live,
			)
		if (changed) this.digitalMemory?.forget(tierKey)
		since.listenCursorMonoMs = now
		since.liveAtCursor = live
		since.connectedAtCursor = connected
		return changed
	}

	/** A dsd-fme run stopped or exited: its listened time up to now counts (not energized), then none until its next start. */
	private dsdListenEnd(state: DecoderState): void {
		if (
			state.config.type !== "dsd-fme" ||
			!state.placement ||
			!this.config.enablement?.activity
		)
			return
		const since = this.activitySince.get(state.placement.key)
		if (!since || since.listenCursorMonoMs == null) return
		const now = this.activityMonoNow()
		if (this.dsdListenTick(state, now, false)) this.requestActivityPass()
		since.listenCursorMonoMs = null
	}

	/**
	 * Stage 1: the activity part of the planner input. One atomic snapshot
	 * batch per pass, for the queries the planner itself derives.
	 */
	private withActivity(input: PlannerInput): PlannerInput {
		const activity = this.config.enablement?.activity
		if (!activity) return input
		const now = this.activityMonoNow()
		this.refreshActivitySince(now)
		this.activityMoves = this.activityMoves.filter(
			move =>
				move.atMonoMs > now - ACTIVITY_MOVE_WINDOW_MS && move.atMonoMs <= now,
		)
		const incumbents: ActivityIncumbent[] = []
		const pendingStarts: ActivityPendingStart[] = []
		for (const state of this.decoders.values()) {
			const placement = state.placement
			if (!placement) continue
			const running = state.decoder.getStatus().running
			if (
				!running &&
				(state.processStartPending ||
					(state.admission?.admit === true && state.desiredRunning))
			)
				pendingStarts.push({
					key: placement.key,
					sourceId: placement.sourceId,
					reach: placement.reach,
					costCores: placement.costCores,
					sampleRateHz: placement.sampleRateHz,
				})
			if (
				!isActivityDecoder(state.config.type) ||
				placement.reach !== "channel" ||
				placement.channelHz === null
			)
				continue
			const since = this.activitySince.get(placement.key)
			// dsd-fme tiers are kept per RF channel, only for a finite frequency.
			const tierKey =
				state.config.type === "dsd-fme"
					? dsdTierKey(
							placement.decoderId,
							placement.sourceId,
							placement.channelHz,
						)
					: null
			// The first measurement must compete without a speculative incumbent.
			if (
				this.recalling &&
				tierKey &&
				(placement.origin === "activity" || placement.origin === "bandplan") &&
				this.digitalMemory?.loaded(tierKey, placement.channelHz)
			)
				continue
			const syncSeen =
				tierKey !== null && this.dsdChannelTiers.held(tierKey, now)
			const syncUntilMonoMs = syncSeen
				? (this.dsdChannelTiers.lastSync(tierKey) ?? now) + DSD_DIGITAL_HOLD_MS
				: null
			if (
				tierKey !== null &&
				placement.origin === "activity" &&
				running &&
				since !== undefined &&
				since.startedMonoMs !== null &&
				since.cleanSyncMonoMs === null &&
				!since.demoted &&
				// A full dwell of delivered samples: since the run started and since
				// the source's last reconnect, whichever is later.
				now -
					Math.max(
						since.startedMonoMs,
						this.sourceConnectedMono.get(placement.sourceId) ??
							Number.NEGATIVE_INFINITY,
					) >=
					activity.policy.dwellMs &&
				// A source that is not connected delivers nothing: no failure. Without
				// a source manager (sourceManager null) no failure is ever noted.
				this.sourceManager?.getStatus(placement.sourceId)?.connected === true
			) {
				this.dsdChannelTiers.noteFailure(tierKey, now, activity.policy)
				since.demoted = true
			} else if (
				tierKey !== null &&
				running &&
				since?.demoted === true &&
				since.cleanSyncMonoMs === null
			)
				// The failed run goes on: its cooldown counts from its end.
				this.dsdChannelTiers.renewFailure(tierKey, now, activity.policy)
			// The current run's listened dwell without a sync, from the later of
			// its start, its last sync and the source's reconnect.
			const noSyncRun =
				tierKey !== null &&
				running &&
				since?.startedMonoMs !== null &&
				since?.startedMonoMs !== undefined &&
				this.sourceManager?.getStatus(placement.sourceId)?.connected === true &&
				now -
					Math.max(
						since.startedMonoMs,
						since.cleanSyncMonoMs ?? Number.NEGATIVE_INFINITY,
						this.sourceConnectedMono.get(placement.sourceId) ??
							Number.NEGATIVE_INFINITY,
					) >=
					activity.policy.dwellMs
			incumbents.push({
				...(syncSeen
					? { syncSeen: true, syncUntilMonoMs: syncUntilMonoMs! }
					: {}),
				...(tierKey !== null ? { noSyncRun } : {}),
				key: placement.key,
				decoderId: placement.decoderId,
				sourceId: placement.sourceId,
				hz: placement.channelHz,
				primary: placement.primary,
				dwellSinceMonoMs: since?.startedMonoMs ?? since?.chosenMonoMs ?? now,
			})
		}
		const epochs = (this.sourceManager?.getAllStatus() ?? []).flatMap(
			source => {
				try {
					const epoch = activity.epochOf(source.id)
					return epoch && epoch.sourceId === source.id ? [epoch] : []
				} catch {
					return []
				}
			},
		)
		const plannerActivity: PlannerActivity = {
			nowMonoMs: now,
			policy: activity.policy,
			...this.dsdChannelTiers.snapshot(now, activity.policy),
			epochs,
			observed: epochs.flatMap(epoch => {
				try {
					if (activity.port.observedCentres) {
						const centres = parseObservedCentres(
							activity.port.observedCentres(epoch, now),
						)
						return centres
							? [
									{
										epoch,
										channelsHz: centres.map(c => c.candidateHz),
										centres,
									},
								]
							: []
					}
					const channelsHz = parseObservedChannels(
						activity.port.observedChannels?.(epoch, now),
					)
					return channelsHz ? [{ epoch, channelsHz }] : []
				} catch {
					return []
				}
			}),
			snapshots: [],
			incumbents,
			recentMoves: [...this.activityMoves],
			pendingStarts,
		}
		// Slots are shared across sources. Silence and epoch changes never rearm recall.
		if (this.recalling && this.digitalMemory) {
			if (plannerActivity.observed?.some(o => o.channelsHz.length))
				this.recalling = false
			else plannerActivity.recalled = this.digitalMemory.recalled(now)
		}
		const withActivity = { ...input, activity: plannerActivity }
		let snapshots: readonly ActivitySnapshot[] = []
		// The grouping goes to this pass's planner call below, whose input is
		// this one with the snapshots and challengers replaced: nothing in it
		// is changed in place in between (activityPlanQueries' precondition).
		const { queries, grouping } = activityPlanQueries(withActivity)
		if (queries.length)
			try {
				const batch = activity.port.snapshot(queries, now)
				snapshots = Array.isArray(batch) ? batch : []
			} catch (error) {
				this.log.warn(
					{ err: safeErrorFields(error) },
					"Channel activity snapshot failed",
				)
			}
		// R2: each pass records the energy timestamps of its dsd-fme answers;
		// only channels past the hysteresis may displace a running slot.
		// Their live flags also open and close each channel's burst runs, and
		// feed the listened-time accounting below.
		const liveNow = new Map<string, boolean>()
		for (const query of queries) {
			if (query.decoderType !== "dsd-fme") continue
			const ready = readySnapshot(query, snapshots)
			for (const channel of ready?.channels ?? []) {
				const key = dsdChallengeKey(
					query.decoderId,
					query.epoch.sourceId,
					channel.hz,
				)
				liveNow.set(key, channel.live)
				this.dsdChallengeEvidence.note(
					key,
					channel.lastEnergyMonoMs,
					now,
					channel.live,
				)
			}
		}
		// Listened time of every running dsd-fme placement (slot, VFO or primary).
		let decayed = false
		for (const state of this.decoders.values()) {
			const placement = state.placement
			if (
				placement?.channelHz == null ||
				state.config.type !== "dsd-fme" ||
				!state.decoder.getStatus().running
			)
				continue
			const key = dsdChallengeKey(
				placement.decoderId,
				placement.sourceId,
				placement.channelHz,
			)
			decayed =
				this.dsdListenTick(state, now, liveNow.get(key) === true) || decayed
		}
		return {
			...input,
			activity: {
				...plannerActivity,
				...(decayed
					? {
							tiers: this.dsdChannelTiers.snapshot(now, activity.policy).tiers,
						}
					: {}),
				snapshots,
				confirmedChallengers: this.dsdChallengeEvidence.snapshot(now),
				burstPairedChallengers: this.dsdChallengeEvidence.burstPairedKeys(now),
			},
			...(grouping ? { grouping } : {}),
		}
	}

	/** Stage 1: one timer for the earliest activity deadline (decay, dwell, move window). */
	private scheduleActivityDeadline(at: number | null | undefined): void {
		if (
			!this.config.enablement?.activity ||
			this.destroying ||
			typeof at !== "number" ||
			!Number.isFinite(at)
		)
			return
		if (
			this.activityTimer &&
			this.activityTimerAt !== null &&
			this.activityTimerAt <= at
		)
			return
		if (this.activityTimer) clearTimeout(this.activityTimer)
		const delay = Math.max(0, at - this.activityMonoNow())
		this.activityTimerAt = at
		this.activityTimer = setTimeout(() => {
			this.activityTimer = null
			this.activityTimerAt = null
			this.requestActivityPass()
		}, delay)
		this.activityTimer.unref?.()
	}

	/**
	 * Stage 1: bounded coalescing of activity notices and deadlines, with at
	 * most one activity pass outstanding. Idle: a request schedules a pass
	 * ACTIVITY_PASS_COALESCE_MS later. Scheduled, queued or running: a request
	 * only marks the state dirty (never postponing the scheduled pass, never
	 * adding a second one). When the pass finishes dirty, exactly one rerun is
	 * scheduled through the same coalescer.
	 */
	private requestActivityPass(): void {
		if (this.destroying) return
		if (this.activityPassState !== "idle") {
			if (this.activityPassState === "busy") this.activityPassDirty = true
			return
		}
		this.activityPassState = "scheduled"
		this.activityPassTimer = setTimeout(() => {
			this.activityPassTimer = null
			if (this.destroying) {
				this.activityPassState = "idle"
				return
			}
			// Queued or running from here: requests set the dirty flag.
			this.activityPassState = "busy"
			this.activityPassDirty = false
			const work = this.capsWork.then(() =>
				this.destroying ? undefined : this.reconcilePlacements(),
			)
			this.capsWork = work
				.catch(error => {
					this.log.warn(
						{ err: safeErrorFields(error) },
						"Activity placement pass failed",
					)
				})
				.finally(() => {
					this.activityPassState = "idle"
					if (this.activityPassDirty) {
						this.activityPassDirty = false
						this.requestActivityPass()
					}
				})
		}, DecoderManager.ACTIVITY_PASS_COALESCE_MS)
		this.activityPassTimer.unref?.()
	}

	/**
	 * Attaches the optional core channelizer (addendum §4). Decoders with
	 * `useChannelizer` and a channel request then read a channel instead of
	 * a raw fanout branch; null (the default) keeps today's behaviour.
	 */
	setChannelizer(provider: ChannelProvider | null): void {
		if (this.channelizer === provider) return
		// Claim the complete old installation before callbacks can reinstall its provider.
		// Cleanup owns these exact refs even if an ended callback performs another swap.
		const replaced: Array<{ state: DecoderState; ref: OpenChannelRef }> = []
		const sources = new Set<string>()
		const directEnded: Array<{ state: DecoderState; hold: boolean }> = []
		for (const state of this.decoders.values()) {
			const ref = state.channel
			if (!ref || ref.provider === provider) continue
			// A swap ends a direct decoder's channel: its EOF exit is then expected, as for an invalidation.
			const followUp =
				state.direct?.ref === ref
					? this.directChannelEnded(state, "provider-swap")
					: null
			if (followUp) directEnded.push({ state, hold: followUp === "hold" })
			if (state.channel !== ref) continue
			this.claimChannel(state, ref, true)
			replaced.push({ state, ref })
			if (state.owner !== "scanner") sources.add(ref.sourceId)
		}
		if (this.channelInvalidatedHandler)
			this.channelizer?.off(
				"channel-invalidated",
				this.channelInvalidatedHandler,
			)
		this.unsubscribeChannelStats()
		for (const state of this.pendingScannerChannels.keys())
			this.cancelScannerChannelAttempt(state)
		this.channelizer = provider
		this.channelizerUnavailableLogged = false
		this.channelInvalidatedHandler = null
		if (provider) {
			const handler = (
				sourceId: string,
				generation: number,
				ids: string[],
				cause?: string,
			) => {
				if (this.channelInvalidatedHandler === handler)
					this.onChannelsInvalidated(provider, sourceId, generation, ids, cause)
			}
			this.channelInvalidatedHandler = handler
		}
		if (provider && this.channelInvalidatedHandler)
			provider.on("channel-invalidated", this.channelInvalidatedHandler)
		// Channels of a replaced provider would never be invalidated again:
		// release them and let the worker re-wire their decoders.
		for (const { state, ref } of replaced) this.finishChannelDrop(state, ref)
		for (const { state, hold } of directEnded)
			this.directExpectedExit(state, hold)
		for (const sourceId of sources) this.recheckStaleChannel(sourceId)
		if (!this.channelizer) this.clearChannelRetries()
		this.notifyBandplansChanged()
	}

	/**
	 * Attaches activity publication. Null (the default) keeps today's output
	 * path. The hook is invoked after `decoder:output` and cannot affect it.
	 */
	setActivityPublisher(publish: ActivityPublisher | null): void {
		this.activityPublisher = publish
	}

	/**
	 * Creates a decoder instance using the registry.
	 * Does not start the decoder - call startDecoder() separately.
	 * Validates decoder version against configured constraints (Requirements 27.1, 27.2, 27.3).
	 *
	 * @param config - Configuration for the decoder
	 * @returns The created decoder instance
	 * @throws RegistryError if the decoder type is not registered
	 */
	createDecoder(config: DecoderConfig): Decoder {
		return this.registerDecoder(config, null)
	}

	/** Report-only option validation; never throws, never logs values. */
	private checkDecoderOptions(
		config: DecoderConfig,
	): DecoderOptionIssue[] | undefined {
		try {
			const issues = validateDecoderOptions(config.type, config.options)
			if (issues && issues.length > 0) {
				// Log known-schema keys only: an unknown key is operator text of any
				// meaning, so it is counted (unknownKeyCount), never named.
				const known = new Set(
					(decoderOptionDescriptors(config.type) ?? []).map(d => d.key),
				)
				const paths = new Set<string>()
				let unknownKeyCount = 0
				for (const issue of issues) {
					if (issue.code === "truncated") continue
					const top = issue.path.split(".", 1)[0] ?? ""
					// "" is the options object itself (a schema path, no operator text).
					if (issue.code === "unknown-key" || (top !== "" && !known.has(top)))
						unknownKeyCount++
					else paths.add(top)
				}
				this.log.warn(
					{
						decoderId: config.id,
						type: config.type,
						issueCount: issues.length,
						paths: [...paths].sort(),
						unknownKeyCount,
					},
					"Decoder options have issues (reported only)",
				)
			}
			return issues?.slice(0, 32)
		} catch (err) {
			this.log.warn(
				{
					decoderId: config.id,
					type: config.type,
					err: safeErrorFields(err),
				},
				"Decoder option validation failed; issues not reported",
			)
			return undefined
		}
	}

	private registerDecoder(
		config: DecoderConfig,
		probe: { jobId: string; input: Readable | null } | null,
		parentId?: string,
	): Decoder {
		if (this.decoders.has(config.id)) {
			this.log.warn(
				{ decoderId: config.id },
				"Decoder already exists, returning existing instance",
			)
			return this.decoders.get(config.id)!.decoder
		}

		this.log.info(
			{
				decoderId: config.id,
				type: config.type,
				owner: probe ? "scanner" : "config",
			},
			"Creating decoder",
		)

		const decoder = this.registry.create(
			this.config.enablement && !probe
				? { ...config, options: { ...config.options } }
				: config,
			this.log,
		)
		const declared = decoder.getRateRequirements?.()
		if (declared !== undefined) {
			try {
				validateDeclaredRateRequirements(
					declared,
					`decoders.${config.id}.rateRequirements`,
				)
			} catch (err) {
				decoder.removeAllListeners()
				throw err
			}
		}

		// Validate decoder version if constraints are specified (Requirements 27.1, 27.2, 27.3)
		if (this.config.validateVersions) this.validateDecoderVersion(config)

		const optionIssues = this.checkDecoderOptions(config)

		if (this.counterSourceSeq < Number.MAX_SAFE_INTEGER) this.counterSourceSeq++
		const state: DecoderState = {
			decoder,
			config,
			counterSource: `#${this.counterSourceSeq}`,
			optionIssues,
			restartCount: 0,
			currentDelay: this.config.restartDelay,
			restartTimer: null,
			nextRestartAt: null,
			consecutiveFailures: 0,
			intentionallyStopped: false,
			stopRevision: 0,
			branchId: null,
			branchFanout: null,
			assignedSourceId: null,
			lastHealth: "running",
			lastOutputAt: null,
			lastError: null,
			lastStartedAt: null,
			ratePlan: undefined,
			bandPlan: undefined,
			desiredRunning: false,
			suspension: null,
			transition: null,
			rateGeneration: 0,
			channel: null,
			endingChannel: null,
			channelStale: false,
			keepFailureAccounting: false,
			startMode: "auto",
			owner: parentId ? "placement" : probe ? "scanner" : "config",
			...(parentId ? { parentId } : {}),
			scannerJobId: probe?.jobId ?? null,
			input: probe?.input ?? null,
			inputAttached: false,
			scannerChannelAttempt: null,
			stagedOptions: null,
		}

		this.decoders.set(config.id, state)
		this.decoderSetVersion++
		this.setupDecoderEventHandlers(state)
		this.installParentLog(state)
		this.refreshRatePlan(state)
		if (!parentId) this.emit("decoder:created", config.id)

		return decoder
	}

	/**
	 * Creates and starts a scanner probe (spec § 6.5): not in config, never
	 * persisted, not band-checked, held or pinned, never auto-restarted. With
	 * `input`, it reads that stream instead of a fanout branch. Resolves after
	 * the process started; on failure the instance is removed and the error
	 * rethrown.
	 */
	async createEphemeralDecoder(
		config: DecoderConfig,
		opts: { owner: "scanner"; jobId: string; input?: Readable },
	): Promise<Decoder> {
		if (this.destroying) throw this.probeRemovedError(config.id)
		if (this.decoders.has(config.id)) {
			throw new WaveKitError(
				`Decoder already exists: ${config.id}`,
				"DECODER_EXISTS",
			)
		}
		const decoder = this.registerDecoder(config, {
			jobId: opts.jobId,
			input: opts.input ?? null,
		})
		const state = this.decoders.get(config.id)
		try {
			if (
				!state ||
				state.decoder !== decoder ||
				state.intentionallyStopped ||
				this.destroying
			)
				throw this.probeRemovedError(config.id)
			state.desiredRunning = true
			state.intentionallyStopped = false
			state.rateGeneration++
			const generation = state.rateGeneration
			const outcome = await this.wireDecoderToFanout(state)
			if (!this.probeLive(state)) throw this.probeRemovedError(config.id)
			if (!outcome.wired) {
				throw new WaveKitError(
					`Scanner probe ${config.id} could not be wired: ${outcome.superseded ? "superseded" : `${outcome.reasonCode}: ${outcome.detail}`}`,
					"PROBE_NOT_WIRED",
				)
			}
			const channel = outcome.scannerChannel
			if (!this.probeStartupLive(state, generation, channel))
				throw this.probeRemovedError(config.id)
			await decoder.start()
			if (!this.probeStartupLive(state, generation, channel)) {
				// Removed or stopped while spawning: that stop ran before the
				// process existed, so stop it again (this also clears timers the
				// decoder armed after the spawn).
				try {
					await decoder.stop()
				} catch (stopErr: unknown) {
					this.log.warn(
						{ err: safeErrorFields(stopErr), decoderId: config.id },
						"Failed to stop a scanner probe removed during its start",
					)
				}
				throw this.probeRemovedError(config.id)
			}
			// Attach only once the process exists: attachInput starts the stream
			// flowing and pipes to stdin only when a process is running, so an
			// earlier attach would drain the buffered pre-roll into the byte
			// counter instead of the decoder.
			if (state.input) {
				decoder.attachInput(state.input)
				state.inputAttached = true
			}
			if (!this.probeStartupLive(state, generation, channel))
				throw this.probeRemovedError(config.id)
			this.emitStatusChanged(state)
			if (!this.probeStartupLive(state, generation, channel)) {
				await decoder.stop()
				throw this.probeRemovedError(config.id)
			}
		} catch (err) {
			// Remove only this creation's original state, including a registration-time stop.
			if (
				state &&
				state.decoder === decoder &&
				this.decoders.get(config.id) === state
			) {
				state.lastError = createDecoderLastError(err, "error")
				try {
					await this.removeDecoder(config.id)
				} catch (removeErr: unknown) {
					this.log.error(
						{ err: safeErrorFields(removeErr), decoderId: config.id },
						"Failed to remove a scanner probe whose start failed",
					)
				}
			}
			throw err
		}
		return decoder
	}

	/** False once the probe was removed or stopped (e.g. by the probe pool). */
	private probeLive(state: DecoderState): boolean {
		return (
			this.decoders.get(state.config.id) === state &&
			!state.intentionallyStopped
		)
	}

	private probeStartupLive(
		state: DecoderState,
		generation: number,
		channel: OpenChannelRef | undefined,
	): boolean {
		if (!this.probeLive(state) || !this.stillWanted(state, generation))
			return false
		if (!channel) return true
		const currentGeneration = this.scannerProviderGeneration(
			channel.provider,
			channel.sourceId,
		)
		return (
			state.channel === channel &&
			this.scannerAttemptLive(state.scannerChannelAttempt) &&
			!channel.stream.destroyed &&
			!channel.stream.readableEnded &&
			channel.generation === currentGeneration
		)
	}

	private scannerProviderGeneration(
		provider: ChannelProvider,
		sourceId: string,
	): number | null {
		try {
			return provider.currentGeneration(sourceId)
		} catch (err: unknown) {
			this.log.warn(
				{ err: safeErrorFields(err), sourceId },
				"Channel generation unavailable",
			)
			return null
		}
	}

	private scannerAttemptLive(attempt: ScannerChannelAttempt | null): boolean {
		return (
			!!attempt &&
			!attempt.terminal &&
			attempt.state.scannerChannelAttempt === attempt &&
			this.stillWanted(attempt.state, attempt.rateGeneration) &&
			!attempt.state.intentionallyStopped &&
			this.channelizer === attempt.provider &&
			this.selectedSourceId(attempt.state) === attempt.sourceId &&
			attempt.state.assignedSourceId === attempt.sourceId
		)
	}

	private cancelScannerChannelAttempt(
		state: DecoderState,
		expected?: ScannerChannelAttempt,
	): void {
		const attempt = state.scannerChannelAttempt
		if (!attempt || (expected && attempt !== expected)) return
		attempt.terminal = true
		attempt.invalidated.clear()
		if (this.pendingScannerChannels.get(state) === attempt)
			this.pendingScannerChannels.delete(state)
		state.scannerChannelAttempt = null
	}

	private probeRemovedError(id: string): WaveKitError {
		return new WaveKitError(
			`Scanner probe ${id} was removed during its start`,
			"PROBE_REMOVED",
		)
	}

	/** Stops and removes a probe; no-op for unknown ids. */
	async removeEphemeralDecoder(id: string): Promise<void> {
		const state = this.decoders.get(id)
		if (!state) return
		if (state.owner !== "scanner") {
			throw new WaveKitError(
				`Decoder ${id} is configured, not a scanner probe`,
				"DECODER_NOT_EPHEMERAL",
			)
		}
		await this.removeDecoder(id)
	}

	/**
	 * Holds a source for a scanner sweep (spec § 10.4): every configured
	 * decoder on it is suspended with reason "tuner-scanning" until the last
	 * holder released it, so per-hop caps changes do not resume and
	 * re-suspend them. Resolves once those decoders were suspended.
	 */
	async holdSource(
		sourceId: string,
		reason: "tuner-scanning",
		holderId: string,
	): Promise<void> {
		const holders = this.heldSources.get(sourceId) ?? new Set<string>()
		// Any hold resets the source's dwell credit and provenance.
		this.scanTainted.add(sourceId)
		if (holders.size === 0) {
			// A sweep taking the source before the last one's restore settled
			// keeps that sweep's pre-hold VFO.
			const earlier = this.scanHolds.get(sourceId)
			this.scanHolds.set(sourceId, {
				preHoldVfo: earlier ? earlier.preHoldVfo : this.settledVfo,
				settled: earlier?.settled ?? false,
			})
		}
		holders.add(holderId)
		this.heldSources.set(sourceId, holders)
		this.log.info(
			{ sourceId, reason, holderId, holders: holders.size },
			"Source held by the scanner",
		)
		await this.evaluateSourceNow(sourceId)
	}

	/**
	 * Drops one holder's hold; the source stays held while another holder
	 * remains. Resolves once the decoders were re-evaluated (resumed).
	 */
	async releaseSource(sourceId: string, holderId: string): Promise<void> {
		const holders = this.heldSources.get(sourceId)
		if (!holders?.delete(holderId)) return
		if (holders.size > 0) {
			this.log.debug(
				{ sourceId, holderId, holders: holders.size },
				"Scanner hold released; other holders remain",
			)
			return
		}
		this.heldSources.delete(sourceId)
		const scan = this.scanHolds.get(sourceId)
		if (scan) scan.releasedAtMs = performance.now()
		this.log.info({ sourceId, holderId }, "Source released by the scanner")
		await this.evaluateSourceNow(sourceId)
	}

	isSourceHeld(sourceId: string): boolean {
		return (this.heldSources.get(sourceId)?.size ?? 0) > 0
	}

	/**
	 * Evaluates a source on the serial caps worker now. The 300 ms debounce
	 * cannot be used for holds: every scanner hop emits caps-changed and
	 * re-arms it, so during a sweep it would never fire. Other sources'
	 * pending evaluations are applied by the same drain.
	 */
	private evaluateSourceNow(sourceId: string): Promise<void> {
		this.enqueueSourceEvaluation(sourceId, {
			caps: this.sourceManager?.getCaps(sourceId) ?? null,
			adapt: false,
		})
		return this.drainCapsChanges()
	}

	/** The hold reason that applies to a configured stdin decoder, if any; a paused feed first. */
	private heldReason(
		state: DecoderState,
	): "source-paused" | "tuner-scanning" | null {
		if (state.owner === "scanner" || state.decoder.caps.input === "external")
			return null
		const sourceId = this.selectedSourceId(state)
		if (sourceId === undefined) return null
		// Optional call: test doubles of the source manager predate pause / resume.
		if (this.sourceManager?.isPaused?.(sourceId) === true)
			return "source-paused"
		return this.isSourceHeld(sourceId) ? "tuner-scanning" : null
	}

	private assertNotHeld(state: DecoderState): void {
		// Only a scanner hold refuses; a start on a paused feed is recorded and suspended.
		const sourceId = this.selectedSourceId(state)
		if (
			this.heldReason(state) === null ||
			sourceId === undefined ||
			!this.isSourceHeld(sourceId)
		)
			return
		throw new WaveKitError(
			`Source ${this.selectedSourceId(state)} is held by a scanner sweep; decoder ${state.config.id} can start when the sweep ends`,
			"SOURCE_HELD_BY_SCANNER",
		)
	}

	private usesPlacementPlanning(state: DecoderState | undefined): boolean {
		return (
			this.config.enablement !== undefined &&
			state !== undefined &&
			state.owner === "config" &&
			state.decoder.caps.input !== "external" &&
			state.decoder.getBandDeclaration?.().ownSource !== true
		)
	}

	/** Public parent intent is recorded before any asynchronous placement work. */
	private parentRequest(
		state: DecoderState,
		running: boolean,
		work: (current: () => boolean) => Promise<void>,
		restart = false,
	): Promise<void> {
		const previous = state.parentIntent
		let supersede!: () => void
		const superseded = new Promise<void>(resolve => {
			supersede = resolve
		})
		const request = { generation: (previous?.generation ?? 0) + 1, supersede }
		state.parentIntent = request
		previous?.supersede()
		state.desiredRunning = running
		state.intentionallyStopped = !running
		state.stopRevision++
		state.rateGeneration++
		const current = () => state.parentIntent === request
		for (const placement of this.decoders.values()) {
			if (placement !== state && placement.parentId !== state.config.id)
				continue
			placement.desiredRunning = running
			placement.intentionallyStopped = !running
			this.cancelScheduledRestart(placement)
			if (!running) {
				placement.startMode = "auto"
				delete placement.efficiencyOperatorProbation
				delete placement.efficiencyCleared
				this.clearChannelRetry(this.selectedSourceId(placement), true)
			}
			if (placement.placement)
				placement.lifecycle?.record(
					running ? "running" : "stopped",
					request.generation,
				)
			if (running && !restart && placement.lifecycle) placement.lifecycle.kick()
		}
		const placements = () =>
			[...this.decoders.values()].filter(
				candidate =>
					candidate === state || candidate.parentId === state.config.id,
			)
		const failure = (candidate: DecoderState) => {
			const error = new DecoderPlacementStartError()
			candidate.lastError = createDecoderLastError(error, "error")
			this.updateDecoderHealth(candidate, "faulted")
			this.emitStatusChanged(candidate)
			if (candidate !== state) {
				state.lastError = createDecoderLastError(error, "error")
				this.emitStatusChanged(state)
			}
			return error
		}
		let timer: ReturnType<typeof setTimeout> | undefined
		const deadline = new Promise<void>((_resolve, reject) => {
			if (!running) return
			timer = setTimeout(() => {
				if (!current()) return
				const pending = placements().filter(
					candidate => candidate.lifecycle?.pending,
				)
				for (const candidate of pending) failure(candidate)
				reject(new DecoderPlacementStartError())
			}, PLACEMENT_STOP_TIMEOUT_MS)
		})
		const operation = (async () => {
			await work(current)
			if (!running || !current()) return
			for (;;) {
				const snapshot = placements()
				await Promise.all(
					snapshot.flatMap(candidate =>
						candidate.lifecycle ? [candidate.lifecycle.settled()] : [],
					),
				)
				if (!current()) return
				if (
					placements().some(
						candidate =>
							!snapshot.includes(candidate) || candidate.lifecycle?.pending,
					)
				)
					continue
				const failed = snapshot.find(
					candidate =>
						candidate.lifecycle?.error ||
						(candidate.lifecycle?.desired === "running" &&
							!candidate.decoder.getStatus().running &&
							!candidate.suspension &&
							!candidate.unplaced),
				)
				if (failed) throw failure(failed)
				return
			}
		})().catch((error: unknown) => {
			if (!current()) return
			const failed = placements().find(candidate => candidate.lifecycle?.error)
			if (running && failed) throw failure(failed)
			throw error
		})
		return Promise.race([operation, superseded, deadline]).finally(() =>
			clearTimeout(timer),
		)
	}

	/**
	 * Starts a decoder by ID.
	 * Wires the decoder to a fanout branch for audio input.
	 *
	 * @param id - The decoder ID to start
	 * @param intent - Start mode to record; omitted keeps the current mode
	 *   (internal restarts), "operator" ignores the band check
	 * @throws Error if decoder not found
	 */
	startDecoder(id: string, intent?: DecoderStartIntent): Promise<void> {
		const parent = this.decoders.get(id)
		if (parent && this.usesPlacementPlanning(parent))
			return this.parentRequest(
				parent,
				this.modeFor(parent).mode !== "off",
				current => this.startDecoderNow(id, intent, current),
			)

		if (
			this.decoders.get(id)?.lifecycle ||
			!this.config.enablement ||
			this.reconcilingPlacements ||
			this.applyingCaps
		)
			return this.startDecoderNow(id, intent)
		const state = this.decoders.get(id)
		const stopRevision = state?.stopRevision
		const work = this.capsWork.then(() => {
			if (
				state &&
				(this.decoders.get(id) !== state || state.stopRevision !== stopRevision)
			)
				return
			return this.startDecoderNow(id, intent)
		})
		this.capsWork = work.catch(error => {
			this.log.warn({ err: safeErrorFields(error) }, "Decoder start failed")
		})
		return work
	}

	private async startDecoderNow(
		id: string,
		intent?: DecoderStartIntent,
		current: () => boolean = () => true,
	): Promise<void> {
		const state = this.decoders.get(id)
		if (!state) {
			throw new Error(`Decoder not found: ${id}`)
		}

		const stopRevision = state.stopRevision
		if (this.config.enablement && state.owner === "config") {
			if (this.modeFor(state).mode === "off") return
			if (intent?.startMode === "operator" && this.isUnavailable(state)) {
				try {
					const available = await this.config.enablement.recheckAvailable(id)
					if (!current()) return
					state.available = available
				} catch (error) {
					if (!current()) return
					state.available = false
					this.log.warn(
						{ err: safeErrorFields(error) },
						"Decoder availability check failed",
					)
				}
			}
			if (!current()) return
			if (intent) state.startMode = intent.startMode
			if (
				this.decoders.get(id) !== state ||
				state.stopRevision !== stopRevision ||
				!current()
			)
				return
			if (intent?.clearEfficiencyShed === true) {
				// An operator start ends the decoder's `cpu` holds, tuned or not.
				this.config.enablement?.gate?.releaseCpuHold?.(state.config.id)
				this.clearTunedLossShed(state)
			}
			if (!this.reconcilingPlacements) await this.reconcilePlacements()
			if (
				this.decoders.get(id) !== state ||
				state.stopRevision !== stopRevision ||
				!current()
			)
				return
		}

		// Consumed by this start whatever happens next.
		const keepFailureAccounting = state.keepFailureAccounting
		state.keepFailureAccounting = false

		if (state.decoder.getStatus().running && !state.lifecycle) {
			this.log.warn({ decoderId: id }, "Decoder already running")
			return
		}
		if (intent?.refuseIfHeld === true) this.assertNotHeld(state)

		// WG8: staged options apply here, as if WaveKit booted with them.
		if (state.stagedOptions) this.rebuildIfPending(state, keepFailureAccounting)

		if (intent) state.startMode = intent.startMode
		// One info line per state change: a start that only repeats the
		// suspension the decoder already holds is logged at debug.
		const priorReason = state.suspension?.reasonCode
		const logStart = (repeat: boolean) =>
			this.log[repeat ? "debug" : "info"](
				{ decoderId: id, startMode: state.startMode },
				"Starting decoder",
			)

		// An exit still waiting for its channel's fate is recorded before the reset below, as the relay path had.
		if (state.direct?.phase === "exit-pending") this.cancelDirectExit(state)
		// Reset restart tracking
		state.intentionallyStopped = false
		state.desiredRunning = true
		state.rateGeneration++
		// A channel-invalidation restart is not a new start: crash accounting
		// survives it, so a flapping source still reaches maxRestarts/faulted.
		if (!keepFailureAccounting) {
			state.restartCount = 0
			state.consecutiveFailures = 0
			state.lastError = null
			state.currentDelay = this.config.restartDelay
		}
		this.cancelScheduledRestart(state)

		// Intent is recorded separately from eligibility: an unusable source
		// rate, or a band covering none of its targets, suspends the instance
		// instead of spawning a pipeline that cannot decode.
		if (state.decoder.caps.input !== "external" || this.config.enablement) {
			const sourceId = this.selectedSourceId(state)
			this.clearExpiredAdmission(state)
			this.scheduleEfficiencyEvaluation()
			const eligibility = this.assessEligibility(
				state,
				(sourceId ? this.sourceManager?.getCaps(sourceId) : undefined) ?? null,
			)
			state.ratePlan = eligibility.rate
			state.bandPlan = eligibility.band
			if (eligibility.blockedBy !== null) {
				logStart(priorReason === eligibility.blockedBy)
				state.suspension = {
					reasonCode: eligibility.blockedBy,
					since: suspensionSince(state.suspension, eligibility.blockedBy),
				}
				state.transition = null
				try {
					this.reserveSource(state)
				} catch (err) {
					state.suspension = null
					state.lastError = createDecoderLastError(err, "error")
					this.updateDecoderHealth(state, "faulted")
					this.emitStatusChanged(state)
					throw err
				}
				if (!this.config.enablement)
					this.log.info(
						{
							decoderId: id,
							reasonCode: state.suspension.reasonCode,
							...efficiencyDetailField(state),
						},
						"Start recorded; decoder suspended (see reasonCode)",
					)
				this.emitStatusChanged(state)
				if (
					this.config.enablement &&
					state.owner === "config" &&
					!this.reconcilingPlacements
				)
					await this.reconcilePlacements()
				return
			}
		}
		logStart(false)
		state.suspension = null
		state.transition = null

		try {
			const outcome = await this.startPlacement(state, current)
			if (!current()) return
			if (!outcome.wired) {
				if (!outcome.superseded) this.holdForChannel(state, outcome)
				return
			}
		} catch (err) {
			if (!current()) return
			state.lastError = createDecoderLastError(err, "error")
			if (state.admission?.admit) delete state.admission
			delete state.admittedAtMs
			this.unwireDecoderFromFanout(state)
			this.updateDecoderHealth(state, "faulted")
			throw err
		}
		this.recheckStaleChannel(this.selectedSourceId(state), state)
		if (
			this.config.enablement &&
			state.owner === "config" &&
			!this.reconcilingPlacements
		)
			await this.reconcilePlacements()
	}

	/**
	 * Stops a decoder by ID.
	 * Cleans up the fanout branch and cancels any pending restart.
	 *
	 * @param id - The decoder ID to stop
	 * @throws Error if decoder not found
	 */
	stopDecoder(id: string): Promise<void> {
		const state = this.decoders.get(id)
		if (state && this.usesPlacementPlanning(state))
			return this.parentRequest(state, false, async current => {
				const placements = [...this.decoders.values()].filter(
					candidate => candidate === state || candidate.parentId === id,
				)
				const results = await Promise.allSettled(
					placements.map(candidate =>
						this.stopPlacement(candidate, false, current),
					),
				)
				if (!current()) return
				for (const worker of placements) {
					if (worker === state) continue
					if (worker.decoder.getStatus().running || worker.lifecycle?.pending) {
						worker.removalPending = true
						continue
					}
					this.finalizeRemoval(worker)
				}
				state.suspension = null
				state.transition = null
				this.cancelScheduledRestart(state)
				this.unwireDecoderFromFanout(state)
				this.emitStatusChanged(state)
				for (const result of results)
					if (result.status === "rejected") throw result.reason
			})
		return this.stopDecoderNow(id)
	}

	private async stopDecoderNow(id: string): Promise<void> {
		const state = this.decoders.get(id)
		if (!state) {
			throw new Error(`Decoder not found: ${id}`)
		}

		this.log.info({ decoderId: id }, "Stopping decoder")

		// Mark as intentionally stopped to prevent auto-restart
		state.intentionallyStopped = true
		state.stopRevision++
		state.desiredRunning = false
		if (state.admission?.admit) delete state.admission
		delete state.admittedAtMs
		state.startMode = "auto"
		delete state.efficiencyOperatorProbation
		delete state.efficiencyCleared
		state.rateGeneration++
		const stopGeneration = state.rateGeneration
		let stopError: unknown = null
		for (const worker of [...this.decoders.values()]) {
			if (worker.parentId !== id) continue
			try {
				await this.removeDecoder(worker.config.id)
			} catch (error: unknown) {
				stopError ??= error
				this.log.warn(
					{ decoderId: id, err: safeErrorFields(error) },
					"Placement worker stop failed",
				)
			}
		}

		state.suspension = null
		state.transition = null
		this.clearChannelRetry(this.selectedSourceId(state), true)

		// Cancel any pending restart; "restarting" no longer holds once the
		// operator stopped the decoder (a fault stays visible until a start).
		this.cancelScheduledRestart(state)
		this.cancelScannerChannelAttempt(state)
		// Scanner intake fences must run before stop/detach/release can deliver buffered data.
		if ((state.owner === "scanner" && state.channel) || state.endingChannel)
			this.dropChannel(state, true)
		if (state.lastHealth === "restarting")
			this.updateDecoderHealth(state, "running")

		// Stop the decoder process
		try {
			await this.stopPlacement(state)
		} catch (error) {
			stopError ??= error
		} finally {
			if (
				state.owner !== "scanner" ||
				(this.decoders.get(id) === state &&
					state.rateGeneration === stopGeneration)
			) {
				this.unwireDecoderFromFanout(state)
				this.emitStatusChanged(state)
			}
		}
		if (stopError !== null) throw stopError
	}

	/**
	 * Restarts a decoder by ID.
	 *
	 * @param id - The decoder ID to restart
	 * @throws Error if decoder not found
	 */
	async restartDecoder(
		id: string,
		opts: { refuseIfHeld?: boolean } = {},
	): Promise<void> {
		const state = this.decoders.get(id)
		if (!state) {
			throw new Error(`Decoder not found: ${id}`)
		}
		if (opts.refuseIfHeld === true) this.assertNotHeld(state)
		if (this.usesPlacementPlanning(state) && this.modeFor(state).mode === "off")
			return this.stopDecoder(id)
		if (this.usesPlacementPlanning(state)) {
			// In flight from before the stop until the start settles or the
			// request's PLACEMENT_STOP_TIMEOUT_MS deadline rejects it.
			state.manualRestarts = (state.manualRestarts ?? 0) + 1
			try {
				return await this.parentRequest(
					state,
					true,
					async current => {
						const placements = [...this.decoders.values()].filter(
							candidate => candidate === state || candidate.parentId === id,
						)
						await Promise.all(
							placements.map(candidate =>
								this.stopPlacement(candidate, true, current),
							),
						)
						if (!current()) return
						for (const worker of placements) {
							if (worker === state) continue
							if (
								worker.decoder.getStatus().running ||
								worker.lifecycle?.pending
							)
								throw new WaveKitError(
									"Placement worker is still running",
									"DECODER_STOP_PENDING",
								)
							this.finalizeRemoval(worker)
						}
						await this.startDecoderNow(
							id,
							{ startMode: state.startMode },
							current,
						)
					},
					true,
				)
			} finally {
				state.manualRestarts = (state.manualRestarts ?? 1) - 1
				this.emitStatusChanged(state)
			}
		}

		this.log.info({ decoderId: id }, "Restarting decoder")

		// Stop clears the start mode; a restart keeps it.
		const startMode = state.startMode
		state.manualRestarts = (state.manualRestarts ?? 0) + 1
		try {
			// Stop first (this marks intentionallyStopped = true)
			const stopping = this.stopDecoder(id)
			const revision = state.stopRevision
			await stopping
			if (
				this.destroying ||
				this.decoders.get(id) !== state ||
				state.stopRevision !== revision
			)
				return

			// Reset the flag and start
			state.intentionallyStopped = false
			await this.startDecoder(id, { startMode })
		} finally {
			state.manualRestarts = (state.manualRestarts ?? 1) - 1
			this.emitStatusChanged(state)
		}
	}

	/**
	 * Starts all enabled decoders.
	 */
	async startAll(): Promise<void> {
		this.log.info("Starting all enabled decoders")

		const startPromises: Promise<void>[] = []
		const states = new Map(this.decoders)
		const enablement = this.config.enablement
		const order = enablement
			? [
					...new Set([
						...enablement
							.planner(this.plannerInput())
							.wanted.map(placement => placement.decoderId),
						...states.keys(),
					]),
				]
			: [...states.keys()]

		for (const id of order) {
			const state = states.get(id)
			if (!state) continue
			// Probes are started and owned by the scanner's probe pool (spec § 6.5).
			if (state.owner !== "config") continue
			if (
				this.config.enablement
					? this.modeFor(state).mode !== "off"
					: state.config.enabled
			) {
				if (this.config.enablement) {
					await this.startDecoder(id, { startMode: "auto" }).catch(error => {
						this.log.error(
							{ err: safeErrorFields(error), decoderId: id },
							"Failed to start decoder",
						)
					})
					continue
				}
				startPromises.push(
					this.startDecoder(id, { startMode: "auto" }).catch(err => {
						this.log.error(
							{ err: safeErrorFields(err), decoderId: id },
							"Failed to start decoder",
						)
					}),
				)
			}
		}

		await Promise.all(startPromises)
	}

	/**
	 * Stops all running decoders.
	 */
	async stopAll(): Promise<void> {
		this.log.info("Stopping all decoders")

		const stopPromises: Promise<void>[] = []

		// Stop every instance so queued retries are cancelled even after a crash.
		for (const id of this.decoders.keys()) {
			stopPromises.push(
				this.stopDecoder(id).catch(err => {
					this.log.error(
						{ err: safeErrorFields(err), decoderId: id },
						"Failed to stop decoder",
					)
				}),
			)
		}

		await Promise.all(stopPromises)
	}

	/**
	 * WG8 (DecoderSettingsManagerPort): stages option values for the next start
	 * (`null` removes the key) and returns whether they differ from the
	 * instance's current options. Unknown ids and scanner probes: false and
	 * nothing staged. Never touches a running process.
	 */
	stageDecoderOptions(
		id: string,
		options: Readonly<Record<string, DecoderSettingValue | null>>,
	): boolean {
		const state = this.decoders.get(id)
		if (!state || state.owner !== "config") return false
		const staged: Record<string, DecoderSettingValue | null> = {
			...(state.stagedOptions ?? {}),
		}
		for (const [key, value] of Object.entries(options))
			staged[key] = value === null ? null : structuredClone(value)
		state.stagedOptions = staged
		if (!this.stagedDiffers(state)) state.stagedOptions = null
		return state.stagedOptions !== null
	}

	/** WG8: true while the instance does not yet run with its staged options. */
	isRestartPending(id: string): boolean {
		const state = this.decoders.get(id)
		if (!state || state.owner !== "config") return false
		return this.stagedDiffers(state)
	}

	private stagedDiffers(state: DecoderState): boolean {
		const staged = state.stagedOptions
		if (!staged) return false
		const current = state.config.options ?? {}
		for (const [key, value] of Object.entries(staged))
			if (!sameJsonValue(current[key], value)) return true
		return false
	}

	/**
	 * WG8: replaces a stopped instance with one built from the current config
	 * plus the staged options, wired as `registerDecoder` wires a new one.
	 * Without differing staged options it does nothing. A failure keeps the old
	 * instance, config and staging, stops the decoder and throws
	 * DecoderRebuildError.
	 */
	/**
	 * Returns true when a new adapter instance replaced the previous one.
	 * `keepFailureAccounting` (a channel-invalidation restart) keeps
	 * restartCount, consecutiveFailures, the backoff and lastError.
	 */
	private rebuildIfPending(
		state: DecoderState,
		keepFailureAccounting = false,
		actorStarting = false,
	): boolean {
		if (state.owner !== "config" || !state.stagedOptions) return false
		if (!this.stagedDiffers(state)) {
			state.stagedOptions = null
			return false
		}
		if (
			state.decoder.getStatus().running ||
			(state.lifecycle?.pending && !actorStarting)
		)
			return false
		const id = state.config.id
		const options: Record<string, unknown> = { ...(state.config.options ?? {}) }
		for (const [key, value] of Object.entries(state.stagedOptions)) {
			if (value === null) delete options[key]
			else options[key] = structuredClone(value)
		}
		const config: DecoderConfig = { ...state.config, options }
		let decoder: Decoder
		try {
			decoder = this.registry.create(config, this.log)
			const declared = decoder.getRateRequirements?.()
			if (declared !== undefined) {
				try {
					validateDeclaredRateRequirements(
						declared,
						`decoders.${id}.rateRequirements`,
					)
				} catch (err) {
					decoder.removeAllListeners()
					throw err
				}
			}
		} catch (err) {
			this.log.error(
				{ decoderId: id, err: safeErrorFields(err) },
				"Decoder rebuild failed; previous instance kept",
			)
			const failure = new DecoderRebuildError()
			state.intentionallyStopped = true
			state.desiredRunning = false
			state.startMode = "auto"
			state.rateGeneration++
			state.suspension = null
			state.transition = null
			this.cancelScheduledRestart(state)
			this.unwireDecoderFromFanout(state)
			state.lastError = createDecoderLastError(failure, "error")
			this.updateDecoderHealth(state, "faulted")
			this.emitStatusChanged(state)
			throw failure
		}
		this.log.info(
			{ decoderId: id, type: config.type },
			"Rebuilding decoder with staged options",
		)
		// The old instance is stopped: drop its input and listeners.
		if (state.branchId !== null || state.channel !== null)
			this.detachBranch(state)
		const retired = state.decoder
		retired.removeAllListeners()
		state.decoder = decoder
		// Direct input: the retired instance's own stop() already ran or runs (started at its exit); one still running
		// is joined by the next start, a finished or fenced one ends here with its instance. Never a second stop() on it.
		const cleanup = state.directCleanup
		if (cleanup?.decoder === retired && (cleanup.settled || cleanup.fenced))
			delete state.directCleanup
		// Run the retired adapter's cleanup (timers, watchers) with its listeners
		// already detached; stop() is a no-op on an exited process. Not awaited:
		// the swap commits synchronously so no stop, remove, start or staging can
		// interleave with it.
		if (!state.lifecycle && cleanup?.decoder !== retired)
			void retired.stop().catch((err: unknown) => {
				this.log.warn(
					{ decoderId: id, err: safeErrorFields(err) },
					"Retired decoder cleanup failed",
				)
			})
		state.config = config
		if (this.config.enablement) {
			const effective = state.effectiveConfig ?? state.originalConfig ?? config
			const effectiveOptions = { ...effective.options }
			for (const [key, value] of Object.entries(state.stagedOptions)) {
				if (value === null) delete effectiveOptions[key]
				else effectiveOptions[key] = structuredClone(value)
			}
			state.effectiveConfig = { ...effective, options: effectiveOptions }
		}
		state.stagedOptions = null
		// Counters and derived views as on a fresh create.
		if (this.config.validateVersions) this.validateDecoderVersion(config)
		state.optionIssues = this.checkDecoderOptions(config)
		delete state.inputCaps
		if (!keepFailureAccounting) {
			state.restartCount = 0
			state.consecutiveFailures = 0
			state.currentDelay = this.config.restartDelay
			state.lastError = null
		}
		state.lastOutputAt = null
		state.lastStartedAt = null
		this.updateDecoderHealth(state, "running")
		this.setupDecoderEventHandlers(state)
		this.installParentLog(state)
		this.refreshRatePlan(state)
		this.emit("decoder:created", id)
		return true
	}

	/**
	 * After a rebuild on an internal start path (crash restart, resume): the
	 * same eligibility decision startDecoder makes. Returns the blocking
	 * eligibility, or null when the rebuilt decoder may be wired and started.
	 */
	private blockedAfterRebuild(state: DecoderState): Eligibility | null {
		if (state.decoder.caps.input === "external") return null
		const sourceId = this.selectedSourceId(state)
		const eligibility = this.assessEligibility(
			state,
			(sourceId ? this.sourceManager?.getCaps(sourceId) : undefined) ?? null,
		)
		state.ratePlan = eligibility.rate
		state.bandPlan = eligibility.band
		return eligibility.blockedBy === null ? null : eligibility
	}

	/**
	 * Gets a decoder by ID.
	 *
	 * @param id - The decoder ID
	 * @returns The decoder instance or undefined if not found
	 */
	getDecoder(id: string): Decoder | undefined {
		return this.decoders.get(id)?.decoder
	}

	/**
	 * Gets all managed decoders.
	 *
	 * @returns Array of all decoder instances
	 */
	getAllDecoders(): Decoder[] {
		return Array.from(this.decoders.values())
			.filter(state => state.owner !== "placement")
			.map(state => state.decoder)
	}

	/**
	 * Configs of the config-owned decoders managed now (created at startup or later),
	 * in creation order. Scanner probes are left out: they record inside scanner storage.
	 */
	getConfiguredDecoderConfigs(): readonly DecoderConfig[] {
		const configs: DecoderConfig[] = []
		for (const state of this.decoders.values())
			if (state.owner === "config")
				configs.push(state.originalConfig ?? state.config)
		return configs
	}

	/** The members of `getStatus` an ambient probe's per-line check reads, without building the rest. */
	probeEligibility(
		id: string,
	):
		| Pick<DecoderStatus, "running" | "health" | "suspended" | "owner">
		| undefined {
		const state = this.decoders.get(id)
		if (!state) return undefined
		return {
			running: !state.rawMixerStale && state.decoder.getStatus().running,
			health: state.lastHealth,
			suspended: state.suspension !== null,
			owner: state.owner,
		}
	}

	/**
	 * Gets the status of a decoder by ID (Requirement 4.5).
	 *
	 * @param id - The decoder ID
	 * @returns DecoderStatus or undefined if not found
	 */
	getStatus(id: string): DecoderStatus | undefined {
		const state = this.decoders.get(id)
		if (!state) return undefined
		return this.statusOf(state, this.placementWorkersOf(state))
	}

	/** Every decoder's placement workers, by parent id: built once per status list (getAllStatus). */
	private placementWorkersByParent(): Map<string, DecoderState[]> {
		const byParent = new Map<string, DecoderState[]>()
		for (const state of this.decoders.values()) {
			if (state.parentId === undefined) continue
			const workers = byParent.get(state.parentId)
			if (workers) workers.push(state)
			else byParent.set(state.parentId, [state])
		}
		return byParent
	}

	/** One decoder's placement workers (the states placed for it, `parentId`). */
	private placementWorkersOf(parent: DecoderState): DecoderState[] {
		return [...this.decoders.values()].filter(
			state => state !== parent && state.parentId === parent.config.id,
		)
	}

	private statusOf(
		state: DecoderState,
		workers: readonly DecoderState[],
	): DecoderStatus {
		const suspension =
			this.config.enablement && !state.placement && state.suspension
				? {
						...state.suspension,
						reasonCode:
							this.heldReason(state) ??
							(state.ratePlan?.verdict === "unusable"
								? (state.ratePlan.reasonCode ?? "unsupported-sample-rate")
								: this.isUnavailable(state)
									? "decoder-unavailable"
									: state.suspension.reasonCode === "channelizer-unavailable"
										? "channelizer-unavailable"
										: // Kept current by refreshUnplacedSuspension (3.13).
											state.suspension.reasonCode),
					}
				: state.suspension
		const incompatible =
			state.unplaced === "unsupported-input-format" ||
			state.unplaced === "unsupported-input-kind"
		const sourceError =
			incompatible && suspension
				? createDecoderLastError(
						state.decoder.caps.input === "iq"
							? "This decoder needs an IQ receiver with U8_IQ samples."
							: "This decoder needs a PCM audio source.",
						"error",
						suspension.since,
					)
				: null
		return {
			...state.decoder.getStatus(),
			health: state.lastHealth,
			restartCount: state.restartCount,
			...(state.optionIssues !== undefined
				? { optionIssues: state.optionIssues.map(issue => ({ ...issue })) }
				: {}),
			...(state.ratePlan ? { rateAssessment: state.ratePlan } : {}),
			...(state.bandPlan ? { bandAssessment: state.bandPlan } : {}),
			...(state.nextRestartAt ? { nextRestartAt: state.nextRestartAt } : {}),
			...(this.restartInFlight(state) ? { restartInFlight: true } : {}),
			desiredRunning: state.desiredRunning,
			suspended: state.suspension !== null,
			...(this.config.enablement && suspension
				? {
						suspension: {
							reasonCode: suspension.reasonCode as DecoderSuspensionReasonCode,
							since: suspension.since,
						},
					}
				: publicSuspension(state.suspension)),
			...(state.transition ? { transition: state.transition } : {}),
			...(state.desiredRunning ? { startMode: state.startMode } : {}),
			owner: state.owner,
			...(this.config.enablement && state.owner === "config"
				? {
						mode: this.modeFor(state).mode,
						modeSource: this.modeFor(state).source,
						origin: this.config.enablement.isCatalogue(
							state.originalConfig ?? state.config,
						)
							? ("catalogue" as const)
							: ("config" as const),
						placements: this.placementViews(state),
						...(state.admission?.admit === false
							? {
									efficiency: {
										detail: state.admission.detail,
										retryAt: new Date(
											Date.now() +
												state.admission.retryAtMs -
												performance.now(),
										).toISOString(),
										...lossCauseField(state),
									},
								}
							: {}),
						...this.hostBusyField(state),
						...this.efficiencyClearedField(state),
					}
				: {}),
			...(state.scannerJobId !== null
				? { scannerJobId: state.scannerJobId }
				: {}),
			...(state.owner === "scanner" ? { ephemeral: true as const } : {}),
			...describeDecoderStatusFields({
				config: state.config,
				caps: state.decoder.caps,
				assignedSourceId: state.assignedSourceId,
				lastError: sourceError ?? state.lastError,
				idleTimeoutMs: this.config.idleTimeout,
			}),
			...this.placementTargetFields(state),
			...this.placementLastOutput(state, workers),
			...this.placementTotals(state, workers),
			...this.counterFields(state),
		}
	}

	/**
	 * A parent's totals over its placement workers (the states placed for it, `parentId`):
	 * `stats` and `rateHistory` summed with its own, and `health` lifted from idle to running
	 * while a running worker produced output within `idleTimeout` (the window the health check
	 * idles a decoder after, performHealthChecks). Nothing for a decoder without workers: its
	 * own counters are its totals. A faulted or restarting parent keeps its own health (its own
	 * process failed, whatever its workers do).
	 */
	private placementTotals(
		parent: DecoderState,
		workers: readonly DecoderState[],
	): Partial<Pick<DecoderStatus, "stats" | "rateHistory" | "health">> {
		if (workers.length === 0) return {}
		const own = parent.decoder.getStatus()
		const stats = { ...own.stats }
		let rateHistory = own.rateHistory ? [...own.rateHistory] : undefined
		for (const worker of workers) {
			const status = worker.decoder.getStatus()
			stats.bytesIn += finiteCount(status.stats.bytesIn)
			stats.eventsOut += finiteCount(status.stats.eventsOut)
			stats.errors += finiteCount(status.stats.errors)
			const history = status.rateHistory
			// Rate buckets are wall minutes on every adapter: equal lengths align.
			if (history !== undefined) {
				// The first worker's buckets are sanitised like every sum's (finiteCount).
				if (rateHistory === undefined) rateHistory = history.map(finiteCount)
				else if (rateHistory.length === history.length)
					rateHistory = rateHistory.map((n, i) => n + finiteCount(history[i]))
			}
		}
		const health = this.publishedHealth(parent, workers)
		return {
			stats,
			...(rateHistory !== undefined ? { rateHistory } : {}),
			...(health !== parent.lastHealth ? { health } : {}),
		}
	}

	/**
	 * The health a decoder publishes, on REST (getStatus, placementTotals) and on the WS
	 * `decoder:health` (publishHealth) alike: its own, except that an idle parent is running while
	 * a running worker that is neither faulted nor restarting produced output within
	 * `idleTimeout` (the window performHealthChecks idles a decoder after).
	 */
	private publishedHealth(
		state: DecoderState,
		workers?: readonly DecoderState[],
	): DecoderHealth {
		if (state.lastHealth !== "idle") return state.lastHealth
		const now = Date.now()
		for (const worker of workers ?? this.placementWorkersOf(state)) {
			const status = worker.decoder.getStatus()
			const at = newestOutput(worker.lastOutputAt, status.lastOutputAt)
			if (
				status.running &&
				worker.lastHealth !== "faulted" &&
				worker.lastHealth !== "restarting" &&
				at !== undefined &&
				now - at.getTime() <= this.config.idleTimeout
			)
				return "running"
		}
		return "idle"
	}

	/** Sends `decoder:health` when the decoder's published health (publishedHealth) changed. */
	private publishHealth(
		state: DecoderState,
		workers?: readonly DecoderState[],
	): void {
		const health = this.publishedHealth(state, workers)
		if (state.lastPublishedHealth === health) return
		state.lastPublishedHealth = health
		try {
			this.emit("decoder:health", state.decoder.id, health)
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err), decoderId: state.decoder.id },
				"Error handling decoder health event, continuing operation",
			)
		}
	}

	/**
	 * `state` moved in place (another channel or centre, its child kept
	 * running): its pending local counts go to the old listening period, then
	 * its source starts a fenced one (decoder-counters.ts ListeningStart.fenced).
	 */
	private startMovedListening(
		state: DecoderState,
		previousId = state.config.id,
	): void {
		if (state.config.type === "dsd-fme")
			this.placementVoice?.resetCapture(previousId, state.config.id)
		flushDecoderCounters(state.decoder)
		this.counterStore.startListening(state.parentId ?? state.config.id, {
			source: state.counterSource,
			fenced: true,
		})
	}

	/** The root decoder's frame counters, when its adapter or its workers report any. */
	private counterFields(state: DecoderState): Pick<DecoderStatus, "counters"> {
		if (state.owner === "placement") return {}
		const counters = this.counterStore.view(state.config.id)
		return counters ? { counters } : {}
	}

	/**
	 * A decoder's placement workers (ids `<decoder>#<channel>@<source>`) decode
	 * for it, so its last output is the newest of its own and theirs; without
	 * this an instance decoder showed its parent's old output time. Each state's
	 * time is the newer of its adapter's stamp and the manager's own (set on
	 * every output it forwards), so an adapter that does not stamp still counts.
	 */
	private placementLastOutput(
		parent: DecoderState,
		workers: readonly DecoderState[],
	): Pick<DecoderStatus, "lastOutputAt"> {
		let latest = newestOutput(
			parent.decoder.getStatus().lastOutputAt,
			workers.length > 0 ? parent.lastOutputAt : null,
		)
		for (const state of workers)
			latest = newestOutput(
				latest,
				newestOutput(
					state.lastOutputAt,
					state.decoder.getStatus().lastOutputAt,
				),
			)
		return latest !== undefined ? { lastOutputAt: latest } : {}
	}

	private placementTargetFields(
		parent: DecoderState,
	): Pick<DecoderStatus, "targetFrequenciesHz"> {
		const states = [...this.decoders.values()].filter(
			state => state === parent || state.parentId === parent.config.id,
		)
		if (!states.some(state => state.placement)) return {}
		const targets = states.flatMap(state => {
			const placement = state.placement
			if (!placement) return []
			if (placement.channelHz !== null) return [placement.channelHz]
			if (placement.reach === "centre") {
				const centre = this.sourceManager?.getCaps(
					placement.sourceId,
				)?.centerFreq
				return typeof centre === "number" &&
					Number.isFinite(centre) &&
					centre > 0
					? [centre]
					: []
			}
			if (VFO_CHANNEL_TYPES.includes(state.config.type)) {
				const centre = this.sourceManager?.getCaps(
					placement.sourceId,
				)?.centerFreq
				const offset = state.config.options["offsetHz"] ?? 0
				if (
					typeof centre === "number" &&
					typeof offset === "number" &&
					Number.isFinite(centre + offset) &&
					centre + offset > 0
				)
					return [centre + offset]
				return []
			}
			// Raw wideband adapters keep their declared-frequency semantics.
			return resolveDecoderTargetFrequencies(state.config) ?? []
		})
		return {
			targetFrequenciesHz: targets.length ? [...new Set(targets)] : undefined,
		}
	}

	/**
	 * Rate plans for every decoder selecting `sourceId` as if that source ran
	 * at `sampleRateHz`. Pure: no tuner write, no caps change, no lifecycle.
	 * RTL-TCP sources reject rates librtlsdr cannot set.
	 */
	previewRates(sourceId: string, sampleRateHz: number): RatePreviewResult {
		const caps = this.sourceManager?.getCaps(sourceId)
		if (!caps) return { ok: false, reason: "source-not-found" }
		if (
			this.sourceManager?.isRtlTcpSource(sourceId) &&
			!isValidRtlSampleRate(sampleRateHz)
		)
			return { ok: false, reason: "unsupported-rate" }
		const items: RatePreviewItem[] = []
		for (const state of this.decoders.values()) {
			if (this.selectedSourceId(state) !== sourceId) continue
			if (state.decoder.caps.input === "external") continue
			items.push({
				decoderId: state.config.id,
				assessment: this.assessState(state, {
					...caps,
					sampleRate: sampleRateHz,
				}),
			})
		}
		return { ok: true, items }
	}

	/**
	 * Gets the status of all managed decoders (Requirement 4.5).
	 *
	 * @returns Array of DecoderStatus for all decoders
	 */
	/**
	 * A restart of the decoder or one of its placement workers is under way: a
	 * restart timer is set, a fired restart has not finished its respawn, or a
	 * manual restart is running. A pending placement start counts only while its
	 * automatic restart owns it (restartRunning ends at the
	 * PLACEMENT_STOP_TIMEOUT_MS race), so a start that never settles cannot hide
	 * Restart forever.
	 */
	private restartInFlight(parent: DecoderState): boolean {
		for (const state of this.decoders.values()) {
			if (state !== parent && state.parentId !== parent.config.id) continue
			if (
				state.restartTimer !== null ||
				state.restartRunning === true ||
				(state.manualRestarts ?? 0) > 0
			)
				return true
		}
		return false
	}

	getAllStatus(): DecoderStatus[] {
		// One pass for every parent's workers, not one per decoder (O(N), not O(N²)).
		const byParent = this.placementWorkersByParent()
		// The decoders getAllDecoders lists, in its order.
		return Array.from(this.decoders.values())
			.filter(state => state.owner !== "placement")
			.map(state =>
				this.statusOf(
					state,
					(byParent.get(state.config.id) ?? []).filter(w => w !== state),
				),
			)
	}

	/**
	 * Removes a decoder from management.
	 * Stops the decoder if running and cleans up resources.
	 *
	 * @param id - The decoder ID to remove
	 */
	async removeDecoder(id: string): Promise<void> {
		const state = this.decoders.get(id)
		if (!state) {
			return
		}

		this.log.info({ decoderId: id }, "Removing decoder")
		if (state.owner === "placement" || state.lifecycle)
			state.removalPending = true
		let stopFailed = false
		let stopError: unknown
		try {
			await this.stopDecoder(id)
			if (state.lifecycle?.pending && state.lifecycle.actual === "starting")
				await state.lifecycle.request("stopped")
		} catch (err) {
			if (
				state.owner !== "scanner" &&
				state.owner !== "placement" &&
				!state.lifecycle
			)
				throw err
			stopFailed = true
			stopError = err
		}
		if (
			(state.owner === "placement" || state.lifecycle) &&
			(state.decoder.getStatus().running ||
				state.lifecycle?.pending ||
				state.stopping)
		)
			throw (
				stopError ??
				new WaveKitError(
					"Placement worker is still running",
					"DECODER_STOP_PENDING",
				)
			)
		this.finalizeRemoval(state)
		if (stopFailed) throw stopError
	}

	private finalizeRemoval(state: DecoderState): void {
		const id = state.config.id
		if (this.decoders.get(id) !== state) return
		delete state.stopping
		delete state.removalPending

		if (state.placement)
			this.config.enablement?.gate?.forget(state.placement.key)
		if (state.parentId) {
			const parent = this.decoders.get(state.parentId)
			if (parent)
				parent.workerLog = [
					...(parent.workerLog ?? []),
					...(state.decoder.getLog?.(200) ?? []).map(entry => ({
						...entry,
						line: `[${state.placement?.channelHz}] ${entry.line}`,
					})),
				].slice(-200)
		}

		// A removed placement's last counts reach its parent's totals; what it
		// heard no longer describes the parent's air (decoder-counters.ts dropSource).
		if (state.parentId && this.decoders.has(state.parentId)) {
			flushDecoderCounters(state.decoder)
			this.counterStore.dropSource(state.parentId, state.counterSource)
		}

		if (
			state.parentId &&
			state.config.type === "dsd-fme" &&
			this.placementVoice
		)
			void this.placementVoice
				.removeChannel(id)
				.catch(() =>
					this.log.warn({ decoderId: id }, "Could not close placement audio"),
				)
		// Remove event listeners
		state.decoder.removeAllListeners()

		// Remove from map
		if (this.decoders.get(id) === state) {
			this.decoders.delete(id)
			this.decoderSetVersion++
			if (state.owner === "placement")
				this.emit("decoder:placement-removed", id)
			else {
				this.counterStore.forget(id)
				this.emit("decoder:removed", id)
			}
		}
	}

	/**
	 * Destroys the manager and all managed decoders.
	 */
	async destroy(): Promise<void> {
		this.destroying = true
		for (const state of this.decoders.values())
			if (state.direct?.phase === "exit-pending") this.cancelDirectExit(state)
		if (this.efficiencyTimer) clearTimeout(this.efficiencyTimer)
		this.efficiencyTimer = null
		if (this.tunedSettleTimer) clearTimeout(this.tunedSettleTimer)
		this.tunedSettleTimer = null
		if (this.reviveTimer) clearTimeout(this.reviveTimer)
		this.reviveTimer = null
		this.reviveTimerAt = null
		if (this.activityTimer) clearTimeout(this.activityTimer)
		this.activityTimer = null
		if (this.activityPassTimer) clearTimeout(this.activityPassTimer)
		this.activityPassTimer = null
		this.activityPassState = "idle"
		this.activityPassDirty = false
		try {
			this.activityUnsubscribe?.()
		} catch {
			/* An unsubscribe failure cannot block shutdown. */
		}
		this.activityUnsubscribe = null
		for (const state of this.pendingScannerChannels.keys())
			this.cancelScannerChannelAttempt(state)
		this.log.info("Destroying DecoderManager")

		// Stop health checks
		this.stopHealthChecks()
		this.clearChannelRetries()

		// Unsubscribe from source caps changes
		this.unsubscribeFromSourceCapsChanges()

		if (this.sourceConnectedHandler && this.sourceManager) {
			this.sourceManager.off("connected", this.sourceConnectedHandler)
			this.sourceConnectedHandler = null
		}
		if (this.sourceRemovedHandler && this.sourceManager) {
			this.sourceManager.off("removed", this.sourceRemovedHandler)
			this.sourceRemovedHandler = null
		}
		if (this.sourceGoneHandler && this.sourceManager) {
			this.sourceManager.off("source-removed", this.sourceGoneHandler)
			this.sourceGoneHandler = null
		}
		if (this.sourceFeedHandler && this.sourceManager) {
			this.sourceManager.off("feed-changed", this.sourceFeedHandler)
			this.sourceFeedHandler = null
		}
		if (this.sourceConnectedEvaluation && this.sourceManager) {
			this.sourceManager.off("connected", this.sourceConnectedEvaluation)
			this.sourceConnectedEvaluation = null
		}

		await this.stopAll()
		await this.digitalMemory?.close()

		for (const id of this.decoders.keys()) {
			await this.removeDecoder(id)
		}
		// After the stops above, which release their channels through it.
		this.setChannelizer(null)
		if (this.ownsSourceRouting) this.sourceRouting?.destroy()
	}

	private installParentLog(state: DecoderState): void {
		if (this.config.enablement && state.owner === "config") {
			const decoder = state.decoder
			const ownLog = decoder.getLog?.bind(decoder)
			decoder.getLog = (lines = 200) => {
				const entries = [...(ownLog?.(lines) ?? []), ...(state.workerLog ?? [])]
				for (const worker of this.decoders.values()) {
					if (worker.parentId !== state.config.id) continue
					for (const entry of worker.decoder.getLog?.(lines) ?? [])
						entries.push({
							...entry,
							line: `[${worker.placement?.channelHz}] ${entry.line}`,
						})
				}
				return entries.slice(-lines)
			}
		}
	}

	/** The input feeding this instance at the first line, before a delayed call announcement. */
	private snapshotCallBinding(
		state: DecoderState,
	): DecoderOutput["callBinding"] {
		const sourceId = state.assignedSourceId ?? this.selectedSourceId(state)
		if (!sourceId) return null
		const unknown = {
			sourceId,
			targetFrequenciesHz: [],
			tuningTrust: "unverified" as const,
		}
		try {
			if (!this.sourceManager || state.rawMixerStale || state.channelStale)
				return unknown
			let hz: number | undefined
			if (state.owner === "scanner") {
				// Pre-roll and replay belong to the requested probe channel.
				hz = state.config.frequencies?.[0]
			} else {
				const centre = this.sourceManager.getCaps(sourceId)?.centerFreq
				if (centre === undefined || !(centre > 0)) return unknown
				if (this.sourceManager.isRtlTcpSource(sourceId)) {
					const proof = this.sourceManager.tuningLedger.trustNow(sourceId)
					if (proof.trust === "unverified" || proof.frequency !== centre)
						return unknown
				}
				// An in-place move updates the placement. Otherwise a granted
				// channel already absorbed the offset. Only raw IQ needs a shift.
				hz =
					state.placement?.channelHz ??
					state.channel?.centerHz ??
					readChannelHz(state.config.options)
				if (hz === undefined) {
					const offset = state.config.options["offsetHz"]
					hz =
						centre +
						(typeof offset === "number" && Number.isFinite(offset) ? offset : 0)
				}
			}
			if (hz === undefined) return unknown
			const binding = this.callProvenance?.(state.parentId ?? state.config.id, {
				sourceId,
				channelHz: hz,
			})
			return {
				sourceId,
				targetFrequenciesHz: [hz],
				tuningTrust: binding?.tuningTrust ?? "unverified",
			}
		} catch {
			return unknown
		}
	}

	/**
	 * Sets up event handlers for a decoder to forward events and handle auto-restart.
	 * All handlers are wrapped in try-catch to ensure failure isolation (Requirement 10.1).
	 */
	private setupDecoderEventHandlers(state: DecoderState): void {
		const { decoder } = state
		if (decoder instanceof DsdFmeDecoder)
			decoder.callBinding = () => this.snapshotCallBinding(state)

		// The manager consumes output via events. Drain the parallel stream so
		// unattended decoders do not retain every event for the lifetime of the app.
		decoder.getOutput().resume()

		// Link lines (dsd-fme link control) of a placed decoder carry its binding like its outputs
		// (non-enumerable, set before any other listener reads the line). A placed worker is never
		// `decoder:created`, so its lines are also forwarded under the parent's id.
		decoder.prependListener("link", (line: unknown) => {
			if (state.rawMixerStale) return
			const placement = state.placement
			if (!placement || line === null || typeof line !== "object") return
			if (
				state.config.type === "dsd-fme" &&
				this.config.enablement?.activity &&
				decoder.getStatus().running &&
				isDsdActivitySync(line)
			) {
				let since = this.activitySince.get(placement.key)
				if (!since) {
					this.refreshActivitySince(this.activityMonoNow())
					since = this.activitySince.get(placement.key)
				}
				const tierKey = dsdTierKey(
					placement.decoderId,
					placement.sourceId,
					placement.channelHz ?? Number.NaN,
				)
				if (since && tierKey !== null) {
					// Renew on the manager's monotonic clock, never the event's wall time.
					const now = this.activityMonoNow()
					since.cleanSyncMonoMs = now
					since.demoted = false
					// The existing expiry timer re-reads the renewed deadline; steady
					// checked output asks for a pass only when the channel becomes held.
					this.digitalMemory?.note(tierKey, {
						decoderId: placement.decoderId,
						sourceId: placement.sourceId,
						hz: placement.channelHz!,
						checkedAt: Date.now(),
					})
					if (this.dsdChannelTiers.noteSync(tierKey, now))
						this.requestActivityPass()
				}
			}
			const binding = {
				sourceId: placement.sourceId,
				channelHz: placement.channelHz,
			}
			try {
				Object.defineProperty(line, "provenanceBinding", {
					value: binding,
					configurable: true,
				})
				if (state.parentId)
					this.emit("decoder:placed-link", state.parentId, line, binding)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Error forwarding placed link line, continuing operation",
				)
			}
		})

		// Frame counters (decoder-counters.ts), kept under the root decoder's id.
		decoder.on("counters", (event: DecoderCounterEvent) => {
			try {
				this.counterStore.record(
					state.parentId ?? decoder.id,
					event,
					state.counterSource,
				)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Error recording decoder counters, continuing operation",
				)
			}
		})

		// One open call per dsd-fme lane. The adapter drains its ends before
		// stop resolves, while the placement still names the old channel.
		const announced = new Map<string, z.infer<typeof RawCallStart>>()
		// Forward output events (Requirement 4.4, 4.6)
		// Also track last output time for health checks (Requirement 20.1, 20.2)
		// Wrapped in try-catch for failure isolation (Requirement 10.1)
		decoder.on("output", (original: DecoderOutput) => {
			const stale = state.rawMixerStale
			if (stale && original.type !== "call_end") return
			const parentId = state.parentId ?? decoder.id
			let output: DecoderOutput = state.placement
				? { ...original, decoder: parentId }
				: original
			if (state.config.type === "dsd-fme" && state.placement?.reach === "raw") {
				if (original.type === "call_start") {
					const start = RawCallStart.safeParse(original.data)
					if (start.success) announced.set(start.data.callId, start.data)
				} else if (original.type === "call_end") {
					const end = RawCallEnd.safeParse(original.data).data
					const start =
						end && !end.flags?.wavFileUpdate && announced.get(end.callId)
					if (start) announced.delete(start.callId)
					if (stale) {
						if (decoder instanceof DsdFmeDecoder)
							decoder.suppressWavUpdate(original)
						if (!start || !end) return
						const { encrypted, ...identity } = start
						const isEncrypted =
							encrypted || end.encrypted || end.flags?.encrypted
						output = {
							decoder: parentId,
							timestamp: original.timestamp,
							type: "call_end",
							data: {
								...identity,
								endedAt: end.endedAt,
								duration: end.duration,
								encryptionKnown: false,
								flags: {
									retuned: true,
									encrypted: isEncrypted === true,
									timeout: end.flags?.timeout === true,
								},
							},
						}
					}
				}
			} else if (stale) return
			// A placement copy drops non-enumerable fields. Keep the start snapshot
			// separate from the current placement that other listeners consume.
			if (output !== original && original.callBinding !== undefined)
				Object.defineProperty(output, "callBinding", {
					value: original.callBinding,
				})
			// Keep internal binding context out of serialized output and envelope metadata.
			if (state.parentId && state.config.type === "dsd-fme")
				Object.defineProperty(output, "voiceOwner", { value: state.config.id })
			if (state.placement)
				Object.defineProperty(output, "provenanceBinding", {
					value: {
						sourceId: state.placement.sourceId,
						channelHz: state.placement.channelHz,
					},
				})
			try {
				if (!stale) {
					state.lastOutputAt = new Date()
					state.currentDelay = this.config.restartDelay
					// Output proves the run is stable and ends any crash loop.
					state.consecutiveFailures = 0
					this.updateDecoderHealth(state, "running")
				}
				this.emit("decoder:output", parentId, output)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Error handling decoder output event, continuing operation",
				)
			}
			const publish = this.activityPublisher
			if (!publish) return
			try {
				publish(parentId, decoder.type, output)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Activity publisher failed, continuing operation",
				)
			}
		})

		// Forward error events (Requirement 4.6)
		// Wrapped in try-catch for failure isolation (Requirement 10.1)
		decoder.on("error", (error: Error) => {
			try {
				state.lastError = createDecoderLastError(error, "error")
				this.log.error(
					{ err: safeErrorFields(error), decoderId: decoder.id },
					"Decoder error",
				)
				this.emit("decoder:error", decoder.id, error)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Error handling decoder error event, continuing operation",
				)
			}
		})

		// Handle started event
		// Wrapped in try-catch for failure isolation (Requirement 10.1)
		decoder.on("started", () => {
			announced.clear()
			if (state.branchId) delete state.rawMixerStale
			// Each actual run earns its own dwell and sync evidence, even when a quick
			// restart never leaves a stopped state visible to an activity pass.
			if (
				state.placement &&
				isActivityDecoder(state.config.type) &&
				this.config.enablement?.activity
			) {
				const now = this.activityMonoNow()
				this.activitySince.set(state.placement.key, {
					chosenMonoMs:
						this.activitySince.get(state.placement.key)?.chosenMonoMs ?? now,
					startedMonoMs: now,
					cleanSyncMonoMs: null,
					demoted: false,
					listenCursorMonoMs: now,
					liveAtCursor: false,
					connectedAtCursor:
						this.sourceManager?.getStatus(state.placement.sourceId)
							?.connected === true,
				})
			}
			state.lifecycle?.kick()
			try {
				// A new run listens afresh (decoder-counters.ts startListening); the
				// previous child's last counts were flushed before it spawned.
				this.counterStore.startListening(state.parentId ?? decoder.id, {
					source: state.counterSource,
				})
				state.lastOutputAt = null
				state.lastStartedAt = new Date()
				// Reset health to running when decoder starts (Requirement 20.1),
				// except that a crash loop stays faulted until a run proves stable.
				if (!this.inCrashLoop(state)) this.updateDecoderHealth(state, "running")
				this.emit("decoder:started", decoder.id)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Error handling decoder started event, continuing operation",
				)
			}
		})

		// Handle stopped event
		// Wrapped in try-catch for failure isolation (Requirement 10.1)
		decoder.on("stopped", () => {
			this.dsdListenEnd(state)
			if (state.lifecycle && decoder.getStatus().running) return
			state.lifecycle?.exited()
			if (!decoder.getStatus().running && !state.lifecycle?.pending) {
				delete state.stopping
				if (state.removalPending) this.finalizeRemoval(state)
			}
			if (state.admission?.admit) delete state.admission
			delete state.admittedAtMs
			try {
				this.emit("decoder:stopped", decoder.id)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Error handling decoder stopped event, continuing operation",
				)
			}
		})

		// Forward health events from decoder (Requirement 20.4)
		// Wrapped in try-catch for failure isolation (Requirement 10.1)
		decoder.on("health", (health: DecoderHealth) => {
			try {
				this.updateDecoderHealth(state, health)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id },
					"Error handling decoder health event, continuing operation",
				)
			}
		})

		// Handle exit for auto-restart (Requirement 4.2)
		// Wrapped in try-catch for failure isolation (Requirement 10.1)
		decoder.on("exit", (code: number | null, signal: string | null) => {
			try {
				this.dsdListenEnd(state)
				this.handleDecoderExit(state, code, signal)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: decoder.id, code, signal },
					"Error handling decoder exit event, continuing operation",
				)
			}
		})
	}

	/**
	 * Handles decoder process exit for auto-restart logic (Requirement 4.2).
	 * Also handles health state transitions (Requirements 20.3).
	 * Ensures failure isolation - errors here don't affect other decoders (Requirement 10.1).
	 */
	private handleDecoderExit(
		state: DecoderState,
		code: number | null,
		signal: string | null,
	): void {
		const { decoder } = state
		if (state.lifecycle && decoder.getStatus().running) return
		const actor = state.lifecycle
		const parent = state.parentId ? this.decoders.get(state.parentId) : state
		const parentGeneration = parent?.parentIntent?.generation ?? 0
		const currentCrash =
			!actor ||
			(parent?.desiredRunning === true &&
				!parent.intentionallyStopped &&
				actor.runDecoderGeneration === parentGeneration)
		state.lifecycle?.exited()
		if (!decoder.getStatus().running && !state.lifecycle?.pending) {
			delete state.stopping
			if (state.removalPending) this.finalizeRemoval(state)
		}
		if (state.admission?.admit) delete state.admission
		delete state.admittedAtMs
		const now = Date.now()

		// A suspension stop is not a failure: keep the reservation, record no
		// lastError, schedule no restart and consume no budget.
		if (state.suspension !== null) {
			this.log.debug(
				{ decoderId: decoder.id, code, signal },
				"Decoder exited for rate suspension",
			)
			return
		}
		const deferred: DeferredExit = {
			code,
			signal,
			now,
			currentCrash,
			actor,
			parent,
			parentGeneration,
			exitAtMs: performance.now(),
			rateGeneration: state.rateGeneration,
			stopRevision: state.stopRevision,
			timer: null,
		}
		if (
			(state.direct || state.directChannelStop) &&
			this.directExit(state, deferred)
		)
			return
		this.finishDecoderExit(state, deferred)
	}

	/**
	 * What follows from an exit: the classification, error text, crash accounting and restart. A direct decoder's
	 * may run later, once its channel's fate is known (directExit); every other exit runs it at once. `channelStop`
	 * (direct input only): the exit of a stop that followed the channel's end, recorded as no failure at all.
	 */
	private finishDecoderExit(
		state: DecoderState,
		exit: DeferredExit,
		channelStop = false,
	): void {
		const { decoder } = state
		const { code, signal, now, currentCrash, actor, parent, parentGeneration } =
			exit

		// Clean up fanout branch on exit - wrapped in try-catch for isolation (Requirement 10.1)
		try {
			this.unwireDecoderFromFanout(state)
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err), decoderId: decoder.id },
				"Error unwiring decoder from fanout, continuing with exit handling",
			)
		}

		// Real exits carry a code or signal; (null, null) marks a failed restart
		// whose cause the restart path already recorded. An error from this same
		// run is more specific than the generic exit that follows it.
		const errorThisRun =
			state.lastError?.kind === "error" &&
			(state.lastStartedAt === null ||
				state.lastError.at.getTime() >= state.lastStartedAt.getTime())
		const realExit = code !== null || signal !== null
		if (
			!state.intentionallyStopped &&
			!channelStop &&
			realExit &&
			!errorThisRun
		)
			state.lastError = createDecoderExitError(code, signal)
		// Probes are never restarted: their input is single-use and the probe
		// pool owns their lifecycle (spec § 6.5).
		if (state.owner === "scanner") {
			if (!state.intentionallyStopped) {
				state.desiredRunning = false
				this.updateDecoderHealth(state, "faulted")
			}
			this.emitStatusChanged(state)
			return
		}

		// Don't restart if intentionally stopped
		if (state.intentionallyStopped || !currentCrash || channelStop) {
			this.log.debug(
				{ decoderId: decoder.id },
				"Decoder stopped intentionally, not restarting",
			)
			this.emitStatusChanged(state)
			return
		}

		// A run that produced output or lasted stableRunMs ends any crash loop
		// and resets the backoff; (null, null) is a failed restart, not a run.
		const startedAt = state.lastStartedAt?.getTime()
		const stableRun =
			realExit &&
			startedAt !== undefined &&
			((state.lastOutputAt !== null &&
				state.lastOutputAt.getTime() >= startedAt) ||
				now - startedAt >= this.config.stableRunMs)
		if (stableRun) {
			// The exit ending a stable run is not itself an unstable run.
			state.consecutiveFailures = 0
			state.currentDelay = this.config.restartDelay
		} else {
			state.consecutiveFailures++
		}

		// Check if max restarts exceeded (Requirement 20.3)
		if (
			this.config.maxRestarts > 0 &&
			state.restartCount >= this.config.maxRestarts
		) {
			this.log.error(
				{ decoderId: decoder.id, restartCount: state.restartCount },
				"Max restarts exceeded, not restarting - other decoders continue operating",
			)
			// Set health to faulted when crash loop detected (Requirement 20.3)
			this.updateDecoderHealth(state, "faulted")
			this.emitStatusChanged(state)
			this.emit("decoder:max-restarts", decoder.id, state.restartCount)
			return
		}

		// Schedule restart with exponential backoff
		state.restartCount++
		const delay = state.currentDelay

		this.log.info(
			{
				decoderId: decoder.id,
				code,
				signal,
				attempt: state.restartCount,
				delay,
			},
			"Decoder exited unexpectedly, scheduling restart - other decoders continue operating",
		)

		state.nextRestartAt = new Date(now + delay)
		this.updateDecoderHealth(
			state,
			this.inCrashLoop(state) ? "faulted" : "restarting",
		)
		this.emitStatusChanged(state)
		this.emit("decoder:restarting", decoder.id, state.restartCount, delay)

		const placementGeneration = actor?.generation
		const retryCurrent = () =>
			this.decoders.get(state.config.id) === state &&
			!state.intentionallyStopped &&
			(!actor ||
				(parent?.desiredRunning === true &&
					parent.parentIntent?.generation === parentGeneration &&
					actor.generation === placementGeneration &&
					actor.runDecoderGeneration === parentGeneration))
		const timer = setTimeout(() => {
			if (!retryCurrent()) {
				// A cancelled retry must not keep its deadline (it hides Restart).
				if (state.restartTimer === timer) {
					state.restartTimer = null
					state.nextRestartAt = null
					this.emitStatusChanged(state)
				}
				return
			}
			state.restartTimer = null
			state.nextRestartAt = null
			state.restartRunning = true

			// Use void to handle the promise without blocking
			const restart = async () => {
				if (!retryCurrent()) return
				if (actor) {
					actor.record("running", parentGeneration)
					actor.kick()
					const restartGeneration = actor.generation
					const restartCurrent = () =>
						this.decoders.get(state.config.id) === state &&
						!state.intentionallyStopped &&
						parent?.desiredRunning === true &&
						parent.parentIntent?.generation === parentGeneration &&
						actor.generation === restartGeneration
					// A failed start is one more unstable run: the exit path applies
					// the crash-loop accounting and schedules the next backoff.
					const conclude = () => {
						if (!actor.error || !restartCurrent() || state.restartTimer) return
						state.lastError = createDecoderLastError(
							new DecoderPlacementStartError(),
							"error",
						)
						this.log.error(
							{ decoderId: decoder.id },
							"Failed to restart decoder placement - other decoders continue operating",
						)
						this.handleDecoderExit(state, null, null)
					}
					const settled = actor.settled()
					let timer: ReturnType<typeof setTimeout> | undefined
					const bounded = await Promise.race([
						settled.then(() => true),
						new Promise<false>(resolve => {
							timer = setTimeout(
								() => resolve(false),
								PLACEMENT_STOP_TIMEOUT_MS,
							)
						}),
					])
					clearTimeout(timer)
					if (bounded) {
						conclude()
						return
					}
					// The actor keeps the unfinished start; the shared queue moves on.
					if (restartCurrent() && actor.pending) {
						state.lastError = createDecoderLastError(
							new DecoderPlacementStartError(),
							"error",
						)
						this.updateDecoderHealth(state, "faulted")
						this.emitStatusChanged(state)
						this.log.warn(
							{ decoderId: decoder.id },
							"Decoder placement restart did not settle in time - other decoders continue operating",
						)
					}
					void settled.then(conclude)
					return
				}
				try {
					// Wire to fanout and start
					if (
						state.intentionallyStopped ||
						this.decoders.get(state.config.id) !== state
					)
						return
					if (this.config.enablement) {
						this.clearExpiredAdmission(state)
						this.scheduleEfficiencyEvaluation()
						const eligibility = this.assessEligibility(state)
						if (eligibility.blockedBy) {
							await this.suspend(state, eligibility)
							return
						}
					}
					if (state.stagedOptions && this.rebuildIfPending(state)) {
						const blocked = this.blockedAfterRebuild(state)
						if (blocked) {
							await this.suspend(state, blocked)
							return
						}
					}
					const outcome = await this.startPlacement(
						state,
						() => !state.intentionallyStopped,
					)
					if (state.intentionallyStopped) {
						this.unwireDecoderFromFanout(state)
						return
					}
					if (!outcome.wired) {
						if (!outcome.superseded) this.holdForChannel(state, outcome)
						return
					}
					if (this.config.enablement) this.scheduleEfficiencyEvaluation()
					this.recheckStaleChannel(this.selectedSourceId(state), state)
				} catch (err) {
					// A failed rebuild already left the decoder stopped with its error.
					if (err instanceof DecoderRebuildError) return
					state.lastError = createDecoderLastError(err, "error")
					// Log failure but don't crash - failure isolation (Requirement 10.1)
					this.log.error(
						{ err: safeErrorFields(err), decoderId: decoder.id },
						"Failed to restart decoder - other decoders continue operating",
					)
					// Spawn failures do not emit exit, so retry them explicitly.
					if (!state.intentionallyStopped && !state.restartTimer) {
						this.handleDecoderExit(state, null, null)
					}
				}
			}
			const tracked = () =>
				restart().finally(() => {
					state.restartRunning = false
					this.emitStatusChanged(state)
				})
			if (state.placement && this.config.enablement?.gate) {
				this.capsWork = this.capsWork.then(tracked)
				void this.capsWork
			} else {
				void tracked()
			}
		}, delay)
		state.restartTimer = timer

		// Calculate next delay with exponential backoff (Requirement 4.2)
		// Formula: min(2^N * baseDelay, maxDelay)
		state.currentDelay = Math.min(
			state.currentDelay * 2,
			this.config.maxRestartDelay,
		)
	}

	/**
	 * Wires a decoder to a fanout branch for audio input.
	 * Only wires decoders that accept audio/IQ via stdin (input type != "external").
	 */
	private async wireDecoderToFanout(state: DecoderState): Promise<WireOutcome> {
		const { decoder, config } = state

		// Skip wiring for decoders that manage their own input
		// (external SDR decoders and network producers using rtl_tcp, etc.)
		if (decoder.caps.input === "external") {
			this.log.debug(
				{ decoderId: decoder.id, input: decoder.caps.input },
				"Skipping fanout wiring for external input decoder",
			)
			return { wired: true }
		}

		const sourceId = config.sourceId ?? this.sourceRouting?.getDefaultSourceId()
		if (config.sourceId && !this.sourceRouting) {
			throw new Error(
				`Source routing is not configured for decoder ${config.id}`,
			)
		}
		let caps: SourceCaps | undefined
		if (sourceId && this.sourceManager) {
			caps = this.sourceManager.getCaps(sourceId)
			if (caps) {
				state.inputCaps = { ...caps }
				// A caller-supplied channel IQ input (WG11 replay: cf32 at the capture rate) is not the
				// source stream: the source rate would add a spurious resample stage to the demod chain.
				if (
					!(
						state.input &&
						(config.options["inputIqFormat"] === "cf32" ||
							config.type === "dumpvdl2" ||
							config.type === "lora-meshtastic")
					)
				)
					this.updateDecoderOptions(decoder, {
						inputSampleRate: caps.sampleRate,
						inputCenterFreq: caps.centerFreq,
					})
			}
			this.refreshRatePlan(state, caps ?? null)
			this.sourceManager.assignDecoder(config.id, sourceId, {
				input: decoder.caps.input,
				wantsExclusiveSource: decoder.caps.wantsExclusiveSource ?? false,
			})
			state.assignedSourceId = sourceId
		}
		// Scanner probes read pre-roll + live bytes from the probe pool;
		// createEphemeralDecoder attaches the input after the spawn.
		if (state.input) return { wired: true }
		const provider = this.channelizer
		// This wiring replaces whatever channel was invalidated.
		state.channelStale = false
		const request = this.channelRequestFor(state, caps)
		if (provider && sourceId && request)
			return this.wireDecoderToChannel(state, provider, sourceId, request)
		// Raw path again (no channel request now): the decoder reads CU8.
		if (config.useChannelizer === true || state.placement?.reach === "raw")
			this.updateDecoderOptions(decoder, { inputIqFormat: "cu8" })
		const branchId = `decoder-${config.id}`
		const fanout = this.sourceRouting?.getFanout(sourceId) ?? this.fanout
		// Track resources before attaching so failed attachment is cleaned up too.
		state.branchId = branchId
		state.branchFanout = fanout
		// The branch receives data only once the decoder is reading: before its
		// process has spawned and connected stdin, bytes would only fill the
		// branch and count as drops against the newcomer.
		const branch = fanout.addBranch({
			id: branchId,
			decoderId: config.id,
			...(sourceId ? { sourceId } : {}),
			deferred: true,
		})
		decoder.attachInput(branch)
		const activate = () => {
			if (state.branchReady !== activate) return
			delete state.branchReady
			decoder.off("started", activate)
			if (state.branchFanout === fanout && state.branchId === branchId)
				fanout.activateBranch(branchId, startupBuffer(caps))
		}
		state.branchReady = activate
		if (decoder.getStatus().running) activate()
		else decoder.on("started", activate)

		this.log.debug(
			{ decoderId: decoder.id, branchId },
			"Decoder wired to fanout branch",
		)
		return { wired: true }
	}

	/**
	 * Feeds the decoder a channelizer channel instead of a raw branch
	 * (addendum §4). Every await is followed by the rate-model identity,
	 * generation and intent checks plus the channel-generation check; a
	 * rejection is returned for the caller to hold as a suspension (§5).
	 */
	private async wireDecoderToChannel(
		state: DecoderState,
		provider: ChannelProvider,
		sourceId: string,
		request: DecoderChannelRequestResult,
		retried = false,
	): Promise<WireOutcome> {
		if ("invalid" in request)
			return {
				wired: false,
				superseded: false,
				reasonCode: "channel-request-invalid",
				detail: request.invalid,
			}
		// Never wired over a direct channel whose exit still waits for its fate: recorded, released, then re-wired.
		if (state.direct?.phase === "exit-pending") this.cancelDirectExit(state)
		const generation = state.rateGeneration
		let attempt: ScannerChannelAttempt | null = null
		if (state.owner === "scanner") {
			if (
				!this.stillWanted(state, generation) ||
				state.intentionallyStopped ||
				this.selectedSourceId(state) !== sourceId ||
				state.assignedSourceId !== sourceId
			)
				return { wired: false, superseded: true }
			this.cancelScannerChannelAttempt(state)
			attempt = {
				state,
				provider,
				sourceId,
				rateGeneration: generation,
				terminal: false,
				invalidated: new Set(),
			}
			state.scannerChannelAttempt = attempt
			this.pendingScannerChannels.set(state, attempt)
		}
		const direct = attempt ? null : this.directInputFor(state)
		const result = await this.requestChannel(
			provider,
			sourceId,
			state,
			request,
			direct !== null,
		)
		if (attempt && this.pendingScannerChannels.get(state) === attempt)
			this.pendingScannerChannels.delete(state)
		if (!this.stillWanted(state, generation)) {
			if (attempt) this.cancelScannerChannelAttempt(state, attempt)
			if (result.ok)
				await this.discardChannel(provider, result.stream, result.channelId)
			return { wired: false, superseded: true }
		}
		if (!result.ok) {
			if (attempt) this.cancelScannerChannelAttempt(state, attempt)
			return {
				wired: false,
				superseded: false,
				reasonCode: result.reasonCode,
				detail: result.detail,
				...(result.race ? { race: true as const } : {}),
			}
		}
		if (
			attempt &&
			(!this.scannerAttemptLive(attempt) ||
				attempt.invalidated.has(
					JSON.stringify([result.generation, result.channelId]),
				) ||
				result.stream.destroyed ||
				result.stream.readableEnded ||
				result.generation !==
					this.scannerProviderGeneration(provider, sourceId) ||
				!this.scannerAttemptLive(attempt))
		) {
			this.cancelScannerChannelAttempt(state, attempt)
			await this.discardChannel(provider, result.stream, result.channelId)
			return {
				wired: false,
				superseded: false,
				reasonCode: "channelizer-unavailable",
				detail: "scanner channel grant is no longer live",
			}
		}
		if (
			!attempt &&
			result.generation !== provider.currentGeneration(sourceId)
		) {
			// Invalidated while pending (Review Focus 3): retried with the
			// current caps, never parked and never attached.
			await this.discardChannel(provider, result.stream, result.channelId)
			if (!this.stillWanted(state, generation))
				return { wired: false, superseded: true }
			if (retried)
				return {
					wired: false,
					superseded: false,
					reasonCode: "channelizer-unavailable",
					detail: "channel generation changed during two requests",
					race: true,
				}
			const caps = this.sourceManager?.getCaps(sourceId)
			if (caps) {
				state.inputCaps = { ...caps }
				this.updateDecoderOptions(state.decoder, {
					inputSampleRate: caps.sampleRate,
					inputCenterFreq: caps.centerFreq,
				})
			}
			const next = this.channelRequestFor(state, caps)
			if (!next)
				return {
					wired: false,
					superseded: false,
					reasonCode: "channelizer-unavailable",
					detail: `source ${sourceId} has no caps for a channel`,
				}
			return this.wireDecoderToChannel(state, provider, sourceId, next, true)
		}
		state.branchId = result.channelId
		state.branchFanout = null
		const realised = Object.freeze({
			outputRateHz: result.realised.outputRateHz,
			format: result.realised.format,
			groupDelaySamples: result.realised.groupDelaySamples,
		})
		const ref: OpenChannelRef = {
			centerHz: request.centerHz,
			provider,
			channelId: result.channelId,
			sourceId,
			generation: result.generation,
			realised,
			stream: result.stream,
			binding: attempt
				? Object.freeze({
						decoderId: state.config.id,
						sourceId,
						channelId: result.channelId,
						generation: result.generation,
						realised,
					})
				: null,
			ending: null,
		}
		state.channel = ref
		state.channelStale = false
		this.forgetDirect(state)
		const directSocket = result.directSocket
		if (directSocket && direct) {
			const granted = directStep(
				{ phase: "unwired" },
				{ type: "granted", direct: true },
			)
			state.direct = {
				ref,
				decoder: direct,
				phase: granted.next,
				inputEnded: null,
				// Every grant counts from zero, also one that reuses an earlier grant's id.
				countedSamples: 0,
			}
			this.subscribeChannelStats(provider)
		}
		attempt?.invalidated.clear()
		if (ref.binding) {
			const notified = this.notifyScannerChannel(
				"decoder:scanner-channel-granted",
				ref.binding,
			)
			if (!notified || !this.probeStartupLive(state, generation, ref)) {
				if (state.channel === ref) this.dropChannel(state, true)
				return { wired: false, superseded: true }
			}
		}
		this.channelizerUnavailableLogged = false
		// The channel is what stdin carries: its realised rate, its centre and
		// its sample format (cf32 tails skip the raw convert/shift/decimate).
		this.updateDecoderOptions(state.decoder, {
			inputSampleRate: ref.realised.outputRateHz,
			inputCenterFreq: request.centerHz,
			inputIqFormat: ref.realised.format,
		})
		if (attempt && !this.probeStartupLive(state, generation, ref))
			return { wired: false, superseded: true }
		if (directSocket && state.direct?.ref === ref)
			state.direct.decoder.attachDirectInput(directSocket)
		else state.decoder.attachInput(result.stream)
		if (attempt && !this.probeStartupLive(state, generation, ref)) {
			if (state.channel === ref) this.dropChannel(state, true)
			else if (!state.channel && !state.branchId) state.decoder.detachInput()
			return { wired: false, superseded: true }
		}
		state.ratePlan = this.assessState(state)
		this.log.debug(
			{ decoderId: state.config.id, channelId: result.channelId },
			"Decoder wired to channelizer channel",
		)
		return { wired: true, ...(attempt ? { scannerChannel: ref } : {}) }
	}

	/**
	 * A provider that throws is unavailable, never a decoder failure. With `direct`, a grant that carries the socket
	 * comes back with it as both `stream` (what every release destroys) and `directSocket`; a provider without a
	 * direct mode answers with a relay grant, which is wired as today.
	 */
	private async requestChannel(
		provider: ChannelProvider,
		sourceId: string,
		state: DecoderState,
		request: DecoderChannelRequest,
		direct = false,
	): Promise<
		ChannelRequestResult & { readonly directSocket?: DirectChannelSocket }
	> {
		try {
			if (direct) {
				const granted = await provider.requestChannel(
					sourceId,
					state.config.id,
					request,
					state.inputCaps,
					undefined,
					{ input: "direct" },
				)
				if (!granted.ok || !("socket" in granted)) return granted
				return {
					ok: true,
					stream: granted.socket,
					directSocket: granted.socket,
					channelId: granted.channelId,
					generation: granted.generation,
					realised: granted.realised,
				}
			}
			return await provider.requestChannel(
				sourceId,
				state.config.id,
				request,
				state.inputCaps,
			)
		} catch (err: unknown) {
			// The thrown message can carry paths or argv: only a safe code reaches
			// the status detail and its logs.
			const { code } = safeErrorFields(err)
			return {
				ok: false,
				reasonCode: "channelizer-unavailable",
				detail:
					code !== undefined
						? `channel request failed (${code})`
						: "channel request failed",
			}
		}
	}

	private async discardChannel(
		provider: ChannelProvider,
		stream: Readable,
		channelId: string,
	): Promise<void> {
		stream.destroy()
		try {
			await provider.releaseChannel(channelId)
		} catch (err: unknown) {
			this.log.warn(
				{ err: safeErrorFields(err), channelId },
				"Channel release failed",
			)
		}
	}

	/**
	 * The channel this instance wants for `caps`: only with a channelizer and
	 * `useChannelizer`. A throwing decoder is an invalid request, not a crash.
	 */
	private channelRequestFor(
		state: DecoderState,
		caps: SourceCaps | undefined,
	): DecoderChannelRequestResult | undefined {
		if (!this.channelizer || state.config.useChannelizer !== true || !caps)
			return undefined
		try {
			return state.decoder.getChannelRequest?.({
				sampleRateHz: caps.sampleRate,
				...(caps.centerFreq !== undefined ? { centerHz: caps.centerFreq } : {}),
			})
		} catch (err: unknown) {
			return { invalid: err instanceof Error ? err.message : String(err) }
		}
	}

	// ==========================================================================
	// Direct channel input (direct-channel-input.ts holds the decisions)
	// ==========================================================================

	private channelInputMode(): ChannelInputMode {
		return this.config.channelInput ?? processChannelInputMode(this.log)
	}

	/** Its direct input port, when this decoder takes its channel as stdin; null keeps the relay. */
	private directInputFor(state: DecoderState): DirectInputDecoder | null {
		if (state.owner === "scanner" || state.input) return null
		const port = directInputOf(state.decoder)
		return port && this.channelInputMode() === "direct" ? port : null
	}

	private capsKnown(state: DecoderState): boolean {
		const sourceId = this.selectedSourceId(state)
		return (
			sourceId !== undefined &&
			this.sourceManager?.getCaps(sourceId) !== undefined
		)
	}

	/** exit-pending's guard: still this instance, with no transition, start, stop or removal since the exit. */
	private deferredCurrent(state: DecoderState, d: DirectInputState): boolean {
		const exit = d.pending
		return (
			exit !== undefined &&
			state.direct === d &&
			this.decoders.get(state.config.id) === state &&
			state.rateGeneration === exit.rateGeneration &&
			state.stopRevision === exit.stopRevision
		)
	}

	private clearDeferredExit(d: DirectInputState): void {
		if (d.pending?.timer) clearTimeout(d.pending.timer)
		delete d.pending
	}

	/**
	 * Ends direct tracking (a release, an unwire, a new grant): its fate timer goes with it. An exit still waiting
	 * for its channel's fate is recorded as its crash, never dropped silently (recordAbandonedExit).
	 */
	private forgetDirect(state: DecoderState): void {
		const d = state.direct
		if (!d) return
		const exit = d.pending
		this.clearDeferredExit(d)
		if (exit && d.inputEnded !== "channel")
			this.recordAbandonedExit(state, exit)
		delete state.direct
	}

	/**
	 * The terminal event of a direct decoder's channel, in the turn it arrives and before the claim takes the
	 * channel. Returns the expected-exit follow-up to run after the claim, if any.
	 */
	private directChannelEnded(
		state: DecoderState,
		cause: string | undefined,
	): "restart" | "hold" | null {
		const d = state.direct
		if (!d || state.channel !== d.ref) return null
		const result = directStep(d, {
			type: "terminal",
			cause: cause === "client-gone" ? "client-gone" : "other",
			capsKnown: this.capsKnown(state),
			current: this.deferredCurrent(state, d),
		})
		d.phase = result.next
		switch (result.action) {
			case "end-input":
				d.inputEnded = "channel"
				return null
			case "crash":
				this.resolveDeferredCrash(state, d)
				return null
			case "expected-restart":
			case "expected-hold":
				d.inputEnded = "channel"
				this.clearDeferredExit(d)
				return result.action === "expected-hold" ? "hold" : "restart"
			case "drop": {
				// The claim that follows takes the ended channel; nothing is left to release. The table's `record`:
				// a client-gone confirms the crash the exit most likely was; any other end was the channel's.
				const exit = d.pending
				this.clearDeferredExit(d)
				if (exit && result.record === true)
					this.recordAbandonedExit(state, exit)
				this.forgetDirect(state)
				return null
			}
			default:
				// Wired, not spawned: today's handling (the claim's detach destroys the socket).
				if (d.phase === "unwired") this.forgetDirect(state)
				return null
		}
	}

	/**
	 * A direct decoder exited because its channel ended: no lastError, no crash accounting, no back-off. The caps
	 * worker restarts it once, as a stale one (failure accounting kept); with no caps it waits as a channel hold.
	 */
	private directExpectedExit(state: DecoderState, hold: boolean): void {
		if (state.direct?.inputEnded !== "channel") return
		if (state.decoder.getStatus().running) return // the exit is still to come
		// No stop() reached the adapter (the relay path keeps the child alive until the worker's stop): its per-run
		// state ends now, on this instance (startDirectCleanup).
		this.startDirectCleanup(state)
		this.log.info(
			{ decoderId: state.config.id, reasonCode: "channel-ended" },
			"Decoder input ended with its channel; restarting it",
		)
		if (hold) {
			this.holdForChannel(state, {
				reasonCode: "channelizer-unavailable",
				detail: "the channel closed with its source",
				race: true,
			})
			return
		}
		this.emitStatusChanged(state)
		this.recheckStaleChannel(this.selectedSourceId(state))
	}

	/** handleDecoderExit's direct branch: true when it took the exit (handled now, or deferred). */
	private directExit(state: DecoderState, exit: DeferredExit): boolean {
		const d = state.direct
		const channelStop = state.directChannelStop === true
		delete state.directChannelStop
		if (!d) {
			if (!channelStop) return false
			// The stop released the channel (and the direct state with it); this is that run's exit.
			const stopped = directStep(
				{ phase: "stopping" },
				{
					type: "exited",
					realExit: exit.code !== null || exit.signal !== null,
					intentional: state.intentionallyStopped || !exit.currentCrash,
					suspended: state.suspension !== null,
					holdsChannel: false,
					capsKnown: this.capsKnown(state),
					nowMs: exit.exitAtMs,
					channelEnded: true,
				},
			)
			if (stopped.action !== "expected-stop") return false
			this.finishDecoderExit(state, exit, true)
			return true
		}
		const result = directStep(d, {
			type: "exited",
			realExit: exit.code !== null || exit.signal !== null,
			intentional: state.intentionallyStopped || !exit.currentCrash,
			suspended: state.suspension !== null,
			holdsChannel: state.channel === d.ref,
			capsKnown: this.capsKnown(state),
			nowMs: exit.exitAtMs,
		})
		d.phase = result.next
		switch (result.action) {
			case "expected-restart":
			case "expected-hold":
				this.directExpectedExit(state, result.action === "expected-hold")
				return true
			case "defer":
				d.pending = exit
				this.armDirectFate(state, d, CHANNEL_FATE_MS)
				this.emitStatusChanged(state)
				return true
			default:
				return false
		}
	}

	/** The only per-decoder timer of direct input: armed in exit-pending, cleared on every way out of it. */
	private armDirectFate(
		state: DecoderState,
		d: DirectInputState,
		delayMs: number,
	): void {
		const exit = d.pending
		if (!exit) return
		if (exit.timer) clearTimeout(exit.timer)
		exit.timer = setTimeout(() => {
			exit.timer = null
			if (state.direct !== d || d.pending !== exit) return
			const now = performance.now()
			const result = directStep(
				{ phase: d.phase, exitAtMs: exit.exitAtMs },
				{
					type: "fate-due",
					nowMs: now,
					current: this.deferredCurrent(state, d),
				},
			)
			d.phase = result.next
			if (result.action === "wait")
				this.armDirectFate(
					state,
					d,
					Math.max(1, Math.ceil(exit.exitAtMs + CHANNEL_FATE_MS - now)),
				)
			else if (result.action === "crash") this.resolveDeferredCrash(state, d)
			else if (result.action === "drop")
				this.dropDeferredExit(state, d, result.record === true)
		}, delayMs)
	}

	/** Today's unexpected-exit handling, with the exit's own values; its unwire releases the channel. */
	private resolveDeferredCrash(state: DecoderState, d: DirectInputState): void {
		const exit = d.pending
		if (!exit) return
		this.clearDeferredExit(d)
		this.finishDecoderExit(state, exit)
	}

	/**
	 * The deferred tail is dropped: no restart and no restarting event; the channel is released if still held. With
	 * `record`, and no channel end seen, the exit is kept as the crash it most likely was (recordAbandonedExit).
	 */
	private dropDeferredExit(
		state: DecoderState,
		d: DirectInputState,
		record: boolean,
	): void {
		const exit = d.pending
		this.clearDeferredExit(d)
		if (record && exit && d.inputEnded !== "channel")
			this.recordAbandonedExit(state, exit)
		if (state.direct !== d) return
		if (state.channel === d.ref) this.releaseChannelOf(state)
		else this.forgetDirect(state)
	}

	/**
	 * finishDecoderExit's classification of an unexpected exit without its restart: lastError and the failure count,
	 * which the relay path writes at the exit itself, so a stop, suspend, removal or destroy that ends exit-pending
	 * never erases a real crash's record.
	 */
	private recordAbandonedExit(state: DecoderState, exit: DeferredExit): void {
		const errorThisRun =
			state.lastError?.kind === "error" &&
			(state.lastStartedAt === null ||
				state.lastError.at.getTime() >= state.lastStartedAt.getTime())
		if (!errorThisRun)
			state.lastError = createDecoderExitError(exit.code, exit.signal)
		const startedAt = state.lastStartedAt?.getTime()
		const stableRun =
			startedAt !== undefined &&
			((state.lastOutputAt !== null &&
				state.lastOutputAt.getTime() >= startedAt) ||
				exit.now - startedAt >= this.config.stableRunMs)
		if (stableRun) {
			state.consecutiveFailures = 0
			state.currentDelay = this.config.restartDelay
		} else {
			state.consecutiveFailures++
		}
		if (this.inCrashLoop(state)) this.updateDecoderHealth(state, "faulted")
		this.emitStatusChanged(state)
	}

	/** A stop, removal, suspend, start or destroy reached an exit-pending decoder: recorded, never restarted. */
	private cancelDirectExit(state: DecoderState): void {
		const d = state.direct
		if (!d) return
		const result = directStep(d, { type: "stop-requested" })
		d.phase = result.next
		if (result.action === "cancel")
			this.dropDeferredExit(state, d, result.record === true)
	}

	/**
	 * A requested stop of a direct decoder releases its channel before the child is signalled, so the channelizer
	 * never sees the child go first: no `client-gone`, no "Channel died", no invalidation, no source evaluation.
	 */
	private releaseDirectBeforeSignal(state: DecoderState): void {
		const d = state.direct
		if (!d) return
		const result = directStep(d, { type: "stop-requested" })
		d.phase = result.next
		if (result.action === "cancel")
			this.dropDeferredExit(state, d, result.record === true)
		else if (
			result.action === "release-then-signal" ||
			result.action === "release"
		) {
			const wired = result.action === "release"
			// The channel already ended under this run: the exit this stop causes is that end's restart, whichever
			// came first, so it outlives the release below (directExit, expected-stop).
			if (!wired && d.inputEnded === "channel") state.directChannelStop = true
			this.releaseChannelOf(state)
			if (wired) state.decoder.detachInput()
		}
	}

	/** A start abandoned after its direct channel was wired: the socket is destroyed and the channel released. */
	private directAbandoned(state: DecoderState): void {
		const d = state.direct
		if (!d || state.decoder.getStatus().running) return
		if (directStep(d, { type: "abandoned" }).action !== "release") return
		this.releaseChannelOf(state)
		state.decoder.detachInput()
	}

	/**
	 * Just before the decoder's start: a socket that closed meanwhile is a channel lost before start (no spawn). The
	 * decoder checks the same row again at its real spawn (directLostAtSpawn), for a channel that ends after this.
	 */
	private directBeforeStart(state: DecoderState): WireOutcome | null {
		const d = state.direct
		if (!d) return null
		const result = directStep(d, {
			type: "start",
			acquired: true,
			socketDestroyed: d.ref.stream.destroyed,
		})
		d.phase = result.next
		if (result.action !== "lost-before-start") return null
		return this.directLostBeforeStart(state)
	}

	/**
	 * The decoder refused to spawn: the direct channel it was granted closed while its start awaited (the channel
	 * ended, or its socket closed). The same hold as a socket found closed before the start; no spawn error.
	 */
	private directLostAtSpawn(state: DecoderState): WireOutcome {
		const d = state.direct
		if (d)
			d.phase = directStep(d, {
				type: "start",
				acquired: true,
				socketDestroyed: true,
			}).next
		return this.directLostBeforeStart(state)
	}

	/** lost-before-start: the channel is dropped if still held and the start ends as the channel-loss hold. */
	private directLostBeforeStart(state: DecoderState): WireOutcome {
		const d = state.direct
		if (d && state.channel === d.ref) this.dropChannel(state, true)
		this.forgetDirect(state)
		return {
			wired: false,
			superseded: false,
			reasonCode: "channelizer-unavailable",
			detail: "channel closed before the decoder started",
			race: true,
		}
	}

	/**
	 * The adapter's own stop() on a direct decoder that exited at its channel's end, once, on the instance that exited:
	 * a requested stop would have run it, and an adapter with per-run state (timers, open calls) must not start a new
	 * run on top of the old one. The process `exit` can come before its stdout and stderr end, and the lines still
	 * buffered are parsed after it (they can open a call), so stop() waits until that run's output has been read to
	 * its end. BaseDecoder has dropped its process by then, so nothing is signalled; a throw is logged. The whole run
	 * has one deadline, PLACEMENT_STOP_TIMEOUT_MS from here (the placement stop's): at it the instance is fenced, with
	 * one warning, and an output still open is closed so stop() runs then, once. Stops, starts and replacements join
	 * it (joinDirectCleanup).
	 */
	private startDirectCleanup(state: DecoderState): void {
		const decoder = state.decoder
		if (state.directCleanup?.decoder === decoder) return
		let timer: ReturnType<typeof setTimeout> | undefined
		let giveUp = (): void => {}
		const abandoned = new Promise<void>(resolve => {
			giveUp = resolve
		})
		// Whichever comes first, the drain or the deadline giving up on it, leads to the one stop().
		const run = Promise.race([decoderOutputDrained(decoder), abandoned])
			.then(() => decoder.stop())
			.catch((err: unknown) => {
				this.log.warn(
					{ err: safeErrorFields(err), decoderId: state.config.id },
					"Decoder cleanup after its channel ended failed; continuing",
				)
			})
			.finally(() => {
				// Kept until that instance starts again or is replaced: a later stop of the exited run is this one.
				cleanup.settled = true
				clearTimeout(timer)
			})
		const deadline = new Promise<void>(resolve => {
			timer = setTimeout(() => {
				if (!cleanup.settled) {
					this.fenceDirectCleanup(state, cleanup)
					// An output that never ended is closed and the adapter's stop() runs now (its timers, open calls),
					// with its listeners already gone; a stop() already running is not called again.
					abandonDecoderOutput(decoder)
					giveUp()
				}
				resolve()
			}, PLACEMENT_STOP_TIMEOUT_MS)
		})
		const cleanup: DirectCleanup = {
			decoder,
			run,
			deadline,
			settled: false,
			fenced: false,
		}
		state.directCleanup = cleanup
	}

	/**
	 * A cleanup that outlived its deadline: its instance never starts again. Still the decoder's instance, it loses
	 * its listeners now, so a stop() or a drain that resumes late reaches nothing the manager owns even if no start
	 * follows to replace it (replaceFencedDecoder).
	 */
	private fenceDirectCleanup(
		state: DecoderState,
		cleanup: DirectCleanup,
	): void {
		cleanup.fenced = true
		this.log.warn(
			{ decoderId: state.config.id, reasonCode: "cleanup-timeout" },
			"Decoder cleanup after its channel ended did not finish in time; its next start uses a new instance",
		)
		if (state.decoder === cleanup.decoder) cleanup.decoder.removeAllListeners()
	}

	/**
	 * Waits for a cleanup's run, at most until its one deadline (set when it started), so every joiner is released
	 * together. Joining counts as having stopped that exited run; a fenced cleanup is not waited for again.
	 */
	private async joinDirectCleanup(cleanup: DirectCleanup): Promise<void> {
		if (cleanup.settled || cleanup.fenced) return
		await Promise.race([cleanup.run, cleanup.deadline])
	}

	/**
	 * A fenced adapter never starts again: a new instance from the registry with the same config takes its place, as a
	 * staged-options rebuild does (failure accounting kept). The retired one keeps no listener, so a stop() that
	 * resumes late reaches nothing the manager owns.
	 */
	private replaceFencedDecoder(state: DecoderState): void {
		const { config } = state
		const decoder = this.registry.create(
			this.config.enablement
				? { ...config, options: { ...config.options } }
				: config,
			this.log,
		)
		const declared = decoder.getRateRequirements?.()
		if (declared !== undefined) {
			try {
				validateDeclaredRateRequirements(
					declared,
					`decoders.${config.id}.rateRequirements`,
				)
			} catch (err) {
				decoder.removeAllListeners()
				throw err
			}
		}
		this.log.info(
			{ decoderId: config.id, type: config.type },
			"Replacing a decoder instance whose cleanup did not finish",
		)
		if (state.branchId !== null || state.channel !== null)
			this.detachBranch(state)
		state.decoder.removeAllListeners()
		state.decoder = decoder
		delete state.directCleanup
		this.setupDecoderEventHandlers(state)
		this.installParentLog(state)
		this.refreshRatePlan(state)
		if (state.owner !== "placement") this.emit("decoder:created", config.id)
	}

	/** The spawn failed after the hand-over: Node releases the channel, so a later `client-gone` finds none. */
	private directSpawnFailed(state: DecoderState): void {
		const d = state.direct
		if (!d || state.decoder.getStatus().running) return
		if (directStep(d, { type: "spawn-failed" }).action !== "release") return
		this.releaseChannelOf(state)
		state.decoder.detachInput()
	}

	/** The caps worker restarts a direct decoder that exited at its channel's end, once. */
	private directRestartDue(state: DecoderState): boolean {
		const d = state.direct
		return (
			d !== undefined &&
			d.inputEnded === "channel" &&
			directStep(d, { type: "caps-worker" }).action === "channel-restart" &&
			!state.decoder.getStatus().running &&
			state.desiredRunning &&
			!state.intentionallyStopped &&
			state.suspension === null &&
			state.restartTimer === null &&
			!state.processStartPending &&
			!state.lifecycle?.pending
		)
	}

	private subscribeChannelStats(provider: ChannelProvider): void {
		if (this.channelStatsSubscription?.provider === provider) return
		this.unsubscribeChannelStats()
		const listener = (stats: ChannelStats) => {
			this.onChannelStats(provider, stats)
		}
		try {
			;(provider as ChannelProvider & DirectChannelPort).on(
				"channel-stats",
				listener,
			)
			this.channelStatsSubscription = { provider, listener }
		} catch (err: unknown) {
			this.log.debug(
				{ err: safeErrorFields(err) },
				"Channel provider gives no channel-stats; direct decoders count no input bytes",
			)
		}
	}

	private unsubscribeChannelStats(): void {
		const subscription = this.channelStatsSubscription
		if (!subscription) return
		this.channelStatsSubscription = null
		try {
			;(subscription.provider as ChannelProvider & DirectChannelPort).off(
				"channel-stats",
				subscription.listener,
			)
		} catch (err: unknown) {
			this.log.debug(
				{ err: safeErrorFields(err) },
				"channel-stats unsubscribe failed",
			)
		}
	}

	/**
	 * bytesIn of a direct decoder: mapped by the channel (provider, source, generation, id), never by decoder id,
	 * since a retuned worker changes its id while the channel keeps its own. Every 5 s, so a run shorter than one
	 * period, and the last part of any run, count nothing.
	 */
	private onChannelStats(provider: ChannelProvider, stats: ChannelStats): void {
		if (
			typeof stats !== "object" ||
			stats === null ||
			typeof stats.channelId !== "string" ||
			typeof stats.sourceId !== "string" ||
			typeof stats.generation !== "number"
		)
			return
		// A centre move that keeps the process reopens the same id in the same generation, so this match alone cannot
		// tell the old channel from the new one. ChannelizerManager's order does: it lists a stats entry only for an id
		// in its open table (the move empties it), and it grants the id again only after the old `closed` lifted the
		// close fence, on one FIFO event stream; so every stats entry and terminal event of the old channel is consumed
		// before the new grant, which starts counting from zero (countedSamples).
		for (const state of this.decoders.values()) {
			const d = state.direct
			if (
				!d ||
				d.ref.provider !== provider ||
				d.ref.sourceId !== stats.sourceId ||
				d.ref.generation !== stats.generation ||
				d.ref.channelId !== stats.channelId
			)
				continue
			const delta = channelStatsDelta(
				d.countedSamples,
				stats.outputSamples,
				stats.droppedSamples,
				stats.bytesPerSample,
			)
			d.countedSamples = delta.countedSamples
			if (delta.bytes > 0) d.decoder.addInputBytes(delta.bytes)
			return
		}
	}

	/** Releases the open channel, if any; call after detachInput (Review Focus 3). */
	private releaseChannelOf(state: DecoderState): void {
		this.forgetDirect(state)
		const ref = state.channel
		if (!ref) return
		state.channel = null
		this.cancelScannerChannelAttempt(state)
		if (ref.binding)
			this.notifyScannerChannel(
				"decoder:scanner-channel-ended",
				ref.binding,
				"released",
			)
		this.releaseChannelRef(ref)
	}

	/** Notification failure is isolated per listener; cleanup and other bindings must proceed. */
	private notifyScannerChannel(
		event: "decoder:scanner-channel-granted" | "decoder:scanner-channel-ended",
		binding: ScannerDecoderChannelBinding,
		reason?: "invalidated" | "released",
	): boolean {
		let delivered = true
		for (const listener of this.rawListeners(event)) {
			try {
				Reflect.apply(
					listener,
					this,
					reason === undefined ? [binding] : [binding, reason],
				)
			} catch (err: unknown) {
				delivered = false
				this.log.error(
					{ err: safeErrorFields(err), event, decoderId: binding.decoderId },
					"Scanner channel listener threw",
				)
			}
		}
		return delivered
	}

	private releaseChannelRef(ref: OpenChannelRef): void {
		// This is resource release initiation, never a native closure/drain acknowledgement.
		try {
			void ref.provider.releaseChannel(ref.channelId).catch((err: unknown) => {
				this.log.warn(
					{ err: safeErrorFields(err), channelId: ref.channelId },
					"Channel release failed",
				)
			})
		} catch (err: unknown) {
			this.log.warn(
				{ err: safeErrorFields(err), channelId: ref.channelId },
				"Channel release failed",
			)
		} finally {
			ref.stream.destroy()
		}
	}

	/**
	 * Takes the channel off a wired decoder and marks it stale for the
	 * worker. Review Focus 3: detach first, so the decoder's stdin never sees
	 * the socket's EOF; `release` only when the provider is not already
	 * tearing the channel down.
	 */
	private dropChannel(state: DecoderState, release: boolean): void {
		const ref = state.channel ?? state.endingChannel
		if (!ref) return
		if (state.channel === ref) this.claimChannel(state, ref, release)
		this.finishChannelDrop(state, ref)
	}

	/** No callbacks: batch termination claims every old identity before notifying any. */
	private claimChannel(
		state: DecoderState,
		ref: OpenChannelRef,
		release: boolean,
	): void {
		if (state.channel !== ref) return
		ref.ending = { release, cleanupStarted: false }
		state.endingChannel = ref
		// Claim termination before callbacks. Reentrant removal cannot end/release this ref twice.
		state.channel = null
		state.branchId = null
		state.branchFanout = null
		state.inputAttached = false
		state.channelStale = true
		this.cancelScannerChannelAttempt(state)
	}

	/** Completes only a previously claimed ref; never clears a successor's ownership. */
	private finishChannelDrop(state: DecoderState, ref: OpenChannelRef): void {
		const ending = ref.ending
		if (!ending || ending.cleanupStarted) return
		ending.cleanupStarted = true
		if (state.endingChannel === ref) state.endingChannel = null
		if (ref.binding)
			this.notifyScannerChannel(
				"decoder:scanner-channel-ended",
				ref.binding,
				ending.release ? "released" : "invalidated",
			)
		try {
			// An ended callback may have already installed a replacement on this instance.
			if (!state.channel && !state.branchId) state.decoder.detachInput()
		} catch (err: unknown) {
			this.log.warn(
				{ err: safeErrorFields(err), decoderId: state.config.id },
				"detachInput failed while dropping a channel",
			)
		}
		if (ending.release) this.releaseChannelRef(ref)
	}

	/**
	 * A rejected channel is a suspension, never a failure (addendum §5,
	 * Property 11): no restart budget, no backoff, no lastError, `enabled`
	 * untouched. The source reservation from wiring is kept. `heldPrior`
	 * is a suspension that a resume attempt cleared (no run in between).
	 */
	private holdForChannel(
		state: DecoderState,
		outcome: ChannelHold,
		heldPrior?: DecoderSuspension | null,
	): void {
		if (state.admission?.admit) delete state.admission
		delete state.admittedAtMs
		state.suspension = {
			reasonCode: outcome.reasonCode,
			since: suspensionSince(state.suspension ?? heldPrior, outcome.reasonCode),
		}
		state.transition = null
		if (state.lastHealth === "restarting")
			this.updateDecoderHealth(state, "running")
		const fields = {
			decoderId: state.config.id,
			reasonCode: outcome.reasonCode,
			detail: outcome.detail,
		}
		if (outcome.reasonCode === "channelizer-unavailable") {
			this.scheduleChannelRetry(this.selectedSourceId(state))
			if (outcome.race) {
				this.log.debug(fields, "Channel request raced a retune; will retry")
			} else {
				if (!this.channelizerUnavailableLogged)
					this.log.error(
						fields,
						"Channelizer unavailable; channelised decoders suspended",
					)
				this.channelizerUnavailableLogged = true
			}
		} else {
			if (!this.config.enablement)
				this.log.info(fields, "Decoder suspended: channel not admitted")
		}
		this.emitStatusChanged(state)
	}

	/**
	 * Lets the serial worker restart decoders whose channel was invalidated:
	 * every stale decoder on the source, or only `state` when given (a start
	 * that was in flight when its channel went away).
	 */
	private recheckStaleChannel(
		sourceId: string | undefined,
		state?: DecoderState,
	): void {
		if (!sourceId || (state && !state.channelStale)) return
		this.enqueueSourceEvaluation(sourceId, {
			caps: this.sourceManager?.getCaps(sourceId) ?? null,
			adapt: false,
		})
	}

	/** A wanted decoder on `sourceId` is held because the channelizer is unavailable. */
	private heldForChannelizer(sourceId: string): boolean {
		for (const state of this.decoders.values())
			if (
				state.desiredRunning &&
				state.suspension?.reasonCode === "channelizer-unavailable" &&
				this.selectedSourceId(state) === sourceId
			)
				return true
		return false
	}

	/**
	 * PF6/A14: nothing else re-evaluates a source once ChannelizerManager's
	 * crash-loop window expires, so one bounded retry per source is kept
	 * while any decoder there is held for channelizer-unavailable.
	 */
	private scheduleChannelRetry(sourceId: string | undefined): void {
		if (!sourceId || this.destroying || this.channelRetryTimers.has(sourceId))
			return
		const timer = setTimeout(() => {
			this.channelRetryTimers.delete(sourceId)
			if (!this.heldForChannelizer(sourceId)) return
			this.enqueueSourceEvaluation(sourceId, {
				caps: this.sourceManager?.getCaps(sourceId) ?? null,
				adapt: false,
			})
		}, DecoderManager.CHANNELIZER_RETRY_MS)
		this.channelRetryTimers.set(sourceId, timer)
	}

	/** Cancels the source's retry; with `ifIdle`, only when nothing there is held. */
	private clearChannelRetry(
		sourceId: string | undefined,
		ifIdle = false,
	): void {
		if (!sourceId) return
		const timer = this.channelRetryTimers.get(sourceId)
		if (!timer || (ifIdle && this.heldForChannelizer(sourceId))) return
		clearTimeout(timer)
		this.channelRetryTimers.delete(sourceId)
	}

	private clearChannelRetries(): void {
		for (const timer of this.channelRetryTimers.values()) clearTimeout(timer)
		this.channelRetryTimers.clear()
	}

	/**
	 * Unwires a decoder from its fanout branch.
	 */
	private unwireDecoderFromFanout(state: DecoderState): void {
		this.forgetDirect(state)
		this.cancelScannerChannelAttempt(state)
		if ((state.owner === "scanner" && state.channel) || state.endingChannel)
			this.dropChannel(state, true)
		const { decoder, branchId, branchFanout, assignedSourceId, inputAttached } =
			state
		if (state.branchReady) {
			decoder.off("started", state.branchReady)
			delete state.branchReady
		}
		try {
			if (branchId || inputAttached) decoder.detachInput()
		} finally {
			try {
				if (branchId) branchFanout?.removeBranch(branchId)
			} finally {
				this.releaseChannelOf(state)
				state.channelStale = false
				state.branchId = null
				state.branchFanout = null
				state.inputAttached = false
				state.assignedSourceId = null
				if (assignedSourceId && this.decoders.get(state.config.id) === state) {
					this.sourceManager?.unassignDecoder(state.config.id)
					this.sourceRouting?.releaseUnused(assignedSourceId)
				}
			}
		}
		if (branchId) {
			this.log.debug(
				{ decoderId: decoder.id, branchId },
				"Decoder unwired from fanout branch",
			)
		}
	}

	// ============================================================================
	// Dynamic Sample Rate Handling
	// ============================================================================

	/**
	 * Sets the source manager for dynamic sample rate handling.
	 * Should be called after creating the DecoderManager to enable auto-restart
	 * when source sample rates change via TunerRelay.
	 *
	 * @param sourceManager - The source manager instance
	 */
	setSourceManager(
		sourceManager: SourceManager,
		routing?: SourceFanoutRouter,
	): void {
		if (this.sourceConnectedHandler && this.sourceManager) {
			this.sourceManager.off("connected", this.sourceConnectedHandler)
		}
		if (this.sourceRemovedHandler && this.sourceManager) {
			this.sourceManager.off("removed", this.sourceRemovedHandler)
		}
		if (this.sourceGoneHandler && this.sourceManager) {
			this.sourceManager.off("source-removed", this.sourceGoneHandler)
		}
		if (this.sourceFeedHandler && this.sourceManager) {
			this.sourceManager.off("feed-changed", this.sourceFeedHandler)
		}
		if (this.sourceConnectedEvaluation && this.sourceManager) {
			this.sourceManager.off("connected", this.sourceConnectedEvaluation)
		}
		this.unsubscribeFromSourceCapsChanges()
		if (this.ownsSourceRouting) this.sourceRouting?.destroy()
		this.sourceManager = sourceManager
		this.sourceRouting =
			routing ??
			new SourceFanoutRouter(
				sourceManager,
				this.fanout,
				this.log,
				sourceManager.getAllStatus()[0]?.id,
			)
		this.ownsSourceRouting = !routing
		this.sourceConnectedHandler = sourceId => {
			this.sourceConnectedMono.set(sourceId, this.activityMonoNow())
			const caps = sourceManager.getCaps(sourceId)
			if (caps) this.detachStaleMixers(sourceId, caps)
			for (const state of this.decoders.values()) {
				const selected =
					state.config.sourceId ?? this.sourceRouting?.getDefaultSourceId()
				if (!state.branchId || selected !== sourceId) continue
				try {
					sourceManager.assignDecoder(state.config.id, sourceId, {
						input: state.decoder.caps.input,
						wantsExclusiveSource:
							state.decoder.caps.wantsExclusiveSource ?? false,
					})
					state.assignedSourceId = sourceId
				} catch (err) {
					this.log.error(
						{ err: safeErrorFields(err), decoderId: state.config.id, sourceId },
						"Source reassignment failed",
					)
					this.unwireDecoderFromFanout(state)
					void this.stopDecoder(state.config.id).catch(error => {
						this.log.error(
							{ err: safeErrorFields(error), decoderId: state.config.id },
							"Failed to stop decoder after source reassignment failure",
						)
					})
				}
			}
		}
		sourceManager.on("connected", this.sourceConnectedHandler)
		// Connect and removal are evaluated by the same serial worker as caps
		// changes; a removed source has no rate (plan unknown, never reassigned).
		const connectedEvaluation = (sourceId: string) =>
			this.enqueueSourceEvaluation(sourceId, {
				caps: sourceManager.getCaps(sourceId) ?? null,
				adapt: false,
			})
		sourceManager.on("connected", connectedEvaluation)
		this.sourceRemovedHandler = sourceId => {
			this.clearChannelRetry(sourceId)
			this.enqueueSourceEvaluation(sourceId, { caps: null, adapt: false })
		}
		this.sourceConnectedEvaluation = connectedEvaluation
		sourceManager.on("removed", this.sourceRemovedHandler)
		// "removed" also fires on reconnect, where the scan taint must survive;
		// "source-removed" means the source is gone for good.
		this.sourceGoneHandler = sourceId => {
			this.scanTainted.delete(sourceId)
			this.dsdChannelTiers.dropSource(sourceId)
			this.digitalMemory?.dropSource(sourceId)
			this.sourceConnectedMono.delete(sourceId)
			this.efficiencyEvaluations.delete(sourceId)
		}
		sourceManager.on("source-removed", this.sourceGoneHandler)
		this.sourceFeedHandler = sourceId => {
			void this.evaluateSourceNow(sourceId).catch((err: unknown) =>
				this.log.warn(
					{ err: safeErrorFields(err), sourceId },
					"Re-evaluating decoders after a feed change failed",
				),
			)
		}
		sourceManager.on("feed-changed", this.sourceFeedHandler)
		this.subscribeToSourceCapsChanges()
	}

	/**
	 * Subscribes to source caps changes and restarts affected decoders.
	 * This enables automatic pipeline adaptation when SDR++ users change sample rates.
	 * Uses debouncing to prevent rapid successive restarts.
	 */
	private subscribeToSourceCapsChanges(): void {
		if (!this.sourceManager || this.capsChangedHandler) return

		this.capsChangedHandler = (sourceId: string, caps: SourceCaps) => {
			this.detachStaleMixers(sourceId, caps)
			this.enqueueSourceEvaluation(sourceId, { caps, adapt: true })
		}

		this.sourceManager.on("caps-changed", this.capsChangedHandler)
		this.log.debug("Subscribed to source caps changes")
	}

	/** Stop feeding fixed-frequency raw mixers before the next block, even during a sweep. */
	private detachStaleMixers(sourceId: string, caps: SourceCaps): void {
		for (const state of this.decoders.values()) {
			const placement = state.placement
			if (
				!state.branchFanout ||
				placement?.reach !== "raw" ||
				placement.channelHz === null ||
				placement.sourceId !== sourceId ||
				(!inputChanged(state.inputCaps, caps) &&
					state.inputCaps?.centerFreq === caps.centerFreq)
			)
				continue
			state.rawMixerStale = true
			this.detachBranch(state)
		}
	}

	/**
	 * Queues a source evaluation for the serial worker. The latest caps per
	 * source win; a pending caps change keeps its pipeline adaptation.
	 */
	private enqueueSourceEvaluation(
		sourceId: string,
		evaluation: PendingSourceEvaluation,
	): void {
		if (!this.capsChangedHandler) return
		const previous = this.pendingCapsChanges.get(sourceId)
		// Only a caps change re-arms this source's delay. Ordinary requests
		// join it and another receiver's sweep cannot keep it waiting.
		let timer = previous?.timer
		if (!timer || evaluation.adapt) {
			clearTimeout(timer)
			const due = setTimeout(() => {
				void this.drainCapsChanges({ sourceId, timer: due })
			}, DecoderManager.CAPS_CHANGE_DEBOUNCE_MS)
			timer = due
		}
		this.pendingCapsChanges.set(sourceId, {
			timer,
			caps: evaluation.caps,
			adapt:
				evaluation.caps !== null && (evaluation.adapt || !!previous?.adapt),
		})
	}

	/** Explicit drains flush all sources. A timer only drains its own still-current request. */
	private drainCapsChanges(due?: PendingTimer): Promise<void> {
		this.capsWork = this.capsWork.then(() => this.runPendingCapsChanges(due))
		return this.capsWork
	}

	private async runPendingCapsChanges(due?: PendingTimer): Promise<void> {
		this.applyingCaps = true
		try {
			const ids = due ? [due.sourceId] : [...this.pendingCapsChanges.keys()]
			for (const id of ids) {
				if (!this.capsChangedHandler) break
				const evaluation = this.pendingCapsChanges.get(id)
				if (!evaluation || (due && due.timer !== evaluation.timer)) continue
				clearTimeout(evaluation.timer)
				this.pendingCapsChanges.delete(id)
				await this.handleCapsChange(id, evaluation.caps, evaluation.adapt)
			}
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err) },
				"Failed to apply source tuning changes",
			)
		} finally {
			this.applyingCaps = false
		}
	}

	/**
	 * Handles a debounced caps change event.
	 */
	private async handleCapsChange(
		sourceId: string,
		caps: SourceCaps | null,
		adapt = true,
	): Promise<void> {
		// Every decoder on this source is evaluated below.
		if (this.config.enablement) {
			await this.reconcilePlacements(sourceId)
			this.noteEfficiencyEvaluation(sourceId)
		}
		const affectedDecoders: string[] = []

		// Every decoder selecting this source gets a fresh plan and, if the
		// operator wants it running, a suspend/resume decision (spec §4.3).
		// Only running stdin decoders are adapted to a caps change.
		for (const [decoderId, state] of [...this.decoders]) {
			if (this.decoders.get(decoderId) !== state) continue
			if (this.selectedSourceId(state) !== sourceId) continue
			// The probe pool stops and re-creates probes on every epoch (H5).
			if (state.owner === "scanner") continue
			// R5: a rate change re-arms the suboptimal-rate warning even while
			// the decoder is not adapted (suspended), so a returning rate warns.
			if (caps && state.suboptimalRateWarned !== caps.sampleRate)
				delete state.suboptimalRateWarned
			const adapting = await this.evaluateRate(state, caps)
			// Removal can consume a pending caps event. Compare the returning
			// capture with the actual pipeline even on a plain connection event.
			if (
				adapting &&
				caps &&
				(adapt ||
					state.channelStale ||
					(state.inputCaps &&
						(inputChanged(state.inputCaps, caps) ||
							state.inputCaps.centerFreq !== caps.centerFreq)))
			)
				affectedDecoders.push(decoderId)
			// A direct decoder that exited at its channel's end is restarted here, once, like a stale one.
			else if (caps && state.direct && this.directRestartDue(state))
				affectedDecoders.push(decoderId)
		}

		if (affectedDecoders.length === 0 || !caps) return

		this.log.info(
			{
				sourceId,
				newSampleRate: caps.sampleRate,
				affectedDecoders,
			},
			"Source caps changed, updating decoder options",
		)

		// Each restart keeps the instance it was decided for and why: a
		// parent's restart re-places its workers, so a worker listed here may
		// be gone or replaced by the time its turn comes (nothing to restart).
		const restartDecoders = new Map<
			string,
			{ state: DecoderState; cause: CapsRestartCause }
		>()
		const referenceRestarts = new Set<string>()
		// Update each decoder's inputSampleRate option BEFORE restart
		// This ensures the decoder rebuilds its pipeline with the correct sample rate
		for (const decoderId of affectedDecoders) {
			const state = this.decoders.get(decoderId)
			if (!state) continue

			const previous = state.inputCaps
			const passive =
				[
					"dsd-fme",
					"multimon-ng",
					"rtl433",
					"readsb",
					"acarsdec",
					"ais-catcher",
					"direwolf",
				].includes(state.config.type) ||
				(state.config.type === "lora-meshtastic" &&
					!state.config.options["followCenter"])
			// rtl_433 holds the stdin centre as `-f` (its `freq` reference): a raw
			// placement restarts when the capture centre moves, so the running
			// process always reports frequencies against the current centre. LoRa
			// on a fixed slot holds its offset from the centre as `--shift-hz`.
			const referenceMoved =
				(state.config.type === "rtl433" ||
					(VFO_CHANNEL_TYPES.includes(state.config.type) &&
						readChannelHz(state.config.options) !== undefined) ||
					(state.config.type === "lora-meshtastic" &&
						!state.config.options["followCenter"])) &&
				!state.channel &&
				previous?.centerFreq !== caps.centerFreq
			// A decoder reading the whole source hears other air once its centre
			// moves, even when it keeps running (decoder-counters.ts startListening).
			if (
				!state.channel &&
				previous !== undefined &&
				previous.centerFreq !== caps.centerFreq
			)
				this.startMovedListening(state)
			const cause: CapsRestartCause | null =
				previous === undefined
					? "input-format"
					: previous.sampleRate !== caps.sampleRate
						? "sample-rate"
						: inputChanged(previous, caps)
							? "input-format"
							: !passive
								? "active-pipeline"
								: state.channelStale
									? "channel-stale"
									: null
			if (cause !== null) restartDecoders.set(decoderId, { state, cause })
			else if (referenceMoved) {
				// A reference move is not a new start: crash accounting survives it,
				// and a pending crash retry starts the process with the new centre.
				if (!state.restartTimer) {
					restartDecoders.set(decoderId, { state, cause: "reference-moved" })
					referenceRestarts.add(decoderId)
				}
			}
			state.inputCaps = { ...caps }
			// An open channel keeps feeding the channel's rate and centre.
			if (state.channel) continue

			try {
				// Propagate the new sample rate to the decoder's options
				this.updateDecoderOptions(state.decoder, {
					inputSampleRate: caps.sampleRate,
					inputCenterFreq: caps.centerFreq,
				})
				this.log.debug(
					{
						decoderId,
						inputSampleRate: caps.sampleRate,
					},
					"Updated decoder inputSampleRate before restart",
				)
			} catch (err) {
				this.log.warn(
					{ decoderId, err: safeErrorFields(err) },
					"Failed to update decoder options before restart",
				)
			}
		}

		// Restart only pipelines whose input format/rate or tuned arguments changed.
		for (const [decoderId, planned] of restartDecoders) {
			if (!this.capsChangedHandler || this.destroying) break
			const state = this.decoders.get(decoderId)
			// Removed or re-placed meanwhile (its parent's restart re-plans its
			// workers): the new instance started with the current caps.
			if (state !== planned.state) {
				this.log.debug(
					{ decoderId, cause: planned.cause },
					"Decoder replaced before its caps restart; skipping",
				)
				continue
			}
			if (state.intentionallyStopped) continue
			// Only its channel was stale and something rewired it meanwhile. Unwiring
			// clears the flag too, so skip only a worker that is running or starting.
			if (
				planned.cause === "channel-stale" &&
				!state.channelStale &&
				(state.decoder.getStatus().running || state.processStartPending)
			)
				continue
			if (state.channelStale || referenceRestarts.has(decoderId))
				state.keepFailureAccounting = true
			try {
				await this.restartDecoder(decoderId)
			} catch (err) {
				this.log.error(
					{ decoderId, cause: planned.cause, err: safeErrorFields(err) },
					planned.cause === "sample-rate"
						? "Failed to restart decoder after sample rate change"
						: "Failed to restart decoder after source change",
				)
			} finally {
				// Not carried into a later operator start if the restart bailed.
				if (state) state.keepFailureAccounting = false
			}
		}

		// Check for suboptimal sample rates and emit warnings
		for (const decoderId of affectedDecoders) {
			const state = this.decoders.get(decoderId)
			if (!state) continue

			const decoderCaps = state.decoder.caps
			if (decoderCaps?.preferredSampleRates?.length) {
				const preferred = decoderCaps.preferredSampleRates
				const current = caps.sampleRate
				// R5: once per decoder and rate; a preferred rate re-arms it.
				if (preferred.includes(current)) delete state.suboptimalRateWarned
				else if (state.suboptimalRateWarned !== current) {
					state.suboptimalRateWarned = current
					this.log.warn(
						{
							decoderId,
							currentSampleRate: current,
							preferredRates: preferred,
						},
						"Decoder running with suboptimal sample rate",
					)
				}
			}
		}
	}

	/**
	 * Unsubscribes from source caps changes.
	 */
	private unsubscribeFromSourceCapsChanges(): void {
		for (const { timer } of this.pendingCapsChanges.values())
			clearTimeout(timer)
		this.pendingCapsChanges.clear()
		if (this.capsChangedHandler && this.sourceManager) {
			this.sourceManager.off("caps-changed", this.capsChangedHandler)
			this.capsChangedHandler = null
			this.log.debug("Unsubscribed from source caps changes")
		}
	}

	// ============================================================================
	// Reversible rate suspension (rate model B2)
	// ============================================================================

	/** Serialized rate-related status, to publish only on real changes. */
	private rateKey(state: DecoderState): string {
		return JSON.stringify([
			state.ratePlan,
			state.bandPlan,
			state.suspension,
			state.transition,
			state.desiredRunning,
		])
	}

	private publishIfRateChanged(state: DecoderState, before: string): void {
		if (this.rateKey(state) !== before) this.emitStatusChanged(state)
	}

	/** Still the same, wanted instance after an await in a transition. */
	private stillWanted(state: DecoderState, generation: number): boolean {
		return (
			!this.destroying &&
			this.decoders.get(state.config.id) === state &&
			state.rateGeneration === generation &&
			state.desiredRunning
		)
	}

	/**
	 * Applies one source evaluation to one decoder. Returns true when the
	 * decoder is running normally and the caller may adapt its pipeline.
	 */
	private async evaluateRate(
		state: DecoderState,
		caps: SourceCaps | null,
	): Promise<boolean> {
		const before = this.rateKey(state)
		const refusedDetail =
			state.admission?.admit === false ? state.admission.detail : undefined
		this.clearExpiredAdmission(state)
		const eligibility = this.assessEligibility(state, caps)
		const plan = eligibility.rate
		state.bandPlan = eligibility.band
		const external = state.decoder.caps.input === "external"
		const running = state.decoder.getStatus().running
		const terminalFault =
			!running && !state.restartTimer && state.lastHealth === "faulted"

		if (
			(external && !this.config.enablement) ||
			!state.desiredRunning ||
			state.intentionallyStopped
		) {
			state.ratePlan = plan
			this.publishIfRateChanged(state, before)
			return false
		}

		if (state.suspension) {
			// Removal keeps a suspended decoder suspended on its own source.
			if (caps === null) {
				state.ratePlan = plan
				this.publishIfRateChanged(state, before)
			} else if (
				eligibility.blockedBy === null &&
				this.sameChannelAnswer(state, caps)
			) {
				// Review Focus 5: identical caps get the same admission answer.
				state.ratePlan = plan
				this.publishIfRateChanged(state, before)
			} else if (
				eligibility.blockedBy === null &&
				this.efficiencyStillRefused(state)
			) {
				// R4: a due refusal the gate repeats is not a resume; the
				// suspension and its since stand, published only when the
				// refusal's detail changes.
				state.ratePlan = plan
				if (
					state.admission?.admit === false &&
					state.admission.detail !== refusedDetail
				)
					this.emitStatusChanged(state)
				else this.publishIfRateChanged(state, before)
			} else if (eligibility.blockedBy === null) {
				await this.resume(state, plan)
			} else if (state.transition === "suspending") {
				await this.suspend(state, eligibility) // retry a failed stop
			} else {
				state.ratePlan = plan
				state.suspension = {
					reasonCode: eligibility.blockedBy,
					since: suspensionSince(state.suspension, eligibility.blockedBy),
				}
				// Removal drops assignments; a returning source is held again.
				this.ensureReservation(state)
				this.publishIfRateChanged(state, before)
			}
			return false
		}

		if (caps !== null && eligibility.blockedBy !== null && !terminalFault) {
			await this.suspend(state, eligibility)
			return false
		}

		// A removed source leaves running decoders running (today's behaviour).
		state.ratePlan = plan
		this.publishIfRateChanged(state, before)
		return running
	}

	/**
	 * R4: re-asks the gate for a decoder suspended for efficiency whose
	 * refusal fell due, before resuming it. A refusal is kept as the new
	 * admission (the suspension stays). An admission only lets the resume
	 * proceed: it is not counted as running, so startPlacementNow asks the
	 * gate afresh (two resumes admitted here against the same headroom must
	 * not both start).
	 */
	private efficiencyStillRefused(state: DecoderState): boolean {
		const gate = this.config.enablement?.gate
		if (
			!gate ||
			!state.placement ||
			state.suspension?.reasonCode !== "efficiency-budget" ||
			!this.awaitsEfficiency(state) ||
			this.gateExempt(state)
		)
			return false
		const running = this.runningPlacements()
		const decision = gate.admit(
			this.admissionPlacement(state.placement, running),
			running,
			performance.now(),
		)
		if (decision.admit) return false
		state.admission = decision
		this.scheduleEfficiencyEvaluation()
		return true
	}

	/**
	 * A channel suspension that the same caps would only repeat (delta E10b).
	 * channelizer-unavailable is retried on every evaluation (plan A14, PF6).
	 */
	private sameChannelAnswer(state: DecoderState, caps: SourceCaps): boolean {
		const code = state.suspension?.reasonCode
		const previous = state.inputCaps
		return (
			(code === "channel-outside-capture" ||
				code === "channel-request-invalid") &&
			!state.channelStale &&
			previous !== undefined &&
			previous.sampleRate === caps.sampleRate &&
			previous.centerFreq === caps.centerFreq &&
			previous.format === caps.format &&
			previous.kind === caps.kind
		)
	}

	/**
	 * Stops the process and detaches its branch but keeps the source
	 * reservation and intent. A failed stop leaves transition "suspending"
	 * until the process exits.
	 */
	private async suspend(
		state: DecoderState,
		eligibility: Eligibility,
	): Promise<void> {
		const id = state.config.id
		if (state.admission?.admit) delete state.admission
		delete state.admittedAtMs
		state.rateGeneration++
		const reasonCode = eligibility.blockedBy ?? "unsupported-sample-rate"
		state.suspension = {
			reasonCode,
			since: suspensionSince(state.suspension, reasonCode),
		}
		state.transition = "suspending"
		state.ratePlan = eligibility.rate
		state.bandPlan = eligibility.band
		this.cancelScheduledRestart(state)
		if (state.lastHealth === "restarting")
			this.updateDecoderHealth(state, "running")
		if (!this.config.enablement)
			this.log.info(
				{
					decoderId: id,
					reasonCode: state.suspension.reasonCode,
					...efficiencyDetailField(state),
				},
				"Suspending decoder (see reasonCode)",
			)
		this.emitStatusChanged(state)

		try {
			if (
				state.lifecycle?.actual === "starting" &&
				!state.decoder.getStatus().running
			) {
				void this.stopPlacement(state).catch(() => {})
			} else if (state.decoder.getStatus().running || state.lifecycle)
				await this.stopPlacement(state)
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err), decoderId: id },
				"Failed to stop decoder for rate suspension",
			)
			this.emitStatusChanged(state)
			return
		}
		// A stop/remove meanwhile owns cleanup (full unwire, intent cleared).
		if (
			this.destroying ||
			this.decoders.get(id) !== state ||
			!state.desiredRunning ||
			!state.suspension
		)
			return

		this.detachBranch(state)
		try {
			this.reserveSource(state)
		} catch (err) {
			this.log.warn(
				{ err: safeErrorFields(err), decoderId: id },
				"Could not keep the source reservation for a suspended decoder",
			)
		}
		state.transition = null
		this.emitStatusChanged(state)
	}

	/** Rewires and starts a suspended decoder whose source rate and band are usable again. */
	private async resume(
		state: DecoderState,
		plan: DecoderRateAssessment,
	): Promise<void> {
		const id = state.config.id
		const generation = ++state.rateGeneration
		state.ratePlan = plan
		// After a failed suspension stop the old process may still run with the
		// pre-suspension options. Stop it while still suspended, so its exit is
		// not treated as a crash, then start a fresh pipeline.
		if (state.decoder.getStatus().running) {
			try {
				await this.stopPlacement(state)
			} catch (err) {
				this.log.error(
					{ err: safeErrorFields(err), decoderId: id },
					"Failed to stop the surviving process before resuming; will retry",
				)
				this.emitStatusChanged(state)
				return
			}
			if (!this.stillWanted(state, generation) || !state.suspension) return
		}
		// A channel hold re-requests its channel on every evaluation (A14, PF6):
		// that is not a resume until the channel opens, and a repeated hold
		// keeps the suspension's since.
		const prior = state.suspension
		const channelRetry =
			prior !== null && isChannelAdmissionReason(prior.reasonCode)
		// R4: the gate admitted an efficiency hold; its resume is published
		// once, when the start settles (every exit below publishes).
		const quiet = prior?.reasonCode === "efficiency-budget"
		state.suspension = null
		state.transition = "resuming"
		this.clearChannelRetry(this.selectedSourceId(state), true)
		if (channelRetry)
			this.log.debug(
				{ decoderId: id, reasonCode: prior.reasonCode },
				"Re-requesting channel for a held decoder",
			)
		else if (!this.config.enablement)
			this.log.info(
				{ decoderId: id },
				"Resuming decoder: source rate and band are usable",
			)
		if (!quiet) this.emitStatusChanged(state)

		const abandon = async (startedProcess: boolean) => {
			if (state.transition === "resuming") state.transition = null
			if (this.decoders.get(id) !== state) return
			if (startedProcess) {
				try {
					await this.stopPlacement(state)
				} catch (err) {
					this.log.error(
						{ err: safeErrorFields(err), decoderId: id },
						"Failed to stop a decoder whose resume was superseded",
					)
				}
			}
			if (!state.desiredRunning) this.unwireDecoderFromFanout(state)
			this.emitStatusChanged(state)
		}

		try {
			if (state.stagedOptions && this.rebuildIfPending(state)) {
				const blocked = this.blockedAfterRebuild(state)
				if (blocked) {
					// Still ineligible with the rebuilt config: stay suspended.
					state.transition = null
					const reasonCode = blocked.blockedBy ?? "unsupported-sample-rate"
					state.suspension = {
						reasonCode,
						since: suspensionSince(prior, reasonCode),
					}
					await this.suspend(state, blocked)
					return
				}
			}
			const outcome = await this.startPlacement(state, () =>
				this.stillWanted(state, generation),
			)
			if (!this.stillWanted(state, generation))
				return await abandon(outcome.wired)
			if (!outcome.wired) {
				if (outcome.superseded) return await abandon(false)
				this.holdForChannel(state, outcome, prior)
				return
			}
		} catch (err) {
			if (err instanceof DecoderRebuildError) return await abandon(false)
			if (!this.stillWanted(state, generation)) return await abandon(false)
			state.transition = null
			// A real spawn failure: record it and use the normal backoff/budget.
			state.lastError = createDecoderLastError(err, "error")
			this.log.error(
				{ err: safeErrorFields(err), decoderId: id },
				"Failed to resume decoder",
			)
			this.handleDecoderExit(state, null, null)
			return
		}
		if (!this.stillWanted(state, generation)) return await abandon(true)
		if (channelRetry && !this.config.enablement)
			this.log.info({ decoderId: id }, "Resuming decoder: channel opened")
		state.transition = null
		this.emitStatusChanged(state)
		this.recheckStaleChannel(this.selectedSourceId(state), state)
	}

	/** Re-reserves the selected source if the reservation was lost. */
	private ensureReservation(state: DecoderState): void {
		const sourceId = this.selectedSourceId(state)
		if (!sourceId || !this.sourceManager) return
		if (this.sourceManager.getAssignedSource(state.config.id) === sourceId)
			return
		try {
			this.reserveSource(state)
		} catch (err) {
			this.log.warn(
				{ err: safeErrorFields(err), decoderId: state.config.id, sourceId },
				"Could not restore the source reservation for a suspended decoder",
			)
		}
	}

	/** Reserves the selected source for this decoder without a fanout branch. */
	private reserveSource(state: DecoderState): void {
		const sourceId = this.selectedSourceId(state)
		if (!sourceId || !this.sourceManager) return
		if (state.decoder.caps.input === "external") return
		const caps = this.sourceManager.getCaps(sourceId)
		if (!caps && state.unplaced === "source-rate-unknown") return
		if (caps && decoderInputMismatch(state.decoder.caps.input, caps)) {
			this.sourceManager.unassignDecoder(state.config.id)
			state.assignedSourceId = null
			return
		}
		this.sourceManager.assignDecoder(state.config.id, sourceId, {
			input: state.decoder.caps.input,
			wantsExclusiveSource: state.decoder.caps.wantsExclusiveSource ?? false,
		})
		state.assignedSourceId = sourceId
	}

	/**
	 * Removes the fanout branch but keeps assignedSourceId and the source
	 * reservation (unlike unwireDecoderFromFanout, which releases both).
	 */
	private detachBranch(state: DecoderState): void {
		const { decoder, branchId, branchFanout, assignedSourceId } = state
		if (state.branchReady) {
			decoder.off("started", state.branchReady)
			delete state.branchReady
		}
		try {
			if (branchId) decoder.detachInput()
		} finally {
			try {
				if (branchId) branchFanout?.removeBranch(branchId)
			} finally {
				this.releaseChannelOf(state)
				state.channelStale = false
				state.branchId = null
				state.branchFanout = null
				if (branchId && assignedSourceId)
					this.sourceRouting?.releaseUnused(assignedSourceId)
			}
		}
	}

	// ============================================================================
	// Rate plan (reporting only; rate model B1)
	// ============================================================================

	/**
	 * `hostBusy` while the decoder's source drops samples for host starvation
	 * (the gate's hostBusy, held for HOST_BUSY_HOLD_MS after the latest host loss).
	 */
	private hostBusyField(state: DecoderState): { hostBusy?: DecoderHostBusy } {
		const gate = this.config.enablement?.gate
		if (typeof gate?.hostBusy !== "function") return {}
		// Only a decoder the host loss reached: one of its running placements
		// reads a branch that dropped (or lost samples charged to the whole
		// source). A decoder reading no fanout branch, or not running, is not.
		const reads = new Map<string, string[]>()
		for (const item of this.decoders.values()) {
			if (item !== state && item.parentId !== state.config.id) continue
			if (!item.placement || !item.decoder.getStatus().running) continue
			const branch = this.placementInputBranch(
				item,
				item.placement.sourceId,
			).inputBranch
			if (branch === undefined) continue
			const branches = reads.get(item.placement.sourceId) ?? []
			branches.push(branch)
			reads.set(item.placement.sourceId, branches)
		}
		try {
			for (const [sourceId, branches] of reads) {
				const busy = gate.hostBusy(sourceId, branches)
				if (busy)
					return {
						hostBusy: {
							congestedBranches: busy.congestedBranches,
							loopLagP99Ms: busy.loopLagP99Ms,
						},
					}
			}
		} catch {
			/* Unreadable: not reported busy. */
		}
		return {}
	}

	/**
	 * What an operator start's shed clear left (clearTunedLossShed), while no
	 * later decision replaced it: `blocked` null when the gate would re-admit
	 * it on probation, else the refusal's detail. Read by the start answer.
	 */
	private efficiencyClearedField(state: DecoderState): {
		efficiencyCleared?: { blocked: DecoderEfficiencyDetail | null }
	} {
		let readmitted = false
		for (const item of this.decoders.values()) {
			if (item !== state && item.parentId !== state.config.id) continue
			const cleared = item.efficiencyCleared
			if (cleared === undefined || item.decoder.getStatus().running) continue
			const admission = item.admission
			if (admission?.admit === false && admission !== cleared.due)
				return { efficiencyCleared: { blocked: admission.detail } }
			readmitted = true
		}
		return readmitted ? { efficiencyCleared: { blocked: null } } : {}
	}

	private selectedSourceId(state: DecoderState): string | undefined {
		return state.config.sourceId ?? this.sourceRouting?.getDefaultSourceId()
	}

	/**
	 * Instance rate plan for `caps`: undefined resolves the pipeline's input
	 * caps, else the selected source's caps; null means the source rate is
	 * unknown (for example the source was removed). Never throws.
	 */
	private assessState(
		state: DecoderState,
		caps?: SourceCaps | null,
	): DecoderRateAssessment {
		const resolved = this.resolveCaps(state, caps)
		try {
			const requirements =
				state.decoder.getRateRequirements?.() ??
				state.decoder.caps.rateRequirements
			const adapter = resolved
				? state.decoder.getRateAdapter?.({ sampleRateHz: resolved.sampleRate })
				: undefined
			const context: DecoderRateContext = {
				...(resolved
					? {
							source: {
								// Recording pipelines are the IQ ones.
								kind: resolved.kind === "recording" ? "iq" : resolved.kind,
								rateHz: resolved.sampleRate,
							},
						}
					: {}),
				...(adapter ? { adapter } : {}),
			}
			const plan = assessDecoderRate(requirements, context)
			// Addendum §2: an open channel's realised rate replaces the raw
			// adapter; the source checks are the same as for every instance.
			// 3.19: the decoder's own plan for the channel rate says whether it
			// converts the channel again before its process reads it.
			const channel = state.channel
			return channel && resolved && plan.verdict !== "unusable"
				? channelisedRatePlan(
						requirements,
						context,
						channel.realised,
						state.decoder.getRateAdapter?.({
							sampleRateHz: channel.realised.outputRateHz,
						}),
					)
				: plan
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err), decoderId: state.config.id },
				"Rate assessment failed; reporting unknown",
			)
			return { verdict: "unknown", reasonCode: "adaptation-unknown" }
		}
	}

	/**
	 * Caps to assess against: undefined resolves the pipeline's input caps,
	 * else the selected source's caps; null means unknown (source removed).
	 */
	private resolveCaps(
		state: DecoderState,
		caps?: SourceCaps | null,
	): SourceCaps | undefined {
		if (caps === null) return undefined
		const sourceId = this.selectedSourceId(state)
		// inputCaps describe the running pipeline only while it is wired; a
		// stopped decoder's old inputCaps must not outlive later caps changes.
		return (
			caps ??
			(state.branchId ? state.inputCaps : undefined) ??
			(sourceId ? this.sourceManager?.getCaps(sourceId) : undefined)
		)
	}

	/**
	 * Band check for `caps` (same resolution as assessState). The window is
	 * what the instance pipeline keeps around the centre. Never throws.
	 */
	private assessBand(
		state: DecoderState,
		caps?: SourceCaps | null,
	): DecoderBandAssessment {
		if (state.decoder.caps.input === "external")
			return { verdict: "unknown", reasonCode: "external-input" }
		const resolved = this.resolveCaps(state, caps)
		try {
			const adapter = resolved
				? state.decoder.getRateAdapter?.({ sampleRateHz: resolved.sampleRate })
				: undefined
			const channel = this.bandChannel(state, resolved)
			return assessDecoderBand(this.resolveBand(state).requirements, {
				centerHz: channel ? channel.centerHz : resolved?.centerFreq,
				sampleRateHz: resolved?.sampleRate,
				frontendRateHz: channel
					? channel.outputRateHz
					: adapter?.frontendRateHz,
			})
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err), decoderId: state.config.id },
				"Band assessment failed; reporting unknown",
			)
			return { verdict: "unknown" }
		}
	}

	/**
	 * Delta E10c (PF13): a decoder with a valid channel request keeps only
	 * its channel, wherever it sits in the capture, so the band is assessed
	 * at the channel centre whether or not the channel is open. A
	 * centre-relative request with the capture centre unknown asks for 0 Hz,
	 * which the band check reports as centre unknown.
	 */
	private bandChannel(
		state: DecoderState,
		caps: SourceCaps | undefined,
	): DecoderChannelRequest | undefined {
		const request = this.channelRequestFor(state, caps)
		return request && !("invalid" in request) ? request : undefined
	}

	private clearExpiredAdmission(state: DecoderState): void {
		if (
			state.admission?.admit === false &&
			state.admission.retryAtMs <= performance.now()
		)
			delete state.admission
	}

	private placementLifecycle(state: DecoderState): PlacementLifecycle {
		const actor = (state.lifecycle ??= new PlacementLifecycle({
			start: async generation => {
				if (
					state.lifecycle?.generation !== generation ||
					state.lifecycle.desired !== "running"
				)
					return false
				// The actor has finished its previous stop before entering this start.
				if (state.stagedOptions) this.rebuildIfPending(state, false, true)
				const eligibility = this.assessEligibility(state)
				if (
					eligibility.blockedBy &&
					eligibility.blockedBy !== "efficiency-budget"
				) {
					await this.suspend(state, eligibility)
					return false
				}
				try {
					const outcome = await this.startPlacementNow(
						state,
						() =>
							state.lifecycle?.generation === generation &&
							state.lifecycle.desired === "running",
					)
					state.placementOutcome = outcome
					return outcome.wired
				} catch {
					const error = new DecoderPlacementStartError()
					if (state.lifecycle?.generation === generation) {
						state.lastError = createDecoderLastError(error, "error")
						this.updateDecoderHealth(state, "faulted")
						this.emitStatusChanged(state)
					}
					throw error
				}
			},
			stop: async signal => {
				// The actor also stops on its own (a start that finished after a stop was recorded).
				this.releaseDirectBeforeSignal(state)
				const decoder = state.decoder
				const pid = decoder.getStatus().pid
				const proc = (decoder as unknown as { process?: ChildProcess }).process
				const runGeneration = state.lifecycle?.runGeneration
				const stopGeneration = state.lifecycle?.generation
				const currentRun = () =>
					state.lifecycle?.runGeneration === runGeneration &&
					decoder.getStatus().pid === pid
				let timer: ReturnType<typeof setTimeout> | undefined
				const deadline = new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new WaveKitError(
									"Placement stop deadline exceeded",
									"DECODER_STOP_PENDING",
								),
							),
						PLACEMENT_STOP_TIMEOUT_MS,
					)
				})
				let confirmExit: (() => void) | undefined
				const exited = new Promise<void>(resolve => {
					confirmExit = () => resolve()
					signal.addEventListener("abort", confirmExit, {
						once: true,
					})
				})
				try {
					await Promise.race([
						exited,
						Promise.resolve()
							.then(() => decoder.stop())
							.catch(error => {
								if (!currentRun() || !decoder.getStatus().running) return
								if (
									state.lifecycle &&
									state.lifecycle.generation === stopGeneration &&
									state.lifecycle.desired === "stopped"
								)
									state.lifecycle.error = error
								try {
									if (proc) signalDecoder(proc, "SIGTERM")
								} catch {
									// The captured process still needs escalation at the deadline.
								}
								return deadline
							})
							.then(() => {
								if (currentRun() && decoder.getStatus().running) return deadline
								return undefined
							}),
						deadline,
					])
				} catch (error) {
					if (state.lifecycle && currentRun()) state.lifecycle.error = error
					if (decoder.getStatus().running && currentRun()) {
						try {
							if (proc) signalDecoder(proc, "SIGKILL")
							else if (pid !== undefined)
								signalDecoder(
									{
										pid,
										kill: (signal: NodeJS.Signals) => process.kill(pid, signal),
									} as ChildProcess,
									"SIGKILL",
								)
						} catch (escalationError) {
							this.log.warn(
								{
									decoderId: state.config.id,
									err: safeErrorFields(escalationError),
								},
								"Placement worker escalation failed",
							)
						}
					}
					throw error
				} finally {
					clearTimeout(timer)
					if (confirmExit) signal.removeEventListener("abort", confirmExit)
				}
			},
			running: () => state.decoder.getStatus().running,
			invalidate: () => {
				if (state.admission?.admit) delete state.admission
				delete state.admittedAtMs
			},
			incomplete: () => {
				state.stopping = true
				this.log.warn(
					{
						decoderId: state.parentId ?? state.config.id,
						placementKey: state.placement?.key,
						reasonCode: "worker-shutdown-incomplete",
					},
					"Placement worker shutdown incomplete",
				)
				this.emitStatusChanged(state)
			},
			idle: () => {
				delete state.stopping
				if (state.removalPending) this.finalizeRemoval(state)
			},
		}))
		const parent = state.parentId ? this.decoders.get(state.parentId) : state
		actor.decoderGeneration = parent?.parentIntent?.generation ?? 0
		return actor
	}

	/**
	 * `current`: the public request this stop serves (stopDecoder, restartDecoder) is still the latest. A stop that
	 * waited on a direct cleanup and was superseded meanwhile (a start, or a stop after a restart, that came during
	 * the wait) requests nothing: the newer request already owns the placement, and a late "stopped" would leave it
	 * desired-running but stopped, a late restart "running" desired-stopped but running.
	 */
	private async stopPlacement(
		state: DecoderState,
		restart = false,
		current: () => boolean = () => true,
	): Promise<void> {
		// Every requested stop, suspend, restart and removal passes here before any signal.
		this.releaseDirectBeforeSignal(state)
		const cleanup = state.directCleanup
		if (cleanup !== undefined) {
			// An exited run's own stop() is in flight: this stop joins it (bounded) and never calls it again.
			await this.joinDirectCleanup(cleanup)
			if (!current()) return
			// Without the actor, that stop() is this whole stop: nothing is left to signal. The actor signals nothing
			// either while the decoder is not running.
			if (
				cleanup.decoder === state.decoder &&
				!state.decoder.getStatus().running &&
				(!this.config.enablement || !state.placement)
			)
				return
		}
		if (!this.config.enablement || !state.placement) return state.decoder.stop()
		const actor = this.placementLifecycle(state)
		const stopping = actor.request(restart ? "running" : "stopped", restart)
		if (
			state.owner === "config" &&
			actor.pending &&
			!state.decoder.getStatus().running
		)
			return
		await stopping
		if (actor.error) throw actor.error
	}

	private async startPlacement(
		state: DecoderState,
		canStart: () => boolean = () => true,
	): Promise<WireOutcome> {
		if (!this.config.enablement || !state.placement)
			return this.startPlacementNow(state, canStart)
		if (!canStart() || state.removalPending || this.destroying)
			return { wired: false, superseded: true }
		const actor = this.placementLifecycle(state)
		delete state.placementOutcome
		await actor.request("running")
		if (actor.error) throw actor.error
		return state.decoder.getStatus().running && actor.desired === "running"
			? { wired: true }
			: (state.placementOutcome ?? { wired: false, superseded: true })
	}

	/**
	 * 3.21: an ungated placement admitted over running gated secondaries
	 * suspends them for budget (`efficiency-budget`, `budget`), newest first as
	 * the gate listed them; they retry with the normal backoff. `released` is
	 * false when one of them is still running (its stop failed), so the
	 * capacity it holds was not freed.
	 */
	private async displaceSecondaries(
		keys: readonly string[] | undefined,
	): Promise<{ displaced: DecoderState[]; released: boolean }> {
		const gate = this.config.enablement?.gate
		const displaced: DecoderState[] = []
		if (!gate || !keys?.length) return { displaced, released: true }
		for (const key of keys) {
			const state = [...this.decoders.values()].find(
				item => item.placement?.key === key,
			)
			// Gated secondaries (3.21) and, for a tuned-band newcomer, any
			// gate-admitted untuned placement; never a YAML one, an `always`
			// decoder's or an operator start's.
			if (
				!state?.placement ||
				this.gateExempt(state) ||
				this.placementPinned(state) ||
				this.destroying
			)
				continue
			if (state.stopping) {
				// An earlier stop did not complete: ask again; the capacity counts
				// as held until it does.
				if (state.decoder.getStatus().running)
					await this.stopPlacement(state).catch((error: unknown) => {
						this.log.warn(
							{ err: safeErrorFields(error), placement: key },
							"Secondary channel stop failed",
						)
					})
				continue
			}
			const now = performance.now()
			gate.noteSuspended(key, "budget", now)
			state.efficiencyBackoffMs ??= EFFICIENCY_RETRY_MS
			state.admission = {
				admit: false,
				detail: "budget",
				retryAtMs: now + state.efficiencyBackoffMs,
			}
			delete state.admittedAtMs
			this.log.info(
				{
					reasonCode: "efficiency-budget",
					detail: "budget",
					efficiencyDetail: "budget",
					decoderId: state.placement.decoderId,
					placement: key,
				},
				"Secondary channel yields to a primary placement",
			)
			displaced.push(state)
			await this.suspend(state, this.assessEligibility(state))
		}
		// Every listed secondary must have let go, including one skipped above
		// because it is still stopping.
		const released = keys.every(key =>
			[...this.decoders.values()].every(
				state =>
					state.placement?.key !== key ||
					(!state.decoder.getStatus().running && !state.processStartPending),
			),
		)
		return { displaced, released }
	}

	/**
	 * Secondaries displaced for a start that did not happen retry at once:
	 * their backoff is cancelled and the next evaluation re-plans them.
	 */
	private restoreDisplaced(displaced: readonly DecoderState[]): void {
		const gate = this.config.enablement?.gate
		if (!gate || !displaced.length) return
		const now = performance.now()
		for (const state of displaced) {
			if (
				!state.placement ||
				state.admission?.admit !== false ||
				state.admission.detail !== "budget"
			)
				continue
			gate.forget(state.placement.key)
			delete state.efficiencyBackoffMs
			delete state.efficiencyLateShed
			delete state.efficiencyTunedShed
			delete state.efficiencyAttribution
			state.admission = { admit: false, detail: "budget", retryAtMs: now }
		}
		this.scheduleEfficiencyEvaluation()
	}

	/**
	 * Preflight admission avoids allocating a channel for a blocked placement.
	 * Wiring can await a channel, so only the fresh decision immediately before
	 * start establishes the run's admission and probation clock; displacement
	 * (3.21) follows that decision only, never the preflight one.
	 */
	private async startPlacementNow(
		state: DecoderState,
		canStart: () => boolean = () => true,
	): Promise<WireOutcome> {
		// Direct input: an adapter whose child exited at its channel's end is cleaned up before any instance runs again;
		// one whose cleanup outlived the bound is replaced by a new instance.
		if (state.directCleanup !== undefined)
			await this.joinDirectCleanup(state.directCleanup)
		if (state.stopping || !canStart()) return { wired: false, superseded: true }
		const cleanup = state.directCleanup
		if (cleanup?.fenced && cleanup.decoder === state.decoder)
			this.replaceFencedDecoder(state)
		else if (cleanup?.settled || cleanup?.fenced) delete state.directCleanup
		const gate = this.config.enablement?.gate
		const generation = state.rateGeneration
		// YAML placements keep today's behaviour: admitted without a verdict.
		const exempt = this.gateExempt(state)
		if (gate && state.placement) {
			delete state.admission
			delete state.admittedAtMs
			// Always a fresh decision: an R4 re-check's admission was not counted
			// as running, so another resume may have taken its headroom since.
			const running = this.runningPlacements()
			state.admission = exempt
				? { admit: true }
				: gate.admit(
						this.admissionPlacement(state.placement, running),
						running,
						performance.now(),
					)
			if (!state.admission.admit) {
				await this.suspend(state, this.assessEligibility(state))
				this.scheduleEfficiencyEvaluation()
				return { wired: false, superseded: true }
			}
		}
		let displaced: DecoderState[] = []
		try {
			const outcome = await this.wireDecoderToFanout(state)
			if (
				!outcome.wired ||
				!canStart() ||
				(gate && state.placement && !this.stillWanted(state, generation))
			) {
				if (state.admission?.admit) delete state.admission
				delete state.admittedAtMs
				if (outcome.wired) this.directAbandoned(state)
				return outcome.wired ? { wired: false, superseded: true } : outcome
			}
			if (gate && state.placement) {
				delete state.admission
				delete state.admittedAtMs
				const now = performance.now()
				const running = this.runningPlacements()
				state.admission = exempt
					? { admit: true }
					: gate.admit(
							this.admissionPlacement(state.placement, running),
							running,
							now,
						)
				if (!state.admission.admit) {
					this.unwireDecoderFromFanout(state)
					await this.suspend(state, this.assessEligibility(state))
					this.scheduleEfficiencyEvaluation()
					return { wired: false, superseded: true }
				}
				const admission = state.admission
				// Admitted: a shed this start cleared has run its course.
				delete state.efficiencyCleared
				const yielded = await this.displaceSecondaries(
					exempt
						? gate.yieldTo?.(state.placement, this.runningPlacements())
						: admission.displace,
				)
				displaced = yielded.displaced
				if (
					state.admission !== admission ||
					!canStart() ||
					!this.stillWanted(state, generation)
				) {
					this.unwireDecoderFromFanout(state)
					if (state.admission?.admit) delete state.admission
					this.restoreDisplaced(displaced)
					return { wired: false, superseded: true }
				}
				// A secondary whose stop failed still holds its capacity: a catalogue
				// newcomer waits for a confirmed release (a YAML one starts, 4.9).
				if (!yielded.released && !exempt) {
					this.unwireDecoderFromFanout(state)
					gate.forget(state.placement.key)
					state.admission = {
						admit: false,
						detail: "budget",
						retryAtMs: performance.now() + EFFICIENCY_SAMPLE_MS,
					}
					await this.suspend(state, this.assessEligibility(state))
					this.scheduleEfficiencyEvaluation()
					return { wired: false, superseded: true }
				}
				state.admittedAtMs = now
			}
			this.scheduleEfficiencyEvaluation()
			const lost = this.directBeforeStart(state)
			if (lost) {
				if (state.admission?.admit) delete state.admission
				delete state.admittedAtMs
				this.restoreDisplaced(displaced)
				return lost
			}
			// A marker of an earlier run's stop never classifies this run's exit.
			delete state.directChannelStop
			state.processStartPending = true
			try {
				await state.decoder.start()
			} finally {
				delete state.processStartPending
			}
			// Stopped or removed while starting: the room it took is free again.
			if (
				displaced.length &&
				(!canStart() || !this.stillWanted(state, generation))
			)
				this.restoreDisplaced(displaced)

			this.scheduleEfficiencyEvaluation()
			return outcome
		} catch (error) {
			if (state.admission?.admit) delete state.admission
			delete state.admittedAtMs
			this.restoreDisplaced(displaced)
			// The decoder found its direct channel closed at the spawn and did not spawn: a hold, never a spawn error.
			if (isDirectInputLost(error)) return this.directLostAtSpawn(state)
			this.directSpawnFailed(state)
			throw error
		}
	}

	private assessEligibility(
		state: DecoderState,
		caps?: SourceCaps | null,
	): Eligibility {
		return this.withBandMemo(() => this.assessEligibilityNow(state, caps))
	}

	private assessEligibilityNow(
		state: DecoderState,
		caps?: SourceCaps | null,
	): Eligibility {
		const rate = this.assessState(state, caps)
		const band = this.assessBand(state, caps)
		// An operator start (pin) and the per-decoder opt-out override only
		// the band check; an unusable rate still suspends. Probes are exempt.
		const bandSuspends =
			state.owner !== "scanner" &&
			this.modeFor(state).mode !== "always" &&
			!state.placement &&
			this.config.bandSuspension &&
			this.decoderBandSuspension(state) &&
			state.startMode !== "operator"
		const bandFree =
			this.modeFor(state).mode === "always" ||
			state.startMode === "operator" ||
			!this.config.bandSuspension ||
			!this.decoderBandSuspension(state)
		const unplaced =
			state.unplaced === "frequency-out-of-band" && bandFree
				? undefined
				: state.unplaced
		// 3.13/3.14: an unplaced decoder's band reason never contradicts the
		// assessment: out of band only when assessBand says so; a planner
		// out-of-band with the band in view (or unknown) means no channel yet.
		const plannedReason: CoreSuspensionReason =
			!bandFree && band.verdict === "out-of-band"
				? "frequency-out-of-band"
				: unplaced === undefined || unplaced === "frequency-out-of-band"
					? "no-channel-selected"
					: unplaced
		const channelizerUnavailable =
			!this.channelizer &&
			(state.placement?.reach === "channel" ||
				(!state.placement &&
					this.config.enablement?.isCatalogue(
						state.originalConfig ?? state.config,
					) === true &&
					(CHANNEL_CAPABLE_TYPES as readonly string[]).includes(
						state.config.type,
					)))
		// A built-in decoder runs only through placements: a built-in parent
		// with no placement is never eligible to start, whatever the source
		// state. It waits for its source (unknown rate or centre, or not
		// connected) or reports the planner's reason. Own-device and external
		// built-ins are never planned and keep running as before.
		const builtinUnplaced =
			!state.placement &&
			!state.parentId &&
			state.owner === "config" &&
			state.decoder.caps.input !== "external" &&
			state.decoder.getBandDeclaration?.().ownSource !== true &&
			this.config.enablement?.isCatalogue(
				state.originalConfig ?? state.config,
			) === true
		const sourceId = this.selectedSourceId(state)
		const sourceCaps =
			caps ?? (sourceId ? this.sourceManager?.getCaps(sourceId) : undefined)
		const sourceKnown =
			rate.reasonCode !== "source-rate-unknown" &&
			sourceId !== undefined &&
			this.sourceManager?.getStatus(sourceId)?.connected === true &&
			sourceCaps?.centerFreq !== undefined
		const blockedBy =
			this.heldReason(state) ??
			(unplaced === "unsupported-input-kind" ||
			unplaced === "unsupported-input-format"
				? unplaced
				: null) ??
			// 11.3: rate reasons, then decoder-unavailable (as getStatus reports).
			(rate.verdict === "unusable"
				? (rate.reasonCode ?? "unsupported-sample-rate")
				: null) ??
			(this.isUnavailable(state) ? "decoder-unavailable" : null) ??
			(!state.placement && channelizerUnavailable
				? "channelizer-unavailable"
				: builtinUnplaced
					? sourceKnown
						? plannedReason
						: "source-rate-unknown"
					: bandSuspends && band.verdict === "out-of-band"
						? "frequency-out-of-band"
						: unplaced !== undefined
							? plannedReason
							: (unplaced ??
								(channelizerUnavailable
									? "channelizer-unavailable"
									: state.admission?.admit === false
										? "efficiency-budget"
										: null)))
		return { rate, band, blockedBy }
	}

	/**
	 * The one band resolution (spec §3.2): declaration, config and API
	 * overrides, the region and the built-in table (with the pager band).
	 */
	private resolveBand(state: DecoderState): ResolvedBand {
		const memo = this.bandMemo
		const known = memo?.get(state)
		if (known) return known
		const band = this.resolveBandNow(state)
		memo?.set(state, band)
		return band
	}

	/**
	 * Runs `section` with one band resolution per decoder state: every
	 * `resolveBand` inside it reuses the first answer for that state. A
	 * section is synchronous (no await inside), so no decoder config, band
	 * override, region or caps can change during it; the memo is dropped when
	 * it ends and is never shared between sections or passes. Nested
	 * sections share the outer one. Band override writes clear it.
	 */
	private withBandMemo<T>(section: () => T): T {
		if (this.bandMemo) return section()
		this.bandMemo = new Map()
		try {
			return section()
		} finally {
			this.bandMemo = null
		}
	}

	private resolveBandNow(state: DecoderState): ResolvedBand {
		const slots = this.catalogueLoraSlotsOf(state)
		return resolveDecoderBand({
			type: state.config.type,
			// 3.17: the catalogue LoRa decoder declares every regional slot.
			declaration: slots
				? {
						configured: {
							targetsHz: slots.map(slot => slot.frequency),
							basis: "configured",
						},
					}
				: state.decoder.getBandDeclaration?.(),
			configOverride: state.config.band,
			apiOverride: this.bandOverrides.get(state.parentId ?? state.config.id),
			region: this.config.bandRegion,
			// 3.18: a paging-only multimon-ng adds its paging band to the table;
			// R3: other mode lists their services' bands, out of band where
			// none has one (resolveDecoderBand). Read the configured
			// options (the parent's for a placement), never placement-applied ones.
			table: decoderBandTable(
				state.config.type,
				this.configuredOptionsOf(state),
			),
		})
	}

	/** The options the operator configured: a placement's channel options are the planner's. */
	private configuredOptionsOf(state: DecoderState): Record<string, unknown> {
		const parent = state.parentId ? this.decoders.get(state.parentId) : state
		const config =
			parent?.effectiveConfig ?? parent?.originalConfig ?? parent?.config
		return (config ?? state.config).options
	}

	/** Regional slots of a catalogue LoRa decoder (or its placement); undefined otherwise. */
	private catalogueLoraSlotsOf(
		state: DecoderState,
	): ReturnType<typeof catalogueLoraSlots> {
		if (state.config.type !== "lora-meshtastic") return undefined
		const parent = state.parentId ? this.decoders.get(state.parentId) : state
		const config = parent?.originalConfig ?? parent?.config
		if (!config || this.config.enablement?.isCatalogue(config) !== true)
			return undefined
		return catalogueLoraSlots(config.options["region"])
	}

	/** Per-decoder `band.bandSuspension` (API over config); true when unset. */
	private decoderBandSuspension(state: DecoderState): boolean {
		try {
			return this.resolveBand(state).bandSuspension
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err), decoderId: state.config.id },
				"Band resolution failed; band suspension stays enabled",
			)
			return true
		}
	}

	// ============================================================================
	// Start mode and band overrides (band defaults spec §1, §5)
	// ============================================================================

	/**
	 * Records the start mode of a decoder and re-evaluates it (spec §5.4):
	 * "operator" resumes a band-suspended decoder, "auto" may band-suspend a
	 * running one. Returns false when the decoder is unknown.
	 */
	setStartMode(id: string, mode: DecoderStartMode): boolean {
		const state = this.decoders.get(id)
		if (!state) return false
		state.startMode = mode
		this.log.info({ decoderId: id, startMode: mode }, "Decoder start mode set")
		this.reevaluateBand(state)
		return true
	}

	/** Band settings for GET /api/decoders/:id/band; undefined when unknown. */
	getBandSettings(id: string): DecoderBandSettings | undefined {
		const state = this.decoders.get(id)
		if (!state) return undefined
		return this.describeBandSettings(state, this.bandOverrides.isPersisted())
	}

	/** Replaces the API band layer, persists it and re-evaluates. */
	async setBandOverride(
		id: string,
		override: DecoderBandOverride,
	): Promise<DecoderBandSettings | undefined> {
		if (!this.decoders.has(id)) return undefined
		const written = this.bandOverrides.set(id, override)
		this.bandMemo?.clear()
		const { persisted } = await written
		const state = this.decoders.get(id)
		if (!state) return undefined
		this.log.info({ decoderId: id, override, persisted }, "Band override set")
		this.reevaluateBand(state)
		return this.describeBandSettings(state, persisted)
	}

	/** Removes the API band layer (idempotent), persists and re-evaluates. */
	async deleteBandOverride(
		id: string,
	): Promise<DecoderBandSettings | undefined> {
		if (!this.decoders.has(id)) return undefined
		const written = this.bandOverrides.delete(id)
		this.bandMemo?.clear()
		const { persisted } = await written
		const state = this.decoders.get(id)
		if (!state) return undefined
		this.log.info({ decoderId: id, persisted }, "Band override removed")
		this.reevaluateBand(state)
		return this.describeBandSettings(state, persisted)
	}

	private describeBandSettings(
		state: DecoderState,
		persisted: boolean,
	): DecoderBandSettings {
		const override = this.bandOverrides.get(state.config.id)
		const config = state.config.band
		const bandAssessment = state.bandPlan ?? this.assessBand(state)
		let region: DecoderBandRegion
		try {
			region = this.resolveBand(state).region
		} catch {
			region = { ...this.config.bandRegion }
		}
		return {
			decoderId: state.config.id,
			override: override ?? null,
			configOverride: config ? normalizeBandOverride(config) : null,
			region,
			persisted,
			bandAssessment: structuredClone(bandAssessment),
		}
	}

	/**
	 * Recomputes the band plan with the source's current caps and publishes
	 * at once; a wanted decoder then gets its suspend/resume decision from
	 * the serial caps worker, never inline.
	 */
	private reevaluateBand(state: DecoderState): void {
		const external = state.decoder.caps.input === "external"
		const sourceId = external ? undefined : this.selectedSourceId(state)
		const caps = sourceId ? this.sourceManager?.getCaps(sourceId) : undefined
		state.bandPlan = this.assessBand(state, caps)
		this.emitStatusChanged(state)
		if (state.desiredRunning && sourceId && caps)
			this.enqueueSourceEvaluation(sourceId, { caps, adapt: false })
	}

	private refreshRatePlan(state: DecoderState, caps?: SourceCaps | null): void {
		state.ratePlan = this.assessState(state, caps)
		state.bandPlan = this.assessBand(state, caps)
	}

	// ============================================================================
	// Version Validation (Requirements 27.1, 27.2, 27.3)
	// ============================================================================

	/**
	 * Validates a decoder's installed version against configured constraints.
	 * Requirements: 27.1, 27.2, 27.3
	 *
	 * @param config - Decoder configuration with version constraints
	 */
	private validateDecoderVersion(config: DecoderConfig): void {
		const { type, minVersion, maxVersion } = config

		// Skip validation if no constraints specified
		if (!minVersion && !maxVersion) {
			this.log.debug(
				{ decoderId: config.id, type },
				"No version constraints specified, skipping validation",
			)
			return
		}

		this.log.info(
			{ decoderId: config.id, type, minVersion, maxVersion },
			"Validating decoder version",
		)

		const result = validateDecoderVersion(type, minVersion, maxVersion)

		if (result.valid) {
			this.log.info(
				{
					decoderId: config.id,
					type,
					detectedVersion: result.detectedVersion,
					minVersion,
					maxVersion,
				},
				"Decoder version validation passed",
			)
		} else {
			// Log warning with upgrade instructions (Requirement 27.2)
			if (result.detectedVersion) {
				if (minVersion && result.detectedVersion) {
					const instructions = getUpgradeInstructions(
						type,
						result.detectedVersion,
						minVersion,
						true,
					)
					this.log.warn(
						{
							decoderId: config.id,
							type,
							detectedVersion: result.detectedVersion,
							minVersion,
							maxVersion,
							hasError: result.error !== undefined,
						},
						instructions,
					)
				} else if (maxVersion && result.detectedVersion) {
					const instructions = getUpgradeInstructions(
						type,
						result.detectedVersion,
						maxVersion,
						false,
					)
					this.log.warn(
						{
							decoderId: config.id,
							type,
							detectedVersion: result.detectedVersion,
							minVersion,
							maxVersion,
							hasError: result.error !== undefined,
						},
						instructions,
					)
				}
			} else {
				this.log.warn(
					{
						decoderId: config.id,
						type,
						hasError: result.error !== undefined,
					},
					`Failed to detect version for decoder ${type}. Version validation skipped.`,
				)
			}

			// Emit version mismatch event
			this.emit("decoder:version-mismatch", config.id, result)
		}
	}

	// ============================================================================
	// Health Monitoring (Requirements 20.1, 20.2, 20.3, 20.4)
	// ============================================================================

	/**
	 * Gets the health state of a decoder by ID (Requirements 20.1, 20.2, 20.3).
	 *
	 * @param id - The decoder ID
	 * @returns DecoderHealth or undefined if not found
	 */
	getHealth(id: string): DecoderHealth | undefined {
		const state = this.decoders.get(id)
		if (!state) {
			return undefined
		}
		return state.lastHealth
	}

	/** True only after every process belonging to this decoder has stopped cleanly. */
	isDecoderConfirmedStopped(id: string): boolean {
		const states = [...this.decoders.values()].filter(
			state => state.config.id === id || state.parentId === id,
		)
		return (
			states.length > 0 &&
			states.every(state => {
				const status = state.decoder.getStatus()
				return (
					!status.running &&
					status.pid === undefined &&
					!state.stopping &&
					!state.processStartPending &&
					!state.lifecycle?.pending &&
					status.health !== "faulted" &&
					!state.transition &&
					state.lifecycle?.actual !== "stopping" &&
					state.lifecycle?.actual !== "stopping-failed" &&
					state.lastHealth !== "faulted"
				)
			})
		)
	}

	/**
	 * Gets the health state of all managed decoders (Requirements 20.1, 20.2, 20.3).
	 *
	 * @returns Map of decoder ID to health state
	 */
	getAllHealth(): Map<string, DecoderHealth> {
		const healthMap = new Map<string, DecoderHealth>()
		for (const [id, state] of this.decoders) {
			healthMap.set(id, state.lastHealth)
		}
		return healthMap
	}

	/**
	 * Starts periodic health checks for all decoders.
	 * Checks for idle state based on output timeout (Requirement 20.2).
	 */
	private startHealthChecks(): void {
		if (this.healthCheckTimer) {
			return
		}

		this.log.debug(
			{ interval: this.config.healthCheckInterval },
			"Starting health checks",
		)

		this.healthCheckTimer = setInterval(() => {
			this.performHealthChecks()
		}, this.config.healthCheckInterval)
	}

	/**
	 * Stops periodic health checks.
	 */
	private stopHealthChecks(): void {
		if (this.healthCheckTimer) {
			clearInterval(this.healthCheckTimer)
			this.healthCheckTimer = null
			this.log.debug("Stopped health checks")
		}
	}

	/**
	 * Performs health checks on all running decoders.
	 * Transitions to idle state if no output received within timeout (Requirement 20.2).
	 * Transitions back to running state if output is received (Requirement 20.1).
	 * Wrapped in try-catch for failure isolation (Requirement 10.1).
	 */
	private performHealthChecks(): void {
		const now = Date.now()

		for (const [id, state] of this.decoders) {
			try {
				const { decoder, lastOutputAt, lastHealth } = state
				const status = decoder.getStatus()

				// A crash-loop retry that stayed up for stableRunMs is stable again.
				if (
					status.running &&
					lastHealth === "faulted" &&
					this.inCrashLoop(state) &&
					status.uptime * 1000 >= this.config.stableRunMs
				) {
					state.consecutiveFailures = 0
					state.currentDelay = this.config.restartDelay
					this.log.info(
						{ decoderId: id, uptime: status.uptime },
						"Decoder run is stable again, clearing crash-loop fault",
					)
					this.updateDecoderHealth(state, "running")
					this.emitStatusChanged(state)
					continue
				}

				// Skip if not running or already faulted
				if (!status.running || lastHealth === "faulted") {
					continue
				}

				// Check if decoder has produced output recently
				if (lastOutputAt) {
					const timeSinceOutput = now - lastOutputAt.getTime()

					if (timeSinceOutput > this.config.idleTimeout) {
						// No output for too long - transition to idle (Requirement 20.2)
						if (lastHealth !== "idle") {
							this.log.info(
								{
									decoderId: id,
									timeSinceOutput,
									timeout: this.config.idleTimeout,
								},
								"Decoder has not produced output, marking as idle (no signals detected)",
							)
							this.updateDecoderHealth(state, "idle")
						}
					} else if (lastHealth === "idle") {
						// Output received recently - transition back to running (Requirement 20.1)
						this.log.info(
							{ decoderId: id },
							"Decoder producing output again, marking as running",
						)
						this.updateDecoderHealth(state, "running")
					}
				} else {
					// No output ever received - check if decoder has been running long enough
					const uptime = status.uptime * 1000 // Convert to ms
					if (uptime > this.config.idleTimeout && lastHealth !== "idle") {
						this.log.info(
							{
								decoderId: id,
								uptime: status.uptime,
								timeout: this.config.idleTimeout,
							},
							"Decoder has never produced output, marking as idle (no signals detected)",
						)
						this.updateDecoderHealth(state, "idle")
					}
				}
			} catch (err) {
				// Log error but continue checking other decoders (Requirement 10.1)
				this.log.error(
					{ err: safeErrorFields(err), decoderId: id },
					"Error during health check for decoder, continuing with other decoders",
				)
			}
		}
		// A parent's published health also follows its workers' output (publishedHealth), which
		// raises no health change of its own: re-checked here, once per parent.
		for (const [parentId, workers] of this.placementWorkersByParent()) {
			const parent = this.decoders.get(parentId)
			if (parent === undefined) continue
			// Nothing sent yet: clients hold its own health (no event lifted it).
			parent.lastPublishedHealth ??= parent.lastHealth
			this.publishHealth(
				parent,
				workers.filter(w => w !== parent),
			)
		}
	}

	/** Consecutive unstable runs reached the crash-loop threshold. */
	private inCrashLoop(state: DecoderState): boolean {
		return state.consecutiveFailures >= this.config.faultAfterFailures
	}

	private cancelScheduledRestart(state: DecoderState): void {
		if (state.restartTimer) {
			clearTimeout(state.restartTimer)
			state.restartTimer = null
		}
		state.nextRestartAt = null
		// An exit still waiting for its channel's fate is a restart decision not yet taken: no restart either.
		if (state.direct?.phase === "exit-pending") this.cancelDirectExit(state)
	}

	/**
	 * Signals that a decoder's status settled after cleanup. Listener failures
	 * are isolated so they never interrupt stop or restart handling.
	 */
	private emitStatusChanged(state: DecoderState): void {
		// A placement worker being removed (a replan or activity move), or
		// already removed when its stop settles, did not resume: its suspension
		// ending is no change of its decoder's, which a sibling or the next
		// worker may still hold, so it is not logged.
		const removedWorker =
			state.parentId !== undefined &&
			(state.removalPending === true ||
				this.decoders.get(state.config.id) !== state)
		if (this.config.enablement && !removedWorker) {
			const reasonCode = state.suspension?.reasonCode ?? null
			if (
				state.loggedSuspension !== reasonCode &&
				(state.loggedSuspension !== undefined || reasonCode !== null)
			)
				this.log.info(
					{
						decoderId: state.parentId ?? state.config.id,
						reasonCode,
						...efficiencyDetailField(state),
					},
					"Decoder suspension changed",
				)
			state.loggedSuspension = reasonCode
		}
		try {
			this.emit("decoder:status-changed", state.parentId ?? state.decoder.id)
		} catch (err) {
			this.log.error(
				{ err: safeErrorFields(err), decoderId: state.decoder.id },
				"Error handling decoder status-changed event, continuing operation",
			)
		}
	}

	/**
	 * Updates the health state of a decoder and emits an event if changed (Requirement 20.4).
	 *
	 * @param state - The decoder state to update
	 * @param health - The new health state
	 */
	private updateDecoderHealth(
		state: DecoderState,
		health: DecoderHealth,
	): void {
		if (state.lastHealth !== health) {
			const previousHealth = state.lastHealth
			// Nothing sent yet: what clients hold is the health published until now.
			state.lastPublishedHealth ??= this.publishedHealth(state)
			state.lastHealth = health

			this.log.info(
				{
					decoderId: state.decoder.id,
					previousHealth,
					newHealth: health,
				},
				"Decoder health changed",
			)

			// Emit health event (Requirement 20.4): the published value, as REST shows it.
			this.publishHealth(state)
			// A placement worker's health is part of its parent's (placementTotals):
			// the parent's health and status are published again (decoder:status on WS).
			if (state.parentId !== undefined) {
				const parent = this.decoders.get(state.parentId)
				if (parent !== undefined && parent !== state) this.publishHealth(parent)
				try {
					this.emit("decoder:status-changed", state.parentId)
				} catch (err) {
					this.log.error(
						{ err: safeErrorFields(err), decoderId: state.parentId },
						"Error handling decoder status-changed event, continuing operation",
					)
				}
			}
		}
	}
}
