import type * as FS from "node:fs/promises"
import { appendFile, cp, readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import Fastify from "fastify"
import { afterEach, describe, expect, it, vi } from "vitest"
import { scannerRoutes } from "../../../../src/api/routes/scanner.js"
import { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type { HeldRecordingTable } from "../../../../src/core/scanner/store/held-recordings.js"
import { ScannerPersistence } from "../../../../src/core/scanner/store/persistence.js"
import { WaveKitError } from "../../../../src/utils/errors.js"
import { createLogger } from "../../../../src/utils/logger.js"
import { makeTmpDir } from "../../../helpers/tmp-dir.js"
import { counterIds, makeObs } from "../../../mocks/scanner/observations.js"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

const cut = vi.hoisted(() => vi.fn<typeof FS.truncate>())
vi.mock("node:fs/promises", async original => {
	const fs = await original<typeof FS>()
	cut.mockImplementation(fs.truncate)
	return { ...fs, truncate: cut }
})

const stop: (() => Promise<void>)[] = []
afterEach(async () => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	while (stop.length) await stop.pop()!()
})

async function start(enabled = true) {
	const h = serviceHarness({
		patch: s => {
			s.enabled = enabled
			s.passive.enabled = false
		},
	})
	await h.service.start()
	stop.push(() => h.service.stop())
	const core = h.service as unknown as {
		store: DiscoveryStore
		persistence: ScannerPersistence
		stateLoaded: boolean
		snapshotClock(): number
		snapshotInFlight: boolean
		requestSnapshot(): void
		lastMaintenanceAt: number
	}
	core.lastMaintenanceAt = Date.now()
	const receive = (n: number) =>
		core.store.ingest(
			makeObs({
				id: `obs${n}`,
				centreHz: 446_000_000 + n * 100_000,
				startedAt: Date.now(),
			}),
		).discoveryId!
	return { ...h, core, receive }
}

async function replay(dir: string) {
	const store = new DiscoveryStore({
		maxDiscoveries: 100,
		now: Date.now,
		newId: counterIds(),
	})
	const saved = await new ScannerPersistence({
		dir,
		now: Date.now,
		logger: createLogger({ level: "fatal" }),
	}).load()
	store.restore(saved)
	for (const entry of saved.entries) store.replay(entry)
	return store
}

const unknownWrite = {
	statusCode: 503,
	code: "SCANNER_DISCOVERY_WRITE_UNCERTAIN",
}

describe("discovery edit acknowledgements", () => {
	it("publishes now but answers only after Keep can be replayed without a shutdown snapshot", async () => {
		const { service, receive, core, dir } = await start()
		const id = receive(1)
		const gate = Promise.withResolvers<void>()
		const writer = core.persistence as unknown as {
			appendFile(path: string, text: string): Promise<void>
		}
		writer.appendFile = async (path, text) => {
			if (text.includes('"op":"operator"')) await gate.promise
			await appendFile(path, text)
		}
		let answered = false
		const edit = service.patchDiscovery(id, { keep: true }).then(d => {
			answered = true
			return d
		})
		await new Promise<void>(resolve => setImmediate(resolve))
		const early = answered
		try {
			expect(service.getDiscovery(id)?.operator?.keep).toBe(true)
			const ingest = vi.fn()
			core.store.once("mutation", ingest)
			expect(core.store.has(receive(2))).toBe(true)
			expect(ingest).toHaveBeenCalledWith(
				expect.objectContaining({ op: "observation" }),
			)
		} finally {
			gate.resolve()
		}
		const result = await edit
		expect(early).toBe(false)
		expect((await replay(dir)).get(id)?.operator).toEqual(result.operator)
	})

	it.each(["existing", "new"])(
		"replays an acknowledged Keep after a failed partial append and failed rollback in a %s part",
		async kind => {
			const { service, receive, core, dir } = await start(false)
			const id = receive(1)
			await core.persistence.writeSnapshotOf(core.store)
			if (kind === "new") {
				await core.persistence.pruneJournal({ maxAgeDays: 30, maxBytes: 0 })
				await core.persistence.pruneJournal({
					maxAgeDays: 30,
					maxBytes: 1024 * 1024,
				})
			}
			const writer = core.persistence as unknown as {
				appendFile(path: string, text: string): Promise<void>
			}
			const full = Object.assign(new Error("disk full"), { code: "ENOSPC" })
			cut.mockRejectedValueOnce(full)
			vi.spyOn(writer, "appendFile").mockImplementationOnce(
				async (path, text) => {
					await appendFile(path, text.slice(0, 20))
					throw full
				},
			)
			await expect(
				service.patchDiscovery(id, { label: "first" }),
			).rejects.toMatchObject(unknownWrite)
			await core.persistence.writeSnapshotOf(core.store)
			const journal = join(dir, "journal")
			const [part] = await readdir(journal)
			const torn = await readFile(join(journal, part!))
			await service.patchDiscovery(id, { keep: true })
			expect(await readFile(join(journal, part!))).toEqual(torn)
			const crash = makeTmpDir("journal-replay-")
			await cp(dir, crash, { recursive: true })
			expect((await replay(crash)).get(id)?.operator).toEqual({
				label: "first",
				keep: true,
			})
			expect(await readdir(journal)).toHaveLength(2)
			expect(
				await core.persistence.pruneJournal({ maxAgeDays: 30, maxBytes: 0 }),
			).toEqual({ deleted: [part] })
			expect((await replay(dir)).get(id)?.operator?.keep).toBe(true)
		},
	)

	it("an earlier append failure cannot undo a later edit to the same row", async () => {
		const { service, receive, core } = await start()
		const id = receive(1)
		const first = Promise.withResolvers<number>()
		vi.spyOn(core.persistence, "append")
			.mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce(3)
		const edit = service.patchDiscovery(id, { label: "first" })
		const next = service.patchDiscovery(id, { label: "second", keep: true })
		first.reject(new Error("unreadable"))
		await expect(edit).rejects.toMatchObject(unknownWrite)
		await expect(next).resolves.toMatchObject({ operator: { label: "second" } })
		expect(service.getDiscovery(id)?.operator).toEqual({
			label: "second",
			keep: true,
		})
	})

	it("a failed continuation line is not acknowledged", async () => {
		const { service, receive, core } = await start()
		const id = receive(1)
		const { heldTable } = core.store as unknown as {
			heldTable: HeldRecordingTable
		}
		vi.spyOn(heldTable, "takeJournalParts").mockReturnValueOnce([
			{ heldRecordings: [] },
			{ heldRecordings: [] },
		])
		const append = vi
			.spyOn(core.persistence, "append")
			.mockResolvedValueOnce(2)
			.mockRejectedValueOnce(new Error("short write"))
		await expect(
			service.patchDiscovery(id, { keep: true }),
		).rejects.toMatchObject(unknownWrite)
		expect(append).toHaveBeenCalledTimes(2)
	})

	it("a continuation with no active writer cannot inherit the first line's success", async () => {
		const { service, receive, core } = await start()
		const id = receive(1)
		const { heldTable } = core.store as unknown as {
			heldTable: HeldRecordingTable
		}
		vi.spyOn(heldTable, "takeJournalParts").mockReturnValueOnce([
			{ heldRecordings: [] },
			{ heldRecordings: [] },
		])
		const append = vi.spyOn(core.persistence, "append").mockResolvedValueOnce(2)
		core.store.once("mutation", () => {
			core.stateLoaded = false
		})
		await expect(
			service.patchDiscovery(id, { keep: true }),
		).rejects.toMatchObject(unknownWrite)
		expect(append).toHaveBeenCalledOnce()
	})

	it("times out at five seconds and handles a late rejection", async () => {
		const { service, core, receive } = await start(false)
		const id = receive(1)
		const event = vi.fn()
		service.on("discovery", event)
		const write = Promise.withResolvers<number>()
		vi.spyOn(core.persistence, "append").mockReturnValueOnce(write.promise)
		const snapshot = vi
			.spyOn(core, "requestSnapshot")
			.mockImplementation(() => undefined)
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const reply = vi.fn()
		const edit = service.patchDiscovery(id, { keep: true })
		const done = edit.then(reply, reply)
		expect(event).toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(4999)
		expect(reply).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect(reply).toHaveBeenCalledWith(expect.objectContaining(unknownWrite))
		await done
		expect(vi.getTimerCount()).toBe(0)
		write.reject(new WaveKitError("unknown", "SCANNER_PERSIST_FAILED"))
		await new Promise<void>(resolve => setImmediate(resolve))
		expect(snapshot).toHaveBeenCalledOnce()
		expect(reply).toHaveBeenCalledOnce()
	})

	it("the HTTP response reports missing writer acknowledgement but keeps the live edit", async () => {
		const { service, core, receive } = await start()
		const id = receive(1)
		core.stateLoaded = false
		const app = Fastify()
		await app.register(scannerRoutes, { scanner: service })
		stop.push(() => app.close())
		const response = await app.inject({
			method: "PATCH",
			url: `/api/scanner/discoveries/${id}`,
			payload: { keep: true },
		})
		expect(service.getDiscovery(id)?.operator?.keep).toBe(true)
		expect(response.statusCode).toBe(503)
		expect(response.json()).toMatchObject({
			code: unknownWrite.code,
			message: expect.stringContaining("not confirmed as saved"),
		})
	})

	it("a disabled scanner retries a failed snapshot on the next refused edit and can save again", async () => {
		const { service, core, receive, dir } = await start(false)
		const id = receive(1)
		let clock = 100_000
		core.snapshotClock = () => clock
		const writer = core.persistence as unknown as {
			appendFile(path: string, text: string): Promise<void>
		}
		writer.appendFile = vi
			.fn((path: string, text: string) => appendFile(path, text))
			.mockRejectedValueOnce(new Error("full"))
		const snapshot = vi
			.spyOn(core.persistence, "writeSnapshotOf")
			.mockRejectedValueOnce(new Error("still full"))
		await expect(
			service.patchDiscovery(id, { keep: true }),
		).rejects.toMatchObject(unknownWrite)
		await vi.waitFor(() => expect(core.snapshotInFlight).toBe(false))
		expect(snapshot).toHaveBeenCalledTimes(1)
		clock += 3_600_000
		await expect(
			service.patchDiscovery(id, { label: "retry" }),
		).rejects.toMatchObject(unknownWrite)
		expect(service.getDiscovery(id)?.operator).toMatchObject({
			label: "retry",
			keep: true,
		})
		expect(snapshot).toHaveBeenCalledTimes(2)
		await vi.waitFor(() => expect(core.snapshotInFlight).toBe(false))
		await expect(
			service.patchDiscovery(id, { label: "saved" }),
		).resolves.toMatchObject({ id })
		expect((await replay(dir)).get(id)?.operator).toMatchObject({
			label: "saved",
			keep: true,
		})
	})

	it.each(["SCANNER_PERSIST_FAILED", "SCANNER_JOURNAL_BACKLOG"])(
		"requests a snapshot after %s",
		async code => {
			const { service, core, receive } = await start(false)
			const id = receive(1)
			const snapshot = vi
				.spyOn(core, "requestSnapshot")
				.mockImplementation(() => undefined)
			vi.spyOn(core.persistence, "append").mockRejectedValueOnce(
				new WaveKitError("failed", code),
			)
			const answer = await service
				.patchDiscovery(id, { keep: true })
				.catch((err: unknown) => err)
			expect(snapshot).toHaveBeenCalledOnce()
			expect(answer).toMatchObject(unknownWrite)
		},
	)
})
