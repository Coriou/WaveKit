import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { OlderFoot } from "../../src/features/activity/OlderFoot.tsx"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ActivitySearchPage, ActivitySummary } from "@wavekit/api-types"
import { ApiClient } from "../../src/data/api-client.ts"
import {
	ActivityFeed,
	compareSeq,
	mergeNewest,
	queryParams,
} from "../../src/data/activity-feed.ts"
import { EventsClient } from "../../src/data/events-client.ts"
import { recordingName } from "../../src/data/recording-names.ts"
import { fakeSockets } from "./fake-socket.ts"

const T0 = Date.parse("2026-10-17T08:00:00.000Z")

function summary(
	seq: number,
	over: Partial<ActivitySummary> = {},
): ActivitySummary {
	const iso = new Date(T0 + seq * 1000).toISOString()
	return {
		eventId: `evt_${seq}`,
		commitSeq: String(seq),
		kind: "decoder-reception",
		producedAt: iso,
		receivedAt: iso,
		decoderId: "pocsag",
		sourceId: "pi",
		protocol: "pocsag",
		category: "paging",
		frequencyHz: 160_450_000,
		entityKey: `pocsag:${seq}`,
		title: `Capcode ${seq}`,
		fields: [],
		...over,
	}
}

function page(
	items: ActivitySummary[],
	next: string | null,
	top: number,
): ActivitySearchPage {
	return {
		items,
		nextPageToken: next,
		replayCursor: `c:${top}`,
		snapshot: { lowBarrier: "0", highWater: String(top), expiresAt: "x" },
		searchCoverage: "bounded-projection",
	}
}

function setup(pages: (url: string) => unknown) {
	const urls: string[] = []
	const api = new ApiClient({
		fetch: async url => {
			urls.push(url)
			const body = await pages(url)
			return body instanceof Response
				? body
				: new Response(JSON.stringify(body))
		},
	})
	const sockets = fakeSockets()
	const events = new EventsClient({ createSocket: sockets.factory })
	events.connect()
	sockets.last().open()
	const feed = new ActivityFeed(api, events, { flushMs: 50, id: "t" })
	const subscribes = () =>
		sockets
			.last()
			.sent.filter(
				m => (m as { type?: string }).type === "activity:subscribe",
			) as {
			id: string
			cursor?: string
			query: unknown
		}[]
	const push = (id: string, items: ActivitySummary[]) =>
		sockets.last().receive({
			type: "activity:records",
			channel: "activity",
			data: { id, items, scannedThrough: "9", cursor: "c:9" },
		})
	const rename = (...data: string[]) =>
		sockets
			.last()
			.receive({ type: "activity:renamed", channel: "activity", data })
	return { api, urls, sockets, events, feed, subscribes, push, rename }
}

afterEach(() => {
	vi.useRealTimers()
})

describe("activity feed helpers", () => {
	it("orders decimal commit sequences without number precision", () => {
		expect(compareSeq("9", "10")).toBeLessThan(0)
		expect(compareSeq("9007199254740993", "9007199254740992")).toBeGreaterThan(
			0,
		)
		expect(compareSeq("42", "42")).toBe(0)
	})

	it("merges newest first, drops duplicates and caps the list", () => {
		const list = [summary(3), summary(2)]
		const merged = mergeNewest(list, [summary(4), summary(3), summary(1)])
		expect(merged.map(i => i.commitSeq)).toEqual(["4", "3", "2", "1"])
		expect(mergeNewest(merged, [summary(5)], 2).map(i => i.commitSeq)).toEqual([
			"5",
			"4",
		])
	})

	it("checks only the newest sequence on a single leading arrival, still rejecting a replay at the tail", () => {
		let reads = 0
		const list = Array.from({ length: 877 }, (_, i) => ({
			...summary(877 - i),
			get commitSeq() {
				reads++
				return String(877 - i)
			},
		}))
		const next = summary(878)
		const merged = mergeNewest(list, [next])
		expect(reads).toBe(1)
		expect(merged).toHaveLength(878)
		expect(merged[0]).toBe(next)
		expect(merged[877]).toBe(list[876])
		expect(mergeNewest(list, [summary(879, { eventId: "evt_1" })], 1)[0]).toBe(
			list[0],
		)
		expect(mergeNewest(list, [next], 0)).toEqual([])
	})

	it("keeps stable ties and inserts a late arrival in sequence order", () => {
		const held = [summary(3), summary(1)]
		const tie = summary(3, { eventId: "tie" })
		expect(mergeNewest(held, [tie])).toEqual([tie, ...held])
		expect(mergeNewest(held, [summary(2)])).toEqual([
			summary(3),
			summary(2),
			summary(1),
		])
	})

	it("writes the core's flat query parameters", () => {
		expect(
			queryParams({
				categories: ["voice", "paging"],
				frequencyHz: { min: 1, max: 2 },
				entityKey: "pocsag:1",
				text: "",
			}),
		).toEqual({
			categories: "voice,paging",
			frequencyMin: 1,
			frequencyMax: 2,
			entityKey: "pocsag:1",
		})
	})
})

describe("older pages of Activity with audio", () => {
	const foot = (feed: ActivityFeed) =>
		renderToStaticMarkup(createElement(OlderFoot, { feed }))
	const call = (n: number) =>
		summary(n, { recording: { id: `dsd~${n}.wav`, durationMs: 4000 } })

	it("list: ten continuations, then Load older reaches the call", async () => {
		const { feed, urls } = setup(url => {
			const n = Number(new URL(url, "http://rx").searchParams.get("pageToken"))
			return n === 11 ? page([call(1)], null, 1) : page([], String(n + 1), 1)
		})
		await feed.setQuery({ hasRecording: true })
		for (let n = 0; n < 12; n++) await feed.loadMore("auto")
		expect(urls).toHaveLength(11)
		expect(feed.get().nextPageToken).toBe("11")
		expect(foot(feed)).toContain("Load older")
		await feed.loadMore()
		expect(feed.get().items).toEqual([call(1)])
		expect(foot(feed)).toBe("")
	})

	it("cards: a full page, a withheld page, then the next playable call", async () => {
		const first = Array.from({ length: 100 }, (_, i) => call(101 - i))
		const { feed } = setup(url =>
			url.includes("pageToken=b")
				? page([call(1)], null, 101)
				: url.includes("pageToken=a")
					? page([], "b", 101)
					: page(first, "a", 101),
		)
		await feed.setQuery({ hasRecording: true })
		await feed.loadMore("auto")
		expect(feed.paging).toBe("auto")
		await feed.loadMore("auto")
		expect(feed.get().items).toEqual([...first, call(1)])
		expect(feed.paging).toBeNull()
	})

	it("shows a paging failure separately, retries the same token and resumes", async () => {
		let fails = true
		const { feed, urls } = setup(url => {
			if (!url.includes("pageToken")) return page([], "a", 1)
			if (fails) return new Response("{}", { status: 500 })
			return url.includes("pageToken=a")
				? page([], "b", 1)
				: page([call(1)], null, 1)
		})
		await feed.setQuery({ hasRecording: true })
		await feed.loadMore("auto")
		await feed.loadMore("auto")
		expect(urls).toHaveLength(2)
		expect(feed.get().error).toBeNull()
		expect(foot(feed)).toContain("Could not load older activity")
		expect(foot(feed)).toContain("data-wk-load-failed")
		fails = false
		const retry = feed.loadMore()
		expect(foot(feed)).toContain("data-wk-load-failed")
		await retry
		expect(urls[2]).toBe(urls[1])
		expect(foot(feed)).toBe("")
		expect(feed.get().pageError).toBeNull()
		await feed.loadMore("auto")
		expect(feed.get().items).toEqual([call(1)])
	})

	it("resets the limit for another search and stops at capacity", async () => {
		const { feed } = setup(() => page([], "next", 1))
		await feed.setQuery({})
		for (let n = 0; n < 10; n++) await feed.loadMore("auto")
		expect(feed.paging).toBe("manual")
		await feed.setQuery({ hasRecording: true })
		expect(feed.paging).toBe("auto")
		feed.update(s => ({
			...s,
			items: Array<ActivitySummary>(feed.capacity).fill(call(1)),
		}))
		expect(feed.paging).toBeNull()
	})
})

describe("late recording names", () => {
	const recording = (seq: number) =>
		summary(seq, {
			kind: "recording-change",
			protocol: "analog",
			category: "voice",
			title: "FM transmission",
			fields: [{ key: "content", label: "Content", value: "unknown" }],
			recording: { id: `scan:d~${seq}.wav`, durationMs: 1200 },
		})
	const detail = (seq: number, content = "pocsag") => ({
		kind: "recording-change",
		eventId: `evt_${seq}`,
		commitSeq: String(seq),
		payload: { content, recordingId: `scan:d~${seq}.wav` },
	})

	it("updates only matching rows in place when two hints answer in reverse order", async () => {
		vi.useFakeTimers()
		const first = Promise.withResolvers<unknown>()
		const { feed, rename, urls, subscribes } = setup(url => {
			if (url.endsWith("/evt_3")) return first.promise
			if (url.endsWith("/evt_1")) return detail(1, "aprs")
			return page([recording(3), recording(2), recording(1)], "next", 3)
		})
		await feed.setQuery({ categories: ["voice"] })
		const before = feed.get().items
		rename("evt_3", "evt_99")
		rename("evt_1")
		await vi.advanceTimersByTimeAsync(1)
		expect(feed.get().items[2]?.category).toBe("aprs")
		first.resolve(detail(3))
		await vi.advanceTimersByTimeAsync(1)
		expect(feed.get().items).toEqual([
			{
				...before[0],
				title: "POCSAG",
				category: "paging",
				fields: [{ key: "content", label: "Content", value: "pocsag" }],
			},
			before[1],
			{
				...before[2],
				title: "APRS",
				category: "aprs",
				fields: [{ key: "content", label: "Content", value: "aprs" }],
			},
		])
		expect(feed.get().items[1]).toBe(before[1])
		expect(feed.get().nextPageToken).toBe("next")
		expect(subscribes()).toHaveLength(1)
		expect(urls.slice(1)).toEqual([
			"/api/activity/evt_3",
			"/api/activity/evt_1",
		])
	})

	it("a decoder's name clears the no-clear-voice fact; a data burst keeps it", async () => {
		vi.useFakeTimers()
		const quiet = (seq: number) => ({
			...recording(seq),
			fields: [
				{ key: "content", label: "Content", value: "unknown" },
				{ key: "noClearVoice", label: "No clear voice", value: true },
			],
		})
		const { feed, rename } = setup(url => {
			const named = url.endsWith("/evt_2") ? detail(2) : detail(1, "data-burst")
			return url.includes("/evt_")
				? { ...named, payload: { ...named.payload, noClearVoice: true } }
				: page([quiet(2), quiet(1)], null, 2)
		})
		await feed.setQuery({})
		rename("evt_2", "evt_1")
		await vi.advanceTimersByTimeAsync(1)
		const keys = feed.get().items.map(i => i.fields.map(f => f.key).sort())
		expect(feed.get().items.map(i => i.category)).toEqual(["paging", "other"])
		expect(keys).toEqual([["content"], ["content", "noClearVoice"]])
	})

	it("follows a held row through release without inserting or moving it", async () => {
		vi.useFakeTimers()
		const read = Promise.withResolvers<unknown>()
		const { feed, rename, push } = setup(url => {
			if (url.endsWith("/evt_6")) return read.promise
			if (url.endsWith("/evt_5")) return detail(5)
			return page([recording(4)], null, 4)
		})
		await feed.setQuery({})
		const items = feed.get().items
		feed.setPaused(true)
		push("t-1", [recording(5), recording(6)])
		await vi.advanceTimersByTimeAsync(60)
		rename("evt_5", "evt_6")
		await vi.advanceTimersByTimeAsync(1)
		expect(feed.get().items).toBe(items)
		expect(feed.get().pending.map(i => i.title)).toEqual([
			"FM transmission",
			"POCSAG",
		])
		feed.setPaused(false)
		read.resolve(detail(6, "flex"))
		await vi.advanceTimersByTimeAsync(1)
		expect(feed.get().pending).toEqual([])
		expect(feed.get().items.map(i => i.title)).toEqual([
			"FLEX",
			"POCSAG",
			"FM transmission",
		])
	})

	it("corrects a live batch before flush and drops a late response after a search change", async () => {
		vi.useFakeTimers()
		const read = Promise.withResolvers<unknown>()
		const { feed, rename, push } = setup(url => {
			if (url.endsWith("/evt_12")) return detail(12)
			if (url.endsWith("/evt_11")) return read.promise
			return page([recording(11)], null, 11)
		})
		await feed.setQuery({})
		push("t-1", [recording(12)])
		rename("evt_12", "evt_11")
		await vi.advanceTimersByTimeAsync(60)
		expect(feed.get().items.map(i => i.title)).toEqual([
			"POCSAG",
			"FM transmission",
		])
		await feed.setQuery({ categories: ["voice"] })
		const before = feed.get()
		read.resolve(detail(11))
		await vi.advanceTimersByTimeAsync(1)
		expect(feed.get()).toBe(before)
	})

	it("keeps the name and shared recording evidence when a stale page overlaps", async () => {
		vi.useFakeTimers()
		const older = Promise.withResolvers<ActivitySearchPage>()
		const { feed, rename } = setup(url => {
			if (url.includes("pageToken")) return older.promise
			if (url.endsWith("/evt_9")) return detail(9)
			return page([recording(10), recording(9)], "older", 10)
		})
		await feed.setQuery({})
		const loading = feed.loadMore()
		rename("evt_9")
		await vi.advanceTimersByTimeAsync(1)
		const corrected = feed.get().items[1]
		expect(corrected?.title).toBe("POCSAG")
		older.resolve(page([recording(9), recording(8)], null, 10))
		await loading
		expect(feed.get().items.map(i => i.commitSeq)).toEqual(["10", "9", "8"])
		expect(feed.get().items[1]).toBe(corrected)
		expect(recordingName("scan:d~9.wav")).toBe("POCSAG")
	})

	it("reads a renamed event once for two open feeds that hold it", async () => {
		vi.useFakeTimers()
		const { api, events, feed, rename, urls } = setup(url =>
			url.endsWith("/evt_7") ? detail(7) : page([recording(7)], null, 7),
		)
		const pinned = new ActivityFeed(api, events, { flushMs: 50, id: "p" })
		await feed.setQuery({})
		await pinned.setQuery({ categories: ["voice"] })
		const reads = () => urls.filter(u => u.endsWith("/evt_7")).length
		rename("evt_7")
		await vi.advanceTimersByTimeAsync(1)
		expect(feed.get().items[0]?.title).toBe("POCSAG")
		expect(pinned.get().items[0]?.title).toBe("POCSAG")
		expect(reads()).toBe(1)
		rename("evt_7")
		await vi.advanceTimersByTimeAsync(1)
		expect(reads()).toBe(2)
	})

	it("ignores unknown ids and leaves failed reads alone, even on a 429", async () => {
		vi.useFakeTimers()
		const { feed, rename, urls } = setup(url =>
			url.endsWith("/evt_7")
				? new Response("{}", { status: 429 })
				: page([recording(7)], null, 7),
		)
		await feed.setQuery({})
		const before = feed.get()
		rename("evt_unknown")
		rename("evt_7")
		await vi.advanceTimersByTimeAsync(60_000)
		expect(feed.get()).toBe(before)
		expect(urls.slice(1)).toEqual(["/api/activity/evt_7"])
	})
})

describe("ActivityFeed", () => {
	it("loads the snapshot, then follows live from its replay cursor", async () => {
		const { feed, urls, subscribes } = setup(() =>
			page([summary(2), summary(1)], "p:2", 2),
		)
		await feed.setQuery({ categories: ["paging"] })
		expect(urls[0]).toContain(
			"/api/activity?categories=paging&order=desc&limit=100",
		)
		const s = feed.get()
		expect(s.status).toBe("live")
		expect(s.items.map(i => i.eventId)).toEqual(["evt_2", "evt_1"])
		expect(s.nextPageToken).toBe("p:2")
		// The core accepts subscription ids of [A-Za-z0-9_-] only.
		expect(subscribes()[0]?.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
		expect(subscribes()).toEqual([
			{
				type: "activity:subscribe",
				id: "t-1",
				query: { categories: ["paging"] },
				cursor: "c:2",
			},
		])
	})

	it("batches live records into one update and ignores other feeds", async () => {
		vi.useFakeTimers()
		const { feed, push, subscribes } = setup(() => page([summary(1)], null, 1))
		await feed.setQuery({})
		const id = subscribes()[0]?.id ?? ""
		const updates = vi.fn()
		feed.subscribe(updates)
		push(id, [summary(2)])
		push(id, [summary(3), summary(4)])
		push("someone-else", [summary(9)])
		expect(updates).not.toHaveBeenCalled()
		vi.advanceTimersByTime(60)
		expect(updates).toHaveBeenCalledTimes(1)
		expect(feed.get().items.map(i => i.commitSeq)).toEqual(["4", "3", "2", "1"])
	})

	it("holds arrivals while paused or scrolled away, then releases them", async () => {
		vi.useFakeTimers()
		const { feed, push, subscribes } = setup(() => page([summary(1)], null, 1))
		await feed.setQuery({})
		const id = subscribes()[0]?.id ?? ""
		feed.setHolding(true)
		push(id, [summary(2)])
		vi.advanceTimersByTime(60)
		expect(feed.get().items).toHaveLength(1)
		expect(feed.get().pending.map(i => i.commitSeq)).toEqual(["2"])
		feed.setHolding(false)
		expect(feed.get().items.map(i => i.commitSeq)).toEqual(["2", "1"])
		feed.setPaused(true)
		push(id, [summary(3)])
		vi.advanceTimersByTime(60)
		expect(feed.get().pending).toHaveLength(1)
		feed.setPaused(false)
		expect(feed.get().pending).toHaveLength(0)
		expect(feed.get().items[0]?.commitSeq).toBe("3")
	})

	it("pages older rows with the snapshot's token", async () => {
		const { feed, urls } = setup(url =>
			url.includes("pageToken")
				? page([summary(1)], null, 3)
				: page([summary(3), summary(2)], "p:2:3", 3),
		)
		await feed.setQuery({})
		await feed.loadMore()
		expect(urls[1]).toContain("pageToken=p%3A2%3A3")
		expect(feed.get().items.map(i => i.commitSeq)).toEqual(["3", "2", "1"])
		expect(feed.get().nextPageToken).toBeNull()
	})

	it("a reopen while an older page loads does not leave paging blocked", async () => {
		let release: (() => void) | null = null
		const urls: string[] = []
		const api = new ApiClient({
			fetch: async url => {
				urls.push(url)
				if (url.includes("pageToken") && release === null) {
					await new Promise<void>(r => {
						release = r
					})
					return new Response(JSON.stringify(page([summary(1)], null, 3)))
				}
				const body = url.includes("pageToken")
					? page([summary(1)], null, 3)
					: page([summary(3), summary(2)], "p:2:3", 3)
				return new Response(JSON.stringify(body))
			},
		})
		const sockets = fakeSockets()
		const events = new EventsClient({ createSocket: sockets.factory })
		events.connect()
		sockets.last().open()
		const feed = new ActivityFeed(api, events, { flushMs: 50, id: "t" })
		await feed.setQuery({})
		const stale = feed.loadMore()
		expect(feed.get().loadingMore).toBe(true)
		// Close and reopen the same search before the older page answers.
		await feed.setQuery({})
		;(release as (() => void) | null)?.()
		await stale
		expect(feed.get().loadingMore).toBe(false)
		await feed.loadMore()
		expect(urls.filter(u => u.includes("pageToken"))).toHaveLength(2)
		expect(feed.get().items.map(i => i.commitSeq)).toEqual(["3", "2", "1"])
	})

	it("reloads and resubscribes after a replay reset, and says so", async () => {
		let top = 2
		const { feed, sockets, subscribes } = setup(() =>
			page([summary(top)], null, top),
		)
		await feed.setQuery({})
		const first = subscribes()[0]?.id ?? ""
		top = 5
		sockets.last().receive({
			type: "activity:reset",
			channel: "activity",
			data: { id: first, reason: "cursor-gap" },
		})
		await vi.waitFor(() => expect(subscribes()).toHaveLength(2))
		expect(subscribes()[1]?.cursor).toBe("c:5")
		expect(subscribes()[1]?.id).not.toBe(first)
		expect(feed.get().reset).toBe("cursor-gap")
		expect(feed.get().items[0]?.commitSeq).toBe("5")
	})

	it("shows Activity as unavailable when the core has it off", async () => {
		const api = new ApiClient({
			fetch: async () =>
				new Response(
					JSON.stringify({ code: "ACTIVITY_DISABLED", message: "off" }),
					{ status: 503 },
				),
		})
		const feed = new ActivityFeed(
			api,
			new EventsClient({ createSocket: fakeSockets().factory }),
		)
		await feed.setQuery({})
		expect(feed.get()).toMatchObject({ status: "error", available: false })
	})

	it("clears for a search that cannot match", async () => {
		const { feed, urls } = setup(() => page([], null, 0))
		await feed.setQuery(null)
		expect(feed.get().status).toBe("idle")
		expect(urls).toHaveLength(0)
	})
})

describe("ActivityFeed panel states (slow and failing core)", () => {
	function slow(answer: () => Promise<Response>) {
		const api = new ApiClient({ fetch: () => answer() })
		const sockets = fakeSockets()
		const events = new EventsClient({ createSocket: sockets.factory })
		events.connect()
		sockets.last().open()
		return new ActivityFeed(api, events, { flushMs: 50, id: "s" })
	}

	it("keeps a failed snapshot visible throughout slow retries until one succeeds", async () => {
		vi.useFakeTimers()
		let reads = 0
		const feed = slow(async () => {
			reads++
			if (reads > 1) await new Promise(resolve => setTimeout(resolve, 500))
			return reads < 3
				? new Response('{"message":"down"}', { status: 500 })
				: new Response(JSON.stringify(page([], null, 0)))
		})
		await feed.setQuery({})
		const failed = { status: "error", error: feed.get().error }
		expect(failed.error).not.toBeNull()
		await vi.advanceTimersByTimeAsync(2250)
		expect(reads).toBe(2)
		expect(feed.get()).toMatchObject(failed)
		await vi.advanceTimersByTimeAsync(4500)
		expect(reads).toBe(3)
		expect(feed.get()).toMatchObject(failed)
		await vi.advanceTimersByTimeAsync(250)
		expect(feed.get()).toMatchObject({ status: "live", error: null })
		feed.dispose()
	})

	it("says busy at 3 s, gives up at 10 s and tries again on the backoff", async () => {
		vi.useFakeTimers()
		let hang = true
		const feed = slow(() =>
			hang
				? new Promise<Response>(() => {})
				: Promise.resolve(
						new Response(JSON.stringify(page([summary(1)], null, 1)), {
							status: 200,
						}),
					),
		)
		void feed.setQuery({})
		await vi.advanceTimersByTimeAsync(2999)
		expect(feed.get()).toMatchObject({ status: "loading", busy: false })
		await vi.advanceTimersByTimeAsync(1)
		expect(feed.get().busy).toBe(true)
		await vi.advanceTimersByTimeAsync(7000)
		expect(feed.get()).toMatchObject({
			status: "error",
			busy: false,
			error: "No answer from WaveKit in 10 s",
		})
		expect(feed.get().retryAt).toBe(Date.now() + 2000)
		hang = false
		await vi.advanceTimersByTimeAsync(2000)
		expect(feed.get()).toMatchObject({ status: "live", retryAt: null })
		expect(feed.get().items).toHaveLength(1)
		feed.dispose()
		vi.useRealTimers()
	})

	it.each(["stop", "replace"] as const)(
		"cancels a throttled snapshot on %s",
		async change => {
			vi.useFakeTimers()
			const { feed, urls, subscribes } = setup(url =>
				url.includes("old")
					? new Response("{}", { status: 429, headers: { "Retry-After": "1" } })
					: page([summary(1)], null, 1),
			)
			const pending = feed.setQuery({ text: "old" })
			await vi.advanceTimersByTimeAsync(100)
			if (change === "stop") feed.stop()
			else await feed.setQuery({ text: "new" })
			await vi.advanceTimersByTimeAsync(6000)
			await pending
			expect(urls.filter(url => url.includes("old"))).toHaveLength(1)
			expect(subscribes()).toHaveLength(change === "stop" ? 0 : 1)
			feed.dispose()
		},
	)

	it("restores the open list and its live subscription after the client's 429 retries run out", async () => {
		vi.useFakeTimers()
		let reads = 0
		const { feed, subscribes } = setup(() =>
			++reads <= 4
				? new Response("{}", { status: 429, headers: { "Retry-After": "1" } })
				: page([summary(1)], null, 1),
		)
		const pending = feed.setQuery({})
		await vi.advanceTimersByTimeAsync(3800)
		await pending
		expect(feed.get().status).toBe("error")
		expect(subscribes()).toHaveLength(0)
		await vi.advanceTimersByTimeAsync(2000)
		expect(feed.get()).toMatchObject({
			status: "live",
			error: null,
			retryAt: null,
		})
		expect(feed.get().items).toHaveLength(1)
		expect(subscribes()).toHaveLength(1)
		expect(reads).toBe(5)
		feed.dispose()
	})

	it("does not retry by itself when Activity is off, and stop() clears a planned retry", async () => {
		vi.useFakeTimers()
		let status = 404
		let calls = 0
		const feed = slow(async () => {
			calls += 1
			return new Response(JSON.stringify({ code: "X", message: "off" }), {
				status,
			})
		})
		await feed.setQuery({})
		expect(feed.get()).toMatchObject({ available: false, retryAt: null })
		status = 500
		await feed.retry()
		expect(feed.get().retryAt).not.toBeNull()
		feed.stop()
		expect(feed.get().retryAt).toBeNull()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(calls).toBe(2)
		feed.dispose()
		vi.useRealTimers()
	})
})
