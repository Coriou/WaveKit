import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { expect, it, vi } from "vitest"
import { marker } from "./process-marker.js"

it("accepts split startup output just before the deadline and rejects an early close", async () => {
	vi.useFakeTimers()
	try {
		const stdout = new PassThrough()
		const child = Object.assign(new EventEmitter(), { stdout })
		let output = "WaveKit started "
		const core = { child, stdout: () => output }
		const ready = marker(core, "WaveKit started successfully", 8_000)
		vi.advanceTimersByTime(7_999)
		output += "successfully"
		stdout.emit("data", Buffer.from("successfully"))
		vi.advanceTimersByTime(2)
		await expect(ready).resolves.toBeUndefined()
		await marker(core, "WaveKit started successfully", 8_000)
		const missing = marker(core, "missing", 8_000)
		child.emit("close")
		await expect(missing).rejects.toThrow("Core exited")
		expect(stdout.listenerCount("data")).toBe(0)
		expect(child.listenerCount("close")).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	} finally {
		vi.useRealTimers()
	}
})
