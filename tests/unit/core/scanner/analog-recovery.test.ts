import { writeFileSync } from "node:fs"
import {
	mkdtemp,
	open,
	readFile,
	realpath,
	readdir,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
	type FileHandle,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import {
	historyContext,
	historyId,
	writeHistory,
} from "../../../mocks/scanner/analog-history.js"
import {
	AnalogOperations,
	type AnalogOperationIo,
} from "../../../../src/core/scanner/store/analog-operations.js"
import { recordingArtifact } from "../../../../src/core/scanner/store/recording-operation.js"

const roots: string[] = []
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true })
})
async function history(count: number) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "recovery-")))
	roots.push(root)
	await writeHistory(root, count)
	const context = historyContext(root)
	const io: AnalogOperationIo = { unlink, checkpoint: async () => undefined }
	context.io = io
	const store = new AnalogOperations(context)
	// Give both stores the same listing, independent of the host filesystem's iteration order.
	const internals = store as unknown as {
		children(path: string, limit: number): Promise<string[]>
		prefetchRecording(): Promise<undefined>
	}
	const children = internals.children.bind(store)
	vi.spyOn(internals, "children").mockImplementation(async (path, limit) =>
		(await children(path, limit)).sort(),
	)
	const folder = (n: number) => join(root, ".analog-operations", historyId(n))
	const media = (n: number) =>
		join(root, recordingArtifact("d_synthetic", historyId(n)))
	const receipt = (n: number) => join(folder(n), "receipt.json")
	return { root, store, context, io, folder, media, receipt, internals }
}

it("matches serial recovery, including adapter calls, unlinks and notices on mixed history", async () => {
	async function run(serial: boolean) {
		const { root, store, context, io, folder, media, receipt, internals } =
			await history(20)
		if (serial)
			vi.spyOn(internals, "prefetchRecording").mockResolvedValue(undefined)
		await writeFile(join(folder(0), "receipt.tmp"), "temp")
		await writeFile(
			receipt(1),
			(await readFile(receipt(1), "utf8")).replace('"o1"', '"oX"'),
		)
		await unlink(receipt(2))
		await unlink(media(3))
		await writeFile(receipt(4), "{")
		await writeFile(media(5), Buffer.alloc(1644))
		await unlink(receipt(6))
		await writeFile(join(root, "copies", historyId(7) + ".tmp"), "temp")
		const trace: string[] = []
		context.notice = notice => trace.push(JSON.stringify(notice))
		context.adapter.authorityHealthy = () => {
			trace.push("authority")
			return true
		}
		context.adapter.inverse = async id => {
			trace.push("inverse " + id)
		}
		context.adapter.buildCommitPlan = id => {
			trace.push("plan " + id)
			return null
		}
		context.adapter.association = (_, observation) => {
			trace.push("association " + observation)
			return null
		}
		context.listers = (_, name) =>
			name.includes(historyId(6)) ? ["d_other"] : []
		io.unlink = async path => {
			trace.push("unlink " + relative(root, path))
			await unlink(path)
		}
		const results = await store.recover()
		expect(store.ready).toBe(true)
		return {
			results,
			quarantine: store.quarantined(),
			trace,
			bytes: store.managedBytes,
			files: (await readdir(root, { recursive: true })).sort(),
			copy: store.copyOf(historyId(9)),
		}
	}
	const serial = await run(true)
	expect(serial.results.slice(0, 7).map(r => r.status)).toEqual([
		"available",
		"quarantined",
		"cleaned",
		"quarantined",
		"quarantined",
		"quarantined",
		"quarantined",
	])
	expect(serial.quarantine.map(q => q.reason)).toEqual([
		"receipt-mismatch",
		"recovery-error",
		"receipt-unreadable",
		"media-invalid",
		"unfinalized-listed",
	])
	expect(await run(false)).toEqual(serial)
})

it("bounds simultaneous media reads and drains a throwing read before mutating", async () => {
	const { store, io, media } = await history(19)
	let live = 0,
		peak = 0,
		mutatedWhileReading = false
	let failures = 0
	io.readOpen = async (path, flags) => {
		const handle = await open(path, flags)
		if (!path.endsWith(".wav")) return handle
		live++
		peak = Math.max(peak, live)
		const close = handle.close.bind(handle)
		handle.close = async () => {
			await new Promise<void>(resolve => setTimeout(resolve, 5))
			await close()
			live--
		}
		if (path === media(7) && failures++ === 0)
			vi.spyOn(handle, "read").mockRejectedValueOnce(new Error("read failed"))
		return handle
	}
	io.unlink = async path => {
		if (live) mutatedWhileReading = true
		await unlink(path)
	}
	const results = await store.recover()
	expect(peak).toBeGreaterThan(1)
	expect(peak).toBeLessThanOrEqual(16)
	expect(live).toBe(0)
	expect(failures).toBe(1)
	expect(mutatedWhileReading).toBe(false)
	expect(
		results.filter(r => r.status !== "available").map(r => r.operationId),
	).toEqual([historyId(7)])
})

it("a failed media close fences the batch and all subsequent reads and removals, even on restart", async () => {
	const { store, io } = await history(18)
	const failed: FileHandle[] = []
	let opens = 0,
		closed = 0
	io.readOpen = async (path, flags) => {
		const handle = await open(path, flags)
		opens++
		const close = handle.close.bind(handle)
		handle.close = async () => {
			await close()
			closed++
		}
		if (path.endsWith(".wav") && !failed.length) {
			failed.push(handle)
			vi.spyOn(handle, "close").mockRejectedValueOnce(new Error("close failed"))
		}
		return handle
	}
	io.unlink = vi.fn(unlink)
	try {
		const results = await store.recover()
		expect(failed).toHaveLength(1)
		expect(closed).toBe(opens - 1)
		expect(store.ready).toBe(false)
		expect(results).toHaveLength(18)
		expect(
			results.every(r => r.status === "quarantined" && r.residueBytes === null),
		).toBe(true)
		const first = opens
		await store.stop()
		await store.recover()
		expect(store.ready).toBe(false)
		expect(opens).toBe(first)
		expect(io.unlink).not.toHaveBeenCalled()
	} finally {
		for (const handle of failed) await handle.close()
	}
})

it("stop waits for open recovery reads and leaves admission closed until a full restart", async () => {
	const { store, io } = await history(17)
	const entered = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>()
	let opened = 0
	io.readOpen = async (path, flags) => {
		const handle = await open(path, flags)
		if (path.endsWith(".wav")) {
			opened++
			entered.resolve()
			await resume.promise
		}
		return handle
	}
	io.unlink = vi.fn(unlink)
	const recovery = store.recover()
	await entered.promise
	let done = false
	const stopping = store.stop().then(() => {
		done = true
	})
	await new Promise<void>(resolve => setImmediate(resolve))
	const early = done
	resume.resolve()
	await Promise.all([stopping, recovery])
	expect(early).toBe(false)
	expect(opened).toBeLessThanOrEqual(16)
	expect(store.ready).toBe(false)
	expect(io.unlink).not.toHaveBeenCalled()
	const restart = store.recover()
	expect(store.ready).toBe(false)
	expect(await restart).toHaveLength(17)
	expect(store.ready).toBe(true)
})

it("checks file identities again after an earlier decision swaps a receipt and overwrites a WAV", async () => {
	const { store, io, folder, media, receipt } = await history(4)
	io.unlink = async path => {
		if (path === join(folder(0), "receipt.tmp")) {
			const next = join(folder(1), "replacement")
			await writeFile(
				next,
				(await readFile(receipt(1), "utf8")).replace('"o1"', '"oX"'),
			)
			await rename(next, receipt(1))
			await writeFile(media(2), Buffer.alloc(1644))
			await unlink(receipt(3))
		}
		return unlink(path)
	}
	const results = await store.recover()
	expect(results.map(r => r.status)).toEqual([
		"available",
		"quarantined",
		"quarantined",
		"cleaned",
	])
	expect(store.quarantined().map(q => q.reason)).toEqual([
		"receipt-mismatch",
		"media-invalid",
	])
})

it("uses all 16 inventory readers at startup and drains only that batch on stop", async () => {
	const { store, io } = await history(17)
	const entered = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>()
	let intents = 0
	io.readOpen = async (path, flags) => {
		const handle = await open(path, flags)
		if (path.endsWith("intent.json")) {
			intents++
			if (intents === 16) entered.resolve()
			await resume.promise
		}
		return handle
	}
	const recovery = store.recover()
	await entered.promise
	const stopped = store.stop()
	const restart = store.recover()
	resume.resolve()
	await stopped
	expect(await recovery).toEqual([])
	expect(intents).toBe(16)
	expect(store.ready).toBe(false)
	expect(await restart).toHaveLength(17)
	expect(store.ready).toBe(true)
})

it("never cleans a missing receipt that appeared while an earlier operation settled", async () => {
	const { store, io, context, folder, receipt } = await history(2)
	const bytes = await readFile(receipt(1))
	await unlink(receipt(1))
	io.unlink = async path => {
		if (path === join(folder(0), "receipt.tmp"))
			await writeFile(receipt(1), bytes)
		await unlink(path)
	}
	const inverse = vi.spyOn(context.adapter, "inverse")
	expect((await store.recover()).map(r => r.status)).toEqual([
		"available",
		"available",
	])
	expect(inverse).not.toHaveBeenCalled()
	expect(await readFile(receipt(1))).toEqual(bytes)
})

it("rejects a new symlink ancestor even when the descriptor still names the same inode", async () => {
	const { store, io, folder } = await history(2)
	io.unlink = async path => {
		if (path === join(folder(0), "receipt.tmp")) {
			await rename(folder(1), folder(1) + ".moved")
			await symlink(folder(1) + ".moved", folder(1))
		}
		await unlink(path)
	}
	expect((await store.recover()).map(r => r.status)).toEqual([
		"available",
		"quarantined",
	])
	expect(store.quarantined()[0]?.reason).toBe("receipt-unreadable")
})

it("a failed copy-mark close stops the sweep and never signals a ready store", async () => {
	const { root, store, context, io } = await history(20)
	const temp = join(root, "copies", historyId(0) + ".tmp")
	await writeFile(temp, "{")
	const failed: FileHandle[] = []
	context.notice = vi.fn()
	io.readOpen = async (path, flags) => {
		const handle = await open(path, flags)
		if (path === join(root, "copies", historyId(19) + ".json")) {
			failed.push(handle)
			vi.spyOn(handle, "close").mockRejectedValueOnce(
				new Error("mark close failed"),
			)
		}
		return handle
	}
	try {
		await store.recover()
		expect(failed).toHaveLength(1)
		expect(store.ready).toBe(false)
		expect(await readFile(temp, "utf8")).toBe("{")
		expect(context.notice).not.toHaveBeenCalled()
	} finally {
		for (const handle of failed) await handle.close()
	}
})

it.each(["receipt", "WAV"])(
	"reopens a %s that was inaccessible during read-ahead and replaced before its turn",
	async kind => {
		const { store, io, folder, receipt, media } = await history(2)
		const target = kind === "receipt" ? receipt(1) : media(1)
		const bytes = await readFile(target)
		// Prepare the replacement outside the operation folder so its listing stays valid.
		const staged = media(1) + ".new"
		await writeFile(staged, bytes)
		let restored = false
		const attempts: boolean[] = []
		io.readOpen = async (path, flags) => {
			if (path === target) {
				attempts.push(restored)
				// Simulate mode 000 even for a test process that can bypass permissions.
				if (!restored)
					throw Object.assign(new Error("permission denied"), {
						code: "EACCES",
					})
			}
			return open(path, flags)
		}
		io.unlink = async path => {
			if (path === join(folder(0), "receipt.tmp")) {
				await rename(staged, target)
				restored = true
			}
			await unlink(path)
		}
		expect((await store.recover()).map(r => r.status)).toEqual([
			"available",
			"available",
		])
		expect(attempts).toEqual(
			kind === "receipt" ? [false, false, true] : [false, true],
		)
		expect(store.quarantined()).toEqual([])
	},
)

it("keeps a valid WAV and receipt restored during the metadata inverse", async () => {
	const { store, context, receipt, media, io } = await history(1)
	const bytes = await readFile(receipt(0))
	const audio = await readFile(media(0))
	await unlink(receipt(0))
	context.adapter.inverse = async () => writeFile(receipt(0), bytes)
	io.unlink = vi.fn(unlink)
	const result = await store.recover()
	expect(result[0]?.status).toBe("available")
	expect(io.unlink).not.toHaveBeenCalledWith(media(0))
	expect(io.unlink).not.toHaveBeenCalledWith(receipt(0))
	expect(await readFile(receipt(0))).toEqual(bytes)
	expect(await readFile(media(0))).toEqual(audio)
})

it("rechecks for a receipt even after the last ownership callback before unlink", async () => {
	const { store, context, receipt, media, io } = await history(1)
	const bytes = await readFile(receipt(0))
	const audio = await readFile(media(0))
	await unlink(receipt(0))
	let restored = false
	context.protection = {
		isProtected: () => false,
		isDsdFmeFileProtected: () => false,
		discoveryHoldsKept: () => false,
		isScannerFileProtected: () => {
			writeFileSync(receipt(0), bytes)
			restored = true
			return false
		},
	}
	io.unlink = vi.fn(unlink)
	const result = await store.recover()
	expect(restored).toBe(true)
	expect(result[0]?.status).toBe("available")
	expect(io.unlink).not.toHaveBeenCalledWith(media(0))
	expect(await readFile(receipt(0))).toEqual(bytes)
	expect(await readFile(media(0))).toEqual(audio)
})

it("keeps the WAV and an unreadable restored receipt when recovery cannot establish absence", async () => {
	const { store, context, receipt, media, io } = await history(1)
	const audio = await readFile(media(0))
	await unlink(receipt(0))
	context.adapter.inverse = async () => writeFile(receipt(0), "{")
	io.unlink = vi.fn(unlink)
	expect((await store.recover())[0]?.status).toBe("quarantined")
	expect(io.unlink).not.toHaveBeenCalledWith(media(0))
	expect(await readFile(receipt(0), "utf8")).toBe("{")
	expect(await readFile(media(0))).toEqual(audio)
})

it("leaves a receipt and media restored after the WAV unlink in place", async () => {
	const { store, receipt, media, io } = await history(1)
	const bytes = await readFile(receipt(0))
	const audio = await readFile(media(0))
	await unlink(receipt(0))
	io.unlink = async path => {
		await unlink(path)
		if (path === media(0)) {
			await writeFile(media(0), audio)
			await writeFile(receipt(0), bytes)
		}
	}
	expect((await store.recover())[0]?.status).toBe("available")
	expect(await readFile(receipt(0))).toEqual(bytes)
	expect(await readFile(media(0))).toEqual(audio)
})
