/** Both snapshot paths capture immutable row texts and publish exactly the compact v1 bytes. */
import { SCANNER_STATE_FILE_VERSION } from "../../state-versions.js"
import { mkdir, open, rename, rm } from "node:fs/promises"
import { dirname } from "node:path"
import { WaveKitError } from "../../../utils/errors.js"
import type { StoreSnapshot } from "./discovery-store.js"
import { HeldOverflowSchema } from "./held-recordings.js"
import { PreparedRecordingOperationsSchema } from "./recording-operation.js"
import { checkItemBytes, rowValidator } from "./snapshot-reader.js"

export type SnapshotParts = Omit<StoreSnapshot, "discoveries" | "observations">
export interface SnapshotHead {
	recovered?: true
	lastSeq: number
	savedAt: string
	corrections?: string[]
	recordingOperations: string[]
	aliases?: string[]
	heldRecordings?: string[]
	heldOverflow?: string
}
export interface CapturedSnapshot {
	head: SnapshotHead
	discoveries: string[]
	observations: string[]
}

/** Include each string's slot when charging queued metadata against the worker budget. */
export function rowUnits(rows: readonly string[] = []): number {
	return rows.reduce((units, row) => units + row.length + 8, 0)
}

export function headUnits(h: SnapshotHead): number {
	return (
		h.savedAt.length +
		rowUnits(h.corrections) +
		rowUnits(h.recordingOperations) +
		rowUnits(h.aliases) +
		rowUnits(h.heldRecordings) +
		(h.heldOverflow?.length ?? 0)
	)
}

const encode = (row: unknown): string => JSON.stringify(row)

export function snapshotHeadOf(
	parts: SnapshotParts,
	lastSeq: number,
	savedAtMs: number,
): SnapshotHead {
	const prepared = PreparedRecordingOperationsSchema.safeParse(
		parts.recordingOperations ?? [],
	)
	if (!prepared.success)
		throw new WaveKitError(
			"Invalid recording snapshot",
			"SCANNER_JOURNAL_INVALID",
		)
	return {
		lastSeq,
		savedAt: new Date(savedAtMs).toISOString(),
		...(parts.corrections && { corrections: parts.corrections.map(encode) }),
		recordingOperations: prepared.data.map(encode),
		...(parts.aliases?.length && { aliases: parts.aliases.map(encode) }),
		...(parts.heldRecordings?.length && {
			heldRecordings: parts.heldRecordings.map(encode),
		}),
		...(parts.heldOverflow && { heldOverflow: encode(parts.heldOverflow) }),
	}
}

/** Synchronous: no store references survive the capture, even if publication waits on earlier I/O. */
export function captureSnapshot(
	s: StoreSnapshot,
	seq: number,
	now: number,
): CapturedSnapshot {
	return {
		head: snapshotHeadOf(s, seq, now),
		discoveries: s.discoveries.map(encode),
		observations: s.observations.map(encode),
	}
}

/** Validate the actual serialized rows during I/O, outside the synchronous capture. A row
 * larger than the batch target travels alone. Never concatenate a whole metadata array. */
export function* snapshotChunks(
	c: CapturedSnapshot,
	batchBytes = 128 * 1024,
): Generator<string> {
	const h = c.head
	if (!Number.isSafeInteger(h.lastSeq) || h.lastSeq < 0)
		throw new WaveKitError(
			"Invalid snapshot sequence",
			"SCANNER_PERSIST_FAILED",
		)
	yield `{"version":${SCANNER_STATE_FILE_VERSION},"lastSeq":${h.lastSeq},"savedAt":${encode(h.savedAt)}`
	if (h.recovered) yield ',"recovered":true'
	for (const key of [
		"discoveries",
		"observations",
		"corrections",
		"recordingOperations",
		"aliases",
		"heldRecordings",
	] as const) {
		const items =
			key === "discoveries" || key === "observations" ? c[key] : h[key]
		if (!items) continue
		const validate = rowValidator(key)
		yield `,"${key}":[`
		let batch: string[] = []
		let bytes = 0
		for (let i = 0; i < items.length; i++) {
			const text = items[i]!
			const n = Buffer.byteLength(text)
			checkItemBytes(n)
			if (batch.length && (batch.length >= 512 || bytes + n + 1 > batchBytes)) {
				yield batch.join(",")
				yield ","
				batch = []
				bytes = 0
			}
			validate(JSON.parse(text))
			bytes += n + (batch.length ? 1 : 0)
			batch.push(text)
		}
		if (batch.length) yield batch.join(",")
		yield "]"
	}
	if (h.heldOverflow !== undefined) {
		checkItemBytes(Buffer.byteLength(h.heldOverflow))
		HeldOverflowSchema.parse(JSON.parse(h.heldOverflow))
		yield ',"heldOverflow":'
		yield h.heldOverflow
	}
	yield "}"
}

/** Include older UUID names in backup exclusions and the exclusive startup sweep. */
export const SNAPSHOT_TEMP_NAME =
	/^discoveries\.json\.[1-9]\d*(?:\.(?:worker-[1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))?\.tmp$/

export function snapshotTemp(file: string, workerId?: number): string {
	const tag = workerId === undefined ? "" : `.worker-${workerId}`
	return `${file}.${process.pid}${tag}.tmp`
}

/** The worker only stages. An exclusive open must never truncate or unlink another writer's file. */
export async function stageSnapshot(
	tmp: string,
	captured: CapturedSnapshot,
): Promise<number> {
	await mkdir(dirname(tmp), { recursive: true })
	const handle = await open(tmp, "wx")
	let bytes = 0
	try {
		try {
			for (const text of snapshotChunks(captured)) {
				const chunk = Buffer.from(text)
				const { bytesWritten } = await handle.write(chunk)
				if (bytesWritten !== chunk.length)
					throw new WaveKitError(
						"Short snapshot write",
						"SCANNER_PERSIST_FAILED",
					)
				bytes += bytesWritten
			}
			await handle.sync()
		} finally {
			await handle.close()
		}
		return bytes
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined)
		throw err
	}
}

export async function syncSnapshotDirectory(dir: string): Promise<void> {
	const handle = await open(dir, "r")
	try {
		await handle.sync()
	} finally {
		await handle.close()
	}
}

/** Main thread alone publishes. On directory sync failure the rename may have happened,
 * but the caller must keep the previous journal coverage until durability is certain. */
export async function publishSnapshot(
	tmp: string,
	file: string,
	ownsHistory: () => boolean,
): Promise<void> {
	try {
		// Ownership can change during staging, including while waiting for a worker.
		if (!ownsHistory())
			throw new WaveKitError(
				"Scanner history ownership lost",
				"SCANNER_PERSIST_FAILED",
			)
		await rename(tmp, file)
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined)
		throw err
	}
	await syncSnapshotDirectory(dirname(file))
}
