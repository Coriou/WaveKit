/** Snapshot validation yields on a deadline or after one slice of rows. Restore slices by count. */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import { ScannerPersistence } from "../../../../src/core/scanner/store/persistence.js"
import { SCANNER_LOAD_SLICE_ITEMS } from "../../../../src/core/scanner/store/slices.js"
import { createLogger } from "../../../../src/utils/logger.js"
import { counterIds, makeObs } from "../../../mocks/scanner/observations.js"

const logger = createLogger({ level: "fatal" })
const T0 = Date.UTC(2026, 9, 17, 12, 0, 0)
const dirs: string[] = []

afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
	)
})

/** A store with `channels` discoveries of `perChannel` observations each. */
function filledStore(channels: number, perChannel: number): DiscoveryStore {
	let now = T0
	const store = new DiscoveryStore({
		maxDiscoveries: 100_000,
		now: () => now,
		newId: counterIds(),
		rasters: () => [{ spacingHz: 12_500, firstChannelHz: 100_000_000 }],
	})
	let id = 0
	for (let c = 0; c < channels; c++)
		for (let k = 0; k < perChannel; k++) {
			now += 50
			store.ingest(
				makeObs({
					id: `o${id++}`,
					centreHz: 100_000_000 + c * 25_000,
					startedAt: now - 900,
					blocks: 3,
					snrDb: 25,
					cls: "analog-fm",
					hypotheses: [["analog-fm", 0.8]],
				}),
			)
		}
	return store
}

describe("scanner load slices", () => {
	it("restoreInSlices yields every slice and restores what restore() restores", async () => {
		const source = filledStore(40, 3)
		const snapshot = source.snapshot()
		const one = new DiscoveryStore({
			maxDiscoveries: 100_000,
			now: () => T0,
			newId: counterIds(),
		})
		one.restore(snapshot)
		const sliced = new DiscoveryStore({
			maxDiscoveries: 100_000,
			now: () => T0,
			newId: counterIds(),
		})
		let yields = 0
		await sliced.restoreInSlices(
			snapshot,
			async () => {
				yields += 1
			},
			16,
		)
		expect(sliced.snapshot()).toEqual(one.snapshot())
		// Items: each discovery inserted and normalised, each observation put.
		const items = 2 * snapshot.discoveries.length + snapshot.observations.length
		expect(snapshot.discoveries).toHaveLength(40)
		expect(yields).toBe(Math.floor(items / 16))
	})

	it("refuses ingest and a second restore until a sliced restore completes", async () => {
		const snapshot = filledStore(40, 3).snapshot()
		const store = new DiscoveryStore({
			maxDiscoveries: 100_000,
			now: () => T0 + 10_000_000,
			newId: counterIds(),
			rasters: () => [{ spacingHz: 12_500, firstChannelHz: 100_000_000 }],
		})
		const fresh = () =>
			makeObs({
				id: `late-${store.ingestsRefusedDuringRestore()}`,
				centreHz: 200_000_000,
				startedAt: T0 + 9_999_000,
				blocks: 3,
				snrDb: 25,
				cls: "analog-fm",
				hypotheses: [["analog-fm", 0.8]],
			})
		const during: string[] = []
		let second: unknown = null
		await store.restoreInSlices(
			snapshot,
			async () => {
				// Between slices, as another service running before the load completes would.
				expect(store.isRestoring()).toBe(true)
				during.push(store.ingest(fresh()).change)
				if (second === null)
					second = await store.restoreInSlices(snapshot).then(
						() => "resolved",
						(e: unknown) => e,
					)
			},
			16,
		)
		expect(during.length).toBeGreaterThan(0)
		expect(new Set(during)).toEqual(new Set(["transient"]))
		expect(store.ingestsRefusedDuringRestore()).toBe(during.length)
		expect(second).toMatchObject({ code: "SCANNER_STORE_RESTORING" })
		expect(() => {
			store.restore(snapshot)
		}).not.toThrow()
		// Nothing refused leaked into the store; after the load, ingest admits again.
		expect(store.snapshot().discoveries).toHaveLength(40)
		expect(store.isRestoring()).toBe(false)
		const after = store.ingest(fresh())
		expect(after.change).not.toBe("transient")
		expect(after.discoveryId).not.toBeNull()
	})

	it("loads a snapshot past one slice with a yield between validation slices", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wavekit-load-slices-"))
		dirs.push(dir)
		const store = filledStore(1_100, 1)
		const writer = new ScannerPersistence({ dir, logger, now: () => T0 })
		await writer.load()
		await writer.writeSnapshot(store.snapshot())
		await writer.closeSnapshotWorker()
		let yields = 0
		const reader = new ScannerPersistence({
			dir,
			logger,
			now: () => T0,
			yieldTurn: async () => {
				yields += 1
			},
		})
		const loaded = await reader.load()
		const d = loaded.discoveries.length
		const o = loaded.observations.length
		expect(d).toBe(1_100)
		expect(o).toBe(1_100)
		expect(loaded.discoveries).toEqual(store.snapshot().discoveries)
		// A deadline can end the slice even sooner.
		expect(yields).toBeGreaterThanOrEqual(
			Math.floor((d + o) / SCANNER_LOAD_SLICE_ITEMS),
		)
		await reader.closeSnapshotWorker()
	})
})
