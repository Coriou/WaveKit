import { describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import {
	liveDemodOperatorActivity,
	liveDemodSquelchGates,
	liveDemodTransmissionConfigChanged,
} from "../../../src/core/live-demod-activity.js"
import type { LiveDemodStatus } from "../../../src/core/live-demodulator.js"

interface FakeState {
	running: boolean
	squelch: number
	squelchMode?: "manual" | "auto"
	clientCount: number
	open: boolean
}

function fake(state: FakeState) {
	const emitter = new EventEmitter()
	const source = Object.assign(emitter, {
		getStatus: () =>
			({
				running: state.running,
				sourceId: "rtl0",
				clientCount: state.clientCount,
				config: {
					squelch: state.squelch,
					...(state.squelchMode ? { squelchMode: state.squelchMode } : {}),
				},
			}) as unknown as LiveDemodStatus,
		isSquelchOpen: () => state.open,
	})
	return { source, emitter }
}

describe("liveDemodOperatorActivity", () => {
	const base: FakeState = {
		running: true,
		squelch: -40,
		clientCount: 1,
		open: true,
	}

	it("holds audio when a listener hears an open, gating squelch", () => {
		const { source } = fake(base)
		expect(liveDemodOperatorActivity(source).current()).toEqual({
			audio: true,
			recording: false,
			sourceId: "rtl0",
		})
	})

	it("reads the current engine and listeners without building the public status", () => {
		const { source } = fake(base)
		const config = {
			...source.getStatus().config,
			squelchMode: "open" as const,
		}
		const current = { ...source.getStatus(), config }
		const full = vi.spyOn(source, "getStatus")
		const port = liveDemodOperatorActivity(
			Object.assign(source, { getActivityStatus: () => current }),
		)
		current.engine = "rust"
		expect(port.current().audio).toBe(false)
		current.engine = "csdr"
		expect(port.current().audio).toBe(true)
		current.clientCount = 0
		expect(port.current().audio).toBe(false)
		expect(full).not.toHaveBeenCalled()
	})

	it("does not hold with squelch 0 (open for the whole run)", () => {
		const { source } = fake({ ...base, squelch: 0 })
		expect(liveDemodOperatorActivity(source).current().audio).toBe(false)
	})

	it("holds in auto mode even when the manual threshold is 0", () => {
		const { source } = fake({ ...base, squelch: 0, squelchMode: "auto" })
		expect(liveDemodOperatorActivity(source).current().audio).toBe(true)
	})

	it("does not hold without a listener, when stopped or when closed", () => {
		for (const state of [
			{ ...base, clientCount: 0 },
			{ ...base, running: false },
			{ ...base, open: false },
		]) {
			const { source } = fake(state)
			expect(liveDemodOperatorActivity(source).current().audio).toBe(false)
		}
	})

	it("notifies on squelch, listener and config changes and unsubscribes", () => {
		const { source, emitter } = fake(base)
		const callback = vi.fn()
		const off = liveDemodOperatorActivity(source).onChange(callback)
		emitter.emit("squelch-changed", false)
		emitter.emit("client-connected", "a")
		emitter.emit("client-disconnected", "a")
		emitter.emit("config-changed", {})
		expect(callback).toHaveBeenCalledTimes(4)
		off()
		emitter.emit("squelch-changed", true)
		expect(callback).toHaveBeenCalledTimes(4)
		expect(emitter.listenerCount("squelch-changed")).toBe(0)
	})
})

describe("live demod transmission gating", () => {
	it("gates on auto mode or a non-zero manual threshold", () => {
		expect(liveDemodSquelchGates({ squelch: 0 })).toBe(false)
		expect(liveDemodSquelchGates({ squelch: -40 })).toBe(true)
		expect(liveDemodSquelchGates({ squelch: 0, squelchMode: "manual" })).toBe(
			false,
		)
		expect(liveDemodSquelchGates({ squelch: 0, squelchMode: "auto" })).toBe(
			true,
		)
	})

	it("open gates on csdr (detect-only stage 1) but not on Rust (ungated)", () => {
		const open = { squelch: 0, squelchMode: "open" as const }
		expect(liveDemodSquelchGates(open)).toBe(true)
		expect(liveDemodSquelchGates(open, "csdr")).toBe(true)
		expect(liveDemodSquelchGates(open, "rust")).toBe(false)
		expect(liveDemodSquelchGates({ ...open, squelch: -40 }, "rust")).toBe(false)
		expect(
			liveDemodSquelchGates({ squelch: 0, squelchMode: "auto" }, "rust"),
		).toBe(true)
	})

	it("auto to open keeps the identity on csdr and changes it on Rust", () => {
		const base = {
			sourceId: "rtl0",
			modulation: "nfm" as const,
			bandwidth: 12_500,
			squelchMode: "auto" as const,
		}
		const open = { ...base, squelchMode: "open" as const }
		expect(liveDemodTransmissionConfigChanged(base, open)).toBe(false)
		expect(
			liveDemodTransmissionConfigChanged(base, open, undefined, "csdr"),
		).toBe(false)
		expect(
			liveDemodTransmissionConfigChanged(base, open, undefined, "rust"),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(open, base, undefined, "rust"),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(open, open, undefined, "rust"),
		).toBe(false)
	})

	it("closes on source, modulation, bandwidth, offset or squelch mode only", () => {
		const base = {
			sourceId: "rtl0",
			modulation: "nfm" as const,
			bandwidth: 12_500,
			offsetHz: 0,
			squelchMode: "manual" as const,
		}
		expect(liveDemodTransmissionConfigChanged(base, { ...base })).toBe(false)
		expect(
			liveDemodTransmissionConfigChanged(base, {
				...base,
				squelchMode: "auto",
			}),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(base, {
				...base,
				modulation: "am",
			}),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(base, { ...base, bandwidth: 25_000 }),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(base, { ...base, offsetHz: 12_500 }),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(base, { ...base, sourceId: "rtl1" }),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(
				{ modulation: "nfm", bandwidth: 12_500 },
				{
					modulation: "nfm",
					bandwidth: 12_500,
					offsetHz: 0,
					squelchMode: "manual",
				},
			),
		).toBe(false)
		expect(
			liveDemodTransmissionConfigChanged(
				{ modulation: "nfm", bandwidth: 12_500 },
				{ modulation: "nfm", bandwidth: 12_500, sourceId: "rtl0" },
				"rtl0",
			),
		).toBe(false)
		expect(
			liveDemodTransmissionConfigChanged(
				{ modulation: "nfm", bandwidth: 12_500, sourceId: "rtl0" },
				{ modulation: "nfm", bandwidth: 12_500 },
				"rtl0",
			),
		).toBe(false)
		expect(
			liveDemodTransmissionConfigChanged(
				{ modulation: "nfm", bandwidth: 12_500 },
				{ modulation: "nfm", bandwidth: 12_500, sourceId: "rtl1" },
				"rtl0",
			),
		).toBe(true)
		expect(
			liveDemodTransmissionConfigChanged(
				{ modulation: "nfm", bandwidth: 12_500 },
				{ modulation: "nfm", bandwidth: 12_500, sourceId: "rtl0" },
			),
		).toBe(true)
	})
})
