import WebSocket from "ws"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type {
	RecordingFrequencyGroup,
	RecordingInventoryPage,
} from "@wavekit/api-types"
import { MANY_CHANNELS, MANY_UNKNOWN } from "../../mock/recordings-many.ts"
import { buildMockServer } from "../../mock/server.ts"
import type { MockServer } from "../../mock/server.ts"

describe("mock recordings by frequency (the large catalogue)", () => {
	let server: MockServer
	beforeAll(async () => {
		server = await buildMockServer({ port: 0, manyRecordings: true })
		await server.app.ready()
	})
	afterAll(async () => {
		await server.close()
	})
	const list = async (query: string) => {
		const res = await server.app.inject({
			method: "GET",
			url: `/api/recordings?${query}`,
		})
		return { status: res.statusCode, body: res.json<RecordingInventoryPage>() }
	}
	const channels = async (query: string) => {
		const out: RecordingFrequencyGroup[] = []
		let cursor: string | null = null
		do {
			const { body } = await list(
				`groupBy=frequency&limit=200&${query}${cursor === null ? "" : `&cursor=${cursor}`}`,
			)
			expect(body.items).toEqual([])
			out.push(...(body.groups ?? []))
			cursor = body.nextCursor
		} while (cursor !== null)
		return out
	}

	it("holds about 500 channels and 4,000 recordings, counted once each", async () => {
		const { body } = await list("groupBy=frequency&limit=1")
		const all = await channels("sort=count")
		expect(all.length).toBe(body.matchedGroups)
		expect(all.length).toBeGreaterThanOrEqual(MANY_CHANNELS)
		expect(new Set(all.map(g => g.frequencyHz)).size).toBe(all.length)
		expect(all.reduce((n, g) => n + g.count, 0)).toBe(body.matched)
		expect(body.matched).toBeGreaterThan(3900)
		for (const g of all) expect(g.analog + g.digital + g.data).toBe(g.count)
		const unknown = all.find(g => g.frequencyHz === null)
		expect(unknown?.count).toBeGreaterThanOrEqual(MANY_UNKNOWN)
		expect(unknown?.name).toBeNull()
	})

	it("orders by latest, count and frequency, the unknown frequency last", async () => {
		const latest = await channels("")
		expect(latest.map(g => g.latest)).toEqual(
			latest
				.map(g => g.latest)
				.sort()
				.reverse(),
		)
		const counts = (await channels("sort=count")).map(g => g.count)
		expect(counts).toEqual([...counts].sort((a, b) => b - a))
		const hz = (await channels("sort=frequency")).map(g => g.frequencyHz)
		expect(hz.at(-1)).toBeNull()
		const known = hz.slice(0, -1) as number[]
		expect(known).toEqual([...known].sort((a, b) => a - b))
	})

	it("opens a channel and the unknown frequency with groupHz", async () => {
		const [top] = await channels("sort=count")
		const one = await list(`groupHz=${top?.frequencyHz ?? "unknown"}`)
		expect(one.body.matched).toBe(top?.count)
		expect(one.body.groups).toBeUndefined()
		const none = await list("groupHz=unknown&limit=200")
		expect(none.body.items.every(i => i.frequencyHz === null)).toBe(true)
	})

	it("refuses what the core refuses", async () => {
		for (const q of [
			"groupBy=name",
			"groupBy=frequency&groupHz=145500000",
			"groupBy=frequency&sort=date",
			"sort=count",
			"groupHz=145.5",
		])
			expect({ q, status: (await list(q)).status }).toEqual({ q, status: 400 })
	})

	it("pages rows in the chosen order", async () => {
		const first = await list("sort=duration&limit=50")
		const next = await list(
			`sort=duration&limit=50&cursor=${first.body.nextCursor}`,
		)
		const all = [...first.body.items, ...next.body.items]
		const ms = all.map(i => i.durationMs ?? -1)
		expect(ms).toEqual([...ms].sort((a, b) => b - a))
		expect(new Set(all.map(i => i.id)).size).toBe(100)
	})
})

describe("mock recordings notices", () => {
	it("tells a subscriber of the recordings channel that the catalogue changed, with its revision", async () => {
		const server = await buildMockServer({ port: 0, audioPort: 0 })
		try {
			const api = (await server.listen()).apiUrl
			const socket = new WebSocket(`${api.replace(/^http/, "ws")}/ws`)
			const messages: { type: string; data: unknown }[] = []
			socket.on("message", (raw: Buffer) =>
				messages.push(JSON.parse(raw.toString("utf-8")) as never),
			)
			const next = (type: string) =>
				expect.poll(() => messages.find(m => m.type === type)?.data)
			await new Promise(resolve => socket.once("open", resolve))
			socket.send(
				JSON.stringify({ type: "subscribe", channels: ["recordings"] }),
			)
			await next("subscribed").toEqual({ channels: ["recordings"] })
			const list = async () =>
				(await (
					await fetch(`${api}/api/recordings?limit=200`)
				).json()) as RecordingInventoryPage
			const before = await list()
			const item = before.items.find(i => !i.kept)
			await fetch(
				`${api}/api/recordings/${encodeURIComponent(item?.id ?? "")}/keep`,
				{ method: "PUT" },
			)
			await next("recordings:changed").toMatchObject({
				revision: (await list()).revision,
				changed: 1,
			})
			expect((await list()).revision).not.toBe(before.revision)
			socket.close()
		} finally {
			await server.close()
		}
	})
})
