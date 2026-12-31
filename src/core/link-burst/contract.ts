import type { Logger } from "../../utils/logger.js"

export const BURST_ABSORBER_DEFAULT_S = 2
export const BURST_ABSORBER_MAX_S = 10
/** Accepted by the October 2026 instrumentation record (requirement 2.3). */
export const BURST_ABSORBER_DEFAULT_ENABLED = true
export const ABSORBER_RELEASE_BYTES = 65_536
export const ABSORBER_LAGGARD_MS = 500
export const LINK_GAP_MS = 200
export const HOST_LOOP_DELAY_MS = 50
export const CATCHUP_WINDOW_MS = 500
/** Allow one maximum-capacity backlog to catch up at twice nominal rate. */
export const LINK_RECOVERY_WAIT_MS = BURST_ABSORBER_MAX_S * 1000
export const LINK_QUALITY_WINDOW_MS = 600_000
export const LINK_QUALITY_SLOT_MS = 10_000
export const LINK_DROPPING_HOLD_MS = 60_000
export const LOOP_METER_RESOLUTION_MS = 10
export const ABSORBER_COUNTER_PREFIX = "@absorber"
export const GAP_BUCKETS = 48 // geometric, ratio 1.25 from 1 ms
export const CHUNK_SIZE_BUCKETS = 16 // log2 bytes
export const CATCHUP_BUCKETS = 16 // log2 from CATCHUP_BUCKET_BASE_BYTES
export const CATCHUP_BUCKET_BASE_BYTES = 1_024
export const LOOP_DELAY_RING = 300 // 10 min of 2 s efficiency intervals
/**
 * The newest ELU reading at or before a window start may precede it by at most this much: two 2 s
 * efficiency intervals (4 s) plus one of slack. An older base means the meter is not being taken,
 * so the utilisation would describe a longer, different window: report it missing instead.
 */
export const ELU_BASE_STALE_MS = 6_000
/** The shortest in-progress interval whose utilisation is read (`TakeUtilization.live`). */
export const ELU_LIVE_MIN_MS = 500
/** The ingest recorder's arrival-gap cell: a gap is stamped with the cell of the chunk ending it. */
export const INGEST_CELL_MS = 250
/** How often the source manager reports a source's received byte rate (its `metrics` event). */
export const SOURCE_METRICS_INTERVAL_MS = 5_000
export type SourceTransport = "loopback" | "network"
export function frameBytesFor(format: string): 2 | 4 | null {
	return format === "U8_IQ" ? 2 : format === "S16_IQ" ? 4 : null
}
export function resolveAbsorberSeconds(
	configured: number | undefined,
	transport: SourceTransport,
): number {
	return (
		configured ??
		(transport === "network" && BURST_ABSORBER_DEFAULT_ENABLED
			? BURST_ABSORBER_DEFAULT_S
			: 0)
	)
}
export interface AbsorberFanoutPort {
	distribute(chunk: Buffer, droppedAfter?: number): void
	congestedBranchIds(out: Set<string>): void
	activeBranchIds(out: Set<string>): void
	on(
		event:
			| "drain"
			| "writable-drain"
			| "branch-added"
			| "branch-removed"
			| "backpressure",
		fn: (id: string) => void,
	): void
	off(
		event:
			| "drain"
			| "writable-drain"
			| "branch-added"
			| "branch-removed"
			| "backpressure",
		fn: (id: string) => void,
	): void
}
export interface IngestObserver {
	observeChunk(bytes: number, mono: number): void
	noteHolding(mono: number): void
}
export interface IngestInterval {
	maxGapMs: number
	catchupBytes: number
	chunks: number
}
export interface IngestWindowStats {
	worstStallMs: number | null
	gapP99Ms: number | null
	burstSeconds: number
	catchupBytes: number
	chunks: number
}
export interface IngestHistograms {
	gapBucketUpperMs: readonly number[]
	gapCounts: readonly number[]
	chunkSizeBucketUpperBytes: readonly number[]
	chunkSizeCounts: readonly number[]
	catchupBucketUpperBytes: readonly number[]
	catchupCounts: readonly number[]
}
export interface RecoveryEvidence {
	/** Retained episode outcome only; use rolling-rate evidence for current delivery. */
	retired?: boolean
	sequence: number
	completedSequence: number
	failedSequence: number
	maxGapMs: number
	shortfall: boolean | null
}
export interface IngestRecorder extends IngestObserver {
	/** Recovery balance since the arrival before the latest gap; null while catching up. */
	recovery(nowMono: number): RecoveryEvidence | null
	configure(sampleRateHz: number, frameBytes: number): void
	resetArrival(): void
	interval(fromMono: number, toMono: number): IngestInterval | null
	window(nowMono: number): IngestWindowStats
	/** Read-only; allocates per call (reporting path only, never per chunk). */
	histograms(nowMono: number): IngestHistograms
}
export interface AbsorberCounters {
	capacityBytes: number
	heldBytes: number
	absorbedBytesTotal: number
	overflowBytesTotal: number
	overflowChunksTotal: number
	flushedBytesTotal: number
	window: {
		peakHeldBytes: number
		absorbedBytes: number
		overflowBytes: number
		flushedBytes: number
		peakHeldMs: number
		maxLaggardExcludeMs: number | null
	}
}
export interface BurstAbsorber {
	configure(capacityBytes: number): void
	ingest(chunk: Buffer): void
	flush(reason: "disconnect" | "rate" | "removed"): void
	counters(): AbsorberCounters
	dispose(): void
}
export interface BurstAbsorberDeps {
	fanout: AbsorberFanoutPort
	recorder: IngestObserver | null
	monoNow: () => number
	frameBytes: number
	log: Logger
}
export interface LoopDelayInterval {
	maxMs: number
	p99Ms: number
}
export interface LoopDelayReport {
	last: LoopDelayInterval | null
	maxMs10m: number | null
	p99MaxMs10m: number | null
	intervals10m: number
}
/**
 * Event-loop utilisation per take: a take is the interval between two consecutive ELU readings
 * (one per `takeInterval`, the efficiency monitor's 2 s takes); the first reading has no base and
 * yields no take.
 */
export interface TakeUtilization {
	/**
	 * Worst take's utilisation (0..1) over the takes ending at or after the window start plus the
	 * guard take, the newest one ending before it (a take straddling the start reads diluted by
	 * the time outside the stress, so the take before it is read too). Null when no take ends in
	 * the window: a stopped monitor never keeps an old take in evidence.
	 */
	max: number | null
	/**
	 * Every take over the window and the guard take was read: the guard take has a base, no two
	 * consecutive readings lie more than `ELU_BASE_STALE_MS` apart, and the newest is at most that
	 * old.
	 */
	complete: boolean
	/**
	 * Utilisation from the newest reading to now, only when that is at least `ELU_LIVE_MIN_MS`
	 * long (shorter spans the reader's own work); else null.
	 */
	live: number | null
}
export interface EventLoopMeter {
	/** The monitor's read: returns and resets the native histogram (the only reset). */
	takeInterval(): LoopDelayInterval | null
	/** Reporting read: never resets; answers from the ring of taken intervals. */
	report(nowMono: number): LoopDelayReport
	/**
	 * Worst loop delay (ms) over the taken intervals stamped at or after `sinceMono`, plus the
	 * in-progress interval (the live histogram's max, read without a reset); null when neither has a
	 * sample, or when no interval was taken for longer than `ELU_BASE_STALE_MS` (the monitor
	 * stopped: the live histogram then spans an unknown, ever longer stretch). Read-only.
	 */
	maxSince(sinceMono: number): number | null
	/**
	 * Event-loop utilisation (0..1) from the newest ELU reading at or before `sinceMono` to now; null
	 * when no reading covers `sinceMono` (history too short, or the meter stopped being taken for
	 * longer than `ELU_BASE_STALE_MS`). Read-only.
	 */
	utilizationSince(sinceMono: number): number | null
	/**
	 * Per-take event-loop utilisation over a window (see `TakeUtilization`). Read-only.
	 */
	utilizationMaxSince(sinceMono: number): TakeUtilization
	dispose(): void
}
export interface SdrHostLinkFacts {
	interfaceKind: "ethernet" | "wireless" | "other" | null
	signalDbm: number | null
	undervoltageNow: boolean | null
	throttled: boolean | null
}
export interface LinkBurstHandles {
	transport: SourceTransport
	capacitySeconds: number
	recorder: IngestRecorder | null
	absorber: BurstAbsorber | null
}
export interface LinkBurstFactories {
	createRecorder(sourceId: string): IngestRecorder
	createAbsorber(sourceId: string, deps: BurstAbsorberDeps): BurstAbsorber
	monoNow: () => number
}
