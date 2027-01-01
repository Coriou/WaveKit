/**
 * Scanner persistence (spec § 8) under `scanner.storage.dir`:
 *
 * - `discoveries.json`: snapshot of discoveries + observations with `lastSeq` (atomic write);
 * - `journal/observations-YYYYMMDD.jsonl`: one line per store mutation, monotonic `seq`, UTC daily
 *   files, each day split into parts `observations-YYYYMMDD-NNNN.jsonl` once a part passes the
 *   segment size (`journalSegmentBytes`), so `pruneJournal` can drop the oldest covered part of
 *   the current day too;
 * - `jobs.json`: job specs, lifecycle state and the persisted lease (lifecycle changes only), plus
 *   `leases`: persisted leases whose job was deleted (their recovery still runs, H4);
 * - `settings.json`: runtime settings overrides; `engine/<sourceId>.json`: learned engine state;
 * - `engine/occupancy/<sourceId>.json`: occupancy history (Task 17a).
 *
 * Atomic writes follow the BandOverrideStore pattern (tmp + fsync + rename). All disk work runs on
 * one promise chain in call order; `append` assigns its seq synchronously. Every file read is
 * validated with Zod; a corrupt file never stops the core.
 */
import { createReadStream } from "node:fs"
import {
	appendFile,
	link,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	truncate,
	unlink,
} from "node:fs/promises"
import { HistoryRecovery, hasDiscoveryFiles } from "./history-recovery.js"
import { readJournalFiles } from "./journal-reader.js"
import { readAliasHistory } from "./alias-history.js"
import { DQ_CONSOLIDATE_GROUP_MAX } from "../detection-quality-contract.js"
import { join, resolve } from "node:path"
import { z } from "zod"
import { WaveKitError } from "../../../utils/errors.js"
import {
	prepareStateForStartup,
	requireSnapshot,
	prunedThrough,
	readMarkerIssue,
	noteCleanLoad,
	SCANNER_STATE_FILE_VERSION,
} from "../../state-backup.js"
import type {
	PreMigrationBackupOptions,
	StateBackupOutcome,
	StateIssue,
} from "../../state-backup.js"
import { createComponentLogger } from "../../../utils/logger.js"
import type { Logger } from "../../../utils/logger.js"
import type {
	Discovery,
	CancelReason,
	FailReason,
	JobState,
	NormalisedJobSpec,
	Observation,
	PauseReason,
} from "../types.js"
import type { StoredScanJobSpec } from "../plan/range-contract.js"
import type {
	Assert,
	EngineState,
	SchemaMatches,
} from "../../spectrum/types.js"
import { EngineStateSchema } from "../../spectrum/engine-state.js"
import { TRIAL_MEMORY_VERSION } from "../../state-versions.js"
import { TRIAL_MEMORY_FILE } from "../trial-memory.js"
import { DEFAULT_CAPTURE } from "../evidence/capture-spec.js"
import {
	MAX_STORED_OPERATIONS,
	samePreparedRecording,
} from "./recording-operation.js"
import type { PreparedRecordingMetadata } from "./recording-operation.js"
import type { StoreMutation } from "./schemas.js"
import { heldPayloadWithinBounds } from "./held-recordings.js"
import type {
	HeldOverflowState,
	HeldRecordingEntry,
} from "./held-recordings.js"
import type { JournalEntry, StoreSnapshot } from "./discovery-store.js"
import { atomicWrite } from "./atomic-write.js"
import { readSnapshotParts, readSnapshotVersion } from "./snapshot-reader.js"
import { mainSnapshotRestMs } from "./snapshot-cadence.js"
import type { MirrorCounts } from "./snapshot-mirror.js"
import {
	syncSnapshotDirectory,
	snapshotHeadOf,
	captureSnapshot,
	stageSnapshot,
	publishSnapshot,
	snapshotTemp,
	SNAPSHOT_TEMP_NAME,
	headUnits,
	rowUnits,
	type SnapshotParts,
	type CapturedSnapshot,
} from "./snapshot-output.js"
import { SnapshotWriter } from "./snapshot-writer.js"
import { deadlineSliceClock, yieldToEventLoop } from "./slices.js"
import type { SliceClock, YieldTurn } from "./slices.js"
import type {
	SnapshotWorkerFactory,
	SnapshotWorkerStatus,
} from "./snapshot-writer.js"
import { OccupancyStateSchema } from "../../spectrum/occupancy.js"
import { pathSegment } from "../../receiver-identity.js"
import type { OccupancyState } from "../../spectrum/occupancy.js"
import {
	ScannerClassSchema,
	ScannerProtocolSchema,
	StoreMutationSchema,
} from "./schemas.js"

/** The snapshot, small state files and backup marker share one version. */
const FILE_VERSION = SCANNER_STATE_FILE_VERSION
const SNAPSHOT_FILE = "discoveries.json"
const JOBS_FILE = "jobs.json"
const SETTINGS_FILE = "settings.json"
/** WG15 DQ 7.6: an in-flight consolidation plan, kept until a snapshot after it is durable. */
const CONSOLIDATION_PLAN_FILE = "consolidation-plan.json"
const CONSOLIDATION_PLAN_MAX_GROUPS = 1_000_000
export const JOURNAL_DIR = "journal"
export const ENGINE_DIR = "engine"
/** A subdirectory, so readEngines (direct `engine/*.json` only) never sees these files. */
const OCCUPANCY_DIR = join(ENGINE_DIR, "occupancy")
/**
 * Learned state per receiver, `engine/receivers/<source>/<receiver key>/` holding
 * `engine.json` and `occupancy.json`. A directory without a `.json` name, so readEngines
 * (direct `engine/*.json` only) never sees it. Both segments come from pathSegment (never `.`,
 * `..` or a separator).
 */
const RECEIVERS_DIR = join(ENGINE_DIR, "receivers")
const NS_ENGINE_FILE = "engine.json"
const NS_OCCUPANCY_FILE = "occupancy.json"
/** Before opening any store, including on disabled starts and with only a marker.
 * Also check the versioned state files in case publication of the marker was interrupted.
 * Both snapshot writers put version first. Only parse a large file with an unfamiliar layout.
 */
export async function startupStateIssue(
	dir: string,
): Promise<StateIssue | undefined> {
	const issue = await readMarkerIssue(dir)
	if (issue) return issue
	const snapshot = await boundedRead(progress =>
		inspectVersions(dir, [SNAPSHOT_FILE], progress),
	)
	const rest = [
		JOBS_FILE,
		SETTINGS_FILE,
		CONSOLIDATION_PLAN_FILE,
		TRIAL_MEMORY_FILE,
	]
	return snapshot ?? inspectVersions(dir, rest)
}

// Bound stalled reads, not the total CPU time needed by a large healthy store.
// The losing read can only fill memory. Repair and writer admission require success.
async function boundedRead<T>(
	read: (progress: () => void) => Promise<T>,
	signal?: AbortSignal,
): Promise<T | "state-unreadable"> {
	const deadline = Promise.withResolvers<"state-unreadable">()
	const stop = () => deadline.resolve("state-unreadable")
	const timer = setTimeout(stop, 5000)
	if (signal?.aborted) stop()
	else signal?.addEventListener("abort", stop)
	try {
		return await Promise.race([read(() => timer.refresh()), deadline.promise])
	} finally {
		clearTimeout(timer)
		signal?.removeEventListener("abort", stop)
	}
}

async function inspectVersions(
	dir: string,
	names: string[],
	progress?: () => void,
): Promise<StateIssue | undefined> {
	const versionSchema = z.object({ version: z.number().int() })
	for (const name of names) {
		try {
			const file = await open(join(dir, name), "r")
			try {
				const buffer = Buffer.alloc(4096)
				const { bytesRead } = await file.read(buffer)
				progress?.()
				const text = buffer.toString("utf8", 0, bytesRead)
				const prefix =
					bytesRead === buffer.length &&
					/^\s*\{\s*"version"\s*:\s*(\d+)\s*[,}]/.exec(text)?.[1]
				const version = prefix
					? Number(prefix)
					: name === SNAPSHOT_FILE && bytesRead === buffer.length
						? await readSnapshotVersion(
								file.createReadStream({ start: 0 }),
								progress,
							)
						: versionSchema.parse(
								JSON.parse(
									bytesRead === buffer.length
										? await readFile(join(dir, name), "utf8")
										: text,
								),
							).version
				if (
					version >
					(name === TRIAL_MEMORY_FILE ? TRIAL_MEMORY_VERSION : FILE_VERSION)
				)
					return "state-too-new"
			} finally {
				await file.close()
			}
		} catch (err) {
			if (
				name === SNAPSHOT_FILE &&
				errorCode(err) !== "ENOENT" &&
				!(err instanceof SyntaxError || err instanceof z.ZodError)
			)
				return "state-unreadable"
		}
	}
	return undefined
}

/** `observations-YYYYMMDD.jsonl` (part 0) or `observations-YYYYMMDD-N.jsonl` (part N >= 1, padded to 4). */
const JOURNAL_NAME = /^observations-(\d{8})(?:-(\d{1,9}))?\.jsonl$/
/**
 * Parts per journal size cap: a part rolls over once it holds cap / 8, so the oldest covered part
 * pruning can drop is at most 1/8 of the cap and the part still being written (never deletable
 * while it holds lines a snapshot does not cover) overshoots the cap by at most that: 8 MiB of
 * the 64 MiB default.
 */
const JOURNAL_PARTS_PER_CAP = 8
/**
 * Smallest part: 64 KiB keeps the part count bounded at a tiny cap (the 1 MiB minimum gives
 * 128 KiB parts; 557 MB a day is then 4,250 parts, inside the 9-digit part number: 1e9 parts of
 * 64 KiB is 64 TB a day).
 */
const JOURNAL_MIN_SEGMENT_BYTES = 64 * 1024
/** Part size before the first `pruneJournal` gives the cap: 64 MiB default cap / 8 = 8 MiB. */
const JOURNAL_DEFAULT_SEGMENT_BYTES = 8 * 1024 * 1024
/** Part number past which a day keeps appending to its last part (unreachable, see above). */
const JOURNAL_MAX_PART = 999_999_999

/** A journal file's UTC day (`YYYYMMDD`) and part, or null for any other name. */
export function parseJournalName(
	name: string,
): { day: string; part: number } | null {
	const m = JOURNAL_NAME.exec(name)
	if (m === null) return null
	return { day: m[1] ?? "", part: m[2] === undefined ? 0 : Number(m[2]) }
}

/** The file name of a day's part: part 0 keeps the name earlier versions wrote. */
export function journalPartName(day: string, part: number): string {
	return part === 0
		? `observations-${day}.jsonl`
		: `observations-${day}-${String(part).padStart(4, "0")}.jsonl`
}

/**
 * Journal file names among `names`, oldest first: by day, then part number (a plain string sort
 * would put `-0001` before the day's part 0 and `-10000` before `-9999`).
 */
export function journalNamesInOrder(names: readonly string[]): string[] {
	const parsed: Array<{ name: string; day: string; part: number }> = []
	for (const name of names) {
		const p = parseJournalName(name)
		if (p !== null) parsed.push({ name, ...p })
	}
	parsed.sort((a, b) =>
		a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.part - b.part,
	)
	return parsed.map(p => p.name)
}

/** Part size for a journal cap of `maxBytes`: cap / 8, at least 64 KiB. */
export function journalSegmentBytes(maxBytes: number | null): number {
	if (maxBytes === null || !Number.isFinite(maxBytes))
		return JOURNAL_DEFAULT_SEGMENT_BYTES
	return Math.max(
		JOURNAL_MIN_SEGMENT_BYTES,
		Math.floor(maxBytes / JOURNAL_PARTS_PER_CAP),
	)
}
const DAY_MS = 86_400_000
/**
 * Heap a queued journal line may hold, charged against the cap: 2 bytes per UTF-16 unit (a
 * two-byte string at worst; JSON lines are usually one-byte, i.e. half that) plus
 * `APPEND_OVERHEAD_BYTES` for what each pending append keeps alive besides its text: the string
 * header and array slot, the `.then(() => seq)` promise, reaction and closure, and the caller's
 * `.catch` promise, reaction and closure. Measured in the OOM heap snapshot at roughly
 * 300-480 B per queued line, so 512 B is an upper bound.
 */
const APPEND_OVERHEAD_BYTES = 512
/**
 * Queued journal heap past which appends are refused (fail closed). With the accounting above it
 * is a true upper bound on the heap the journal backlog holds: 32 MiB, e.g. at most ~8.2k typical
 * 1.8 kB lines (each charged 2 x 1.8 kB + 512 B = 4,112 B) or ~47k minimal ~100-unit lines (each
 * charged 712 B).
 */
const DEFAULT_MAX_JOURNAL_BACKLOG_BYTES = 32 * 1024 * 1024
/** Error code of an append refused because the journal backlog is full. */
export const SCANNER_JOURNAL_BACKLOG_CODE = "SCANNER_JOURNAL_BACKLOG"
/**
 * Error code of a budgeted snapshot (`writeSnapshotOf(store, { deferWithinMainRest: true })`)
 * that would have been built on the main thread inside the rest after the last main-thread build:
 * nothing was built or written; ask again once `mainSnapshotRestRemainingMs()` has passed.
 */
export const SCANNER_SNAPSHOT_DEFERRED_CODE = "SCANNER_SNAPSHOT_DEFERRED"

export interface LeaseTunerFields {
	frequency: number
	sampleRate: number
	gainMode: "agc" | "manual"
	gain: number
	agcMode: boolean
}
export interface PersistedLease {
	sourceId: string
	jobId: string
	acquiredAt: number
	snapshot: Partial<LeaseTunerFields>
	changedFields: (keyof LeaseTunerFields)[]
}
export interface PersistedJob {
	id: string
	spec: NormalisedJobSpec
	rawSpec: StoredScanJobSpec
	state: JobState
	reason?: PauseReason | FailReason | CancelReason
	createdAt: string
	updatedAt: string
	lease?: PersistedLease
}
/**
 * Persisted runtime settings overrides (settings.json). Task 24 re-exports this schema as
 * ScannerSettingsPatchSchema (PATCH /api/scanner/settings body), so every loaded settings.json accepts
 * later patches.
 */
export type RuntimeSettingsOverrides = z.infer<
	typeof RuntimeSettingsOverridesSchema
>
export interface LoadedState {
	discoveries: Discovery[]
	observations: Observation[]
	/** Per-source § 7.4 corrections from the snapshot (`rekey` entries after it replay on top). */
	corrections: { sourceId: string; hz: number }[]
	lastSeq: number
	entries: JournalEntry[]
	jobs: PersistedJob[]
	/** Persisted leases whose job was deleted (jobs.json `leases`): crash recovery still restores them (H4). */
	leases: PersistedLease[]
	settings: RuntimeSettingsOverrides
	engines: Record<string, EngineState>
	droppedLines: number
	recordingOperations?: PreparedRecordingMetadata[]
	/** WG10 req 1.5: merge aliases from the snapshot (journal entries replay on top). */
	aliases?: { id: string; aliases: string[] }[]
	/** Recording ownership outside folders (held-recordings.ts); journal entries replay on top. */
	heldRecordings?: HeldRecordingEntry[]
	/** The ownership table's overflow marks from the snapshot (held-recordings.ts). */
	heldOverflow?: HeldOverflowState
	recoveryHealth: "healthy" | "degraded"
	/** Seqs missing from the replayed journal tail (recovery is then degraded); absent when none. */
	journalGap?: JournalGap
}

/** The first seq missing from the journal tail after the snapshot and how many are missing. */
export interface JournalGap {
	firstMissing: number
	missing: number
}

// ── schemas ──────────────────────────────────────────────────────────────

const RasterSchema = z.object({
	spacingHz: z.number().positive(),
	firstChannelHz: z.number(),
})
const ScanRangeSchema = z.object({
	startHz: z.number(),
	endHz: z.number(),
	rasters: z.array(RasterSchema).optional(),
	obwHz: z.array(z.number().positive()).optional(),
	protocols: z.array(ScannerProtocolSchema).optional(),
	bandplanId: z.string().optional(),
	// SF1: jobs persisted before these fields load unchanged (all optional)
	enabled: z.boolean().optional(),
	name: z.string().optional(),
	dwellMs: z.number().nonnegative().optional(),
	sensitivity: z.enum(["low", "normal", "high"]).optional(),
})
const ScanExclusionSchema = z.object({
	startHz: z.number(),
	endHz: z.number(),
	reason: z.string().optional(),
})

export const NormalisedJobSpecSchema = z.object({
	sourceId: z.string().min(1),
	sensitivity: z.enum(["low", "normal", "high"]),
	priority: z.number().min(0).max(100),
	mode: z.enum(["in-window", "sweep"]),
	// "identify" mirrors Task 1's NormalisedJobSpec (the SchemaMatches guard below needs it); identify jobs are
	// filtered out of persistJobs (Task 35a) and never written, so a persisted file never holds one
	kind: z.enum(["discover", "monitor", "identify"]),
	ranges: z.array(ScanRangeSchema),
	exclusions: z.array(ScanExclusionSchema),
	protocols: z.array(ScannerProtocolSchema),
	fftSize: z.number().int().positive(),
	integrationMs: z.number().positive(),
	thresholdDb: z.number().nullable(),
	dwellMs: z.number().nonnegative(),
	settleMs: z.number().nonnegative(),
	hold: z.object({
		policy: z.enum(["hold", "confirm", "never"]),
		confirmHoldMs: z.record(ScannerClassSchema, z.number().nonnegative()),
		maxHoldMs: z.number().nonnegative(),
		hangMs: z.number().nonnegative(),
	}),
	revisit: z.object({
		share: z.number().min(0).max(1),
		maxIntervalMs: z.number().positive().nullable(),
	}),
	record: z.object({
		voice: z.boolean(),
		analog: z.boolean(),
		data: z.boolean(),
	}),
	evidence: z.object({ psd: z.boolean(), iq: z.boolean() }),
	tuner: z.object({
		sampleRateHz: z.number().positive().nullable(),
		gainTenthsDb: z.number().nullable(),
		agc: z.boolean().nullable(),
		overload: z.enum(["flag", "reduce-gain"]),
	}),
	stop: z.object({
		afterSweeps: z.number().int().positive().nullable(),
		afterMs: z.number().positive().nullable(),
		onFirstDecoded: z.boolean(),
	}),
	takeover: z.boolean(),
	resume: z.object({
		autoAfterIdleMs: z.number().nonnegative().nullable(),
		onBoot: z.boolean(),
	}),
	txDurationHintMs: z.number().nonnegative(),
	// Jobs persisted before Task 34a carry no capture option and load with the default (off)
	capture: z
		.object({
			enabled: z.boolean(),
			mode: z.enum(["wideband", "channel"]),
			preMs: z.number().int().min(0).max(5000),
			postMs: z.number().int().min(0).max(10_000),
			onlyDecoded: z.boolean(),
			maxPerHour: z.number().int().min(1).max(60),
		})
		.default(() => ({ ...DEFAULT_CAPTURE })),
	// SF1: absent on jobs persisted before signals-only existed (= false)
	signalsOnly: z.boolean().optional(),
	// WG6: absent on jobs persisted before WG6 (= false)
	skipDecodedElsewhere: z.boolean().optional(),
	// WG7: absent on jobs persisted before WG7 (= false)
	skipBandPlanSkips: z.boolean().optional(),
	provenance: z.record(
		z.enum(["operator", "bandplan", "measured", "config", "default"]),
	),
})
export type NormalisedJobSpecCheck = Assert<
	SchemaMatches<NormalisedJobSpec, typeof NormalisedJobSpecSchema>
>

const LEASE_FIELDS = [
	"frequency",
	"sampleRate",
	"gainMode",
	"gain",
	"agcMode",
] as const
const PersistedLeaseSchema = z.object({
	sourceId: z.string().min(1),
	jobId: z.string().min(1),
	acquiredAt: z.number(),
	snapshot: z.object({
		frequency: z.number().optional(),
		sampleRate: z.number().optional(),
		gainMode: z.enum(["agc", "manual"]).optional(),
		gain: z.number().optional(),
		agcMode: z.boolean().optional(),
	}),
	changedFields: z.array(z.enum(LEASE_FIELDS)),
})
export type PersistedLeaseCheck = Assert<
	SchemaMatches<PersistedLease, typeof PersistedLeaseSchema>
>

const PersistedJobSchema = z.object({
	id: z.string().min(1),
	spec: NormalisedJobSpecSchema,
	/** Checked as a plain object only; the job runner re-validates it with the REST schema (Task 36). */
	rawSpec: z.custom<StoredScanJobSpec>(
		v => typeof v === "object" && v !== null && !Array.isArray(v),
	),
	state: z.enum([
		"pending",
		"starting",
		"running",
		"holding",
		"paused",
		"completed",
		"cancelled",
		"failed",
	]),
	reason: z
		.enum([
			"operator",
			"preempted-operator",
			"preempted-relay",
			"preempted-job",
			"source-down",
			"core-restart",
			"resume-blocked",
			"resumed-without-retune",
			"source-removed",
			"tuner-unavailable",
			"invalid",
			"source-paused",
		])
		.optional(),
	createdAt: z.string(),
	updatedAt: z.string(),
	lease: PersistedLeaseSchema.optional(),
})
export type PersistedJobCheck = Assert<
	SchemaMatches<PersistedJob, typeof PersistedJobSchema>
>

/**
 * Task 24 re-exports this schema as ScannerSettingsPatchSchema (PATCH /api/scanner/settings body), so
 * every loaded settings.json accepts later patches. Keys are the spec § 12.1 runtime-safe settings.
 */
export const RuntimeSettingsOverridesSchema = z
	.object({
		passive: z.record(z.string().min(1), z.boolean()).optional(),
		cpuBudgetCores: z.number().min(0.1).max(64).optional(),
		maxProbes: z
			.object({
				offset: z.number().int().min(0).max(16).optional(),
				channel: z.number().int().min(0).max(64).optional(),
			})
			.strict()
			.optional(),
		detection: z
			.object({
				integrationMs: z.number().min(5).max(1000).optional(),
				sensitivity: z.enum(["low", "normal", "high"]).optional(),
				faTargetPerMhzMin: z.number().min(0.01).max(1000).optional(),
				hysteresisDb: z.number().min(0).max(20).optional(),
				minSurfaceBlocks: z.number().int().min(1).max(20).optional(),
			})
			.strict()
			.optional(),
		storage: z
			.object({
				maxRecordingsMb: z.number().int().min(1).max(1_000_000).optional(),
				maxEvidenceMb: z.number().int().min(1).max(100_000).optional(),
				maxJournalMb: z.number().int().min(1).max(10_000).optional(),
				maxAgeDays: z.number().int().min(1).max(3650).optional(),
				discoveryMaxAgeDays: z.number().int().min(1).max(3650).optional(),
				minFreeDiskMb: z.number().int().min(0).max(1_000_000).optional(),
				maxDiscoveries: z.number().int().min(1).max(1_000_000).optional(),
				maxCapturesMb: z.number().int().min(1).max(100_000).optional(),
			})
			.strict()
			.optional(),
		ws: z
			.object({
				maxMessagesPerSecond: z.number().int().min(1).max(100).optional(),
				spectrumHz: z.number().min(0.5).max(25).optional(),
				spectrumBins: z.number().int().min(128).max(2048).optional(),
			})
			.strict()
			.optional(),
	})
	.strict()

const JobsFileSchema = z.object({
	version: z.literal(FILE_VERSION),
	jobs: z.array(PersistedJobSchema),
	leases: z.array(PersistedLeaseSchema).optional(),
})
const SettingsFileSchema = z.object({
	version: z.literal(FILE_VERSION),
	settings: RuntimeSettingsOverridesSchema,
})
const ConsolidationPlanFileSchema = z
	.object({
		version: z.literal(FILE_VERSION),
		createdAt: z.string(),
		groups: z
			.array(
				z
					.object({
						survivor: z.string().min(1),
						members: z
							.array(z.string().min(1))
							.max(DQ_CONSOLIDATE_GROUP_MAX - 1),
					})
					.strict(),
			)
			.max(CONSOLIDATION_PLAN_MAX_GROUPS),
	})
	.strict()

/** WG15 DQ 7.6: the persisted consolidation plan (group order is the apply order). */
export interface ConsolidationPlanFile {
	createdAt: string
	groups: { survivor: string; members: string[] }[]
}

const JournalLineSchema = z.object({
	seq: z.number().int().positive(),
	at: z.string(),
	op: z.enum([
		"observation",
		"evidence",
		"classification",
		"operator",
		"delete",
		"rekey",
		"evict",
	]),
	payload: StoreMutationSchema,
})

// ── helpers ──────────────────────────────────────────────────────────────

function errorCode(err: unknown): string | undefined {
	if (err !== null && typeof err === "object" && "code" in err) {
		const code = (err as { code: unknown }).code
		return typeof code === "string" ? code : undefined
	}
	return undefined
}

function dayStamp(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10).replaceAll("-", "")
}

/** Tmp file + fsync + rename (moved to atomic-write.ts for the snapshot worker; re-exported). */
export { atomicWrite }

type JsonRead =
	| { kind: "missing" }
	| { kind: "invalid"; reason: unknown; unreadable?: true }
	| { kind: "ok"; value: unknown }

async function readJson(file: string): Promise<JsonRead> {
	let text: string
	try {
		text = await readFile(file, "utf8")
	} catch (err) {
		if (errorCode(err) === "ENOENT") return { kind: "missing" }
		return { kind: "invalid", reason: err, unreadable: true }
	}
	try {
		return {
			kind: "ok",
			value: JSON.parse(text) as unknown,
		}
	} catch (err) {
		return { kind: "invalid", reason: err }
	}
}

function parseJournalLine(line: string): JournalEntry | null {
	let raw: unknown
	try {
		raw = JSON.parse(line)
	} catch {
		return null
	}
	const parsed = JournalLineSchema.safeParse(raw)
	return parsed.success ? parsed.data : null
}

/** Journal lines written together by one append (group commit). */
interface JournalBatch {
	/** UTC day (`YYYYMMDD`); the part file is chosen when the batch is written. */
	day: string
	lines: string[]
	bytes: number
	minSeq: number
	maxSeq: number
	written: Promise<void>
}

/**
 * A queued snapshot write; `capture` is dropped once written or superseded. A worker slot holds no
 * text (the worker built it): `worker` is its request id, null once committed or superseded.
 */
interface SnapshotSlot {
	reset?: ReturnType<SnapshotWriter["beginReset"]>
	capture: CapturedSnapshot | null
	worker: { id: number; store: SnapshotStore; recovered: boolean } | null
	lastSeq: number
	/** The newer write that superseded this one; its settlement is this one's. */
	successor: Promise<void> | null
	/** A worker failure defers its main-thread fallback while inside the main-thread rest. */
	deferWithinMainRest: boolean
}

/** What a store removes from the snapshot set without a journal entry (`mirror-removal`). */
export interface SnapshotMirrorRemoval {
	discoveries: string[]
	observations: string[]
}

/**
 * The store surface `writeSnapshotOf` uses (DiscoveryStore). Without `recordCounts` and
 * `snapshotParts` every snapshot is written on the main thread.
 */
export interface SnapshotStore {
	snapshot(): StoreSnapshot
	captureSnapshot?: (seq: number, now: number) => CapturedSnapshot
	/** O(1): what `snapshot()` would hold. */
	recordCounts?: () => MirrorCounts
	/** `snapshot()` without the records: corrections, prepared recording operations, aliases. */
	snapshotParts?: () => SnapshotParts
	on(
		event: "mirror-removal",
		listener: (removal: SnapshotMirrorRemoval) => void,
	): unknown
	off(
		event: "mirror-removal",
		listener: (removal: SnapshotMirrorRemoval) => void,
	): unknown
}

export interface SnapshotWorkerOptions {
	/** False: never start the worker (every snapshot on the main thread). Default true. */
	enabled?: boolean
	url?: URL
	factory?: SnapshotWorkerFactory
	/** Charged bytes of unacknowledged worker messages (default 16 MiB). */
	maxQueuedBytes?: number
	commitTimeoutMs?: number
	/** How long a failed worker may take to exit before its snapshot falls back anyway (10 s). */
	terminateWaitMs?: number
	heapMb?: number
}

export class ScannerPersistence {
	private readonly root: string
	private readonly log: Logger
	private readonly now: () => number
	private readonly appendFile: (path: string, data: string) => Promise<void>
	private readonly yieldTurn: YieldTurn
	private readonly loadSliceClock: () => SliceClock
	private readonly fileMaxSeq = new Map<string, number>()
	private readonly fileBytes = new Map<string, number>()
	/** Sum of `fileBytes`: the journal's size on disk as this process knows it. */
	private diskJournalBytes = 0
	/** Highest part number known per day (from load, then from writes). */
	private readonly dayPart = new Map<string, number>()
	/** The caps of the last `pruneJournal` call: a write past `maxBytes` queues another prune. */
	private journalCaps: { maxBytes: number; maxAgeDays: number } | null = null
	/** A prune queued by a write past the cap and not started yet (one at a time). */
	private capPruneQueued = false
	/**
	 * durableLastSeq when the last prune failed or left the journal over the cap, null otherwise:
	 * a write past the cap then queues another prune only once a snapshot has covered more since
	 * (no prune and no warning per write).
	 */
	private fruitlessPruneSeq: number | null = null
	/** A service may allow publication before journal pruning is enabled. */
	private readonly canPrune: () => boolean
	private readonly canPublish: () => boolean
	private readonly exclusive: boolean
	private chain: Promise<unknown> = Promise.resolve()
	/** The newest snapshot still waiting on the chain; a later one supersedes it (bounded backlog). */
	private queuedSnapshot: SnapshotSlot | null = null
	/** The journal batch at the chain's tail, still collecting lines (group commit). */
	private openBatch: JournalBatch | null = null
	/** Journal lines enqueued but not yet written or failed, and the heap charged for them (`backlog()`). */
	private queuedLines = 0
	private queuedBytes = 0
	/** Highest and lowest refused seq not yet covered by a durable snapshot; lines above `holeFrom` are not written. */
	private refusedMax: number | null = null
	private holeFrom: number | null = null
	private refusedCount = 0
	/** lastSeq of the newest snapshot queued or written (null after it failed). */
	private coverSeq: number | null = null
	private readonly maxJournalBacklogBytes: number
	/** lastSeq of the newest snapshot written; an older queued one is then skipped. */
	private writtenSeq = -1
	private readonly snapshotWorkerOptions: SnapshotWorkerOptions
	private writer: SnapshotWriter | null = null
	private attached: {
		store: SnapshotStore
		listener: (removal: SnapshotMirrorRemoval) => void
	} | null = null
	private nextSeq = 1
	private durableLastSeq = 0
	/**
	 * Snapshot cadence inputs (`snapshotCadence`), in UTF-8 bytes on disk: the last snapshot written
	 * or loaded, every journal line written (replayed ones at load included; refused, dropped and
	 * failed batches never) and that total when the last durable snapshot's write step started
	 * (every line at or below its lastSeq was written or lost by then).
	 */
	private snapshotBytes = 0
	private journalBytes = 0
	private journalBytesCovered = 0
	/** `writeStats`: bytes this process wrote (load excluded) and the wall time it started counting. */
	private writtenJournalBytes = 0
	private compactionBytes = 0
	private compactions = 0
	private readonly statsSince: number
	/** Main-thread snapshot builds so far and the last one's synchronous time (`mainSnapshotBuild`). */
	private mainBuilds = 0
	private mainBuildMs = 0
	/** `buildClock` time the rest after the last main-thread build ends (`mainSnapshotRestMs`). */
	private mainRestUntil = Number.NEGATIVE_INFINITY
	private readonly buildClock: () => number
	private loaded = false
	recovery: HistoryRecovery | null = null
	private recoveryPrepared = false
	private readonly damagedParts = new Set<string>()
	private readonly frozenParts = new Set<string>()

	/** Called only after migration, before any repair, cleanup or recording writer. */
	secureHistory(signal?: AbortSignal): Promise<StateIssue | undefined> {
		return this.preserveHistory(signal).catch((err: unknown) => {
			this.log.warn({ err }, "Could not preserve scanner recovery history")
			return "state-unreadable" as const
		})
	}

	private async preserveHistory(signal?: AbortSignal): Promise<undefined> {
		if (this.recoveryPrepared || !this.staged) return
		const { snapshot, journal, missing, floor } = this.staged
		const owns = () => !signal?.aborted && this.canPublish()
		const existing = await HistoryRecovery.read(this.root, owns)
		const top = Math.max(snapshot.lastSeq, journal.maxSeq)
		if (
			existing &&
			!journal.incomplete &&
			!snapshot.recovered &&
			!missing &&
			this.snapshotBytes &&
			(await existing.repaired(top)) &&
			keepsSurviveReplay(snapshot, journal.entries)
		) {
			await existing.release(owns)
			this.recovery = null
		} else if (
			existing ||
			journal.incomplete ||
			missing ||
			snapshot.recovered
		) {
			let through = Math.max(snapshot.lastSeq + 1, top, floor)
			for (const max of this.fileMaxSeq.values())
				through = Math.max(through, max)
			if (through >= Number.MAX_SAFE_INTEGER) throw notLoaded()
			const frozen = new Set(existing?.data.parts)
			const another =
				existing &&
				((top < existing.through && existing.through > existing.data.through) ||
					[...this.damagedParts].some(name => !frozen.has(name)) ||
					(journal.gap &&
						journal.entries.some(
							({ seq }, i, entries) =>
								seq - 1 > existing.data.through &&
								seq - 1 > (entries[i - 1]?.seq ?? snapshot.lastSeq),
						)))
			this.recovery =
				existing && !another
					? existing
					: await HistoryRecovery.create(
							this.root,
							Math.max(through, existing?.through ?? 0),
							[...this.fileBytes.keys()],
							owns,
							existing,
						)
			for (const name of this.recovery.data.parts) {
				this.frozenParts.add(name)
				// Pruning may have removed every part for this day. Never give a
				// new edit the name of a part already covered by the hold.
				this.notePart(name)
			}
			this.log.warn(
				"Scanner history is incomplete. Earlier recordings are protected until recovery.",
			)
		}
		this.recoveryPrepared = true
	}

	async acceptHistory(generation: string, store: SnapshotStore): Promise<void> {
		await this.enqueue(async () => {
			const hold = this.recovery
			if (
				!hold ||
				hold.data.generation !== generation ||
				!this.loaded ||
				!this.canPublish()
			)
				throw notLoaded()
			// Publish the accepted state while the directory still protects it.
			// A crash after release must not revive the incident from the header.
			const capture = this.buildSnapshot(store)
			delete capture.head.recovered
			await this.writeSnapshotFile(
				join(this.root, SNAPSHOT_FILE),
				capture,
				capture.head.lastSeq,
				this.journalBytes,
				undefined,
			)
			await requireSnapshot(this.root, this.durableLastSeq, this.canPublish)
			// A covered line without a readable sequence would otherwise start a new incident.
			for (const name of this.frozenParts) {
				if (!this.fileBytes.has(name)) continue
				if (
					!this.canPublish() ||
					(this.fileMaxSeq.get(name) ?? 0) > this.durableLastSeq
				)
					throw notLoaded()
				await rm(join(this.root, JOURNAL_DIR, name), { force: true })
				this.forgetFile(name)
			}
			if (this.frozenParts.size)
				await syncSnapshotDirectory(join(this.root, JOURNAL_DIR))
			await hold.release(this.canPublish)
			this.recovery = null
			this.frozenParts.clear()
		})
	}
	private authorityHealth: "healthy" | "degraded" = "degraded"
	/** The pre-migration backup check runs before the first repair or write. */
	private backupOutcome: StateBackupOutcome | null = null
	private readonly backupOptions: Pick<
		PreMigrationBackupOptions,
		"statfs" | "link" | "keepsFile"
	>
	/** A clean load is counted toward the backup's expiry once per process (noteCleanLoad). */
	private cleanLoadNoted = false
	private backupLinks: Promise<void> | null = null

	backupSettled(): Promise<void> {
		return this.backupLinks ?? Promise.resolve()
	}
	backupPending(): Promise<void> | null {
		return this.backupLinks
	}

	async prepareBackup(
		prepared?: StateBackupOutcome,
	): Promise<StateBackupOutcome> {
		if (this.backupOutcome) return this.backupOutcome
		const outcome =
			prepared ??
			(await prepareStateForStartup({
				dir: this.root,
				logger: this.log,
				now: this.now,
				...this.backupOptions,
			}))
		this.backupOutcome = outcome
		if (outcome.kind === "pending" && outcome.completion) {
			this.backupLinks = outcome.completion.then(done => {
				this.backupOutcome = done
				this.backupLinks = null
			})
		}
		return outcome
	}
	/** Outcome of the pre-migration backup check (null before the first load). */
	preMigrationBackup(): StateBackupOutcome | null {
		return this.backupOutcome
	}

	/** S1 can load fallback state; Task42 must require complete restored authority. */
	recoveryHealth(): "healthy" | "degraded" {
		return this.authorityHealth
	}

	/**
	 * `appendFile` is injectable for the short-write test; default `fs/promises.appendFile`.
	 * `maxJournalBacklogBytes`: charged journal backlog heap past which appends are refused (default 32 MiB).
	 */
	constructor(opts: {
		dir: string
		logger: Logger
		now: () => number
		appendFile?: (path: string, data: string) => Promise<void>
		maxJournalBacklogBytes?: number
		/**
		 * Ownership guard for snapshot publication and journal pruning. Rechecked immediately
		 * before rename and when a queued prune runs. A lost lock protects the next owner's state.
		 * Always true by default.
		 */
		canPrune?: () => boolean
		/** Explicit ownership check if journal pruning also waits for service readiness. */
		canPublish?: () => boolean
		/** Only the process with the private state lock can sweep abandoned staging files. */
		exclusive?: boolean
		snapshotWorker?: SnapshotWorkerOptions
		/** Awaited between validation slices of the snapshot; a setImmediate turn by default. */
		yieldTurn?: YieldTurn
		/** Deadline slicing of the journal read; `deadlineSliceClock()` (8 ms) by default. */
		loadSliceClock?: () => SliceClock
		/**
		 * Monotonic ms timing main-thread snapshot builds and the rest after them;
		 * `performance.now` by default.
		 */
		buildClock?: () => number
		/**
		 * The pre-migration backup (state-backup.ts): `keepsFile`, the recording keep store outside
		 * this directory, is copied into the backup; `statfs` and `link` are test seams.
		 */
		backup?: Pick<PreMigrationBackupOptions, "statfs" | "link" | "keepsFile">
	}) {
		this.backupOptions = opts.backup ?? {}
		this.yieldTurn = () => {
			this.progress()
			return (opts.yieldTurn ?? yieldToEventLoop)()
		}
		this.loadSliceClock = opts.loadSliceClock ?? (() => deadlineSliceClock())
		this.buildClock = opts.buildClock ?? (() => performance.now())
		this.snapshotWorkerOptions = opts.snapshotWorker ?? {}
		this.maxJournalBacklogBytes =
			opts.maxJournalBacklogBytes ?? DEFAULT_MAX_JOURNAL_BACKLOG_BYTES
		this.root = resolve(opts.dir)
		this.log = createComponentLogger(opts.logger, "ScannerPersistence")
		this.now = opts.now
		this.statsSince = opts.now()
		this.appendFile =
			opts.appendFile ?? ((path, data) => appendFile(path, data))
		this.canPrune = opts.canPrune ?? (() => true)
		this.canPublish = opts.canPublish ?? this.canPrune
		this.exclusive = opts.exclusive === true
	}

	private staged?: Awaited<ReturnType<ScannerPersistence["readHistory"]>>
	private salvage: { snapshot: StoreSnapshot; entries: JournalEntry[] } | null =
		null
	private readonly repairs: (() => Promise<unknown>)[] = []
	private progress: () => void = () => {}

	/** Read once before any backup, sweep or repair, then hand the result to load. */
	checkHistory(signal?: AbortSignal): Promise<StateIssue | undefined> {
		return boundedRead<StateIssue | undefined>(async progress => {
			this.progress = progress
			try {
				delete this.staged
				this.recoveryPrepared = false
				this.frozenParts.clear()
				this.damagedParts.clear()
				this.salvage = null
				const history = await this.readHistory()
				if (history.invalid) {
					this.authorityHealth = "degraded"
					this.salvage = {
						snapshot: history.snapshot,
						entries: history.journal.entries,
					}
					return "state-unreadable"
				}
				// A crash after rename may have left this name unsynced. Don't prune against
				// the visible generation until it is durable, even after a restart.
				if (this.snapshotBytes) await syncSnapshotDirectory(this.root)
				this.staged = history
				return undefined
			} catch (err) {
				this.authorityHealth = "degraded"
				this.log.warn({ err }, "Cannot read scanner history")
				return "state-unreadable"
			}
		}, signal)
	}

	async load(prepared?: StateBackupOutcome): Promise<LoadedState> {
		if (!this.staged && (await this.checkHistory()))
			throw new WaveKitError("History unavailable", "SCANNER_PERSIST_FAILED")
		const backup = await this.prepareBackup(prepared)
		if (backup.kind === "pending" || backup.kind === "skipped")
			throw new WaveKitError(
				"Scanner state backup unavailable",
				"SCANNER_PERSIST_FAILED",
			)
		let loaded: LoadedState
		try {
			await this.preserveHistory()
			loaded = await this.loadState()
		} catch (err) {
			this.authorityHealth = "degraded"
			this.loaded = false
			throw err
		}
		if (
			!this.recovery &&
			this.authorityHealth === "healthy" &&
			!this.cleanLoadNoted
		) {
			this.cleanLoadNoted = true
			if (this.exclusive && (this.snapshotBytes || this.journalBytes))
				await this.removeSnapshotTemps()
			await noteCleanLoad({
				dir: this.root,
				logger: this.log,
				now: this.now,
				afterExpiry: remaining => {
					if (backup.kind === "taken") this.backupOutcome = remaining
					else if (remaining.unverified) backup.unverified = true
					else delete backup.unverified
				},
			})
		}
		return loaded
	}

	private async removeSnapshotTemps(): Promise<void> {
		if (!this.canPublish()) return
		const entries = await readdir(this.root, { withFileTypes: true }).catch(
			(err: unknown) => {
				this.log.warn({ err }, "Cannot list abandoned scanner snapshots")
				return []
			},
		)
		for (const entry of entries) {
			if (!entry.isFile() || !SNAPSHOT_TEMP_NAME.test(entry.name)) continue
			if (!this.canPublish()) return
			await unlink(join(this.root, entry.name)).catch((err: unknown) =>
				this.log.warn({ err }, "Cannot remove abandoned scanner snapshot"),
			)
		}
	}

	/** Independent reads without backup, repair, set-aside or admission to the writer. */
	async readOnlyConfig() {
		const jobs = await readJson(join(this.root, JOBS_FILE))
		const settings = await readJson(join(this.root, SETTINGS_FILE))
		return {
			jobs:
				jobs.kind === "missing"
					? []
					: jobs.kind === "ok"
						? JobsFileSchema.safeParse(jobs.value).data?.jobs
						: undefined,
			settings:
				settings.kind === "missing"
					? {}
					: settings.kind === "ok"
						? SettingsFileSchema.safeParse(settings.value).data?.settings
						: undefined,
		}
	}

	/** Never retry a stalled history read. Only a fully read journal can be shown as salvage. */
	takeSalvage() {
		const data = this.salvage
		this.salvage = null
		return data
	}

	async readOnlyDiscoveries(signal?: AbortSignal) {
		const history =
			this.staged ??
			(await boundedRead(progress => {
				this.progress = progress
				return this.readHistory(true)
			}, signal))
		delete this.staged
		return history !== "state-unreadable" && this.recoveryHealth() === "healthy"
			? { snapshot: history.snapshot, entries: history.journal.entries }
			: null
	}

	private async readHistory(readOnly = false) {
		this.repairs.length = 0
		this.authorityHealth = "healthy"
		this.loaded = false
		this.fileMaxSeq.clear()
		this.fileBytes.clear()
		this.diskJournalBytes = 0
		this.dayPart.clear()
		this.fruitlessPruneSeq = null
		this.snapshotBytes = 0
		this.journalBytes = 0
		this.journalBytesCovered = 0
		const snapshot = await this.readSnapshot()
		const damaged = this.recoveryHealth() === "degraded"
		const journal = await this.readJournal(
			snapshot.lastSeq,
			readOnly || damaged,
		)
		const invalid =
			damaged ||
			Math.max(snapshot.lastSeq, journal.maxSeq) >= Number.MAX_SAFE_INTEGER
		const floor = await prunedThrough(this.root)
		const missing =
			(!this.snapshotBytes && (await hasDiscoveryFiles(this.root))) ||
			Math.max(snapshot.lastSeq, journal.maxSeq) < floor
		return { snapshot, journal, invalid, missing, floor }
	}

	private async loadState(): Promise<LoadedState> {
		const { snapshot, journal } = this.staged!
		delete this.staged
		for (const repair of this.repairs) await repair()
		this.repairs.length = 0
		if (this.recovery) this.authorityHealth = "healthy"
		this.validateRecordingReplay(
			snapshot.recordingOperations ?? [],
			journal.entries,
		)
		const { jobs, leases } = await this.readJobs()
		const settings = await this.readSettings()
		const engines = await this.readEngines()
		this.durableLastSeq = snapshot.lastSeq
		this.nextSeq =
			Math.max(snapshot.lastSeq, journal.maxSeq, this.recovery?.through ?? 0) +
			1
		this.loaded = true
		this.log.info(
			{
				dir: this.root,
				discoveries: snapshot.discoveries.length,
				lastSeq: snapshot.lastSeq,
				replay: journal.entries.length,
				dropped: journal.dropped,
				...(journal.gap ? { journalGap: journal.gap } : {}),
			},
			"Loaded scanner state",
		)
		return {
			discoveries: snapshot.discoveries,
			observations: snapshot.observations,
			corrections: snapshot.corrections,
			lastSeq: snapshot.lastSeq,
			entries: journal.entries,
			jobs,
			leases,
			settings,
			engines,
			droppedLines: journal.dropped,
			recordingOperations: snapshot.recordingOperations ?? [],
			...(snapshot.aliases ? { aliases: snapshot.aliases } : {}),
			...(snapshot.heldRecordings
				? { heldRecordings: snapshot.heldRecordings }
				: {}),
			...(snapshot.heldOverflow ? { heldOverflow: snapshot.heldOverflow } : {}),
			recoveryHealth: journal.incomplete ? "degraded" : this.authorityHealth,
			...(journal.gap ? { journalGap: journal.gap } : {}),
		}
	}

	/**
	 * Jobs, runtime settings and engine state alone, independent of the snapshot and the journal:
	 * ScannerService's fallback when load() rejects. The readers never throw.
	 * Never marks the state loaded, so journal and snapshot writes stay refused.
	 */
	async loadConfig(): Promise<
		Pick<LoadedState, "jobs" | "leases" | "settings" | "engines">
	> {
		const { jobs, leases } = await this.readJobs()
		const settings = await this.readSettings()
		const engines = await this.readEngines()
		return { jobs, leases, settings, engines }
	}

	/** Assignment is synchronous, so the service can close admission before the next edit. */
	get journalExhausted(): boolean {
		return !Number.isSafeInteger(this.nextSeq)
	}

	/**
	 * Group commit: lines appended while the chain is busy join one batch, written by a single
	 * append when its turn comes, so a slow disk or a busy event loop cannot queue one chain step
	 * per line. Fail closed past `maxJournalBacklogBytes`: the append is refused instead of growing
	 * the heap without bound. A refused seq is a hole replay must never step over, so from then on
	 * no later line is written, and appends stay refused, until a snapshot covering every refused
	 * seq is queued (later lines then follow it) and written. `reserved` appends (recording
	 * operations, at most 16 at a time) skip the byte cap but not the hole rule.
	 */
	append(
		entry: Omit<JournalEntry, "seq">,
		opts: { reserved?: boolean } = {},
	): Promise<number> {
		if (!this.loaded) return Promise.reject(notLoaded())
		if (this.journalExhausted) {
			this.loaded = false
			return Promise.reject(
				new WaveKitError(
					"Scanner journal sequence exhausted",
					"SCANNER_PERSIST_FAILED",
				),
			)
		}
		const seq = this.nextSeq++
		const line = `${JSON.stringify({ seq, at: entry.at, op: entry.op, payload: entry.payload })}\n`
		// Every seq, refused ones too: the mirror follows the store, not the disk.
		this.writer?.feed(line)
		// The writer never emits what its reader rejects: a payload past the held-recording bounds
		// (a cheap length check) is refused like a full backlog, and a snapshot covers it.
		if (!heldPayloadWithinBounds(entry.payload)) return this.refuse(seq)
		const cost = line.length * 2 + APPEND_OVERHEAD_BYTES
		const overCap =
			opts.reserved !== true &&
			this.queuedBytes + cost > this.maxJournalBacklogBytes
		const uncovered =
			this.refusedMax !== null &&
			(this.coverSeq === null || this.coverSeq < this.refusedMax)
		// Failed deletions or a failed snapshot must never grow a recovery journal indefinitely.
		if (
			this.recovery &&
			this.diskJournalBytes >=
				Math.max(128 * 1024 ** 2, 2 * (this.journalCaps?.maxBytes ?? 0))
		)
			return this.refuse(seq)
		if (overCap || uncovered) return this.refuse(seq)
		const day = dayStamp(this.now())
		let batch = this.openBatch
		if (batch === null || batch.day !== day) {
			const fresh: JournalBatch = {
				day,
				lines: [],
				bytes: 0,
				minSeq: seq,
				maxSeq: seq,
				written: Promise.resolve(),
			}
			fresh.written = this.enqueue(() => this.writeBatch(fresh))
			// After enqueue, which closes any earlier batch: only the chain's tail collects lines.
			this.openBatch = fresh
			batch = fresh
		}
		batch.lines.push(line)
		batch.bytes += cost
		batch.maxSeq = seq
		this.queuedLines += 1
		this.queuedBytes += cost
		return batch.written.then(() => seq)
	}

	private refuse(seq: number): Promise<number> {
		this.refusedMax = seq
		this.holeFrom ??= seq
		this.refusedCount += 1
		this.openBatch = null // no batch spans a hole
		if (this.refusedCount === 1)
			this.log.warn(
				{ seq, queuedBytes: this.queuedBytes },
				"Journal backlog full; refusing appends until a snapshot covers them",
			)
		return Promise.reject(
			new WaveKitError(
				"Scanner journal backlog full",
				SCANNER_JOURNAL_BACKLOG_CODE,
			),
		)
	}

	/**
	 * A durable snapshot up to `lastSeq` closes the hole it covers; `journalBytes` is the journal
	 * total when it was queued, `bytes` its size.
	 */
	private snapshotDurable(
		lastSeq: number,
		journalBytes: number,
		bytes: number,
	): void {
		this.durableLastSeq = Math.max(this.durableLastSeq, lastSeq)
		this.journalBytesCovered = Math.max(this.journalBytesCovered, journalBytes)
		this.snapshotBytes = bytes
		this.compactionBytes += bytes
		this.compactions += 1
		if (this.refusedMax === null) return
		if (lastSeq >= this.refusedMax) {
			this.log.info(
				{ refused: this.refusedCount, lastSeq },
				"Journal hole covered by a snapshot; appends accepted again",
			)
			this.refusedMax = null
			this.holeFrom = null
			this.refusedCount = 0
		} else if (this.holeFrom !== null && lastSeq >= this.holeFrom) {
			// Some refused seq above lastSeq is still uncovered; stay conservative.
			this.holeFrom = lastSeq + 1
		}
	}

	private async writeBatch(batch: JournalBatch): Promise<void> {
		if (this.openBatch === batch) this.openBatch = null
		this.queuedLines -= batch.lines.length
		if (this.holeFrom !== null && batch.minSeq > this.holeFrom) {
			// Behind an uncovered hole: never written (a later snapshot carries these mutations).
			batch.lines = []
			this.queuedBytes -= batch.bytes
			throw new WaveKitError(
				"Scanner journal backlog full",
				SCANNER_JOURNAL_BACKLOG_CODE,
			)
		}
		const text = batch.lines.join("")
		batch.lines = []
		const dir = join(this.root, JOURNAL_DIR)
		const name = this.partFor(batch.day)
		const path = name && join(dir, name)
		const knownBytes = name ? (this.fileBytes.get(name) ?? 0) : 0
		try {
			if (!name || !path)
				throw new WaveKitError(
					"Journal part numbers exhausted",
					"SCANNER_PERSIST_FAILED",
				)
			await mkdir(dir, { recursive: true })
			await this.appendFile(path, text)
		} catch (err) {
			// The whole batch is lost: a hole like a refusal, so no later line is written past it
			// until a snapshot covers it (replay must never apply later lines on a stale base).
			this.refusedMax = Math.max(this.refusedMax ?? 0, batch.maxSeq)
			this.holeFrom = Math.min(this.holeFrom ?? Infinity, batch.minSeq)
			this.openBatch = null
			if (!name || !path) throw err
			const failure = { err, file: path, seq: batch.maxSeq }
			try {
				await truncate(path, knownBytes)
				this.log.warn(
					failure,
					"Journal append failed, restored the previous length",
				)
			} catch (cutError) {
				const bytes = await stat(path).then(
					info => info.size,
					(statError: unknown) =>
						!knownBytes && errorCode(statError) === "ENOENT"
							? null
							: knownBytes + Buffer.byteLength(text),
				)
				if (bytes === null) {
					this.log.warn(
						failure,
						"Journal append failed before creating the part",
					)
				} else {
					// Never glue the next batch to an uncertain tail. Keep even a new
					// part in the pruning budget until the failed batch is covered.
					this.dayPart.set(batch.day, this.dayPart.get(batch.day)! + 1)
					this.fileMaxSeq.set(name, batch.maxSeq)
					this.setFileBytes(name, bytes)
					this.log.warn(
						{ ...failure, cutError },
						"Journal rollback failed, closing this part",
					)
				}
			}
			throw new WaveKitError(
				`Could not append to ${path}`,
				"SCANNER_PERSIST_FAILED",
				err instanceof Error ? err : undefined,
			)
		} finally {
			this.queuedBytes -= batch.bytes
		}
		this.fileMaxSeq.set(
			name,
			Math.max(this.fileMaxSeq.get(name) ?? 0, batch.maxSeq),
		)
		const written = Buffer.byteLength(text)
		this.setFileBytes(name, knownBytes + written)
		this.journalBytes += written
		this.writtenJournalBytes += written
		this.pruneIfOverCap()
	}

	private notePart(name: string): void {
		const parsed = parseJournalName(name)
		if (parsed)
			this.dayPart.set(
				parsed.day,
				Math.max(this.dayPart.get(parsed.day) ?? 0, parsed.part),
			)
	}

	/**
	 * The part of `day` the next batch goes to: the day's last part, or a new one once that holds
	 * a segment (`journalSegmentBytes` of the last prune's cap). A batch is appended whole, so a
	 * part ends at most one batch past the segment.
	 */
	private partFor(day: string): string | null {
		const part = this.dayPart.get(day) ?? 0
		if (part > JOURNAL_MAX_PART) return null
		const name = journalPartName(day, part)
		const segment = journalSegmentBytes(this.journalCaps?.maxBytes ?? null)
		if (
			(!this.frozenParts.has(name) &&
				!this.protectedParts?.has(name) &&
				(this.fileBytes.get(name) ?? 0) < segment) ||
			(part >= JOURNAL_MAX_PART && !this.frozenParts.has(name))
		) {
			this.dayPart.set(day, part)
			return name
		}
		if (part >= JOURNAL_MAX_PART) return null
		this.dayPart.set(day, part + 1)
		return journalPartName(day, part + 1)
	}

	private setFileBytes(name: string, bytes: number): void {
		this.diskJournalBytes += bytes - (this.fileBytes.get(name) ?? 0)
		this.fileBytes.set(name, bytes)
	}

	private forgetFile(name: string): void {
		this.diskJournalBytes -= this.fileBytes.get(name) ?? 0
		this.fileBytes.delete(name)
		this.fileMaxSeq.delete(name)
	}

	/**
	 * Within the day, not only at the next retention pass: a write that takes the journal past the
	 * last prune's cap queues one prune on the chain (after the writes already queued, never
	 * inside this one), so the journal stays within the cap plus one batch, plus whatever no
	 * durable snapshot covers yet (never deletable: replay needs it).
	 */
	private pruneIfOverCap(): void {
		const caps = this.journalCaps
		if (caps === null || this.capPruneQueued) return
		if (this.diskJournalBytes <= caps.maxBytes) return
		// The last prune found nothing covered (or failed): wait for a snapshot to cover more.
		if (
			this.fruitlessPruneSeq !== null &&
			this.durableLastSeq <= this.fruitlessPruneSeq
		)
			return
		if (!this.canPrune()) return
		this.capPruneQueued = true
		void this.pruneJournal(caps).catch((err: unknown) =>
			this.log.warn({ err }, "Journal prune past the size cap failed"),
		)
	}

	async writeSnapshot(s: StoreSnapshot): Promise<void> {
		if (!this.loaded) throw notLoaded()
		this.writer?.markStale()
		return this.writeMainSnapshot({ snapshot: () => s }, null, false)
	}

	/**
	 * WG11 req 3.5: the snapshot of `store`, built and written by the snapshot worker from its
	 * journal-fed mirror; the same text `writeSnapshot(store.snapshot())` writes, with the same
	 * queueing (one outstanding, a newer one supersedes a queued one, after every append up to its
	 * lastSeq). Falls back to the main thread when the worker is off, stale (first snapshot,
	 * after an overflow or a reset) or fails; the main path resets the mirror.
	 *
	 * `deferWithinMainRest` (the cadence and hole snapshots): a snapshot that would be built on the
	 * main thread, here or as the fallback of a failed worker commit, while the rest after the last
	 * main-thread build has not passed rejects with `SCANNER_SNAPSHOT_DEFERRED_CODE` instead,
	 * building and writing nothing. Every path to a main-thread build checks it, so main-thread
	 * builds never exceed 1 / (1 + MAIN_SNAPSHOT_REST_FACTOR) = 10 % of the thread, however the
	 * worker fails. Start-up and shutdown snapshots leave it unset and always write.
	 */
	async writeSnapshotOf(
		store: SnapshotStore,
		opts: { deferWithinMainRest?: boolean } = {},
	): Promise<void> {
		if (!this.loaded) return Promise.reject(notLoaded())
		const defer = opts.deferWithinMainRest === true
		const writer = this.writerFor(store)
		if (
			writer === null ||
			!writer.live() ||
			store.recordCounts === undefined ||
			store.snapshotParts === undefined
		)
			return this.writeMainSnapshot(store, writer, defer)
		const lastSeq = this.nextSeq - 1
		const head = snapshotHeadOf(store.snapshotParts(), lastSeq, this.now())
		if (this.recovery) head.recovered = true
		const id = writer.request(head, store.recordCounts())
		if (id === null) return this.writeMainSnapshot(store, writer, defer)
		return this.queueSnapshot({
			capture: null,
			worker: { id, store, recovered: !!head.recovered },
			lastSeq,
			successor: null,
			deferWithinMainRest: defer,
		})
	}

	/**
	 * What the snapshot cadence (`snapshotIntervalMs`) reads: the last snapshot's size, the journal
	 * accepted since the last durable snapshot, and whether the worker's mirror is live (the next
	 * `writeSnapshotOf` then costs the main thread ~1 ms instead of a whole-store capture).
	 */
	snapshotCadence(): {
		snapshotBytes: number
		journalBytes: number
		onWorker: boolean
	} {
		return {
			snapshotBytes: this.snapshotBytes,
			journalBytes: Math.max(0, this.journalBytes - this.journalBytesCovered),
			onWorker:
				this.attached !== null && this.writer !== null && this.writer.live(),
		}
	}

	/**
	 * Bytes this process wrote since it was constructed (`since`, wall ms), in UTF-8 bytes on disk:
	 * journal lines appended (lines replayed at load, refused, dropped or failed never count) and
	 * durable snapshots (compactions). The compaction cadence keeps the sum near
	 * J + S x max(1, J / T) a day, at most 1.5 GB + J (store/snapshot-cadence.ts).
	 */
	writeStats(): {
		journalBytes: number
		compactionBytes: number
		compactions: number
		since: number
	} {
		return {
			journalBytes: this.writtenJournalBytes,
			compactionBytes: this.compactionBytes,
			compactions: this.compactions,
			since: this.statsSince,
		}
	}

	/**
	 * Main-thread snapshot captures so far and the synchronous time of the last
	 * one, for the snapshot cadence's duty budget. Worker-built snapshots do not count.
	 */
	mainSnapshotBuild(): { count: number; ms: number } {
		return { count: this.mainBuilds, ms: this.mainBuildMs }
	}

	/**
	 * Ms (on `buildClock`) until the rest after the last main-thread build ends: 9 x that build
	 * after it ended (`mainSnapshotRestMs`), 0 once passed or before any build.
	 */
	mainSnapshotRestRemainingMs(): number {
		return Math.max(0, this.mainRestUntil - this.buildClock())
	}

	/** The snapshot worker's counters, heap and last timings (null before the first writeSnapshotOf). */
	snapshotWorkerStatus(): SnapshotWorkerStatus | null {
		return this.writer?.status() ?? null
	}

	/** Stops the snapshot worker (shutdown); later snapshots are written on the main thread. */
	async closeSnapshotWorker(): Promise<void> {
		this.detachStore()
		await this.writer?.close()
	}

	private writerFor(store: SnapshotStore): SnapshotWriter | null {
		if (this.snapshotWorkerOptions.enabled === false) return null
		if (store.recordCounts === undefined || store.snapshotParts === undefined)
			return null
		if (this.writer === null) {
			const o = this.snapshotWorkerOptions
			this.writer = new SnapshotWriter({
				logger: this.log,
				now: this.now,
				...(o.url ? { url: o.url } : {}),
				...(o.factory ? { factory: o.factory } : {}),
				...(o.maxQueuedBytes !== undefined
					? { maxQueuedBytes: o.maxQueuedBytes }
					: {}),
				...(o.commitTimeoutMs !== undefined
					? { commitTimeoutMs: o.commitTimeoutMs }
					: {}),
				...(o.terminateWaitMs !== undefined
					? { terminateWaitMs: o.terminateWaitMs }
					: {}),
				...(o.heapMb !== undefined ? { heapMb: o.heapMb } : {}),
			})
		}
		const writer = this.writer
		if (this.attached?.store !== store) {
			this.detachStore()
			const listener = (removal: SnapshotMirrorRemoval): void =>
				writer.remove(removal)
			store.on("mirror-removal", listener)
			this.attached = { store, listener }
			writer.markStale()
		}
		return writer
	}

	private detachStore(): void {
		const attached = this.attached
		if (attached === null) return
		this.attached = null
		attached.store.off("mirror-removal", attached.listener)
	}

	/** Buffer from capture and pin the file on the same chain as publication. */
	private writeMainSnapshot(
		store: Pick<SnapshotStore, "snapshot" | "captureSnapshot">,
		writer: SnapshotWriter | null,
		defer: boolean,
	): Promise<void> {
		if (defer && this.withinMainRest()) throw snapshotDeferred()
		const capture = this.buildSnapshot(store)
		return this.queueSnapshot({
			reset: writer?.beginReset(capture.head.lastSeq, captureCounts(capture)),
			capture,
			worker: null,
			lastSeq: capture.head.lastSeq,
			successor: null,
			deferWithinMainRest: false,
		})
	}

	private withinMainRest(): boolean {
		return this.buildClock() < this.mainRestUntil
	}

	private buildSnapshot(
		store: Pick<SnapshotStore, "snapshot" | "captureSnapshot">,
	): CapturedSnapshot {
		const started = this.buildClock()
		try {
			const seq = this.nextSeq - 1
			const capture =
				store.captureSnapshot?.(seq, this.now()) ??
				captureSnapshot(store.snapshot(), seq, this.now())
			if (this.recovery) capture.head.recovered = true
			return capture
		} finally {
			const ended = this.buildClock()
			this.mainBuilds += 1
			this.mainBuildMs = Math.max(0, ended - started)
			this.mainRestUntil = ended + mainSnapshotRestMs(this.mainBuildMs)
		}
	}

	private queueSnapshot(slot: SnapshotSlot): Promise<void> {
		// A slow disk must not queue one full-store capture per call (the 2 GB heap OOM): a newer
		// snapshot supersedes one that has not started, which drops its text and settles with the
		// newer write. The newest keeps its own place after every append up to its lastSeq.
		const superseded = this.queuedSnapshot
		this.queuedSnapshot = slot
		this.coverSeq = slot.lastSeq
		const own = this.enqueue(async () => {
			if (this.queuedSnapshot === slot) this.queuedSnapshot = null
			// Every batch up to slot.lastSeq ran before this step and none after it has: what the
			// journal holds now is what the snapshot covers.
			const journalBytes = this.journalBytes
			const body = slot.capture
			const worker = slot.worker
			if (body === null && worker === null) return
			slot.capture = null
			slot.worker = null
			// A main-thread fallback already wrote a newer state: nothing to add.
			if (slot.lastSeq < this.writtenSeq) return
			const file = join(this.root, SNAPSHOT_FILE)
			if (body !== null) {
				await this.writeSnapshotFile(
					file,
					body,
					slot.lastSeq,
					journalBytes,
					slot.reset,
				)
				return
			}
			if (worker === null) return
			// An intervening acceptance invalidates the worker's captured header.
			if (worker.recovered && !this.recovery)
				return this.writeFallback(file, worker.store, slot, "history-accepted")
			await this.recovery?.cover(slot.lastSeq)
			const writer = this.writer
			const result =
				writer === null
					? ({ ok: false, reason: "worker-failed" } as const)
					: await writer.commitTo(worker.id, file, this.canPublish)
			if (result.ok) {
				this.writtenSeq = Math.max(this.writtenSeq, slot.lastSeq)
				this.snapshotDurable(slot.lastSeq, journalBytes, result.bytes)
				return
			}
			if (result.reason === "io") {
				if (this.coverSeq === slot.lastSeq) this.coverSeq = null
				throw new WaveKitError(
					`Could not write ${file}`,
					"SCANNER_PERSIST_FAILED",
				)
			}
			if (slot.deferWithinMainRest && this.withinMainRest()) {
				// The fallback would be a main-thread build inside the rest: the next snapshot (the
				// mirror is stale after a worker failure, so on the main path) writes it later.
				if (this.coverSeq === slot.lastSeq) this.coverSeq = null
				throw snapshotDeferred()
			}
			await this.writeFallback(file, worker.store, slot, result.reason)
		})
		const done = own.then(() => slot.successor ?? undefined)
		if (superseded) {
			superseded.capture = null
			superseded.worker = null
			superseded.successor = done
		}
		return done
	}

	private async writeSnapshotFile(
		file: string,
		body: CapturedSnapshot,
		lastSeq: number,
		journalBytes: number,
		reset: SnapshotSlot["reset"],
	): Promise<void> {
		let bytes: number
		try {
			// A fallback can capture a later sequence than the worker requested.
			await this.recovery?.cover(lastSeq)
			if (!this.recovery) delete body.head.recovered
			// The persistence queue serializes main writes, including worker fallbacks.
			// Only reclaim our PID's name, even when there is no exclusive startup sweep.
			if (!this.canPublish())
				throw new WaveKitError(
					"Scanner history ownership lost",
					"SCANNER_PERSIST_FAILED",
				)
			const tmp = snapshotTemp(file)
			await rm(tmp, { force: true })
			bytes = await stageSnapshot(tmp, body)
			await publishSnapshot(tmp, file, this.canPublish)
		} catch (err) {
			await reset?.(null, 0)
			// Lines queued after this snapshot no longer follow a covering one.
			if (this.coverSeq === lastSeq) this.coverSeq = null
			throw new WaveKitError(
				`Could not write ${file}`,
				"SCANNER_PERSIST_FAILED",
				err instanceof Error ? err : undefined,
			)
		}
		this.writtenSeq = Math.max(this.writtenSeq, lastSeq)
		this.snapshotDurable(lastSeq, journalBytes, bytes)
		await reset?.(file, bytes)
		await this.writer?.sweepAbandoned()
	}

	/**
	 * The worker could not write this snapshot (diverged mirror, crash, timeout): the main thread
	 * writes the store's state now, at the current lastSeq (≥ the request's: later lines are still
	 * queued behind this step, and replay skips what it covers), and resets the mirror from it.
	 * Lines between the two lastSeqs are written after it and counted as uncovered journal: an
	 * overcount that only makes the next snapshot due sooner.
	 */
	private async writeFallback(
		file: string,
		store: SnapshotStore,
		slot: SnapshotSlot,
		reason: string,
	): Promise<void> {
		let capture: CapturedSnapshot
		try {
			capture = this.buildSnapshot(store)
		} catch (err) {
			if (this.coverSeq === slot.lastSeq) this.coverSeq = null
			throw err
		}
		this.writer?.noteFallback(reason)
		const seq = capture.head.lastSeq
		const reset =
			this.attached?.store === store
				? this.writer?.beginReset(seq, captureCounts(capture))
				: undefined
		this.coverSeq = Math.max(this.coverSeq ?? seq, seq)
		await this.writeSnapshotFile(file, capture, seq, this.journalBytes, reset)
	}

	/**
	 * Disk work still queued: at most one pending snapshot whatever the disk speed. `journalBytes` is
	 * the heap charged for queued journal lines (an upper bound, see `APPEND_OVERHEAD_BYTES`).
	 */
	backlog(): {
		snapshots: number
		snapshotBytes: number
		journalLines: number
		journalBytes: number
		refusedLines: number
	} {
		const queued = this.queuedSnapshot
		const capture = queued?.capture ?? null
		return {
			// A worker snapshot holds no text here (the worker holds at most one, see its status).
			snapshots: capture === null && (queued?.worker ?? null) === null ? 0 : 1,
			snapshotBytes: capture
				? headUnits(capture.head) +
					rowUnits(capture.discoveries) +
					rowUnits(capture.observations)
				: 0,
			journalLines: this.queuedLines,
			journalBytes: this.queuedBytes,
			refusedLines: this.refusedCount,
		}
	}

	private jobsBlocked = false

	jobsWritable(): boolean {
		return !this.jobsBlocked
	}

	/** `leases`: persisted leases whose job is gone (written only when there are some). */
	writeJobs(
		jobs: PersistedJob[],
		leases: PersistedLease[] = [],
	): Promise<void> {
		if (this.jobsBlocked)
			return Promise.reject(
				new WaveKitError(
					"Scanner jobs unavailable",
					"SCANNER_STATE_UNAVAILABLE",
				),
			)
		const text = JSON.stringify(
			{ version: FILE_VERSION, jobs, ...(leases.length > 0 ? { leases } : {}) },
			null,
			"\t",
		)
		return this.enqueue(() => atomicWrite(join(this.root, JOBS_FILE), text))
	}

	writeSettings(s: RuntimeSettingsOverrides): Promise<void> {
		const text = JSON.stringify(
			{ version: FILE_VERSION, settings: s },
			null,
			"\t",
		)
		const file = join(this.root, SETTINGS_FILE)
		return this.enqueue(async () => {
			// Leave the original in place until the replacement succeeds.
			if (this.retentionPaused)
				await link(file, file + ".invalid-" + this.now())
			await atomicWrite(file, text)
			if (this.retentionPaused) this.journalCaps = null
			delete this.protectedParts
		})
	}

	/**
	 * WG15 DQ 7.6: the plan file. `missing` when absent; `invalid` (logged, moved aside) when it
	 * cannot be used: the caller then neither resumes nor plans this load.
	 */
	async readConsolidationPlan(): Promise<
		| { kind: "missing" }
		| { kind: "invalid" }
		| { kind: "ok"; plan: ConsolidationPlanFile }
	> {
		const file = join(this.root, CONSOLIDATION_PLAN_FILE)
		const read = await readJson(file)
		if (read.kind === "missing") return { kind: "missing" }
		const parsed =
			read.kind === "ok"
				? ConsolidationPlanFileSchema.safeParse(read.value)
				: null
		if (parsed === null || !parsed.success) {
			const aside = await this.moveAside(file)
			this.log.warn(
				{
					file,
					movedTo: aside,
					issues: parsed?.success === false ? parsed.error.issues : undefined,
					err: read.kind === "invalid" ? read.reason : undefined,
				},
				"Scanner consolidation plan is invalid; not resumed",
			)
			return { kind: "invalid" }
		}
		return {
			kind: "ok",
			plan: { createdAt: parsed.data.createdAt, groups: parsed.data.groups },
		}
	}

	/** Atomic (tmp, fsync, rename), queued behind earlier writes. */
	writeConsolidationPlan(plan: ConsolidationPlanFile): Promise<void> {
		const text = JSON.stringify({
			version: FILE_VERSION,
			createdAt: plan.createdAt,
			groups: plan.groups,
		})
		return this.enqueue(() =>
			atomicWrite(join(this.root, CONSOLIDATION_PLAN_FILE), text),
		)
	}

	/** Removes the plan file (no error when absent). Call only after a durable snapshot. */
	removeConsolidationPlan(): Promise<void> {
		return this.enqueue(() =>
			rm(join(this.root, CONSOLIDATION_PLAN_FILE), { force: true }),
		)
	}

	writeEngine(sourceId: string, s: EngineState): Promise<void> {
		const text = JSON.stringify(s)
		return this.enqueue(() => atomicWrite(this.engineFile(sourceId), text))
	}

	writeOccupancy(sourceId: string, s: OccupancyState): Promise<void> {
		const text = JSON.stringify(s)
		return this.enqueue(() => atomicWrite(this.occupancyFile(sourceId), text))
	}

	/** One source's occupancy history; null when missing or invalid (logged). Does not need load(). */
	async loadOccupancy(sourceId: string): Promise<OccupancyState | null> {
		const file = this.occupancyFile(sourceId)
		const read = await readJson(file)
		if (read.kind === "missing") return null
		const parsed =
			read.kind === "ok" ? OccupancyStateSchema.safeParse(read.value) : null
		if (parsed === null || !parsed.success) {
			this.log.warn(
				{
					file,
					issues: parsed?.success === false ? parsed.error.issues : undefined,
					err: read.kind === "invalid" ? read.reason : undefined,
				},
				"Ignoring an invalid occupancy history file",
			)
			return null
		}
		return parsed.data
	}

	/** One source's engine state; null when missing or invalid (logged). Does not need load(). */
	loadEngine(sourceId: string): Promise<EngineState | null> {
		return this.readEngineFile(this.engineFile(sourceId))
	}

	// === Learned state per receiver ===

	/** `engine/receivers/<source>/<receiver key>` relative to the scanner state directory. */
	receiverNamespacePath(sourceId: string, receiverKey: string): string {
		return join(RECEIVERS_DIR, pathSegment(sourceId), pathSegment(receiverKey))
	}

	writeEngineIn(
		sourceId: string,
		receiverKey: string,
		s: EngineState,
	): Promise<void> {
		const text = JSON.stringify(s)
		const file = this.namespaceFile(sourceId, receiverKey, NS_ENGINE_FILE)
		return this.enqueue(() => atomicWrite(file, text))
	}

	loadEngineIn(
		sourceId: string,
		receiverKey: string,
	): Promise<EngineState | null> {
		return this.readEngineFile(
			this.namespaceFile(sourceId, receiverKey, NS_ENGINE_FILE),
		)
	}

	writeOccupancyIn(
		sourceId: string,
		receiverKey: string,
		s: OccupancyState,
	): Promise<void> {
		const text = JSON.stringify(s)
		const file = this.namespaceFile(sourceId, receiverKey, NS_OCCUPANCY_FILE)
		return this.enqueue(() => atomicWrite(file, text))
	}

	async loadOccupancyIn(
		sourceId: string,
		receiverKey: string,
	): Promise<OccupancyState | null> {
		const file = this.namespaceFile(sourceId, receiverKey, NS_OCCUPANCY_FILE)
		const read = await readJson(file)
		if (read.kind === "missing") return null
		const parsed =
			read.kind === "ok" ? OccupancyStateSchema.safeParse(read.value) : null
		if (parsed === null || !parsed.success) {
			this.log.warn({ file }, "Ignoring an invalid occupancy history file")
			return null
		}
		return parsed.data
	}

	/**
	 * Copies a source's files from before receiver namespacing (`engine/<source>.json`,
	 * `engine/occupancy/<source>.json`) into a receiver's namespace, unless it already has its
	 * own. The originals stay (an older image rolled back to still reads them); the caller records
	 * the adoption so it happens once. Serialised with the writes; resolves true when a file was
	 * copied.
	 */
	adoptLegacyInto(sourceId: string, receiverKey: string): Promise<boolean> {
		return this.enqueue(async () => {
			let copied = false
			const pairs: Array<[string, string]> = [
				[
					this.engineFile(sourceId),
					this.namespaceFile(sourceId, receiverKey, NS_ENGINE_FILE),
				],
				[
					this.occupancyFile(sourceId),
					this.namespaceFile(sourceId, receiverKey, NS_OCCUPANCY_FILE),
				],
			]
			for (const [from, to] of pairs) {
				const legacy = await readJson(from)
				if (legacy.kind !== "ok") continue
				if ((await readJson(to)).kind !== "missing") continue
				await atomicWrite(to, JSON.stringify(legacy.value))
				copied = true
			}
			return copied
		})
	}

	/**
	 * Modification times (ms) of a receiver namespace's engine and occupancy files, or of the files
	 * from before namespacing (`receiverKey` null); null for a file that cannot be stat'ed.
	 */
	async learnedFileTimes(
		sourceId: string,
		receiverKey: string | null,
	): Promise<{ engine: number | null; occupancy: number | null }> {
		// Only a missing file reads as absent; any other error rejects, so a caller can take the
		// safe answer (an unreadable legacy file still counts as present).
		const mtime = (file: string) =>
			stat(file).then(
				st => st.mtimeMs,
				(err: unknown) => {
					if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT")
						return null
					throw err
				},
			)
		return receiverKey === null
			? {
					engine: await mtime(this.engineFile(sourceId)),
					occupancy: await mtime(this.occupancyFile(sourceId)),
				}
			: {
					engine: await mtime(
						this.namespaceFile(sourceId, receiverKey, NS_ENGINE_FILE),
					),
					occupancy: await mtime(
						this.namespaceFile(sourceId, receiverKey, NS_OCCUPANCY_FILE),
					),
				}
	}

	private namespaceFile(
		sourceId: string,
		receiverKey: string,
		name: string,
	): string {
		return join(
			this.root,
			this.receiverNamespacePath(sourceId, receiverKey),
			name,
		)
	}

	/**
	 * Deletes journal files a durable snapshot covers (every line at or below its lastSeq): first
	 * those older than `maxAgeDays`, then the oldest (by day, then part) while the journal is over
	 * `maxBytes`. A file holding any line past the snapshot is never deleted. Remembers `caps`:
	 * the part size follows `maxBytes`, and a write past it queues another prune. Deletes nothing
	 * while `canPrune` (constructor) is false, checked when the prune runs on the chain.
	 */
	pruneJournal(caps: {
		maxBytes: number
		maxAgeDays: number
	}): Promise<{ deleted: string[] }> {
		const protectedParts = this.protectedParts
		this.journalCaps = { maxBytes: caps.maxBytes, maxAgeDays: caps.maxAgeDays }
		return this.enqueue(async () => {
			this.capPruneQueued = false
			if (
				!this.loaded ||
				!this.canPrune() ||
				protectedParts !== this.protectedParts
			)
				return { deleted: [] }
			const seq = this.durableLastSeq
			try {
				const result = await this.pruneCoveredJournal(caps)
				// Still over the cap: every covered part is gone, and only a snapshot covering more
				// (durableLastSeq past `seq`) can make another deletable.
				this.fruitlessPruneSeq =
					this.diskJournalBytes > caps.maxBytes ? seq : null
				return result
			} catch (err) {
				this.fruitlessPruneSeq = seq
				throw err
			}
		})
	}

	private async pruneCoveredJournal(caps: {
		maxBytes: number
		maxAgeDays: number
	}): Promise<{ deleted: string[] }> {
		const dir = join(this.root, JOURNAL_DIR)
		const deleted: string[] = []
		const cutoff = dayStamp(this.now() - caps.maxAgeDays * DAY_MS)
		let marked = 0
		// Expired parts precede all other candidates in day order.
		for (const name of journalNamesInOrder([...this.fileMaxSeq.keys()])) {
			if (!this.canPrune()) break
			const seq = this.fileMaxSeq.get(name) ?? 0
			if (seq > this.durableLastSeq || this.protectedParts?.has(name)) continue
			if (
				parseJournalName(name)!.day >= cutoff &&
				this.diskJournalBytes <= caps.maxBytes
			)
				break
			if (seq > marked) {
				try {
					await requireSnapshot(this.root, seq, this.canPrune)
					marked = seq
				} catch (err) {
					this.log.warn(
						{ err },
						"Keeping scanner journal until the marker is durable",
					)
					break
				}
			}
			if (!this.canPrune()) break
			try {
				await rm(join(dir, name), { force: true })
				this.forgetFile(name)
				deleted.push(name)
			} catch (err) {
				this.log.warn(
					{ err, name },
					"Could not remove a covered scanner journal part",
				)
			}
		}
		if (deleted.length > 0)
			this.log.info(
				{ deleted, durableLastSeq: this.durableLastSeq },
				"Pruned scanner journal",
			)
		return { deleted }
	}

	private engineFile(sourceId: string): string {
		return join(this.root, ENGINE_DIR, `${encodeURIComponent(sourceId)}.json`)
	}

	private occupancyFile(sourceId: string): string {
		return join(
			this.root,
			OCCUPANCY_DIR,
			`${encodeURIComponent(sourceId)}.json`,
		)
	}

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		this.openBatch = null
		const next = this.chain.then(fn)
		this.chain = next.catch(() => undefined)
		return next
	}

	/** Sets an unreadable file aside so the next write cannot destroy what an operator may still recover from it. */
	private async moveAside(file: string): Promise<string> {
		const aside = `${file}.invalid-${this.now()}`
		await rename(file, aside).catch(() => undefined)
		return aside
	}

	private async readSnapshot(): Promise<
		StoreSnapshot & { lastSeq: number; recovered?: true }
	> {
		const file = join(this.root, SNAPSHOT_FILE)
		const empty = {
			discoveries: [],
			observations: [],
			corrections: [],
			lastSeq: 0,
		}
		const handle = await open(file, "r").catch((err: unknown) => {
			if (errorCode(err) === "ENOENT") return null
			throw err
		})
		if (!handle) return empty
		try {
			this.progress()
			const expected = (await handle.stat()).size
			this.progress()
			const stream = createReadStream(file, {
				fd: handle,
				highWaterMark: 256 * 1024,
			})
			const read = await readSnapshotParts(stream, {
				progress: this.progress,
				clock: deadlineSliceClock({ yieldTurn: this.yieldTurn }),
			})
			if (read.bytes !== expected)
				throw new WaveKitError("Short snapshot", "SCANNER_PERSIST_FAILED")
			this.snapshotBytes = read.bytes
			return read.data
		} catch (err) {
			if (
				!(
					err instanceof SyntaxError ||
					err instanceof z.ZodError ||
					err instanceof WaveKitError ||
					errorCode(err) === "ERR_ENCODING_INVALID_ENCODED_DATA"
				)
			)
				throw err
			this.authorityHealth = "degraded"
			this.log.warn(
				{ file, err },
				"Scanner snapshot is invalid; journal recovery is read-only",
			)
			return empty
		} finally {
			await handle.close()
		}
	}

	/**
	 * The journal tail after `lastSeq`, streamed (store/journal-reader.ts): covered lines are only
	 * byte-scanned, torn tails are cut back to the last newline, and every valid uncovered line is
	 * replayed in seq order, past missing seqs too. Missing seqs only degrade recovery: no line is
	 * withheld, so a snapshot after the replay covers exactly the lines that could be applied
	 * (`maxSeq` counts valid lines only), and runtime holes keep their own rule (`refuse`).
	 */
	private async readJournal(
		lastSeq: number,
		readOnly = false,
	): Promise<{
		entries: JournalEntry[]
		maxSeq: number
		dropped: number
		incomplete: boolean
		gap: JournalGap | null
	}> {
		const dir = join(this.root, JOURNAL_DIR)
		let names: string[]
		try {
			names = journalNamesInOrder(await readdir(dir))
		} catch (err) {
			if (errorCode(err) !== "ENOENT") throw err
			return {
				entries: [],
				maxSeq: 0,
				dropped: 0,
				incomplete: false,
				gap: null,
			}
		}
		const read = await readJournalFiles({
			dir,
			names,
			fromSeq: lastSeq,
			readOnly,
			progress: this.progress,
			truncate: async (path, bytes) => {
				this.repairs.push(() => truncate(path, bytes))
			},
			parseLine: parseJournalLine,
			slice: this.loadSliceClock(),
			log: this.log,
		})
		if (read.files.length !== names.length)
			throw new WaveKitError("Missing journal part", "SCANNER_PERSIST_FAILED")
		if (read.degraded) this.authorityHealth = "degraded"
		// With earlier media on disk, a lost final newline can hide a Keep.
		// Preserve the original before cutting the tail and reserve its sequence.
		const protectTail =
			read.files.some(file => file.tornSeq !== undefined) &&
			(await hasDiscoveryFiles(this.root))
		for (const file of read.files) {
			const torn = protectTail ? file.tornSeq : undefined
			if (file.invalid || torn !== undefined) this.damagedParts.add(file.name)
			this.fileMaxSeq.set(file.name, Math.max(file.maxSeq, torn ?? 0))
			this.setFileBytes(file.name, file.bytes)
			this.notePart(file.name)
		}
		this.journalBytes += read.uncoveredBytes
		return {
			entries: read.entries,
			maxSeq: read.maxSeq,
			dropped: read.dropped,
			incomplete: read.incomplete || protectTail,
			gap:
				read.gap === null
					? null
					: { firstMissing: read.gap.firstMissing, missing: read.gap.missing },
		}
	}

	/**
	 * Load-time folder migration: the owner each of `wanted` was last listed under in the
	 * journal's alias listings (every day file, read only). Empty without a journal.
	 */
	async aliasHistory(
		wanted: ReadonlySet<string>,
	): Promise<Map<string, string>> {
		if (wanted.size === 0) return new Map()
		const dir = join(this.root, JOURNAL_DIR)
		let names: string[]
		try {
			names = journalNamesInOrder(await readdir(dir))
		} catch {
			return new Map()
		}
		const history = await readAliasHistory({ dir, names, wanted })
		if (history.invalid > 0)
			this.log.warn(
				{ invalid: history.invalid },
				"Skipped unreadable journal alias listings",
			)
		if (history.truncated > 0)
			this.log.warn(
				{ truncated: history.truncated },
				"Journal alias listings past the history bound were skipped; their folders stay in place",
			)
		return history.owners
	}

	/** Validate aggregate prepared authority across snapshot+journal without changing S1 fallback. */
	private validateRecordingReplay(
		snapshot: PreparedRecordingMetadata[],
		entries: JournalEntry[],
	): void {
		const operations = new Map(
			snapshot.map(record => [record.operationId, record]),
		)
		for (const entry of entries) {
			const patch = (entry.payload as StoreMutation).preparedRecordingOperations
			if (patch === undefined) continue
			const next = new Map(operations)
			for (const id of patch.remove) next.delete(id)
			for (const record of patch.add) {
				const old = next.get(record.operationId)
				if (old !== undefined && !samePreparedRecording(old, record)) {
					this.authorityHealth = "degraded"
					return
				}
				next.set(record.operationId, record)
			}
			if (next.size > MAX_STORED_OPERATIONS) {
				this.authorityHealth = "degraded"
				return
			}
			operations.clear()
			for (const [id, record] of next) operations.set(id, record)
		}
	}

	private async readJobs(): Promise<{
		jobs: PersistedJob[]
		leases: PersistedLease[]
	}> {
		const file = join(this.root, JOBS_FILE)
		this.jobsBlocked = true
		const read = await readJson(file)
		if (read.kind === "missing") {
			this.jobsBlocked = false
			return { jobs: [], leases: [] }
		}
		const parsed =
			read.kind === "ok" ? JobsFileSchema.safeParse(read.value) : null
		if (!parsed?.success) {
			// A read error says nothing about validity. Only set aside known bad
			// contents, and never replace a rescue copy after a clock rollback.
			const aside = `${file}.invalid-${this.now()}`
			try {
				if (read.kind === "invalid" && read.unreadable) throw read.reason
				await link(file, aside)
				await unlink(file)
				this.jobsBlocked = false
				this.log.warn(
					{ file, movedTo: aside },
					"Set aside invalid scanner jobs",
				)
			} catch (err) {
				this.log.warn({ file, err }, "Scanner jobs unavailable until restart")
			}
			return { jobs: [], leases: [] }
		}
		this.jobsBlocked = false
		return {
			jobs: parsed.data.jobs as PersistedJob[],
			leases: (parsed.data.leases ?? []) as PersistedLease[],
		}
	}

	// Existing journal parts are history. New parts can still rotate under the
	// configured budget once a snapshot covers them, even during a long outage.
	private protectedParts?: Set<string>

	get retentionPaused(): boolean {
		return this.protectedParts !== undefined
	}

	private async readSettings(): Promise<RuntimeSettingsOverrides> {
		const file = join(this.root, SETTINGS_FILE)
		const read = await readJson(file)
		if (read.kind === "missing") return {}
		const parsed =
			read.kind === "ok" ? SettingsFileSchema.safeParse(read.value) : null
		if (parsed === null || !parsed.success) {
			this.protectedParts = new Set(this.fileBytes.keys())
			this.log.warn(
				{ file },
				"Cannot read scanner settings. Retention paused until recovery or a new storage save.",
			)
			return {}
		}
		return parsed.data.settings as RuntimeSettingsOverrides
	}

	private async readEngines(): Promise<Record<string, EngineState>> {
		const dir = join(this.root, ENGINE_DIR)
		let names: string[]
		try {
			names = (await readdir(dir)).filter(n => n.endsWith(".json"))
		} catch (err) {
			if (errorCode(err) !== "ENOENT")
				this.log.warn({ err, dir }, "Scanner engine directory unreadable")
			return {}
		}
		const found: [string, EngineState][] = []
		for (const name of names) {
			let sourceId: string
			try {
				sourceId = decodeURIComponent(name.slice(0, -".json".length))
			} catch {
				this.log.warn(
					{ file: join(dir, name) },
					"Ignoring an engine state file with an undecodable name",
				)
				continue
			}
			const state = await this.readEngineFile(join(dir, name))
			if (state !== null) found.push([sourceId, state])
		}
		// fromEntries defines own properties, so a source id such as "__proto__" stays a plain key
		return Object.fromEntries(found)
	}

	/** One engine state file: null when missing, unreadable or invalid (logged unless missing). */
	private async readEngineFile(file: string): Promise<EngineState | null> {
		const read = await readJson(file)
		if (read.kind === "missing") return null
		const parsed =
			read.kind === "ok" ? EngineStateSchema.safeParse(read.value) : null
		if (parsed === null || !parsed.success) {
			this.log.warn(
				{
					file,
					issues: parsed?.success === false ? parsed.error.issues : undefined,
					err: read.kind === "invalid" ? read.reason : undefined,
				},
				"Ignoring an invalid engine state file",
			)
			return null
		}
		return parsed.data as EngineState
	}
}

function captureCounts(c: CapturedSnapshot): MirrorCounts {
	return {
		discoveries: c.discoveries.length,
		observations: c.observations.length,
	}
}

function snapshotDeferred(): WaveKitError {
	return new WaveKitError(
		"Snapshot deferred: the main thread is resting after its last snapshot build",
		SCANNER_SNAPSHOT_DEFERRED_CODE,
	)
}

// A later edit is a whole discovery, possibly based on a missing Keep.
// Never let replay silently turn a repaired Keep into permission to delete.
function keepsSurviveReplay(snapshot: StoreSnapshot, entries: JournalEntry[]) {
	const kept = new Set(
		snapshot.discoveries.filter(d => d.operator?.keep).map(d => d.id),
	)
	for (const entry of entries) {
		const change = entry.payload as StoreMutation
		for (const d of change.discoveries) {
			if (d.operator?.keep) kept.add(d.id)
			else if (kept.has(d.id)) return false
		}
		if (change.deleted.some(id => kept.has(id))) return false
	}
	return true
}

function notLoaded(): WaveKitError {
	return new WaveKitError(
		"Scanner persistence used before load()",
		"SCANNER_PERSISTENCE_NOT_LOADED",
	)
}
