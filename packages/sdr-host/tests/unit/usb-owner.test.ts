import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	startUsbOwner,
	type UsbChild,
	type UsbFailure,
	type UsbOwnerState,
} from "../../src/supervisor/usb-owner.js"

const radio = "1:4"
const replug = "1:6"
const poll = 5000
const grace = 100
const advance = (ms = poll) => vi.advanceTimersByTimeAsync(ms)

function fakeChild(ignore: "nothing" | "term" | "both" = "nothing") {
	const exit = Promise.withResolvers<UsbFailure>()
	const signal = vi.fn((name: "SIGTERM" | "SIGKILL") => {
		if (ignore === "nothing" || (ignore === "term" && name === "SIGKILL")) {
			exit.resolve({ reason: "failed" })
		}
	})
	return {
		signal,
		listening: Promise.resolve(),
		exited: exit.promise,
		finish: exit.resolve,
	}
}

function setup(devices: string[] = [], explicitDevice = false) {
	const inventory = vi.fn(async () => devices)
	const launch = vi.fn<() => UsbChild | UsbFailure>(() => fakeChild())
	const notice = vi.fn<(_state: UsbOwnerState) => void>()
	const owner = startUsbOwner({
		explicitDevice,
		inventory,
		launch,
		onChange: notice,
		pollMs: poll,
		graceMs: grace,
	})
	return { owner, inventory, launch, notice }
}

describe("USB receiver owner", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	it("waits for the owned listener and ignores its late notice after removal", async () => {
		const { owner, launch, inventory, notice } = setup([radio])
		const ready = Promise.withResolvers<void>()
		const child = { ...fakeChild(), listening: ready.promise }
		launch.mockReturnValueOnce(child)
		await advance(3 * poll)
		expect(owner.state.status).toBe("starting")
		inventory.mockResolvedValue([])
		await advance()
		ready.resolve()
		await advance()
		expect(child.signal).toHaveBeenCalledExactlyOnceWith("SIGTERM")
		expect(notice.mock.calls.some(([s]) => s.status === "running")).toBe(false)
		await owner.shutdown()
	})

	it("checks for a day with one absence notice, then starts once per arrival", async () => {
		const { owner, inventory, launch, notice } = setup()
		const first = fakeChild()
		launch.mockReturnValueOnce(first)
		await advance(86_400_000)
		expect(inventory).toHaveBeenCalledTimes(17_281)
		expect(launch).not.toHaveBeenCalled()
		expect(notice).toHaveBeenCalledExactlyOnceWith({
			inventory: "absent",
			status: "idle",
		})

		inventory.mockResolvedValue([radio])
		await advance(3 * poll)
		expect(launch).toHaveBeenCalledOnce()
		expect(owner.state).toMatchObject({ status: "running" })
		inventory.mockResolvedValue([])
		await advance(3 * poll)
		expect(first.signal).toHaveBeenCalledExactlyOnceWith("SIGTERM")
		expect(owner.state).toEqual({ inventory: "absent", status: "idle" })
		inventory.mockResolvedValue([radio])
		await advance(3 * poll)
		expect(launch).toHaveBeenCalledTimes(2)
		await owner.shutdown()
	})

	it("treats a failed check as unknown both at boot and while running", async () => {
		const { owner, inventory, launch } = setup([radio])
		const child = fakeChild()
		launch.mockReturnValueOnce(child)
		inventory.mockRejectedValueOnce("timeout")
		await advance(0)
		expect(owner.state).toMatchObject({ inventory: "unknown", status: "idle" })
		expect(launch).not.toHaveBeenCalled()
		await advance()
		inventory.mockRejectedValueOnce("timeout")
		await advance()
		expect(owner.state).toMatchObject({
			inventory: "unknown",
			status: "running",
		})
		await advance()
		expect(owner.state.inventory).toBe("present")
		expect(child.signal).not.toHaveBeenCalled()
		expect(launch).toHaveBeenCalledTimes(1)
		await owner.shutdown()
	})

	it("serializes slow checks and ignores a late arrival after shutdown", async () => {
		const { owner, inventory, launch } = setup()
		const check = Promise.withResolvers<string[]>()
		inventory.mockReturnValueOnce(check.promise)
		await advance(4 * poll)
		expect(inventory).toHaveBeenCalledOnce()
		expect(await owner.shutdown()).toBe(true)
		check.resolve([radio])
		await advance(2 * poll)
		expect(owner.state.status).toBe("stopped")
		expect(inventory).toHaveBeenCalledOnce()
		expect(launch).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("blocks until a new attachment even through failed checks", async () => {
		const { owner, inventory, launch } = setup([radio])
		launch.mockReturnValueOnce({ reason: "access denied" })
		await advance(10 * poll)
		inventory.mockRejectedValueOnce("timeout")
		await advance()
		expect(owner.state).toMatchObject({
			status: "blocked",
			reason: "access denied",
			inventory: "unknown",
		})
		await advance()
		expect(launch).toHaveBeenCalledOnce()
		inventory.mockResolvedValue([replug])
		await advance()
		expect(launch).toHaveBeenCalledTimes(2)
		await owner.shutdown()
	})

	it("retries a busy radio every ten seconds until released without replugging", async () => {
		const { owner, launch } = setup([radio])
		for (let i = 1; i <= 3; i++) {
			const child = fakeChild()
			launch.mockReturnValueOnce(child)
			await advance(i === 1 ? 0 : 1)
			child.finish({ reason: "busy", busy: true })
			await advance(9999)
			expect(launch).toHaveBeenCalledTimes(i)
			expect(owner.state.status).toBe("restarting")
		}
		await advance(1)
		expect(launch).toHaveBeenCalledTimes(4)
		expect(owner.state.status).toBe("running")
		await owner.shutdown()
	})

	it("leaves an open radio alone when a second arrives", async () => {
		const { owner, inventory, launch } = setup([radio])
		const first = fakeChild()
		launch.mockReturnValueOnce(first)
		await advance(0)
		inventory.mockResolvedValue(["1:5", radio])
		await advance(3 * poll)
		expect(first.signal).not.toHaveBeenCalled()
		expect(launch).toHaveBeenCalledOnce()
		await owner.shutdown()
	})

	it("retries a blocked serial when it returns alongside another radio", async () => {
		const { owner, inventory, launch } = setup([radio, "1:5"], true)
		const first = fakeChild()
		const back = fakeChild()
		launch.mockReturnValueOnce(first)
		for (let i = 0; i < 3; i++)
			launch.mockReturnValueOnce({
				...fakeChild(),
				exited: Promise.resolve({ reason: "missing serial", unexpected: true }),
			})
		launch.mockReturnValueOnce(back)
		await advance(0)
		inventory.mockResolvedValue([radio])
		first.finish({ reason: "unplugged", unexpected: true })
		await advance(5 * poll)
		expect(owner.state.status).toBe("blocked")
		expect(launch).toHaveBeenCalledTimes(4)

		inventory.mockResolvedValue([radio, replug])
		await advance()
		expect(owner.state.status).toBe("running")
		inventory.mockResolvedValue([replug, radio, "1:7"])
		await advance(3 * poll)
		expect(back.signal).not.toHaveBeenCalled()
		expect(launch).toHaveBeenCalledTimes(5)
		await owner.shutdown()
	})

	it("replaces a child left on a dead handle while another radio stays", async () => {
		const { owner, inventory, launch } = setup([radio, "1:5"], true)
		const child = fakeChild()
		launch.mockReturnValueOnce(child)
		await advance(0)
		expect(owner.state.status).toBe("running")
		// The selected radio moves to another port. rtl_tcp keeps listening.
		inventory.mockResolvedValue(["1:5", replug])
		await advance(2 * poll)
		expect(child.signal).toHaveBeenCalledExactlyOnceWith("SIGTERM")
		expect(launch).toHaveBeenCalledTimes(2)
		expect(owner.state.status).toBe("running")
		await owner.shutdown()
	})

	it("spaces two restarts from the exit, then blocks until a replug", async () => {
		const { owner, inventory, launch } = setup([radio])
		const children = [fakeChild(), fakeChild(), fakeChild()]
		for (const child of children) launch.mockReturnValueOnce(child)
		await advance(poll - 1)
		for (const [index, child] of children.entries()) {
			child.finish({ reason: "failed", unexpected: true })
			await advance(poll - 1)
			expect(launch).toHaveBeenCalledTimes(index + 1)
			await advance(poll + 1)
			expect(launch).toHaveBeenCalledTimes(Math.min(3, index + 2))
		}
		await advance(60 * poll)
		expect(launch).toHaveBeenCalledTimes(3)
		expect(owner.state).toMatchObject({
			status: "blocked",
			reason: expect.stringContaining("failed"),
		})
		inventory.mockResolvedValue([replug])
		await advance()
		expect(launch).toHaveBeenCalledTimes(4)
		await owner.shutdown()
	})

	it("restores the restart budget after a minute of continuous running", async () => {
		const { owner, launch } = setup([radio])
		for (const duration of [0, 0, 60_000, 0]) {
			const child = fakeChild()
			launch.mockReturnValueOnce(child)
			await advance(launch.mock.calls.length ? poll : 0)
			await advance(duration)
			child.finish({ reason: "failed", unexpected: true })
		}
		await advance()
		expect(launch).toHaveBeenCalledTimes(5)
		await owner.shutdown()
	})

	it("rechecks a fast replug after the old child ignores TERM and is reaped", async () => {
		const { owner, inventory, launch } = setup([radio])
		const old = fakeChild("term")
		launch.mockReturnValueOnce(old)
		await advance(0)
		inventory.mockResolvedValue([replug])
		await advance(poll + grace - 1)
		expect(owner.state.status).toBe("stopping")
		expect(old.signal).toHaveBeenCalledExactlyOnceWith("SIGTERM")
		expect(launch).toHaveBeenCalledOnce()
		const latest = "1:7"
		inventory.mockResolvedValue([latest])
		await advance(2 * poll)
		expect(old.signal.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]])
		expect(launch).toHaveBeenCalledTimes(2)
		expect(owner.state.status).toBe("running")
		await owner.shutdown()
	})

	it("never overlaps a replacement with an unconfirmed stop", async () => {
		const { owner, inventory, launch } = setup([radio])
		const stuck = fakeChild("both")
		launch.mockReturnValueOnce(stuck)
		await advance(0)
		inventory.mockResolvedValue([replug])
		await advance(poll + 2 * grace)
		expect(owner.state.status).toBe("stuck")
		await advance(3 * poll)
		expect(launch).toHaveBeenCalledOnce()
		expect(stuck.signal.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]])
		stuck.finish({ reason: "failed" })
		await advance()
		expect(launch).toHaveBeenCalledTimes(2)
		await owner.shutdown()
	})

	it("bounds shutdown during removal, retaining ownership until an actual exit", async () => {
		const { owner, inventory, launch } = setup([radio])
		const stuck = fakeChild("both")
		launch.mockReturnValueOnce(stuck)
		await advance(0)
		inventory.mockResolvedValue([])
		await advance()
		inventory.mockResolvedValue([replug])
		const done = owner.shutdown()
		await advance(2 * grace)
		expect(await done).toBe(false)
		expect(owner.state.status).toBe("stuck")
		expect(stuck.signal.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]])
		stuck.finish({ reason: "failed" })
		await advance(2 * poll)
		expect(owner.state.status).toBe("stopped")
		expect(launch).toHaveBeenCalledOnce()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("shuts down once even with an outstanding check and a TERM-resistant child", async () => {
		const { owner, inventory, launch } = setup([radio])
		const child = fakeChild("term")
		launch.mockReturnValueOnce(child)
		await advance(0)
		const pending = Promise.withResolvers<string[]>()
		inventory.mockReturnValueOnce(pending.promise)
		await advance()
		const done = owner.shutdown()
		const again = owner.shutdown()
		await advance(grace)
		expect(await done).toBe(true)
		expect(await again).toBe(true)
		pending.resolve([replug])
		await advance()
		expect(child.signal.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]])
		expect(owner.state.status).toBe("stopped")
		expect(launch).toHaveBeenCalledOnce()
		expect(vi.getTimerCount()).toBe(0)
	})
})
