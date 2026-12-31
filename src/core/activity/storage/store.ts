import { chmodSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import type {
	ActivityLinkEvent,
	ActivityLinkOp,
	ActivityRecordingLink,
	ActivityRetentionStats,
	ActivityStoreHandle,
	ActivityStoreStats,
	AdmitResult,
	AnalogTransmissionAdmission,
	RecordingChangeAdmission,
	StoreIdentity,
} from "./contract.js"
import {
	ActivityOpenTimeoutError,
	ActivitySchemaMismatchError,
	ActivityStoreLockedError,
	ActivityUnavailableError,
	ActivityWriteTimeoutError,
	errnoCode,
} from "./errors.js"
import { ActivityIngress } from "./ingress.js"
import { ACTIVITY_LINK_OPS_MAX, ACTIVITY_LINKS_MAX } from "./links.js"
import type { ActivityLimits } from "./limits.js"
import { resolveActivityLimits } from "./limits.js"
import type { ActivityLock } from "./lock.js"
import { acquireActivityLock, restrictPrivate } from "./lock.js"
import type { ActivityProbeResult } from "./probe.js"
import { openSqliteFile, probeActivityRuntime } from "./probe.js"
import type { BuiltActivityRow } from "./row.js"
import type { CoalescePresenter } from "./coalesce.js"
import type { DecodeEnvelope } from "../types.js"
import type { Logger } from "../../../utils/logger.js"
import { isActivityWorkerResponse } from "./writer-protocol.js"
import type { ActivityWorkerResponse } from "./writer-protocol.js"
import type {
	ActivitySession,
	ActivityWorkerSnapshot,
	WriterWorkResult,
} from "./writer-session.js"
import { createActivitySession } from "./writer-session.js"

export interface OpenActivityStoreOptions {
	stateDir: string
	logger: Logger
	limits?: Partial<ActivityLimits>
	now?: () => number
	/** Production bundle resolves this next to dist/index.js. */
	workerUrl?: URL
	/** `inline` runs SQLite on the caller thread. Tests use it. */
	execution?: "thread" | "inline"
	/** Replaces the capability probe. A failure writes no state file. */
	probe?: () => Promise<ActivityProbeResult>
	/** Test seam: the next N write batches fail before SQLite is touched. */
	failNextWrites?: number
	/** Test seam: the next N write batches throw before SQLite is touched. */
	throwNextWrites?: number
	/** Test seam: the worker waits this long before applying a write. */
	writeDelayMs?: number
	/** Test seam: the worker waits this long after taking the lock, before opening. */
	openDelayMs?: number
	/** Test seam: the worker's deferred seed task throws. */
	seedThrows?: boolean
	/** Open budget; ACTIVITY_OPEN_TIMEOUT_MS by default. */
	openTimeoutMs?: number
	/** Acknowledgement budget for a write. Distinct from openTimeoutMs. */
	writeTimeoutMs?: number
	/**
	 * Test seam (inline only): the store writes the session through this async writer, as it
	 * does through the worker, so a test controls when each write settles and when it is gone.
	 */
	inlineWriter?: (session: ActivitySession) => ActivityWriter
}

/** The writer calls the store makes on its thread; ActivityWriterClient in production. */
export interface ActivityWriter {
	onGone(listener: () => void): void
	onSeeded(listener: (snapshot: ActivityWorkerSnapshot) => void): void
	onIndexed(listener: (snapshot: ActivityWorkerSnapshot) => void): void
	/** Unsolicited link messages (backfill chunks, then the full set: `reset`). */
	onLinks?(listener: (message: WriterLinksMessage) => void): void
	write(
		rows: readonly BuiltActivityRow[],
		nowMs: number,
		links?: readonly ActivityLinkOp[],
	): Promise<WriterWorkResult>
	checkpoint(reason: "threshold" | "close"): Promise<ActivityWorkerSnapshot>
	close(): Promise<void>
}

/** An unsolicited `links` message of the writer (writer-protocol.ts). */
export interface WriterLinksMessage {
	reset: boolean
	events: readonly ActivityLinkEvent[]
	examined?: number
	ms?: number
	error?: string
}

interface OpenWorkerRequest {
	type: "open"
	dbPath: string
	lockPath: string
	limits: ActivityLimits
	failNextWrites: number
	throwNextWrites: number
	writeDelayMs: number
	openDelayMs?: number
	seedThrows?: boolean
}

interface WriteWorkerRequest {
	type: "write"
	rows: BuiltActivityRow[]
	nowMs: number
	links?: ActivityLinkOp[]
}

type WorkerRequestBody =
	| OpenWorkerRequest
	| WriteWorkerRequest
	| { type: "checkpoint"; reason: "threshold" | "close" }
	| { type: "close" }

/**
 * Worker entry after esbuild flattens this module into dist/index.js.
 * Main adds activity-writer-worker.ts to scripts/build-file.mjs so the
 * file lands at dist/activity-writer-worker.js.
 */
export function defaultActivityWorkerUrl(): URL {
	return new URL("./activity-writer-worker.js", import.meta.url)
}

/**
 * Open budget of the writer: worker boot, lock, SQLite open, schema check and the
 * indexed state reads (COUNT(*) on the smallest index, MIN/MAX on indexed columns).
 * The full-table retention seed runs after the reply, so the open no longer scales with
 * the store's size. Measured on a 272 MB, 120,000-row store at load average 6 to 10:
 * worker online in 50 to 330 ms, indexed reads about 10 ms warm and 200 ms cold. 5 s
 * keeps more than 10x headroom over that; a slower open is a fault the runtime retries.
 */
export const ACTIVITY_OPEN_TIMEOUT_MS = 5_000

export async function openActivityStore(
	options: OpenActivityStoreOptions,
): Promise<ActivityStoreHandle> {
	const limits = resolveActivityLimits(options.limits)
	const failNextWrites = options.failNextWrites ?? 0
	const throwNextWrites = options.throwNextWrites ?? 0
	const writeDelayMs = options.writeDelayMs ?? 0
	const openDelayMs = options.openDelayMs ?? 0
	const openTimeoutMs = options.openTimeoutMs ?? ACTIVITY_OPEN_TIMEOUT_MS
	const writeTimeoutMs = options.writeTimeoutMs ?? 30_000
	const execution = options.execution ?? "thread"
	if (
		!Number.isSafeInteger(failNextWrites) ||
		failNextWrites < 0 ||
		!Number.isSafeInteger(throwNextWrites) ||
		throwNextWrites < 0 ||
		!Number.isSafeInteger(writeDelayMs) ||
		writeDelayMs < 0 ||
		!Number.isSafeInteger(openDelayMs) ||
		openDelayMs < 0 ||
		!Number.isSafeInteger(openTimeoutMs) ||
		openTimeoutMs < 1 ||
		!Number.isSafeInteger(writeTimeoutMs) ||
		writeTimeoutMs < 1 ||
		(execution !== "thread" && execution !== "inline")
	)
		throw new ActivityUnavailableError("Invalid activity store options")
	const probe = options.probe ?? probeActivityRuntime
	const probed = await probe()
	if (!probed.ok) throw new ActivityUnavailableError(probed.reason)

	const activityDir = join(options.stateDir, "activity")
	await mkdir(activityDir, { recursive: true, mode: 0o700 })
	await restrictPrivate(activityDir, 0o700)
	const dbPath = join(activityDir, "activity.db")
	const lockPath = join(activityDir, "activity.lock.db")
	const now = options.now ?? (() => Date.now())
	if (execution === "inline") {
		const lock = await acquireActivityLock(lockPath)
		try {
			const db = await openSqliteFile(dbPath)
			let session: ActivitySession
			try {
				session = createActivitySession(
					db,
					dbPath,
					limits,
					failNextWrites,
					throwNextWrites,
					now,
				)
			} catch (error) {
				try {
					db.close()
				} catch {
					// The open error is reported below.
				}
				throw error
			}
			// Inline (tests, harnesses): the worker's post-open facets index build, on the caller.
			session.buildFacetsIndex()
			// and its recording link backfill (to the end) and link load.
			for (let step = session.backfillLinks(); !step.done; )
				step = session.backfillLinks()
			const links = session.readLinks()
			const writer = options.inlineWriter?.(session)
			const store = new ActivityStore(
				dbPath,
				options.logger,
				limits,
				now,
				lock,
				writer ? undefined : session,
				writer,
				session.snapshot(),
			)
			store.loadLinks(links)
			store.restrictFiles()
			return store
		} catch (error) {
			await lock.release()
			throw wrapOpenError(error)
		}
	}
	const client = await ActivityWriterClient.open(
		options.workerUrl ?? defaultActivityWorkerUrl(),
		dbPath,
		lockPath,
		limits,
		failNextWrites,
		throwNextWrites,
		writeDelayMs,
		openDelayMs,
		options.seedThrows === true,
		openTimeoutMs,
		writeTimeoutMs,
		options.logger,
	)
	const store = new ActivityStore(
		dbPath,
		options.logger,
		limits,
		now,
		undefined,
		undefined,
		client,
		client.ready(),
	)
	store.restrictFiles()
	return store
}

/** Exported for tests; production code reaches it only through openActivityStore. */
export class ActivityWriterClient implements ActivityWriter {
	private readySnapshot: ActivityWorkerSnapshot | undefined
	private nextId = 1
	private exited = false
	private closing = false
	private gone: (() => void) | undefined
	private seeded: ((snapshot: ActivityWorkerSnapshot) => void) | undefined
	private lastSeeded: ActivityWorkerSnapshot | undefined
	private indexed: ((snapshot: ActivityWorkerSnapshot) => void) | undefined
	private lastIndexed: ActivityWorkerSnapshot | undefined
	private linksListener: ((message: WriterLinksMessage) => void) | undefined
	/** Link messages that arrived before the listener (replayed to it in order). */
	private earlyLinks: WriterLinksMessage[] = []
	private readonly pending = new Map<
		number,
		{
			resolve: (response: ActivityWorkerResponse) => void
			reject: (error: Error) => void
			timer: ReturnType<typeof setTimeout>
		}
	>()

	private constructor(
		private readonly worker: Worker,
		private readonly timeoutMs: number,
		private readonly writeTimeoutMs: number,
		private readonly logger: Logger,
	) {
		this.worker.on("message", (raw: unknown) => {
			this.onMessage(raw)
		})
		this.worker.on("error", error => {
			this.logger.error({ err: error }, "activity writer failed")
			this.failPending(
				error instanceof Error ? error.message : "activity writer failed",
			)
		})
		this.worker.on("exit", code => {
			if (this.closing) {
				this.failPending("activity writer exited")
				return
			}
			this.failPending(`activity writer exited (${code})`)
		})
	}

	static async open(
		workerUrl: URL,
		dbPath: string,
		lockPath: string,
		limits: ActivityLimits,
		failNextWrites: number,
		throwNextWrites: number,
		writeDelayMs: number,
		openDelayMs: number,
		seedThrows: boolean,
		timeoutMs: number,
		writeTimeoutMs: number,
		logger: Logger,
	): Promise<ActivityWriterClient> {
		const worker = new Worker(workerUrl, { name: "activity-writer" })
		const client = new ActivityWriterClient(
			worker,
			timeoutMs,
			writeTimeoutMs,
			logger,
		)
		try {
			const response = await client.request(
				{
					type: "open",
					dbPath,
					lockPath,
					limits,
					failNextWrites,
					throwNextWrites,
					writeDelayMs,
					...(openDelayMs > 0 ? { openDelayMs } : {}),
					...(seedThrows ? { seedThrows } : {}),
				},
				timeoutMs,
				() => new ActivityOpenTimeoutError(),
			)
			if (response.type !== "ready")
				throw new ActivityUnavailableError(
					"activity writer did not become ready",
				)
			client.readySnapshot = response.snapshot
			return client
		} catch (error) {
			client.closing = true
			client.failPending("activity writer open failed")
			await worker.terminate()
			throw error
		}
	}

	ready(): ActivityWorkerSnapshot {
		if (!this.readySnapshot)
			throw new ActivityUnavailableError("activity writer is not ready")
		return this.readySnapshot
	}

	onGone(listener: () => void): void {
		this.gone = listener
	}

	write(
		rows: readonly BuiltActivityRow[],
		nowMs: number,
		links: readonly ActivityLinkOp[] = [],
	): Promise<WriterWorkResult> {
		return this.request(
			{
				type: "write",
				rows: [...rows],
				nowMs,
				...(links.length > 0 ? { links: [...links] } : {}),
			},
			this.writeTimeoutMs,
			() => new ActivityWriteTimeoutError(),
		).then(response => {
			if (response.type !== "wrote")
				throw new ActivityUnavailableError(
					"activity writer write was not acknowledged",
				)
			return response.result
		})
	}

	checkpoint(reason: "threshold" | "close"): Promise<ActivityWorkerSnapshot> {
		return this.request({ type: "checkpoint", reason }, this.timeoutMs).then(
			response => {
				if (response.type !== "checkpointed")
					throw new ActivityUnavailableError(
						"activity writer checkpoint was not acknowledged",
					)
				return response.snapshot
			},
		)
	}

	async close(): Promise<void> {
		this.closing = true
		try {
			if (!this.exited) {
				const response = await this.request({ type: "close" }, this.timeoutMs)
				if (response.type !== "closed")
					throw new ActivityUnavailableError("activity writer did not close")
			}
		} finally {
			await this.worker.terminate()
			this.exited = true
		}
	}

	private request(
		body: WorkerRequestBody,
		timeoutMs: number,
		timeoutError: () => Error = () =>
			new ActivityUnavailableError("activity writer timed out"),
	): Promise<ActivityWorkerResponse> {
		if (this.exited)
			return Promise.reject(
				new ActivityUnavailableError("activity writer is gone"),
			)
		const id = this.nextId
		this.nextId += 1
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				// Timers run before the poll phase that delivers worker messages: after a long
				// main-thread block the reply may already be queued. One setImmediate turn lets
				// it settle the request first; only a request still pending times out.
				setImmediate(() => {
					if (this.pending.get(id)?.timer !== timer) return
					this.pending.delete(id)
					reject(timeoutError())
				})
			}, timeoutMs)
			this.pending.set(id, { resolve, reject, timer })
			this.worker.postMessage({ ...body, id })
		})
	}

	/**
	 * Called with each unsolicited post-seed snapshot. A snapshot that arrived before the
	 * listener is replayed to it at once, so a late listener never misses the seed.
	 */
	onSeeded(listener: (snapshot: ActivityWorkerSnapshot) => void): void {
		this.seeded = listener
		if (this.lastSeeded !== undefined) listener(this.lastSeeded)
	}

	/** The last post-seed snapshot, if one arrived. */
	seededSnapshot(): ActivityWorkerSnapshot | undefined {
		return this.lastSeeded
	}

	/** Called with the snapshot after the facets index check; replayed like onSeeded. */
	onIndexed(listener: (snapshot: ActivityWorkerSnapshot) => void): void {
		this.indexed = listener
		if (this.lastIndexed !== undefined) listener(this.lastIndexed)
	}

	onLinks(listener: (message: WriterLinksMessage) => void): void {
		this.linksListener = listener
		const early = this.earlyLinks
		this.earlyLinks = []
		for (const message of early) listener(message)
	}

	private onMessage(raw: unknown): void {
		if (!isActivityWorkerResponse(raw)) return
		if (raw.type === "links") {
			const message: WriterLinksMessage = {
				reset: raw.reset,
				events: raw.events,
				...(raw.examined !== undefined ? { examined: raw.examined } : {}),
				...(raw.ms !== undefined ? { ms: raw.ms } : {}),
				...(raw.error !== undefined ? { error: raw.error } : {}),
			}
			if (this.linksListener) this.linksListener(message)
			// Bounded: the writer posts one message per backfill chunk, then the reset.
			else if (this.earlyLinks.length < 4_096) this.earlyLinks.push(message)
			return
		}
		if (raw.type === "seeded") {
			this.lastSeeded = raw.snapshot
			this.seeded?.(raw.snapshot)
			return
		}
		if (raw.type === "indexed") {
			if (raw.error !== undefined)
				this.logger.warn(
					{ built: raw.built, ms: Math.round(raw.ms), error: raw.error },
					"activity facets index build failed; facets reads stay on the row scan",
				)
			else if (raw.built)
				this.logger.info(
					{ ms: Math.round(raw.ms) },
					"activity facets index built",
				)
			this.lastIndexed = raw.snapshot
			this.indexed?.(raw.snapshot)
			return
		}
		const waiter = this.pending.get(raw.id)
		if (!waiter) return
		clearTimeout(waiter.timer)
		this.pending.delete(raw.id)
		if (raw.type === "error") waiter.reject(errorFromResponse(raw))
		else waiter.resolve(raw)
	}

	private failPending(message: string): void {
		if (!this.exited) {
			this.exited = true
			this.gone?.()
		}
		for (const waiter of this.pending.values()) {
			clearTimeout(waiter.timer)
			waiter.reject(new ActivityUnavailableError(message))
		}
		this.pending.clear()
	}
}

class ActivityStore implements ActivityStoreHandle {
	readonly dbPath: string
	private readonly ingress: ActivityIngress
	private readonly listeners = new Set<(identity: StoreIdentity) => void>()
	private identityCache: StoreIdentity
	private cursorKeyHex: string
	private dbBytes: number
	private walBytes: number
	private rowCount: number
	private oldestReceivedAt: string | null
	private retention: ActivityRetentionStats | undefined
	private committed = 0
	private duplicates = 0
	private flushing = false
	private needsFlush = false
	private writerState: "running" | "stopped" = "running"
	private stopped = false
	private draining = false
	private batchTimer: ReturnType<typeof setTimeout> | undefined
	private pauseTimer: ReturnType<typeof setTimeout> | undefined
	private gapTimer: ReturnType<typeof setTimeout> | undefined
	private coalesceTimer: ReturnType<typeof setTimeout> | undefined
	private flight: Promise<void> | undefined
	private closing: Promise<void> | undefined
	/** Link changes waiting for the next write (at most ACTIVITY_LINK_OPS_MAX). */
	private linkOps: ActivityLinkOp[] = []
	/** Link changes in the write in flight (queued again in front when it fails). */
	private linkOpsInFlight: ActivityLinkOp[] = []
	private linkOpsDropped = 0
	/** Recording key → its newest linked row, at most ACTIVITY_LINKS_MAX (oldest seq out). */
	private readonly links = new Map<
		string,
		{
			eventId: string
			seq: bigint
			refused: boolean
			measurements: ActivityLinkEvent["measurements"]
		}
	>()
	/** Smallest seq in `links` (a prune past it drops entries). */
	private linksMinSeq: bigint | null = null
	private readonly linkListeners = new Set<
		(events: readonly ActivityLinkEvent[]) => void
	>()
	private backfillExamined = 0
	private backfillLinked = 0
	private backfillChunks = 0
	private backfillMaxChunkMs = 0

	constructor(
		dbPath: string,
		private readonly logger: Logger,
		private readonly limits: ActivityLimits,
		private readonly now: () => number,
		private readonly lock: ActivityLock | undefined,
		private readonly inline: ActivitySession | undefined,
		private readonly threaded: ActivityWriter | undefined,
		snapshot: ActivityWorkerSnapshot,
	) {
		this.dbPath = dbPath
		this.ingress = new ActivityIngress(limits, now, logger)
		this.identityCache = snapshot.identity
		this.cursorKeyHex = snapshot.cursorKeyHex
		this.dbBytes = snapshot.dbBytes
		this.walBytes = snapshot.walBytes
		this.rowCount = snapshot.rows
		this.oldestReceivedAt = snapshot.oldestReceivedAt
		this.retention = retentionOf(snapshot)
		this.ingress.paused = snapshot.paused
		this.threaded?.onGone(() => {
			this.onWriterGone()
		})
		// The deferred seed changes only the retention counters (and `effective` on failure).
		this.threaded?.onSeeded(seeded => {
			this.retention = retentionOf(seeded) ?? this.retention
		})
		// The facets index build grows the file and the WAL: adopt the figures after it now,
		// not at the next write. Replies arrive in worker order, so this is never stale.
		this.threaded?.onIndexed(indexed => {
			if (this.stopped) return
			this.adopt(indexed)
			// An armed pause timer stays: its retry flushes the held rows once unpaused.
			if (this.ingress.paused) this.armPause()
		})
		this.threaded?.onLinks?.(message => {
			this.onWriterLinks(message)
		})
	}

	/** The writer's full link set (open, inline execution): replaces the index. */
	loadLinks(events: readonly ActivityLinkEvent[]): void {
		this.onWriterLinks({ reset: true, events })
	}

	private onWriterLinks(message: WriterLinksMessage): void {
		if (message.error !== undefined)
			this.logger.warn(
				{ err: message.error },
				"activity recording link backfill failed; it resumes on the next open",
			)
		if (message.examined !== undefined) {
			this.backfillExamined += message.examined
			this.backfillLinked += message.events.length
			this.backfillChunks += 1
			this.backfillMaxChunkMs = Math.max(
				this.backfillMaxChunkMs,
				message.ms ?? 0,
			)
		}
		if (message.reset) {
			this.links.clear()
			this.linksMinSeq = null
			if (this.backfillExamined > 0)
				this.logger.info(
					{
						examined: this.backfillExamined,
						linked: this.backfillLinked,
						chunks: this.backfillChunks,
						maxChunkMs: Math.round(this.backfillMaxChunkMs),
					},
					"activity recording links backfilled",
				)
		}
		this.applyLinkEvents(message.events)
	}

	private applyLinkEvents(events: readonly ActivityLinkEvent[]): void {
		if (events.length === 0) return
		for (const event of events) {
			let seq: bigint
			try {
				seq = BigInt(event.seq)
			} catch {
				continue
			}
			const known = this.links.get(event.recordingId)
			if (event.linked) {
				if (known !== undefined && known.seq > seq) continue
				this.links.delete(event.recordingId)
				this.links.set(event.recordingId, {
					eventId: event.eventId,
					seq,
					refused: event.refused === true,
					measurements: event.measurements,
				})
				if (this.linksMinSeq === null || seq < this.linksMinSeq)
					this.linksMinSeq = seq
			} else if (event.eventId === "" || known?.eventId === event.eventId) {
				this.links.delete(event.recordingId)
			}
		}
		const forgotten = this.boundLinks()
		this.notifyLinks(forgotten.length > 0 ? [...events, ...forgotten] : events)
	}

	/** Link listeners hear every change of the index, the links it forgets on its own included. */
	private notifyLinks(events: readonly ActivityLinkEvent[]): void {
		if (events.length === 0) return
		for (const listener of [...this.linkListeners]) {
			try {
				listener(events)
			} catch (error) {
				this.logger.error({ err: error }, "activity link listener failed")
			}
		}
	}

	/** The unlink event of a link the index forgot without a writer change (bound, prune). */
	private static forgottenLink(
		recordingId: string,
		entry: { eventId: string; seq: bigint },
	): ActivityLinkEvent {
		return {
			recordingId,
			eventId: entry.eventId,
			seq: entry.seq.toString(10),
			linked: false,
		}
	}

	/**
	 * Past ACTIVITY_LINKS_MAX, the links of the oldest rows are forgotten (5 % at once). Returns
	 * their unlink events (at most 5 % of ACTIVITY_LINKS_MAX plus the overflow), so the listeners
	 * (the recordings catalogue's revision) hear the links that went.
	 */
	private boundLinks(): ActivityLinkEvent[] {
		if (this.links.size <= ACTIVITY_LINKS_MAX) return []
		const keep = Math.floor(ACTIVITY_LINKS_MAX * 0.95)
		const sorted = [...this.links].sort((a, b) =>
			a[1].seq > b[1].seq ? -1 : a[1].seq < b[1].seq ? 1 : 0,
		)
		this.links.clear()
		for (const [key, entry] of sorted.slice(0, keep)) this.links.set(key, entry)
		this.linksMinSeq = sorted[keep - 1]?.[1].seq ?? null
		return sorted
			.slice(keep)
			.map(([key, entry]) => ActivityStore.forgottenLink(key, entry))
	}

	/**
	 * A prefix prune removed every row up to the watermark: their links go with them, and the
	 * link listeners hear them go (one notice per write; at most ACTIVITY_LINKS_MAX events).
	 */
	private dropPrunedLinks(): void {
		const min = this.linksMinSeq
		if (min === null) return
		const watermark = BigInt(this.identityCache.pruneWatermark)
		if (watermark < min) return
		let next: bigint | null = null
		const dropped: ActivityLinkEvent[] = []
		for (const [key, entry] of this.links) {
			if (entry.seq <= watermark) {
				this.links.delete(key)
				dropped.push(ActivityStore.forgottenLink(key, entry))
			} else if (next === null || entry.seq < next) next = entry.seq
		}
		this.linksMinSeq = next
		this.notifyLinks(dropped)
	}

	recordingEventId(recordingId: string): string | null {
		const link = this.links.get(recordingId)
		return link === undefined || link.refused ? null : link.eventId
	}

	recordingLinkRefused(recordingId: string): boolean {
		return this.links.get(recordingId)?.refused === true
	}

	recordingMeasurements(
		recordingId: string,
	): ActivityLinkEvent["measurements"] {
		return this.links.get(recordingId)?.measurements
	}

	linkedRecordings(): readonly string[] {
		return [...this.links.keys()]
	}

	onLinks(
		listener: (events: readonly ActivityLinkEvent[]) => void,
	): () => void {
		this.linkListeners.add(listener)
		return () => {
			this.linkListeners.delete(listener)
		}
	}

	link(op: ActivityLinkOp): void {
		if (this.stopped) return
		if (op.type === "link-call") {
			// Still queued: stored with the link, as if the file had been there at call end.
			if (this.ingress.linkQueuedCall(op.decoderId, op.callId, op.recording))
				return
		} else if (op.type === "unlink") {
			if (op.recordingIds.length === 0) return
			this.ingress.unlinkQueued(op.recordingIds)
		}
		this.linkOps.push(op)
		while (this.linkOps.length > ACTIVITY_LINK_OPS_MAX) {
			this.linkOps.shift()
			this.linkOpsDropped += 1
			if (this.linkOpsDropped === 1 || this.linkOpsDropped % 1_000 === 0)
				this.logger.warn(
					{ dropped: this.linkOpsDropped },
					"activity recording link changes dropped (writer backlog)",
				)
		}
		this.onQueued()
	}

	/** Link changes for the next write: the ones queued so far, in order. */
	private takeLinkOps(): ActivityLinkOp[] {
		// A correction can arrive while its recording still waits behind this batch.
		const ops: ActivityLinkOp[] = []
		this.linkOps = this.linkOps.filter(op => {
			if (
				op.type === "name-recording" &&
				this.ingress.queuedRecording(op.recordingId)
			)
				return true
			ops.push(op)
			return false
		})
		this.linkOpsInFlight = ops
		return ops
	}

	/** The write carrying them failed: they go back in front, still bounded. */
	private requeueLinkOps(): void {
		if (this.linkOpsInFlight.length === 0) return
		this.linkOps = [...this.linkOpsInFlight, ...this.linkOps].slice(
			-ACTIVITY_LINK_OPS_MAX,
		)
		this.linkOpsInFlight = []
	}

	identity(): StoreIdentity {
		return { ...this.identityCache }
	}

	cursorKey(): Buffer {
		return Buffer.from(this.cursorKeyHex, "hex")
	}

	onCommit(listener: (identity: StoreIdentity) => void): () => void {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	/**
	 * `present` runs only for a reception that is kept; see ActivityIngress.admit. `recording`
	 * links the stored row to its recording.
	 */
	admit(
		envelope: DecodeEnvelope,
		present?: CoalescePresenter,
		recording?: ActivityRecordingLink,
	): AdmitResult {
		const before = this.ingress.admitted
		const result = this.ingress.admit(envelope, present, recording)
		this.armCoalesceTimer()
		// A held entity row can be queued even when this reception is held.
		if (result.admitted || this.ingress.admitted !== before) {
			this.onQueued()
			if (!this.ingress.hasOpenEpisode()) this.clearGapTimer()
		} else if (
			result.reason !== "telemetry" &&
			result.reason !== "closed" &&
			result.reason !== "coalesced" &&
			result.reason !== "flood-copy"
		) {
			this.armGapTimer()
		}
		return result
	}

	admitTransmission(input: AnalogTransmissionAdmission): AdmitResult {
		const result = this.ingress.admitTransmission(input)
		if (result.admitted) {
			this.onQueued()
			if (!this.ingress.hasOpenEpisode()) this.clearGapTimer()
		} else if (
			result.reason !== "telemetry" &&
			result.reason !== "closed" &&
			result.reason !== "coalesced"
		) {
			this.armGapTimer()
		}
		return result
	}

	admitRecording(input: RecordingChangeAdmission): AdmitResult {
		const result = this.ingress.admitRecording(input)
		if (result.admitted) {
			this.onQueued()
			if (!this.ingress.hasOpenEpisode()) this.clearGapTimer()
		} else if (result.reason !== "closed") {
			this.armGapTimer()
		}
		return result
	}

	stats(): ActivityStoreStats {
		return {
			admitted: this.ingress.admitted,
			committed: this.committed,
			duplicates: this.duplicates,
			dropped: {
				"rate-limited": this.ingress.dropped["rate-limited"],
				"queue-full": this.ingress.dropped["queue-full"],
				"store-paused": this.ingress.dropped["store-paused"],
				"write-failed": this.ingress.dropped["write-failed"],
				closed: this.ingress.dropped.closed,
			},
			excludedTelemetry: this.ingress.excludedTelemetry,
			coalescedPositions: this.ingress.coalescedPositions,
			coalesceDeferrals: this.ingress.coalesceDeferrals,
			coalesceMergeFailures: this.ingress.coalesceMergeFailures,
			coalesceSuperseded: this.ingress.coalesceSuperseded,
			floodCopies: this.ingress.floodCopies,
			queueDepth: this.ingress.queueDepth(),
			queueBytes: this.ingress.queueBytesTotal(),
			dbBytes: this.dbBytes,
			walBytes: this.walBytes,
			rows: this.rowCount,
			oldestReceivedAt: this.oldestReceivedAt,
			pruneWatermark: this.identityCache.pruneWatermark,
			paused: this.ingress.paused,
			writer: this.writerState,
			...(this.retention ? { retention: this.retention } : {}),
		}
	}

	close(): Promise<void> {
		if (!this.closing) this.closing = this.shutdown()
		return this.closing
	}

	restrictFiles(): void {
		for (const suffix of ["", "-wal", "-shm"]) {
			const path = `${this.dbPath}${suffix}`
			try {
				chmodSync(path, 0o600)
			} catch (error) {
				if (errnoCode(error) !== "ENOENT")
					this.logger.warn(
						{ err: error, path },
						"activity file mode was not restricted",
					)
			}
		}
	}

	private onWriterGone(): void {
		if (this.stopped) return
		this.writerState = "stopped"
		this.stopped = true
		// Closed first: the in-flight rows are then counted lost, not held again
		// for a flush that can no longer run, and so is every row still held.
		this.ingress.markClosed()
		this.nackInFlight()
		this.ingress.abandonHeld()
		this.clearBatchTimer()
		this.clearPause()
		this.clearGapTimer()
		this.clearCoalesceTimer()
		this.logger.error("activity writer stopped")
	}

	private stopForWriteTimeout(): void {
		if (this.writerState === "stopped") return
		this.writerState = "stopped"
		this.stopped = true
		this.ingress.forgetInFlight()
		this.ingress.markClosed()
		this.ingress.abandonHeld()
		this.clearBatchTimer()
		this.clearPause()
		this.clearGapTimer()
		this.clearCoalesceTimer()
		this.logger.error("activity write timed out")
	}

	private onQueued(): void {
		if (this.stopped) return
		if (this.shouldFlushSoon() || this.limits.batchWindowMs === 0)
			this.flushNow()
		else this.armTimer()
	}

	private shouldFlushSoon(): boolean {
		return (
			this.ingress.pendingCount() >= this.limits.batchMaxItems ||
			this.ingress.pendingBytes() >= this.limits.batchMaxBytes
		)
	}

	/** Rows or link changes wait for a write. */
	private hasWork(): boolean {
		return this.ingress.pendingCount() > 0 || this.linkOps.length > 0
	}

	private flushNow(): void {
		this.clearBatchTimer()
		if (this.inline) this.flushInline(false)
		else this.kick(false)
	}

	private flushInline(force: boolean): boolean {
		const session = this.inline
		if (!session) return false
		if (this.flushing) {
			this.needsFlush = true
			return true
		}
		this.flushing = true
		let ok = true
		try {
			for (;;) {
				this.needsFlush = false
				const batch = this.ingress.takeBatch(
					this.limits.batchMaxItems,
					this.limits.batchMaxBytes,
				)
				if (batch.length === 0 && this.linkOps.length === 0) break
				const ops = this.takeLinkOps()
				let result: WriterWorkResult
				try {
					result = session.write(batch, this.now(), ops)
				} catch (error) {
					if (!this.stopped) {
						this.nackInFlight()
						this.logger.error({ err: error }, "activity write failed")
						if (!this.draining) this.armTimer()
					}
					ok = false
					break
				}
				if (!result.ok) {
					this.nackInFlight()
					this.logger.error({ err: result.message }, "activity write failed")
					if (!this.draining && !this.stopped) this.armTimer()
					ok = false
					break
				}
				this.apply(batch, result)
				this.restrictFiles()
				if (force || this.needsFlush || this.shouldFlushSoon()) continue
				if (!this.stopped && this.hasWork()) this.armTimer()
				break
			}
		} finally {
			this.flushing = false
		}
		return ok
	}

	private kick(force: boolean): void {
		if (this.flushing) {
			this.needsFlush = true
			return
		}
		this.flushing = true
		this.flight = this.pump(force)
		void this.flight.catch(error => {
			this.logger.error({ err: error }, "activity writer pump failed")
		})
	}

	private async pump(force: boolean): Promise<void> {
		let ok = true
		try {
			for (;;) {
				this.needsFlush = false
				const step = await this.flushOne()
				if (step === "failed") {
					ok = false
					break
				}
				if (step === "empty") break
				if (force || this.needsFlush || this.shouldFlushSoon()) continue
				if (!this.stopped && this.hasWork()) this.armTimer()
				break
			}
		} finally {
			this.flushing = false
			this.flight = undefined
			if (ok && !this.stopped && (this.needsFlush || this.shouldFlushSoon()))
				this.kick(false)
		}
	}

	private async flushOne(): Promise<"wrote" | "empty" | "failed"> {
		const client = this.threaded
		if (!client) return "empty"
		const batch = this.ingress.takeBatch(
			this.limits.batchMaxItems,
			this.limits.batchMaxBytes,
		)
		if (batch.length === 0 && this.linkOps.length === 0) return "empty"
		const ops = this.takeLinkOps()
		try {
			const result = await client.write(batch, this.now(), ops)
			if (!result.ok) {
				this.nackInFlight()
				this.logger.error({ err: result.message }, "activity write failed")
				if (!this.draining && !this.stopped) this.armTimer()
				return "failed"
			}
			this.apply(batch, result)
			this.restrictFiles()
			return "wrote"
		} catch (error) {
			if (error instanceof ActivityWriteTimeoutError) {
				this.stopForWriteTimeout()
				return "failed"
			}
			if (this.stopped) return "failed"
			this.nackInFlight()
			this.logger.error({ err: error }, "activity write failed")
			if (!this.draining) this.armTimer()
			return "failed"
		}
	}

	private apply(
		batch: readonly BuiltActivityRow[],
		result: Extract<WriterWorkResult, { ok: true }>,
	): void {
		if (result.note !== undefined)
			this.logger.warn({ err: result.note }, "activity retention step failed")
		if (result.linkError !== undefined)
			this.logger.warn(
				{ err: result.linkError, ops: this.linkOpsInFlight.length },
				"activity recording link changes failed; dropped",
			)
		this.ingress.noteSkipped(batch, result.commit.writeFailedEventIds)
		this.armCoalesceTimer()
		const done = new Set<string>([
			...result.commit.committedEventIds,
			...result.commit.duplicateEventIds,
		])
		this.ingress.ack(done)
		this.committed += result.commit.committed
		this.duplicates += result.commit.duplicates
		this.linkOpsInFlight = []
		this.adopt(result.snapshot)
		// Older writers' replies (test doubles) carry no links. Then the prefix prune of this write
		// (its watermark): a row linked and pruned in one write is not remembered.
		this.applyLinkEvents(result.links ?? [])
		this.dropPrunedLinks()
		this.publish()
		if (this.ingress.paused) this.armPause()
		else this.clearPause()
	}

	private adopt(snapshot: ActivityWorkerSnapshot): void {
		const wasPaused = this.ingress.paused
		this.identityCache = snapshot.identity
		this.dbBytes = snapshot.dbBytes
		this.walBytes = snapshot.walBytes
		this.rowCount = snapshot.rows
		this.oldestReceivedAt = snapshot.oldestReceivedAt
		this.retention = retentionOf(snapshot) ?? this.retention
		this.ingress.paused = snapshot.paused
		if (snapshot.paused && !wasPaused)
			this.logger.warn({ walBytes: snapshot.walBytes }, "activity store paused")
	}

	private publish(): void {
		const identity = this.identity()
		for (const listener of [...this.listeners]) {
			try {
				listener(identity)
			} catch (error) {
				this.logger.error({ err: error }, "activity commit listener failed")
			}
		}
	}

	/** Receptions held again only a timer can carry: the source may stay silent. */
	private nackInFlight(): void {
		this.requeueLinkOps()
		this.ingress.nack()
		this.armGapTimer()
		this.armCoalesceTimer()
	}

	private armGapTimer(): void {
		if (this.gapTimer || this.stopped || this.draining) return
		const due = this.ingress.gapQuietDueAt()
		if (due === undefined) return
		this.scheduleGapTimer(Math.max(0, due - this.now()))
	}

	private onGapTimer(): void {
		this.gapTimer = undefined
		if (this.stopped || this.draining) return
		const due = this.ingress.gapQuietDueAt()
		if (due === undefined) return
		const remaining = due - this.now()
		if (remaining > 0) {
			this.scheduleGapTimer(remaining)
			return
		}
		if (this.ingress.stageOpenEpisode(this.now())) {
			this.onQueued()
			return
		}
		if (this.ingress.hasOpenEpisode())
			this.scheduleGapTimer(this.limits.gapQuietMs)
	}

	private scheduleGapTimer(waitMs: number): void {
		this.gapTimer = setTimeout(() => {
			this.onGapTimer()
		}, waitMs)
		this.gapTimer.unref()
	}

	/** Wakes when the first held entity row is due (coalesce.ts), so a silent entity's last state is stored. */
	private armCoalesceTimer(): void {
		if (this.coalesceTimer || this.stopped || this.draining) return
		const due = this.ingress.nextCoalesceDueAt()
		if (due === undefined) return
		this.coalesceTimer = setTimeout(
			() => {
				this.coalesceTimer = undefined
				this.onCoalesceTimer()
			},
			Math.max(0, due - this.now()),
		)
		this.coalesceTimer.unref()
	}

	private onCoalesceTimer(): void {
		if (this.stopped || this.draining) return
		const before = this.ingress.admitted
		this.ingress.flushCoalesced(this.now())
		if (this.ingress.admitted !== before) {
			this.onQueued()
			if (!this.ingress.hasOpenEpisode()) this.clearGapTimer()
		}
		this.armGapTimer()
		this.armCoalesceTimer()
	}

	private clearCoalesceTimer(): void {
		if (!this.coalesceTimer) return
		clearTimeout(this.coalesceTimer)
		this.coalesceTimer = undefined
	}

	private armTimer(): void {
		if (this.batchTimer || this.stopped) return
		this.batchTimer = setTimeout(() => {
			this.batchTimer = undefined
			this.flushNow()
		}, this.limits.batchWindowMs)
		this.batchTimer.unref()
	}

	private armPause(): void {
		if (this.pauseTimer || this.stopped) return
		this.pauseTimer = setTimeout(() => {
			this.pauseTimer = undefined
			void this.retryPause()
		}, this.limits.pauseRetryMs)
		this.pauseTimer.unref()
	}

	private async retryPause(): Promise<void> {
		if (this.stopped) return
		try {
			const snapshot = this.inline
				? this.inline.checkpoint("threshold")
				: await this.threaded?.checkpoint("threshold")
			if (!snapshot) return
			this.adopt(snapshot)
			if (!this.ingress.paused) {
				this.clearPause()
				if (this.hasWork()) this.onQueued()
				return
			}
		} catch (error) {
			this.logger.warn({ err: error }, "activity pause checkpoint failed")
		}
		this.armPause()
	}

	private clearBatchTimer(): void {
		if (!this.batchTimer) return
		clearTimeout(this.batchTimer)
		this.batchTimer = undefined
	}

	private clearPause(): void {
		if (!this.pauseTimer) return
		clearTimeout(this.pauseTimer)
		this.pauseTimer = undefined
	}

	private clearGapTimer(): void {
		if (!this.gapTimer) return
		clearTimeout(this.gapTimer)
		this.gapTimer = undefined
	}

	private async shutdown(): Promise<void> {
		// Held entity rows are queued first, so a close keeps each entity's last state.
		if (!this.stopped) this.ingress.flushAllCoalesced()
		this.writerState = "stopped"
		this.stopped = true
		this.draining = true
		this.ingress.markClosed()
		this.clearBatchTimer()
		this.clearPause()
		this.clearGapTimer()
		this.clearCoalesceTimer()
		try {
			if (this.flight) await this.flight
			const deadline = Date.now() + this.limits.closeTimeoutMs
			const drain = async (): Promise<void> => {
				while (
					(this.ingress.hasPending() || this.linkOps.length > 0) &&
					Date.now() < deadline
				) {
					if (this.inline) {
						if (!this.flushInline(true)) break
					} else {
						const step = await this.flushOne()
						if (step !== "wrote") break
					}
				}
			}
			this.ingress.stageOpenEpisode(this.now())
			await drain()
			this.ingress.stageOpenEpisode(this.now())
			await drain()
			this.ingress.abandonQueued()
			try {
				const snapshot = this.inline
					? this.inline.checkpoint("close")
					: await this.threaded?.checkpoint("close")
				if (snapshot) this.adopt(snapshot)
			} catch (error) {
				this.logger.warn({ err: error }, "activity close checkpoint failed")
			}
			try {
				if (this.inline) this.inline.close()
				else await this.threaded?.close()
			} catch (error) {
				this.logger.warn({ err: error }, "activity writer close failed")
			}
		} finally {
			this.draining = false
			await this.lock?.release()
		}
	}
}

function errorFromResponse(
	response: Extract<ActivityWorkerResponse, { type: "error" }>,
): Error {
	if (response.code === "ACTIVITY_SCHEMA_MISMATCH")
		return new ActivitySchemaMismatchError(response.found ?? "missing")
	if (response.code === "ACTIVITY_STORE_LOCKED")
		return new ActivityStoreLockedError(response.lockPath ?? "")
	return new ActivityUnavailableError(response.message)
}

function wrapOpenError(error: unknown): Error {
	if (
		error instanceof ActivityUnavailableError ||
		error instanceof ActivitySchemaMismatchError ||
		error instanceof ActivityStoreLockedError
	)
		return error
	const message = error instanceof Error ? error.message : String(error)
	return new ActivityUnavailableError(
		message,
		error instanceof Error ? error : undefined,
	)
}

/** The writer's retention block as a stats copy (WG3 req 2.1); absent if the writer sent none. */
function retentionOf(
	snapshot: ActivityWorkerSnapshot,
): ActivityRetentionStats | undefined {
	const retention = (snapshot as Partial<ActivityWorkerSnapshot>).retention
	if (!retention) return undefined
	return {
		policy: retention.policy,
		effective: retention.effective,
		shares: retention.shares.map(share => ({ ...share })),
		sharesTruncated: retention.sharesTruncated,
		prefixFallbackSteps: retention.prefixFallbackSteps,
	}
}
