/**
 * Streaming read of the scanner journal at load (`journal/observations-YYYYMMDD.jsonl` and the
 * day's later parts `observations-YYYYMMDD-NNNN.jsonl`). Each file is read in 256 KiB chunks and
 * split into lines at the byte level; a line the snapshot already covers (its `{"seq":<n>,` prefix at or below `fromSeq`) is skipped without JSON.parse,
 * so a large day file the snapshot covers costs a byte scan instead of a 4 s parse. Uncovered
 * lines are parsed and validated, and every valid one is returned in seq order, past any missing
 * seq too (salvage: a gap left by a lost or corrupt line withholds nothing that can still be
 * applied; it only degrades recovery). Work between event-loop turns is bounded by a deadline
 * (`SliceClock`).
 */
import type { FileHandle } from "node:fs/promises"
import { open, truncate as truncateFile } from "node:fs/promises"
import { join } from "node:path"
import { WaveKitError } from "../../../utils/errors.js"
import type { Logger } from "../../../utils/logger.js"
import type { JournalEntry } from "./discovery-store.js"
import type { SliceClock } from "./slices.js"

/** Bytes per read: a 54 MiB day file is about 216 reads. */
export const JOURNAL_READ_CHUNK_BYTES = 256 * 1024
/**
 * A line longer than this is dropped as corrupt without buffering more of it. A written line is
 * smaller: the default journal backlog cap (32 MiB) charges 2 bytes per UTF-16 unit, so a line
 * passes it only below 16 Mi units, at most 3 UTF-8 bytes each: 48 MiB. 64 MiB leaves margin.
 */
export const JOURNAL_MAX_LINE_BYTES = 64 * 1024 * 1024
/**
 * Digits of a seq prefix read without JSON.parse: up to 15 (< 1e15, inside
 * Number.MAX_SAFE_INTEGER, 9.007e15). A longer number falls back to the full parse.
 */
const PREFIX_MAX_DIGITS = 15
/** `{"seq":` as bytes: what `ScannerPersistence.append` writes first on every line. */
const SEQ_PREFIX = Buffer.from('{"seq":', "utf8")
const NEWLINE = 0x0a
const COMMA = 0x2c
const DIGIT_0 = 0x30
const DIGIT_9 = 0x39

/**
 * The seq in a line's `{"seq":<n>,` prefix, or null when the line does not start that way (a
 * foreign writer, a corrupt line, a leading zero, more than 15 digits): the caller then parses
 * the whole line.
 */
export function prefixSeq(line: Buffer): number | null {
	const p = SEQ_PREFIX.length
	if (line.length <= p + 1) return null
	for (let i = 0; i < p; i++) if (line[i] !== SEQ_PREFIX[i]) return null
	if (line[p] === DIGIT_0) return null
	let n = 0
	let i = p
	for (; i < line.length && i - p <= PREFIX_MAX_DIGITS; i++) {
		const c = line[i]
		if (c === undefined || c < DIGIT_0 || c > DIGIT_9) break
		n = n * 10 + (c - DIGIT_0)
	}
	const digits = i - p
	if (digits === 0 || digits > PREFIX_MAX_DIGITS || line[i] !== COMMA)
		return null
	return n
}

export interface JournalFileInfo {
	name: string
	/**
	 * Highest seq in the file (covered lines by their prefix), 0 for none. An invalid line with a
	 * readable `{"seq":<n>,` prefix counts too, so a file of only invalid uncovered lines is not
	 * taken for covered (and pruned) by `pruneJournal`.
	 */
	maxSeq: number
	/** Bytes on disk after any torn-tail truncation. */
	bytes: number
	invalid?: true
	/** An unterminated line could have been a completed edit before truncation. */
	tornSeq?: number
}

export interface JournalRead {
	/** Every valid uncovered entry in seq order, entries past a gap included. */
	entries: JournalEntry[]
	/** Highest seq of a valid line (covered lines by their prefix) in any file, 0 for none. */
	maxSeq: number
	/** Torn tails, invalid lines and differing duplicates. */
	dropped: number
	/** A complete line was invalid, contradicted another, or a sequence is missing.
	 * A torn final append alone can still be repaired after the startup checks. */
	incomplete: boolean
	/** Something was dropped or seqs are missing between `fromSeq` and the last entry. */
	degraded: boolean
	/** UTF-8 bytes (newline included) of the uncovered valid lines. */
	uncoveredBytes: number
	files: JournalFileInfo[]
	/**
	 * Seqs missing between `fromSeq + 1` and the last entry: the first one, how many in all and in
	 * how many runs; null when the entries are contiguous from `fromSeq + 1`.
	 */
	gap: { firstMissing: number; missing: number; runs: number } | null
	/** Some day file holds seqs below an earlier file's (the clock was set back). */
	outOfOrder: boolean
}

export interface JournalReadOptions {
	dir: string
	/** Journal file names oldest first, by day then part (`journalNamesInOrder` in persistence.ts). */
	names: readonly string[]
	/** lastSeq of the snapshot: lines at or below it are covered. */
	fromSeq: number
	/** JSON.parse + schema of one line; null when invalid. */
	parseLine: (line: string) => JournalEntry | null
	slice: SliceClock
	log: Logger
	readOnly?: boolean
	progress?: () => void
	/** Injectable for tests; `fs/promises.truncate` by default. */
	truncate?: (path: string, bytes: number) => Promise<void>
	chunkBytes?: number
	maxLineBytes?: number
}

/**
 * Reads every journal file; see the module comment. Never throws for bad content; I/O errors
 * propagate, except a listed file gone before it is opened (ENOENT: a prune deleted it), which is
 * skipped.
 */
export async function readJournalFiles(
	o: JournalReadOptions,
): Promise<JournalRead> {
	const chunkBytes = o.chunkBytes ?? JOURNAL_READ_CHUNK_BYTES
	const maxLineBytes = o.maxLineBytes ?? JOURNAL_MAX_LINE_BYTES
	const cut = o.truncate ?? ((path, bytes) => truncateFile(path, bytes))
	const bySeq = new Map<number, JournalEntry>()
	/** One read buffer for every file: lines are handled (or the carry copied) before the next read. */
	const chunk = Buffer.allocUnsafe(chunkBytes)
	const files: JournalFileInfo[] = []
	let maxSeq = 0
	let dropped = 0
	let tornTails = 0
	let uncoveredBytes = 0
	let outOfOrder = false
	/** Highest seq of the files read so far (out-of-order detection). */
	let previousMax = 0
	let previousHeld = 0

	for (const name of o.names) {
		const path = join(o.dir, name)
		let fileMax = 0
		/** fileMax plus the prefix seq of invalid lines: what the file still holds for pruning. */
		let fileHeld = 0
		let fileMin = Number.POSITIVE_INFINITY
		let invalid = 0
		let conflicting = false
		let tornSeq: number | null = null
		const handleLine = (line: Buffer): void => {
			const prefixed = prefixSeq(line)
			if (prefixed !== null && prefixed <= o.fromSeq) {
				fileMax = Math.max(fileMax, prefixed)
				fileMin = Math.min(fileMin, prefixed)
				return
			}
			const parsed = o.parseLine(line.toString("utf8"))
			if (prefixed !== null) fileHeld = Math.max(fileHeld, prefixed)
			if (parsed === null || (prefixed !== null && parsed.seq !== prefixed)) {
				// Even when a damaged line lost its prefix, do not reuse the next
				// number in this part for the first edit after recovery.
				if (prefixed === null)
					fileHeld = Math.max(fileHeld, fileMax, previousHeld) + 1
				invalid++
				return
			}
			fileMax = Math.max(fileMax, parsed.seq)
			fileMin = Math.min(fileMin, parsed.seq)
			if (parsed.seq <= o.fromSeq) return
			const previous = bySeq.get(parsed.seq)
			if (previous === undefined) {
				bySeq.set(parsed.seq, parsed)
				uncoveredBytes += line.length + 1
			} else if (JSON.stringify(previous) !== JSON.stringify(parsed)) {
				conflicting = true
				// The same seq twice with different content: neither is trusted more; keep the first.
				dropped++
			}
		}
		let handle: FileHandle
		try {
			handle = await open(path, "r")
		} catch (err) {
			if (errnoCode(err) === "ENOENT") continue
			throw err
		}
		let size = 0
		/** Byte offset just past the last newline: what a torn tail is cut back to. */
		let lastNewlineEnd = 0
		try {
			/** The start of a line spanning reads, copied out of the reused buffer; joined once at its newline. */
			let carry: Buffer[] = []
			let carryBytes = 0
			let carryOversize = false
			// A zero read proves EOF only at the known length. Never repair a short read.
			const info = await handle.stat()
			if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0)
				throw new WaveKitError("No journal size", "SCANNER_PERSIST_FAILED")
			while (size < info.size) {
				const { bytesRead } = await handle.read(chunk, 0, chunkBytes, size)
				if (bytesRead === 0 || size + bytesRead > info.size)
					throw new WaveKitError("Short journal", "SCANNER_PERSIST_FAILED")
				o.progress?.()
				const data = chunk.subarray(0, bytesRead)
				let start = 0
				for (;;) {
					const nl = data.indexOf(NEWLINE, start)
					if (nl < 0) break
					lastNewlineEnd = size + nl + 1
					const piece = data.subarray(start, nl)
					if (carryOversize || carryBytes + piece.length > maxLineBytes) {
						fileHeld = Math.max(fileHeld, fileMax, previousHeld) + 1
						invalid++
					} else if (carryBytes + piece.length > 0)
						handleLine(
							carryBytes === 0
								? piece
								: Buffer.concat([...carry, piece], carryBytes + piece.length),
						)
					carry = []
					carryBytes = 0
					carryOversize = false
					start = nl + 1
					if (o.slice.due()) await o.slice.yield()
				}
				if (start < bytesRead) {
					const rest = bytesRead - start
					if (carryOversize || carryBytes + rest > maxLineBytes) {
						carry = []
						carryBytes = 0
						carryOversize = true
					} else {
						carry.push(Buffer.from(data.subarray(start)))
						carryBytes += rest
					}
				}
				size += bytesRead
			}
			if (carryBytes > 0 || carryOversize) {
				// Inspect only the bounded sequence prefix, even when split across reads.
				const prefixBytes = SEQ_PREFIX.length + PREFIX_MAX_DIGITS + 1
				if (!carryOversize)
					tornSeq = prefixSeq(
						Buffer.concat(carry, Math.min(carryBytes, prefixBytes)),
					)
				tornTails++
				dropped++
				o.log.warn(
					{ file: path, tornBytes: size - lastNewlineEnd },
					"Dropping a torn final journal line",
				)
			}
		} finally {
			await handle.close()
		}
		if (size > lastNewlineEnd && !o.readOnly) {
			await cut(path, lastNewlineEnd)
			size = lastNewlineEnd
		}
		if (invalid > 0) {
			dropped += invalid
			o.log.warn(
				{ file: path, lines: invalid },
				"Skipping invalid journal lines",
			)
		}
		if (fileMin < previousMax) outOfOrder = true
		previousMax = Math.max(previousMax, fileMax)
		previousHeld = Math.max(previousHeld, fileMax, fileHeld)
		maxSeq = Math.max(maxSeq, fileMax)
		files.push({
			name,
			maxSeq: Math.max(fileMax, fileHeld),
			bytes: size,
			...(tornSeq !== null && tornSeq > o.fromSeq ? { tornSeq } : {}),
			...(invalid || conflicting ? { invalid: true as const } : {}),
		})
	}

	let seqs = [...bySeq.keys()]
	if (outOfOrder) {
		o.log.info(
			{ files: o.names.length },
			"Journal day files are out of seq order (clock set back); sorting the uncovered tail",
		)
		seqs = seqs.sort((a, b) => a - b)
	} else if (!isAscending(seqs)) {
		// Within one file: never written that way, but sorted rather than replayed out of order.
		outOfOrder = true
		seqs = seqs.sort((a, b) => a - b)
	}
	const entries: JournalEntry[] = []
	let gap: JournalRead["gap"] = null
	let expected = o.fromSeq + 1
	for (const seq of seqs) {
		if (seq !== expected) {
			// seq > expected: the keys are distinct, sorted and above fromSeq.
			if (gap === null) gap = { firstMissing: expected, missing: 0, runs: 0 }
			gap.missing += seq - expected
			gap.runs++
		}
		const found = bySeq.get(seq)
		if (found !== undefined) entries.push(found)
		expected = seq + 1
		if (o.slice.due()) await o.slice.yield()
	}
	if (gap !== null) {
		o.log.warn(
			{
				firstMissing: gap.firstMissing,
				missing: gap.missing,
				runs: gap.runs,
				replayed: entries.length,
			},
			"Scanner journal has missing seqs; replaying every valid entry past them",
		)
	}
	return {
		entries,
		maxSeq,
		dropped,
		incomplete: gap !== null || dropped > tornTails,
		degraded: gap !== null || dropped > 0,
		uncoveredBytes,
		files,
		gap,
		outOfOrder,
	}
}

function errnoCode(err: unknown): string | undefined {
	return err instanceof Error && "code" in err && typeof err.code === "string"
		? err.code
		: undefined
}

function isAscending(seqs: readonly number[]): boolean {
	for (let i = 1; i < seqs.length; i++) {
		const a = seqs[i - 1]
		const b = seqs[i]
		if (a === undefined || b === undefined || b <= a) return false
	}
	return true
}
