// WAVEKIT_RECOVERY_SCALE=4000 WAVEKIT_RECOVERY_BACKUP=1 pnpm exec vitest run tests/unit/core/scanner/analog-recovery-scale.test.ts
// Omit WAVEKIT_RECOVERY_BACKUP to time recovery alone without syncing a second tree.
import type * as Fs from "node:fs/promises"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, expect, vi } from "vitest"
import {
	historyStore,
	writeHistory,
	historyId,
} from "../../../mocks/scanner/analog-history.js"
import { prepareStateForStartup } from "../../../../src/core/state-backup.js"
import { createLogger } from "../../../../src/utils/logger.js"

// Charge one timer per async filesystem call (including FileHandle methods), outside fixture setup.
// opendir counts as one listing, without charging again for each buffered directory entry.
const timing = vi.hoisted(() => ({ enabled: false, calls: 0, lastListing: 0 }))
vi.mock("node:fs/promises", async importOriginal => {
	const fs = await importOriginal<typeof Fs>()
	function delayed(target: object, key: string) {
		const fn = Reflect.get(target, key) as (
			...args: unknown[]
		) => Promise<unknown>
		return async (...args: unknown[]) => {
			if (!timing.enabled) return fn.apply(target, args)
			timing.calls++
			await new Promise<void>(resolve => setTimeout(resolve, 1))
			const result = await fn.apply(target, args)
			if (key === "readdir") timing.lastListing = performance.now()
			if (key === "open") {
				const handle = result as object
				for (const method of [
					"read",
					"stat",
					"close",
					"sync",
					"write",
					"writeFile",
				])
					Reflect.set(handle, method, delayed(handle, method))
			}
			return result
		}
	}
	const mock = { ...fs }
	for (const key of [
		"open",
		"lstat",
		"opendir",
		"realpath",
		"unlink",
		"readdir",
		"readFile",
		"writeFile",
		"mkdir",
		"copyFile",
		"rename",
		"rm",
		"link",
		"statfs",
	])
		Reflect.set(mock, key, delayed(fs, key))
	return mock
})

const count = Number(process.env["WAVEKIT_RECOVERY_SCALE"])
it.runIf(count > 0)(
	"profiles startup and a format change on a delayed filesystem",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "history-"))
		try {
			await writeHistory(root, count)
			const store = historyStore(root)
			const phases = store as unknown as {
				scanInventory(startup?: boolean): Promise<void>
				loadCopies(): Promise<void>
			}
			let inventoryEnd = 0,
				copiesStart = 0
			const scan = phases.scanInventory.bind(store),
				copies = phases.loadCopies.bind(store)
			vi.spyOn(phases, "scanInventory").mockImplementation(async (...args) => {
				await scan(...args)
				inventoryEnd = performance.now()
			})
			vi.spyOn(phases, "loadCopies").mockImplementation(async () => {
				copiesStart = performance.now()
				await copies()
			})
			timing.enabled = true
			const start = performance.now()
			const results = await store.recover()
			const end = performance.now()
			expect(results).toHaveLength(count)
			expect(results.every(r => r.status === "available")).toBe(true)
			if (count >= 10) expect(store.copyOf(historyId(9))).not.toBeNull()
			console.info({
				count,
				delayMs: 1,
				inventoryMs: Math.round(inventoryEnd - start),
				reconcileAndRefreshMs: Math.round(copiesStart - inventoryEnd),
				copiesMs: Math.round(end - copiesStart),
				recoveryMs: Math.round(end - start),
				calls: timing.calls,
			})
			await store.stop()
			if (process.env["WAVEKIT_RECOVERY_BACKUP"] !== "1") return
			timing.calls = 0
			const backupStart = performance.now()
			const backup = await prepareStateForStartup({
				dir: root,
				logger: createLogger({ level: "fatal" }),
				now: Date.now,
			})
			const backupEnd = performance.now()
			expect(backup).toMatchObject({
				kind: "taken",
				files: 4 * count + Math.floor(count / 10),
				linkedFiles: count,
			})
			console.info({
				backupMs: Math.round(backupEnd - backupStart),
				throughLastListingMs: Math.round(timing.lastListing - backupStart),
				calls: timing.calls,
			})
		} finally {
			timing.enabled = false
			await rm(root, { recursive: true, force: true })
		}
	},
	900000,
)
