import { randomUUID } from "node:crypto"
import {
	mkdir,
	rm,
	readFile,
	readdir,
	utimes,
	writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import type * as FS from "node:fs/promises"
import type { StateBackupOutcome } from "../../../../src/core/state-backup.js"
import {
	MAX_RECOVERY_OPERATIONS,
	MAX_STORED_OPERATIONS,
} from "../../../../src/core/scanner/store/recording-operation.js"
const failure = vi.hoisted(() => ({ file: "", marker: false, low: false }))
vi.mock("node:fs/promises", async original => {
	const fs = await original<typeof FS>()
	return {
		...fs,
		copyFile: async (...args: Parameters<typeof fs.copyFile>) => {
			if (args[1] === failure.file)
				throw Object.assign(new Error("synthetic full disk"), {
					code: "ENOSPC",
				})
			return fs.copyFile(...args)
		},
		statfs: async (path: string, opts?: Parameters<typeof fs.statfs>[1]) =>
			failure.low && !opts ? { bavail: 1, bsize: 4096 } : fs.statfs(path, opts),
		rename: async (
			from: Parameters<typeof fs.rename>[0],
			to: Parameters<typeof fs.rename>[1],
		) => {
			if (failure.marker && String(to).endsWith("state-format.json"))
				throw Object.assign(new Error("synthetic marker failure"), {
					code: "EIO",
				})
			await fs.rename(from, to)
		},
		rm: async (...args: Parameters<typeof fs.rm>) => {
			if (
				args[0] === failure.file &&
				(await fs.stat(failure.file).catch(() => null))
			)
				throw Object.assign(new Error("synthetic busy directory"), {
					code: "EBUSY",
				})
			return fs.rm(...args)
		},
		unlink: async (path: Parameters<typeof fs.unlink>[0]) => {
			if (path === failure.file)
				throw Object.assign(new Error("synthetic busy file"), { code: "EBUSY" })
			await fs.unlink(path)
		},
	}
})
import type { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type { EvidenceStore } from "../../../../src/core/scanner/store/evidence-store.js"
import type { ScannerPersistence } from "../../../../src/core/scanner/store/persistence.js"
import { makeObs } from "../../../mocks/scanner/observations.js"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

const now = Date.now()
async function start(dir?: string) {
	const h = serviceHarness({
		...(dir ? { dir } : {}),
		now: () => now,
		patch: s => {
			s.enabled = false
			s.storage.maxAgeDays = 1
			s.storage.discoveryMaxAgeDays = 365
			s.storage.maxRecordingsMb = 4
		},
	})
	const core = h.service as unknown as {
		store: DiscoveryStore
		evidence: EvidenceStore
		persistence: ScannerPersistence
		maintenance(): Promise<void>
	}
	Object.assign(core.evidence, { statfs: async () => ({ freeBytes: 1e12 }) })
	await h.service.start()
	return { ...h, core }
}
async function record(
	core: Awaited<ReturnType<typeof start>>["core"],
	id: string,
) {
	// Stand in for a live receiver binding. The actual store, writer and recovery authority run.
	const analog = core.evidence as unknown as {
		analog: { context: { adapter: { bindingLive: () => boolean } } }
	}
	analog.analog.context.adapter.bindingLive = () => true
	const op = core.evidence.beginAnalog({
		discoveryId: id,
		observationId: "old",
		binding: {
			sourceId: "src-1",
			engineInstanceId: randomUUID(),
			stream: 1,
			epoch: 1,
			channelId: "opaque",
			channelGeneration: 1,
			inputFormat: "cf32",
			inputSampleRateHz: 48000,
			groupDelayInputSamples: null,
			targetHz: 446000000,
			captureCentreHz: null,
			tuningTrust: "commanded",
		},
	})
	await op.ready
	await op.push(new Int16Array([1, -2, 3, -4]))
	expect((await op.finish()).outcome).toBe("finalized")
}

async function seed(withAnalog = false) {
	const { service, dir, core } = await start()
	const id = core.store.ingest(
		makeObs({ id: "old", centreHz: 446_000_000, startedAt: now }),
	).discoveryId!
	if (withAnalog) await record(core, id)
	await core.persistence.writeSnapshotOf(core.store)
	const snapshot = join(dir, "discoveries.json")
	const base = await readFile(snapshot)
	await service.patchDiscovery(id, { keep: true })
	await service.stop()
	await writeFile(snapshot, base)
	const journal = join(dir, "journal")
	const part = join(journal, (await readdir(journal))[0]!)
	const good = await readFile(part, "utf8")
	const bad = good.replace('"keep":true', '"keep":trXe')
	expect(bad).not.toBe(good)
	await writeFile(part, bad)
	const folder = join(dir, "recordings", "dv", id)
	await mkdir(folder, { recursive: true })
	const file = join(folder, "old.wav")
	await writeFile(file, "synthetic")
	await utimes(file, 1, 1)
	return { dir, id, file, snapshot, base, part, good, bad }
}

it("protects a damaged Keep through retention, removal, compaction and restart", async () => {
	const { dir, file, id, part, bad } = await seed()
	let generation
	for (let run = 0; run < 2; run++) {
		const { core, service } = await start(dir)
		try {
			await core.maintenance()
			expect(await readFile(file, "utf8")).toBe("synthetic")
			const hold = service.status().historyRecovery
			expect(hold).toBeTruthy()
			generation ??= hold
			expect(hold).toEqual(generation)
			await service.patchSettings({ cpuBudgetCores: 1.5 })
			expect(service.status().historyRecovery).toEqual(hold)
			expect(core.evidence.analogAuthorityReady).toBe(true)
			if (run === 0) {
				const newFile = join(dir, "recordings", "dv", id, "new.wav")
				await writeFile(newFile, "synthetic")
				await utimes(newFile, 1, 1)
				await core.maintenance()
				await expect(readFile(newFile)).rejects.toMatchObject({
					code: "ENOENT",
				})
				await expect(
					core.evidence.deleteRecording(id + "~old.wav", () => true),
				).rejects.toThrow()
				await core.persistence.writeSnapshotOf(core.store)
				await core.persistence.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })
				await expect(readFile(part)).rejects.toMatchObject({ code: "ENOENT" })
			} else {
				await core.evidence.removeDiscovery(id)
				expect(await readFile(file, "utf8")).toBe("synthetic")
			}
		} finally {
			await service.stop()
		}
	}
	expect(
		await readFile(
			join(dir, ".history-recovery", "journal", part.split("/").at(-1)!),
			"utf8",
		),
	).toBe(bad)
})

it("admits a new analog operation alongside protected media over quota", async () => {
	const { dir, id, file } = await seed()
	await writeFile(file, Buffer.alloc(5 * 1024 * 1024))
	const { core, service } = await start(dir)
	try {
		await record(core, id)
		expect((await readFile(file)).length).toBe(5 * 1024 * 1024)
	} finally {
		await service.stop()
	}
})

it("releases only the active generation and never persists the action as settings", async () => {
	const { dir, file } = await seed()
	const { core, service } = await start(dir)
	try {
		const generation = service.status().historyRecovery
		expect(generation).toBeTruthy()
		await expect(
			service.patchSettings({ acceptRecoveredHistory: randomUUID() }),
		).rejects.toMatchObject({ statusCode: 409 })
		await service.patchSettings({ acceptRecoveredHistory: generation! })
		expect(service.status().historyRecovery).toBeUndefined()
		await core.maintenance()
		await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
	} finally {
		await service.stop()
	}
	const again = await start(dir)
	try {
		expect(again.service.status().historyRecovery).toBeUndefined()
	} finally {
		await again.service.stop()
	}
})

it("recognizes repaired replay with the original snapshot and the newer edits", async () => {
	const { dir, snapshot, base, id, part, good } = await seed()
	const h = await start(dir)
	const other = h.core.store.ingest(
		makeObs({ id: "next", centreHz: 447_000_000, startedAt: now }),
	).discoveryId!
	await h.service.patchDiscovery(other, { label: "newer" })
	await h.service.stop()
	await writeFile(snapshot, base)
	await writeFile(part, good)
	const again = await start(dir)
	try {
		expect(again.service.status().historyRecovery).toBeUndefined()
		expect(again.service.getDiscovery(id)?.operator).toMatchObject({
			keep: true,
		})
		expect(again.service.getDiscovery(other)?.operator?.label).toBe("newer")
	} finally {
		await again.service.stop()
	}
})

it("repairs a torn last append without a hold", async () => {
	const { dir, part, good } = await seed()
	await writeFile(part, good + "{")
	const h = await start(dir)
	try {
		expect(h.service.status().historyRecovery).toBeUndefined()
		expect(await readFile(part, "utf8")).toBe(good)
	} finally {
		await h.service.stop()
	}
})

it("protects the newer generation too when a second Keep is damaged", async () => {
	const { dir, snapshot, id, file, base, part, good } = await seed()
	const h = await start(dir)
	const prior = h.service.status().historyRecovery
	const other = h.core.store.ingest(
		makeObs({ id: "next", centreHz: 447_000_000, startedAt: now }),
	).discoveryId!
	await h.core.persistence.writeSnapshotOf(h.core.store)
	const saved = await readFile(snapshot)
	await h.service.patchDiscovery(other, { keep: true })
	await h.service.stop()
	await writeFile(snapshot, saved)
	const journal = join(dir, "journal")
	const last = join(
		journal,
		(await readdir(journal)).find(n => n.includes("-0001"))!,
	)
	const content = await readFile(last, "utf8")
	expect(content).toContain('"keep":true')
	await writeFile(last, content.replace('"keep":true', '"keep":trXe'))
	const second = join(dir, "recordings", "dv", other, "newer.wav")
	await mkdir(join(dir, "recordings", "dv", other))
	await writeFile(second, "newer")
	await utimes(second, 1, 1)
	const again = await start(dir)
	try {
		await again.core.maintenance()
		expect(await readFile(second, "utf8")).toBe("newer")
		expect(await readFile(file, "utf8")).toBe("synthetic")
		expect(again.service.status().historyRecovery).toBeTruthy()
		expect(again.service.status().historyRecovery).not.toEqual(prior)
		expect(again.service.getDiscovery(id)).toBeTruthy()
	} finally {
		await again.service.stop()
	}

	await writeFile(snapshot, base)
	await writeFile(part, good)
	await writeFile(last, content)
	const restored = await start(dir)
	try {
		expect(restored.service.status().historyRecovery).toBeUndefined()
		expect(restored.service.getDiscovery(other)?.operator?.keep).toBe(true)
	} finally {
		await restored.service.stop()
	}
})

it("retries a failed deletion separately from healthy victims", async () => {
	const { dir, file } = await seed()
	const a = file.replace("old.wav", "a.wav")
	const b = file.replace("old.wav", "b.wav")
	const h = await start(dir)
	try {
		for (const f of [a, b]) {
			await writeFile(f, "synthetic")
			await utimes(f, 1, 1)
		}
		failure.file = a
		await h.core.maintenance()
		expect(await readFile(a, "utf8")).toBe("synthetic")
		await expect(readFile(b)).rejects.toMatchObject({ code: "ENOENT" })
		failure.file = ""
		await h.core.maintenance()
		await expect(readFile(a)).rejects.toMatchObject({ code: "ENOENT" })
		expect(await readFile(file, "utf8")).toBe("synthetic")
	} finally {
		failure.file = ""
		await h.service.stop()
	}
})
it.each(["pruned", "folder", "aside"] as const)(
	"keeps a missing snapshot visible after %s evidence, including a restart",
	async clue => {
		const h = await start()
		const { dir, core } = h
		const id = core.store.ingest(
			makeObs({ id: "first", centreHz: 446_000_000, startedAt: now }),
		).discoveryId!
		await h.service.stop()
		const snapshot = join(dir, "discoveries.json")
		const saved = await readFile(snapshot)
		if (clue === "pruned") {
			const p = await start(dir)
			expect(
				(await p.core.persistence.pruneJournal({ maxAgeDays: 0, maxBytes: 0 }))
					.deleted.length,
			).toBeGreaterThan(0)
			await p.service.stop()
		} else {
			await rm(join(dir, "journal"), { force: true, recursive: true })
			if (clue === "folder")
				await mkdir(join(dir, "recordings", "dv", id), { recursive: true })
			else await writeFile(snapshot + ".invalid-123", saved)
		}
		await rm(snapshot)
		for (let n = 0; n < 2; n++) {
			const again = await start(dir)
			try {
				expect(again.service.status().historyRecovery).toBeTruthy()
				expect(again.core.evidence.analogAuthorityReady).toBe(true)
			} finally {
				await again.service.stop()
			}
		}
		await writeFile(snapshot, saved)
		const restored = await start(dir)
		try {
			expect(restored.service.getDiscovery(id)).toBeTruthy()
			// A replacement alone cannot prove identity when no original survived.
			const token = restored.service.status().historyRecovery
			expect(token).toBeTruthy()
			await restored.service.patchSettings({ acceptRecoveredHistory: token! })
			expect(restored.service.status().historyRecovery).toBeUndefined()
		} finally {
			await restored.service.stop()
		}
	},
)

it("stays quiet on a fresh install", async () => {
	const h = await start()
	try {
		expect(h.service.status().historyRecovery).toBeUndefined()
	} finally {
		await h.service.stop()
	}
})
it("does not prune until the marker and directory are durable, and carries the high water across startup", async () => {
	const h = await start()
	const { dir, core } = h
	const marker = join(dir, "state-format.json")
	core.store.ingest(
		makeObs({ id: "first", centreHz: 446_000_000, startedAt: now }),
	)
	await core.persistence.writeSnapshotOf(core.store)
	const prune = () =>
		core.persistence.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })
	try {
		failure.marker = true
		expect((await prune()).deleted).toEqual([])
		expect((await readdir(join(dir, "journal"))).length).toBeGreaterThan(0)
		failure.marker = false
		expect((await prune()).deleted.length).toBeGreaterThan(0)
	} finally {
		failure.marker = false
		await h.service.stop()
	}
	const original = JSON.parse(await readFile(marker, "utf8")) as {
		prunedThrough: number
		revision: number
	}
	expect(original.prunedThrough).toBeGreaterThan(0)
	for (const revision of [original.revision, original.revision - 1]) {
		await writeFile(marker, JSON.stringify({ ...original, revision }))
		const again = await start(dir)
		await again.service.stop()
		expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject(original)
	}
})
it("does not release earlier media for a replacement empty snapshot or normal save", async () => {
	const h = await start()
	const { dir } = h
	await h.service.stop()
	const snapshot = join(dir, "discoveries.json")
	const empty = await readFile(snapshot)
	await rm(snapshot)
	await mkdir(join(dir, "evidence", "d_prior"), { recursive: true })
	const first = await start(dir)
	const prior = first.service.status().historyRecovery
	expect(prior).toBeTruthy()
	await first.service.stop()
	await writeFile(snapshot, empty)
	const again = await start(dir)
	try {
		await again.service.patchSettings({ cpuBudgetCores: 1 })
		expect(again.service.status().historyRecovery).toBe(prior)
	} finally {
		await again.service.stop()
	}
})

it("protects new Keeps if a later recovery snapshot is lost after pruning", async () => {
	const { dir, snapshot, id } = await seed()
	const h = await start(dir)
	const prior = h.service.status().historyRecovery
	await h.service.patchDiscovery(id, { keep: true })
	await h.core.persistence.writeSnapshotOf(h.core.store)
	await h.core.persistence.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })
	await h.service.stop()
	const second = join(dir, "recordings", "dv", id, "later.wav")
	await writeFile(second, "newer")
	await utimes(second, 1, 1)
	await rm(snapshot)
	const again = await start(dir)
	try {
		await again.core.maintenance()
		expect(await readFile(second, "utf8")).toBe("newer")
		expect(again.service.status().historyRecovery).toBeTruthy()
		expect(again.service.status().historyRecovery).not.toEqual(prior)
	} finally {
		await again.service.stop()
	}
})

it("preserves an earlier analog WAV through admission, removal and restart", async () => {
	const { dir, id } = await seed(true)
	const folder = join(dir, "recordings", "analog", id)
	const name = (await readdir(folder)).find(file => file.endsWith(".wav"))!
	const original = join(folder, name)
	const bytes = await readFile(original)
	await utimes(original, 1, 1)
	for (let n = 0; n < 2; n++) {
		const h = await start(dir)
		try {
			expect(h.service.status().historyRecovery).toBeTruthy()
			if (!n) await record(h.core, id)
			await h.core.maintenance()
			await h.core.evidence.removeDiscovery(id)
			expect(await readFile(original)).toEqual(bytes)
		} finally {
			await h.service.stop()
		}
	}
})

it("keeps protection if a later label would undo a repaired Keep", async () => {
	const { dir, id, part, good, base, snapshot, file } = await seed()
	const h = await start(dir)
	await h.service.patchDiscovery(id, { label: "later" })
	await h.service.stop()
	await writeFile(snapshot, base)
	await writeFile(part, good)
	const again = await start(dir)
	try {
		await again.core.maintenance()
		expect(again.service.getDiscovery(id)?.operator?.label).toBe("later")
		expect(await readFile(file, "utf8")).toBe("synthetic")
	} finally {
		await again.service.stop()
	}
})

it("does not trust an unrelated snapshot over a missing base", async () => {
	const { dir, snapshot, file } = await seed()
	await rm(snapshot)
	await rm(join(dir, "journal"), { recursive: true })
	const h = await start(dir)
	await h.service.stop()
	const unrelated = await start()
	unrelated.core.store.ingest(
		makeObs({ id: "unrelated", centreHz: 460_000_000, startedAt: now }),
	)
	await unrelated.service.stop()
	await writeFile(
		snapshot,
		await readFile(join(unrelated.dir, "discoveries.json")),
	)
	const again = await start(dir)
	try {
		expect(again.service.status().historyRecovery).toBeTruthy()
		await again.core.maintenance()
		expect(await readFile(file, "utf8")).toBe("synthetic")
	} finally {
		await again.service.stop()
	}
})

it("renews protection when a gap spans the old and new journal", async () => {
	const { dir, snapshot, id, base, part, good } = await seed()
	const h = await start(dir)
	const prior = h.service.status().historyRecovery
	await h.service.patchDiscovery(id, { keep: true })
	await h.core.persistence.writeSnapshotOf(h.core.store)
	await h.core.persistence.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })
	await h.service.stop()
	const lost = JSON.parse(await readFile(snapshot, "utf8")) as {
		lastSeq: number
	}
	const later = good.split("\n").find(line => line.startsWith('{"seq":2,'))!
	await writeFile(
		part.replace(".jsonl", "-0001.jsonl"),
		later
			.replace('"seq":2,', '"seq":' + (lost.lastSeq + 1) + ",")
			.replace('"keep":true', '"label":"later"') + "\n",
	)
	await writeFile(snapshot, base)
	const again = await start(dir)
	try {
		expect(again.service.status().historyRecovery).toBeTruthy()
		expect(again.service.status().historyRecovery).not.toBe(prior)
	} finally {
		await again.service.stop()
	}
})

it("reserves a damaged first sequence in a rotated part", async () => {
	const { dir, part, good, id } = await seed()
	await writeFile(part, good)
	await writeFile(part.replace(".jsonl", "-0001.jsonl"), "bad\n")
	const h = await start(dir)
	await h.service.patchDiscovery(id, { label: "later" })
	await h.service.stop()
	const text = await readFile(part.replace(".jsonl", "-0002.jsonl"), "utf8")
	expect(text).toContain('"seq":4,')
})

it("retains protection if the recovery directory was omitted from a restore", async () => {
	const { dir, file } = await seed()
	const h = await start(dir)
	await h.core.persistence.writeSnapshotOf(h.core.store)
	await h.core.persistence.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })
	await h.service.stop()
	await rm(join(dir, ".history-recovery"), { recursive: true })
	const again = await start(dir)
	try {
		expect(again.service.status().historyRecovery).toBeTruthy()
		await again.core.maintenance()
		expect(await readFile(file, "utf8")).toBe("synthetic")
	} finally {
		await again.service.stop()
	}
})

it.each(["none", "skipped"] as const)(
	"announces pending backup settlement to connected clients on %s",
	async kind => {
		const h = serviceHarness()
		const done = Promise.withResolvers<StateBackupOutcome>()
		const deps = (
			h.service as unknown as { deps: { startupBackup: StateBackupOutcome } }
		).deps
		deps.startupBackup = {
			kind: "pending",
			completion: done.promise,
			fromFormat: "old",
			toFormat: "new",
		}
		await h.service.start()
		const status = vi.fn()
		h.service.on("status", status)
		try {
			done.resolve(
				kind === "none"
					? { kind, reason: "same-format", toFormat: "new" }
					: { kind, reason: "copy-failed", toFormat: "new", fromFormat: "old" },
			)
			await h.service.stateBackupSettled()
			expect(status).toHaveBeenCalledWith(
				expect.objectContaining({
					stateBackup: expect.objectContaining({ outcome: kind }),
				}),
			)
		} finally {
			await h.service.stop()
		}
	},
)

it("respects the free space reserve even with no originals", async () => {
	const h = await start()
	await h.service.stop()
	await rm(join(h.dir, "discoveries.json"))
	await mkdir(join(h.dir, "evidence", "d_prior"), { recursive: true })
	failure.low = true
	try {
		const again = await start(h.dir)
		try {
			expect(again.service.status().stateIssue).toBe("state-unreadable")
		} finally {
			await again.service.stop()
		}
	} finally {
		failure.low = false
	}
})

it("allows metadata for two held inventories and an active one", () => {
	expect(MAX_STORED_OPERATIONS).toBeGreaterThanOrEqual(
		MAX_RECOVERY_OPERATIONS * 3,
	)
})

it.each([1, 12])(
	"protects a Keep with the last %i journal bytes missing",
	async lost => {
		const { dir, part, good, file } = await seed()
		await writeFile(part, good.slice(0, -lost))
		for (let n = 0; n < 2; n++) {
			const h = await start(dir)
			try {
				await h.core.maintenance()
				expect(await readFile(file, "utf8")).toBe("synthetic")
				expect(h.service.status().historyRecovery).toBeTruthy()
			} finally {
				await h.service.stop()
			}
		}
	},
)

it("never reuses a protected journal name after pruning and restart", async () => {
	const { dir, part, id } = await seed()
	await writeFile(part.replace(".jsonl", "-0001.jsonl"), "damaged\n")
	const first = await start(dir)
	await first.core.persistence.writeSnapshotOf(first.core.store)
	await first.core.persistence.pruneJournal({ maxAgeDays: 0, maxBytes: 0 })
	await first.service.stop()
	const again = await start(dir)
	try {
		await again.service.patchDiscovery(id, { keep: true })
	} finally {
		await again.service.stop()
	}
	expect(await readdir(join(dir, "journal"))).toContain(
		part.split("/").at(-1)!.replace(".jsonl", "-0002.jsonl"),
	)
})
it("does not revive an accepted incident on a crash before shutdown", async () => {
	const { dir, snapshot } = await seed()
	const h = await start(dir)
	let accepted
	try {
		await h.service.patchSettings({
			acceptRecoveredHistory: h.service.status().historyRecovery!,
		})
		accepted = await readFile(snapshot)
		expect(await readdir(dir)).not.toContain(".history-recovery")
	} finally {
		await h.service.stop()
	}
	await writeFile(snapshot, accepted)
	const again = await start(dir)
	try {
		expect(again.service.status().historyRecovery).toBeUndefined()
	} finally {
		await again.service.stop()
	}
})

it("removes the retired copy after a crash during acceptance cleanup", async () => {
	const { dir } = await seed()
	const h = await start(dir)
	const retired = join(dir, ".history-accepted")
	try {
		failure.file = retired
		await h.service.patchSettings({
			acceptRecoveredHistory: h.service.status().historyRecovery!,
		})
	} finally {
		failure.file = ""
		await h.service.stop()
	}
	expect(await readdir(dir)).toContain(".history-accepted")
	const again = await start(dir)
	try {
		expect(again.service.status().historyRecovery).toBeUndefined()
		expect(await readdir(dir)).not.toContain(".history-accepted")
	} finally {
		await again.service.stop()
	}
})

it("discards a partial recovery copy after a full disk or interrupted staging", async () => {
	const { dir, part, good, bad, file } = await seed()
	const stage = join(dir, ".history-recovery.building")
	failure.file = join(stage, "discoveries.json")
	try {
		const full = await start(dir)
		try {
			expect(full.service.status().stateIssue).toBe("state-unreadable")
			expect(await readFile(file, "utf8")).toBe("synthetic")
			expect(await readFile(part, "utf8")).toBe(bad)
			expect(await readdir(dir)).not.toContain(".history-recovery.building")
		} finally {
			await full.service.stop()
		}
	} finally {
		failure.file = ""
	}
	// The process died during another attempt. The originals were then repaired.
	await mkdir(stage, { recursive: true })
	await writeFile(join(stage, "discoveries.json"), "partial")
	await writeFile(part, good)
	const repaired = await start(dir)
	try {
		expect(repaired.service.status().historyRecovery).toBeUndefined()
		expect(await readdir(dir)).not.toContain(".history-recovery.building")
	} finally {
		await repaired.service.stop()
	}
})
