import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it } from "vitest"
import type { RecordingFrequencyGroup } from "@wavekit/api-types"

import { ServicesContext } from "../../src/app/context.ts"
import { createServices, type AppServices } from "../../src/app/services.ts"
import { ChannelsPane } from "../../src/features/recordings/ChannelsPane.tsx"
import {
	channelKinds,
	channelToken,
	channelsQuery,
	chosenChannel,
	heardLabel,
	movedChannel,
} from "../../src/features/recordings/channels.ts"
import { recordingsQuery } from "../../src/features/recordings/model.ts"
import {
	channelsPane,
	setChannelsOpen,
} from "../../src/features/recordings/pane.ts"
import {
	addToken,
	clearSearch,
	dropChannel,
	recordingsUi,
} from "../../src/features/recordings/ui-store.ts"
import { DRAWER_PANES } from "../../src/shell/panes.ts"

const LONG = "North ridge maintenance and logistics coordination, second shift"
const group = (
	frequencyHz: number | null,
	patch: Partial<RecordingFrequencyGroup> = {},
): RecordingFrequencyGroup => ({
	frequencyHz,
	name: null,
	count: 3,
	analog: 3,
	digital: 0,
	data: 0,
	kept: 0,
	durationMs: 1000,
	unknownDurations: 0,
	latest: "2026-10-17T08:00:00.000Z",
	...patch,
})

let services: AppServices | null = null
afterEach(() => {
	services?.dispose()
	services = null
	clearSearch()
	recordingsUi.update(s => ({ ...s, filter: "all" }))
	setChannelsOpen(false)
})

async function rendered(
	answer: () => Response,
	mode: "pane" | "screen" = "pane",
): Promise<string> {
	const made = createServices({
		fetch: async url =>
			String(url).startsWith("/api/recordings")
				? answer()
				: new Response("{}", { status: 404 }),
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
	services = made
	await made.data.recordingChannels.show({ sort: "latest" })
	return renderToStaticMarkup(
		createElement(
			ServicesContext.Provider,
			{ value: made },
			createElement(ChannelsPane, { mode, onHide: () => undefined }),
		),
	)
}
const groups = (list: RecordingFrequencyGroup[]) => () =>
	new Response(
		JSON.stringify({
			items: [],
			groups: list,
			matchedGroups: list.length,
			matched: list.reduce((n, g) => n + g.count, 0),
			nextCursor: null,
			revision: 1,
			indexing: false,
		}),
		{ status: 200 },
	)
const options = (html: string) =>
	[...html.matchAll(/<button[^>]*role="option"[^>]*>/g)].map(m => m[0])

describe("recordings by frequency: the chosen channel is a chip of the search", () => {
	it("joins the other filters and the text, and leaves them in place when dropped", () => {
		recordingsUi.update(s => ({ ...s, text: "night", filter: "kept" }))
		addToken(channelToken(group(145_562_500)), true)
		expect(recordingsQuery(recordingsUi.get())).toMatchObject({
			groupHz: 145_562_500,
			q: "night",
			kept: true,
		})
		expect(chosenChannel(recordingsUi.get().tokens)).toBe("145562500")
		// the pane keeps every channel of the same search
		const q = channelsQuery(recordingsUi.get(), "count")
		expect(q).toMatchObject({ q: "night", kept: true, sort: "count" })
		expect(q).not.toHaveProperty("groupHz")
		dropChannel()
		expect(recordingsQuery(recordingsUi.get())).not.toHaveProperty("groupHz")
		expect(recordingsUi.get().text).toBe("night")
	})

	it("one channel at a time, the unknown frequency like any other", () => {
		addToken(channelToken(group(145_562_500)))
		addToken(channelToken(group(null)))
		expect(recordingsUi.get().tokens).toHaveLength(1)
		expect(recordingsQuery(recordingsUi.get()).groupHz).toBe("unknown")
	})
})

describe("recordings by frequency: what a line says", () => {
	it("names analog, digital and data alike, most first", () => {
		expect(channelKinds({ analog: 1, digital: 4, data: 0 })).toBe(
			"digital, analog",
		)
		expect(channelKinds({ analog: 0, digital: 0, data: 2 })).toBe("data")
		expect(channelKinds({ analog: 0, digital: 0, data: 0 })).toBe("")
	})

	it("says the time today, the day before that, the year only for another one", () => {
		const now = new Date(2026, 11, 4, 18, 0)
		const on = (...a: [number, number, number, number, number]) =>
			heardLabel(new Date(...a).toISOString(), now)
		expect(on(2026, 11, 4, 14, 5)).toMatch(/14:05|2:05/)
		expect(on(2026, 11, 3, 14, 5)).not.toMatch(/2026|:/)
		expect(on(2025, 11, 3, 14, 5)).toMatch(/2025/)
		expect(heardLabel("nonsense", now)).toBe("")
	})

	it("follows a channel whose key a lower recording moved, within the core's span only", () => {
		const list = [group(null), group(145_000_000), group(145_010_000)]
		expect(movedChannel(list, "145001200")?.frequencyHz).toBe(145_000_000)
		expect(movedChannel(list, "145001600")).toBeNull()
		expect(movedChannel(list, "145000000")).toBeNull()
		expect(movedChannel(list, "144999900")).toBeNull()
		expect(movedChannel(list, "unknown")).toBeNull()
	})
})

describe("recordings by frequency: the pane", () => {
	it("is one list: every frequency first, one tab stop, each line placed in the whole set", async () => {
		const html = await rendered(
			groups([group(145_562_500, { name: LONG }), group(null)]),
		)
		expect(html).toMatch(/role="listbox"[^>]*aria-label="Frequencies"/)
		const lines = options(html)
		expect(lines).toHaveLength(3)
		lines.forEach((l, i) => {
			expect(l).toContain('aria-setsize="3"')
			expect(l).toContain(`aria-posinset="${i + 1}"`)
		})
		expect(lines.filter(l => l.includes('tabindex="0"'))).toHaveLength(1)
		expect(lines[0]).toContain('aria-selected="true"')
		expect(html).toContain("145.5625")
		expect(html).toContain("All frequencies")
		expect(html).toContain("Unknown frequency")
		// a name that does not fit is whole on hover
		expect(html).toContain(`title="${LONG}"`)
	})

	it("says why it is empty, and keeps the way back while a channel is chosen", async () => {
		expect(await rendered(groups([]))).toContain("No recordings yet")
		services?.dispose()
		recordingsUi.update(s => ({ ...s, text: "zzz" }))
		const nothing = await rendered(groups([]))
		expect(nothing).toContain("Nothing matches")
		expect(nothing).toContain("Clear search")
		services?.dispose()
		addToken(channelToken(group(145_562_500)), true)
		expect(await rendered(groups([]))).toContain("All frequencies")
	})

	it("says a failed read and an older core as what they are", async () => {
		const older = await rendered(
			() =>
				new Response(
					JSON.stringify({
						error: "Bad Request",
						code: "RECORDINGS_QUERY_INVALID",
						message: "The recordings query is invalid",
					}),
					{ status: 400 },
				),
		)
		expect(older).toContain("cannot sort by frequency yet")
		expect(older).not.toContain('role="listbox"')
		services?.dispose()
		const failed = await rendered(() => new Response("{}", { status: 500 }))
		expect(failed).toContain("Could not read the frequencies")
	})

	it("is the Recordings drawer's pane: a screen of it without room, never closed as a task", () => {
		const pane = DRAWER_PANES.recordings
		expect(pane).toMatchObject({ pushIn: true, task: false })
		expect(pane?.wanted()).toBe(false)
		setChannelsOpen(true)
		expect(pane?.wanted()).toBe(true)
		pane?.hide()
		expect(channelsPane.get().open).toBe(false)
	})
})
