// A link to an Activity event opens the page a click on its row opens: the Transmission view for a transmission,
// the event detail for anything else; the address bar names the event either way.
import { afterEach, describe, expect, it } from "vitest"
import type { ActivityRecord, ActivitySummary } from "@wavekit/api-types"

import type { AppServices } from "../../src/app/services.ts"
import { transmissionRowOf } from "../../src/features/activity/transmission-link.ts"
import {
	isTransmissionRow,
	openTransmission,
	transmissionNav,
} from "../../src/features/transmission/nav.ts"
import { parseLink } from "../../src/shell/deep-link.ts"
import { applyLink, currentLink } from "../../src/shell/deep-link-sync.ts"
import { shellStore } from "../../src/shell/store.ts"
import { buildMockServer } from "../../mock/server.ts"

afterEach(() => {
	transmissionNav.set(null)
	shellStore.closeDrawer()
})

describe("the row behind an event's id", () => {
	it("is the one its list shows, for every kind of row", async () => {
		const server = await buildMockServer({ port: 0 })
		await server.app.ready()
		const get = async <T>(url: string) =>
			(await server.app.inject({ url })).json<T>()
		const api = {
			request: (_m: string, path: string, _b: unknown, o: { query: object }) =>
				get(
					`${path}?${new URLSearchParams(
						Object.entries(o.query).map(([k, v]) => [k, String(v)]),
					)}`,
				),
		} as unknown as Parameters<typeof transmissionRowOf>[0]
		const pages = await Promise.all(
			["hasRecording=true&limit=40", "limit=60"].map(q =>
				get<{ items: ActivitySummary[] }>(`/api/activity?${q}`),
			),
		)
		const rows = pages.flatMap(p => p.items)
		const calls = rows.filter(
			r => r.kind === "decoder-reception" && isTransmissionRow(r),
		)
		expect(calls.length).toBeGreaterThan(0)
		expect(rows.some(r => !isTransmissionRow(r))).toBe(true)
		for (const row of rows) {
			const record = await get<ActivityRecord>(`/api/activity/${row.eventId}`)
			const found = await transmissionRowOf(api, record)
			expect(found?.eventId ?? null).toBe(
				isTransmissionRow(row) ? row.eventId : null,
			)
		}
		await server.close()
	})

	it("leaves the event detail when the row cannot be read", async () => {
		const record = {
			eventId: "evt_c",
			commitSeq: "1",
			kind: "decoder-reception",
			producedAt: "2027-01-01T01:00:00.000Z",
			receivedAt: "2027-01-01T01:00:00.000Z",
			payload: {
				decoderId: "dsd",
				protocol: "DMR",
				category: "voice",
				title: null,
				entityKey: null,
				fields: [],
				provenance: { sourceId: "rx", frequency: null },
			},
		} as unknown as ActivityRecord
		const api = { request: () => Promise.reject(new Error("offline")) }
		expect(await transmissionRowOf(api, record)).toBeNull()
	})
})

describe("the address bar", () => {
	const restored: { openId: string | null }[] = []
	const services = {
		activity: {
			get: () => ({
				tokens: [],
				chip: null,
				range: { kind: "any" },
				audio: false,
				openId: null,
			}),
			restore: (v: { openId: string | null }) => void restored.push(v),
		},
	} as unknown as AppServices
	const open = (eventId: string) =>
		openTransmission(
			{ event: eventId },
			{ host: "activity", label: "Activity" },
		)

	it("names the transmission shown in Activity", () => {
		shellStore.openDrawer("activity")
		open("evt_1")
		expect(currentLink(services).activity?.openId).toBe("evt_1")
		transmissionNav.set(null)
		expect(currentLink(services).activity?.openId).toBeNull()
	})

	it("opens what a new link names over a view, and leaves the view it already names alone", () => {
		shellStore.openDrawer("activity")
		open("evt_1")
		applyLink(services, parseLink("#/activity/evt_1")!)
		expect(transmissionNav.get()?.ref).toEqual({ event: "evt_1" })
		expect(restored.at(-1)?.openId).toBeNull()
		applyLink(services, parseLink("#/activity/evt_2")!)
		expect(transmissionNav.get()).toBeNull()
		expect(restored.at(-1)?.openId).toBe("evt_2")
	})
})
