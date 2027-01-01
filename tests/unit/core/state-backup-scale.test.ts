import { mkdir, writeFile, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { it, expect } from "vitest"
import { prepareStateForStartup } from "../../../src/core/state-backup.js"
import { createLogger } from "../../../src/utils/logger.js"
import { tmpdir } from "node:os"

// WAVEKIT_BACKUP_SCALE=1 pnpm exec vitest run tests/unit/core/state-backup-scale.test.ts
it.runIf(process.env["WAVEKIT_BACKUP_SCALE"] === "1")(
	"measures a migration with 20,000 small files",
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "scanner-scale-"))
		try {
			const bytes = Buffer.alloc(6550, 0x20)
			for (let i = 0; i < 1000; i++) {
				const path = join(dir, "evidence", String(i))
				await mkdir(path, { recursive: true })
				await Promise.all(
					Array.from({ length: 20 }, (_, n) =>
						writeFile(join(path, String(n)), bytes),
					),
				)
			}
			const logger = createLogger({ level: "fatal" })
			for (const sync of [true, false]) {
				const started = performance.now()
				let files = 0,
					dirs = 0
				const result = await prepareStateForStartup({
					dir,
					logger,
					now: Date.now,
					format: {
						fileVersion: 1,
						heldJournalFormat: 3,
						revision: sync ? 1 : 2,
					},
					...(!sync && {
						fsync: async (_path: string, kind: "file" | "dir") => {
							if (kind === "file") files++
							else dirs++
						},
					}),
				})
				expect(result).toMatchObject({
					kind: "taken",
					files: sync ? 20000 : 20001,
				})
				console.info({
					sync,
					ms: Math.round(performance.now() - started),
					skippedFileSyncs: files,
					skippedDirectorySyncs: dirs,
				})
			}
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	},
	900000,
)
