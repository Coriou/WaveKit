import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { expect, it } from "vitest"
import {
	BACKUPS_DIR,
	BACKUP_EXPIRY_MS,
	BACKUP_LINKS_FILE,
	BACKUP_RECEIPT_FILE,
	STATE_FORMAT_FILE,
	CURRENT_SCANNER_STATE_FORMAT as current,
	backupStatusOf,
	prepareStateForStartup,
} from "../../../src/core/state-backup.js"
import { ScannerPersistence } from "../../../src/core/scanner/store/persistence.js"
import { createLogger } from "../../../src/utils/logger.js"
import { makeTmpDir } from "../../helpers/tmp-dir.js"

const logger = createLogger({ level: "fatal" })
const old = JSON.stringify({ ...current, revision: 0 })
const audio = "irreplaceable recording"
async function baseline() {
	const dir = makeTmpDir("wk-backup-")
	const marker = join(dir, STATE_FORMAT_FILE)
	const root = join(dir, BACKUPS_DIR)
	const rec = join("recordings", "a.wav")
	await mkdir(join(dir, "recordings"))
	await writeFile(join(dir, rec), audio)
	await writeFile(marker, old)
	const opts = {
		dir,
		logger,
		now: () => 200,
		statfs: async () => ({ bavail: 1e12, bsize: 1 }),
	}
	const good = await prepareStateForStartup(opts)
	if (good.kind !== "taken") throw new Error("baseline failed")
	const saved = join(dir, good.path)
	const legacy = join(root, ".pre-f1-h3-r0.partial-100")
	return { dir, root, marker, rec, opts, saved, legacy, good }
}

it("never deletes another generation when publishing, even on a clock tie", async () => {
	const { marker, opts, saved, rec, root } = await baseline()
	await writeFile(marker, old)
	const result = await prepareStateForStartup(opts)
	expect(result.kind).toBe("taken")
	expect(await readdir(root)).toHaveLength(2)
	expect(await readFile(join(saved, rec), "utf8")).toBe(audio)
})

it("leaves an older partial untouched even after its recording disappeared", async () => {
	const { dir, rec, opts, saved, legacy } = await baseline()
	await mkdir(legacy)
	await writeFile(join(legacy, BACKUP_LINKS_FILE), JSON.stringify([rec]))
	const receipt = JSON.stringify({
		fromFormat: "f1-h3-r0",
		toFormat: "f1-h3-r1",
		takenAt: new Date(100).toISOString(),
		takenAtMs: 100,
		seq: 2,
		linkCount: 1,
		files: 1,
	})
	await writeFile(join(legacy, BACKUP_RECEIPT_FILE), receipt)
	await rm(join(dir, rec))
	for (let i = 0; i < 2; i++) {
		const result = await prepareStateForStartup(opts)
		expect(backupStatusOf(result)).toMatchObject({
			outcome: "none",
			unverified: true,
		})
		expect(await readFile(join(legacy, BACKUP_RECEIPT_FILE), "utf8")).toBe(
			receipt,
		)
		expect(await readFile(join(saved, rec), "utf8")).toBe(audio)
	}
})

it.skipIf(process.getuid?.() === 0)(
	"a failed recursive removal cannot block the next two writable starts",
	async () => {
		const { root, opts, saved, good } = await baseline()
		const receipt = join(saved, BACKUP_RECEIPT_FILE)
		await writeFile(
			receipt,
			JSON.stringify({
				...JSON.parse(await readFile(receipt, "utf8")),
				cleanLoads: 2,
			}),
		)
		const locked = join(root, ".retired", "recordings")
		await chmod(join(saved, "recordings"), 0o500)
		try {
			const later = { ...opts, now: () => 2 * BACKUP_EXPIRY_MS }
			const load = new ScannerPersistence(later)
			await load.load(good)
			expect(backupStatusOf(load.preMigrationBackup())).not.toHaveProperty(
				"path",
			)
			expect(await readdir(root)).toContain(".retired")
			for (let i = 0; i < 2; i++) await new ScannerPersistence(later).load()
		} finally {
			await chmod(locked, 0o700).catch(() => undefined)
		}
	},
)

it("keeps a legacy expiry remnant with no receipt through two writable starts", async () => {
	const { saved, rec, opts } = await baseline()
	// 83c9b06dc removed the receipt first, then failed inside recordings/.
	await rm(join(saved, BACKUP_RECEIPT_FILE))
	await rm(join(saved, STATE_FORMAT_FILE))
	expect(await readdir(saved)).toEqual(["recordings"])
	for (let i = 0; i < 2; i++) {
		const p = new ScannerPersistence({
			...opts,
			now: () => 2 * BACKUP_EXPIRY_MS,
		})
		await p.load()
		expect(backupStatusOf(p.preMigrationBackup())).toMatchObject({
			outcome: "none",
			unverified: true,
		})
		await p.writeJobs([])
		expect(await readFile(join(saved, rec), "utf8")).toBe(audio)
	}
})
