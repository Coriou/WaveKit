import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { atomicWrite } from "../../../../src/core/scanner/store/atomic-write.js"
import {
	TrialMemory,
	parseTrialMemory,
} from "../../../../src/core/scanner/trial-memory.js"

vi.mock("../../../../src/core/scanner/store/atomic-write.js", () => ({
	atomicWrite: vi.fn(),
}))

async function setup() {
	const write = vi.mocked(atomicWrite).mockReset().mockResolvedValue(undefined)
	const timers = new Set<() => void>()
	let owner = true
	const memory = new TrialMemory({
		dir: join(tmpdir(), "trial-test"),
		now: () => 1,
		canWrite: () => owner,
		setTimer: fn => {
			timers.add(fn)
			return { unref: () => {} }
		},
		clearTimer: () => timers.clear(),
	})
	await memory.load()
	const serialize = vi.spyOn(memory, "serialize")
	const tick = () => {
		memory.record("d", "dmr", "decoder", "timeout")
		for (const fn of timers) {
			timers.delete(fn)
			fn()
		}
	}
	return { memory, serialize, write, tick, lose: () => (owner = false) }
}

it("coalesces 720 elapsed timers behind one blocked save and flushes the latest after failure", async () => {
	const { memory, serialize, write, tick } = await setup()
	const disk = Promise.withResolvers<void>()
	write.mockReturnValueOnce(disk.promise)
	tick()
	await Promise.resolve()
	for (let i = 0; i < 720; i++) tick()
	expect(serialize).toHaveBeenCalledTimes(1)
	memory.record("d", "dmr", "decoder", "decoded")
	const closing = memory.flush()
	disk.reject(new Error("disk"))
	await closing
	expect(write).toHaveBeenCalledTimes(2)
	expect(serialize).toHaveBeenCalledTimes(2)
	const saved = parseTrialMemory(JSON.parse(String(write.mock.calls[1]![1])))
	expect(saved.get("d")).toMatchObject([
		{ attempts: 722, decoded: 1, lastOutcome: "decoded" },
	])
})

it("keeps a failed save dirty for the next flush without spinning", async () => {
	const { memory, write, tick } = await setup()
	write.mockRejectedValueOnce(new Error("disk"))
	tick()
	await memory.flush()
	await memory.flush()
	expect(write).toHaveBeenCalledTimes(2)
})

it("does not start a coalesced save after ownership is lost", async () => {
	const { memory, write, tick, lose } = await setup()
	const disk = Promise.withResolvers<void>()
	write.mockReturnValueOnce(disk.promise)
	tick()
	await Promise.resolve()
	tick()
	lose()
	disk.resolve()
	await memory.flush()
	expect(write).toHaveBeenCalledTimes(1)
})

it("retries once when the write of a single shutdown flush fails", async () => {
	const { memory, write, tick } = await setup()
	const disk = Promise.withResolvers<void>()
	write.mockReturnValueOnce(disk.promise)
	write.mockRejectedValueOnce(new Error("disk"))
	tick()
	await Promise.resolve()
	tick()
	tick()
	const closing = memory.flush()
	disk.resolve()
	await closing
	expect(write).toHaveBeenCalledTimes(3)
	const saved = parseTrialMemory(JSON.parse(String(write.mock.calls[2]![1])))
	expect(saved.get("d")).toMatchObject([{ attempts: 3 }])
})

it("stops after one retry when the disk keeps failing", async () => {
	const { memory, write } = await setup()
	write.mockRejectedValue(new Error("disk"))
	memory.record("d", "dmr", "decoder", "timeout")
	await memory.flush()
	expect(write).toHaveBeenCalledTimes(2)
})
