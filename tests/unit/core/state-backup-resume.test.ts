import { createHash } from "node:crypto"
import { cpSync } from "node:fs"
import type * as FS from "node:fs/promises"
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises"
import { join, basename } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	ScannerPersistence,
	startupStateIssue,
} from "../../../src/core/scanner/store/persistence.js"
import {
	BACKUPS_DIR,
	BACKUP_RECEIPT_FILE,
	BACKUP_LINKS_FILE,
	BACKUP_EXPIRY_MS,
	STATE_FORMAT_FILE,
	CURRENT_SCANNER_STATE_FORMAT as current,
	backupStatusOf,
	formatLabel,
	prepareStateForStartup,
	noteCleanLoad,
	readMarkerIssue,
} from "../../../src/core/state-backup.js"
import { createLogger } from "../../../src/utils/logger.js"
import { makeTmpDir } from "../../helpers/tmp-dir.js"

// Save the visible tree before error handling or subsequent operations can run.
// Include the atomic writer's temporary files, receipt rewrites and retirement.
const hook = vi.hoisted(() => ({
	cut: null as null | ((step: string) => void),
	simulated: false,
}))
vi.mock("node:fs/promises", async importOriginal => {
	const fs = await importOriginal<typeof FS>()
	return {
		...fs,
		readFile: vi.fn(fs.readFile),
		open: async (...args: Parameters<typeof fs.open>) => {
			const handle = await fs.open(...args)
			if (hook.simulated)
				handle.sync = async () =>
					hook.cut?.("sync " + basename(String(args[0])))
			return handle
		},
		rename: async (...args: Parameters<typeof fs.rename>) => {
			await fs.rename(...args)
			hook.cut?.("rename " + basename(String(args[1])))
		},
		rm: async (...args: Parameters<typeof fs.rm>) => {
			await fs.rm(...args)
			hook.cut?.("remove " + basename(String(args[0])))
		},
	}
})

const logger = createLogger({ level: "fatal" })
const old = JSON.stringify({ ...current, revision: 0 })
const audio = "synthetic recording"
const rec = join("recordings", "a.wav")
const jobs = '{"version":1,"jobs":[]}'
const noLinks = async () => {
	throw Object.assign(new Error("links unavailable"), { code: "EPERM" })
}
const eio = () => Object.assign(new Error("interrupted"), { code: "EIO" })
const options = (dir: string) => ({
	dir,
	logger,
	now: () => 100,
	statfs: async () => ({ bavail: 1e12, bsize: 1 }),
})
async function fixture() {
	const dir = makeTmpDir("wk-resume-")
	const root = join(dir, BACKUPS_DIR)
	const marker = join(dir, STATE_FORMAT_FILE)
	await mkdir(join(dir, "recordings"))
	await writeFile(join(dir, rec), audio)
	await writeFile(join(dir, "jobs.json"), jobs)
	await writeFile(marker, old)
	return { dir, root, marker, opts: options(dir) }
}

async function digest(dir: string) {
	const hash = createHash("sha256")
	for (const path of [rec, "jobs.json"])
		hash.update(path).update(await readFile(join(dir, path)))
	return hash.digest("hex")
}

const partialName = ".pre-f1-h3-r0.partial-100"
const finalName = "pre-f1-h3-r0.100"
const baselineName = "pre-f1-h3-r0.200"
async function interrupted(afterMarker: boolean) {
	const f = await fixture()
	const partial = join(f.root, partialName)
	const result = await prepareStateForStartup({
		...f.opts,
		fsync: async path => {
			if (
				path === f.dir &&
				((await readFile(f.marker, "utf8")) !== old) === afterMarker
			)
				throw eio()
		},
	})
	expect(result.kind).toBe("skipped")
	expect(await readdir(f.root)).toEqual([partialName])
	return {
		...f,
		partial,
		receipt: join(partial, BACKUP_RECEIPT_FILE),
		list: join(partial, BACKUP_LINKS_FILE),
	}
}

const newer = JSON.stringify({ ...current, revision: current.revision + 1 })
it.skipIf(process.getuid?.() === 0).each([newer, old])(
	"remembers a denied marker read through preparation of %s",
	async text => {
		const { dir, marker, opts } = await fixture()
		await writeFile(marker, text)
		await chmod(marker, 0)
		const issue = await startupStateIssue(dir).finally(() =>
			chmod(marker, 0o600),
		)
		if (!issue) await prepareStateForStartup(opts)
		expect(await readFile(marker, "utf8")).toBe(text)
		expect(issue).toBe("state-marker-unavailable")
		expect(await readdir(dir)).not.toContain(BACKUPS_DIR)
	},
)

it.each([current.revision, current.revision + 1])(
	"rejects an invalid pruning watermark at revision %i",
	async revision => {
		const { marker, opts, dir } = await fixture()
		const bad = JSON.stringify({ ...current, revision, prunedThrough: "bad" })
		await writeFile(marker, bad)
		expect(await readMarkerIssue(dir)).toBe(
			revision > current.revision
				? "state-too-new"
				: "state-marker-unavailable",
		)
		expect(await prepareStateForStartup(opts)).toMatchObject({
			kind: "skipped",
		})
		expect(await readFile(marker, "utf8")).toBe(bad)
	},
)

it("rejects a newer marker before staging, even when called directly", async () => {
	const { marker, dir, opts } = await fixture()
	await writeFile(marker, newer)
	expect(await prepareStateForStartup(opts)).toMatchObject({ kind: "skipped" })
	expect(await readdir(dir)).not.toContain(BACKUPS_DIR)
	expect(await readFile(marker, "utf8")).toBe(newer)
})

it.skipIf(process.getuid?.() === 0).each(["newer", "unreadable"])(
	"refuses a marker that becomes %s just before publication",
	async fault => {
		const { dir, marker, opts } = await fixture()
		let changed = false
		const outcome = await prepareStateForStartup({
			...opts,
			fsync: async path => {
				if (path === dir && !changed) {
					changed = true
					if (fault === "newer") await writeFile(marker, newer)
					else await chmod(marker, 0)
				}
			},
		}).finally(() => chmod(marker, 0o600))
		expect(changed).toBe(true)
		expect(await readFile(marker, "utf8")).toBe(fault === "newer" ? newer : old)
		expect(outcome.kind).toBe("skipped")
	},
)

it("does not mistake a transient marker read failure for permission to downgrade", async () => {
	const { dir, marker } = await fixture()
	await writeFile(
		marker,
		JSON.stringify({ ...current, revision: current.revision + 1 }),
	)
	vi.mocked(readFile).mockRejectedValueOnce(eio())
	expect(await readMarkerIssue(dir)).toBe("state-marker-unavailable")
})

describe("private stage recovery", () => {
	it
		.skipIf(process.getuid?.() === 0)
		.each(["root", "receipt", "list", "marker"] as const)(
		"keeps originals protected when %s cannot be read",
		async which => {
			const f = await interrupted(true)
			await chmod(f[which], 0)
			try {
				expect(await prepareStateForStartup(f.opts)).toMatchObject({
					kind: "skipped",
					reason: "unreadable",
				})
				expect(await noteCleanLoad(f.opts)).toEqual([])
				expect(await readFile(join(f.dir, rec), "utf8")).toBe(audio)
			} finally {
				await chmod(f[which], 0o700)
			}
		},
	)
	it("replans after a stop with the old marker, including same-length metadata damage", async () => {
		const { dir, opts, partial } = await interrupted(false)
		await writeFile(join(dir, "new.json"), "edited")
		await writeFile(join(partial, "jobs.json"), Buffer.alloc(jobs.length))
		await writeFile(join(partial, STATE_FORMAT_FILE), "[]")
		const result = await prepareStateForStartup(opts)
		if (result.kind !== "taken") throw new Error("backup missing")
		expect(await readFile(join(dir, result.path, "new.json"), "utf8")).toBe(
			"edited",
		)
		expect(
			await readFile(join(dir, result.path, STATE_FORMAT_FILE), "utf8"),
		).toBe(old)
		expect(await digest(join(dir, result.path))).toBe(await digest(dir))
	})
	it("publishes the synced tree after a user deletes a recording, without copying again", async () => {
		const { dir, root, opts } = await interrupted(true)
		await rm(join(dir, rec))
		const result = await prepareStateForStartup({
			...opts,
			statfs: async () => {
				throw eio()
			},
		})
		expect(backupStatusOf(result)).toMatchObject({
			outcome: "taken",
			path: join(BACKUPS_DIR, finalName),
		})
		expect(await readFile(join(root, finalName, rec), "utf8")).toBe(audio)
		expect(await readdir(root)).toEqual([finalName])
	})

	it.each(["[]", JSON.stringify(["recordings/c.wav"]), "missing"])(
		"leaves an unproven list %s in place",
		async text => {
			const { dir, root, opts, list, receipt } = await interrupted(true)
			const original = await readFile(receipt, "utf8")
			await writeFile(join(dir, "recordings", "c.wav"), "different")
			if (text === "missing") await rm(list)
			else await writeFile(list, text)
			expect(backupStatusOf(await prepareStateForStartup(opts))).toEqual({
				outcome: "none",
				toFormat: formatLabel(current),
				reason: "same-format",
				unverified: true,
			})
			expect(await readFile(receipt, "utf8")).toBe(original)
			expect(await readdir(root)).toEqual([partialName])
		},
	)

	it("takes a fresh copy without overwriting a mismatched stage with the same name", async () => {
		const { root, opts, list, marker } = await interrupted(false)
		await writeFile(list, JSON.stringify(["recordings/c.wav"]))
		const low = await prepareStateForStartup({
			...opts,
			statfs: async () => ({ bavail: 0, bsize: 1 }),
		})
		expect(low).toMatchObject({
			kind: "skipped",
			reason: "low-disk",
			unverified: true,
		})
		expect(await readFile(marker, "utf8")).toBe(old)
		expect(await prepareStateForStartup(opts)).toMatchObject({
			kind: "taken",
			unverified: true,
		})
		expect((await readdir(root)).sort()).toEqual([partialName, finalName])
		expect(await readFile(join(root, finalName, rec), "utf8")).toBe(audio)
	})

	it.each([
		undefined,
		"{",
		JSON.stringify({
			fromFormat: "f1-h3-r0",
			toFormat: "f1-h3-r1",
			takenAt: new Date(100).toISOString(),
			linksPending: true,
			seq: 1,
		}),
	])(
		"preserves an older partial with receipt %s through a fresh migration",
		async receipt => {
			const { dir, root, opts } = await fixture()
			const partial = join(root, partialName)
			await mkdir(partial, { recursive: true })
			if (receipt) await writeFile(join(partial, BACKUP_RECEIPT_FILE), receipt)
			await writeFile(join(partial, BACKUP_LINKS_FILE), "[]")
			await writeFile(join(partial, "jobs.json"), Buffer.alloc(jobs.length))
			const result = await prepareStateForStartup(opts)
			expect(result).toMatchObject({
				kind: "taken",
				unverified: true,
				path: join(BACKUPS_DIR, finalName),
			})
			expect(await digest(join(root, finalName))).toBe(await digest(dir))
			expect(await readFile(join(partial, "jobs.json"))).toEqual(
				Buffer.alloc(jobs.length),
			)
			expect(await readFile(join(partial, BACKUP_LINKS_FILE), "utf8")).toBe(
				"[]",
			)
		},
	)

	it("never completes or counts even an intact older partial, expiring it by age and loads alone", async () => {
		const { opts, root, receipt, partial } = await interrupted(true)
		const fields = JSON.parse(await readFile(receipt, "utf8"))
		const text = JSON.stringify({
			...fields,
			linksSha256: undefined,
			linksPending: true,
		})
		await writeFile(receipt, text)
		const result = await prepareStateForStartup(opts)
		expect(result).toMatchObject({ kind: "none", unverified: true })
		expect(await readFile(receipt, "utf8")).toBe(text)
		expect(await readFile(join(partial, rec), "utf8")).toBe(audio)
		const late = { ...opts, now: () => 2 * BACKUP_EXPIRY_MS }
		for (let i = 0; i < 2; i++) expect(await noteCleanLoad(late)).toEqual([])
		expect(
			await noteCleanLoad({ ...opts, now: () => BACKUP_EXPIRY_MS }),
		).toEqual([])
		expect(await noteCleanLoad(late)).toEqual([partialName])
		expect(await readdir(root)).toEqual([])
	})

	it("keeps a good copy if another receipt cannot be read at expiry", async () => {
		const { root, opts } = await fixture()
		await prepareStateForStartup(opts)
		const receipt = join(root, finalName, BACKUP_RECEIPT_FILE)
		const text = JSON.stringify({
			...JSON.parse(await readFile(receipt, "utf8")),
			cleanLoads: 3,
		})
		await writeFile(receipt, text)
		await mkdir(join(root, "pre-unmarked.1"))
		await writeFile(join(root, "pre-unmarked.1", BACKUP_RECEIPT_FILE), "{")
		expect(
			await noteCleanLoad({ ...opts, now: () => 2 * BACKUP_EXPIRY_MS }),
		).toEqual([])
		expect(await readFile(receipt, "utf8")).toBe(text)
	})
})

it.each(["metadata", "recording", "receipt", "ready", "marker", "published"])(
	"bounds repeated failures at %s even with the clock going backwards",
	async phase => {
		const { dir, root, opts, marker } = await fixture()
		const baseline = await prepareStateForStartup({ ...opts, now: () => 200 })
		if (baseline.kind !== "taken") throw new Error("no baseline")
		await writeFile(marker, old)
		const expected = await digest(dir)
		for (let n = 0; n < 5; n++) {
			const result = await prepareStateForStartup({
				...opts,
				now: () => 100 - n,
				link: noLinks,
				fsync: async path => {
					const cut =
						phase === "metadata"
							? path.endsWith("jobs.json")
							: phase === "recording"
								? path.endsWith(rec)
								: phase === "receipt"
									? path.endsWith(BACKUP_RECEIPT_FILE)
									: phase === "ready"
										? path === root &&
											(await readdir(root)).some(name =>
												name.startsWith(".pre-"),
											)
										: phase === "marker"
											? path === dir && (await readFile(marker, "utf8")) !== old
											: path === root &&
												(await readdir(root)).filter(name =>
													name.startsWith("pre-"),
												).length === 2
					if (cut)
						throw Object.assign(eio(), {
							code: phase === "recording" ? "ENOSPC" : "EIO",
						})
				},
			})
			if (n === 0 || !["marker", "published"].includes(phase))
				expect(result.kind).toBe("skipped")
			expect((await readdir(root)).length).toBeLessThanOrEqual(2)
			expect(await digest(join(dir, baseline.path))).toBe(expected)
			expect(await digest(dir)).toBe(expected)
			if (!["marker", "published"].includes(phase))
				expect(await readFile(marker, "utf8")).toBe(old)
		}
		expect(["none", "taken"]).toContain(
			(await prepareStateForStartup(opts)).kind,
		)
		expect(await readdir(root)).toHaveLength(2)
	},
)

it.each([true, false])(
	"limits the wait during private staging, failure=%s",
	async fail => {
		const { opts, marker } = await fixture()
		const stalled = Promise.withResolvers<void>()
		const entered = Promise.withResolvers<void>()
		const first = prepareStateForStartup(
			{
				...opts,
				fsync: async path => {
					if (path.endsWith(".building/jobs.json")) {
						entered.resolve()
						await stalled.promise
						if (fail) throw eio()
					}
				},
			},
			10,
		)
		await entered.promise
		const timeout = new Promise<null>(resolve =>
			setTimeout(() => resolve(null), 300),
		)
		const result = await Promise.race([first, timeout])
		expect(await readFile(marker, "utf8")).toBe(old)
		stalled.resolve()
		if (result?.kind !== "pending") throw new Error("missing pending status")
		const persistence = new ScannerPersistence(opts)
		await expect(persistence.load(result)).rejects.toThrow("backup unavailable")
		await persistence.backupSettled()
		expect(persistence.preMigrationBackup()?.kind).toBe(
			fail ? "skipped" : "taken",
		)
		if (fail)
			await expect(persistence.load()).rejects.toThrow("backup unavailable")
	},
)

// Each row takes every visible first cut and every possible next cut on its recovery path.
it.each(["fallback", "hard link", "expiry"] as const)(
	"restarts twice across every durable step of %s",
	async mode => {
		const { dir, opts, marker, root } = await fixture()
		const baseline = await prepareStateForStartup({ ...opts, now: () => 200 })
		if (baseline.kind !== "taken") throw new Error("no baseline")
		const before = await digest(dir)
		await writeFile(marker, old)
		await writeFile(join(dir, "jobs.json"), jobs + "\n")
		const expected = await digest(dir)
		const expiry = mode === "expiry"
		const savedName = expiry ? "pre-f1-h3-r0." + BACKUP_EXPIRY_MS : finalName
		if (expiry) {
			const receipt = join(root, baselineName, BACKUP_RECEIPT_FILE)
			await writeFile(
				receipt,
				JSON.stringify({
					...JSON.parse(await readFile(receipt, "utf8")),
					cleanLoads: 2,
				}),
			)
			await prepareStateForStartup({ ...opts, now: () => BACKUP_EXPIRY_MS })
		}
		const boot = async (path: string) => {
			const o = {
				...options(path),
				now: () => (expiry ? BACKUP_EXPIRY_MS + 200 : 100),
				requireMarker: true,
				...(mode === "fallback" ? { link: noLinks } : {}),
			}
			const out = await prepareStateForStartup(o, Infinity)
			const persistence = new ScannerPersistence(o)
			await persistence.load(out)
			return persistence
		}
		const cuts = async (path: string) => {
			const rows: Array<{ dir: string; step: string }> = []
			hook.cut = step => {
				const copy = makeTmpDir("wk-cut-")
				cpSync(path, copy, { recursive: true })
				rows.push({ dir: copy, step })
			}
			try {
				await boot(path)
			} finally {
				hook.cut = null
			}
			return rows
		}
		hook.simulated = true
		try {
			const first = await cuts(dir)
			expect(first.map(row => row.step)).toContain(
				expiry ? "rename .retired" : "rename " + finalName,
			)
			expect(first.map(row => row.step)).toContain(
				"rename " + STATE_FORMAT_FILE,
			)
			for (const a of first) {
				expect(await digest(a.dir)).toBe(expected)
				const second = await cuts(a.dir)
				expect(second.length).toBeGreaterThan(0)
				for (const b of second) {
					const why = a.step + " -> " + b.step
					expect(await digest(b.dir), why).toBe(expected)
					const p = await boot(b.dir)
					const status = backupStatusOf(p.preMigrationBackup())
					expect(["none", "taken"], why).toContain(status?.outcome)
					expect(status?.unverified, why).toBeUndefined()
					if (status?.path)
						expect(await digest(join(b.dir, status.path)), why).toBe(expected)
					expect(await digest(b.dir), why).toBe(expected)
					expect(
						JSON.parse(await readFile(join(b.dir, STATE_FORMAT_FILE), "utf8")),
						why,
					).toEqual(current)
					const backups = join(b.dir, BACKUPS_DIR)
					expect((await readdir(backups)).sort(), why).toEqual(
						expiry ? [savedName] : [finalName, baselineName],
					)
					if (!expiry)
						expect(await digest(join(backups, baselineName)), why).toBe(before)
					expect(await digest(join(backups, savedName)), why).toBe(expected)
					expect(
						await readFile(join(backups, savedName, STATE_FORMAT_FILE), "utf8"),
						why,
					).toBe(old)
					await p.writeJobs([])
				}
			}
		} finally {
			hook.simulated = false
		}
	},
	120000,
)

it("keeps waiting while each stage of the migration is making progress", async () => {
	const { opts } = await fixture()
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	try {
		const result = await prepareStateForStartup({
			...opts,
			fsync: async path => {
				if (path.endsWith("jobs.json") || path.endsWith("recordings"))
					vi.advanceTimersByTime(6000)
			},
		})
		if (result.kind === "pending") await result.completion
		expect(result.kind).toBe("taken")
	} finally {
		vi.useRealTimers()
	}
})

it("drains in-flight copies on shutdown and leaves the marker for retry", async () => {
	const { marker, opts } = await fixture()
	const controller = new AbortController()
	const result = await prepareStateForStartup({
		...opts,
		signal: controller.signal,
		fsync: async path => {
			if (path.endsWith(".building/jobs.json")) controller.abort()
		},
	})
	expect(result.kind).toBe("skipped")
	expect(await readFile(marker, "utf8")).toBe(old)
	expect((await prepareStateForStartup(opts)).kind).toBe("taken")
})
