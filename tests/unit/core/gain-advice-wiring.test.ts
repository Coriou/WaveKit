import { EventEmitter } from "node:events"
import pino from "pino"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WebSocketEventBroadcaster } from "../../../src/api/websocket/events.js"
import type {
	SourceManager,
	SourceCaps,
} from "../../../src/core/source-manager.js"
import { TuningLedger } from "../../../src/core/tuning-ledger.js"
import { TunerController } from "../../../src/core/tuner-controller.js"
import { wireGainAdvice } from "../../../src/core/gain-advice-wiring.js"

const id = "rtl"
const rate = 240000
const high = Buffer.alloc(
	rate * 10,
	Buffer.from(
		Array.from({ length: 256 }, (_, i) => (i < 40 ? 0 : i >= 216 ? 255 : i)),
	),
)
const quiet = Buffer.alloc(rate * 10, 128)
const logger = pino({ level: "silent" })
afterEach(() => vi.useRealTimers())

async function setup(
	agc: boolean | null = false,
	format: SourceCaps["format"] = "U8_IQ",
) {
	vi.useFakeTimers({ now: 0 })
	const caps: SourceCaps = {
		kind: "iq",
		format,
		sampleRate: rate,
		centerFreq: 100000000,
		exclusive: false,
	}
	const sources = Object.assign(new EventEmitter(), {
		tuningLedger: new TuningLedger(),
		getCaps: () => caps,
		isRtlTcpSource: () => true,
		getRtlTcpInfo: () => ({ tunerType: 5, gainCount: 29 }),
		assertTunerCommandActive: () => {},
		writeToSource: vi.fn(() => true),
		updateSourceCaps: vi.fn(),
	})
	const manager = sources as unknown as SourceManager
	const tuner = new TunerController(logger, manager, {
		writeDeclaredTuningOnConnect: false,
	})
	const connection = sources.tuningLedger.connection(id)
	connection.start()
	tuner.initializeSource(id, caps)
	await tuner.setGainMode(id, "manual")
	await tuner.setGain(id, 496)
	if (agc !== null) await tuner.setAgcMode(id, agc)
	const resetAdvice = wireGainAdvice(manager, tuner, () => [0, 364, 496])
	// Production shares the entry point's caps listener.
	expect(sources.listenerCount("caps-changed")).toBe(0)
	sources.on("caps-changed", resetAdvice)
	const ws = new WebSocketEventBroadcaster(logger)
	const broadcast = vi.spyOn(ws, "broadcast")
	tuner.on("state-changed", (sourceId, state) =>
		ws.broadcastTunerStateChanged(sourceId, state),
	)
	const advice = () => tuner.getState(id)?.gainAdvice
	const tick = (n: number, block = high) => {
		for (let i = 0; i < n; i++) {
			sources.emit("data", id, block)
			vi.advanceTimersByTime(5000)
			sources.emit("metrics", id)
		}
	}
	sources.emit("metrics", id)
	sources.writeToSource.mockClear()
	return { sources, tuner, broadcast, advice, tick, connection }
}

describe("tuner gain advice", () => {
	it("publishes only transitions with the same evidence as REST and never writes a command", async () => {
		const { sources, broadcast, advice, tick } = await setup()
		tick(30)
		expect(advice()?.state).toBe("too-high")
		expect(broadcast).toHaveBeenCalledExactlyOnceWith("tuner", {
			type: "tuner:state-changed",
			channel: "tuner",
			data: {
				sourceId: id,
				state: expect.objectContaining({ gainAdvice: advice() }),
			},
		})
		tick(6, quiet)
		expect(advice()).toEqual({ state: "none" })
		expect(broadcast).toHaveBeenCalledTimes(2)
		expect(sources.writeToSource).not.toHaveBeenCalled()
	})

	it("clears before publishing a session end, even before the disconnect event", async () => {
		const { connection, tick, advice, broadcast } = await setup()
		tick(24)
		expect(advice()?.state).toBe("too-high")
		connection.close()
		await Promise.resolve()
		expect(broadcast.mock.calls.at(-1)?.[1]).toMatchObject({
			data: { state: { gainAdvice: { state: "none" } } },
		})
		expect(advice()?.state).toBe("none")
	})

	it("does not keep a stale warning through repeated isolated overloads", async () => {
		const { tick, advice, broadcast } = await setup()
		tick(24)
		expect(advice()?.state).toBe("too-high")
		for (let i = 0; i < 4; i++) {
			tick(5, quiet)
			tick(1)
		}
		expect(advice()?.state).toBe("none")
		expect(broadcast).toHaveBeenCalledTimes(2)
	})

	it.each([
		"frequency",
		"gain",
		"mode",
		"digital",
		"relay",
		"disconnect",
		"caps",
		"gap",
	])("clears immediately on %s and forgets the run", async change => {
		const { sources, tuner, broadcast, advice, tick } = await setup()
		tick(24)
		expect(advice()?.state).toBe("too-high")
		if (change === "frequency") await tuner.setFrequency(id, 101000000)
		if (change === "gain") await tuner.setGain(id, 364)
		if (change === "mode") await tuner.setGainMode(id, "agc")
		if (change === "digital") await tuner.setAgcMode(id, true)
		if (change === "relay") tuner.setControlMode(id, "external")
		if (change === "disconnect") sources.emit("disconnected", id)
		if (change === "caps") sources.emit("caps-changed", id)
		if (change === "gap") sources.emit("intake-gap", id)
		expect(advice()?.state).toBe("none")
		expect(broadcast.mock.calls.at(-1)?.[1]).toMatchObject({
			data: { state: { gainAdvice: { state: "none" } } },
		})
		tick(23)
		expect(advice()?.state).toBe("none")
	})

	it.each(["internal", "relay"])(
		"does not advise from an earlier dB setting after setting gain index via %s",
		async origin => {
			const { tuner, advice, tick } = await setup()
			if (origin === "relay") {
				tuner.applyExternalCommand(id, 0x0d, 0)
				tuner.syncExternalControl(id, false)
			} else await tuner.setTunerGainIndex(id, 0)
			expect(tuner.getState(id)).toMatchObject({ gain: 496, tunerGainIndex: 0 })
			tick(26)
			expect(advice()?.state).toBe("none")
		},
	)

	it("discards earlier samples on a ledger doubt even without an assert write", async () => {
		const { sources, advice, tick } = await setup()
		tick(23)
		sources.tuningLedger.raiseDoubt(id, "frequency", "untracked-retune")
		await Promise.resolve()
		expect(sources.tuningLedger.doubts(id).at(-1)?.reason).toBe(
			"untracked-retune",
		)
		expect(sources.writeToSource).not.toHaveBeenCalled()
		tick(1)
		expect(advice()?.state).toBe("none")
	})

	it("stays silent with either AGC, unknown digital control, no lower gain or non-CU8 input", async () => {
		for (const mode of ["agc", "digital", "unknown", "minimum", "s16"]) {
			const { tuner, advice, tick } = await setup(
				mode === "unknown" ? null : mode === "digital",
				mode === "s16" ? "S16_IQ" : "U8_IQ",
			)
			if (mode === "agc") await tuner.setGainMode(id, "agc")
			if (mode === "minimum") await tuner.setGain(id, 0)
			tick(30)
			expect(advice()?.state, mode).toBe("none")
		}
	})
})
