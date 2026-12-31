/**
 * WG11 req 3.5/3.6: ScannerPersistence.writeSnapshotOf through the real snapshot worker (built
 * from the ts entry with esbuild, as the activity worker tests do) and through fake worker ports
 * for crash, hostile message, timeout and overflow paths. The store is the real DiscoveryStore
 * with a switch that corrupts its `snapshotParts` for the validation test.
 */
import {
	appendFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { atomicWriteChunks } from "../../../../src/core/scanner/store/atomic-write.js"
import { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type {
	DiscoveryStoreOptions,
	JournalEntry,
	StoreSnapshot,
} from "../../../../src/core/scanner/store/discovery-store.js"
import { ScannerPersistence } from "../../../../src/core/scanner/store/persistence.js"
import type { SnapshotWorkerOptions } from "../../../../src/core/scanner/store/persistence.js"
import { PreparedRecordingOperationsSchema } from "../../../../src/core/scanner/store/recording-operation.js"
import * as output from "../../../../src/core/scanner/store/snapshot-output.js"
import type { SnapshotParts } from "../../../../src/core/scanner/store/snapshot-output.js"
import type { SnapshotWorkerPort } from "../../../../src/core/scanner/store/snapshot-writer.js"
import {
	defaultSnapshotWorkerFactory,
	SnapshotWriter,
} from "../../../../src/core/scanner/store/snapshot-writer.js"
import type { Logger } from "../../../../src/utils/logger.js"
import type { SnapshotWorkerRequest } from "../../../../src/core/scanner/store/snapshot-protocol.js"
import { createLogger } from "../../../../src/utils/logger.js"
import { counterIds, makeObs } from "../../../mocks/scanner/observations.js"
import {
	applySeededOps,
	mulberry32,
	OPS_T0,
	prepare,
	seededStore,
} from "./snapshot-mirror-ops.js"

const logger = createLogger({ level: "fatal" })

/** The store's own `snapshotParts`, with a switch to corrupt it for the validation test. */
class TestStore extends DiscoveryStore {
	corruptParts = false
	override snapshotParts(): SnapshotParts {
		const parts = super.snapshotParts()
		if (this.corruptParts)
			return {
				...parts,
				recordingOperations: [{ nope: true }],
			} as unknown as SnapshotParts
		return parts
	}
}

function frozenText(
	s: StoreSnapshot,
	lastSeq: number,
	savedAtMs: number,
): string {
	return JSON.stringify({
		version: 1,
		lastSeq,
		savedAt: new Date(savedAtMs).toISOString(),
		discoveries: s.discoveries,
		observations: s.observations,
		corrections: s.corrections,
		recordingOperations: PreparedRecordingOperationsSchema.parse(
			s.recordingOperations ?? [],
		),
		...(s.aliases && s.aliases.length > 0 ? { aliases: s.aliases } : {}),
	})
}

let workerUrl: URL
let buildDir: string

beforeAll(async () => {
	const repository = fileURLToPath(new URL("../../../../", import.meta.url))
	const cache = join(repository, "node_modules", ".cache")
	await mkdir(cache, { recursive: true })
	buildDir = await mkdtemp(join(cache, "wk-snapshot-worker-"))
	const outfile = join(buildDir, "snapshot-worker.js")
	await build({
		absWorkingDir: repository,
		entryPoints: ["src/core/scanner/store/snapshot-worker.ts"],
		bundle: true,
		banner: { js: `(${limitSnapshotStrings.toString()})();` },
		outfile,
		platform: "node",
		format: "esm",
		packages: "external",
		logLevel: "silent",
	})
	workerUrl = pathToFileURL(outfile)
})

afterAll(async () => {
	await rm(buildDir, { recursive: true, force: true })
})

interface Harness {
	dir: string
	store: TestStore
	p: ScannerPersistence
	clock: { now: number }
	rand: () => number
	ops: (n: number) => void
	expected: () => string
	file: () => Promise<string>
	close: () => Promise<void>
}

async function harness(
	worker: SnapshotWorkerOptions,
	opts: {
		appendFile?: (path: string, data: string) => Promise<void>
		canPrune?: () => boolean
		maxJournalBacklogBytes?: number
	} = {},
): Promise<Harness> {
	const dir = await mkdtemp(join(tmpdir(), "wavekit-snapworker-"))
	const clock = { now: OPS_T0 }
	const storeOpts: DiscoveryStoreOptions = {
		maxDiscoveries: 30,
		now: () => clock.now,
		newId: counterIds(),
		rasters: () => [{ spacingHz: 12_500, firstChannelHz: 446_000_000 }],
	}
	const store = new TestStore(storeOpts)
	const p = new ScannerPersistence({
		dir,
		logger,
		now: () => clock.now,
		snapshotWorker: { url: workerUrl, ...worker },
		...opts,
	})
	await p.load()
	let seq = 0
	store.on("mutation", (e: Omit<JournalEntry, "seq">) => {
		seq += 1
		void p.append(e).catch(() => undefined)
	})
	const rand = mulberry32(42)
	let obsBase = 0
	const run = { store, entries: [] as Omit<JournalEntry, "seq">[], clock }
	return {
		dir,
		store,
		p,
		clock,
		rand,
		ops: n => {
			applySeededOps(run, rand, n, { obsBase, channels: 4, ingestShare: 0.8 })
			obsBase += 10_000
		},
		expected: () => frozenText(store.snapshot(), seq, clock.now),
		file: () => readFile(join(dir, "discoveries.json"), "utf8"),
		close: async () => {
			await p.closeSnapshotWorker()
			await rm(dir, { recursive: true, force: true })
		},
	}
}

async function ready(h: Harness) {
	await vi.waitFor(
		() => expect(h.p.snapshotWorkerStatus()?.state).toBe("live"),
		{ timeout: 5000, interval: 10 },
	)
}

describe("snapshot worker (WG11 req 3.5)", () => {
	it("writes the same text as the main path; the first snapshot resets the mirror on the main thread", async () => {
		const h = await harness({})
		try {
			h.ops(40)
			let want = h.expected()
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			expect(await h.file()).toBe(want)
			expect(h.p.snapshotWorkerStatus()?.state).toBe("live")
			const abandoned = output.snapshotTemp(join(h.dir, "discoveries.json"), 1)
			await writeFile(abandoned, "interrupted worker")
			for (let round = 0; round < 3; round++) {
				h.ops(30)
				want = h.expected()
				await h.p.writeSnapshotOf(h.store)
				expect(await h.file()).toBe(want)
			}
			const status = h.p.snapshotWorkerStatus()
			expect(status).toMatchObject({ state: "live", fallbacks: 0, failures: 0 })
			await expect(readFile(abandoned)).rejects.toMatchObject({
				code: "ENOENT",
			})
			expect(status?.lastTextBytes).toBe(Buffer.byteLength(want))
			expect(status?.heapUsedBytes).toBeGreaterThan(0)
			expect(status?.queuedBytes).toBe(0)
		} finally {
			await h.close()
		}
	})

	it.each(["main", "worker"])(
		"discards the %s stage if a new owner saved and pruned a Keep",
		async path => {
			let owned = true
			const h = await harness(
				{ enabled: path === "worker" },
				{ canPrune: () => owned },
			)
			const staged = Promise.withResolvers<void>()
			const resume = Promise.withResolvers<void>()
			const publish = output.publishSnapshot
			const spy = vi.spyOn(output, "publishSnapshot")
			try {
				h.ops(3)
				await h.p.writeSnapshotOf(h.store)
				if (path === "worker") await ready(h)
				spy.mockImplementationOnce(async (...args) => {
					staged.resolve()
					await resume.promise
					return publish(...args)
				})
				const stale = h.p.writeSnapshotOf(h.store)
				await staged.promise
				expect(h.p.mainSnapshotBuild().count).toBe(path === "worker" ? 1 : 2)
				owned = false
				const opts = { dir: h.dir, logger, now: () => h.clock.now }
				const fresh = new ScannerPersistence(opts)
				const loaded = await fresh.load()
				const run = seededStore()
				await run.store.restoreInSlices(loaded)
				const id = run.store.snapshot().discoveries[0]!.id
				run.store.setOperator(id, { keep: true, label: "new owner" })
				const seq = await fresh.append(run.entries.at(-1)!)
				await fresh.writeSnapshot(run.store.snapshot())
				expect(
					(await fresh.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })).deleted
						.length,
				).toBeGreaterThan(0)
				const saved = await h.file()
				resume.resolve()
				await expect(stale).rejects.toMatchObject({
					code: "SCANNER_PERSIST_FAILED",
				})
				expect(await h.file()).toBe(saved)
				expect((await readdir(h.dir)).filter(n => n.endsWith(".tmp"))).toEqual(
					[],
				)
				const reopened = await new ScannerPersistence(opts).load()
				expect(reopened.lastSeq).toBe(seq)
				expect(
					reopened.discoveries.find(d => d.id === id)?.operator,
				).toMatchObject({ keep: true, label: "new owner" })
			} finally {
				resume.resolve()
				spy.mockRestore()
				await h.close()
			}
		},
		20000,
	)
	it("pins the committed inode and buffers edits, removals and refused lines from capture", async () => {
		let release = () => {}
		const h = await harness(
			{
				factory: opts => {
					const port = defaultSnapshotWorkerFactory(opts)
					const held: SnapshotWorkerRequest[] = []
					let stalled = true
					release = () => {
						stalled = false
						for (const m of held) port.postMessage(m)
					}
					return {
						...port,
						postMessage: m => {
							if (stalled) held.push(m)
							else port.postMessage(m)
						},
					}
				},
			},
			{ maxJournalBacklogBytes: 1 },
		)
		try {
			h.ops(18)
			const first = h.p.writeSnapshotOf(h.store)
			h.ops(10)
			await first
			const file = join(h.dir, "discoveries.json")
			const other = JSON.parse(await h.file()) as StoreSnapshot
			other.discoveries[0]!.operator = { notes: "wrong inode" }
			await writeFile(file + ".other", JSON.stringify(other))
			await rename(file + ".other", file)
			h.ops(14)
			expect(h.p.snapshotWorkerStatus()?.state).toBe("stale")
			expect(h.p.backlog().refusedLines).toBeGreaterThan(0)
			release()
			await ready(h)
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(h.expected())
			expect(h.p.snapshotWorkerStatus()).toMatchObject({
				fallbacks: 0,
				failures: 0,
				queuedBytes: 0,
			})
			expect(h.p.mainSnapshotBuild().count).toBe(1)
		} finally {
			await h.close()
		}
	})

	it("drops superseded and overflowing reset queues and never accepts a wrong sequence", async () => {
		const h = await harness({})
		const writer = new SnapshotWriter({
			logger,
			now: () => OPS_T0,
			url: workerUrl,
			maxQueuedBytes: 1024,
		})
		try {
			h.ops(10)
			const file = join(h.dir, "discoveries.json")
			const counts = h.store.recordCounts()
			const text = h.expected()
			await writeFile(file, text)
			const first = writer.beginReset(0, counts)!
			writer.remove({ discoveries: ["old"], observations: [] })
			const second = writer.beginReset(0, counts)!
			await first(file, text.length)
			expect(writer.status().queuedBytes).toBe(0)
			writer.feed("x".repeat(1024))
			await second(file, text.length)
			expect(writer.status()).toMatchObject({
				state: "stale",
				overflows: 1,
				queuedBytes: 0,
			})
			const wrong = writer.beginReset(0, counts)!
			writer.remove({ discoveries: [], observations: [] })
			await wrong(file, text.length)
			await vi.waitFor(() => expect(writer.status().queuedBytes).toBe(0), {
				timeout: 5000,
			})
			expect(writer.live()).toBe(false)
		} finally {
			await writer.close()
			await h.close()
		}
	})

	it("a diverged mirror fails that snapshot to the main path once and resets the mirror", async () => {
		const h = await harness({})
		try {
			h.ops(40)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.ops(10)
			const victim = h.store.snapshot().discoveries[0]
			if (victim === undefined) throw new Error("fixture")
			// A removal the store did not make: the mirror loses a record the counts still hold.
			h.store.emit("mirror-removal", {
				discoveries: [victim.id],
				observations: [],
			})
			let want = h.expected()
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(want)
			expect(h.p.snapshotWorkerStatus()).toMatchObject({
				fallbacks: 1,
				divergences: 1,
			})
			await ready(h)
			h.ops(20)
			want = h.expected()
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(want)
			expect(h.p.snapshotWorkerStatus()).toMatchObject({
				fallbacks: 1,
				state: "live",
			})
		} finally {
			await h.close()
		}
	})

	it("keeps one outstanding snapshot behind a stalled journal: newer requests supersede queued ones", async () => {
		let release!: () => void
		const gate = new Promise<void>(resolve => {
			release = resolve
		})
		let calls = 0
		const h = await harness(
			{},
			{
				appendFile: async (path, data) => {
					calls += 1
					if (calls === 2) await gate
					await appendFile(path, data)
				},
			},
		)
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store) // main path, mirror reset
			await ready(h)
			h.ops(5)
			while (calls < 2) await new Promise<void>(r => setImmediate(r))
			const pending: Promise<void>[] = []
			for (let i = 0; i < 5; i++) {
				h.ops(3)
				pending.push(h.p.writeSnapshotOf(h.store))
				expect(h.p.backlog().snapshots).toBeLessThanOrEqual(1)
				expect(h.p.backlog().snapshotBytes).toBe(0)
			}
			const want = h.expected()
			release()
			await Promise.all(pending)
			expect(await h.file()).toBe(want)
			expect(h.p.backlog().snapshots).toBe(0)
			expect(h.p.snapshotWorkerStatus()?.fallbacks).toBe(0)
		} finally {
			release()
			await h.close()
		}
	})

	it("a worker snapshot covering a journal hole accepts appends again", async () => {
		let release!: () => void
		const gate = new Promise<void>(resolve => {
			release = resolve
		})
		let calls = 0
		const h = await harness(
			{},
			{
				maxJournalBacklogBytes: 4096,
				appendFile: async (path, data) => {
					calls += 1
					if (calls === 1) await gate
					await appendFile(path, data)
				},
			},
		)
		try {
			h.ops(1)
			const first = h.p.writeSnapshotOf(h.store) // main path; resets the mirror
			h.ops(60) // stalled: lines past 4 KiB are refused (a hole)
			expect(h.p.backlog().refusedLines).toBeGreaterThan(0)
			const want = h.expected()
			const covering = h.p.writeSnapshotOf(h.store)
			release()
			await first
			await covering
			expect(await h.file()).toBe(want)
			expect(h.p.backlog().refusedLines).toBe(0)
			expect(h.p.snapshotWorkerStatus()?.fallbacks).toBe(0)
			const seq = await h.p.append({
				at: new Date(OPS_T0).toISOString(),
				op: "observation",
				payload: { discoveries: [], observations: [], deleted: [] },
			})
			expect(seq).toBeGreaterThan(0)
		} finally {
			release()
			await h.close()
		}
	})
})

/** A port around the real worker whose behaviour a test can corrupt. */
function wrapped(
	mode: {
		crashOnCommit?: boolean
		garbage?: boolean
		silentCommit?: boolean
		events?: string[]
		hangTerminate?: boolean
	},
	made: { count: number },
) {
	return ({
		url,
		heapMb,
	}: {
		url: URL
		heapMb: number
	}): SnapshotWorkerPort => {
		made.count += 1
		const inner = defaultSnapshotWorkerFactory({ url, heapMb })
		let onMessage: (v: unknown) => void = () => undefined
		let onExit: (code: number) => void = () => undefined
		return {
			postMessage: (m: SnapshotWorkerRequest) => {
				if (m.type === "commit") {
					if (mode.crashOnCommit === true) {
						setImmediate(() => onExit(1))
						return
					}
					if (mode.garbage === true) {
						setImmediate(() => onMessage({ type: "written", id: "x" }))
						return
					}
					if (mode.silentCommit === true) return
				}
				inner.postMessage(m)
			},
			onMessage: l => {
				onMessage = l
				inner.onMessage(l)
			},
			onError: l => inner.onError(l),
			onExit: l => {
				onExit = l
				inner.onExit(l)
			},
			terminate: async () => {
				if (mode.hangTerminate === true) {
					void inner.terminate()
					return new Promise<never>(() => undefined)
				}
				const out = await inner.terminate()
				if (mode.events !== undefined) {
					await new Promise(resolve => setTimeout(resolve, 20))
					mode.events.push("terminated")
				}
				return out
			},
		}
	}
}

describe("snapshot worker failures (WG11 req 3.5)", () => {
	it("a crash writes that snapshot on the main thread, restarts once, then stays on the main thread", async () => {
		const made = { count: 0 }
		const h = await harness({ factory: wrapped({ crashOnCommit: true }, made) })
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store) // main path, worker 1 started
			await ready(h)
			for (let i = 0; i < 4; i++) {
				if (i === 1) await ready(h)
				h.ops(10)
				const want = h.expected()
				await h.p.writeSnapshotOf(h.store)
				expect(await h.file()).toBe(want)
			}
			expect(made.count).toBe(2)
			expect(h.p.snapshotWorkerStatus()).toMatchObject({
				state: "disabled",
				failures: 2,
			})
		} finally {
			await h.close()
		}
	})

	it("a hostile worker message fails over without losing the snapshot", async () => {
		const made = { count: 0 }
		const h = await harness({ factory: wrapped({ garbage: true }, made) })
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.ops(10)
			const want = h.expected()
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(want)
			expect(h.p.snapshotWorkerStatus()?.failures).toBe(1)
		} finally {
			await h.close()
		}
	})

	it("a commit that never answers times out to the main path", async () => {
		const made = { count: 0 }
		const h = await harness({
			factory: wrapped({ silentCommit: true }, made),
			commitTimeoutMs: 50,
		})
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.ops(10)
			const want = h.expected()
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(want)
			expect(h.p.snapshotWorkerStatus()?.failures).toBe(1)
		} finally {
			await h.close()
		}
	})

	it("a timed-out worker is gone before the main path writes that snapshot", async () => {
		const made = { count: 0 }
		const events: string[] = []
		const h = await harness({
			factory: wrapped({ silentCommit: true, events }, made),
			commitTimeoutMs: 50,
		})
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.ops(10)
			const want = h.expected()
			const done = h.p.writeSnapshotOf(h.store).then(() => {
				events.push("written")
			})
			await done
			expect(events).toEqual(["terminated", "written"])
			expect(await h.file()).toBe(want)
		} finally {
			await h.close()
		}
	})

	it("a worker that never exits is abandoned after the terminate wait; the snapshot still lands", async () => {
		const made = { count: 0 }
		const h = await harness({
			factory: wrapped({ silentCommit: true, hangTerminate: true }, made),
			commitTimeoutMs: 50,
			terminateWaitMs: 50,
		})
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.ops(10)
			const want = h.expected()
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(want)
			expect(h.p.snapshotWorkerStatus()?.state).toBe("disabled")
			expect(made.count).toBe(1)
		} finally {
			await h.close()
		}
	})

	it("past the message bound the mirror goes stale instead of queueing; the next snapshot resets it", async () => {
		const h = await harness({ maxQueuedBytes: 2048 })
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.ops(40) // far more than 2 KiB of lines before the worker can acknowledge them
			expect(h.p.snapshotWorkerStatus()?.queuedBytes ?? 0).toBeLessThanOrEqual(
				2048,
			)
			const want = h.expected()
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(want)
			expect(h.p.snapshotWorkerStatus()?.overflows).toBeGreaterThan(0)
		} finally {
			await h.close()
		}
	})

	it("rejects an invalid prepared recording snapshot as writeSnapshot does", async () => {
		const h = await harness({})
		try {
			h.ops(5)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.store.corruptParts = true
			await expect(h.p.writeSnapshotOf(h.store)).rejects.toMatchObject({
				code: "SCANNER_JOURNAL_INVALID",
			})
			expect(h.p.snapshotWorkerStatus()?.fallbacks).toBe(0)
		} finally {
			await h.close()
		}
	})
})

/**
 * A real worker whose commit is held back and whose terminate never completes (and does not stop
 * it): after the writer abandons it, `release()` forwards the held commit, so the worker writes
 * its older capture late. Resolves once the worker answered that commit.
 */
function lateWorker(made: { count: number }) {
	const late: {
		release: () => Promise<void>
		inner: SnapshotWorkerPort | null
	} = {
		release: () => Promise.resolve(),
		inner: null,
	}
	const factory = ({
		url,
		heapMb,
	}: {
		url: URL
		heapMb: number
	}): SnapshotWorkerPort => {
		made.count += 1
		const inner = defaultSnapshotWorkerFactory({ url, heapMb })
		late.inner = inner
		let answered: (() => void) | null = null
		inner.onMessage(v => {
			const t = (v as { type?: unknown }).type
			if (t === "written" || t === "failed") answered?.()
		})
		return {
			postMessage: (m: SnapshotWorkerRequest) => {
				if (m.type === "commit") {
					late.release = () =>
						new Promise<void>(resolve => {
							answered = resolve
							inner.postMessage(m)
						})
					return
				}
				inner.postMessage(m)
			},
			onMessage: l => inner.onMessage(l),
			onError: l => inner.onError(l),
			onExit: l => inner.onExit(l),
			terminate: () => new Promise<never>(() => undefined),
		}
	}
	return { late, factory }
}

describe("abandoned snapshot worker (WG11 req 3.5, review m3)", () => {
	it("a worker abandoned after the terminate wait cannot publish its older snapshot over the fallback", async () => {
		const made = { count: 0 }
		const { late, factory } = lateWorker(made)
		const h = await harness({
			factory,
			commitTimeoutMs: 50,
			terminateWaitMs: 50,
		})
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store) // main path; worker started and reset
			await ready(h)
			h.ops(10)
			await h.p.writeSnapshotOf(h.store) // worker capture held, commit times out, abandoned
			expect(h.p.snapshotWorkerStatus()?.state).toBe("disabled")
			h.ops(10)
			const want = h.expected()
			await h.p.writeSnapshotOf(h.store) // main thread, newer state
			expect(await h.file()).toBe(want)
			await late.release() // the abandoned worker now writes its older capture
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(await h.file()).toBe(want)
			const tmps = async () =>
				(await readdir(h.dir)).filter(f => f.endsWith(".tmp"))
			// the late tmp is swept by the next main-thread snapshot, though the worker never exits
			h.ops(5)
			const next = h.expected()
			await h.p.writeSnapshotOf(h.store)
			expect(await h.file()).toBe(next)
			expect(await tmps()).toEqual([])
		} finally {
			await late.inner?.terminate()
			await h.close()
		}
	})
})

describe("abandoned snapshot worker tmp sweep at close (WG11 review)", () => {
	it("close removes a tmp file the abandoned worker wrote late", async () => {
		const made = { count: 0 }
		const { late, factory } = lateWorker(made)
		const h = await harness({
			factory,
			commitTimeoutMs: 50,
			terminateWaitMs: 50,
		})
		try {
			h.ops(20)
			await h.p.writeSnapshotOf(h.store)
			await ready(h)
			h.ops(10)
			await h.p.writeSnapshotOf(h.store) // abandoned
			expect(h.p.snapshotWorkerStatus()?.state).toBe("disabled")
			await late.release() // late write after the fallback's cleanup
			await new Promise(resolve => setTimeout(resolve, 20))
			await h.p.closeSnapshotWorker()
			const leftovers = (await readdir(h.dir)).filter(f => f.endsWith(".tmp"))
			expect(leftovers).toEqual([])
		} finally {
			await late.inner?.terminate()
			await h.close()
		}
	})
})

describe("snapshot worker fallback warnings (WG11 req 3.5)", () => {
	it("warns at most once an hour, counting the suppressed ones", () => {
		const warn = vi.fn()
		const clock = { now: OPS_T0 }
		const writer = new SnapshotWriter({
			logger: { warn } as unknown as Logger,
			now: () => clock.now,
			factory: () => {
				throw new Error("unused")
			},
		})
		writer.noteFallback("diverged")
		clock.now += 60_000
		writer.noteFallback("worker-failed")
		writer.noteFallback("diverged")
		expect(warn).toHaveBeenCalledTimes(1)
		clock.now += 3_600_000
		writer.noteFallback("diverged")
		expect(warn).toHaveBeenCalledTimes(2)
		expect(warn.mock.calls[1]?.[0]).toMatchObject({
			fallbacks: 4,
			suppressed: 2,
		})
		expect(writer.status()).toMatchObject({ fallbacks: 4, divergences: 3 })
	})
})

describe("worker temporary file (WG11 req 3.5)", () => {
	it("a tagged write never touches the main thread's <file>.<pid>.tmp", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wk-sc-tmp-"))
		try {
			const file = join(dir, "snapshot.json")
			const mainTmp = `${file}.${process.pid}.tmp`
			await writeFile(mainTmp, "main in progress")
			const bytes = await atomicWriteChunks(file, ["a", "bc"], "worker-7")
			expect(bytes).toBe(3)
			expect(await readFile(file, "utf8")).toBe("abc")
			expect(await readFile(mainTmp, "utf8")).toBe("main in progress")
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})

// Force the JSON limit below the size of one large store in both isolates.
// Individual rows and output batches still fit; whole-body reads, resets and writes fail.
function limitSnapshotStrings() {
	const parse = JSON.parse
	const stringify = JSON.stringify
	const check = (s: string) => {
		if (s?.length > 160 * 1024) throw new RangeError("test string ceiling")
		return s
	}
	JSON.parse = (text, reviver) => parse(check(text), reviver)
	JSON.stringify = ((...args: Parameters<typeof stringify>) =>
		check(stringify(...args))) as typeof stringify
	return () => {
		JSON.parse = parse
		JSON.stringify = stringify
	}
}

it("crosses the string ceiling live, prunes, restarts, covers a crash and saves on shutdown", async () => {
	const dir = await mkdtemp(join(tmpdir(), "scanner-crossing-"))
	const opts = { dir, logger, now: () => OPS_T0 }
	const first = new ScannerPersistence({
		...opts,
		snapshotWorker: { url: workerUrl },
	})
	const second = new ScannerPersistence({
		...opts,
		snapshotWorker: {
			url: workerUrl,
			factory: wrapped({ crashOnCommit: true }, { count: 0 }),
		},
	})
	const restoreJSON = limitSnapshotStrings()
	try {
		const { store } = seededStore()
		const add = (i: number) =>
			store.ingest(
				makeObs({
					id: "o" + i,
					centreHz: 446000000 + (i % 8) * 12500,
					startedAt: OPS_T0 + i * 3000,
					cls: "analog-fm",
					hypotheses: [["analog-fm", 0.9]],
				}),
			)
		add(0)
		const base = store.snapshot()
		const id = base.discoveries[0]!.id
		base.discoveries[0]!.operator = { keep: true, notes: "saved 🌊" }
		base.observations[0]!.recordingIds = ["d_old~held.wav"]
		base.observations[0]!.recording = "linked"
		base.aliases = [{ id, aliases: ["d_old"] }]
		base.heldRecordings = [
			{ id: "d_old~held.wav", ownerId: id, observationId: "o0" },
		]
		base.heldOverflow = { folders: ["d_other"], all: false }
		base.corrections = [{ sourceId: "src-2", hz: 123 }]
		store.restore(base)
		prepare(store, id, mulberry32(42))
		await first.load()
		await first.writeSnapshotOf(store)
		await vi.waitFor(
			() => expect(first.snapshotCadence().onWorker).toBe(true),
			{ timeout: 5000 },
		)
		const writes: Promise<number>[] = []
		store.on("mutation", (e: Omit<JournalEntry, "seq">) =>
			writes.push(first.append(e)),
		)
		for (let i = 1; i <= 450; i++) add(i)
		const seqs = await Promise.all(writes)
		expect(seqs).toEqual(Array.from({ length: 450 }, (_, i) => i + 1))
		await first.writeSnapshotOf(store)
		expect(first.mainSnapshotBuild().count).toBe(1)
		expect(first.snapshotCadence().snapshotBytes).toBeGreaterThan(160 * 1024)
		expect(
			(await first.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })).deleted.length,
		).toBeGreaterThan(0)
		await first.closeSnapshotWorker()
		const before = store.snapshot()
		expect(before.recordingOperations).toHaveLength(1)
		expect(before.heldRecordings).toHaveLength(1)
		expect(before.aliases).toHaveLength(1)
		expect(before.heldOverflow).toBeDefined()
		const loaded = await second.load()
		expect(loaded.lastSeq).toBe(450)
		expect(loaded.entries).toEqual([])
		const next = seededStore().store
		await next.restoreInSlices(loaded)
		expect(next.snapshot()).toStrictEqual(before)
		const edits: Promise<number>[] = []
		next.on("mutation", (e: Omit<JournalEntry, "seq">) =>
			edits.push(second.append(e)),
		)
		next.setOperator(id, { label: "after restart" })
		await second.writeSnapshotOf(next)
		await vi.waitFor(
			() => expect(second.snapshotCadence().onWorker).toBe(true),
			{ timeout: 5000 },
		)
		next.setOperator(id, { notes: "before crash" })
		const crashed = second.writeSnapshotOf(next)
		next.setOperator(id, { label: "during fallback" })
		await crashed
		expect(second.snapshotWorkerStatus()?.failures).toBe(1)
		expect(await Promise.all(edits)).toEqual([451, 452, 453])
		// Check the fallback itself before shutdown can replace it.
		const fallback = await new ScannerPersistence(opts).readOnlyDiscoveries()
		expect(fallback?.snapshot.lastSeq).toBe(453)
		expect(fallback?.entries).toEqual([])
		const restored = seededStore().store
		await restored.restoreInSlices(fallback!.snapshot)
		expect(restored.snapshot()).toStrictEqual(next.snapshot())
		await second.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })
		await second.writeSnapshotOf(next)
		await second.closeSnapshotWorker()
		const last = new ScannerPersistence(opts)
		const reopened = await last.load()
		expect(reopened.lastSeq).toBe(453)
		expect(reopened.entries).toEqual([])
		const final = seededStore().store
		await final.restoreInSlices(reopened)
		expect(final.snapshot()).toStrictEqual(next.snapshot())
		// The separate direct caller must also work above the limit.
		const shutdownBytes = await readFile(join(dir, "discoveries.json"))
		await last.writeSnapshot(next.snapshot())
		expect(
			(await readFile(join(dir, "discoveries.json"))).equals(shutdownBytes),
		).toBe(true)
		expect(final.get(id)?.operator).toMatchObject({
			keep: true,
			label: "during fallback",
			notes: "before crash",
		})
	} finally {
		restoreJSON()
		await first.closeSnapshotWorker()
		await second.closeSnapshotWorker()
		await rm(dir, { recursive: true, force: true })
	}
}, 30000)
