// Recordings without a clear voice fold into one quiet line at their place (ui/quiet-folds.ts), in Activity
// and in Recordings: nothing leaves the list, a row in use stays a row, and a live list never shuffles.
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import type {
	ActivitySummary,
	RecordingInventoryItem,
} from "@wavekit/api-types"

import { foldActivity, isQuietRow } from "../../src/features/activity/fold.ts"
import { activityQueue } from "../../src/features/activity/playback.ts"
import {
	estimateCardHeight,
	estimateHeight,
	stackEntries,
} from "../../src/features/activity/rows.ts"
import { stackAction } from "../../src/features/activity/ActivityList.tsx"
import {
	dayEntries,
	isQuietRecording,
	sameDay,
} from "../../src/features/recordings/model.ts"
import {
	foldQuiet,
	isQuietLine,
	quietSpan,
	quietText,
} from "../../src/ui/quiet-folds.ts"
import type { QuietFoldRules, QuietMemory } from "../../src/ui/quiet-folds.ts"

interface Item {
	id: string
	quiet: boolean
	day?: number
}
/** "a b* c*": `*` marks a row without a clear voice. */
const items = (text: string): Item[] =>
	text.split(" ").map(t => ({ id: t.replace("*", ""), quiet: t.includes("*") }))
const rules = (shown: string[] = []): QuietFoldRules<Item> => ({
	keyOf: i => i.id,
	isQuiet: i => i.quiet,
	shown: i => shown.includes(i.id),
})
const draw = (
	list: Item[],
	o: {
		shown?: string[]
		open?: string[]
		before?: QuietMemory
		hold?: boolean
	} = {},
) => {
	const out = foldQuiet(list, rules(o.shown), new Set(o.open), o.before, o.hold)
	return {
		memory: out.memory,
		keys: out.entries.flatMap(e => (e.type === "line" ? [e.key] : [])),
		text: out.entries
			.map(e =>
				e.type === "line"
					? `[${e.items.length}${e.open ? " open" : ""}]`
					: e.quiet
						? `${e.item.id}~`
						: e.item.id,
			)
			.join(" "),
	}
}

describe("the quiet line", () => {
	it("stands for two neighbours or more, where they are; a lone one stays a row", () => {
		expect(draw(items("a b* c* d e* f g* h* i*")).text).toBe("a [2] d e~ f [3]")
		expect(draw([]).text).toBe("")
		expect(draw(items("a* b*")).text).toBe("[2]")
	})

	it("opens where it is, every row in its place, and closes again", () => {
		const list = items("a b* c* d* e")
		expect(draw(list, { open: ["c"] }).text).toBe("a [3 open] b~ c~ d~ e")
		expect(draw(list).text).toBe("a [3] e")
	})

	it("keeps its count and draws a row in use right below it", () => {
		expect(draw(items("a b* c* d* e"), { shown: ["c"] }).text).toBe(
			"a [3] c~ e",
		)
	})

	it("keeps its key as the run grows at either end, or loses its first row", () => {
		const first = draw(items("a c* d* e"))
		const live = draw(items("b* c* d* e"), { before: first.memory })
		expect(live.keys).toEqual(first.keys)
		expect(live.text).toBe("[3] e")
		const older = draw(items("b* c* d* e* f*"), { before: live.memory })
		expect(older.keys).toEqual(first.keys)
		const gone = draw(items("d* e* f*"), { before: older.memory })
		expect(gone.keys).toEqual(first.keys)
		expect(isQuietLine(first.keys[0] ?? null)).toBe(true)
		expect(isQuietLine("c")).toBe(false)
	})

	it("gives each line its own key however a run grew and split, so each one opens", () => {
		const one = draw(items("c* d*"))
		const grown = draw(items("a* b* x* c* d*"), { before: one.memory })
		expect(grown.keys).toEqual(one.keys)
		const two = draw(items("a* b* x c* d*"), { before: grown.memory })
		expect(two.text).toBe("[2] x [2]")
		expect(new Set(two.keys).size).toBe(2)
		expect(two.keys[1]).toBe(one.keys[0])
		expect(
			draw(items("a* b* x c* d*"), { before: two.memory, open: ["c", "d"] })
				.text,
		).toBe("[2] x [2 open] c~ d~")
	})

	it("no line has another's key, over random lists that split, join and grow", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.array(fc.record({ id: fc.nat(30), quiet: fc.boolean() }), {
						maxLength: 30,
					}),
					{ maxLength: 6 },
				),
				fc.boolean(),
				(states, hold) => {
					let before: QuietMemory | undefined
					for (const state of states) {
						const list = [...new Map(state.map(i => [i.id, i])).values()]
						const out = draw(
							list.map(i => ({ id: `r${i.id}`, quiet: i.quiet })),
							{ hold, ...(before ? { before } : {}) },
						)
						expect(new Set(out.keys).size).toBe(out.keys.length)
						before = out.memory
					}
				},
			),
			{ numRuns: 200 },
		)
	})

	describe("while the pointer or the focus is in the list", () => {
		it("a row alone does not fold when a neighbour arrives or a page extends it; it folds after", () => {
			const before = draw(items("a* x")).memory
			const live = draw(items("b* a* x"), { before, hold: true })
			expect(live.text).toBe("b~ a~ x")
			const more = draw(items("n* b* a* x"), {
				before: live.memory,
				hold: true,
			})
			expect(more.text).toBe("n~ b~ a~ x")
			expect(draw(items("n* b* a* x"), { before: more.memory }).text).toBe(
				"[3] x",
			)
			const last = draw(items("x a*")).memory
			// what the page brings below it may fold: the row on screen stays where it was
			expect(
				draw(items("x a* b* c* d*"), { before: last, hold: true }).text,
			).toBe("x a~ [3]")
		})

		it("a line there already takes the new one and keeps the rows drawn under it", () => {
			const before = draw(items("a* b* x"), { shown: ["b"] }).memory
			expect(draw(items("n* a* b* x"), { before, hold: true }).text).toBe(
				"[3] b~ x",
			)
			expect(draw(items("n* a* b* x"), { before }).text).toBe("[3] x")
		})
	})

	it("stays open when a new one joins it", () => {
		expect(draw(items("n* b* c* e"), { open: ["b", "c"] }).text).toBe(
			"[3 open] n~ b~ c~ e",
		)
	})

	it("says how many and over what time", () => {
		expect(quietText(12)).toBe("12 without a clear voice")
	})

	it("its times run from the earliest to the latest, whatever the order", () => {
		const text = (m: number) => `14:${String(m).padStart(2, "0")}`
		expect(quietSpan([20, 31, 2, 9], text)).toBe("14:02 – 14:31")
		expect(quietSpan([2, 2], text)).toBe("14:02")
		expect(quietSpan([], text)).toBe("")
	})

	it("loses no row of a list of many thousands, and folds it in a frame", () => {
		const many = Array.from({ length: 10_000 }, (_, i) => ({
			id: `r${i}`,
			quiet: i % 9 < 5,
		}))
		const at = performance.now()
		const out = foldQuiet(many, rules(), new Set())
		const ms = performance.now() - at
		const seen = out.entries.flatMap(e =>
			e.type === "line" ? e.items.map(i => i.id) : [e.item.id],
		)
		expect(seen).toEqual(many.map(i => i.id))
		// about 5 ms; the bound only catches a quadratic pass on a loaded machine
		expect(ms).toBeLessThan(500)
	})
})

describe("in Activity", () => {
	const T0 = Date.parse("2027-01-01T10:00:00.000Z")
	const row = (n: number, quiet: boolean): ActivitySummary => {
		const iso = new Date(T0 - n * 70_000).toISOString()
		return {
			eventId: `evt_${n}`,
			commitSeq: String(1000 - n),
			kind: "recording-change",
			producedAt: iso,
			receivedAt: iso,
			decoderId: null,
			sourceId: "rtl-0",
			protocol: "analog",
			category: "voice",
			frequencyHz: 149_525_000 + n * 12_500,
			entityKey: null,
			title: "FM transmission",
			fields: quiet
				? [{ key: "noClearVoice", label: "No clear voice", value: true }]
				: [],
			recording: { id: `rec_${n}`, durationMs: 4000 },
		}
	}
	const stacks = foldActivity([
		row(0, false),
		row(1, true),
		row(2, true),
		row(3, true),
		row(4, false),
	])
	const entries = (open: string[], shown: string[] = []) => {
		const folded = foldQuiet(
			stacks,
			{
				keyOf: s => s.key,
				isQuiet: s => isQuietRow(s.latest),
				shown: s => s.members.some(m => shown.includes(m.eventId)),
			},
			new Set(open),
		).entries
		return stackEntries(stacks, T0 + 120_000, new Set(), folded)
	}
	const kinds = (list: ReturnType<typeof entries>) =>
		list.map(e =>
			e.type === "stack"
				? `${e.stack.latest.eventId}${e.quiet === true ? "~" : ""}`
				: e.type,
		)

	it("reads the fact on a recording's row, never on a row without a recording", () => {
		expect(stacks.map(s => isQuietRow(s.latest))).toEqual([
			false,
			true,
			true,
			true,
			false,
		])
		const { recording: _, ...bare } = row(9, true)
		expect(isQuietRow(bare)).toBe(false)
	})

	it("never stacks two of them: the line, what it opens and Next are the same recordings", () => {
		const one = row(0, true)
		const near = (n: number): ActivitySummary => {
			const iso = new Date(T0 - 5_000 * n).toISOString()
			return { ...row(n, true), producedAt: iso, receivedAt: iso }
		}
		// two on one frequency five seconds apart, a third elsewhere
		const list = foldActivity([
			one,
			{ ...near(1), frequencyHz: one.frequencyHz },
			near(2),
		])
		const open = foldQuiet(
			list,
			{
				keyOf: s => s.key,
				isQuiet: s => isQuietRow(s.latest),
				shown: () => false,
			},
			new Set(list.map(s => s.key)),
		).entries
		const ids = ["rec_0", "rec_1", "rec_2"]
		expect(
			open.flatMap(e => (e.type === "line" ? [e.items.length] : [])),
		).toEqual([3])
		expect(
			open.flatMap(e =>
				e.type === "item" ? e.item.members.map(m => m.recording?.id) : [],
			),
		).toEqual(ids)
		expect(activityQueue(list).ids).toEqual(ids)
	})

	it("puts the line under its newest row's minute, and the minutes back when it opens", () => {
		expect(kinds(entries([]))).toEqual([
			"group",
			"evt_0",
			"group",
			"quiet",
			"group",
			"evt_4",
		])
		expect(kinds(entries([stacks[2]?.key ?? ""]))).toEqual([
			"group",
			"evt_0",
			"group",
			"quiet",
			"evt_1~",
			"group",
			"evt_2~",
			"group",
			"evt_3~",
			"group",
			"evt_4",
		])
	})

	it("shows the row a link opens, under its closed line", () => {
		expect(kinds(entries([], ["evt_2"]))).toContain("evt_2~")
		const keys = entries([], ["evt_2"]).map(e => e.key)
		expect(new Set(keys).size).toBe(keys.length)
	})

	it("opens with → and closes with ←, from a row under it too", () => {
		const closed = entries([]).find(e => e.type === "quiet")
		expect(stackAction(closed, 1)).toMatchObject({ open: true, line: true })
		expect(stackAction(closed, -1)).toBeNull()
		const list = entries([stacks[2]?.key ?? ""])
		const open = list.find(e => e.type === "quiet")
		expect(stackAction(open, 1)).toBeNull()
		const member = list.find(e => e.type === "stack" && e.quiet === true)
		expect(stackAction(member, -1)).toEqual({
			stackKey: open?.key,
			open: false,
			cursor: open?.key,
			line: true,
		})
		expect(stackAction(list[1], -1)).toBeNull()
	})

	it("guesses one height for the line in both layouts", () => {
		const line = entries([]).find(e => e.type === "quiet")
		expect(line && estimateHeight(line)).toBe(32)
		expect(line && estimateCardHeight(line)).toBe(32)
	})
})

describe("in Recordings", () => {
	const rec = (
		id: string,
		startedAt: string,
		noClearVoice?: boolean,
		content: RecordingInventoryItem["content"] = "unknown",
	) =>
		({
			id,
			startedAt,
			startedAtLocal: null,
			modifiedAt: startedAt,
			content,
			facts: noClearVoice === undefined ? null : { noClearVoice },
		}) as unknown as RecordingInventoryItem

	it("treats an older file, a clear voice and a named data message as any other", () => {
		const at = "2027-01-01T10:00:00"
		expect(isQuietRecording(rec("a", at))).toBe(false)
		expect(isQuietRecording(rec("a", at, false))).toBe(false)
		expect(isQuietRecording(rec("a", at, true, "pocsag"))).toBe(false)
		expect(isQuietRecording(rec("a", at, true))).toBe(true)
	})

	it("folds day by day and keeps every row's real position", () => {
		const list = [
			rec("a", "2027-01-01T10:00:00"),
			rec("b", "2027-01-01T09:00:00", true),
			rec("c", "2027-01-01T08:00:00", true),
			rec("d", "2026-12-31T23:00:00", true),
			rec("e", "2026-12-31T22:00:00", true),
			rec("f", "2026-12-31T21:00:00"),
		]
		const now = new Date("2027-01-01T12:00:00")
		const show = (shown: string[]) =>
			dayEntries(
				list,
				now,
				foldQuiet(
					list,
					{
						keyOf: r => r.id,
						isQuiet: isQuietRecording,
						together: sameDay,
						shown: r => shown.includes(r.id),
					},
					new Set(),
				).entries,
			).map(e =>
				e.type === "day"
					? e.label
					: e.type === "quiet"
						? `[${e.line.items.length}]`
						: `${e.item.id}#${e.position}`,
			)
		expect(show([])).toEqual(["Today", "a#1", "[2]", "Yesterday", "[2]", "f#6"])
		expect(show(["e"])).toEqual([
			"Today",
			"a#1",
			"[2]",
			"Yesterday",
			"[2]",
			"e#5",
			"f#6",
		])
	})
})
