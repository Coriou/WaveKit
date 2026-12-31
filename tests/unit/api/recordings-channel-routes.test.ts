/**
 * The recordings list route over a real catalogue: the item's verdict facts (`speech`, `keptBy`,
 * `startedAt`, `observationId`) and the channel scopes (`channelHz`, `nearHz` + `toleranceHz`,
 * `matchedByChannel`) on the wire, and a 400 naming a contradictory scope. Synthetic files only.
 */
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Fastify from "fastify"
import pino from "pino"
import { afterEach, describe, expect, it } from "vitest"
import type {
	RecordingInventoryPage,
	ResolvedBandPlanView,
} from "@wavekit/api-types"
import {
	recordingRoutes,
	type RecordingRoutesOptions,
} from "../../../src/api/routes/recordings.js"
import {
	projectBuiltinPacks,
	builtinPackIdFor,
} from "../../../src/core/bandplans/builtin-packs.js"
import { resolveBandPlans } from "../../../src/core/bandplans/resolve.js"
import { createRecordingInventory } from "../../../src/core/recordings/inventory.js"

const logger = pino({ level: "silent" })
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c()
})

const DISCOVERY = { id: "d_01ROUTECHAN", hz: 446_006_250 }
const OP = "00000000-0000-4000-8000-000000000001"

function wav(): Buffer {
	const b = Buffer.alloc(44 + 1600)
	b.write("RIFF", 0, "ascii")
	b.writeUInt32LE(36 + 1600, 4)
	b.write("WAVE", 8, "ascii")
	b.write("fmt ", 12, "ascii")
	b.writeUInt32LE(16, 16)
	b.writeUInt16LE(1, 20)
	b.writeUInt16LE(1, 22)
	b.writeUInt32LE(8000, 24)
	b.writeUInt32LE(16000, 28)
	b.writeUInt16LE(2, 32)
	b.writeUInt16LE(16, 34)
	b.write("data", 36, "ascii")
	b.writeUInt32LE(1600, 40)
	return b
}

describe("recordings route: verdict and channel", () => {
	it("keys drift and midpoint neighbours to the active region's raster in both views", async () => {
		const root = await mkdtemp(join(tmpdir(), "recording-plan-"))
		cleanups.push(() => rm(root, { recursive: true, force: true }))
		const centres = [
			145611000, 145612400, 145612600, 145618749, 145618751, 446012499,
			446012501, 446006250, 446018750, 466024900, 466025100, 466018750,
			466021875, 466037500, 466031150, 466031350, 466034375, 466040625,
		]
		const packs = new Map(projectBuiltinPacks().map(p => [p.id, p]))
		let region: "EU" | "US" = "EU"
		const bandPlan = (): ResolvedBandPlanView => ({
			...resolveBandPlans({
				packs,
				stack: [{ packId: builtinPackIdFor(region), enabled: true }],
				operatorBands: [],
				edits: [],
			}),
			store: { state: "unavailable" },
			context: { region, effectiveCountry: null },
		})
		for (const i of centres.keys()) {
			const dir = join(root, "analog", `d_${i}`)
			await mkdir(dir, { recursive: true })
			await writeFile(join(dir, "call.wav"), wav())
		}
		const inventory = createRecordingInventory({
			dsdFmeDirs: () => [],
			scannerRecordingsDir: () => root,
			discoveryCentreHz: id => centres[Number(id.slice(2))] ?? null,
			now: () => Date.now() + 60000,
			logger,
		})
		cleanups.push(() => inventory.close?.())
		const app = Fastify({ logger: false })
		await app.register(recordingRoutes, {
			inventory,
			bandPlan,
			authorize: () => undefined,
			savedFrequencies: () => [
				{ frequencyHz: 145611000, name: "Offset" },
				{ frequencyHz: 145612500, name: "Centre" },
			],
			access: {
				leaseDownload: () => ({ kind: "rejected", reason: "capacity" }),
			},
		} satisfies RecordingRoutesOptions)
		cleanups.push(() => app.close())
		const get = async (q: string) => {
			const res = await app.inject({ url: `/api/recordings?${q}` })
			expect(res.statusCode).toBe(200)
			return res.json<RecordingInventoryPage>()
		}
		const summary = () => get("groupBy=frequency&sort=frequency")
		expect((await summary()).groups).toMatchObject([
			{ frequencyHz: 145612500, count: 4, name: "Centre" },
			{ frequencyHz: 145625000, count: 1 },
			{ frequencyHz: 446006250, count: 1 },
			{ frequencyHz: 446009375, count: 1 },
			{ frequencyHz: 446015625, count: 1 },
			{ frequencyHz: 446018750, count: 1 },
			{ frequencyHz: 466018750, count: 1 },
			{ frequencyHz: 466021875, count: 1 },
			{ frequencyHz: 466025000, count: 2 },
			{ frequencyHz: 466031250, count: 2 },
			{ frequencyHz: 466034375, count: 1 },
			{ frequencyHz: 466037500, count: 1 },
			{ frequencyHz: 466040625, count: 1 },
		])
		expect(
			(await get("groupHz=466025000&sort=frequency")).items.map(
				x => x.frequencyHz,
			),
		).toEqual([466024900, 466025100])
		expect(
			(await get("groupHz=145612500&sort=frequency")).items.map(
				x => x.frequencyHz,
			),
		).toEqual(centres.slice(0, 4))
		region = "US"
		expect((await summary()).groups?.[0]?.frequencyHz).toBe(145605000)
		expect((await get("groupHz=145612500")).matched).toBe(0)
		region = "EU"
		expect((await get("groupHz=145612500")).matched).toBe(4)
	})

	it("serves the verdict facts and the channel scopes", async () => {
		const root = await mkdtemp(join(tmpdir(), "wk-rec-route-"))
		cleanups.push(() => rm(root, { recursive: true, force: true }))
		const folder = join(root, "recordings", "analog", DISCOVERY.id)
		await mkdir(folder, { recursive: true })
		const file = join(folder, `analog-${OP}.wav`)
		await writeFile(file, wav())
		const old = (Date.now() - 120_000) / 1000
		await utimes(file, old, old)
		const receiptDir = join(root, ".analog-operations", OP)
		await mkdir(receiptDir, { recursive: true })
		await writeFile(
			join(receiptDir, "receipt.json"),
			JSON.stringify({
				version: 1,
				operationId: OP,
				observationId: "o_ROUTE",
				outcome: "finalized",
				cutReason: "completed",
				keptBy: "prior-none",
				speechHeard: false,
				startedAt: "2026-11-16T10:00:00.000Z",
			}),
		)
		const inventory = createRecordingInventory({
			dsdFmeDirs: () => [],
			scannerRecordingsDir: () => join(root, "recordings"),
			discoveryOwner: id =>
				id === DISCOVERY.id ? { id, frequencyHz: DISCOVERY.hz } : null,
			logger,
		})
		cleanups.push(() => inventory.close?.())
		const app = Fastify({ logger: false })
		await app.register(recordingRoutes, {
			inventory,
			savedFrequencies: () => [{ frequencyHz: DISCOVERY.hz, name: "Local" }],
			authorize: () => undefined,
			access: {
				leaseDownload: () => ({
					kind: "attached",
					active: () => true,
					release: () => undefined,
				}),
			},
		} as unknown as RecordingRoutesOptions)
		cleanups.push(() => app.close())
		const get = async (query: string) => {
			const res = await app.inject({
				method: "GET",
				url: `/api/recordings?${query}`,
			})
			return {
				status: res.statusCode,
				body: res.json() as RecordingInventoryPage & {
					fields?: { field: string }[]
				},
			}
		}
		const exact = await get(`channelHz=${DISCOVERY.hz}`)
		expect(exact.status).toBe(200)
		expect(exact.body.items).toHaveLength(1)
		expect(exact.body.items[0]).toMatchObject({
			frequencyHz: DISCOVERY.hz,
			speech: "not-heard",
			keptBy: "prior-none",
			startedAt: "2026-11-16T10:00:00.000Z",
			observationId: "o_ROUTE",
		})
		const summary = await get("groupBy=frequency&sort=count&q=446")
		expect(summary.status).toBe(200)
		expect(summary.body.groups).toEqual([
			{
				frequencyHz: DISCOVERY.hz,
				name: "Local",
				count: 1,
				kept: 0,
				analog: 1,
				digital: 0,
				data: 0,
				durationMs: 100,
				unknownDurations: 0,
				latest: exact.body.items[0]?.modifiedAt,
			},
		])
		const group = await get(`groupHz=${DISCOVERY.hz}&sort=duration&q=446`)
		expect(group.body.items).toEqual(exact.body.items)
		for (const invalid of [
			"groupBy=bad",
			"groupBy=frequency&groupHz=1",
			"groupHz=bad",
			"sort=count",
			"sort=date&sort=date",
			"groupBy=frequency&sort=duration",
		]) {
			expect((await get(invalid)).status).toBe(400)
		}
		const near = await get(`nearHz=${DISCOVERY.hz + 10_000}&toleranceHz=12500`)
		expect(near.status).toBe(200)
		expect(near.body.matched).toBe(1)
		expect(near.body.matchedByChannel).toEqual([
			{ frequencyHz: DISCOVERY.hz, count: 1 },
		])
		const none = await get(`channelHz=${DISCOVERY.hz + 12_500}`)
		expect(none.body.items).toEqual([])
		const bad = await get("toleranceHz=10")
		expect(bad.status).toBe(400)
		expect(bad.body.fields?.map(f => f.field)).toEqual(["toleranceHz"])
		const both = await get(`channelHz=1&nearHz=1`)
		expect(both.status).toBe(400)
	})
})
