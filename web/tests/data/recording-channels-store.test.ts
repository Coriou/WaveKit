import { afterEach, describe, expect, it, vi } from "vitest"
import type { RecordingFrequencyGroup } from "@wavekit/api-types"

import type { EventsClient } from "../../src/data/events-client.ts"
import {
	RecordingChannelsStore,
	channelsUnsupported,
} from "../../src/data/recording-channels-store.ts"
import { json, scripted } from "./fake-fetch.ts"
import type { Call } from "./fake-fetch.ts"

const group = (
	frequencyHz: number | null,
	count = 1,
	patch: Partial<RecordingFrequencyGroup> = {},
): RecordingFrequencyGroup => ({
	frequencyHz,
	name: null,
	count,
	analog: count,
	digital: 0,
	data: 0,
	kept: 0,
	durationMs: 1000,
	unknownDurations: 0,
	latest: "2026-10-17T08:00:00.000Z",
	...patch,
})

/** A core holding `groups`, two per page. */
function core(groups: RecordingFrequencyGroup[]) {
	const held = { groups, revision: 1 }
	const answer = (call: Call) => {
		const q = new URL(call.url, "http://x").searchParams
		const at = Number(q.get("cursor") ?? 0)
		return json(200, {
			items: [],
			groups: held.groups.slice(at, at + 2),
			matchedGroups: held.groups.length,
			matched: held.groups.reduce((n, g) => n + g.count, 0),
			nextCursor: at + 2 < held.groups.length ? String(at + 2) : null,
			revision: held.revision,
			indexing: false,
		})
	}
	const { api, calls } = scripted(answer)
	return { held, api, calls }
}

const hz = (s: RecordingChannelsStore) => s.get().items.map(g => g.frequencyHz)
const params = (call: Call | undefined) =>
	Object.fromEntries(new URL(call?.url ?? "", "http://x").searchParams)

const stores: RecordingChannelsStore[] = []
const store = (...a: ConstructorParameters<typeof RecordingChannelsStore>) => {
	const s = new RecordingChannelsStore(...a)
	stores.push(s)
	return s
}
afterEach(() => {
	for (const s of stores.splice(0)) s.dispose()
	vi.useRealTimers()
})

describe("recordings by frequency: the store", () => {
	it("asks for groups under the list's own search, in the chosen order, and pages on", async () => {
		const c = core([group(1e6), group(2e6), group(null)])
		const s = store(c.api)
		await s.show({ q: "fm", kept: true, sort: "count" })
		expect(params(c.calls[0])).toMatchObject({
			groupBy: "frequency",
			sort: "count",
			q: "fm",
			kept: "true",
		})
		expect(hz(s)).toEqual([1e6, 2e6])
		expect(s.get().meta).toMatchObject({ channels: 3, recordings: 3 })
		await s.loadMore()
		expect(params(c.calls[1])).toMatchObject({
			cursor: "2",
			groupBy: "frequency",
		})
		expect(hz(s)).toEqual([1e6, 2e6, null])
		expect(s.get().nextCursor).toBeNull()
	})

	it("a refresh reads again every page held, and its order and its absences replace them", async () => {
		const c = core([group(1e6), group(2e6), group(3e6), group(4e6)])
		const s = store(c.api)
		await s.show({ sort: "latest" })
		await s.loadMore()
		c.held.groups = [group(4e6, 2), group(1e6), group(3e6)]
		await s.refresh()
		expect(hz(s)).toEqual([4e6, 1e6, 3e6])
		expect(s.get().items[0]?.count).toBe(2)
	})

	it("held, the channels keep their places and only their figures move; released, the new order shows", async () => {
		const c = core([group(1e6), group(2e6)])
		const s = store(c.api)
		await s.show({ sort: "latest" })
		s.setHolding(true)
		c.held.groups = [group(5e6), group(2e6, 9), group(1e6)]
		await s.refresh()
		expect(hz(s)).toEqual([1e6, 2e6])
		expect(s.get().items[1]?.count).toBe(9)
		expect(s.get().heldNew).toBe(1)
		s.setHolding(false)
		expect(hz(s).slice(0, 2)).toEqual([5e6, 2e6])
	})

	it("an older core refuses the grouping: said as such, not retried", async () => {
		vi.useFakeTimers()
		const { api, calls } = scripted(() =>
			json(400, {
				error: "Bad Request",
				code: "RECORDINGS_QUERY_INVALID",
				message: "The recordings query is invalid",
			}),
		)
		const s = store(api)
		await s.show({ sort: "latest" })
		expect(channelsUnsupported(s.get())).toBe(true)
		await vi.advanceTimersByTimeAsync(120_000)
		expect(calls).toHaveLength(1)
	})

	it("follows the catalogue while the pane is open, and not after", async () => {
		const handlers = new Map<string, (data: unknown) => void>()
		let off = 0
		const events = {
			subscribe: () => () => (off += 1),
			on: (type: string, h: (data: unknown) => void) => {
				handlers.set(type, h)
				return () => handlers.delete(type)
			},
			onReconnected: () => () => undefined,
		} as unknown as EventsClient
		const c = core([group(1e6)])
		const s = store(c.api, events)
		const detach = s.attach({ sort: "latest" })
		await vi.waitFor(() => expect(hz(s)).toEqual([1e6]))
		c.held.groups = [group(2e6), group(1e6)]
		c.held.revision = 2
		handlers.get("recordings:changed")?.({ revision: 2 })
		await vi.waitFor(() => expect(hz(s)).toEqual([2e6, 1e6]), 5000)
		detach()
		expect(handlers.size).toBe(0)
		expect(off).toBe(1)
	})
})
