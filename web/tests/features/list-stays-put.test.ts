// A live list does not move under the hand: with the pointer or the keyboard focus in Activity or in
// Recordings, a new row waits behind the "new" pill, even at the very top.
import type {
	ActivitySummary,
	RecordingFrequencyGroup,
	RecordingInventoryItem,
} from "@wavekit/api-types"
import { act, createElement } from "react"
import type { ReactElement } from "react"
import { createRoot } from "react-dom/client"
import type { Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ServicesContext } from "../../src/app/context.ts"
import { createServices } from "../../src/app/services.ts"
import type { AppServices } from "../../src/app/services.ts"
import { ActivityFeed } from "../../src/data/activity-feed.ts"
import { ActivityList } from "../../src/features/activity/ActivityList.tsx"
import { ChannelsPane } from "../../src/features/recordings/ChannelsPane.tsx"
import { RecordingsDrawer } from "../../src/features/recordings/RecordingsDrawer.tsx"
import { recordingsUi } from "../../src/features/recordings/ui-store.ts"
import { CardsBoard } from "../../src/features/messages/CardsBoard.tsx"
import { watchPresses } from "../../src/ui/list-hold.ts"
import { FakeElement, installFakeDom } from "../shell/fake-dom.ts"
import type { FakeDocument, FakeNode } from "../shell/fake-dom.ts"

const START = Date.parse("2026-12-01T12:00:00.000Z")
const at = (n: number) => new Date(START + n * 60_000).toISOString()

const event = (n: number, over: Partial<ActivitySummary> = {}) =>
	({
		eventId: `evt_${n}`,
		commitSeq: String(n),
		kind: "decoder-event",
		producedAt: at(n),
		receivedAt: at(n),
		decoderId: "pocsag",
		sourceId: "rtl-0",
		protocol: "pocsag",
		category: "pager",
		frequencyHz: 466_075_000,
		entityKey: `capcode:${n}`,
		title: `Page ${n}`,
		fields: [],
		...over,
	}) as ActivitySummary

const recording = (n: number, over: Partial<RecordingInventoryItem> = {}) =>
	({
		id: `rec_${n}`,
		kind: "scanner-analog",
		modifiedAt: at(n),
		bytes: 1000,
		decoderId: null,
		discoveryId: null,
		startedAtLocal: null,
		durationMs: 4000,
		callType: null,
		talkgroup: null,
		source: null,
		frequencyHz: 145_500_000,
		...over,
	}) as RecordingInventoryItem

let doc: FakeDocument
let restoreDom: () => void
let root: Root
let host: FakeElement
let services: AppServices
let recordings: RecordingInventoryItem[]
let events: ActivitySummary[] = []
let channels: RecordingFrequencyGroup[] = []
let more: string | null = null
let olderAsked = 0
/** The page's own listeners (list-hold.ts watchPresses). */
let pageOn: Record<string, (e: unknown) => void> = {}

/** What listens for the page being hidden. */
const hidden = new Set<() => void>()

beforeEach(() => {
	hidden.clear()
	;({ doc, restore: restoreDom } = installFakeDom())
	host = doc.createElement("div")
	doc.body.appendChild(host)
	root = createRoot(host as unknown as HTMLElement)
	recordings = []
	events = []
	more = null
	olderAsked = 0
	pageOn = {}
	watchPresses({
		addEventListener: (type: string, l: (e: unknown) => void) => {
			pageOn[type] = l
		},
	} as unknown as Document)
	Object.assign(doc, {
		getElementById: (id: string) => host.find("id", id),
		addEventListener: (type: string, l: () => void) => {
			if (type === "visibilitychange") hidden.add(l)
		},
		removeEventListener: (_type: string, l: () => void) => hidden.delete(l),
	})
	Object.defineProperty(FakeElement.prototype, "clientWidth", {
		configurable: true,
		value: 400,
	})
	FakeElement.prototype.focus = function () {
		doc.activeElement = this
	}
	recordingsUi.update(s => ({
		...s,
		text: "",
		openId: null,
		cursorId: null,
		quietOpen: new Set(),
	}))
	services = createServices({
		fetch: async input => {
			const url = new URL(String(input), "http://local")
			if (url.searchParams.get("groupBy") === "frequency")
				return new Response(
					JSON.stringify({
						items: [],
						groups: channels,
						matchedGroups: channels.length,
						matched: channels.length,
						nextCursor: null,
						revision: 1,
						indexing: false,
					}),
				)
			if (url.pathname === "/api/recordings")
				return new Response(
					JSON.stringify({
						items: recordings,
						nextCursor: null,
						scannedFiles: recordings.length,
						truncated: false,
						scannedAt: at(0),
					}),
				)
			if (url.pathname === "/api/activity") {
				if (url.searchParams.has("pageToken")) {
					olderAsked += 1
					return new Response("{}", { status: 400 })
				}
				return new Response(
					JSON.stringify({
						items: events,
						nextPageToken: more,
						replayCursor: "c:0",
						snapshot: { lowBarrier: "0" },
					}),
				)
			}
			return new Response("{}", { status: 404 })
		},
		createSocket: () => ({
			readyState: 0,
			onopen: null,
			onclose: null,
			onerror: null,
			onmessage: null,
			send: () => undefined,
			close: () => undefined,
		}),
	})
})

afterEach(async () => {
	await act(async () => root.unmount())
	services.dispose()
	restoreDom()
	pageOn["keydown"]?.({})
	FakeElement.prototype.focus = () => undefined
	Reflect.deleteProperty(FakeElement.prototype, "clientWidth")
})

type Handlers = Record<string, ((e: unknown) => void) | undefined>
const handlers = (el: FakeNode): Handlers => {
	const key = Object.keys(el).find(k => k.startsWith("__reactProps$"))
	return key === undefined
		? {}
		: (el as unknown as Record<string, Handlers>)[key]!
}
/** Calls `name` on the element and everything around it, as the browser would. */
async function fire(
	el: FakeNode,
	name: string,
	more: Record<string, unknown> = {},
) {
	await act(async () => {
		for (let p: FakeNode | null = el; p; p = p.parentNode)
			handlers(p)[name]?.({
				target: el,
				currentTarget: p,
				relatedTarget: null,
				pointerType: "mouse",
				preventDefault: () => undefined,
				stopPropagation: () => undefined,
				...more,
			})
	})
}
const list = () => {
	const el = host.find("role", "list")
	if (!el) throw new Error("no list")
	return el
}
/** The rows drawn, top to bottom (labels left out). */
const rows = () => {
	const out: string[] = []
	const walk = (el: FakeNode) => {
		if (el instanceof FakeElement) {
			const key = el.attributes.get("data-key")
			if (key !== undefined && el.attributes.get("role") !== "presentation") {
				out.push(key)
				return
			}
		}
		el.childNodes.forEach(walk)
	}
	walk(list())
	return out
}
const pill = () => {
	const hit = (el: FakeNode): FakeElement | null => {
		if (
			el instanceof FakeElement &&
			el.tagName === "BUTTON" &&
			/^↑ \d+ new$/.test(el.textContent)
		)
			return el
		for (const c of el.childNodes) {
			const h = hit(c)
			if (h) return h
		}
		return null
	}
	return hit(host)
}
const row = (key: string) => {
	const el = list().find("data-key", key)
	if (!el) throw new Error(`no row ${key}`)
	return el
}
async function focus(el: FakeElement) {
	doc.activeElement = el
	await fire(el, "onFocus")
}
async function blur(el: FakeElement) {
	doc.activeElement = doc.body
	await fire(el, "onBlur")
}
const show = (el: ReactElement) =>
	act(async () => {
		root.render(
			createElement(ServicesContext.Provider, { value: services }, el),
		)
	})

interface Page {
	name: string
	open: () => Promise<void>
	/** Row `n` arrives. */
	arrive: (n: number) => Promise<void>
	/** Another search, with its own rows. */
	search: () => Promise<void>
	empty: () => Promise<void>
	key: (n: number) => string
}

let feed: ActivityFeed
const activity: Page = {
	name: "Activity",
	open: async () => {
		events = [event(2), event(1)]
		feed = new ActivityFeed(services.data.api, services.data.events, {
			flushMs: 0,
		})
		await feed.setQuery({})
		await show(
			createElement(ActivityList, {
				feed,
				onOpen: () => undefined,
				openId: null,
				label: "Activity",
			}),
		)
	},
	arrive: n =>
		act(async () => {
			;(feed as unknown as { receive: (i: ActivitySummary[]) => void }).receive(
				[event(n)],
			)
			await new Promise(r => setTimeout(r, 5))
		}),
	search: () =>
		act(async () => {
			events = [event(2, { title: "x" }), event(1)]
			await feed.setQuery({ text: "x" })
		}),
	empty: () =>
		act(async () => {
			events = []
			await feed.reload()
		}),
	key: n => rows().find(k => k.includes(`evt_${n}`)) ?? `no evt_${n}`,
}
const recordingsPage: Page = {
	name: "Recordings",
	open: async () => {
		recordings = [recording(2), recording(1)]
		await show(createElement(RecordingsDrawer, { onClose: () => undefined }))
		await act(async () => services.data.recordings.refresh())
	},
	arrive: n =>
		act(async () => {
			recordings = [recording(n), ...recordings]
			await services.data.recordings.refresh()
		}),
	search: () =>
		act(async () => {
			await services.data.recordings.show({ q: "x" })
		}),
	// every row deleted here
	empty: () =>
		act(async () => {
			const store = services.data.recordings
			for (const r of store.get().items)
				store.scheduleRemove(r.id, () => undefined)
			recordings = []
		}),
	key: n => rows().find(k => k.includes(`rec_${n}`)) ?? `no rec_${n}`,
}

describe.each([activity, recordingsPage])("$name at the top", page => {
	beforeEach(() => page.open())

	it("shows an arrival at once while nobody is in the list", async () => {
		await page.arrive(3)
		expect(rows()).toHaveLength(3)
		expect(rows()[0]).toBe(page.key(3))
		expect(pill()).toBeNull()
	})

	it("a page hidden under the pointer does not hold for ever", async () => {
		await fire(list(), "onPointerEnter")
		await page.arrive(3)
		expect(rows()).toHaveLength(2)
		Object.assign(doc, { visibilityState: "hidden" })
		await act(async () => hidden.forEach(l => l()))
		expect(rows()[0]).toBe(page.key(3))
		expect(pill()).toBeNull()
	})

	it("keeps the row under the pointer where it is; the arrival waits, then comes in", async () => {
		const before = rows()
		await fire(list(), "onPointerEnter")
		await page.arrive(3)
		expect(rows()).toEqual(before)
		expect(pill()?.textContent).toBe("↑ 1 new")
		await fire(list(), "onPointerLeave")
		expect(rows()).toHaveLength(3)
		expect(rows()[0]).toBe(page.key(3))
		expect(pill()).toBeNull()
	})

	it("keeps the focused row where it is, until the focus leaves", async () => {
		const before = rows()
		const r = row(page.key(2))
		await focus(r)
		await page.arrive(3)
		expect(rows()).toEqual(before)
		expect(pill()?.textContent).toBe("↑ 1 new")
		await blur(r)
		expect(rows()).toHaveLength(3)
	})

	it("waits for both the pointer and the focus to leave", async () => {
		const r = row(page.key(2))
		await fire(list(), "onPointerEnter")
		await focus(r)
		await page.arrive(3)
		await fire(list(), "onPointerLeave")
		expect(rows()).toHaveLength(2)
		await blur(r)
		expect(rows()).toHaveLength(3)
	})

	it("the pill brings them in under a pointer that stays, and holds the next", async () => {
		await fire(list(), "onPointerEnter")
		await page.arrive(3)
		await fire(pill()!, "onClick", { detail: 1 })
		expect(rows()).toHaveLength(3)
		expect(pill()).toBeNull()
		await page.arrive(4)
		expect(rows()).toHaveLength(3)
		expect(pill()?.textContent).toBe("↑ 1 new")
	})

	it("the pill is part of the list: reaching for it lets nothing in", async () => {
		await fire(list(), "onPointerEnter")
		await page.arrive(3)
		const around = list().parentNode!
		expect(around.contains(pill())).toBe(true)
		expect(handlers(list())["onPointerLeave"]).toBeUndefined()
		expect(handlers(around)["onPointerLeave"]).toBeDefined()
	})

	it("pressed with a key, the pill takes the focus away with it: no row gets the next key, nothing is held", async () => {
		await focus(row(page.key(2)))
		await page.arrive(3)
		await focus(pill()!)
		await fire(pill()!, "onClick", { detail: 0 })
		expect(rows()).toHaveLength(3)
		expect(list().contains(doc.activeElement)).toBe(false)
		await page.arrive(4)
		expect(rows()).toHaveLength(4)
		expect(pill()).toBeNull()
	})

	it("a tap holds nothing, wherever it puts the focus; a key pressed there does", async () => {
		const r = row(page.key(2))
		pageOn["pointerdown"]?.({ pointerType: "touch" })
		await fire(r, "onPointerEnter", { pointerType: "touch" })
		await focus(r)
		await page.arrive(3)
		expect(rows()).toHaveLength(3)
		pageOn["keydown"]?.({})
		await fire(r, "onKeyDown", { key: "Shift" })
		await page.arrive(4)
		expect(rows()).toHaveLength(3)
	})

	it("a click holds only while the mouse is there, even if the keyboard was in the list", async () => {
		const r = row(page.key(2))
		pageOn["keydown"]?.({})
		await focus(r)
		await fire(r, "onPointerEnter", { pointerType: "mouse" })
		pageOn["pointerdown"]?.({ pointerType: "mouse" })
		await focus(row(page.key(1)))
		await page.arrive(3)
		expect(rows()).toHaveLength(2)
		await fire(list(), "onPointerLeave")
		expect(rows()).toHaveLength(3)
	})

	it("a click on what the keyboard had already focused holds only while the mouse is there", async () => {
		const r = row(page.key(2))
		await focus(r)
		await fire(r, "onPointerEnter", { pointerType: "mouse" })
		pageOn["pointerdown"]?.({ pointerType: "mouse" })
		await fire(r, "onClick", { detail: 1 })
		await fire(list(), "onPointerLeave")
		await page.arrive(3)
		expect(rows()).toHaveLength(3)
	})

	it("another search is free of who was in the last one", async () => {
		await fire(list(), "onPointerEnter")
		await page.search()
		expect(rows()).toHaveLength(2)
		await page.arrive(3)
		expect(rows()).toHaveLength(3)
		await fire(list(), "onPointerMove")
		await page.arrive(4)
		expect(rows()).toHaveLength(3)
	})

	it("an emptied list is free too", async () => {
		await fire(list(), "onPointerEnter")
		await page.empty()
		await page.arrive(3)
		await page.arrive(4)
		expect(rows()).toHaveLength(2)
		expect(pill()).toBeNull()
	})

	it("a focused row that is taken away holds nothing", async () => {
		await focus(row(page.key(2)))
		await page.arrive(3)
		doc.activeElement = doc.body
		await page.arrive(4)
		await act(async () => undefined)
		expect(rows()).toHaveLength(4)
	})
})

describe("Activity", () => {
	beforeEach(() => activity.open())

	it("Paused stays paused when the pointer leaves", async () => {
		await act(async () => feed.setPaused(true))
		await fire(list(), "onPointerEnter")
		await activity.arrive(3)
		await fire(list(), "onPointerLeave")
		expect(rows()).toHaveLength(2)
		await act(async () => feed.setPaused(false))
		expect(rows()).toHaveLength(3)
	})

	it("a reload of a held list shows the whole answer; the next arrival waits again", async () => {
		await fire(list(), "onPointerEnter")
		await activity.arrive(3)
		events = [event(4), event(3), event(2), event(1)]
		await act(async () => feed.reload())
		expect(rows()).toHaveLength(4)
		expect(pill()).toBeNull()
		await activity.arrive(5)
		expect(rows()).toHaveLength(4)
		expect(pill()?.textContent).toBe("↑ 1 new")
	})

	it("leaving the page frees the feed", async () => {
		await fire(list(), "onPointerEnter")
		await show(createElement("p", null))
		expect(feed.get().holding).toBe(false)
	})

	const scrolled = async (el: FakeNode, top: number) => {
		Object.assign(el, {
			scrollTop: top,
			scrollHeight: 1000 + top,
			clientHeight: 900,
		})
		await fire(el, "onScroll")
	}

	it("a failed page waits for Load older, however far the list is scrolled", async () => {
		more = "older"
		await act(async () => feed.reload())
		expect(feed.get().pageError).not.toBeNull()
		const asked = olderAsked
		for (const top of [20, 40, 60]) await scrolled(list(), top)
		expect(olderAsked).toBe(asked)
		await act(async () => feed.loadMore())
		expect(olderAsked).toBe(asked + 1)
	})

	it("so it does in the expanded cards", async () => {
		more = "older"
		await show(
			createElement(CardsBoard, {
				feed,
				label: "Activity",
				onOpen: () => undefined,
			}),
		)
		await act(async () => feed.reload())
		const board = list().parentNode!
		await scrolled(board, 20)
		expect(olderAsked).toBe(1)
		for (const top of [40, 60]) await scrolled(board, top)
		expect(olderAsked).toBe(1)
	})
})

describe("Recordings", () => {
	beforeEach(() => recordingsPage.open())

	it("a change to a row shown waits too: a recording identified late unfolds no line above the pointer", async () => {
		const quiet = {
			facts: { noClearVoice: true },
		} as Partial<RecordingInventoryItem>
		recordings = [5, 4, 3, 2].map(n => recording(n, n > 3 ? quiet : {}))
		await act(async () => services.data.recordings.refresh())
		const folded = rows()
		expect(folded[1]).toBe("rec_3")
		await fire(list(), "onPointerEnter")
		recordings = [5, 4, 3, 2].map(n => recording(n, n === 4 ? quiet : {}))
		await act(async () => services.data.recordings.refresh())
		expect(rows()).toEqual(folded)
		await fire(list(), "onPointerLeave")
		expect(rows()).toEqual(["rec_5", "rec_4", "rec_3", "rec_2"])
	})

	it("counts what waits even when the top row itself becomes newer", async () => {
		await fire(list(), "onPointerEnter")
		recordings = [
			recording(2, { modifiedAt: at(9) }),
			recording(3),
			recording(1),
		]
		for (let i = 0; i < 2; i++)
			await act(async () => services.data.recordings.refresh())
		expect(rows()).toEqual(["rec_2", "rec_1"])
		expect(services.data.recordings.get().heldNew).toBe(1)
	})

	it("opened again while it plays, the list still waits", async () => {
		const drawer = createElement(RecordingsDrawer, { onClose: () => undefined })
		await act(async () => {
			services.playback.play("rec_2", { source: "recordings", ids: ["rec_2"] })
		})
		await recordingsPage.arrive(3)
		expect(rows()).toEqual(["rec_2", "rec_1"])
		await show(createElement("p", null))
		await show(drawer)
		expect(rows()).toEqual(["rec_2", "rec_1"])
		expect(pill()?.textContent).toBe("↑ 1 new")
	})

	it("left scrolled, the list is found as it was: what came meanwhile waits behind the pill", async () => {
		recordings = Array.from({ length: 80 }, (_, i) => recording(80 - i))
		await act(async () => services.data.recordings.refresh())
		const el = list()
		Object.assign(el, {
			scrollTop: 1274,
			scrollHeight: 5000,
			clientHeight: 600,
		})
		await fire(el, "onScroll")
		await fire(el, "onPointerEnter")
		const first = services.data.recordings.get().items[0]
		await show(createElement("p", null))
		recordings = Array.from({ length: 92 }, (_, i) => recording(92 - i))
		await act(async () => services.data.recordings.refresh())
		await show(createElement(RecordingsDrawer, { onClose: () => undefined }))
		expect(services.data.recordings.get().items[0]).toEqual(first)
		expect(pill()?.textContent).toBe("↑ 12 new")
		Object.assign(list(), { scrollTop: 0 })
		await fire(list(), "onScroll")
		expect(services.data.recordings.get().items).toHaveLength(92)
	})

	it("leaving the page frees the list", async () => {
		await fire(list(), "onPointerEnter")
		await show(createElement("p", null))
		expect(services.data.recordings.get().holding).toBe(false)
	})
})

describe("Frequencies", () => {
	const channel = (mhz: number): RecordingFrequencyGroup => ({
		frequencyHz: mhz * 1_000_000,
		name: null,
		count: 1,
		analog: 1,
		digital: 0,
		data: 0,
		kept: 0,
		durationMs: 1000,
		unknownDurations: 0,
		latest: at(mhz),
	})

	it("another search is free of how far the last one was scrolled", async () => {
		const store = services.data.recordingChannels
		channels = Array.from({ length: 30 }, (_, i) => channel(174 - i))
		await show(
			createElement(ChannelsPane, { mode: "pane", onHide: () => undefined }),
		)
		await act(async () => store.show({ sort: "latest" }))
		const find = (el: FakeNode): FakeElement | null => {
			if (el instanceof FakeElement && handlers(el)["onScroll"]) return el
			for (const c of el.childNodes) {
				const hit = find(c)
				if (hit) return hit
			}
			return null
		}
		const el = find(host)
		if (!el) throw new Error("nothing scrolls")
		Object.assign(el, { scrollTop: 20, scrollHeight: 1200, clientHeight: 400 })
		await fire(el, "onScroll")
		expect(store.get().holding).toBe(true)
		channels = [channel(145)]
		await act(async () => store.show({ q: "145", sort: "latest" }))
		expect(store.get().holding).toBe(false)
		channels = [channel(146), channel(145)]
		await act(async () => store.refresh())
		expect(store.get().items).toHaveLength(2)
	})

	it("a search without a result frees the list its pointer was in", async () => {
		const store = services.data.recordingChannels
		channels = [channel(145)]
		await show(
			createElement(ChannelsPane, { mode: "pane", onHide: () => undefined }),
		)
		await act(async () => store.show({ sort: "latest" }))
		const box = host.find("role", "listbox")
		if (!box) throw new Error("no listbox")
		await fire(box, "onPointerEnter")
		expect(store.get().holding).toBe(true)
		channels = []
		await act(async () => store.show({ q: "999", sort: "latest" }))
		expect(host.find("role", "listbox")).toBeNull()
		expect(store.get().holding).toBe(false)
	})
})

describe("Activity's time labels", () => {
	afterEach(() => vi.useRealTimers())
	const labels = () => {
		const out: string[] = []
		const walk = (el: FakeNode) => {
			if (
				el instanceof FakeElement &&
				el.attributes.get("data-key")?.startsWith("g:")
			)
				out.push(el.textContent)
			el.childNodes.forEach(walk)
		}
		walk(list())
		return out
	}

	it("adds no label between the rows under the pointer as time goes by; what it says stays true", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
		vi.setSystemTime(START + 10_000)
		await activity.open()
		const old = new Date(START - 10_000).toISOString()
		const young = new Date(START + 5_000).toISOString()
		events = [
			event(2, { producedAt: young, receivedAt: young }),
			event(1, { producedAt: old, receivedAt: old }),
		]
		await act(async () => feed.reload())
		expect(labels()).toEqual(["Just now"])

		await fire(list(), "onPointerEnter")
		await act(async () => void vi.advanceTimersByTime(90_000))
		expect(labels()).toHaveLength(1)
		expect(labels()[0]).not.toBe("Just now")

		await fire(list(), "onPointerLeave")
		expect(labels()).toHaveLength(2)
	})
})
