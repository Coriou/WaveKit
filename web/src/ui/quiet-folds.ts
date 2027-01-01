// Neighbouring rows that are quiet (recordings without a clear voice) as one line at their place, in the two
// virtual lists that show recordings (Activity, Recordings). Pure: a list gives its rows in order and gets
// back what to draw. Two or more neighbours are a run with one line, at the place of its newest row; a lone
// quiet row stays a row. The line counts the whole run, and a row in use (open, playing, under the cursor) is
// drawn right below it. While the pointer or the focus is in the list, no row it draws folds away. Nothing is
// taken out of the data: counts, the play queue and paging keep working on every row.
import { useCallback, useMemo, useRef, useState } from "react"
import type { FocusEvent } from "react"

/** One line for a run of quiet rows. */
export interface QuietLine<T> {
	type: "line"
	/** Stable while the run keeps one of its rows, whichever end it grows at. */
	key: string
	/** Every row of the run, in list order. */
	items: readonly T[]
	/** Where its first row is in the list. */
	index: number
	open: boolean
}

/** One row, drawn as itself. */
export interface QuietItem<T> {
	type: "item"
	item: T
	/** Where it is in the list. */
	index: number
	quiet: boolean
	/** The line of its run while that run is open: what closes it. */
	line: string | null
}

export type QuietEntry<T> = QuietLine<T> | QuietItem<T>

export interface QuietFoldRules<T> {
	keyOf: (item: T) => string
	isQuiet: (item: T) => boolean
	/** Rows that can share a line (the same day); all of them by default. */
	together?: (a: T, b: T) => boolean
	/** Rows drawn even in a closed run. */
	shown: (item: T) => boolean
}

/** A line's height, px (quiet-folds.css). */
export const QUIET_LINE_PX = 32

/** Key prefix of a line: no row's id starts with it. */
const LINE = "quiet:"

export function isQuietLine(key: string | null): boolean {
	return key?.startsWith(LINE) === true
}

/** What the last fold drew, so the next one moves nothing. */
export interface QuietMemory {
	/** Row key to the row its line is named after (one of the line's own rows, so no two lines share one). */
	anchors: ReadonlyMap<string, string>
	/** The quiet rows drawn as rows. */
	drawn: ReadonlySet<string>
}

const NOTHING: QuietMemory = { anchors: new Map(), drawn: new Set() }

/**
 * The rows with their quiet runs folded. `opened` holds rows' keys: a run is open when one of its rows is in
 * it. With `hold` (the pointer or the focus is in the list) every quiet row `before` drew stays drawn, and
 * one drawn outside a line joins none.
 */
export function foldQuiet<T>(
	items: readonly T[],
	rules: QuietFoldRules<T>,
	opened: ReadonlySet<string>,
	before: QuietMemory = NOTHING,
	hold = false,
): { entries: QuietEntry<T>[]; memory: QuietMemory } {
	const entries: QuietEntry<T>[] = []
	const anchors = new Map<string, string>()
	const drawn = new Set<string>()
	const put = (index: number, quiet: boolean, line: string | null) => {
		const item = items[index] as T
		if (quiet) drawn.add(rules.keyOf(item))
		entries.push({ type: "item", item, index, quiet, line })
	}
	const joins = (item: T) => {
		if (!rules.isQuiet(item)) return false
		if (!hold) return true
		const id = rules.keyOf(item)
		return before.anchors.has(id) || !before.drawn.has(id)
	}
	for (let i = 0; i < items.length; ) {
		let end = i
		while (
			end < items.length &&
			joins(items[end] as T) &&
			(end === i ||
				rules.together?.(items[end - 1] as T, items[end] as T) !== false)
		)
			end += 1
		if (end - i < 2) {
			put(i, rules.isQuiet(items[i] as T), null)
			i += 1
			continue
		}
		const run = items.slice(i, end)
		const ids = run.map(rules.keyOf)
		const own = new Set(ids)
		// named after one of its own rows: the one it had while still here, else its oldest
		let anchor = ids.at(-1) as string
		for (const id of ids) {
			const had = before.anchors.get(id)
			if (had === undefined || !own.has(had)) continue
			anchor = had
			break
		}
		for (const id of ids) anchors.set(id, anchor)
		const key = `${LINE}${anchor}`
		const open = ids.some(id => opened.has(id))
		entries.push({ type: "line", key, items: run, index: i, open })
		run.forEach((it, k) => {
			if (
				open ||
				rules.shown(it) ||
				(hold && before.drawn.has(ids[k] as string))
			)
				put(i + k, true, open ? key : null)
		})
		i = end
	}
	return { entries, memory: { anchors, drawn } }
}

/** "12 without a clear voice". */
export function quietText(count: number): string {
	return `${count} without a clear voice`
}

/** "14:02 – 14:31" over the run's times (epoch ms, any order); one time when they read the same. */
export function quietSpan(
	times: readonly number[],
	text: (ms: number) => string,
): string {
	let first = Infinity
	let last = -Infinity
	for (const t of times) {
		if (t < first) first = t
		if (t > last) last = t
	}
	if (first > last) return ""
	const from = text(first)
	const to = text(last)
	return from === to ? to : `${from} – ${to}`
}

export interface QuietFolds<T> {
	entries: readonly QuietEntry<T>[]
	/** Opens or closes a line (null: the other way). */
	setOpen: (key: string, open: boolean | null) => void
	/** For the list's element: while the pointer or the focus is in it, no row it draws folds away. */
	hold: {
		onPointerEnter: () => void
		onPointerLeave: () => void
		onFocus: () => void
		onBlur: (e: FocusEvent<HTMLElement>) => void
	}
}

/** foldQuiet kept over a live list. `rules` must be memoised; `opened` is the list's own state. */
export function useQuietFolds<T>(
	items: readonly T[],
	rules: QuietFoldRules<T>,
	opened: ReadonlySet<string>,
	setOpened: (next: ReadonlySet<string>) => void,
): QuietFolds<T> {
	const memory = useRef<QuietMemory>(NOTHING)
	const inside = useRef({ pointer: false, focus: false })
	const [left, setLeft] = useState(0)
	const entries = useMemo(() => {
		void left // the pointer and the focus left: what they held folds
		// an empty list takes its element away: the pointer and the focus leave without saying so
		if (items.length === 0) inside.current = { pointer: false, focus: false }
		const { pointer, focus } = inside.current
		const out = foldQuiet(
			items,
			rules,
			opened,
			memory.current,
			pointer || focus,
		)
		memory.current = out.memory
		return out.entries
	}, [items, rules, opened, left])
	const setOpen = useCallback(
		(key: string, want: boolean | null) => {
			const line = entries.find(e => e.type === "line" && e.key === key)
			if (line?.type !== "line") return
			const open = want ?? !line.open
			if (open === line.open) return
			const next = new Set(opened)
			const drawn = new Set(memory.current.drawn)
			for (const it of line.items) {
				const id = rules.keyOf(it)
				if (open) next.add(id)
				else {
					next.delete(id)
					drawn.delete(id)
				}
			}
			memory.current = { ...memory.current, drawn }
			setOpened(next)
		},
		[entries, opened, rules, setOpened],
	)
	const hold = useMemo(() => {
		const set = (part: "pointer" | "focus", on: boolean) => {
			inside.current[part] = on
			if (!inside.current.pointer && !inside.current.focus) setLeft(n => n + 1)
		}
		return {
			onPointerEnter: () => set("pointer", true),
			onPointerLeave: () => set("pointer", false),
			onFocus: () => set("focus", true),
			onBlur: (e: FocusEvent<HTMLElement>) => {
				if (!e.currentTarget.contains(e.relatedTarget)) set("focus", false)
			},
		}
	}, [])
	return { entries, setOpen, hold }
}
