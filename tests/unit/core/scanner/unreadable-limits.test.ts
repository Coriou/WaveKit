import type * as FS from "node:fs/promises"
import { mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import type { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type { EvidenceStore } from "../../../../src/core/scanner/store/evidence-store.js"
import type { ScannerPersistence } from "../../../../src/core/scanner/store/persistence.js"
import { makeObs } from "../../../mocks/scanner/observations.js"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

const fault = vi.hoisted(() => ({ file: "" }))
vi.mock("node:fs/promises", async original => {
	const fs = await original<typeof FS>()
	return {
		...fs,
		readFile: (...args: Parameters<typeof fs.readFile>) => {
			if (args[0] === fault.file)
				return Promise.reject(
					Object.assign(new Error("read failed"), { code: "EIO" }),
				)
			return fs.readFile(...args)
		},
	}
})
afterEach(() => {
	fault.file = ""
	vi.restoreAllMocks()
})
const now = Date.now()
const old = now - 200 * 86_400_000
const limits = {
	discoveryMaxAgeDays: 365,
	maxDiscoveries: 10,
	maxAgeDays: 365,
	maxRecordingsMb: 512,
	maxCapturesMb: 256,
	maxEvidenceMb: 64,
	maxJournalMb: 64,
	minFreeDiskMb: 2048,
}

async function start(dir?: string) {
	const h = serviceHarness({
		...(dir ? { dir } : {}),
		now: () => now,
		patch: s => {
			s.enabled = false // drive maintenance explicitly
			s.storage.maxDiscoveries = 1
		},
	})
	const core = h.service as unknown as {
		store: DiscoveryStore
		evidence: EvidenceStore
		persistence: ScannerPersistence
		maintenance(): Promise<void>
	}
	const disk = vi.fn(async () => ({ freeBytes: 1e12 }))
	Object.assign(core.evidence, { statfs: disk })
	await h.service.start()
	const receive = (id: string, centreHz: number, startedAt: number) =>
		core.store.ingest(makeObs({ id, centreHz, startedAt })).discoveryId
	return {
		...h,
		evidence: core.evidence,
		persistence: core.persistence,
		maintenance: () => core.maintenance(),
		disk,
		receive,
	}
}

async function seed() {
	const h = await start()
	await h.service.patchSettings({ storage: limits })
	const id = h.receive("old", 446_000_000, old)!
	await h.service.stop()
	const folder = join(h.dir, "evidence", id)
	await mkdir(folder, { recursive: true })
	const file = join(folder, "psd.json")
	await writeFile(file, "{}")
	await utimes(file, old / 1000, old / 1000)
	return { dir: h.dir, id, file, settings: join(h.dir, "settings.json") }
}

it.each(["EIO", "invalid"])(
	"preserves limits, old finds and evidence on two %s starts",
	async kind => {
		const { dir, id, file, settings } = await seed()
		const saved = await readFile(settings)
		if (kind === "invalid") await writeFile(settings, "{")
		const original = await readFile(settings)
		for (let boot = 0; boot < 2; boot++) {
			const orphan = join(dir, "recordings", "dv", "probe-old")
			await mkdir(orphan, { recursive: true })
			if (kind === "EIO") fault.file = settings
			const h = await start(dir)
			try {
				await h.maintenance()
				expect(h.service.getDiscovery(id)?.id).toBe(id)
				expect(await readFile(file, "utf8")).toBe("{}")
				expect(h.service.status().retentionPaused).toBe(true)
				expect(h.service.status().stateIssue).toBeUndefined()
				expect(await readdir(join(dir, "recordings", "dv"))).not.toContain(
					"probe-old",
				)
				expect(h.receive("new", 446_300_000, now)).toBeFalsy()
				expect(h.service.getDiscovery(id)?.id).toBe(id)
				await expect(
					h.service.patchSettings({ cpuBudgetCores: 2 }),
				).rejects.toMatchObject({ statusCode: 503 })
				const save = () =>
					h.evidence.writeIq(id, Buffer.from([1, 2]), {
						centreHz: 446_000_000,
						sampleRateHz: 1,
					})
				expect(await save()).toBeTruthy()
				h.disk.mockResolvedValue({ freeBytes: 0 })
				await h.maintenance()
				expect(h.service.status().disk).toBe("disk-low")
				expect(await save()).toBeNull()
			} finally {
				await h.service.stop()
				fault.file = ""
			}
			expect(await readFile(settings)).toEqual(original)
		}
		if (kind === "invalid") await writeFile(settings, saved)
		const again = await start(dir)
		try {
			expect(again.service.status().retentionPaused).toBeUndefined()
			await again.maintenance()
			expect(again.service.getDiscovery(id)?.id).toBe(id)
			expect(again.receive("new", 446_300_000, now)).toBeTruthy()
			expect(await readFile(file, "utf8")).toBe("{}")
		} finally {
			await again.service.stop()
		}
	},
)

it("requires a successful save before enabling automatic removal", async () => {
	const { dir, id, settings } = await seed()
	fault.file = settings
	const h = await start(dir)
	try {
		const save = () =>
			h.service.patchSettings({
				storage: { ...limits, discoveryMaxAgeDays: 90 },
			})
		vi.spyOn(h.persistence, "writeSettings").mockRejectedValueOnce(
			new Error("write failed"),
		)
		await expect(save()).rejects.toMatchObject({ statusCode: 500 })
		await h.maintenance()
		expect(h.service.getDiscovery(id)?.id).toBe(id)
		await save()
		expect(h.service.status().retentionPaused).toBeUndefined()
		await h.maintenance()
		expect(h.service.getDiscovery(id)).toBeUndefined()
	} finally {
		await h.service.stop()
	}
})

it("still saves calls and rotates new covered parts without pruning existing history", async () => {
	const { dir, id, settings } = await seed()
	const journal = join(dir, "journal")
	const original = join(journal, (await readdir(journal))[0]!)
	const before = await readFile(original)
	fault.file = settings
	const h = await start(dir)
	try {
		const probe = join(dir, "recordings", "dv", "probe-source")
		await mkdir(probe, { recursive: true })
		const name = "20261009_120000_00042_YSF_1A3_GROUP_TGT_9_SRC_2001.wav"
		const startedAt = new Date(2026, 9, 9, 12).getTime()
		await writeFile(join(probe, name), "synthetic")
		await h.evidence.linkProbeRecordings(probe, [
			{
				observationId: "old",
				discoveryId: id,
				talkgroup: "9",
				source: "2001",
				startedAt,
				endedAt: startedAt + 6000,
				encrypted: false,
			},
		])
		expect(
			await readFile(join(dir, "recordings", "dv", id, name), "utf8"),
		).toBe("synthetic")
		await h.service.patchDiscovery(id, { keep: true })
		expect(await readdir(journal)).toHaveLength(2)
		const store = (h.service as unknown as { store: DiscoveryStore }).store
		await h.persistence.writeSnapshotOf(store)
		const removed = await h.persistence.pruneJournal({
			maxAgeDays: 30,
			maxBytes: 1,
		})
		expect(removed.deleted).toHaveLength(1)
		expect(await readFile(original)).toEqual(before)
	} finally {
		await h.service.stop()
	}
})

it("uses the saved age even when a pass began before recovery", async () => {
	const { dir, id, settings } = await seed()
	fault.file = settings
	const h = await start(dir)
	const gate = Promise.withResolvers<void>()
	vi.spyOn(h.service.spectrum, "persist").mockReturnValueOnce(gate.promise)
	const pass = h.maintenance()
	try {
		await h.service.patchSettings({ storage: limits })
		gate.resolve()
		await pass
		expect(h.service.getDiscovery(id)?.id).toBe(id)
	} finally {
		gate.resolve()
		await h.service.stop()
	}
})

it("a failed overlapping save cannot reset a successful recovery to defaults", async () => {
	const { dir, id, settings } = await seed()
	fault.file = settings
	const h = await start(dir)
	try {
		vi.spyOn(h.persistence, "writeSettings").mockRejectedValueOnce(
			new Error("cannot preserve original"),
		)
		const first = h.service.patchSettings({ storage: limits })
		const second = h.service.patchSettings({ storage: limits })
		await expect(first).rejects.toMatchObject({ statusCode: 500 })
		await second
		expect(h.service.settings().storage.discoveryMaxAgeDays).toBe(365)
		await h.maintenance()
		expect(h.service.getDiscovery(id)?.id).toBe(id)
	} finally {
		await h.service.stop()
	}
})

it("refuses a deletion before it can erase evidence after the last journal number", async () => {
	const { dir, id, file } = await seed()
	const path = join(dir, "discoveries.json")
	const snapshot = JSON.parse(await readFile(path, "utf8")) as {
		lastSeq: number
	}
	snapshot.lastSeq = Number.MAX_SAFE_INTEGER - 1
	await writeFile(path, JSON.stringify(snapshot))
	const h = await start(dir)
	try {
		expect(h.service.status().stateIssue).toBeUndefined()
		// The attempted deletion arrives before the final edit finishes writing.
		await Promise.all([
			h.service.patchDiscovery(id, { label: "last edit" }),
			expect(h.service.deleteDiscovery(id)).rejects.toMatchObject({
				statusCode: 503,
			}),
		])
		await expect(
			h.service.patchDiscovery(id, { keep: true }),
		).rejects.toMatchObject({ statusCode: 503 })
		expect(h.service.status().stateIssue).toBe("state-unreadable")
		expect(h.service.getDiscovery(id)?.operator).toEqual({ label: "last edit" })
		expect(await readFile(file, "utf8")).toBe("{}")
	} finally {
		await h.service.stop()
	}
	const reopened = await start(dir)
	try {
		expect(reopened.service.status().stateIssue).toBe("state-unreadable")
		expect(reopened.service.getDiscovery(id)?.operator).toEqual({
			label: "last edit",
		})
		await expect(reopened.service.deleteDiscovery(id)).rejects.toMatchObject({
			statusCode: 503,
		})
	} finally {
		await reopened.service.stop()
	}
	expect(await readFile(file, "utf8")).toBe("{}")
})
