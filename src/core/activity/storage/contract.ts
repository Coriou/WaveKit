/**
 * Batch-1 event foundation: the frozen contract shared by the storage lane
 * (writer, ingress, retention) and the query lane (search, facets, cursor,
 * replay). See docs/specs/activity-recording-catalog/event-foundation-batch1.md.
 * Changing anything here is a Main-only contract change.
 */
import type {
	RecordingContent,
	RecordingMeasurements,
} from "@wavekit/api-types"
import type { ActivityChannel, DecodeEnvelope } from "../types.js"
import type { CoalescePresenter } from "./coalesce.js"

export const ACTIVITY_SCHEMA_VERSION = 1
export const ACTIVITY_RECORD_VERSION = 1

/** Closed kind union; batch 1 produces the first and last, WG1 adds analog-transmission. */
export type ActivityKind =
	| "decoder-reception"
	| "call-lifecycle"
	| "analog-transmission"
	| "scanner-result"
	| "recording-change"
	| "ingestion-gap"

export type ActivityCategory = DecodeEnvelope["category"]

export interface IngestionGapPayload {
	reason: "rate-limited" | "queue-full" | "write-failed" | "store-paused"
	/** Count of envelopes dropped since the previous gap record. */
	dropped: number
	/** Decoder instance IDs affected, at most 32, sorted. */
	decoderIds: readonly string[]
	fromReceivedAt: string
	toReceivedAt: string
}

/**
 * Payload of an `analog-transmission` record (WG1): one closed squelch-delimited transmission of
 * the live demodulator. The record's eventId equals `transmissionId`.
 */
export interface AnalogTransmissionPayload {
	transmissionId: string
	sourceId: string
	startedAt: string
	endedAt: string
	durationMs: number
	frequency: {
		hz: number
		tuningTrust: "commanded" | "relay" | "unverified"
	} | null
	modulation: "nfm" | "wfm" | "am" | "usb" | "lsb" | "dsb" | "cw" | "raw"
	bandwidthHz: number
	/** WG7: `noise` added (web-gaps-7 req 2.4). */
	squelchMode: "manual" | "auto" | "noise"
	/** WG7 req 2.4: present in `noise` mode only. */
	noiseQuietingDb?: number
	thresholdDbfs: number
	peakChannelPowerDbfs: number | null
	meanChannelPowerDbfs: number | null
	closeReason: "squelch" | "retune" | "config" | "stopped" | "max-duration"
	/** The transmission's id (`tx_<ULID>`); absent on records stored before it or without a registry. */
	txId?: string
	/**
	 * WG2: sub-audible tone and DTMF digits heard during the transmission. Present on closed
	 * transmissions produced since WG2; absent on open events and on records stored before it.
	 */
	tone?: {
		/** One of the 50 standard CTCSS tones (67.0–254.1 Hz), or null when none qualified. */
		ctcssHz: number | null
		/** DTMF symbols `0-9*#A-D` in order, at most 32; null when none. */
		dtmf: string | null
		/**
		 * WG6: DCS code and polarity, or null when none qualified. Present on transmissions
		 * produced since WG6; absent on records stored before it.
		 */
		dcs?: { code: string; polarity: "normal" | "inverted" } | null
	}
}

/**
 * Payload of a `recording-change` record: one scanner analog recording kept for good (its
 * provisional hold over, the file committed). Written once per such file, never for a discarded
 * one. The row's `recording` and `recordingId` ref name the file while it exists.
 */
export interface RecordingChangePayload {
	change: "finalized"
	/** The recording's stable key, `scan:<discoveryId>~<file>` (also its inventory id). */
	recordingId: string
	recordingKind: "scanner-analog"
	/** The discovery whose folder holds the file. */
	discoveryId: string
	observationId: string
	/** The source the recorder heard; null when unknown. */
	sourceId: string | null
	/** The recorded centre in Hz (the measured or demodulated one); null when unknown. */
	frequencyHz: number | null
	/**
	 * The channel the file was kept on: the owning discovery (through merge aliases, at the
	 * keep) and its raster frequency, the row's `frequencyHz` and `channel`. Absent on records
	 * written before it existed.
	 */
	channel?: ActivityChannel
	/**
	 * When the recorded observation started (ISO). A long transmission rolls over into several
	 * files: a later file starts after this.
	 */
	observationStartedAt: string | null
	/** Audio length of the file. */
	durationMs: number
	/** When the file was kept (ISO), independent of the detected start. */
	finalizedAt: string
	/** Detected span of this part, excluding pre-roll and hang. Its start is producedAt. */
	signal?: { startedAt: string; durationMs: number }
	/** Evidence for this file, absent on older records. */
	content?: RecordingContent
	/** No clear voice in this file (RecordingFacts.noClearVoice); absent when not measured. */
	noClearVoice?: boolean
	/** The transmission open at the file's first sample; absent on records stored before it. */
	txId?: string
	/** The other transmissions open while the file was (1 to 7, never `txId`); absent when none. */
	moreTxIds?: readonly string[]
	/** Wall time of the file's own first sample (ISO); absent when unknown or stored before it. */
	startedAt?: string
}

/** Stored and returned record. commitSeq is assigned by the writer. */
export type ActivityRecord =
	| DecoderReceptionRecord
	| IngestionGapRecord
	| AnalogTransmissionRecord
	| RecordingChangeRecord

export interface DecoderReceptionRecord extends ActivityRecordBase {
	kind: "decoder-reception"
	payload: DecodeEnvelope
}

export interface IngestionGapRecord extends ActivityRecordBase {
	kind: "ingestion-gap"
	payload: IngestionGapPayload
}

export interface AnalogTransmissionRecord extends ActivityRecordBase {
	kind: "analog-transmission"
	payload: AnalogTransmissionPayload
}

export interface RecordingChangeRecord extends ActivityRecordBase {
	kind: "recording-change"
	payload: RecordingChangePayload
}

/**
 * The recording a row links to: a dsd-fme call's file (its `call_end` row) or a scanner analog
 * recording (its `recording-change` row). Removed when the file is deleted.
 */
export interface ActivityRecordingLink {
	/**
	 * The recording's stable key (RECORDING_KEEP_KEY: `dsd~<call name>` or
	 * `scan:<discoveryId>~<file>`), also accepted by the recordings file route. Equals the
	 * catalogue item's `key`.
	 */
	id: string
	/** Audio length when known (a call's duration, a scanner file's length); null otherwise. */
	durationMs: number | null
}

export interface ActivityRecordBase {
	version: typeof ACTIVITY_RECORD_VERSION
	eventId: string
	/** Decimal string; never a JS number on the wire. */
	commitSeq: string
	producedAt: string
	receivedAt: string
}

/** List/replay summary, at most 4 KiB serialized. */
export interface ActivitySummary {
	eventId: string
	commitSeq: string
	kind: ActivityKind
	producedAt: string
	receivedAt: string
	decoderId: string | null
	sourceId: string | null
	protocol: string | null
	category: ActivityCategory
	frequencyHz: number | null
	entityKey: string | null
	title: string | null
	/** First fields that fit the 4 KiB budget. */
	fields: DecodeEnvelope["fields"]
	position?: DecodeEnvelope["position"]
	/** The envelope's `coalesced`: receptions merged into this row and their first/last receivedAt. */
	coalesced?: DecodeEnvelope["coalesced"]
	/** The envelope's `aircraft`: who the row's aircraft is, as known when it was stored. */
	aircraft?: DecodeEnvelope["aircraft"]
	/** The row's playable recording; absent when it has none (or its file was deleted). */
	recording?: ActivityRecordingLink
	/** The row's channel (ActivityChannel); absent on rows without one and on older rows. */
	channel?: ActivityChannel
}

export const MAX_RECORD_BYTES = 144 * 1024
export const MAX_SUMMARY_BYTES = 4 * 1024
export const MAX_INDEXED_TEXT_BYTES = 8 * 1024

/** Rows in store_meta. Values are text. */
export type StoreMetaKey =
	| "schemaVersion"
	| "storeUuid"
	| "restoreGeneration"
	| "pruneWatermark"
	| "pruneGeneration"
	| "cursorKey"
	/**
	 * WG3 (web-gaps-3 req 3.1): greatest seq ever removed by a non-prefix (fair-share) delete;
	 * "0" when none. Inserted OR IGNORE on open; schemaVersion stays 1.
	 */
	| "holeWatermark"
	/** WG3 (req 3.2): increments once per transaction that opens a hole; "0" when none. */
	| "holeGeneration"
	/**
	 * Recording links: the greatest seq the backfill of stores written before the links has
	 * examined ("0" when it has not started), or "done". Inserted OR IGNORE on open; a new store
	 * starts "done". schemaVersion stays 1.
	 */
	| "recordingLinkBackfill"

/**
 * v1 schema. The writer applies it inside one transaction on first open;
 * an existing store with a different schemaVersion is refused, never migrated
 * in batch 1. seq uses AUTOINCREMENT so a pruned maximum is never reused.
 * activity_fts is contentless with rowid = activity.seq; the writer inserts
 * and deletes FTS rows in the same transaction as the activity row.
 */
export const ACTIVITY_SCHEMA_V1 = `
CREATE TABLE store_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
) STRICT;
CREATE TABLE activity (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL,
	produced_at_ms INTEGER NOT NULL,
	received_at_ms INTEGER NOT NULL,
	source_id TEXT,
	decoder_id TEXT,
	protocol TEXT,
	category TEXT NOT NULL,
	frequency_hz INTEGER,
	entity_key TEXT,
	summary_json TEXT NOT NULL,
	record_json TEXT NOT NULL,
	record_bytes INTEGER NOT NULL
) STRICT;
CREATE INDEX activity_kind ON activity (kind, seq);
CREATE INDEX activity_category ON activity (category, seq);
CREATE INDEX activity_protocol ON activity (protocol, seq);
CREATE INDEX activity_decoder ON activity (decoder_id, seq);
CREATE INDEX activity_source ON activity (source_id, seq);
CREATE INDEX activity_entity ON activity (entity_key, seq);
CREATE INDEX activity_frequency ON activity (frequency_hz);
CREATE INDEX activity_produced ON activity (produced_at_ms);
CREATE INDEX activity_received ON activity (received_at_ms);
CREATE TABLE activity_refs (
	seq INTEGER NOT NULL REFERENCES activity (seq) ON DELETE CASCADE,
	ref_type TEXT NOT NULL,
	ref_value TEXT NOT NULL,
	PRIMARY KEY (ref_type, ref_value, seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX activity_refs_seq ON activity_refs (seq);
CREATE VIRTUAL TABLE activity_fts USING fts5 (
	text,
	content = '',
	contentless_delete = 1,
	tokenize = 'unicode61 remove_diacritics 2'
);
`

/**
 * covering index of the facets read (query/read.ts). It holds seq first, so the
 * newest-first facets scan walks index entries (about 64 B each) instead of full row
 * pages (about 1.5 KB per row with its JSON). On a 250 000-row synthetic store the web's
 * category count went from 123 ms to 36 ms, for 15.3 MiB (4% of the file); see
 * docs/PERFORMANCE.md. produced_at_ms rides along so a time-scoped count (the web
 * Activity page's range chips) stays covered. Additive: schemaVersion stays 1,
 * an older core opens a store that has it, and readers are correct before it exists.
 * New stores get it with the schema; an existing store builds it on the writer thread
 * after the open reply (storage/activity-writer-worker.ts), never on the startup path.
 */
export const ACTIVITY_FACETS_INDEX = "activity_facets"
export const ACTIVITY_FACETS_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${ACTIVITY_FACETS_INDEX} ON activity (seq, category, protocol, decoder_id, source_id, kind, produced_at_ms)`

/**
 * ref_type values; ref_value is the matching provenance/refs string. `recordingId` is the
 * linked recording's key (ActivityRecordingLink.id), present exactly while `recording` is.
 */
export type ActivityRefType =
	| "callId"
	| "discoveryId"
	| "observationId"
	| "jobId"
	| "probeId"
	| "channelId"
	| "recordingId"
	| "txId"

/**
 * A stored ref's type: an ActivityRefType, or `channelHz`, internal and never a query ref: the
 * row's channel frequency (ActivitySummary.channel) as a 13-digit zero-padded decimal Hz
 * (channelRefValue), so a text range on the refs key (ref_type, ref_value, seq) is a frequency
 * range.
 */
export type ActivityStoredRefType = ActivityRefType | "channelHz"

export interface StoreIdentity {
	storeUuid: string
	restoreGeneration: number
	/** Greatest deleted seq; 0 when nothing was pruned. Decimal string. */
	pruneWatermark: string
	pruneGeneration: number
	/** Greatest committed seq; "0" for an empty store. */
	committedMax: string
	/**
	 * WG3 (web-gaps-3 req 3.1-3.5): greatest seq ever removed above pruneWatermark (a hole).
	 * Decimal string. Absent or "0" on stores without holes; readers treat absent as "0".
	 */
	holeWatermark?: string
	/** WG3: number of transactions that opened a hole. Absent means 0. */
	holeGeneration?: number
}

/** Provided by the storage lane; consumed by the query lane and Main. */
export interface ActivityStoreHandle {
	readonly dbPath: string
	/** Fresh values from the writer after the last commit/prune. */
	identity(): StoreIdentity
	/** 32 random bytes generated on create, persisted in store_meta. */
	cursorKey(): Buffer
	/** Wakeup only; listeners must re-read committed rows. Returns unsubscribe. */
	onCommit(listener: (identity: StoreIdentity) => void): () => void
	/**
	 * Non-blocking; never throws on overload, counts loss instead. `present`
	 * runs only for a kept reception; its envelope is stored instead.
	 */
	admit(
		envelope: DecodeEnvelope,
		present?: CoalescePresenter,
		/** The stored row's playable recording (row.ts rowWithRecording). */
		recording?: ActivityRecordingLink,
	): AdmitResult
	/**
	 * WG1: admits one closed analog transmission as an `analog-transmission` record (eventId =
	 * payload.transmissionId), with the same non-blocking, loss-counting semantics as admit().
	 * Never "telemetry".
	 */
	admitTransmission(input: AnalogTransmissionAdmission): AdmitResult
	/**
	 * Admits one `recording-change` record (eventId allocated here), with admit()'s non-blocking,
	 * loss-counting semantics; the per-source bucket is `recording:<sourceId>`.
	 */
	admitRecording?(input: RecordingChangeAdmission): AdmitResult
	/**
	 * Queues a link change (ActivityLinkOp). A row still queued is changed in place (it is then
	 * stored with the link); stored rows change in the writer's next transaction. Never throws;
	 * at most ACTIVITY_LINK_OPS_MAX wait, the oldest is dropped (counted) past that.
	 */
	link?(op: ActivityLinkOp): void
	/**
	 * The eventId of the newest row linked to a recording key, from memory; null when none or
	 * when that link is refused (ActivityLinkEvent.refused).
	 */
	recordingEventId?(recordingId: string): string | null
	/** True only for a present, refused link. A pruned row has no verdict. */
	recordingLinkRefused?(recordingId: string): boolean
	/** The linked scanner file's measured content and span, in memory. */
	recordingMeasurements?(recordingId: string): RecordingMeasurements | undefined
	/** The linked recording keys (memory, in no order): what the link sweep checks. */
	linkedRecordings?(): readonly string[]
	/** Link changes as they commit (and the full set when the writer loads it); returns off. */
	onLinks?(listener: (events: readonly ActivityLinkEvent[]) => void): () => void
	stats(): ActivityStoreStats
	close(): Promise<void>
}

/**
 * A change to recording links (summary `recording` and the `recordingId` ref), applied by the
 * writer after the rows queued before it. `link-call`: the `call_end` row of that decoder's call
 * (its `callId` ref) gains the link (a file found after the row was stored). `unlink`: every row
 * linked to these recordings loses the link (the files were deleted). A `name-recording` change
 * updates a linked scanner recording's search fields after a late decode. Records stay immutable.
 */
export type ActivityLinkOp =
	| ActivityLinkCallOp
	| ActivityUnlinkOp
	| { type: "name-recording"; recordingId: string; content: RecordingContent }

/** A late call file: that decoder's call's `call_end` row gains the link. */
export interface ActivityLinkCallOp {
	type: "link-call"
	decoderId: string
	callId: string
	recording: ActivityRecordingLink
}

/** Deleted files: every row linked to these recordings loses the link. */
export interface ActivityUnlinkOp {
	type: "unlink"
	recordingIds: readonly string[]
}

/**
 * One row gaining (`linked`), renaming or losing a recording link, as committed. An unlink with `eventId`
 * "" means no row holds the key any more.
 */
export interface ActivityLinkEvent {
	renamed?: true
	recordingId: string
	eventId: string
	/** The row's commitSeq (decimal). */
	seq: string
	linked: boolean
	/**
	 * A `dsd~` link whose row does not prove its call clear (callLinkAdmits: a row written before
	 * the trust rule, an unproven or encrypted call, a refused protocol). The index keeps it, so
	 * the link sweep still drops it with its file, but never answers it (recordingEventId null):
	 * the recordings list and file route serve no call file through it.
	 */
	refused?: true
	measurements?: RecordingMeasurements
}

/** A scanner recording kept for good, admitted as a `recording-change` record. */
export interface RecordingChangeAdmission {
	payload: RecordingChangePayload
	/** ISO; when Activity received it. */
	receivedAt: string
}

export interface AnalogTransmissionAdmission {
	payload: AnalogTransmissionPayload
	/** ISO; the transmission's endedAt by convention. */
	producedAt: string
	/** ISO; allocated by the producer when it hands the record over. */
	receivedAt: string
}

export type AdmitRejection =
	| "rate-limited"
	| "queue-full"
	| "store-paused"
	| "closed"
	/** Excluded telemetry output; counted, not a loss. */
	| "telemetry"
	/** A position-only update inside its entity's coalescing window; counted, not a loss. */
	| "coalesced"
	/**
	 * WG3 (web-gaps-3 req 6.1): a Meshtastic rebroadcast of an already kept `(from, id)` packet
	 * inside the flood window; counted in `floodCopies`, not a loss.
	 */
	| "flood-copy"

export type AdmitResult =
	| { admitted: true }
	| { admitted: false; reason: AdmitRejection }

/**
 * Activity store lifecycle in `GET /api/activity/status` (`stats.lifecycle`). `opening`: the
 * first open is running; `retrying`: an open failed and the next attempt is at
 * `nextAttemptAt`; `available`: the store is open; `unavailable`: a failure that a retry
 * cannot fix (no node:sqlite, a foreign schema). `reason` is a code, never a message.
 * Identical to the api-types DTO (api-types-compat test).
 */
export type ActivityLifecycleState =
	| "opening"
	| "retrying"
	| "available"
	| "unavailable"

export type ActivityLifecycleReason =
	| "ACTIVITY_UNAVAILABLE"
	| "ACTIVITY_STORE_LOCKED"
	| "ACTIVITY_SCHEMA_MISMATCH"
	| "ACTIVITY_OPEN_TIMEOUT"

export interface ActivityLifecycleStatus {
	state: ActivityLifecycleState
	/** The last failed attempt's code; null once available or before any failure. */
	reason: ActivityLifecycleReason | null
	/** Open attempts started this session, the running one included. */
	attempts: number
	/** ISO time of the next attempt while `retrying`, else null. */
	nextAttemptAt: string | null
	/** Receptions and transmissions dropped while the store was not open. */
	droppedWhileClosed: number
}

export interface ActivityStoreStats {
	admitted: number
	committed: number
	duplicates: number
	dropped: Record<
		"rate-limited" | "queue-full" | "store-paused" | "write-failed" | "closed",
		number
	>
	excludedTelemetry: number
	/**
	 * Receptions merged into their entity's latest state instead of a row of their own
	 * (storage/coalesce.ts): aircraft, ship, APRS and mesh positions, sensor readings.
	 */
	coalescedPositions: number
	/**
	 * Held entity rows the global bucket, the queue caps or a paused store
	 * turned away: still held and retried after pauseRetryMs, not a loss.
	 */
	coalesceDeferrals: number
	/**
	 * Rows of a tracked entity stored as their own data because the merged
	 * state would not fit one envelope; the held receptions wait for their own row.
	 */
	coalesceMergeFailures: number
	/**
	 * Held rows of an evicted entity dropped because the entity was tracked
	 * again and its newer row was queued first (the held row's state is
	 * older). Their receptions are in coalescedPositions and have no row.
	 */
	coalesceSuperseded: number
	queueDepth: number
	queueBytes: number
	dbBytes: number
	walBytes: number
	rows: number
	oldestReceivedAt: string | null
	pruneWatermark: string
	paused: boolean
	/** `stopped` after the writer exits or a write times out. No restart in this batch. */
	writer: "running" | "stopped"
	/** WG3 (req 2.1): retention policy and per-share usage. Absent until the writer reports it. */
	retention?: ActivityRetentionStats
	/** WG3 (req 6.6): Meshtastic flood copies not stored; not a loss. Absent on older cores. */
	floodCopies?: number
	/** Store lifecycle, set by the runtime's API view. Store counters are zero unless `available`. */
	lifecycle?: ActivityLifecycleStatus
}

/**
 * WG3 retention policy (web-gaps-3 req 1). `fair-share` water-fills row and byte caps across
 * shares; `oldest-first` is the pre-WG3 prefix prune.
 */
export type ActivityRetentionPolicy = "fair-share" | "oldest-first"

/**
 * One retention share (WG3 req 1.2): `decoder:<decoderId>` for rows with a decoder,
 * `kind:<kind>` for rows without one.
 */
export interface ActivityRetentionShare {
	key: string
	rows: number
	/** Sum of record_bytes. */
	bytes: number
	/** ISO receivedAt of the share's lowest-seq row; null when unknown. */
	oldestReceivedAt: string | null
}

export interface ActivityRetentionStats {
	/** The configured policy. */
	policy: ActivityRetentionPolicy
	/** The policy in force: `oldest-first` when fair-share fell back (req 1.11). */
	effective: ActivityRetentionPolicy
	/** Largest first by rows, then key ascending; at most 64. */
	shares: readonly ActivityRetentionShare[]
	/** True when more than 64 shares exist. */
	sharesTruncated: boolean
	/**
	 * Cap steps this session outside the fair floor: an oldest-first prefix because no share
	 * was above the fair level (req 1.12), or the single-row step that deletes the oldest row
	 * of the over-level share with the largest excess when no fair delete fits (req 1.5).
	 * 0 under `oldest-first`.
	 */
	prefixFallbackSteps: number
}

/** Query filters shared by REST, facets and WS replay (query lane). */
export interface ActivityQuery {
	kinds?: readonly ActivityKind[]
	sourceIds?: readonly string[]
	decoderIds?: readonly string[]
	protocols?: readonly string[]
	categories?: readonly ActivityCategory[]
	frequencyHz?: { min?: number; max?: number }
	/** ISO timestamps; a filter, not chronology authority. */
	producedAt?: { from?: string; to?: string }
	refs?: readonly { type: ActivityRefType; value: string }[]
	entityKey?: string
	/** Plain text, at most 256 UTF-8 bytes; never raw FTS syntax. */
	text?: string
	/** true: only rows with a playable recording (`recording`); false: only rows without one. */
	hasRecording?: boolean
	/**
	 * Rows of this channel (integer Hz, the raster frequency): `channel.frequencyHz` equal to it;
	 * a row without `channel` matches by its own frequency within
	 * ACTIVITY_CHANNEL_FALLBACK_HALF_STEP_HZ. Not with `nearHz`.
	 */
	channelHz?: number
	/** Rows whose channel lies within `toleranceHz` of this (integer Hz), inclusive. */
	nearHz?: number
	/**
	 * With `nearHz` only: integer Hz, 0 to ACTIVITY_CHANNEL_NEAR_MAX_TOLERANCE_HZ; omitted:
	 * DISCOVERY_NEAR_DEFAULT_TOLERANCE_HZ, as the discovery list.
	 */
	toleranceHz?: number
}

/** Provided by the query lane; Main mounts it. */
export interface ActivityQueryService {
	search(input: ActivitySearchRequest): Promise<ActivitySearchPage>
	detail(eventId: string): Promise<ActivityRecord | null>
	facets(input: ActivityFacetRequest): Promise<ActivityFacetResult>
	/** Starts catch-up then live follow; frames are delivered in commitSeq order. */
	replay(
		input: ActivityReplayRequest,
		sink: ActivityReplaySink,
	): ActivityReplayHandle
	/** WG4 bulk position trails (docs/specs/web-gaps-4, requirement 1). */
	trails(input: ActivityTrailsQuery): Promise<ActivityTrails>
	/** WG5 automatic band map (docs/specs/web-gaps-5, requirements 1 and 3). */
	bandMap(input: ActivityBandMapQuery): Promise<ActivityBandMap>
	/** WG5 activity timeline (docs/specs/web-gaps-5, requirements 2 and 3). */
	timeline(input: ActivityTimelineQuery): Promise<ActivityTimeline>
	close(): Promise<void>
}

/** WG5: identical copies of the api-types aggregate DTOs (web-gaps-5-contract test asserts identity). */
export type ActivityAggregateTruncation = "scan-rows" | "time-limit"
export type ActivityBandMapTruncation = ActivityAggregateTruncation | "buckets"

export interface ActivityBandMapQuery {
	producedFrom?: string
	producedTo?: string
	minHz?: number
	maxHz?: number
	bucketHz?: number
	categories?: readonly ActivityCategory[]
	protocols?: readonly string[]
}

export interface ActivityBandMapProtocol {
	protocol: string
	category: ActivityCategory
	rows: number
	entities: number
	lastAt: string
}

export interface ActivityBandMapEntity {
	entityKey: string
	rows: number
}

export interface ActivityBandMapBucket {
	startHz: number
	rows: number
	lastAt: string
	protocols: readonly ActivityBandMapProtocol[]
	otherRows: number
	topEntities: readonly ActivityBandMapEntity[]
}

export interface ActivityBandMap {
	producedFrom: string
	producedTo: string
	minHz: number
	maxHz: number
	bucketHz: number
	buckets: readonly ActivityBandMapBucket[]
	scannedRows: number
	countedRows: number
	noFrequencyRows: number
	droppedRows: number
	truncated: boolean
	truncation: readonly ActivityBandMapTruncation[]
	coveredFrom: string
	retentionFloor: string | null
	generatedAt: string
}

export interface ActivityTimelineQuery {
	producedFrom?: string
	producedTo?: string
	bucketMs?: number
	categories?: readonly ActivityCategory[]
	protocols?: readonly string[]
	entityKeys?: readonly string[]
}

export interface ActivityTimelineBucket {
	startMs: number
	total: number
	counts: Partial<Record<ActivityCategory, number>>
}

export interface ActivityTimeline {
	producedFrom: string
	producedTo: string
	bucketMs: number
	buckets: readonly ActivityTimelineBucket[]
	totalRows: number
	scannedRows: number
	truncated: boolean
	truncation: readonly ActivityAggregateTruncation[]
	coveredFrom: string
	retentionFloor: string | null
	generatedAt: string
}

/** WG4: identical copies of the api-types trails DTOs (web-gaps-4-contract test asserts identity). */
export interface ActivityTrailsQuery {
	producedFrom?: string
	producedTo?: string
	categories?: readonly ActivityCategory[]
	protocols?: readonly string[]
	entityKeys?: readonly string[]
}

export type ActivityTrailPoint = readonly [
	producedAtMs: number,
	lat: number,
	lon: number,
	altM: number | null,
]

export interface ActivityTrail {
	entityKey: string
	category: ActivityCategory
	protocol: string | null
	points: readonly ActivityTrailPoint[]
	truncated: boolean
}

export type ActivityTrailsTruncation =
	| "scan-rows"
	| "points"
	| "entities"
	| "per-entity"
	/** WG4: the read's wall-time budget stopped the scan (additive, after the four bounds). */
	| "time-limit"

export interface ActivityTrails {
	producedFrom: string
	producedTo: string
	trails: readonly ActivityTrail[]
	pointCount: number
	scannedRows: number
	skippedRows: number
	truncated: boolean
	truncation: readonly ActivityTrailsTruncation[]
	retentionFloor: string | null
	generatedAt: string
}

export interface ActivitySearchRequest {
	query: ActivityQuery
	order?: "desc" | "asc"
	limit?: number
	/** Continuation from a previous page; query must hash identically. */
	pageToken?: string
}

export interface ActivitySearchPage {
	items: readonly ActivitySummary[]
	nextPageToken: string | null
	/** Replay cursor positioned at the snapshot's high-water mark H. */
	replayCursor: string
	snapshot: { lowBarrier: string; highWater: string; expiresAt: string }
	searchCoverage: "bounded-projection"
	/** With `channelHz` or `nearHz` only: how the rows of the snapshot matched. */
	channelMatch?: "exact" | "mixed"
}

export interface ActivityFacetRequest {
	query: ActivityQuery
	dimensions: readonly (
		| "category"
		| "protocol"
		| "decoderId"
		| "sourceId"
		| "kind"
		| "channel"
	)[]
}

export interface ActivityFacetResult {
	/** At most 32 values per dimension, count descending then value ascending. */
	facets: Record<string, readonly { value: string | null; count: number }[]>
	/** Rows examined, capped; truncated means counts are lower bounds. */
	scanned: number
	truncated: boolean
	snapshot: { lowBarrier: string; highWater: string }
	/**
	 * With `channelHz` or `nearHz` only. The `channel` dimension's values are channel frequencies
	 * in decimal Hz; null counts rows without a stored channel (matched by their frequency).
	 */
	channelMatch?: "exact" | "mixed"
}

export interface ActivityReplayRequest {
	query: ActivityQuery
	/** Omit to start live at the current committed max. */
	cursor?: string
}

export type ActivityReplayFrame =
	| ActivityReplayRecordsFrame
	| ActivityReplayProgressFrame
	| ActivityReplayResetFrame

export interface ActivityReplayRecordsFrame {
	type: "records"
	items: readonly ActivitySummary[]
	scannedThrough: string
	cursor: string
}

export interface ActivityReplayProgressFrame {
	type: "progress"
	scannedThrough: string
	cursor: string
}

export interface ActivityReplayResetFrame {
	type: "reset"
	reason:
		| "cursor-gap"
		| "cursor-expired"
		| "store-changed"
		| "query-changed"
		| "invalid-cursor"
		| "reader-failed"
}

export interface ActivityReplaySink {
	/** Returns false when the client buffer is full; replay pauses until resume(). */
	send(frame: ActivityReplayFrame): boolean
}

export interface ActivityReplayHandle {
	resume(): void
	stop(): void
}
