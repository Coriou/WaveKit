/** The mock's scanner recording rows say what they hold and when the signal began, as the core's do. */
import type {
	ActivityRecord,
	ActivitySearchPage,
	RecordingInventoryPage,
} from "@wavekit/api-types"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { MockServer } from "../../mock/server.ts"
import { buildMockServer } from "../../mock/server.ts"

describe("mock recording content", () => {
	let server: MockServer
	beforeAll(async () => {
		server = await buildMockServer({
			port: 0,
			audioOrigin: "http://localhost:3102",
		})
		await server.app.ready()
	})
	afterAll(async () => {
		await server.close()
	})
	const get = (url: string) => server.app.inject({ method: "GET", url })

	it("seeds a pager burst, a data burst, an unknown and speech, titled as the core titles them", async () => {
		const page = (
			await get("/api/activity?kinds=recording-change&limit=100")
		).json<ActivitySearchPage>()
		const titles = new Map(
			page.items.map(i => [
				i.fields.find(f => f.key === "content")?.value,
				i.title,
			]),
		)
		const voice = (
			await get(
				"/api/activity?kinds=recording-change&categories=voice&limit=100",
			)
		).json<ActivitySearchPage>()
		expect(voice.items.length).toBeGreaterThan(0)
		expect(voice.items.some(r => r.title === "Digital signal")).toBe(false)
		expect(
			page.items.filter(r => r.title === "Digital signal").map(r => r.category),
		).toEqual(["other", "other"])
		expect(titles).toEqual(
			new Map([
				["pager-burst", "Digital signal"],
				["data-burst", "Digital signal"],
				["unknown", "FM transmission"],
				["speech", "FM voice"],
			]),
		)
	})

	it("serves the record behind a row with the same content and signal", async () => {
		const page = (
			await get("/api/activity?kinds=recording-change&limit=100")
		).json<ActivitySearchPage>()
		const inventory = (
			await get("/api/recordings?limit=200")
		).json<RecordingInventoryPage>()
		for (const row of page.items) {
			const record = (
				await get(`/api/activity/${row.eventId}`)
			).json<ActivityRecord>()
			if (record.kind !== "recording-change") throw new Error(record.kind)
			const field = (key: string) => row.fields.find(f => f.key === key)?.value
			expect(record.payload.recordingId).toBe(row.recording?.id)
			expect(record.payload.content).toBe(field("content"))
			expect(
				inventory.items.find(r => r.key === record.payload.recordingId),
			).toMatchObject({
				content: record.payload.content,
				signal: record.payload.signal,
			})
			expect(record.payload.signal).toEqual({
				startedAt: row.producedAt,
				durationMs: field("signalDurationMs"),
			})
			expect(record.payload.signal?.durationMs).toBeLessThan(
				record.payload.durationMs,
			)
		}
	})
})
