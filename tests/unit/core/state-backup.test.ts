import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	BACKUP_EXPIRY_CLEAN_LOADS,
	BACKUP_EXPIRY_MS,
	prepareStateForStartup as backUp,
	BACKUP_LINKS_FILE,
	BACKUP_MAX_KEPT,
	BACKUP_MIN_FREE_BYTES,
	BACKUP_OUTSIDE_DIR,
	BACKUP_RECEIPT_COUNT_MAX,
	BACKUP_RECEIPT_FILE,
	BACKUPS_DIR,
	CURRENT_SCANNER_STATE_FORMAT,
	formatLabel,
	noteCleanLoad,
	STATE_FORMAT_FILE,
} from "../../../src/core/state-backup.js"
import type { StateFormat, StatFsLike } from "../../../src/core/state-backup.js"
import { snapshotTemp } from "../../../src/core/scanner/store/snapshot-output.js"
import {
	atomicWrite,
	ScannerPersistence,
} from "../../../src/core/scanner/store/persistence.js"
import { createLogger } from "../../../src/utils/logger.js"

const logger = createLogger({ level: "fatal" })
const NOW = 1_800_000_000_000
const JOBS = '{"version":1,"jobs":[]}\n'
const JOURNAL =
	'{"seq":1,"at":"2026-01-01T00:00:00.000Z","op":"observation","payload":{"discoveries":[],"observations":[],"deleted":[]}}\n'
const AUDIO = "RIFF-audio-bytes"
const CURRENT = formatLabel(CURRENT_SCANNER_STATE_FORMAT)

/** Plenty of space: 1 TiB in 4 KiB blocks. */
const roomy = (): Promise<StatFsLike> =>
	Promise.resolve({ bavail: 268_435_456n, bsize: 4096n })

let dir: string
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "wk-state-backup-"))
})
afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

/** A small state tree: copied metadata (jobs + journal) and one hard-linked recording. */
async function seedState(): Promise<number> {
	await writeFile(join(dir, "jobs.json"), JOBS)
	await mkdir(join(dir, "journal"), { recursive: true })
	await writeFile(join(dir, "journal", "observations-20260101.jsonl"), JOURNAL)
	await mkdir(join(dir, "recordings", "d_1"), { recursive: true })
	await writeFile(join(dir, "recordings", "d_1", "a.wav"), AUDIO)
	return Buffer.byteLength(JOBS) + Buffer.byteLength(JOURNAL)
}

async function writeMarker(value: unknown): Promise<void> {
	await writeFile(join(dir, STATE_FORMAT_FILE), JSON.stringify(value))
}

const receiptOf = async (name: string): Promise<Record<string, unknown>> =>
	JSON.parse(
		await readFile(join(dir, BACKUPS_DIR, name, BACKUP_RECEIPT_FILE), "utf8"),
	) as Record<string, unknown>

async function patchReceipt(
	name: string,
	patch: Record<string, unknown>,
): Promise<void> {
	await writeFile(
		join(dir, BACKUPS_DIR, name, BACKUP_RECEIPT_FILE),
		JSON.stringify({ ...(await receiptOf(name)), ...patch }),
	)
}

const backups = async (): Promise<string[]> =>
	(await readdir(join(dir, BACKUPS_DIR)).catch(() => [] as string[])).sort()

describe("pre-migration backup of scanner state", () => {
	it.skipIf(process.getuid?.() === 0)(
		"writes an established scanner store under a traverse-only parent",
		async () => {
			const parent = join(dir, "private")
			const scanner = join(parent, "scanner")
			await mkdir(scanner, { recursive: true })
			await writeFile(
				join(scanner, STATE_FORMAT_FILE),
				JSON.stringify(CURRENT_SCANNER_STATE_FORMAT),
			)
			await writeFile(join(scanner, "jobs.json"), JOBS)
			await chmod(parent, 0o111)
			try {
				expect(
					await backUp({
						dir: scanner,
						logger,
						now: () => NOW,
						requireMarker: true,
					}),
				).toMatchObject({ kind: "none", reason: "same-format" })
			} finally {
				await chmod(parent, 0o700)
			}
		},
	)
	it("retries every parent sync after an interrupted private path publication", async () => {
		const root = await realpath(dir)
		const parent = join(root, "custom")
		const scanner = join(parent, "scanner")
		const synced: string[] = []
		let fault = true
		const publish = () =>
			backUp({
				dir: scanner,
				logger,
				now: () => NOW,
				requireMarker: true,
				protectedMode: true,
				fsync: async path => {
					const text = await readFile(join(scanner, STATE_FORMAT_FILE), "utf8")
					expect(JSON.parse(text)).toEqual(CURRENT_SCANNER_STATE_FORMAT)
					synced.push(path)
					if (fault && path === parent) throw new Error("parent sync failed")
				},
			})
		expect(await publish()).toMatchObject({
			kind: "skipped",
			reason: "copy-failed",
		})
		expect(synced).toEqual([scanner, parent])
		for (const path of [parent, scanner])
			expect((await stat(path)).mode & 0o777).toBe(0o700)
		await writeFile(join(scanner, STATE_FORMAT_FILE + ".123.tmp"), "partial")
		fault = false
		synced.length = 0
		await publish()
		expect(synced.slice(0, 3)).toEqual([scanner, parent, root])
	})

	it.each([
		{ protectedMode: true, mode: 0o700, omit: true },
		{ protectedMode: true, mode: 0o755, omit: false },
		{ protectedMode: false, mode: 0o700, omit: false },
	])(
		"omits only disposable IQ files from an upgrade backup ($protectedMode, $mode)",
		async ({ protectedMode, mode, omit }) => {
			await writeMarker({ ...CURRENT_SCANNER_STATE_FORMAT, revision: 0 })
			const iq = join(dir, "iq-captures")
			await mkdir(iq)
			await chmod(iq, mode)
			const capture = "11111111-1111-4111-8111-111111111111.cf32"
			const files = [capture, capture + ".tmp", "unrelated.tmp", "other.cf32"]
			for (const file of files) await writeFile(join(iq, file), "sample")
			const out = await backUp({
				dir,
				logger,
				protectedMode,
				now: () => NOW,
				statfs: roomy,
			})
			expect(out.kind).toBe("taken")
			if (out.kind !== "taken") return
			const copied = await readdir(join(dir, out.path, "iq-captures"))
			expect(copied.sort()).toEqual((omit ? files.slice(2) : files).sort())
			expect((await readdir(iq)).sort()).toEqual(files.sort())
		},
	)

	it("omits abandoned snapshot files from backups and sweeps only after an owned clean load", async () => {
		await writeMarker({ ...CURRENT_SCANNER_STATE_FORMAT, revision: 0 })
		const snapshot = join(dir, "discoveries.json")
		const good = JSON.stringify({
			version: 1,
			savedAt: "now",
			lastSeq: 0,
			discoveries: [],
			observations: [],
		})
		await writeFile(snapshot, good)
		let id = 0
		const temp = () => snapshotTemp("discoveries.json", ++id)
		const abandoned = [
			snapshotTemp("discoveries.json"),
			temp(),
			"discoveries.json.123.00000000-0000-4000-8000-000000000001.tmp",
			"discoveries.json.123.tmp",
			"discoveries.json.123.worker-1.tmp",
		]
		const keep = [
			temp() + ".bak",
			"discoveries.json.123.unknown.tmp",
			"discoveries.json.123.worker-0.tmp",
			"discoveries.json.0123.tmp",
			"discoveries.json.invalid-123",
		]
		for (const name of [...abandoned, ...keep])
			await writeFile(join(dir, name), "data")
		const folder = temp()
		const link = temp()
		await mkdir(join(dir, folder))
		await writeFile(join(dir, folder, abandoned[0]!), "nested")
		await symlink(snapshot, join(dir, link))
		const outcome = await backUp({ dir, logger, now: () => NOW, statfs: roomy })
		expect(outcome.kind).toBe("taken")
		if (outcome.kind !== "taken") return
		const copied = await readdir(join(dir, outcome.path))
		for (const name of abandoned) expect.soft(copied).not.toContain(name)
		for (const name of [...keep, folder]) expect(copied).toContain(name)
		expect(
			await readFile(join(dir, outcome.path, folder, abandoned[0]!), "utf8"),
		).toBe("nested")
		const open = (owned: boolean, exclusive = true) =>
			new ScannerPersistence({
				dir,
				logger,
				now: () => NOW,
				canPrune: () => owned,
				exclusive,
			})
		await open(true, false).load()
		expect(await readdir(dir)).toEqual(expect.arrayContaining(abandoned))
		await open(false).load()
		expect(await readdir(dir)).toEqual(expect.arrayContaining(abandoned))
		await writeFile(snapshot, "{")
		await expect(open(true).load()).rejects.toThrow()
		expect(await readdir(dir)).toEqual(expect.arrayContaining(abandoned))
		await writeFile(snapshot, good)
		let checks = 0
		await new ScannerPersistence({
			dir,
			logger,
			now: () => NOW,
			exclusive: true,
			canPublish: () => ++checks === 1,
		}).load()
		expect(await readdir(dir)).toEqual(expect.arrayContaining(abandoned))
		await open(true).load()
		const names = await readdir(dir)
		for (const name of abandoned) expect.soft(names).not.toContain(name)
		expect(names).toEqual(expect.arrayContaining([...keep, folder, link]))
		expect(await readFile(snapshot, "utf8")).toBe(good)
	})

	it("a fresh directory needs no backup and gets this build's marker", async () => {
		const out = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		expect(out).toEqual({ kind: "none", reason: "fresh", toFormat: CURRENT })
		const marker: unknown = JSON.parse(
			await readFile(join(dir, STATE_FORMAT_FILE), "utf8"),
		)
		expect(marker).toEqual(CURRENT_SCANNER_STATE_FORMAT)
		expect(await backups()).toEqual([])
	})

	it("state without a marker is backed up once; the same format later is not", async () => {
		const copied = await seedState()
		const first = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		expect(first).toMatchObject({
			kind: "taken",
			fromFormat: "unmarked",
			toFormat: CURRENT,
			path: join(BACKUPS_DIR, `pre-unmarked.${NOW}`),
			files: 3,
			copiedBytes: copied,
			linkedFiles: 1,
			keepsCopied: false,
		})
		const root = join(dir, BACKUPS_DIR, `pre-unmarked.${NOW}`)
		// Unmarked state: the backup carries no marker (restoring it means deleting the live one).
		expect(await readdir(root)).not.toContain(STATE_FORMAT_FILE)
		expect(await readFile(join(root, "jobs.json"), "utf8")).toBe(JOBS)
		// The journal is appended in place, so it never shares an inode with the backup.
		const liveJournal = await stat(
			join(dir, "journal", "observations-20260101.jsonl"),
		)
		const savedJournal = await stat(
			join(root, "journal", "observations-20260101.jsonl"),
		)
		expect(savedJournal.ino).not.toBe(liveJournal.ino)
		// A recording is written once, so it is a hard link.
		const liveRec = await stat(join(dir, "recordings", "d_1", "a.wav"))
		const savedRec = await stat(join(root, "recordings", "d_1", "a.wav"))
		expect(savedRec.ino).toBe(liveRec.ino)
		const receipt: unknown = JSON.parse(
			await readFile(join(root, BACKUP_RECEIPT_FILE), "utf8"),
		)
		expect(receipt).toMatchObject({
			fromFormat: "unmarked",
			toFormat: CURRENT,
			files: 3,
		})

		const second = await backUp({
			dir,
			logger,
			now: () => NOW + 1,
			statfs: roomy,
		})
		expect(second).toEqual({
			kind: "none",
			reason: "same-format",
			toFormat: CURRENT,
		})
		expect(await backups()).toEqual([`pre-unmarked.${NOW}`])
	})

	it("the noise quarantine is never backed up (bounded discarded audio, not state)", async () => {
		const copied = await seedState()
		const day = join(dir, "quarantine", "noise", "2026-01-01")
		await mkdir(day, { recursive: true })
		await writeFile(join(day, "op.wav"), "RIFF-noise-audio")
		await writeFile(join(day, "op.json"), "{}")
		const out = await backUp({ dir, logger, now: () => NOW, statfs: roomy })
		expect(out).toMatchObject({
			kind: "taken",
			files: 3,
			copiedBytes: copied,
			linkedFiles: 1,
		})
		const root = join(dir, BACKUPS_DIR, `pre-unmarked.${NOW}`)
		expect(await readdir(root)).not.toContain("quarantine")
		// The live quarantine is left alone.
		expect((await readdir(day)).sort()).toEqual(["op.json", "op.wav"])
	})

	it("a nested folder named quarantine is still backed up (only the top level is skipped)", async () => {
		await seedState()
		await mkdir(join(dir, "recordings", "quarantine"), { recursive: true })
		await writeFile(join(dir, "recordings", "quarantine", "b.wav"), AUDIO)
		const out = await backUp({ dir, logger, now: () => NOW, statfs: roomy })
		expect(out).toMatchObject({ kind: "taken", files: 4, linkedFiles: 2 })
	})

	it("a version change backs up under the old format with its marker; the next change keeps both (the cap)", async () => {
		await seedState()
		await writeMarker({ fileVersion: 1, heldJournalFormat: 2, revision: 1 })
		const first = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		expect(first).toMatchObject({
			kind: "taken",
			fromFormat: "f1-h2-r1",
		})
		expect(await backups()).toEqual([`pre-f1-h2-r1.${NOW}`])
		const firstRoot = join(dir, BACKUPS_DIR, `pre-f1-h2-r1.${NOW}`)
		// The backup never contains the backups directory itself...
		expect(await readdir(firstRoot)).not.toContain(BACKUPS_DIR)
		// ...and carries the marker it was taken under.
		expect(
			JSON.parse(await readFile(join(firstRoot, STATE_FORMAT_FILE), "utf8")),
		).toEqual({ fileVersion: 1, heldJournalFormat: 2, revision: 1 })

		const next = {
			fileVersion: 2,
			heldJournalFormat: 9,
			revision: CURRENT_SCANNER_STATE_FORMAT.revision,
		}
		const second = await backUp({
			dir,
			logger,
			now: () => NOW + 1,
			statfs: roomy,
			format: next,
		})
		expect(second).toMatchObject({
			kind: "taken",
			fromFormat: CURRENT,
			toFormat: formatLabel(next),
		})
		expect(await backups()).toEqual(
			[`pre-${CURRENT}.${NOW + 1}`, `pre-f1-h2-r1.${NOW}`].sort(),
		)
	})

	it("a malformed marker is an unknown format and is backed up (safe answer)", async () => {
		await seedState()
		await writeFile(join(dir, STATE_FORMAT_FILE), "{not json")
		const out = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		expect(out).toMatchObject({ kind: "taken", fromFormat: "unknown" })
		await writeMarker({
			fileVersion: "1; rm -rf",
			heldJournalFormat: 3,
			revision: 1,
		})
		const out2 = await backUp({
			dir,
			logger,
			now: () => NOW + 1,
			statfs: roomy,
		})
		// Even a second migration with the same source label leaves the first copy intact.
		expect(out2).toMatchObject({
			kind: "taken",
			fromFormat: "unknown",
		})
		expect(await backups()).toEqual([
			`pre-unknown.${NOW}`,
			`pre-unknown.${NOW + 1}`,
		])
	})

	it("is skipped when it would leave less than the free-space margin, taken at exactly the margin", async () => {
		const old = { fileVersion: 1, heldJournalFormat: 2, revision: 1 }
		await seedState()
		await writeMarker(old)
		// Everything outside recordings/ is counted as copied: jobs, journal and the marker.
		const copied =
			Buffer.byteLength(JOBS) +
			Buffer.byteLength(JOURNAL) +
			Buffer.byteLength(JSON.stringify(old))
		const space = (bytes: number) => (): Promise<StatFsLike> =>
			Promise.resolve({ bavail: bytes, bsize: 1 })
		const low = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: space(copied + BACKUP_MIN_FREE_BYTES - 1),
		})
		expect(low).toEqual({
			kind: "skipped",
			reason: "low-disk",
			fromFormat: "f1-h2-r1",
			toFormat: CURRENT,
			neededBytes: copied,
			freeBytes: copied + BACKUP_MIN_FREE_BYTES - 1,
		})
		expect(await backups()).toEqual([])
		expect(await readFile(join(dir, STATE_FORMAT_FILE), "utf8")).toBe(
			JSON.stringify(old),
		)
		const exact = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: space(copied + BACKUP_MIN_FREE_BYTES),
		})
		expect(exact).toMatchObject({ kind: "taken", fromFormat: "f1-h2-r1" })
	})

	it("unknown free space skips the backup", async () => {
		await seedState()
		const out = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: () => Promise.reject(new Error("statfs unsupported")),
		})
		expect(out).toMatchObject({ kind: "skipped", reason: "disk-unknown" })
		await expect(readFile(join(dir, STATE_FORMAT_FILE))).rejects.toMatchObject({
			code: "ENOENT",
		})
	})

	it("a tree past the file bound is skipped; one at the bound is taken", async () => {
		await seedState()
		const at = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
			maxFiles: 3,
		})
		expect(at).toMatchObject({ kind: "taken", files: 3 })
		await writeMarker({ fileVersion: 1, heldJournalFormat: 2, revision: 1 })
		await writeFile(join(dir, "settings.json"), "{}")
		const past = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
			maxFiles: 3,
		})
		expect(past).toMatchObject({ kind: "skipped", reason: "too-many-files" })
	})

	it("links finished captures but copies their staging files", async () => {
		await mkdir(join(dir, "captures", ".tmp"), { recursive: true })
		await writeFile(join(dir, "captures", "c1.cu8"), "iq")
		await writeFile(join(dir, "captures", ".tmp", "c2.cu8"), "iq")
		const out = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		expect(out).toMatchObject({ kind: "taken", files: 2, linkedFiles: 1 })
		const root = join(dir, BACKUPS_DIR, `pre-unmarked.${NOW}`, "captures")
		expect((await stat(join(root, "c1.cu8"))).ino).toBe(
			(await stat(join(dir, "captures", "c1.cu8"))).ino,
		)
		expect((await stat(join(root, ".tmp", "c2.cu8"))).ino).not.toBe(
			(await stat(join(dir, "captures", ".tmp", "c2.cu8"))).ino,
		)
	})

	it("falls back to a copy when a hard link is refused", async () => {
		await seedState()
		const out = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
			link: () =>
				Promise.reject(
					Object.assign(new Error("cross-device"), { code: "EXDEV" }),
				),
		})
		expect(out).toMatchObject({ kind: "taken", linkedFiles: 0 })
		const saved = join(
			dir,
			BACKUPS_DIR,
			`pre-unmarked.${NOW}`,
			"recordings",
			"d_1",
			"a.wav",
		)
		expect(await readFile(saved, "utf8")).toBe(AUDIO)
	})

	it("ScannerPersistence.load backs up before reading, once per instance", async () => {
		await seedState()
		const p = new ScannerPersistence({
			dir,
			logger,
			now: () => NOW,
			backup: { statfs: roomy },
		})
		expect(p.preMigrationBackup()).toBeNull()
		await p.load()
		expect(p.backupPending()).toBeNull()
		expect(p.preMigrationBackup()).toMatchObject({
			kind: "taken",
			fromFormat: "unmarked",
			linkedFiles: 1,
		})
		await p.load()
		expect(p.preMigrationBackup()).toMatchObject({
			kind: "taken",
			fromFormat: "unmarked",
		})
		const again = new ScannerPersistence({
			dir,
			logger,
			now: () => NOW,
			backup: { statfs: roomy },
		})
		await again.load()
		expect(again.preMigrationBackup()).toMatchObject({
			kind: "none",
			reason: "same-format",
		})
		// No backup waiting: nothing is gated.
		expect(again.backupPending()).toBeNull()
	})

	it("requires all recordings before a writable load, including large backups", async () => {
		await seedState()
		const folder = join(dir, "recordings", "d_1")
		for (let i = 0; i < 256; i++)
			await writeFile(join(folder, i + ".wav"), AUDIO)
		const p = new ScannerPersistence({
			dir,
			logger,
			now: () => NOW,
			backup: { statfs: roomy },
		})
		await p.load()
		expect(p.preMigrationBackup()).toMatchObject({
			kind: "taken",
			linkedFiles: 257,
		})
	})

	it("retains each pre-upgrade copy until a clean load applies the count limit", async () => {
		await seedState()
		const format = (fileVersion: number) => ({
			fileVersion,
			heldJournalFormat: 2,
			revision: 1,
		})
		await writeMarker(format(1))
		const names: string[] = []
		for (let i = 0; i < 4; i++) {
			const fromFormat = formatLabel(format(i + 1))
			const out = await backUp({
				dir,
				logger,
				now: () => NOW + i,
				statfs: roomy,
				format: format(i + 2),
			})
			expect(out).toMatchObject({ kind: "taken", fromFormat })
			names.push(`pre-${fromFormat}.${NOW + i}`)
			expect(await backups()).toEqual(names)
		}
		expect(BACKUP_MAX_KEPT).toBe(2)
		expect(
			await noteCleanLoad({
				dir,
				logger,
				now: () => NOW + 4,
				format: format(5),
			}),
		).toEqual(names.slice(0, 2))
		expect(await backups()).toEqual(names.slice(2))
	})

	it("a failed copy keeps the earlier backup and leaves only private work", async () => {
		await seedState()
		await writeMarker({ fileVersion: 1, heldJournalFormat: 3, revision: 0 })
		await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		await writeMarker({ fileVersion: 1, heldJournalFormat: 3, revision: 0 })
		// The recording vanishes mid-backup: its link and then its fallback copy fail.
		const out = await backUp({
			dir,
			logger,
			now: () => NOW + 1,
			statfs: roomy,
			link: async src => {
				await rm(src)
				throw new Error("no links")
			},
		})
		expect(out).toMatchObject({ kind: "skipped", reason: "copy-failed" })
		expect(await backups()).toEqual([".building", `pre-f1-h3-r0.${NOW}`])
	})

	it("the snapshot and the journal in the backup never share an inode with the live files", async () => {
		await seedState()
		await writeFile(join(dir, "discoveries.json"), '{"version":1}\n')
		await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		const root = join(dir, BACKUPS_DIR, `pre-unmarked.${NOW}`)
		for (const rel of [
			"discoveries.json",
			join("journal", "observations-20260101.jsonl"),
		]) {
			const live = await stat(join(dir, rel))
			const saved = await stat(join(root, rel))
			expect(saved.ino).not.toBe(live.ino)
			expect(saved.nlink).toBe(1)
		}
	})

	it("copies the keep store from outside the directory into the backup's outside folder", async () => {
		await seedState()
		const outside = await mkdtemp(join(tmpdir(), "wk-state-keeps-"))
		try {
			const keeps = join(outside, "recording-keeps.json")
			await writeFile(keeps, '{"schemaVersion":1,"keeps":[]}\n')
			const out = await backUp({
				dir,
				logger,
				now: () => NOW,
				statfs: roomy,
				keepsFile: keeps,
			})
			expect(out).toMatchObject({ kind: "taken", keepsCopied: true })
			const saved = join(
				dir,
				BACKUPS_DIR,
				`pre-unmarked.${NOW}`,
				BACKUP_OUTSIDE_DIR,
				"recording-keeps.json",
			)
			expect(await readFile(saved, "utf8")).toBe(
				'{"schemaVersion":1,"keeps":[]}\n',
			)
			expect((await stat(saved)).ino).not.toBe((await stat(keeps)).ino)
			// A missing keep store is no failure.
			await writeMarker({ fileVersion: 1, heldJournalFormat: 3, revision: 0 })
			const none = await backUp({
				dir,
				logger,
				now: () => NOW + 1,
				statfs: roomy,
				keepsFile: join(outside, "missing.json"),
			})
			expect(none).toMatchObject({ kind: "taken", keepsCopied: false })
		} finally {
			await rm(outside, { recursive: true, force: true })
		}
	})

	it.skipIf(process.getuid?.() === 0)(
		"an unreadable directory is skipped and its marker is not written",
		async () => {
			await seedState()
			// Write and search, no read: readdir fails (EACCES) while a marker write would succeed.
			await chmod(dir, 0o300)
			try {
				const out = await backUp({
					dir,
					logger,
					now: () => NOW,
					statfs: roomy,
				})
				expect(out).toEqual({
					kind: "skipped",
					reason: "unreadable",
					fromFormat: "unknown",
					toFormat: CURRENT,
				})
			} finally {
				await chmod(dir, 0o700)
			}
			expect(await readdir(dir)).not.toContain(STATE_FORMAT_FILE)
			expect(await readdir(dir)).not.toContain(BACKUPS_DIR)
		},
	)

	it("a backup expires at 14 days with 3 clean loads, not before either bound", async () => {
		expect(BACKUP_EXPIRY_MS).toBe(1_209_600_000)
		expect(BACKUP_EXPIRY_CLEAN_LOADS).toBe(3)
		await seedState()
		await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		const name = `pre-unmarked.${NOW}`
		const receipt = async (): Promise<unknown> =>
			JSON.parse(
				await readFile(
					join(dir, BACKUPS_DIR, name, BACKUP_RECEIPT_FILE),
					"utf8",
				),
			)
		const load = (at: number) => noteCleanLoad({ dir, logger, now: () => at })
		// Old enough, but only 1 and then 2 clean loads: kept.
		expect(await load(NOW + BACKUP_EXPIRY_MS)).toEqual([])
		expect(await load(NOW + BACKUP_EXPIRY_MS)).toEqual([])
		expect(await receipt()).toMatchObject({
			cleanLoads: 2,
			fromFormat: "unmarked",
		})
		// The third clean load one millisecond short of 14 days: still kept.
		expect(await load(NOW + BACKUP_EXPIRY_MS - 1)).toEqual([])
		expect(await receipt()).toMatchObject({ cleanLoads: 3 })
		// At 14 days with 3 or more clean loads: deleted.
		expect(await load(NOW + BACKUP_EXPIRY_MS)).toEqual([name])
		expect(await backups()).toEqual([])
	})

	it("only backups taken on the way to this build's format count clean loads", async () => {
		await seedState()
		const other: StateFormat = {
			fileVersion: 7,
			heldJournalFormat: 7,
			revision: 7,
		}
		await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
			format: other,
		})
		for (let i = 0; i < 5; i++)
			expect(
				await noteCleanLoad({
					dir,
					logger,
					now: () => NOW + 2 * BACKUP_EXPIRY_MS,
				}),
			).toEqual([])
		expect(await backups()).toEqual([`pre-unmarked.${NOW}`])
	})

	it("after upgrade, downgrade, upgrade the newer build's own-format copy expires at 14 days and 3 own clean loads", async () => {
		const A: StateFormat = { fileVersion: 1, heldJournalFormat: 2, revision: 1 }
		const B: StateFormat = { fileVersion: 2, heldJournalFormat: 2, revision: 1 }
		const a = formatLabel(A)
		const b = formatLabel(B)
		await seedState()
		await writeMarker(A)
		const step = (format: StateFormat, at: number) =>
			backUp({
				dir,
				logger,
				now: () => at,
				statfs: roomy,
				format,
			})
		await step(B, NOW)
		// Simulate the receipt and marker left by a legacy build that allowed downgrades.
		await step({ ...B, fileVersion: 3 }, NOW + 1)
		await patchReceipt(`pre-${b}.${NOW + 1}`, { toFormat: a })
		await writeMarker(A)
		await step(B, NOW + 2)
		await noteCleanLoad({ dir, logger, now: () => NOW + 2, format: B })
		const preA = `pre-${a}.${NOW + 2}`
		const preB = `pre-${b}.${NOW + 1}`
		expect(await backups()).toEqual([preA, preB])
		const load = (at: number) =>
			noteCleanLoad({ dir, logger, now: () => at, format: B })
		// Old enough, but only two clean loads including the publication start.
		expect(await load(NOW + 2 + BACKUP_EXPIRY_MS)).toEqual([])
		expect(await receiptOf(preB)).toMatchObject({ ownFormatCleanLoads: 2 })
		expect(await receiptOf(preA)).toMatchObject({ cleanLoads: 2 })
		// The third load 1 ms short of 14 days for the own-format copy: kept.
		expect(await load(NOW + BACKUP_EXPIRY_MS)).toEqual([])
		expect(await receiptOf(preB)).toMatchObject({ ownFormatCleanLoads: 3 })
		// Exactly 14 days for pre-B (pre-A 1 ms short): only pre-B goes.
		expect(await load(NOW + 1 + BACKUP_EXPIRY_MS)).toEqual([preB])
		expect(await backups()).toEqual([preA])
		// Past both bounds for pre-A: it goes too.
		expect(await load(NOW + 3 + BACKUP_EXPIRY_MS)).toEqual([preA])
		expect(await backups()).toEqual([])
	})

	it("crash recovery keeps the latest-taken backup of a format by sequence, even after a clock step back", async () => {
		await seedState()
		await writeMarker({ fileVersion: 1, heldJournalFormat: 3, revision: 0 })
		await backUp({
			dir,
			logger,
			now: () => NOW + 10_000,
			statfs: roomy,
		})
		await writeMarker({ fileVersion: 1, heldJournalFormat: 3, revision: 0 })
		// The wall clock stepped back 10 s between generations.
		await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		const older = `pre-f1-h3-r0.${NOW + 10_000}`
		const newer = `pre-f1-h3-r0.${NOW}`
		expect(await receiptOf(older)).toMatchObject({ seq: 1 })
		expect(await receiptOf(newer)).toMatchObject({ seq: 2 })
		await backUp({
			dir,
			logger,
			now: () => NOW + 1,
			statfs: roomy,
		})
		expect(await backups()).toEqual([newer, older])
		await writeMarker({ fileVersion: 1, heldJournalFormat: 3, revision: 0 })
		await backUp({ dir, logger, now: () => NOW, statfs: roomy })
		const latest = newer + "-1"
		await patchReceipt(older, { seq: 2 })
		expect(await noteCleanLoad({ dir, logger, now: () => NOW })).toEqual([])
		await patchReceipt(older, { seq: 1 })
		expect(await noteCleanLoad({ dir, logger, now: () => NOW })).toEqual([
			older,
		])
		expect(await backups()).toEqual([newer, latest])
	})

	it("receipt counters stop at the schema bound and the receipt stays valid", async () => {
		expect(BACKUP_RECEIPT_COUNT_MAX).toBe(1_000_000)
		await seedState()
		await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		const name = `pre-unmarked.${NOW}`
		await patchReceipt(name, { cleanLoads: BACKUP_RECEIPT_COUNT_MAX - 1 })
		const load = (at: number) => noteCleanLoad({ dir, logger, now: () => at })
		// One short of the bound, then at it, then past it: stays at the bound.
		expect(await load(NOW + 1)).toEqual([])
		expect(await receiptOf(name)).toMatchObject({
			cleanLoads: BACKUP_RECEIPT_COUNT_MAX,
		})
		expect(await load(NOW + 1)).toEqual([])
		expect(await receiptOf(name)).toMatchObject({
			cleanLoads: BACKUP_RECEIPT_COUNT_MAX,
		})
		// Still a valid receipt: it expires at 14 days instead of being read as unreadable.
		expect(await load(NOW + BACKUP_EXPIRY_MS)).toEqual([name])
	})

	it("the own-format counter and the sequence stop at the bound too", async () => {
		await seedState()
		await writeMarker(CURRENT_SCANNER_STATE_FORMAT)
		const other: StateFormat = {
			fileVersion: 7,
			heldJournalFormat: 7,
			revision: 7,
		}
		// A newer build (other) starts on this build's state: the copy's source is this build's.
		await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
			format: other,
		})
		const own = `pre-${CURRENT}.${NOW}`
		await patchReceipt(own, {
			ownFormatCleanLoads: BACKUP_RECEIPT_COUNT_MAX,
			seq: BACKUP_RECEIPT_COUNT_MAX,
		})
		expect(await noteCleanLoad({ dir, logger, now: () => NOW + 1 })).toEqual([])
		expect(await receiptOf(own)).toMatchObject({
			ownFormatCleanLoads: BACKUP_RECEIPT_COUNT_MAX,
		})
		// Never issue a duplicate creation sequence.
		const taken = await backUp({
			dir,
			logger,
			now: () => NOW + 2,
			statfs: roomy,
			format: { ...other, revision: 8 },
		})
		expect(taken).toMatchObject({ kind: "skipped", reason: "copy-failed" })
		expect(await backups()).toEqual([own])
		expect(
			await noteCleanLoad({
				dir,
				logger,
				now: () => NOW + 2 + BACKUP_EXPIRY_MS,
			}),
		).toEqual([own])
	})

	it("ScannerPersistence.load counts one clean load per instance", async () => {
		// State that loads healthy: jobs and a recording, no journal lines to reject.
		await writeFile(join(dir, "jobs.json"), JOBS)
		await mkdir(join(dir, "recordings", "d_1"), { recursive: true })
		await writeFile(join(dir, "recordings", "d_1", "a.wav"), AUDIO)
		const make = () =>
			new ScannerPersistence({
				dir,
				logger,
				now: () => NOW,
				backup: { statfs: roomy },
			})
		const p = make()
		await p.load()
		expect(p.recoveryHealth()).toBe("healthy")
		await p.load()
		await p.backupSettled()
		const receipt: unknown = JSON.parse(
			await readFile(
				join(dir, BACKUPS_DIR, `pre-unmarked.${NOW}`, BACKUP_RECEIPT_FILE),
				"utf8",
			),
		)
		expect(receipt).toMatchObject({ cleanLoads: 1 })
		await make().load()
		expect(
			JSON.parse(
				await readFile(
					join(dir, BACKUPS_DIR, `pre-unmarked.${NOW}`, BACKUP_RECEIPT_FILE),
					"utf8",
				),
			),
		).toMatchObject({ cleanLoads: 2 })
	})
})

describe("pre-migration backup: read-only copies", () => {
	it("the default fsync opens a copy read-only, so a read-only state file is still backed up", async () => {
		await seedState()
		await writeMarker({ fileVersion: 1, heldJournalFormat: 2, revision: 1 })
		// copyFile keeps the mode: the copy is read-only too, which an "r+" open refuses.
		await chmod(join(dir, "jobs.json"), 0o444)
		try {
			const result = await backUp({
				dir,
				logger,
				now: () => NOW,
				statfs: roomy,
			})
			expect(result).toMatchObject({ kind: "taken" })
		} finally {
			await chmod(join(dir, "jobs.json"), 0o644)
		}
	})
})

describe("pre-migration backup: link fallbacks and durability", () => {
	const refuseLinks = () =>
		Promise.reject(Object.assign(new Error("not permitted"), { code: "EPERM" }))
	const space = (bytes: number) => (): Promise<StatFsLike> =>
		Promise.resolve({ bavail: bytes, bsize: 1 })

	it("a link fallback copy counts against the margin: skipped one byte short, taken at exactly the margin", async () => {
		const old = { fileVersion: 1, heldJournalFormat: 2, revision: 1 }
		await seedState()
		await writeMarker(old)
		const copied =
			Buffer.byteLength(JOBS) +
			Buffer.byteLength(JOURNAL) +
			Buffer.byteLength(JSON.stringify(old))
		const audio = Buffer.byteLength(AUDIO)
		const short = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: space(copied + audio + BACKUP_MIN_FREE_BYTES - 1),
			link: refuseLinks,
		})
		// The needed bytes include the fallback copy that tripped the check (never reserved).
		expect(short).toMatchObject({
			kind: "skipped",
			reason: "low-disk",
			neededBytes: copied + audio,
			freeBytes: copied + audio + BACKUP_MIN_FREE_BYTES - 1,
		})
		expect(await backups()).toEqual([".building"])
		expect(
			JSON.parse(await readFile(join(dir, STATE_FORMAT_FILE), "utf8")),
		).toEqual(old)
		const exact = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: space(copied + audio + BACKUP_MIN_FREE_BYTES),
			link: refuseLinks,
		})
		expect(exact).toMatchObject({
			kind: "taken",
			linkedFiles: 0,
			copiedBytes: copied + audio,
		})
		// Links that work cost nothing: the same space takes the backup with one byte less.
		await writeMarker(old)
		const linked = await backUp({
			dir,
			logger,
			now: () => NOW + 1,
			statfs: space(copied + BACKUP_MIN_FREE_BYTES),
		})
		expect(linked).toMatchObject({ kind: "taken", linkedFiles: 1 })
	})

	it("flushes every copied file and directory before the rename, and the backups directory after it", async () => {
		await seedState()
		const keeps = await mkdtemp(join(tmpdir(), "wk-state-keeps-"))
		try {
			const keepsFile = join(keeps, "recording-keeps.json")
			await writeFile(keepsFile, '{"version":1}\n')
			const synced: Array<{ path: string; kind: string; renamed: boolean }> = []
			const backupsDir = join(dir, BACKUPS_DIR)
			const out = await backUp({
				dir,
				logger,
				now: () => NOW,
				statfs: roomy,
				keepsFile,
				fsync: async (path, kind) => {
					const names = await readdir(backupsDir)
					synced.push({
						path,
						kind,
						renamed: names.includes(`pre-unmarked.${NOW}`),
					})
				},
			})
			expect(out).toMatchObject({ kind: "taken" })
			const stage = join(backupsDir, ".building")
			const before = synced.filter(s => !s.renamed)
			const after = synced.filter(s => s.renamed)
			expect(before.filter(s => s.kind === "file").map(s => s.path)).toEqual(
				expect.arrayContaining([
					join(stage, "jobs.json"),
					join(stage, "journal", "observations-20260101.jsonl"),
					join(stage, BACKUP_OUTSIDE_DIR, "recording-keeps.json"),
					join(stage, BACKUP_RECEIPT_FILE),
					join(stage, BACKUP_LINKS_FILE),
				]),
			)
			// The hard-linked recording is not rewritten; its directory entry is flushed.
			expect(before.map(s => s.path)).not.toContain(
				join(stage, "recordings", "d_1", "a.wav"),
			)
			expect(before.filter(s => s.kind === "dir").map(s => s.path)).toEqual(
				expect.arrayContaining([
					stage,
					join(stage, "recordings"),
					join(stage, "recordings", "d_1"),
					join(stage, "journal"),
				]),
			)
			expect(after.map(s => s.path)).toEqual([backupsDir])
		} finally {
			await rm(keeps, { recursive: true, force: true })
		}
	})

	it("a failed file flush leaves only scratch while unsupported directory sync is tolerated", async () => {
		await seedState()
		const failed = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
			fsync: (_path, kind) =>
				kind === "file" ? Promise.reject(new Error("EIO")) : Promise.resolve(),
		})
		expect(failed).toMatchObject({ kind: "skipped", reason: "copy-failed" })
		expect(await backups()).toEqual([".building"])
		const dirRefused = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
			fsync: (_path, kind) =>
				kind === "dir"
					? Promise.reject(
							Object.assign(new Error("unsupported"), { code: "EINVAL" }),
						)
					: Promise.resolve(),
		})
		expect(dirRefused).toMatchObject({ kind: "taken" })
	})

	it("the default flush works on the real file system", async () => {
		await seedState()
		const out = await backUp({
			dir,
			logger,
			now: () => NOW,
			statfs: roomy,
		})
		expect(out).toMatchObject({ kind: "taken" })
	})
})

it("links published scanner evidence while isolating temporary and unknown files", async () => {
	const folder = join("evidence", "d_sample")
	const originals = ["psd.json", "iq-123.cu8", "iq-123.json"]
	const copied = ["psd.json.1.tmp", "other.json"]
	await mkdir(join(dir, folder), { recursive: true })
	for (const name of [...originals, ...copied])
		await writeFile(join(dir, folder, name), "before", { flush: true })
	const result = await backUp({ dir, logger, now: () => NOW, statfs: roomy })
	expect(result).toMatchObject({ kind: "taken", linkedFiles: originals.length })
	const saved = join(dir, BACKUPS_DIR, `pre-unmarked.${NOW}`, folder)
	for (const name of copied)
		expect((await stat(join(saved, name))).ino).not.toBe(
			(await stat(join(dir, folder, name))).ino,
		)
	for (const name of originals) {
		const file = join(dir, folder, name)
		expect((await stat(join(saved, name))).ino).toBe((await stat(file)).ino)
		await atomicWrite(file, "after")
		expect(await readFile(join(saved, name), "utf8")).toBe("before")
	}
})
