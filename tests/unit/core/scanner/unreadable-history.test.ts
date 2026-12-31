import type * as Streams from "node:fs"
import type * as FS from "node:fs/promises"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import type { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type { ScannerPersistence } from "../../../../src/core/scanner/store/persistence.js"
import { CURRENT_SCANNER_STATE_FORMAT } from "../../../../src/core/state-backup.js"
import { makeObs } from "../../../mocks/scanner/observations.js"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

const fault = vi.hoisted(() => ({ kind: "", reads: 0, stalled: false }))
vi.mock("node:fs", async original => {
	const fs = await original<typeof Streams>()
	return {
		...fs,
		createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
			const path = String(args[0])
			if (
				basename(path) !== "discoveries.json" ||
				!fault.kind.endsWith("snapshot")
			)
				return fs.createReadStream(...args)
			return {
				async *[Symbol.asyncIterator]() {
					if (fault.kind === "snapshot")
						throw Object.assign(new Error("storage failure"), { code: "EIO" })
					if (fault.kind === "short snapshot") {
						yield Buffer.from("{")
						return
					}
					const text = fs.readFileSync(path)
					vi.advanceTimersByTime(3000)
					yield text.slice(0, 20)
					vi.advanceTimersByTime(3000)
					yield text.slice(20)
				},
			}
		},
	}
})
vi.mock("node:fs/promises", async original => {
	const fs = await original<typeof FS>()
	const fail = (code: string) =>
		Object.assign(new Error("storage failure"), { code })
	return {
		...fs,
		readdir: (...args: Parameters<typeof fs.readdir>) => {
			if (fault.kind === "stalled" && basename(String(args[0])) === "journal") {
				fault.stalled = true
				return new Promise(() => {})
			}
			if (fault.kind === "listing" && basename(String(args[0])) === "journal")
				return Promise.reject(fail("EACCES"))
			return fs.readdir(...args)
		},
		open: async (...args: Parameters<typeof fs.open>) => {
			const name = basename(String(args[0]))
			if (name === "settings.json" && fault.kind === "slow settings")
				vi.advanceTimersByTime(6000)
			if (name === "discoveries.json" && fault.kind === "prefix")
				throw fail("EACCES")
			if (
				name === "discoveries.json" &&
				fault.kind === "slow prefix snapshot"
			) {
				const handle = await fs.open(...args)
				const read = handle.read.bind(handle)
				vi.spyOn(handle, "read").mockImplementation(async (...args) => {
					const result = await read(...args)
					vi.advanceTimersByTime(3000)
					return result
				})
				return handle
			}
			if (!name.endsWith(".jsonl")) return fs.open(...args)
			if (name.endsWith("20000101.jsonl")) return fs.open(...args)
			if (fault.kind === "part") throw fail("EACCES")
			const handle = await fs.open(...args)
			const read = handle.read.bind(handle)
			vi.spyOn(handle, "read").mockImplementation(async (...args) => {
				fault.reads++
				return read(...args)
			})
			if (fault.kind === "length")
				vi.spyOn(handle, "stat").mockRejectedValue(fail("EIO"))
			if (fault.kind === "read")
				vi.spyOn(handle, "read").mockRejectedValue(fail("EIO"))
			if (fault.kind === "short part")
				vi.spyOn(handle, "read").mockResolvedValue({
					bytesRead: 0,
					buffer: Buffer.alloc(0),
				})
			return handle
		},
	}
})
afterEach(() => {
	fault.kind = ""
	vi.useRealTimers()
	vi.restoreAllMocks()
})

async function tree(dir: string) {
	const entries: Record<string, unknown> = {}
	for (const name of (await readdir(dir, { recursive: true })).sort()) {
		const path = join(dir, name)
		const info = await stat(path)
		entries[name] = [
			info.mtimeMs,
			info.isDirectory() ? "dir" : await readFile(path, "base64"),
		]
	}
	return entries
}

async function seed() {
	const { service, dir } = serviceHarness({
		patch: s => {
			s.enabled = false
		},
	})
	await service.start()
	const { store, persistence } = service as unknown as {
		store: DiscoveryStore
		persistence: ScannerPersistence
	}
	const id = store.ingest(
		makeObs({ id: "old", centreHz: 446_000_000, startedAt: Date.now() }),
	).discoveryId!
	await persistence.writeSnapshotOf(store)
	const path = join(dir, "discoveries.json")
	const snapshot = await readFile(path)
	await service.patchDiscovery(id, { keep: true })
	await service.stop()
	// Crash before the snapshot covers Keep. Only the journal can restore it.
	await writeFile(path, snapshot)
	const journal = join(dir, "journal")
	const part = join(journal, (await readdir(journal))[0]!)
	const last = JSON.parse(
		(await readFile(part, "utf8")).trim().split("\n").at(-1)!,
	) as { seq: number }
	const probe = join(dir, "recordings", "dv", "probe-leftover")
	await mkdir(probe, { recursive: true })
	await writeFile(join(probe, "audio.wav"), "synthetic")
	return { dir, id, seq: last.seq, part }
}

it.each([
	"listing",
	"part",
	"read",
	"length",
	"short part",
	"snapshot",
	"short snapshot",
	"corrupt final row",
	"prefix",
])(
	"opens read-only through shutdown twice on %s failure, then resumes at the next number",
	async kind => {
		const { dir, id, seq } = await seed()
		const path = join(dir, "discoveries.json")
		const snapshot = await readFile(path, "utf8")
		if (kind === "corrupt final row") {
			const data = JSON.parse(snapshot) as { observations: unknown[] }
			data.observations.push({ id: "broken" })
			await writeFile(path, JSON.stringify(data))
		}
		// Even a needed backup and a torn earlier part must wait until all history is readable.
		const earlier = join(dir, "journal", "observations-20000101.jsonl")
		await writeFile(earlier, "{")
		await writeFile(
			join(dir, "state-format.json"),
			JSON.stringify({ ...CURRENT_SCANNER_STATE_FORMAT, revision: 0 }),
		)
		const before = await tree(dir)
		for (const enabled of [false, true]) {
			fault.kind = kind
			const { service } = serviceHarness({
				dir,
				patch: s => {
					s.enabled = enabled
				},
			})
			await service.start()
			try {
				expect(service.status().stateIssue).toBe("state-unreadable")
				await expect(
					service.patchDiscovery(id, { keep: false }),
				).rejects.toMatchObject({ statusCode: 503 })
				await expect(service.deleteDiscovery(id)).rejects.toMatchObject({
					statusCode: 503,
				})
				await service.spectrum.acquire("rtl", "ws:display")
				await service.spectrum.release("rtl", "ws:display")
			} finally {
				await service.stop()
				fault.kind = ""
			}
			expect(await tree(dir)).toEqual(before)
		}
		if (kind === "corrupt final row") await writeFile(path, snapshot)
		fault.reads = 0
		const { service } = serviceHarness({
			dir,
			patch: s => {
				s.enabled = false
			},
		})
		await service.start()
		try {
			expect(service.status().stateIssue).toBeUndefined()
			expect(fault.reads).toBe(1)
			expect(service.getDiscovery(id)?.operator?.keep).toBe(true)
			await service.patchDiscovery(id, { label: "next" })
		} finally {
			await service.stop()
		}
		expect(await readFile(earlier, "utf8")).toBe("")
		expect(
			JSON.parse(await readFile(join(dir, "discoveries.json"), "utf8")).lastSeq,
		).toBe(seq + 1)
	},
	20000,
)

it("does not hold shutdown for a stalled history read", async () => {
	const { dir } = await seed()
	const before = await tree(dir)
	fault.kind = "stalled"
	const { service } = serviceHarness({ dir })
	const started = service.start()
	await vi.waitFor(() => expect(fault.stalled).toBe(true), { timeout: 3000 })
	await Promise.all([service.stop(), started])
	fault.kind = ""
	expect(await tree(dir)).toEqual(before)
}, 4000)

it.each(["slow snapshot", "slow settings", "slow prefix snapshot"])(
	"stays writable during %s progress beyond five seconds",
	async kind => {
		const { dir, id } = await seed()
		if (kind === "slow prefix snapshot") {
			// A different key order forces a full read after the 4 KiB version probe.
			const file = join(dir, "discoveries.json")
			const { version, ...data } = JSON.parse(
				await readFile(file, "utf8"),
			) as Record<string, unknown>
			await writeFile(file, JSON.stringify({ ...data, version }).padEnd(8192))
		}
		const { service } = serviceHarness({
			dir,
			patch: s => {
				s.enabled = false
			},
		})
		fault.kind = kind
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		try {
			await service.start()
			expect(service.status().stateIssue).toBeUndefined()
			expect(service.getDiscovery(id)?.operator?.keep).toBe(true)
			await service.patchDiscovery(id, { label: "next" })
		} finally {
			vi.useRealTimers()
			await service.stop()
		}
	},
)

it.each([false, true])(
	"bounds a stalled history read to five seconds even with a newer marker (%s)",
	async newer => {
		const { dir } = await seed()
		if (newer)
			await writeFile(
				join(dir, "state-format.json"),
				JSON.stringify({
					...CURRENT_SCANNER_STATE_FORMAT,
					revision: CURRENT_SCANNER_STATE_FORMAT.revision + 1,
				}),
			)
		const before = await tree(dir)
		const { service } = serviceHarness({ dir })
		fault.kind = "stalled"
		fault.stalled = false
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		try {
			const started = service.start()
			await vi.waitFor(() => expect(fault.stalled).toBe(true), {
				timeout: 3000,
			})
			vi.advanceTimersByTime(5000)
			await started
			expect(service.status().stateIssue).toBe(
				newer ? "state-too-new" : "state-unreadable",
			)
		} finally {
			vi.useRealTimers()
			await service.stop()
			fault.kind = ""
		}
		expect(await tree(dir)).toEqual(before)
	},
)
