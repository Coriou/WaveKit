/**
 * The closing sweep removes only folders the final walk listed empty and those holding a
 * file the pass deleted. It never needs a walk of its own. A node:fs/promises seam counts
 * every readdir.
 */
import { existsSync } from "node:fs"
import type * as FsPromisesModule from "node:fs/promises"
import {
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rename,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RecordingProtection } from "../../../../src/core/recordings/contract.js"
import { EvidenceStore } from "../../../../src/core/scanner/store/evidence-store.js"
import type { StorageCaps } from "../../../../src/core/scanner/store/evidence-store.js"
import { createLogger } from "../../../../src/utils/logger.js"

type FsPromises = typeof FsPromisesModule

/** Every readdir path the store asks for; `beforeRmdir` runs once before the first rmdir. */
const seam = vi.hoisted(() => ({
	readdirs: [] as string[],
	orderedBase: null as string | null,
	afterStat: null as ((path: string) => Promise<void>) | null,
	beforeRmdir: null as (() => Promise<void>) | null,
}))

vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<FsPromises>()
	const readdirCounted = ((...args: Parameters<FsPromises["readdir"]>) => {
		const path = args[0]
		if (typeof path === "string") seam.readdirs.push(path)
		if (path === seam.orderedBase)
			return actual.readdir(path).then(names => names.sort())
		return actual.readdir(...args)
	}) as FsPromises["readdir"]
	const rmdirHooked = async (
		...args: Parameters<FsPromises["rmdir"]>
	): Promise<void> => {
		const step = seam.beforeRmdir
		seam.beforeRmdir = null
		if (step) await step()
		return actual.rmdir(...args)
	}
	const lstatHooked = (async (...args: Parameters<FsPromises["lstat"]>) => {
		const info = await actual.lstat(...args)
		if (typeof args[0] === "string") await seam.afterStat?.(args[0])
		return info
	}) as FsPromises["lstat"]
	const wrapped = {
		readdir: readdirCounted,
		rmdir: rmdirHooked,
		lstat: lstatHooked,
	}
	return { ...actual, ...wrapped, default: { ...actual, ...wrapped } }
})

const logger = createLogger({ level: "fatal" })
const DAY = 86_400_000
const CAPS: StorageCaps = {
	maxRecordingsMb: 512,
	maxEvidenceMb: 64,
	maxAgeDays: 1,
	minFreeDiskMb: 0,
}
// Use the same time base as the PSD and IQ files the store itself writes.
const NOW = Date.now()
const dirs: string[] = []

afterEach(async () => {
	seam.readdirs = []
	seam.orderedBase = null
	seam.beforeRmdir = null
	seam.afterStat = null
	vi.restoreAllMocks()
	await Promise.all(
		dirs.splice(0).map(d => rm(d, { recursive: true, force: true })),
	)
})

const keepsNothing: RecordingProtection = {
	isProtected: () => false,
	isDsdFmeFileProtected: () => false,
	isScannerFileProtected: () => false,
	discoveryHoldsKept: () => false,
}

async function tempRoot(): Promise<string> {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "wavekit-empty-dirs-")),
	)
	dirs.push(root)
	return root
}

function storeAt(root: string, guarded: boolean): EvidenceStore {
	return new EvidenceStore({
		dir: root,
		caps: CAPS,
		logger,
		now: () => NOW,
		statfs: async () => ({ freeBytes: 1e12 }),
		...(guarded ? { protection: keepsNothing } : {}),
	})
}

async function put(root: string, rel: string, ageMs: number): Promise<void> {
	const path = join(root, rel)
	await mkdir(join(path, ".."), { recursive: true })
	await writeFile(path, Buffer.alloc(1_000))
	const t = (NOW - ageMs) / 1000
	await utimes(path, t, t)
}

for (const guarded of [false, true])
	describe(`retention's empty-folder sweep (${guarded ? "guarded" : "unguarded"})`, () => {
		it("removes folders the walk listed empty and folders this pass emptied, nothing else", async () => {
			const root = await tempRoot()
			// already empty (emptied by someone else since the last pass)
			await mkdir(join(root, "recordings", "dv", "d_EMPTY"), {
				recursive: true,
			})
			await mkdir(join(root, "evidence", "d_EVEMPTY"), { recursive: true })
			// emptied by this pass's age expiry
			await put(root, "recordings/analog/d_OLD/a.wav", 3 * DAY)
			await put(root, "evidence/d_EVOLD/e.json", 3 * DAY)
			// partly emptied: one fresh file stays
			await put(root, "recordings/dv/d_HALF/old.wav", 3 * DAY)
			await put(root, "recordings/dv/d_HALF/new.wav", 3_600_000)
			// excluded: an empty probe folder, a non-discovery folder, a nested folder
			await mkdir(join(root, "recordings", "dv", "probe-scn-1", "WAV"), {
				recursive: true,
			})
			await mkdir(join(root, "recordings", "dv", "notes"), {
				recursive: true,
			})
			await mkdir(join(root, "recordings", "dv", "d_NEST", "sub"), {
				recursive: true,
			})
			const { deleted } = await storeAt(root, guarded).retention(new Set())
			expect(deleted.sort()).toEqual(
				[
					join("evidence", "d_EVOLD", "e.json"),
					join("recordings", "analog", "d_OLD", "a.wav"),
					join("recordings", "dv", "d_HALF", "old.wav"),
				].sort(),
			)
			expect((await readdir(join(root, "recordings", "dv"))).sort()).toEqual([
				"d_HALF",
				"d_NEST",
				"notes",
				"probe-scn-1",
			])
			expect(await readdir(join(root, "recordings", "analog"))).toEqual([])
			expect(await readdir(join(root, "evidence"))).toEqual([])
			expect(
				existsSync(join(root, "recordings", "dv", "probe-scn-1", "WAV")),
			).toBe(true)
			expect(existsSync(join(root, "recordings", "dv", "d_NEST", "sub"))).toBe(
				true,
			)
			// the category roots themselves stay
			expect(existsSync(join(root, "recordings", "analog"))).toBe(true)
			expect(existsSync(join(root, "evidence"))).toBe(true)
		})

		it("an unchanged store lists every folder once per pass, not twice", async () => {
			const root = await tempRoot()
			const folders = 20
			for (let i = 0; i < folders; i++)
				await put(root, `recordings/dv/d_F${i}/call.wav`, 3_600_000)
			const store = storeAt(root, guarded)
			await store.retention(new Set())
			seam.readdirs = []
			const { deleted } = await store.retention(new Set())
			expect(deleted).toEqual([])
			const listedFolder = seam.readdirs.filter(p =>
				/\/recordings\/dv\/d_F\d+$/.test(p),
			)
			// the walk lists each folder once; the sweep lists none of them again
			expect(listedFolder.length).toBe(folders)
			expect(new Set(listedFolder).size).toBe(folders)
			for (let i = 0; i < folders; i++)
				expect(existsSync(join(root, "recordings", "dv", `d_F${i}`))).toBe(true)
		})

		it("a folder written to between the walk and the sweep stays", async () => {
			const root = await tempRoot()
			await mkdir(join(root, "recordings", "dv", "d_RACE"), {
				recursive: true,
			})
			seam.beforeRmdir = async () => {
				await writeFile(
					join(root, "recordings", "dv", "d_RACE", "fresh.wav"),
					Buffer.alloc(10),
				)
			}
			await storeAt(root, guarded).retention(new Set())
			expect(
				existsSync(join(root, "recordings", "dv", "d_RACE", "fresh.wav")),
			).toBe(true)
		})

		it("a folder emptied after the walk is removed by the next pass", async () => {
			const root = await tempRoot()
			await put(root, "recordings/dv/d_LATE/kept.wav", 3_600_000)
			const store = storeAt(root, guarded)
			await store.retention(new Set())
			expect(existsSync(join(root, "recordings", "dv", "d_LATE"))).toBe(true)
			await rm(join(root, "recordings", "dv", "d_LATE", "kept.wav"))
			await store.retention(new Set())
			expect(existsSync(join(root, "recordings", "dv", "d_LATE"))).toBe(false)
		})

		it("never removes through a symlinked discovery folder", async () => {
			const root = await tempRoot()
			const outside = await tempRoot()
			await mkdir(join(outside, "target"), { recursive: true })
			await mkdir(join(root, "recordings", "dv"), { recursive: true })
			await symlink(
				join(outside, "target"),
				join(root, "recordings", "dv", "d_LINK"),
			)
			await storeAt(root, guarded).retention(new Set())
			expect(existsSync(join(outside, "target"))).toBe(true)
			expect(existsSync(join(root, "recordings", "dv", "d_LINK"))).toBe(true)
		})
	})

describe("guarded evidence folder accounting", () => {
	it("reads only new and changed evidence folders until the paced audit", async () => {
		const root = await tempRoot()
		const store = storeAt(root, true)
		const clock = vi.spyOn(performance, "now").mockReturnValue(0)
		const listed = async () => {
			seam.readdirs = []
			await store.retention(new Set())
			return seam.readdirs
				.filter(dir => dir.startsWith(join(root, "evidence") + "/"))
				.sort()
		}
		const a = join(root, "evidence/d_A")
		const b = join(root, "evidence/d_B")
		const psd = { startHz: 10, binHz: 1, bins: [2], snrDb: 5 }
		await store.writePsd("d_A", psd)
		expect(await listed()).toEqual([a])
		expect(await listed()).toEqual([])
		await store.writePsd("d_B", psd)
		expect(await listed()).toEqual([b])
		await store.writePsd("d_A", { ...psd, snrDb: 6 })
		expect(await listed()).toEqual([a])
		await store.writeIq("d_B", new Uint8Array(10), {
			sampleRateHz: 10,
			centreHz: 100,
		})
		expect(await listed()).toEqual([b])
		expect(await listed()).toEqual([])
		clock.mockReturnValue(2 * 60 * 60 * 1000)
		expect(await listed()).toEqual([a, b])
		await store.removeDiscovery("d_A")
		await put(root, "evidence/d_A/psd.json", DAY * 2)
		expect(await listed()).toEqual([a])
		expect(existsSync(a)).toBe(false)
	})

	it("refreshes expiring folders and keeps reporting unresolved owners between audits", async () => {
		const root = await tempRoot()
		let now = NOW
		const store = new EvidenceStore({
			dir: root,
			caps: CAPS,
			logger,
			now: () => now,
			protection: keepsNothing,
			isDiscoveryLive: id => id !== "d_U",
		})
		for (const id of ["d_A", "d_U", "d_K"])
			await put(root, "evidence/" + id + "/psd.json", DAY - 1000)
		const keep = new Set(["d_K"])
		await store.retention(keep)
		await store.retention(keep)
		expect(store.unresolvedFolderCount).toBe(1)
		now += 2000
		expect((await store.retention(keep)).deleted).toEqual([
			"evidence/d_A/psd.json",
		])
		expect(store.unresolvedFolderCount).toBe(1)
		expect((await store.retention(new Set())).deleted).toEqual([
			"evidence/d_K/psd.json",
		])
	})

	const deferred = { deleted: [], again: true }

	it("recounts vanished bytes and a folder replaced with a link on the next pass", async () => {
		const root = await tempRoot()
		const store = storeAt(root, true)
		const outside = await tempRoot()
		for (const id of ["d_A", "d_B", "d_C"])
			await put(root, "evidence/" + id + "/psd.json", 60000)
		await store.retention(new Set())
		await rm(join(root, "evidence/d_B/psd.json"))
		await rename(join(root, "evidence/d_C"), join(outside, "target"))
		await symlink(join(outside, "target"), join(root, "evidence/d_C"))
		store.setCaps({ ...CAPS, maxEvidenceMb: 1000 / 2 ** 20 })
		expect(await store.retention(new Set())).toEqual(deferred)
		expect(await store.retention(new Set())).toEqual({ deleted: [] })
		expect(existsSync(join(outside, "target/psd.json"))).toBe(true)
		await put(root, "evidence/d_D/psd.json", 30000)
		expect(await store.retention(new Set())).toEqual(deferred)
		expect(await store.retention(new Set())).toEqual({
			deleted: ["evidence/d_A/psd.json"],
		})
	})

	// Only A has a summary. The partial walk reads B alone, the full pass reads
	// A before B. Configure a symlink so the store pins the real root.
	async function pressuredStore() {
		const home = await tempRoot()
		const root = join(home, "store")
		const configured = join(home, "configured")
		const base = join(root, "evidence")
		seam.orderedBase = base
		await put(root, "evidence/d_A/psd.json", 60_000)
		await symlink(root, configured)
		const store = storeAt(configured, true)
		await store.retention(new Set())
		await put(root, "evidence/d_B/psd.json", 30_000)
		store.setCaps({ ...CAPS, maxEvidenceMb: 1_500 / 2 ** 20 })
		return { root, base, store }
	}

	it("does not charge B after its removal during the fresh read of A", async () => {
		const { base, store } = await pressuredStore()
		const a = join(base, "d_A/psd.json")
		seam.afterStat = async path => {
			if (path !== a) return
			seam.afterStat = null
			await store.removeDiscovery("d_B")
		}
		expect(await store.retention(new Set())).toEqual(deferred)
		expect(existsSync(join(base, "d_B"))).toBe(true)
		expect(await store.retention(new Set())).toEqual({ deleted: [] })
		expect(existsSync(join(base, "d_B"))).toBe(false)
		expect(existsSync(a)).toBe(true)
	})

	it("does not charge a replacement evidence tree for B in the original", async () => {
		const { root, base, store } = await pressuredStore()
		const old = join(root, "previous")
		seam.afterStat = async path => {
			if (path !== join(base, "d_B/psd.json")) return
			seam.afterStat = null
			await rename(base, old)
			await put(root, "evidence/d_A/psd.json", 60_000)
		}
		expect(await store.retention(new Set())).toEqual(deferred)
		expect(await store.retention(new Set())).toEqual({ deleted: [] })
		expect(existsSync(join(old, "d_B/psd.json"))).toBe(true)
		expect(existsSync(join(base, "d_A/psd.json"))).toBe(true)
	})

	it("checks the pinned root again before any cleanup in a replacement store", async () => {
		const { root, base, store } = await pressuredStore()
		seam.afterStat = async path => {
			if (path !== join(base, "d_B/psd.json")) return
			seam.afterStat = null
			await rename(root, join(root, "..", "original"))
			await put(root, "evidence/d_A/psd.json", 3 * DAY)
		}
		expect(await store.retention(new Set())).toEqual(deferred)
		expect(seam.afterStat).toBeNull()
		seam.readdirs = []
		expect(await store.retention(new Set())).toEqual({ deleted: [] })
		expect(seam.readdirs).toEqual([])
		expect(existsSync(join(base, "d_A/psd.json"))).toBe(true)
	})

	it("requests just one full pass even when kept evidence stays over quota", async () => {
		const { base, store } = await pressuredStore()
		const keep = new Set(["d_A", "d_B"])
		const listed = () => seam.readdirs.filter(dir => dir.startsWith(base + "/"))
		seam.readdirs = []
		expect(await store.retention(keep)).toEqual(deferred)
		expect(listed()).toEqual([join(base, "d_B")])
		seam.readdirs = []
		expect(await store.retention(keep)).toEqual({ deleted: [] })
		expect(listed()).toEqual([join(base, "d_A"), join(base, "d_B")])
	})

	it("chooses the same victims in the same order as a fresh walk after updates", async () => {
		const run = async (warm: boolean) => {
			const root = await tempRoot()
			const store = storeAt(root, true)
			for (const id of ["A", "B", "C", "D"])
				await put(root, "evidence/d_" + id + "/psd.json", 60000)
			if (warm) await store.retention(new Set())
			await store.writeIq("d_D", new Uint8Array(100), {
				sampleRateHz: 100,
				centreHz: 100,
			})
			await put(root, "evidence/d_NEW/psd.json", 2 * DAY)
			await put(root, "recordings/dv/d_NEW/call.wav", 3 * DAY)
			store.setCaps({ ...CAPS, maxEvidenceMb: 2500 / 2 ** 20 })
			const empty = join(root, "evidence/d_EMPTY")
			await mkdir(empty)
			const keep = new Set(["d_B"])
			const first = await store.retention(keep)
			if (!warm) return first
			expect(first).toEqual({
				deleted: ["recordings/dv/d_NEW/call.wav"],
				again: true,
			})
			expect(existsSync(empty)).toBe(true)
			expect(existsSync(join(root, "evidence/d_NEW/psd.json"))).toBe(true)
			const next = await store.retention(keep)
			expect(next.again).toBeUndefined()
			expect(existsSync(empty)).toBe(false)
			return { deleted: [...first.deleted, ...next.deleted] }
		}
		const cold = await run(false)
		expect(cold.deleted).toEqual([
			"recordings/dv/d_NEW/call.wav",
			"evidence/d_NEW/psd.json",
			"evidence/d_A/psd.json",
			"evidence/d_C/psd.json",
		])
		expect(await run(true)).toEqual(cold)
	})

	it("does not reuse a folder summary across a concurrent write", async () => {
		const root = await tempRoot()
		const store = storeAt(root, true)
		const file = join(root, "evidence/d_A/psd.json")
		// Expired files always force a new read, even if a stale summary was cached.
		await put(root, "evidence/d_A/psd.json", 60_000)
		seam.afterStat = async path => {
			if (path !== file) return
			seam.afterStat = null
			await store.writePsd("d_A", {
				startHz: 10,
				binHz: 1,
				bins: [2],
				snrDb: 5,
			})
		}
		expect((await store.retention(new Set())).deleted).toEqual([])
		expect(existsSync(file)).toBe(true)
		seam.readdirs = []
		await store.retention(new Set())
		expect(seam.readdirs).toContain(join(root, "evidence/d_A"))
	})
})
