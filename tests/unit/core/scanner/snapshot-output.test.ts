import type * as FS from "node:fs/promises"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ScannerPersistence } from "../../../../src/core/scanner/store/persistence.js"
import { SnapshotMirror } from "../../../../src/core/scanner/store/snapshot-mirror.js"
import {
	snapshotHeadOf,
	captureSnapshot,
	publishSnapshot,
	snapshotChunks,
	snapshotTemp,
	stageSnapshot,
} from "../../../../src/core/scanner/store/snapshot-output.js"
import { readSnapshotParts } from "../../../../src/core/scanner/store/snapshot-reader.js"
import { createLogger } from "../../../../src/utils/logger.js"
import {
	applySeededOps,
	mulberry32,
	OPS_T0,
	seededStore,
} from "./snapshot-mirror-ops.js"

let fault = ""
let pin:
	| { started: () => void; wait: Promise<void>; closed: () => void }
	| undefined
function fail(point: string) {
	if (fault === point)
		throw Object.assign(new Error(point), {
			code: point === "write" ? "ENOSPC" : "EIO",
		})
}
vi.mock("node:fs/promises", async importOriginal => {
	const fs = await importOriginal<typeof FS>()
	return {
		...fs,
		mkdir: (...args: Parameters<typeof fs.mkdir>) => {
			fail("mkdir")
			return fs.mkdir(...args)
		},
		rename: (...args: Parameters<typeof fs.rename>) => {
			fail("rename")
			return fs.rename(...args)
		},
		open: async (...args: Parameters<typeof fs.open>) => {
			const prefix = args[0] === dir ? "directory" : "file"
			fail(prefix + " open")
			const handle = await fs.open(...args)
			if (pin && args[0] === file && args[1] === "r") {
				const stalled = pin
				const close = handle.close.bind(handle)
				handle.close = async () => {
					await close()
					stalled.closed()
				}
				stalled.started()
				await stalled.wait
				return handle
			}
			const sync = handle.sync.bind(handle)
			const close = handle.close.bind(handle)
			handle.sync = async () => {
				fail(prefix + " sync")
				await sync()
			}
			handle.close = async () => {
				await close()
				fail(prefix + " close")
			}
			if (fault === "short" || fault === "write") {
				vi.spyOn(handle, "write").mockImplementation(async () => {
					fail("write")
					return { bytesWritten: 0, buffer: "" }
				})
			}
			return handle
		},
	}
})

let dir: string
let file: string
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "snapshot-output-"))
	file = join(dir, "discoveries.json")
})
afterEach(async () => {
	fault = ""
	await rm(dir, { recursive: true, force: true })
})
const empty = { discoveries: [], observations: [], corrections: [] }
describe("bounded snapshot publication", () => {
	it("bounds a stalled reset open, drains a Keep and closes the late handle without posting it", async () => {
		const postMessage = vi.fn()
		const p = new ScannerPersistence({
			dir,
			logger: createLogger({ level: "fatal" }),
			now: () => OPS_T0,
			snapshotWorker: {
				factory: () => ({
					postMessage,
					onMessage: () => {},
					onError: () => {},
					onExit: () => {},
					terminate: async () => {},
				}),
			},
		})
		await p.load()
		const run = seededStore()
		applySeededOps(run, mulberry32(42), 3, { ingestShare: 1 })
		const started = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const closed = Promise.withResolvers<void>()
		pin = {
			started: started.resolve,
			wait: release.promise,
			closed: closed.resolve,
		}
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		try {
			const save = p.writeSnapshotOf(run.store)
			await started.promise
			const id = run.store.snapshot().discoveries[0]!.id
			run.store.setOperator(id, { keep: true })
			const keep = p.append(run.entries.at(-1)!)
			await vi.advanceTimersByTimeAsync(5001)
			await save
			expect(await keep).toBe(1)
			expect(p.snapshotWorkerStatus()).toMatchObject({
				state: "stale",
				queuedBytes: 0,
			})
			await p.writeSnapshotOf(run.store)
			await p.closeSnapshotWorker()
			release.resolve()
			await closed.promise
			expect(postMessage).not.toHaveBeenCalled()
			expect(
				(await readSnapshotParts([await readFile(file)])).data.discoveries[0]
					?.operator?.keep,
			).toBe(true)
		} finally {
			pin = undefined
			vi.useRealTimers()
			release.resolve()
			await p.closeSnapshotWorker()
		}
	})
	it("freezes the main and mirror bytes, including every metadata array", async () => {
		const run = seededStore()
		applySeededOps(run, mulberry32(4), 250)
		const s = run.store.snapshot()
		s.corrections = Array.from({ length: 200 }, (_, i) => ({
			sourceId: "🌊" + i,
			hz: i,
		}))
		s.aliases = [{ id: "d_a", aliases: ["d_b"] }]
		s.heldRecordings = [
			{ id: "d_b~test.wav", ownerId: "d_a", observationId: "o1", aged: true },
		]
		s.heldOverflow = { folders: ["d_c"], all: false }
		const p = new ScannerPersistence({
			dir,
			logger: createLogger({ level: "fatal" }),
			now: () => OPS_T0,
		})
		await p.load()
		const mirror = new SnapshotMirror()
		for (const [i, e] of run.entries.entries()) {
			await p.append(e)
			mirror.applyEntry(i + 1, e.payload)
		}
		await p.writeSnapshot(s)
		const expected = await readFile(file, "utf8")
		const seq = run.entries.length
		expect(
			[...snapshotChunks(mirror.capture(snapshotHeadOf(s, seq, OPS_T0)))].join(
				"",
			),
		).toBe(expected)
		const captured = captureSnapshot(s, seq, OPS_T0)
		s.corrections[0]!.sourceId = "changed"
		s.observations.length = 0
		s.heldRecordings.length = 0
		const chunks = [...snapshotChunks(captured, 128)]
		expect(chunks.join("")).toBe(expected)
		expect(chunks.filter(chunk => chunk.includes("🌊")).length).toBeGreaterThan(
			20,
		)
		const tmp = snapshotTemp(file)
		expect(await stageSnapshot(tmp, captured)).toBe(Buffer.byteLength(expected))
		await publishSnapshot(tmp, file, () => true)
		expect(await readFile(file, "utf8")).toBe(expected)
		expect((await readSnapshotParts([await readFile(file)])).data.lastSeq).toBe(
			seq,
		)
	}, 30000)

	it.each([
		"mkdir",
		"file open",
		"write",
		"short",
		"file sync",
		"file close",
		"rename",
		"directory open",
		"directory sync",
		"directory close",
	])(
		"reports a failed %s without losing the last complete generation",
		async point => {
			const captured = captureSnapshot(empty, 7, OPS_T0)
			const tmp = snapshotTemp(file)
			await writeFile(file, "old")
			fault = point
			await expect(
				stageSnapshot(tmp, captured).then(() =>
					publishSnapshot(tmp, file, () => true),
				),
			).rejects.toThrow(point === "short" ? "Short snapshot write" : point)
			expect(await readFile(file, "utf8")).toBe(
				point.startsWith("directory")
					? [...snapshotChunks(captured)].join("")
					: "old",
			)
			expect(await readdir(dir)).toEqual(["discoveries.json"])
		},
	)

	it("keeps new coverage uncertain across restart and still prunes older synced parts", async () => {
		let now = OPS_T0
		const create = () =>
			new ScannerPersistence({
				dir,
				logger: createLogger({ level: "fatal" }),
				now: () => now,
			})
		const p = create()
		await p.load()
		const append = () =>
			p.append({
				at: new Date(now).toISOString(),
				op: "observation",
				payload: { discoveries: [], observations: [], deleted: [] },
			})
		const caps = { maxBytes: 0, maxAgeDays: 30 }
		await append()
		await p.writeSnapshot(empty)
		now += 86400000
		await append()
		fault = "directory sync"
		await expect(p.writeSnapshot(empty)).rejects.toThrow()
		expect(p.writeStats().compactions).toBe(1)
		// Even the older part needs a durable pruning marker in this directory.
		expect(await p.pruneJournal(caps)).toEqual({ deleted: [] })
		const blocked = create()
		expect(await blocked.checkHistory()).toBe("state-unreadable")
		expect(await blocked.pruneJournal(caps)).toEqual({ deleted: [] })
		expect((await readdir(join(dir, "journal"))).sort()).toEqual([
			"observations-20261017.jsonl",
			"observations-20261018.jsonl",
		])
		fault = ""
		expect(await p.pruneJournal(caps)).toEqual({
			deleted: ["observations-20261017.jsonl"],
		})
		expect(await readdir(join(dir, "journal"))).toEqual([
			"observations-20261018.jsonl",
		])
		const reopened = create()
		expect((await reopened.load()).lastSeq).toBe(2)
		expect(await reopened.pruneJournal(caps)).toEqual({
			deleted: ["observations-20261018.jsonl"],
		})
		expect((await create().load()).lastSeq).toBe(2)
	})

	it("rejects a bad final row and never truncates an existing staging file", async () => {
		const bad = captureSnapshot(empty, 7, OPS_T0)
		bad.observations.push("{}")
		const tmp = snapshotTemp(file)
		await expect(stageSnapshot(tmp, bad)).rejects.toThrow()
		expect(await readdir(dir)).toEqual([])
		await writeFile(tmp, "other")
		await expect(stageSnapshot(tmp, bad)).rejects.toMatchObject({
			code: "EEXIST",
		})
		expect(await readFile(tmp, "utf8")).toBe("other")
	})

	it("reuses its own staging file after three interrupted legacy saves", async () => {
		const open = () =>
			new ScannerPersistence({
				dir,
				logger: createLogger({ level: "fatal" }),
				now: () => OPS_T0,
				exclusive: false,
			})
		const run = seededStore()
		applySeededOps(run, mulberry32(4), 100)
		const snapshot = run.store.snapshot()
		const first = open()
		await first.load()
		await first.writeSnapshot(snapshot)
		const committed = await readFile(file, "utf8")
		for (let i = 0; i < 3; i++) {
			await stageSnapshot(
				snapshotTemp(file),
				captureSnapshot(snapshot, 0, OPS_T0),
			)
			const restarted = open()
			await restarted.load()
			await restarted.writeSnapshot(snapshot)
			expect(await readFile(file, "utf8")).toBe(committed)
			expect((await readdir(dir)).filter(n => n.endsWith(".tmp"))).toEqual([])
		}
	})

	it("only reclaims the current PID's name while allowed to publish", async () => {
		let owned = true
		const p = new ScannerPersistence({
			dir,
			logger: createLogger({ level: "fatal" }),
			now: () => OPS_T0,
			exclusive: false,
			canPublish: () => owned,
		})
		await p.load()
		const foreign = `${file}.${process.pid + 1}.tmp`
		await writeFile(foreign, "other")
		await p.writeSnapshot(empty)
		expect(await readFile(foreign, "utf8")).toBe("other")
		owned = false
		await writeFile(snapshotTemp(file), "new owner")
		await expect(p.writeSnapshot(empty)).rejects.toMatchObject({
			code: "SCANNER_PERSIST_FAILED",
		})
		expect(await readFile(snapshotTemp(file), "utf8")).toBe("new owner")
	})

	it("a late worker can only stage its own generation", async () => {
		const abandoned = snapshotTemp(file, 1)
		const live = snapshotTemp(file)
		await stageSnapshot(live, captureSnapshot(empty, 8, OPS_T0))
		await publishSnapshot(live, file, () => true)
		await stageSnapshot(abandoned, captureSnapshot(empty, 7, OPS_T0))
		expect((await readSnapshotParts([await readFile(file)])).data.lastSeq).toBe(
			8,
		)
	})
})
