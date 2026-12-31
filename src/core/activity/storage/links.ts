/**
 * Recording links in the store (writer thread only): a row's playable recording lives in its
 * summary (`recording`) and in one `recordingId` ref. Rows gain a link when they are stored
 * (row.ts rowWithRecording), when a call's file is found after its row was stored (`link-call`),
 * or by the backfill of stores written before links existed; they lose it when the file is
 * deleted (`unlink`). Late data names update the summary, category and text index. `record_json` and
 * `record_bytes` stay what was received, so retention counters never drift.
 */
import { RECORDINGS_CATALOGUE_MAX } from "@wavekit/api-types"
import { recordingBaseName } from "../recording-path.js"
import type {
	ActivityLinkEvent,
	ActivityLinkOp,
	ActivityRecordingLink,
} from "./contract.js"
import { dsdFmeKeepKey } from "../../recordings/contract.js"
import {
	callTrustAdmits,
	dsdFmeCallMatches,
	dsdFmeCallRecordable,
	protocolRecordable,
} from "../../../decoders/builtin/dmr-recording-gate.js"
import type { CallTrustFields } from "../../../decoders/builtin/dmr-recording-gate.js"
import { boundCall, type CallIdentity } from "../../dv-recorder/binding.js"
import { callLinkAdmits } from "../../transmissions/redact.js"
import {
	applyRecordingName,
	buildActivityRow,
	isRecordingChange,
	isChannelHz,
	parseStoredRecord,
	recordingLinkOf,
	summaryWithRecording,
} from "./row.js"
import { bindInteger, cell } from "./sqlite.js"
import type { SqliteDatabase, SqliteStatement, SqliteValue } from "./sqlite.js"

/**
 * Link changes held for the writer at most (each is a few hundred bytes). 1 024 covers a
 * minute of late call files at 17 calls a second, or 1 024 deleted files of one sweep.
 */
export const ACTIVITY_LINK_OPS_MAX = 1_024

/**
 * Links the parent remembers (recording key → newest row) and the writer loads at open: the
 * recordings catalogue bound (RECORDINGS_CATALOGUE_MAX), since a key outside the catalogue
 * cannot be listed with its row anyway.
 */
export const ACTIVITY_LINKS_MAX = RECORDINGS_CATALOGUE_MAX

/**
 * Voice rows the backfill examines per transaction. A write waits for at most one chunk: 2 000
 * rows took up to 286 ms on a 250 000-row store at load 5 (half of them linked); 500 take 18 ms
 * (median, at most 89 ms) alone and at most 82 ms beside writes at load 5 (docs/PERFORMANCE.md,
 * scripts/longevity/recording-links.ts).
 */
export const ACTIVITY_LINK_BACKFILL_CHUNK = 500

/**
 * Calls whose file had not been found when their row was stored, remembered by the backfill to
 * link the late `wavFileUpdate` row's file to them (it follows its call within about a second).
 */
const BACKFILL_PENDING_CALLS = 4_096

const META_KEY = "recordingLinkBackfill"

/**
 * A call the backfill waits on for its late file, with whether it may be recorded: its protocol
 * is recordable and its row says it clear (callTrustAdmits).
 */
type PendingCall = LinkedRow & {
	durationMs: unknown
	recordable: boolean
	/** The call row's own trust (rowTrustOf): its link's `refused` is decided by it. */
	trust: RowTrust | null
}

/**
 * Whether a backfilled row of this protocol may link this dsd-fme call file: both the row's
 * `protocol` and the protocol in the file name must be recordable (protocolRecordable), so a DMR
 * call (by either) never links while DMR recordings are off, and neither does a row or name
 * without a known protocol.
 */
function backfillLinkable(protocol: unknown, name: string): boolean {
	return (
		typeof protocol === "string" &&
		protocolRecordable(protocol) &&
		dsdFmeCallRecordable(name) &&
		dsdFmeCallMatches(name, protocol)
	)
}

interface LinkedRow {
	seq: bigint
	eventId: string
	summaryJson: string
	/** The row's trust, when read with trustColumns (else null: refused for a `dsd~` key). */
	trust?: RowTrust | null
}

function linkedRows(
	db: SqliteDatabase,
	sql: string,
	...params: SqliteValue[]
): LinkedRow[] {
	const out: LinkedRow[] = []
	for (const row of db.prepare(sql).all(...params)) {
		const seq = cell(row, "seq")
		const eventId = cell(row, "event_id")
		const summaryJson = cell(row, "summary_json")
		if (
			(typeof seq !== "number" && typeof seq !== "bigint") ||
			typeof eventId !== "string" ||
			typeof summaryJson !== "string"
		)
			continue
		out.push({
			seq: BigInt(seq),
			eventId,
			summaryJson,
			trust: rowTrustOf(row),
		})
	}
	return out
}

interface LinkStatements {
	summary: SqliteStatement
	dropRef: SqliteStatement
	addRef: SqliteStatement
}

/** Prepared once per connection (the writer's). */
const statements = new WeakMap<SqliteDatabase, LinkStatements>()

function linkStatements(db: SqliteDatabase): LinkStatements {
	let prepared = statements.get(db)
	if (prepared === undefined) {
		prepared = {
			summary: db.prepare("UPDATE activity SET summary_json = ? WHERE seq = ?"),
			dropRef: db.prepare(
				"DELETE FROM activity_refs WHERE seq = ? AND ref_type = 'recordingId'",
			),
			addRef: db.prepare(
				"INSERT INTO activity_refs(seq, ref_type, ref_value) VALUES (?, 'recordingId', ?)",
			),
		}
		statements.set(db, prepared)
	}
	return prepared
}

/**
 * Sets (or, with null, removes) one row's link. False when its summary cannot carry one, or when
 * the row is gone (pruned since it was read: a backfill's call waiting across chunks), so no ref
 * is ever added for a row that does not exist (its foreign key would fail).
 */
function setLink(
	db: SqliteDatabase,
	row: LinkedRow,
	link: ActivityRecordingLink | null,
): boolean {
	const summary = summaryWithRecording(row.summaryJson, link)
	if (summary === null) return false
	const seq = bindInteger(row.seq)
	const st = linkStatements(db)
	if (Number(st.summary.run(summary, seq).changes) !== 1) return false
	st.dropRef.run(seq)
	if (link !== null) st.addRef.run(seq, link.id)
	return true
}

const DATA_PATH = "$.payload.decodedData"

/**
 * The trust columns of `<table>.record_json` a link's `refused` is decided by (rowTrustOf). The
 * JSON type of each field (json_type), not its value: json_extract reads a JSON null and a
 * missing field both as NULL, and a JSON 1 as a true, where callTrustAdmits tells them apart.
 * A record that is not valid JSON reads no field (trust_valid 0: refused).
 */
export function trustColumns(table: string): string {
	const json = `${table}.record_json`
	const valid = `json_valid(${json})`
	const typeOf = (path: string, as: string): string =>
		`CASE WHEN ${valid} THEN json_type(${json}, '${DATA_PATH}${path}') END AS ${as}`
	return [
		`${valid} AS trust_valid`,
		`${table}.kind AS trust_kind`,
		`${table}.frequency_hz AS trust_hz`,
		`CASE WHEN ${valid} THEN json_extract(${json}, '$.payload.outputType') END AS trust_output`,
		typeOf("", "trust_data"),
		`CASE WHEN ${valid} AND json_type(${json}, '${DATA_PATH}.protocol') = 'text'
			THEN json_extract(${json}, '${DATA_PATH}.protocol') END AS trust_protocol`,
		`CASE WHEN ${valid} THEN json_extract(${json}, '$.payload.decoderId') END AS trust_decoder`,
		`CASE WHEN ${valid} THEN json_extract(${json}, '${DATA_PATH}.callId') END AS trust_call`,
		`CASE WHEN ${valid} THEN json_extract(${json}, '${DATA_PATH}.startedAt') END AS trust_start`,
		`CASE WHEN ${valid} THEN json_extract(${json}, '${DATA_PATH}.slot') END AS trust_slot`,
		typeOf(".slot", "trust_slot_type"),
		typeOf(".encrypted", "trust_encrypted"),
		typeOf(".encryptionKnown", "trust_known"),
		typeOf(".clearEvidence", "trust_evidence"),
		typeOf(".flags.encrypted", "trust_flagged"),
	].join(",\n\t\t")
}

/** A row's trust as read back from trustColumns: what callLinkRefused is asked with. */
interface RowTrust {
	frequencyHz: unknown
	kind: unknown
	protocol: unknown
	decoderId: unknown
	data: CallTrustFields & CallIdentity
}

/**
 * The JSON value a json_type stands for, as far as callTrustAdmits looks: true, false and null
 * as themselves, a missing field as undefined, any other type as a value that is none of them.
 */
function trustValueOf(type: unknown): unknown {
	if (type === "true") return true
	if (type === "false") return false
	if (type === "null") return null
	if (type === null || type === undefined) return undefined
	return "other"
}

/**
 * The trust of a row read with trustColumns, or null when its record is not valid JSON or its
 * decodedData is not an object (refused, as builtRowLinkRefused refuses them at commit).
 */
export function rowTrustOf(
	row: Record<string, unknown> | undefined,
): RowTrust | null {
	const valid = row?.["trust_valid"]
	if (valid !== 1 && valid !== 1n) return null
	if (row?.["trust_data"] !== "object" || row["trust_output"] !== "call_end")
		return null
	const flagged = trustValueOf(row["trust_flagged"])
	return {
		kind: row["trust_kind"],
		frequencyHz: row["trust_hz"],
		protocol: row["trust_protocol"],
		decoderId: row["trust_decoder"],
		data: {
			callId: row["trust_call"],
			startedAt: row["trust_start"],
			slot:
				row["trust_slot_type"] === "integer"
					? Number(row["trust_slot"])
					: trustValueOf(row["trust_slot_type"]),
			encrypted: trustValueOf(row["trust_encrypted"]),
			encryptionKnown: trustValueOf(row["trust_known"]),
			clearEvidence: trustValueOf(row["trust_evidence"]),
			...(flagged !== undefined ? { flags: { encrypted: flagged } } : {}),
		},
	}
}

/** callLinkRefused for a stored row's trust (rowTrustOf); unreadable trust: refused. */
function storedLinkRefused(
	recordingId: string,
	trust: RowTrust | null,
): boolean {
	if (!recordingId.startsWith("dsd~")) return false
	if (trust === null) return true
	return callLinkRefused(
		recordingId,
		trust.kind,
		trust.protocol,
		trust.data,
		trust.decoderId,
	)
}

const CALL_ROWS = `SELECT a.seq AS seq, a.event_id AS event_id, a.summary_json AS summary_json,
		${trustColumns("a")}
	FROM activity_refs r JOIN activity a ON a.seq = r.seq
	WHERE r.ref_type = 'callId' AND r.ref_value = ? AND a.decoder_id = ? AND a.kind = 'decoder-reception'`

const LINKED_ROWS = `SELECT a.seq AS seq, a.event_id AS event_id, a.summary_json AS summary_json
	FROM activity_refs r JOIN activity a ON a.seq = r.seq
	WHERE r.ref_type = 'recordingId' AND r.ref_value = ?`

/**
 * Applies link changes in one transaction (the caller's write runs first). Returns what
 * changed; a row already in the asked state is not reported.
 */
export function applyActivityLinks(
	db: SqliteDatabase,
	ops: readonly ActivityLinkOp[],
): ActivityLinkEvent[] {
	if (ops.length === 0) return []
	const events: ActivityLinkEvent[] = []
	db.exec("BEGIN IMMEDIATE")
	try {
		for (const op of ops) {
			if (op.type === "link-call") {
				const link = recordingLinkOf(op.recording.id, op.recording.durationMs)
				if (link === null) continue
				for (const row of linkedRows(db, CALL_ROWS, op.callId, op.decoderId)) {
					const refused = storedLinkRefused(link.id, row.trust ?? null)
					if (boundCall(link.id.slice(4)) && refused) continue
					if (setLink(db, row, link))
						events.push({
							recordingId: link.id,
							eventId: row.eventId,
							seq: row.seq.toString(10),
							linked: true,
							// The row that carries the link decides (as at commit and at load).
							...(refused
								? { refused: true as const }
								: callMeasurements(
										link.id,
										row.trust?.data.startedAt,
										row.trust?.frequencyHz,
									)),
						})
				}
				continue
			}
			if (op.type === "name-recording") {
				const id = op.recordingId
				if (!id.startsWith("scan:")) continue
				for (const row of linkedRows(db, LINKED_ROWS, id)) {
					const seq = bindInteger(row.seq)
					const saved = db
						.prepare(
							`SELECT record_json FROM activity WHERE seq = ? AND kind = 'recording-change' AND category = 'voice'`,
						)
						.get(seq)
					const json = cell(saved, "record_json")
					if (typeof json !== "string") continue
					let record
					try {
						record = parseStoredRecord({
							seq: row.seq,
							kind: "recording-change",
							event_id: row.eventId,
							record_json: json,
							summary_json: row.summaryJson,
						})
					} catch {
						continue
					}
					if (
						record.kind !== "recording-change" ||
						record.payload.recordingId !== id ||
						record.payload.content !== "unknown" ||
						!record.payload.signal
					)
						continue
					record.payload.content = op.content
					const named = buildActivityRow(record)
					if (named.category === "voice") continue
					db.prepare(
						"UPDATE activity SET category = ?, summary_json = ? WHERE seq = ?",
					).run(named.category, named.summaryJson, seq)
					db.prepare("UPDATE activity_fts SET text = ? WHERE rowid = ?").run(
						named.ftsText,
						seq,
					)
					events.push({
						recordingId: id,
						eventId: row.eventId,
						seq: String(seq),
						linked: true,
						renamed: true,
						...scannerMeasurements(id, named.recordJson),
					})
				}
				continue
			}
			for (const id of op.recordingIds) {
				const rows = linkedRows(db, LINKED_ROWS, id)
				// No row holds the key any more (pruned meanwhile): the parent forgets it
				// (eventId ""), so a sweep does not ask again.
				if (rows.length === 0)
					events.push({ recordingId: id, eventId: "", seq: "0", linked: false })
				for (const row of rows) {
					if (setLink(db, row, null))
						events.push({
							recordingId: id,
							eventId: row.eventId,
							seq: row.seq.toString(10),
							linked: false,
						})
				}
			}
		}
		db.exec("COMMIT")
	} catch (error) {
		try {
			db.exec("ROLLBACK")
		} catch {
			// The first error is the one the caller needs.
		}
		throw error
	}
	return events
}

/**
 * Whether a link of this row is refused (ActivityLinkEvent.refused): a `dsd~` call file key
 * that is not on a decoder reception whose own trust fields admit it (callLinkAdmits, the gate
 * the transmissions DTO and the Activity detail answer through). Other keys (a scanner `scan:`
 * file on its `recording-change` row) are never refused here.
 */
export function callLinkRefused(
	recordingId: string,
	kind: unknown,
	protocol: unknown,
	data: CallTrustFields & CallIdentity,
	decoderId?: unknown,
): boolean {
	if (!recordingId.startsWith("dsd~")) return false
	return !(
		kind === "decoder-reception" &&
		callLinkAdmits(protocol, data, recordingId, decoderId)
	)
}

/**
 * callLinkRefused for a row being committed: its own record's call data (record_json, parsed
 * only for a `dsd~` link: one call file per call row). Unparseable: refused (fail closed).
 */
export function builtRowLinkFields(
	recordingId: string,
	row: {
		kind: unknown
		protocol: unknown
		recordJson: string
		frequencyHz?: number | null
	},
): Pick<ActivityLinkEvent, "refused" | "measurements"> {
	if (!recordingId.startsWith("dsd~"))
		return scannerMeasurements(recordingId, row.recordJson)
	let decoded: unknown
	let decoderId: unknown
	try {
		const record = JSON.parse(row.recordJson) as {
			payload?: {
				outputType?: unknown
				decodedData?: unknown
				decoderId?: unknown
			}
		} | null
		if (record?.payload?.outputType !== "call_end") return { refused: true }
		decoded = record.payload.decodedData
		decoderId = record.payload.decoderId
	} catch {
		return { refused: true }
	}
	if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded))
		return { refused: true }
	const data = decoded as Record<string, unknown>
	return callLinkRefused(
		recordingId,
		row.kind,
		data["protocol"],
		data,
		decoderId,
	)
		? { refused: true }
		: callMeasurements(recordingId, data["startedAt"], row.frequencyHz)
}

export function builtRowLinkRefused(
	recordingId: string,
	row: { kind: unknown; protocol: unknown; recordJson: string },
): boolean {
	return builtRowLinkFields(recordingId, row).refused === true
}

/** Only after callLinkAdmits verified the start, slot and decoder against this file. */
function callMeasurements(
	id: string,
	startedAt: unknown,
	frequency: unknown,
): Pick<ActivityLinkEvent, "measurements"> {
	if (typeof startedAt !== "string" || !boundCall(id.slice(4))) return {}
	const hz = typeof frequency === "bigint" ? Number(frequency) : frequency
	return {
		measurements: { startedAt, frequencyHz: isChannelHz(hz) ? hz : null },
	}
}

/** Project only the linked file's measurements, both at commit and at index reload. */
export function scannerMeasurements(
	id: string,
	json: unknown,
	summary?: unknown,
): Pick<ActivityLinkEvent, "measurements"> {
	if (typeof json !== "string" || !id.startsWith("scan:")) return {}
	try {
		const record = JSON.parse(json) as {
			kind?: unknown
			payload?: unknown
		} | null
		if (
			record?.kind !== "recording-change" ||
			!isRecordingChange(record.payload)
		)
			return {}
		applyRecordingName(record.payload, summary)
		const { recordingId, content, signal } = record.payload
		if (recordingId !== id || (!content && !signal)) return {}
		return {
			measurements: {
				...(content ? { content } : {}),
				...(signal ? { signal } : {}),
			},
		}
	} catch {
		return {}
	}
}

/**
 * Every link, newest row first, at most `max`: the parent's index after open. A `dsd~` link
 * carries `refused` when its row's own call trust does not admit it (callLinkRefused), so a link
 * stored before the trust rule (an unproven or encrypted call) is never answered.
 */
export function readRecordingLinks(
	db: SqliteDatabase,
	max: number = ACTIVITY_LINKS_MAX,
): ActivityLinkEvent[] {
	const out: ActivityLinkEvent[] = []
	const rows = db
		.prepare(
			`SELECT r.ref_value AS ref_value, a.event_id AS event_id, CAST(a.seq AS TEXT) AS seq,
				CASE WHEN a.kind = 'recording-change' THEN a.record_json END AS scanner_record,
				CASE WHEN a.kind = 'recording-change' AND a.category <> 'voice' THEN a.summary_json END AS scanner_summary,
				${trustColumns("a")}
			 FROM activity_refs r JOIN activity a ON a.seq = r.seq
			 WHERE r.ref_type = 'recordingId' ORDER BY r.seq DESC LIMIT ?`,
		)
		.all(max)
	for (const row of rows) {
		const id = cell(row, "ref_value")
		const eventId = cell(row, "event_id")
		const seq = cell(row, "seq")
		if (
			typeof id !== "string" ||
			typeof eventId !== "string" ||
			typeof seq !== "string"
		)
			continue
		const trust = rowTrustOf(row)
		const refused = storedLinkRefused(id, trust)
		out.push({
			recordingId: id,
			eventId,
			seq,
			linked: true,
			...scannerMeasurements(
				id,
				cell(row, "scanner_record"),
				cell(row, "scanner_summary"),
			),
			...(refused
				? { refused: true as const }
				: callMeasurements(id, trust?.data.startedAt, trust?.frequencyHz)),
		})
	}
	return out
}

export interface LinkBackfillStep {
	/** True once every row was examined (the store meta then reads "done"). */
	done: boolean
	examined: number
	events: ActivityLinkEvent[]
}

/** Where the backfill stands: "done", or the greatest seq examined (decimal). */
export function readLinkBackfill(db: SqliteDatabase): string {
	const row = db
		.prepare("SELECT value FROM store_meta WHERE key = ?")
		.get(META_KEY)
	const value = cell(row, "value")
	if (value === "done") return "done"
	return typeof value === "string" && /^\d+$/.test(value) ? value : "0"
}

/**
 * Links stores written before recording links, one chunk per call (a transaction of at most
 * ACTIVITY_LINK_BACKFILL_CHUNK voice rows, read through the category index), resuming from the
 * store meta cursor. A dsd-fme `call_end` row with a `wavFile` gains `dsd~<name>`; a later
 * `wavFileUpdate` row (the file found late) links its call's row instead and stays unlinked
 * itself. Probe calls are linked the same way: a key the recordings catalogue does not list is
 * removed by the link sweep (recording-links.ts). `pending` carries unmatched calls between
 * chunks.
 */
export function backfillRecordingLinks(
	db: SqliteDatabase,
	pending: Map<string, PendingCall>,
	chunk: number = ACTIVITY_LINK_BACKFILL_CHUNK,
	/**
	 * The newest row stored before this open (null: no limit). Rows after it came through the
	 * live path, which already linked them or chose not to (a probe's call).
	 */
	untilSeq: bigint | null = null,
): LinkBackfillStep {
	const cursor = readLinkBackfill(db)
	if (cursor === "done") return { done: true, examined: 0, events: [] }
	const rows = db
		.prepare(
			`SELECT seq, event_id, decoder_id, summary_json,
				json_extract(record_json, '$.payload.outputType') AS output_type,
				json_extract(record_json, '$.payload.decodedData.wavFile') AS wav_file,
				json_extract(record_json, '$.payload.decodedData.callId') AS call_id,
				json_extract(record_json, '$.payload.decodedData.flags.wavFileUpdate') AS late,
				json_extract(record_json, '$.payload.decodedData.duration') AS duration,
				json_extract(record_json, '$.payload.decodedData.protocol') AS protocol,
				${trustColumns("activity")}
			 FROM activity
			 WHERE category = 'voice' AND kind = 'decoder-reception' AND seq > ? AND seq <= ?
			 ORDER BY seq LIMIT ?`,
		)
		.all(
			bindInteger(BigInt(cursor)),
			bindInteger(untilSeq ?? BigInt(Number.MAX_SAFE_INTEGER)),
			chunk,
		)
	const events: ActivityLinkEvent[] = []
	let last = BigInt(cursor)
	db.exec("BEGIN IMMEDIATE")
	try {
		for (const row of rows) {
			const seqCell = cell(row, "seq")
			if (typeof seqCell !== "number" && typeof seqCell !== "bigint") continue
			const seq = BigInt(seqCell)
			if (seq > last) last = seq
			if (cell(row, "output_type") !== "call_end") continue
			const eventId = cell(row, "event_id")
			const summaryJson = cell(row, "summary_json")
			const decoderId = cell(row, "decoder_id")
			if (
				typeof eventId !== "string" ||
				typeof summaryJson !== "string" ||
				typeof decoderId !== "string"
			)
				continue
			const callId = cell(row, "call_id")
			const callKey =
				typeof callId === "string" ? `${decoderId}\u0000${callId}` : null
			const wav = cell(row, "wav_file")
			const late = cell(row, "late") === 1
			const name = typeof wav === "string" ? recordingBaseName(wav) : null
			const key = name === null ? null : dsdFmeKeepKey(name)
			const protocol = cell(row, "protocol")
			// This row's own trust fields (callTrustAdmits), read as the load path reads them.
			const trust = rowTrustOf(row)
			const clear = trust !== null && callTrustAdmits(protocol, trust.data)
			let target: PendingCall | undefined
			if (late) {
				target = callKey === null ? undefined : pending.get(callKey)
				if (callKey !== null) pending.delete(callKey)
			} else if (key === null) {
				if (callKey !== null) {
					pending.delete(callKey)
					pending.set(callKey, {
						seq,
						eventId,
						summaryJson,
						durationMs: cell(row, "duration"),
						recordable:
							typeof protocol === "string" &&
							protocolRecordable(protocol) &&
							clear,
						trust,
					})
					while (pending.size > BACKFILL_PENDING_CALLS) {
						const oldest = pending.keys().next()
						if (oldest.done === true) break
						pending.delete(oldest.value)
					}
				}
				continue
			} else {
				target = {
					seq,
					eventId,
					summaryJson,
					durationMs: cell(row, "duration"),
					recordable: true,
					trust,
				}
			}
			if (target === undefined || key === null || name === null) continue
			// A DMR call (or one of unknown protocol) never links while DMR recordings are off:
			// the file's row, its call's row and the file name must all say a recordable protocol.
			if (
				!target.recordable ||
				!clear ||
				!backfillLinkable(protocol, name) ||
				storedLinkRefused(key, target.trust)
			)
				continue
			const link = recordingLinkOf(key, target.durationMs)
			if (link === null) continue
			// One row that cannot be linked is skipped; it never stops the backfill.
			let set = false
			try {
				set = setLink(db, target, link)
			} catch {
				set = false
			}
			if (!set) continue
			events.push({
				recordingId: link.id,
				eventId: target.eventId,
				seq: target.seq.toString(10),
				linked: true,
			})
		}
		const done = rows.length < chunk
		db.prepare("UPDATE store_meta SET value = ? WHERE key = ?").run(
			done ? "done" : last.toString(10),
			META_KEY,
		)
		db.exec("COMMIT")
		return { done, examined: rows.length, events }
	} catch (error) {
		try {
			db.exec("ROLLBACK")
		} catch {
			// The first error is the one the caller needs.
		}
		throw error
	}
}

export type BackfillPending = Map<string, PendingCall>
