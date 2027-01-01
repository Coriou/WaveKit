/** Frame the v1 envelope and each array element. JSON.parse owns all syntax inside an item. */
import { SCANNER_STATE_FILE_VERSION } from "../../state-versions.js"
import { z } from "zod"
import { WaveKitError } from "../../../utils/errors.js"
import type { StoreSnapshot } from "./discovery-store.js"
import {
	HELD_RECORDINGS_MAX,
	HeldOverflowSchema,
	HeldRecordingEntrySchema,
} from "./held-recordings.js"
import {
	MAX_STORED_OPERATIONS,
	PreparedRecordingMetadataSchema,
} from "./recording-operation.js"
import {
	DiscoveryAliasEntrySchema,
	DiscoverySchema,
	ObservationSchema,
} from "./schemas.js"
import {
	deadlineSliceClock,
	SCANNER_LOAD_SLICE_ITEMS,
	type SliceClock,
} from "./slices.js"

// One item, never the whole file. Match the journal's maximum mutation size.
export const SNAPSHOT_ITEM_BYTES = 64 * 1024 * 1024
const rows = {
	discoveries: DiscoverySchema,
	observations: ObservationSchema,
	corrections: z.object({ sourceId: z.string().min(1), hz: z.number() }),
	aliases: DiscoveryAliasEntrySchema,
	recordingOperations: PreparedRecordingMetadataSchema,
	heldRecordings: HeldRecordingEntrySchema,
}
type Column = keyof typeof rows
const scalars = {
	recovered: z.literal(true),
	version: z.literal(SCANNER_STATE_FILE_VERSION),
	lastSeq: z.number().int().nonnegative(),
	savedAt: z.string(),
	heldOverflow: HeldOverflowSchema,
}
function invalid(reason: string): never {
	throw new WaveKitError(
		`Invalid scanner snapshot: ${reason}`,
		"SCANNER_PERSIST_FAILED",
	)
}

export function checkItemBytes(
	bytes: number,
	limit = SNAPSHOT_ITEM_BYTES,
): void {
	if (bytes > limit) invalid("item too large")
}

/** Check each array as it arrives, including uniqueness within each id space. */
export function rowValidator(key: Column) {
	const ids = new Set<string>()
	let index = 0
	return (value: unknown) => {
		const path = [key, index++]
		if (key === "discoveries" || key === "observations") {
			const record = rows[key].parse(value, { path })
			if (ids.has(record.id)) invalid(`duplicate id in ${key}`)
			ids.add(record.id)
			return record
		}
		if (key === "recordingOperations") {
			const record = PreparedRecordingMetadataSchema.parse(value, { path })
			if (index > MAX_STORED_OPERATIONS || ids.has(record.operationId))
				invalid("too many or duplicate recording operations")
			ids.add(record.operationId)
			return record
		}
		if (key === "heldRecordings" && index > HELD_RECORDINGS_MAX)
			invalid("too many held recordings")
		return rows[key].parse(value, { path })
	}
}

type Phase = "open" | "key" | "array" | "item" | "scalar" | "after" | "done"
type RecordSink = (
	key: "discoveries" | "observations",
	value: unknown,
	text: string,
) => void

type Chunks = AsyncIterable<Uint8Array> | Iterable<Uint8Array>
interface ReadOptions {
	clock?: SliceClock
	maxItemBytes?: number
	sink?: RecordSink
	progress?: () => void
}

/** The startup probe also understands future layouts with version last. Skip unrelated
 * values by depth, without buffering them or interpreting them as current records. */
export async function readSnapshotVersion(
	chunks: Chunks,
	progress = () => {},
): Promise<number> {
	const { fields } = await scan(chunks, { progress }, true)
	return z.number().int().parse(fields["version"])
}

/**
 * A sink takes ownership of records as they arrive and must discard them on failure.
 * Only EOF authorizes lastSeq. Reject duplicate root keys and invalid UTF-8.
 */
export async function readSnapshotParts(
	chunks: Chunks,
	options: ReadOptions = {},
): Promise<{ data: StoreSnapshot & { lastSeq: number }; bytes: number }> {
	const { fields, bytes } = await scan(chunks, options, false)
	for (const name of [
		"version",
		"savedAt",
		"lastSeq",
		"discoveries",
		"observations",
	])
		if (!Object.hasOwn(fields, name)) invalid(`missing ${name}`)
	delete fields["version"]
	delete fields["savedAt"]
	fields["corrections"] ??= []
	fields["recordingOperations"] ??= []
	return {
		data: fields as unknown as StoreSnapshot & { lastSeq: number },
		bytes,
	}
}

async function scan(
	chunks: Chunks,
	{
		clock = deadlineSliceClock(),
		maxItemBytes = SNAPSHOT_ITEM_BYTES,
		sink,
		progress,
	}: ReadOptions,
	probe: boolean,
) {
	const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true })
	const fields: Record<string, unknown> = {}
	let phase: Phase = "open"
	let key = ""
	let validate: ReturnType<typeof rowValidator>
	let empty = true
	let skip = false
	let rowCount = 0
	let depth = 0,
		bytes = 0,
		size = 0
	let quoted = false,
		escaped = false
	const parts: string[] = []
	function keep(text: string): void {
		if (skip) return
		size += Buffer.byteLength(text)
		checkItemBytes(size, maxItemBytes)
		parts.push(text)
	}
	for await (const chunk of chunks) {
		progress?.()
		bytes += chunk.byteLength
		const text = decoder.decode(chunk, { stream: true })
		let start = 0
		for (let i = 0; i < text.length; i++) {
			if ((i & 16383) === 0 && clock.due()) await clock.yield()
			const ch = text[i]
			if (quoted) {
				if (escaped) escaped = false
				else if (ch === "\\") escaped = true
				else if (ch === '"') quoted = false
				continue
			}
			if (start === i && !parts.length) {
				if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
					start++
					continue
				}
				if (
					phase === "open" ||
					phase === "array" ||
					phase === "after" ||
					phase === "done"
				) {
					if (phase === "open" && ch === "{") phase = "key"
					else if (phase === "array" && ch === "[") {
						phase = "item"
						empty = true
					} else if (phase === "after" && ch === ",") phase = "key"
					else if (phase === "after" && ch === "}") phase = "done"
					else invalid("unexpected delimiter")
					start++
					continue
				}
				if (phase === "item" && empty && ch === "]") {
					phase = "after"
					start++
					continue
				}
			}
			if (ch === '"') quoted = true
			else if (ch === "{" || ch === "[") depth++
			else if (depth && (ch === "}" || ch === "]")) depth--
			else if (
				!depth &&
				(ch === "," || ch === ":" || ch === "}" || ch === "]")
			) {
				keep(text.slice(start, i))
				const token = parts.length === 1 ? parts[0]! : parts.join("")
				parts.length = 0
				size = 0
				start = i + 1
				const value: unknown = skip ? null : JSON.parse(token)
				if (phase === "key" && ch === ":") {
					if (typeof value !== "string" || Object.hasOwn(fields, value))
						invalid("invalid or duplicate key")
					key = value
					if (probe) {
						skip = key !== "version"
						phase = "scalar"
					} else if (Object.hasOwn(rows, key)) {
						fields[key] = []
						validate = rowValidator(key as Column)
						phase = "array"
					} else if (Object.hasOwn(scalars, key)) phase = "scalar"
					else invalid("unknown key")
				} else if (phase === "item" && (ch === "," || ch === "]")) {
					const row = validate!(value)
					if (sink && (key === "discoveries" || key === "observations"))
						sink(key, row, token)
					else (fields[key] as unknown[]).push(row)
					empty = false
					if (ch === "]") phase = "after"
					if (++rowCount % SCANNER_LOAD_SLICE_ITEMS === 0 || clock.due())
						await clock.yield()
				} else if (phase === "scalar" && (ch === "," || ch === "}")) {
					if (probe) {
						if (!skip) {
							fields["version"] = value
							return { fields, bytes }
						}
						skip = false
					} else
						fields[key] = scalars[key as keyof typeof scalars].parse(value, {
							path: [key],
						})
					phase = ch === "," ? "key" : "done"
				} else invalid("unexpected value")
			}
		}
		if (start < text.length) keep(text.slice(start))
	}
	decoder.decode()
	if (phase !== "done") invalid("unexpected EOF")
	return { fields, bytes }
}
