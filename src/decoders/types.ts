/**
 * Decoder Types - Core type definitions for the decoder system
 *
 * Requirements:
 * - 4.4: Parse decoder output into structured DecoderOutput objects
 * - 4.5: Return status for all managed decoders including PID, uptime, and statistics
 * - 4.6: Emit events for decoder output, errors, and exit conditions
 * - 17.1: Decoder capabilities declaration (input type, exclusive requirement, preferred sample rates, output format)
 * - 17.2: Validate decoder capabilities against assigned source
 * - 17.3: Support input types: audio_pcm, iq, external
 * - 17.4: Support output formats: jsonl, nmea, beast, text
 * - 20.1: Report health as "running" when producing output
 * - 20.2: Report health as "degraded" when no output for configured timeout
 * - 20.3: Report health as "faulted" when crashed and exceeded restart limits
 * - 20.4: Emit health events when health changes
 */

import type { EventEmitter } from "node:events"
import type { DecoderReach } from "./enablement/contract.js"
import type { DecoderCountersStatus } from "./decoder-counters.js"
import type { Readable } from "node:stream"
import type {
	DecoderMode,
	DecoderModeSource,
	DecoderPlacementView,
	DecoderEfficiencyDetail,
	DecoderHostBusy,
	DecoderLossCause,
	DecoderBandAssessment,
	DecoderOptionIssue,
	DecoderRateAssessment,
	DecoderRateRequirements,
	DecoderStartMode,
	DecoderSuspensionReasonCode,
} from "@wavekit/api-types"
import type { ActivityDecoderBinding } from "../core/activity/types.js"
import type { DecoderRateAdapter } from "./rate-resolver.js"
import type { DecoderBandDeclaration } from "./band-resolver.js"
import type { BandOverrideInput } from "./band-defaults.js"
import type {
	ChannelAdmissionReason,
	DecoderChannelRequestResult,
} from "../core/channelizer/types.js"

export type { DecoderRateAdapter } from "./rate-resolver.js"
export type {
	DecoderBandDeclaration,
	DecoderBandRequirements,
} from "./band-resolver.js"

export type {
	BandRegion,
	BandRegionSource,
	DecoderBandAssessment,
	DecoderBandOverride,
	DecoderBandRange,
	DecoderBandRegion,
	DecoderBandSettings,
	DecoderStartMode,
	DecoderSuspensionReasonCode,
	DecoderRateAssessment,
	DecoderRateRequirements,
	DecoderRateSet,
} from "@wavekit/api-types"

export type {
	DecoderChannelRequest,
	DecoderChannelRequestResult,
} from "../core/channelizer/types.js"

/**
 * Every reason the core can hold a decoder back: the shared rate and band
 * codes plus the core-internal channel admission codes (addendum §5).
 */
export type CoreSuspensionReason =
	| DecoderSuspensionReasonCode
	| ChannelAdmissionReason

// ============================================================================
// Decoder Capabilities (Requirements 17.1, 17.2, 17.3, 17.4)
// ============================================================================

/**
 * Input types that a decoder can accept (Requirement 17.3).
 * - audio_pcm: Decoder receives PCM audio data via stdin
 * - iq: Decoder receives IQ data via stdin
 * - external: Decoder manages its own input (e.g., external SDR)
 */
export type DecoderInputType = "audio_pcm" | "iq" | "external"

/**
 * Output formats that a decoder can produce (Requirement 17.4).
 * - jsonl: JSON Lines format (one JSON object per line)
 * - nmea: NMEA sentence format (e.g., AIS)
 * - beast: Beast binary format (e.g., ADS-B)
 * - text: Plain text format
 */
export type DecoderOutputFormat = "jsonl" | "nmea" | "beast" | "text"

/**
 * Integration patterns for decoders.
 * - pure_consumer: Decoder receives audio via stdin, outputs to stdout
 * - network_producer: Decoder runs as a service with network output
 * - external_sdr: Decoder manages its own SDR hardware
 */
export type DecoderIntegrationPattern =
	| "pure_consumer"
	| "network_producer"
	| "external_sdr"

/**
 * Decoder capabilities declaration (Requirement 17.1).
 * Declares what input/output a decoder supports and its integration pattern.
 */
export interface DecoderCaps {
	/** Input type the decoder accepts (Requirement 17.3) */
	input: DecoderInputType
	/** Whether the decoder requires exclusive access to its source */
	wantsExclusiveSource?: boolean | undefined
	/** Preferred sample rates for this decoder */
	preferredSampleRates?: number[] | undefined
	/** Explicit rate domains; legacy preferences never establish capture limits. */
	rateRequirements?: DecoderRateRequirements | undefined
	/** Output format produced by the decoder (Requirement 17.4) */
	output: DecoderOutputFormat
	/** Integration pattern for this decoder */
	integrationPattern: DecoderIntegrationPattern
}

// ============================================================================
// Demodulation Configuration (for IQ-to-audio decoders)
// ============================================================================

/**
 * Configuration for FM demodulation settings.
 * Used by decoders that consume IQ data and perform internal FM demodulation
 * using csdr before feeding audio to the actual decoder process.
 */
export interface DemodulationConfig {
	/** Modulation type: 'fm' (default) or 'am' for ACARS */
	modulation?: "fm" | "am"
	/** FM bandwidth in Hz (e.g., 12500 for NFM, 15000 for wider signals) */
	bandwidth: number
	/**
	 * Absolute RF centre the decoder wants from the core channelizer
	 * (addendum §1). Absent: the capture centre plus `offsetHz`.
	 */
	channelHz?: number | undefined
	/** Target audio sample rate in Hz (e.g., 48000, 22050) */
	sampleRate: number
	/** IQ input sample rate in Hz from the source (e.g., 2400000) */
	inputSampleRate: number
	/** Whether to apply de-emphasis (false for digital voice, true for analog FM) */
	deEmphasis: boolean
	/** De-emphasis time constant in µs (50 for EU, 75 for US) - only used if deEmphasis is true */
	deEmphasisTau?: number | undefined
	/** Gain to apply after demodulation (e.g. 1.0, 50.0). Important for normalizing levels after high sample rate demod. */
	fmGain?: number | undefined
	/**
	 * Intermediate sample rate for demodulation in Hz (e.g. 24000).
	 * If set, the pipeline will decimate to this rate first (setting the filter width),
	 * perform FM demodulation, and then resample to the target sampleRate.
	 * This allows for tighter filtering (e.g. 12kHz bw) while outputting higher rate audio.
	 */
	demodSampleRate?: number | undefined
	/**
	 * Optional custom transition bandwidth for the decimating FIR filter,
	 * normalised to the input rate. Default: a filter matched to `bandwidth`
	 * (csdr-stages.ts channelDecimationStage).
	 */
	filterTransition?: number
	/** Optional custom cutoff for FIR filter (0.0-0.5, default: 0.5) */
	filterCutoff?: number
	/** Optional audio lowpass filter cutoff in Hz (e.g. 3000) */
	audioLowPass?: number
	/** Skip DC block filter (useful for FSK/POCSAG signals) */
	skipDcBlock?: boolean
	/**
	 * Enable software AGC on demodulated audio (AFTER FM demod).
	 * Useful for normalizing audio levels but cannot recover precision
	 * lost at ADC when hardware AGC is disabled.
	 * Uses csdr agc with 'slow' profile and reference level 0.7.
	 */
	enableAgc?: boolean
	/**
	 * Enable IQ-level AGC BEFORE decimation and FM demodulation.
	 * This normalizes the complex IQ envelope without affecting FM frequency content.
	 * Critical for weak signal reception when hardware AGC is disabled.
	 *
	 * Unlike audio AGC (enableAgc), IQ AGC can partially compensate for signals
	 * that only used a few ADC bits by amplifying the complex envelope before
	 * FM demodulation extracts the frequency content.
	 *
	 * Recommended for: pagers, weather satellites, any weak analog FM signal.
	 * Not recommended for: DMR and other 4FSK digital modes (can distort symbol levels).
	 */
	enableIqAgc?: boolean
}

// ============================================================================
// Decoder Health (Requirements 20.1, 20.2, 20.3, 20.4)
// ============================================================================

/**
 * Health states for a decoder (Requirements 20.1, 20.2, 20.3).
 * - running: Decoder is running and producing output normally
 * - idle: Decoder is running but has not produced output for the configured timeout
 *         (this is normal when no signals are present on the frequency)
 * - restarting: Decoder exited unexpectedly and an automatic restart is scheduled
 * - faulted: Crash loop (consecutive unstable runs, retries may continue) or
 *            restart budget exhausted (terminal until an explicit start)
 *
 * Note: "degraded" is kept as an alias for backwards compatibility but "idle" is preferred.
 */
export type DecoderHealth = "running" | "idle" | "restarting" | "faulted"

// ============================================================================
// Decoder Configuration
// ============================================================================

/**
 * Configuration for a decoder instance.
 */
export interface DecoderConfig {
	/** Unique identifier for this decoder instance */
	id: string
	/** Type of decoder (e.g., 'dsd-fme', 'multimon-ng', 'rtl433') */
	type: string
	/** Whether this decoder should be started automatically */
	enabled: boolean
	/** Which source to attach to (for non-external decoders) */
	sourceId?: string | undefined
	/** Decoder-specific options passed to the underlying process */
	options: Record<string, unknown>
	// For external SDR decoders
	/** Device serial number for external SDR decoders */
	deviceSerial?: string | undefined
	/** Frequencies to monitor (Hz) for external SDR decoders */
	frequencies?: number[] | undefined
	// For network producer decoders
	/** Host to connect to for network producer output */
	outputHost?: string | undefined
	/** Port to connect to for network producer output */
	outputPort?: number | undefined
	/** Protocol for network producer output */
	outputProtocol?: "tcp" | "udp" | undefined
	// Version pinning
	/** Minimum required version for this decoder */
	minVersion?: string | undefined
	/** Maximum allowed version for this decoder */
	maxVersion?: string | undefined
	/** Route through the core channelizer (opt-in) */
	useChannelizer?: boolean | undefined
	/** Band admission override (config layer); never changes process arguments. */
	band?: BandOverrideInput | undefined
}

/**
 * Types of output that a decoder can produce.
 */
export type DecoderOutputType =
	| "sync"
	| "decode"
	| "call"
	| "call_start" // New: Call started
	| "call_end" // New: Call ended with duration
	| "message"
	| "signal"
	| "error"
	| "stats"
	| "aircraft" // ADS-B
	| "acars" // ACARS messages
	| "vdl2" // VDL2 messages
	| "ship" // AIS
	| "aprs" // APRS packets
	| "meshtastic" // Meshtastic LoRa packets

/**
 * Structured output from a decoder (Requirement 4.4).
 * All decoder output is normalized to this format.
 */
export interface DecoderOutput {
	/** Internal RF snapshot from the call's first line. Null explicitly forbids a later lookup. */
	callBinding?: ActivityDecoderBinding | null | undefined
	/** Internal socket owner before placement output is published under the parent id. */
	voiceOwner?: string
	/** Placement context for the RF binding resolver; payload frequencies still win. */
	provenanceBinding?: { sourceId: string; channelHz: number | null }
	/** Timestamp when the output was produced */
	timestamp: Date
	/** ID of the decoder that produced this output */
	decoder: string
	/** Type of output */
	type: DecoderOutputType
	/** Decoder-specific data payload */
	data: unknown
}

/**
 * Statistics tracked for a decoder instance (Requirement 4.5).
 */
export interface DecoderStats {
	/** Total bytes received by the decoder */
	bytesIn: number
	/** Total events emitted by the decoder */
	eventsOut: number
	/** Total errors encountered */
	errors: number
}

/**
 * Status information for a decoder (Requirements 4.5, 20.1, 20.2, 20.3).
 */
export interface DecoderStatus {
	mode?: DecoderMode
	modeSource?: DecoderModeSource
	origin?: "config" | "catalogue"
	placements?: DecoderPlacementView[]
	efficiency?: {
		detail: DecoderEfficiencyDetail
		retryAt?: string
		/** A loss shed: whose loss it was. */
		cause?: DecoderLossCause
	}
	/** Its source drops samples for host or process starvation (see the API type). */
	hostBusy?: DecoderHostBusy
	/**
	 * Internal (not serialised): an operator start cleared its efficiency
	 * shed; `blocked` null when it is re-admitted on probation, else why the
	 * gate still refuses it. Absent once a later decision replaced it.
	 */
	efficiencyCleared?: { blocked: DecoderEfficiencyDetail | null }
	rateHistory?: number[]
	/** Unique identifier for this decoder */
	id: string
	/** Type of decoder */
	type: string
	/** Whether the decoder process is currently running */
	running: boolean
	/** Health state of the decoder (Requirement 20.1, 20.2, 20.3) */
	health: DecoderHealth
	/** Process ID if running */
	pid?: number | undefined
	/** Uptime in seconds since the decoder was started */
	uptime: number
	/** Decoder statistics */
	stats: DecoderStats
	/** Timestamp of last output received */
	lastOutputAt?: Date | undefined
	/** Number of times the decoder has been restarted */
	restartCount: number
	/** Detected version of the decoder binary */
	version?: string | undefined
	/** Reporting only; independent of process health and operator intent. */
	rateAssessment?: DecoderRateAssessment | undefined
	/** Band check against the source centre; reporting plus suspension input. */
	bandAssessment?: DecoderBandAssessment | undefined
	/** Frame counters the adapter reports (decoder-counters.ts); absent when it reports none. */
	counters?: DecoderCountersStatus | undefined
	/** Live source assignment while wired, else the configured sourceId; absent for external input. */
	sourceId?: string | undefined
	/** Configured device serial of an external-input decoder; never inferred. */
	deviceSerial?: string | undefined
	/** Configured target frequencies in Hz; absent when none are declared. */
	targetFrequenciesHz?: number[] | undefined
	/** Most recent failure, retained across auto-restarts, cleared by an explicit start. */
	lastError?: DecoderLastError | undefined
	/** Effective ms without output before health becomes "idle". */
	idleTimeoutMs?: number | undefined
	/** When the scheduled automatic restart fires; absent when none is pending. */
	nextRestartAt?: Date | undefined
	/** True while an automatic restart is scheduled or its respawn is under way; else absent. */
	restartInFlight?: boolean | undefined
	/** Operator intent (start recorded, not stopped); set by the manager. */
	desiredRunning?: boolean | undefined
	/** Wanted but held back (unusable rate or no target in band); set by the manager. */
	suspended?: boolean | undefined
	/** Why and since when the decoder is suspended. */
	suspension?: DecoderSuspensionStatus | undefined
	/** An in-flight rate transition. */
	transition?: "suspending" | "resuming" | undefined
	/** Who started the decoder; set by the manager while desiredRunning. */
	startMode?: DecoderStartMode | undefined
	/** "scanner" for probes created by the scanner; set by the manager. */
	owner?: "config" | "scanner" | "placement" | undefined
	/** Owning scanner job of a probe. */
	scannerJobId?: string | undefined
	/** True only for scanner probes (runtime-only). */
	ephemeral?: true | undefined
	/** WG6 req 3.3: option problems against the type's schema; absent when it has none. */
	optionIssues?: DecoderOptionIssue[] | undefined
}

/** Why and since when a decoder is suspended for its source rate or band. */
export interface DecoderSuspensionStatus {
	reasonCode: DecoderSuspensionReasonCode
	since: Date
}

/**
 * Most recent decoder failure (bounded; see DECODER_LAST_ERROR_MAX_LENGTH).
 * - error: the decoder emitted an error or failed to start
 * - exit: the process exited without being asked to stop
 */
export interface DecoderLastError {
	kind: "error" | "exit"
	message: string
	at: Date
}

/**
 * Event signatures for decoder events (Requirements 4.6, 20.4).
 */
export interface DecoderEvents {
	/** Emitted when the decoder produces output */
	output: (output: DecoderOutput) => void
	/** Emitted when an error occurs */
	error: (error: Error) => void
	/** Emitted when the decoder process exits */
	exit: (code: number | null, signal: string | null) => void
	/** Emitted when the decoder has started successfully */
	started: () => void
	/** Emitted when the decoder has stopped */
	stopped: () => void
	/** Emitted when the decoder health changes (Requirement 20.4) */
	health: (health: DecoderHealth) => void
}

/**
 * Decoder interface - defines the contract for all decoder implementations.
 * Decoders are responsible for spawning external processes, piping audio data,
 * and parsing output into structured DecoderOutput objects.
 */
export interface Decoder extends EventEmitter {
	/** Raw bounded stdout/stderr output when supported by this adapter. */
	getLog?(lines?: number): Array<{ stream: "stdout" | "stderr"; line: string }>
	/** Unique identifier for this decoder instance */
	readonly id: string
	/** Type of decoder (e.g., 'dsd-fme', 'multimon-ng', 'rtl433') */
	readonly type: string
	/** Capabilities of this decoder (Requirement 17.1) */
	readonly caps: DecoderCaps
	reach?(): DecoderReach

	/**
	 * Starts the decoder process.
	 * @throws DecoderSpawnError if the process fails to start
	 */
	start(): Promise<void>

	/**
	 * Stops the decoder process gracefully.
	 * Sends SIGTERM first, then SIGKILL if needed.
	 */
	stop(): Promise<void>

	/**
	 * Restarts the decoder process.
	 * Equivalent to stop() followed by start().
	 */
	restart(): Promise<void>

	/**
	 * Attaches an input stream to feed audio data to the decoder.
	 * @param stream - Readable stream of audio data
	 */
	attachInput(stream: Readable): void

	/**
	 * Detaches the current input stream.
	 */
	detachInput(): void

	/**
	 * Gets the output stream for decoder events.
	 * @returns Object mode Readable stream of DecoderOutput objects
	 */
	getOutput(): Readable

	/**
	 * Gets the audio output stream if the decoder produces audio.
	 * @returns Readable stream of audio data, or null if not available
	 */
	getAudioOutput(): Readable | null

	/**
	 * Gets the current status of the decoder (Requirement 4.5).
	 * @returns DecoderStatus with running state, PID, uptime, health, and statistics
	 */
	getStatus(): DecoderStatus

	/**
	 * Gets the current health state of the decoder (Requirements 20.1, 20.2, 20.3).
	 * @returns Current health state
	 */
	getHealth(): DecoderHealth

	/**
	 * Updates decoder options at runtime.
	 * Used for dynamic sample rate changes before restart.
	 * @param updates - Partial options to merge with existing
	 */
	updateOptions(updates: Record<string, unknown>): void

	/**
	 * Instance rate requirements; falls back to registry caps.rateRequirements.
	 * Optional so custom decoders stay `unknown` rather than incompatible.
	 */
	getRateRequirements?(): DecoderRateRequirements | undefined

	/**
	 * What this instance's stdin pipeline delivers for a candidate source rate.
	 * Pure: no spawn, no option change. Undefined when the decoder owns its input.
	 */
	getRateAdapter?(input: {
		sampleRateHz: number
	}): DecoderRateAdapter | undefined

	/**
	 * The channel this instance wants from the core channelizer (addendum §2).
	 * Undefined: not channelisable (raw fanout). Pure: no spawn, no option change.
	 */
	getChannelRequest?(input: {
		sampleRateHz: number
		centerHz?: number
	}): DecoderChannelRequestResult | undefined

	/**
	 * What this instance itself knows about the band it must receive
	 * (band-aware suspension). The manager resolves it with overrides, the
	 * region and the built-in table; nothing declared means unknown, which
	 * is never treated as out of band.
	 */
	getBandDeclaration?(): DecoderBandDeclaration
}
