import {
	DISCOVERY_NEAR_DEFAULT_TOLERANCE_HZ,
	RECORDING_INVENTORY_ID,
	RECORDING_INVENTORY_KINDS,
	RECORDINGS_CURSOR_MAX_LENGTH,
	RECORDINGS_NEAR_MAX_TOLERANCE_HZ,
	RECORDINGS_PAGE_LIMIT_DEFAULT,
	RECORDINGS_PAGE_LIMIT_MAX,
	RECORDINGS_QUERY_TEXT_MAX,
} from "@wavekit/api-types"
import type {
	RecordingInventoryItem,
	RecordingInventoryKind,
	RecordingSort,
	RecordingGroupSort,
} from "@wavekit/api-types"
import { z } from "zod"

export interface InventoryEntry {
	mtimeMs: number
	item: RecordingInventoryItem
}

export type CursorValue = z.infer<typeof CursorSchema>
export type GroupCursor = z.infer<typeof GroupCursorSchema>

export interface NormalisedQuery {
	limit: number
	cursor: CursorValue | null
	sort: RecordingSort
	groupSort: RecordingGroupSort | null
	groupCursor: GroupCursor | null
	groupHz: number | "unknown" | null
	kind: RecordingInventoryKind | null
	decoderId: string | null
	kept: boolean | null
	/** False: copies (a scanner analog file whose copy sidecar names a listed root) are left out. */
	copies: boolean
	discoveryId: string | null
	talkgroup: string | null
	source: string | null
	minHz: number | null
	maxHz: number | null
	/** A channel frequency (integer Hz): recordings whose rounded `frequencyHz` equals it. */
	channelHz: number | null
	/** With `nearToleranceHz`: recordings whose `frequencyHz` lies within it of this. */
	nearHz: number | null
	nearToleranceHz: number | null
	sinceMs: number | null
	untilMs: number | null
	/** Lower-cased. */
	q: string | null
}

const DateCursor = z
	.object({
		m: z.number().finite(),
		i: z.string().regex(RECORDING_INVENTORY_ID),
	})
	.strict()
const CursorSchema = z.union([
	DateCursor,
	DateCursor.extend({
		s: z.enum(["frequency", "duration"]),
		v: z.number().finite().nonnegative().nullable(),
	}),
])
const GroupCursorSchema = z
	.object({
		g: z.enum(["latest", "count", "frequency"]),
		h: z.number().int().nonnegative().nullable(),
		v: z.number().finite(),
	})
	.strict()

/** Newest first, ties by id ascending (plain code-unit comparison). */
export function compareEntries(a: InventoryEntry, b: InventoryEntry): number {
	return cmp(a.mtimeMs, a.item.id, b.mtimeMs, b.item.id)
}

function cmp(am: number, ai: string, bm: number, bi: string): number {
	if (am !== bm) return am > bm ? -1 : 1
	if (ai === bi) return 0
	return ai < bi ? -1 : 1
}

/** Unknown values last for both directions. The original date/id order breaks ties. */
export function compareRows(a: CursorValue, b: CursorValue): number {
	if ("s" in a && "s" in b && a.v !== b.v) {
		if (a.v === null) return 1
		if (b.v === null) return -1
		return a.s === "frequency" ? a.v - b.v : b.v - a.v
	}
	return cmp(a.m, a.i, b.m, b.i)
}

export function encodeCursor(c: CursorValue | GroupCursor): string {
	return Buffer.from(JSON.stringify(c), "utf8").toString("base64url")
}

/** Alternate orders retain only the requested page. A discarded match means another page. */
export function rankedPage<K extends CursorValue | GroupCursor, T>(
	limit: number,
	cursor: K | null,
	compare: (a: K, b: K) => number,
) {
	const page: { key: K; value: T }[] = []
	let more = false
	return {
		offer(key: K, value: T) {
			if (cursor && compare(key, cursor) <= 0) return
			if (page.length === limit) {
				more = true
				if (compare(key, page[limit - 1]!.key) >= 0) return
				page.pop()
			}
			let lo = 0
			let hi = page.length
			while (lo < hi) {
				const mid = (lo + hi) >>> 1
				if (compare(key, page[mid]!.key) < 0) hi = mid
				else lo = mid + 1
			}
			page.splice(lo, 0, { key, value })
		},
		values: () => page.map(row => row.value),
		nextCursor: () => (more ? encodeCursor(page[limit - 1]!.key) : null),
	}
}

function cursorJson(s: string): unknown {
	try {
		if (typeof s !== "string") return null
		if (s.length === 0 || s.length > RECORDINGS_CURSOR_MAX_LENGTH) return null
		if (!/^[A-Za-z0-9_-]+$/.test(s)) return null
		return JSON.parse(Buffer.from(s, "base64url").toString("utf8"))
	} catch {
		return null
	}
}

export function decodeCursor(s: string): CursorValue | null {
	return CursorSchema.safeParse(cursorJson(s)).data ?? null
}

const QUERY_KEYS = new Set([
	"groupBy",
	"groupHz",
	"sort",
	"limit",
	"cursor",
	"kind",
	"decoderId",
	"kept",
	"copies",
	"discoveryId",
	"talkgroup",
	"source",
	"minHz",
	"maxHz",
	"channelHz",
	"nearHz",
	"toleranceHz",
	"since",
	"until",
	"q",
])

/** A scanner discovery id (as SCANNER_DISCOVERY_ID), at most 64 characters. */
const DISCOVERY_ID = /^d_[0-9A-Za-z]{1,62}$/
const DIGITS = /^\d{1,12}$/
/** ISO-8601 with a zone: `2026-11-14T10:00:00Z`, optional fraction, `Z` or `±hh:mm`. */
const ISO_ZONED =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/
/** Hz up to 1e12 (well past any receiver), integer, one value. */
const HZ_MAX = 1_000_000_000_000

function parseHz(v: unknown): number | null | undefined {
	if (v === undefined) return undefined
	let n: number
	if (typeof v === "number") n = v
	else if (typeof v === "string" && /^\d{1,13}$/.test(v)) n = Number(v)
	else return null
	return Number.isSafeInteger(n) && n >= 0 && n <= HZ_MAX ? n : null
}

function parseTime(v: unknown): number | null | undefined {
	if (v === undefined) return undefined
	if (typeof v !== "string" || !ISO_ZONED.test(v)) return null
	const ms = Date.parse(v)
	return Number.isFinite(ms) ? ms : null
}

/** The query with no parameter: the default page size, no cursor, no filter. */
export function defaultInventoryQuery(): NormalisedQuery {
	return {
		limit: RECORDINGS_PAGE_LIMIT_DEFAULT,
		cursor: null,
		sort: "date",
		groupSort: null,
		groupCursor: null,
		groupHz: null,
		kind: null,
		decoderId: null,
		kept: null,
		copies: true,
		discoveryId: null,
		talkgroup: null,
		source: null,
		minHz: null,
		maxHz: null,
		channelHz: null,
		nearHz: null,
		nearToleranceHz: null,
		sinceMs: null,
		untilMs: null,
		q: null,
	}
}

export function parseInventoryQuery(raw: unknown): NormalisedQuery | null {
	const q: NormalisedQuery = defaultInventoryQuery()
	if (raw === undefined || raw === null) return q
	if (typeof raw !== "object" || Array.isArray(raw)) return null
	const obj = raw as Record<string, unknown>
	for (const k of Object.keys(obj)) if (!QUERY_KEYS.has(k)) return null
	const get = (k: string): unknown => {
		if (!Object.hasOwn(obj, k)) return undefined
		return obj[k]
	}
	for (const k of QUERY_KEYS) {
		if (Array.isArray(get(k))) return null
	}
	const limit = get("limit")
	if (limit !== undefined) {
		let n: number
		if (typeof limit === "number") n = limit
		else if (typeof limit === "string" && /^[1-9]\d{0,2}$/.test(limit))
			n = Number(limit)
		else return null
		if (!Number.isInteger(n) || n < 1 || n > RECORDINGS_PAGE_LIMIT_MAX)
			return null
		q.limit = n
	}
	const groupBy = get("groupBy")
	const sort = get("sort")
	const groupHz = get("groupHz")
	if (groupBy !== undefined) {
		if (groupBy !== "frequency" || groupHz !== undefined) return null
		if (
			sort !== undefined &&
			sort !== "latest" &&
			sort !== "count" &&
			sort !== "frequency"
		)
			return null
		q.groupSort = sort ?? "latest"
	} else {
		if (
			sort !== undefined &&
			sort !== "date" &&
			sort !== "frequency" &&
			sort !== "duration"
		)
			return null
		q.sort = sort ?? "date"
		if (groupHz !== undefined) {
			const hz = groupHz === "unknown" ? groupHz : parseHz(groupHz)
			if (hz == null) return null
			q.groupHz = hz
		}
	}
	const cursor = get("cursor")
	if (cursor !== undefined) {
		if (typeof cursor !== "string") return null
		if (q.groupSort !== null) {
			const c = GroupCursorSchema.safeParse(cursorJson(cursor)).data
			if (!c || c.g !== q.groupSort) return null
			q.groupCursor = c
		} else {
			const c = decodeCursor(cursor)
			if (!c || ("s" in c ? c.s : "date") !== q.sort) return null
			q.cursor = c
		}
	}
	const kind = get("kind")
	if (kind !== undefined) {
		if (
			typeof kind !== "string" ||
			!RECORDING_INVENTORY_KINDS.includes(kind as RecordingInventoryKind)
		)
			return null
		q.kind = kind as RecordingInventoryKind
	}
	const decoderId = get("decoderId")
	if (decoderId !== undefined) {
		if (
			typeof decoderId !== "string" ||
			decoderId.length < 1 ||
			decoderId.length > 128
		)
			return null
		q.decoderId = decoderId
	}
	const kept = get("kept")
	if (kept !== undefined) {
		if (kept === true || kept === "true") q.kept = true
		else if (kept === false || kept === "false") q.kept = false
		else return null
	}
	const copies = get("copies")
	if (copies !== undefined) {
		if (copies === true || copies === "true") q.copies = true
		else if (copies === false || copies === "false") q.copies = false
		else return null
	}
	const discoveryId = get("discoveryId")
	if (discoveryId !== undefined) {
		if (typeof discoveryId !== "string" || !DISCOVERY_ID.test(discoveryId))
			return null
		q.discoveryId = discoveryId
	}
	for (const key of ["talkgroup", "source"] as const) {
		const v = get(key)
		if (v === undefined) continue
		if (typeof v !== "string" || !DIGITS.test(v)) return null
		q[key] = v
	}
	const minHz = parseHz(get("minHz"))
	const maxHz = parseHz(get("maxHz"))
	if (minHz === null || maxHz === null) return null
	if (minHz !== undefined) q.minHz = minHz
	if (maxHz !== undefined) q.maxHz = maxHz
	const channelHz = parseHz(get("channelHz"))
	const nearHz = parseHz(get("nearHz"))
	const toleranceHz = parseHz(get("toleranceHz"))
	if (channelHz === null || nearHz === null || toleranceHz === null) return null
	// One channel scope at a time; a tolerance means nothing without its centre.
	if (channelHz !== undefined && nearHz !== undefined) return null
	if (toleranceHz !== undefined && nearHz === undefined) return null
	if (
		toleranceHz !== undefined &&
		toleranceHz > RECORDINGS_NEAR_MAX_TOLERANCE_HZ
	)
		return null
	if (channelHz !== undefined) q.channelHz = channelHz
	if (nearHz !== undefined) {
		q.nearHz = nearHz
		q.nearToleranceHz = toleranceHz ?? DISCOVERY_NEAR_DEFAULT_TOLERANCE_HZ
	}
	const since = parseTime(get("since"))
	const until = parseTime(get("until"))
	if (since === null || until === null) return null
	if (since !== undefined) q.sinceMs = since
	if (until !== undefined) q.untilMs = until
	const text = get("q")
	if (text !== undefined) {
		if (
			typeof text !== "string" ||
			text.trim().length < 1 ||
			text.length > RECORDINGS_QUERY_TEXT_MAX
		)
			return null
		q.q = text.trim().toLowerCase()
	}
	return q
}

/** True when `e` sorts strictly after the cursor (it belongs to a later page). */
export function afterCursor(e: InventoryEntry, c: CursorValue | null): boolean {
	return c === null || cmp(e.mtimeMs, e.item.id, c.m, c.i) > 0
}

/**
 * One page of `sorted` (newest first): entries after the cursor that pass `keep` (default: the
 * kind and decoderId filters), at most `q.limit`, and the cursor of the next page.
 */
export function paginate<E extends InventoryEntry>(
	sorted: readonly E[],
	q: NormalisedQuery,
	keep: (e: E) => boolean = e =>
		(q.kind === null || e.item.kind === q.kind) &&
		(q.decoderId === null || e.item.decoderId === q.decoderId),
): {
	entries: E[]
	items: RecordingInventoryItem[]
	nextCursor: string | null
} {
	const entries: E[] = []
	let more = false
	for (const e of sorted) {
		if (!afterCursor(e, q.cursor)) continue
		if (!keep(e)) continue
		if (entries.length >= q.limit) {
			more = true
			break
		}
		entries.push(e)
	}
	const last = entries[entries.length - 1]
	return {
		entries,
		items: entries.map(e => e.item),
		nextCursor:
			more && last ? encodeCursor({ m: last.mtimeMs, i: last.item.id }) : null,
	}
}
