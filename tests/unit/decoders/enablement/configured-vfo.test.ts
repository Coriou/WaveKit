import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveActivityPolicy } from "../../../../src/decoders/enablement/activity-plan.js"
import { DsdMemory } from "../../../../src/decoders/enablement/dsd-memory.js"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach, expect, it, onTestFinished, vi } from "vitest"
import fc from "fast-check"
import pino from "pino"
import { createDecoderProvenanceIndex } from "../../../../src/decoders/provenance-bindings.js"
import { DecoderManager } from "../../../../src/decoders/manager.js"
import { DecoderRegistry } from "../../../../src/decoders/registry.js"
import { FanoutManager } from "../../../../src/core/fanout-manager.js"
import { TunerController } from "../../../../src/core/tuner-controller.js"
import { toDsdFmeScannerEvent } from "../../../../src/core/scanner/probes/confirm/dsd-fme.js"
import type { SourceManager } from "../../../../src/core/source-manager.js"
import type { ChannelProvider } from "../../../../src/core/channelizer/types.js"
import type { Decoder, DecoderOutput } from "../../../../src/decoders/types.js"
import type {
	EfficiencyGate,
	PlannerVfo,
} from "../../../../src/decoders/enablement/contract.js"
import {
	VFO_SETTLE_MS,
	placementKey,
} from "../../../../src/decoders/enablement/contract.js"
import {
	planPlacements,
	VFO_CHANNEL_TYPES,
} from "../../../../src/decoders/enablement/placement.js"
import { createVfoTracker } from "../../../../src/decoders/enablement/channel-sources.js"
import { FakeSources, RateDecoder, iqCaps } from "../../../mocks/rate-fakes.js"
import type { BandRegion } from "@wavekit/api-types"

let manager: DecoderManager | undefined
afterEach(async () => {
	await manager?.destroy()
	manager = undefined
	vi.useRealTimers()
})

function setup({
	type = "dsd-fme",
	channelizer = true,
	vfo = 446_056_000,
	options = {},
	useChannelizer = false,
	unbound = false,
	activity = false,
	bandRegion,
}: {
	type?: string
	channelizer?: boolean
	vfo?: number | null
	options?: Record<string, unknown>
	useChannelizer?: boolean
	unbound?: boolean
	activity?: boolean
	bandRegion?: BandRegion
} = {}) {
	vi.useFakeTimers()
	const logger = pino({ level: "silent" })
	const sources = new FakeSources()
	sources.caps.set("rtl", { ...iqCaps(2_400_000), centerFreq: 446_100_000 })
	const registry = new DecoderRegistry()
	let decoder!: RateDecoder & Pick<Decoder, "getChannelRequest">
	let optionsOfLastDecoder!: () => Record<string, unknown>
	const startedOffsets: unknown[] = []
	const startedFormats: unknown[] = []
	registry.register(
		type,
		config => {
			decoder = new RateDecoder(config.id, {
				input: "iq",
				output: "text",
				integrationPattern: "pure_consumer",
			})
			Object.assign(decoder, { type, config })
			let applied = { ...config.options }
			optionsOfLastDecoder = () => applied
			const start = decoder.start.bind(decoder)
			decoder.start = async () => {
				startedOffsets.push(applied["offsetHz"])
				startedFormats.push(applied["inputIqFormat"])
				await start()
			}
			decoder.updateOptions = updates => {
				applied = { ...applied, ...updates }
				config.options = applied
			}
			decoder.getChannelRequest = input => ({
				centerHz: (applied["channelHz"] as number) ?? input.centerHz ?? 0,
				bandwidthHz: 12_500,
				transitionHz: 2_500,
				outputRateHz: 48_000,
				format: "cf32",
			})
			return decoder
		},
		{ input: "iq", output: "text", integrationPattern: "pure_consumer" },
	)
	const gate: EfficiencyGate = {
		record: vi.fn(),
		admit: vi.fn<EfficiencyGate["admit"]>(() => ({
			admit: false,
			detail: "budget",
			retryAtMs: Infinity,
		})),
		probation: vi.fn(() => []),
		noteSuspended: vi.fn(),
		forget: vi.fn(),
		view: () => ({ budgetCores: 0, cpuGuardPercent: 90, sources: [] }),
	}
	const initial: PlannerVfo | null =
		vfo === null ? null : { sourceId: "rtl", frequencyHz: vfo }
	manager = new DecoderManager(registry, new FanoutManager(logger), logger, {
		validateVersions: false,
		...(bandRegion
			? { bandRegion: { code: bandRegion, source: "configured" as const } }
			: {}),
		enablement: {
			planner: planPlacements,
			...(activity
				? {
						activity: {
							port: { subscribe: () => () => {}, snapshot: () => [] },
							epochOf: () => null,
							policy: resolveActivityPolicy(undefined, 1.5, "x64", 8),
						},
					}
				: {}),
			gate,
			resolveMode: () => ({ mode: "auto", source: "default" }),
			isCatalogue: () => false,
			unavailable: () => false,
			recheckAvailable: async () => true,
			vfo: () => initial,
			bandplanChannels: () => [],
			maxBandplanChannels: 4,
		},
	})
	manager.setSourceManager(sources as unknown as SourceManager)
	const provider = Object.assign(new EventEmitter(), {
		requestChannel: vi.fn(async () => ({
			ok: true,
			stream: new PassThrough(),
			channelId: "one",
			generation: 1,
			realised: { outputRateHz: 48_000, format: "cf32", groupDelaySamples: 0 },
		})),
		releaseChannel: vi.fn(async () => {}),
		currentGeneration: () => 1,
		retuneChannel: vi.fn(async () => "retuned"),
	})
	if (channelizer)
		manager.setChannelizer(provider as unknown as ChannelProvider)
	manager.createDecoder({
		id: "configured",
		type,
		enabled: true,
		...(unbound ? {} : { sourceId: "rtl" }),
		useChannelizer,
		options,
	})
	return {
		manager,
		provider,
		gate,
		sources,
		options: () => optionsOfLastDecoder(),
		decoder: () => decoder,
		startedOffsets,
		startedFormats,
	}
}

it.each(VFO_CHANNEL_TYPES.filter(type => type !== "multimon-ng"))(
	"configured %s follows VFO without opt-in or band-plan channels",
	async type => {
		const f = setup({ type })
		const centre =
			type === "direwolf"
				? 144_800_000
				: type === "acarsdec"
					? 131_550_000
					: 446_100_000
		f.sources.caps.set("rtl", { ...iqCaps(2_400_000), centerFreq: centre })
		f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: centre })
		await f.manager.startAll()
		expect(f.manager.getStatus("configured")).toMatchObject({
			origin: "config",
			running: true,
			targetFrequenciesHz: [centre],
			placements: [{ reach: "channel", origin: "vfo", channelHz: centre }],
		})
		expect(f.provider.requestChannel).toHaveBeenCalledTimes(1)
		expect(f.gate.admit).not.toHaveBeenCalled()
		f.manager.notifyBandplansChanged()
		await vi.advanceTimersByTimeAsync(350)
		expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
			centre,
		])
		expect(f.gate.probation).toHaveBeenLastCalledWith([], expect.any(Number))
	},
)

it.each([true, false])(
	"no VFO retains capture centre with channelizer %s",
	async channelizer => {
		const f = setup({ channelizer, vfo: null })
		await f.manager.startAll()
		expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
			446_100_000,
		])
	},
)

const pinnedPager = (unbound: boolean) =>
	setup({
		type: "multimon-ng",
		channelizer: false,
		options: { channelHz: 150_100_000 },
		unbound,
	})
const good = { ...iqCaps(2_400_000), centerFreq: 150_000_000 }
const bad = [
	{ ...good, centerFreq: 150_100_000, format: "S16_IQ" },
	{ ...good, centerFreq: 150_100_000, kind: "audio_pcm", format: "S16LE" },
] as const

it.each(bad)(
	"skips a closer $format source at startup and when it joins",
	async caps => {
		const f = pinnedPager(true)
		f.sources.caps.set("rtl", good)
		f.sources.caps.set("other", caps)
		await f.manager.startAll()
		expect(f.manager.getStatus("configured")).toMatchObject({
			running: true,
			sourceId: "rtl",
			placements: [{ sourceId: "rtl" }],
		})
		f.sources.caps.set("new", caps)
		f.sources.emit("connected", "new")
		await vi.advanceTimersByTimeAsync(350)
		expect(f.decoder().starts).toBe(1)
		expect(f.sources.assignments.get("configured")).toBe("rtl")
	},
)

it.each([true, false])(
	"explains incompatible receiver, unbound=%s",
	async unbound => {
		const f = pinnedPager(unbound)
		f.sources.caps.set("rtl", bad[0])
		if (!unbound) f.sources.caps.set("other", good)
		await f.manager.startAll()
		expect(f.manager.getStatus("configured")).toMatchObject({
			running: false,
			placements: [],
			suspension: { reasonCode: "unsupported-input-format" },
			lastError: { message: expect.stringContaining("U8_IQ") },
		})
		expect(f.sources.assignments.size).toBe(0)
		f.sources.caps.set("rtl", good)
		f.sources.emit("caps-changed", "rtl", good)
		await vi.advanceTimersByTimeAsync(350)
		expect(f.manager.getStatus("configured")?.running).toBe(true)
		expect(f.manager.getStatus("configured")?.lastError).toBeUndefined()
	},
)

it("explains a wrong source kind before reserving it", async () => {
	const f = pinnedPager(false)
	f.sources.caps.set("rtl", bad[1])
	await f.manager.startAll()
	expect(f.manager.getStatus("configured")).toMatchObject({
		running: false,
		suspension: { reasonCode: "unsupported-input-kind" },
		lastError: { message: expect.stringContaining("IQ") },
	})
	expect(f.sources.assignments.size).toBe(0)
})

it("waits for the first tune and forgets a lost capture centre", async () => {
	const f = pinnedPager(false)
	f.sources.caps.set("rtl", iqCaps(2_400_000))
	await f.manager.startAll()
	const waiting = {
		running: false,
		desiredRunning: true,
		suspended: true,
		placements: [],
		suspension: { reasonCode: "source-rate-unknown" },
	}
	expect(f.manager.getStatus("configured")).toMatchObject(waiting)
	expect(f.decoder().starts).toBe(0)
	f.sources.setCenter("rtl", 150_000_000)
	await vi.advanceTimersByTimeAsync(350)
	expect(f.startedOffsets).toEqual([100_000])
	expect(f.options()["inputCenterFreq"]).toBe(150_000_000)

	f.sources.setCenter("rtl", undefined)
	await vi.advanceTimersByTimeAsync(350)
	expect(f.manager.getStatus("configured")).toMatchObject(waiting)
	expect(f.options()["inputCenterFreq"]).toBeUndefined()
	expect(f.decoder().input).toBeNull()

	f.sources.setCenter("rtl", 150_125_000)
	await vi.advanceTimersByTimeAsync(350)
	expect(f.startedOffsets).toEqual([100_000, -25_000])
	expect(f.manager.getStatus("configured")?.running).toBe(true)
})

it("closes only announced raw calls on retune, without buffered evidence or audio", async () => {
	const channelHz = 446_125_000
	const f = setup({ options: { channelHz }, channelizer: false })
	const outputs: DecoderOutput[] = []
	const activity: DecoderOutput[] = []
	f.manager.on("decoder:output", (_id, out) => outputs.push(out))
	f.manager.setActivityPublisher((_id, _type, out) => activity.push(out))
	await f.manager.startAll()
	const decoder = f.decoder()
	const send = (type: "call_start" | "call_end", data: object) =>
		decoder.emit("output", {
			decoder: decoder.id,
			type,
			timestamp: new Date(),
			data,
		})
	const start = {
		callId: "open",
		protocol: "p25p1",
		startedAt: new Date().toISOString(),
		talkgroup: 12,
		source: 34,
	}
	send("call_start", { ...start, callId: "done" })
	send("call_end", { ...start, callId: "done" })
	send("call_start", start)
	const stop = decoder.stop.bind(decoder)
	decoder.stop = async () => {
		const end = {
			...start,
			endedAt: new Date().toISOString(),
			duration: 300,
			talkgroup: 99,
			frequencyHz: 446_150_000,
			clearEvidence: true,
			encryptionKnown: true,
			wavFile: "old.wav",
			flags: { timeout: true },
		}
		send("call_start", { ...start, callId: "buffered" })
		send("call_end", { ...end, callId: "buffered" })
		send("call_end", { ...end, callId: "done" })
		send("call_end", { ...end, flags: { wavFileUpdate: true } })
		send("call_end", end)
		send("call_end", end)
		await stop()
	}
	f.sources.setCenter("rtl", 446_150_000)
	await vi.advanceTimersByTimeAsync(350)
	decoder.stop = stop
	expect(decoder.starts).toBe(2)
	expect(outputs).toHaveLength(4)
	const closed = outputs[3]!
	expect(closed.type).toBe("call_end")
	expect(closed.data).toEqual({
		...start,
		endedAt: expect.any(String),
		duration: 300,
		encryptionKnown: false,
		flags: { retuned: true, encrypted: false, timeout: true },
	})
	expect(toDsdFmeScannerEvent(outputs[1]!)).not.toBeNull()
	expect(toDsdFmeScannerEvent(closed)).toBeNull()
	expect(closed.provenanceBinding).toEqual({ sourceId: "rtl", channelHz })
	expect(JSON.stringify(closed)).not.toContain("provenanceBinding")
	expect(activity).toEqual(outputs)
	send("call_start", { ...start, callId: "fresh" })
	expect(outputs).toHaveLength(5)
})

it.each(["centre", "rate", "return"])(
	"cuts stale raw IQ and drops buffered evidence on %s changes",
	async change => {
		const f = setup({
			options: { channelHz: 446_125_000 },
			channelizer: false,
			activity: true,
		})
		const dir = await mkdtemp(join(tmpdir(), "raw-pin-"))
		const note = vi.spyOn(DsdMemory.prototype, "note")
		onTestFinished(async () => {
			note.mockRestore()
			await rm(dir, { recursive: true })
		})
		await f.manager.loadDigitalMemory(dir)
		const output = vi.fn()
		f.manager.on("decoder:output", output)
		await f.manager.startAll()
		const send = () => {
			f.decoder().emit("link", {
				protocol: "dmr",
				at: 1,
				crcErr: false,
				verified: true,
			})
			f.decoder().emit("output", {
				decoder: "configured",
				timestamp: new Date(),
				type: "message",
				data: {},
			})
		}
		expect(f.decoder().input).not.toBeNull()
		if (change === "rate") f.sources.setRate("rtl", 2_048_000)
		else f.sources.setCenter("rtl", 446_150_000)
		if (change === "return") f.sources.setCenter("rtl", 446_100_000)
		send()
		expect(f.decoder().input).toBeNull()
		expect(f.manager.probeEligibility("configured")?.running).toBe(false)
		expect(output).not.toHaveBeenCalled()
		expect(note).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(350)
		expect(f.decoder().starts).toBe(2)
		expect(f.decoder().input).not.toBeNull()
		expect(f.startedOffsets[1]).toBe(change === "centre" ? -25_000 : 25_000)
		send()
		expect(output).toHaveBeenCalledTimes(1)
		expect(note).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ hz: 446_125_000 }),
		)
	},
)

it.each([false, true])(
	"keeps the second raw pin publishing when the first restart fails (persistent=%s)",
	async persistent => {
		const f = pinnedPager(false)
		f.sources.caps.set("rtl", good)
		const first = f.decoder()
		f.manager.createDecoder({
			id: "second",
			type: "multimon-ng",
			enabled: true,
			sourceId: "rtl",
			useChannelizer: false,
			options: { channelHz: 150_125_000 },
		})
		const second = f.decoder()
		const output = vi.fn()
		f.manager.on("decoder:output", output)
		await f.manager.startAll()
		expect([first.starts, second.starts]).toEqual([1, 1])

		first.failStart = true
		f.sources.setCenter("rtl", 150_025_000)
		await vi.advanceTimersByTimeAsync(300)
		expect(first.starts).toBe(2)
		expect(f.manager.getStatus(first.id)?.health).toBe("restarting")
		const publish = () => {
			expect(second.input).not.toBeNull()
			second.emit("output", {
				decoder: second.id,
				timestamp: new Date(),
				type: "message",
				data: {},
			})
			expect(output).toHaveBeenCalledWith(second.id, expect.anything())
			output.mockClear()
		}
		publish()

		first.failStart = persistent
		// A second move during backoff cannot force an early retry.
		f.sources.setCenter("rtl", 150_050_000)
		await vi.advanceTimersByTimeAsync(1999)
		expect(first.starts).toBe(2)
		expect(second.starts).toBe(3)
		publish()
		await vi.advanceTimersByTimeAsync(1)
		expect(first.starts).toBe(3)
		expect(first.running).toBe(!persistent)
		if (persistent) {
			await vi.advanceTimersByTimeAsync(3999)
			expect(first.starts).toBe(3)
			await vi.advanceTimersByTimeAsync(1)
			expect(first.starts).toBe(4)
		}
		publish()
	},
)

function provenance(f: ReturnType<typeof setup>) {
	const getState = () => ({
		frequency: f.sources.getCaps("rtl")!.centerFreq!,
		sampleRate: 2_400_000,
		controlMode: "internal" as const,
		directSampling: "off" as const,
	})
	const tuner = Object.assign(new EventEmitter(), { getState })
	const index = createDecoderProvenanceIndex(f.manager, () => "rtl", tuner)
	onTestFinished(() => index.dispose())
	return { index, tuner }
}

it("tracks a placed raw offset without reading status again on retune", async () => {
	const f = setup({
		type: "multimon-ng",
		channelizer: false,
		options: { offsetHz: 25_000 },
	})
	f.sources.caps.set("rtl", good)
	const { index, tuner } = provenance(f)
	await f.manager.startAll()
	expect(f.manager.getStatus("configured")?.placements).toMatchObject([
		{ reach: "raw", primary: true },
	])
	const status = vi.spyOn(f.manager, "getStatus")
	f.sources.setCenter("rtl", 150_050_000)
	tuner.emit("state-changed", "rtl", tuner.getState())
	expect(
		index.lookup("configured", { sourceId: "rtl", channelHz: null })
			?.targetFrequenciesHz,
	).toEqual([150_075_000])
	expect(status).not.toHaveBeenCalled()
})

it.each(["recording", "sdrpp-network"] as const)(
	"keeps the declared raw IQ offset without tuner proof for %s",
	async sourceType => {
		const f = setup({
			type: "multimon-ng",
			channelizer: false,
			options: { offsetHz: 25_000 },
		})
		f.sources.caps.set("rtl", good)
		const tuner = new TunerController(
			pino({ level: "silent" }),
			f.sources as unknown as SourceManager,
		)
		tuner.initializeSource("rtl", good, sourceType)
		expect(tuner.getState("rtl")).toBeUndefined()
		const index = createDecoderProvenanceIndex(f.manager, () => "rtl", tuner)
		onTestFinished(() => index.dispose())
		await f.manager.startAll()
		expect(f.manager.getStatus("configured")).toMatchObject({
			running: true,
			placements: [{ reach: "raw", primary: true }],
			targetFrequenciesHz: [150_025_000],
		})
		expect(
			index.lookup("configured", { sourceId: "rtl", channelHz: null }),
		).toMatchObject({
			targetFrequenciesHz: [150_025_000],
			tuningTrust: "unverified",
		})
	},
)

it("discards a retired channel worker binding", async () => {
	const f = setup({
		useChannelizer: true,
		options: { channelsHz: [446_100_000, 446_125_000] },
	})
	const { index } = provenance(f)
	await f.manager.startAll()
	const worker = placementKey("configured", "rtl", "channel", 446_125_000)
	expect(index.lookup(worker)).not.toBeNull()
	await f.manager.removeDecoder(worker)
	expect(index.lookup(worker)).toBeNull()
})

it("keeps a raw channelHz fixed across capture moves, overriding offsetHz", async () => {
	const f = setup({
		channelizer: false,
		options: { channelHz: 446_125_000, offsetHz: 6_000 },
	})
	await f.manager.startAll()
	expect(f.startedOffsets).toEqual([25_000])
	f.sources.setCenter("rtl", 446_150_000)
	await vi.advanceTimersByTimeAsync(350)
	expect(f.startedOffsets).toEqual([25_000, -25_000])
	expect(f.manager.getStatus("configured")).toMatchObject({
		targetFrequenciesHz: [446_125_000],
		placements: [{ reach: "raw", channelHz: 446_125_000 }],
	})
})

it("raw fallback shifts exactly to the VFO and resets when VFO disappears", async () => {
	const f = setup({ channelizer: false })
	await f.manager.startAll()
	expect(f.options()["offsetHz"]).toBe(-44_000)
	expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
		446_056_000,
	])
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 446_075_000 })
	await vi.advanceTimersByTimeAsync(350)
	expect(f.options()["offsetHz"]).toBe(-25_000)
	f.manager.notifyVfoSettled(null)
	await vi.advanceTimersByTimeAsync(350)
	expect(f.options()["offsetHz"]).toBe(0)
	expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
		446_100_000,
	])
})

it.each([
	{ channelHz: 446_025_000 },
	{ offsetHz: -75_000 },
	{ frequency: 446_025_000 },
	{ frequencies: [446_025_000] },
])("explicit options stay fixed: %j", async options => {
	const f = setup({ options })
	await f.manager.startAll()
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 446_075_000 })
	await vi.advanceTimersByTimeAsync(350)
	expect(f.manager.getStatus("configured")?.placements?.[0]?.origin).toBe(
		"configured",
	)
	// Raw compatibility is retained unless channelizer use was explicitly requested.
	expect(f.decoder().starts).toBe(1)
})

it("VFO drag settles once and retunes the primary channel without restarting", async () => {
	const f = setup()
	await f.manager.startAll()
	const tracker = createVfoTracker({
		now: () => Date.now(),
		setTimer: (fn, ms) => {
			const timer = setTimeout(fn, ms)
			return { cancel: () => clearTimeout(timer) }
		},
		onSettled: vfo => f.manager.notifyVfoSettled(vfo),
	})
	for (const frequencyHz of [446_060_000, 446_065_000, 446_070_000]) {
		tracker.update({ sourceId: "rtl", frequencyHz })
		await vi.advanceTimersByTimeAsync(100)
	}
	await vi.advanceTimersByTimeAsync(VFO_SETTLE_MS - 101)
	expect(f.provider.retuneChannel).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(351)
	expect(f.provider.retuneChannel).toHaveBeenCalledExactlyOnceWith(
		"rtl",
		"one",
		446_070_000,
	)
	expect(f.decoder().starts).toBe(1)
	expect(f.provider.requestChannel).toHaveBeenCalledTimes(1)
	expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
		446_070_000,
	])
	tracker.dispose()
})

// Feature: decoder-enablement, Property 15: Configured channel follows VFO
// Validates: Requirements 3.11, 3.12, 4.9, 5.5
it("any in-span configured channel reports exactly its VFO", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: -900_000, max: 900_000 }),
			fc.boolean(),
			async (offset, channelizer) => {
				const hz = 446_100_000 + offset
				const f = setup({ vfo: hz, channelizer })
				await f.manager.startAll()
				expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
					hz,
				])
				expect(f.gate.admit).not.toHaveBeenCalled()
				await f.manager.destroy()
				manager = undefined
			},
		),
		{ numRuns: 100 },
	)
})

it("an explicit channel stays the sole channel when channelizer use is enabled", async () => {
	const f = setup({ useChannelizer: true, options: { channelHz: 446_025_000 } })
	await f.manager.startAll()
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 446_075_000 })
	await vi.advanceTimersByTimeAsync(350)
	expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
		446_025_000,
	])
	expect(f.manager.getStatus("configured")?.placements).toHaveLength(1)
	expect(f.provider.retuneChannel).not.toHaveBeenCalled()
})

it("a refused primary retune closes and reopens once after the debounce", async () => {
	const f = setup()
	await f.manager.startAll()
	f.provider.retuneChannel.mockResolvedValue("refused")
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 446_075_000 })
	await vi.advanceTimersByTimeAsync(350)
	expect(f.provider.retuneChannel).toHaveBeenCalledTimes(1)
	expect(f.provider.requestChannel).toHaveBeenCalledTimes(2)
	expect(f.decoder().starts).toBe(2)
	expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
		446_075_000,
	])
})

it("raw fallback rebuilds the active DSP offset when capture centre moves under a fixed VFO", async () => {
	const f = setup({ channelizer: false })
	await f.manager.startAll()
	expect(f.startedOffsets).toEqual([-44_000])
	for (const centre of [446_150_000, 446_175_000, 446_200_000]) {
		f.sources.caps.set("rtl", { ...iqCaps(2_400_000), centerFreq: centre })
		f.manager.notifyBandplansChanged()
	}
	await vi.advanceTimersByTimeAsync(299)
	expect(f.startedOffsets).toEqual([-44_000])
	await vi.advanceTimersByTimeAsync(51)
	expect(f.startedOffsets).toEqual([-44_000, -144_000])
	expect(f.manager.getStatus("configured")?.targetFrequenciesHz).toEqual([
		446_056_000,
	])
})

it("losing the channelizer rebuilds the audio frontend for raw CU8 instead of retaining channel cf32", async () => {
	const f = setup()
	await f.manager.startAll()
	expect(f.startedFormats).toEqual(["cf32"])
	f.manager.setChannelizer(null)
	await vi.advanceTimersByTimeAsync(350)
	expect(f.startedFormats.at(-1)).toBe("cu8")
	expect(f.startedOffsets.at(-1)).toBe(-44_000)
	expect(f.manager.getStatus("configured")).toMatchObject({
		running: true,
		targetFrequenciesHz: [446_056_000],
		placements: [{ reach: "raw" }],
	})
})

// 3.18: a configured pager decoder without channels takes every paging raster
// channel in the usable window, not the VFO alone.
it("configured multimon-ng places the French paging raster, nearest the centre first", async () => {
	const f = setup({ type: "multimon-ng", vfo: 466_103_300 })
	f.sources.caps.set("rtl", { ...iqCaps(1_024_000), centerFreq: 466_103_300 })
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 466_103_300 })
	await f.manager.startAll()
	const status = f.manager.getStatus("configured")
	const channels = (status?.placements ?? []).map(p => p.channelHz)
	expect(status?.placements?.every(p => p.origin === "bandplan")).toBe(true)
	// 466.025-466.230 MHz at 6.25 kHz: 33 channels, all inside +-409.6 kHz.
	expect(channels).toHaveLength(33)
	expect(channels).toEqual(
		expect.arrayContaining([466_100_000, 466_112_500, 466_156_250]),
	)
	expect(channels[0]).toBe(466_106_250)
	expect(channels).not.toContain(466_103_300)
	// The setup's gate refuses everything: only the primary (exempt, YAML)
	// starts; the 32 generated secondaries are asked and refused.
	const gated = vi
		.mocked(f.gate.admit)
		.mock.calls.map(([placement]) => placement.channelHz)
	expect(new Set(gated)).toEqual(new Set(channels.slice(1)))
	expect(gated).not.toContain(466_106_250)
	expect(f.provider.requestChannel).toHaveBeenCalledTimes(1)
})

// 3.18 band: multimon-ng's built-in band is its region's paging ranges.
it("configured multimon-ng is out of band at 1090 MHz", async () => {
	const f = setup({ type: "multimon-ng", vfo: 1_090_000_000 })
	f.sources.caps.set("rtl", { ...iqCaps(2_400_000), centerFreq: 1_090_000_000 })
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 1_090_000_000 })
	await f.manager.startAll()
	const status = f.manager.getStatus("configured")
	expect(status?.running).toBe(false)
	expect(status?.bandAssessment).toMatchObject({
		verdict: "out-of-band",
		basis: "region-default",
		region: { code: "EU" },
	})
	expect(status?.suspension?.reasonCode).toBe("frequency-out-of-band")
	expect(status?.placements ?? []).toEqual([])
	expect(f.provider.requestChannel).not.toHaveBeenCalled()
})

it("configured multimon-ng runs in band on the French paging band", async () => {
	const f = setup({ type: "multimon-ng", vfo: 466_100_000 })
	f.sources.caps.set("rtl", { ...iqCaps(1_024_000), centerFreq: 466_100_000 })
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 466_100_000 })
	await f.manager.startAll()
	const status = f.manager.getStatus("configured")
	expect(status?.running).toBe(true)
	expect(status?.bandAssessment?.verdict).toBe("in-band")
	expect(status?.placements?.[0]).toMatchObject({ channelHz: 466_100_000 })
})

async function multimonAt(
	hz: number,
	modes: readonly string[] | undefined,
	rate = 2_400_000,
	bandRegion?: BandRegion,
) {
	const f = setup({
		type: "multimon-ng",
		vfo: hz,
		...(modes ? { options: { modes: [...modes] } } : {}),
		...(bandRegion ? { bandRegion } : {}),
	})
	f.sources.caps.set("rtl", { ...iqCaps(rate), centerFreq: hz })
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: hz })
	await f.manager.startAll()
	return { f, status: f.manager.getStatus("configured") }
}

// Paging modes plus AFSK1200 and DTMF: the union of their band-plan services.
const MIXED = [
	"POCSAG512",
	"POCSAG1200",
	"POCSAG2400",
	"FLEX",
	"AFSK1200",
	"DTMF",
]

it.each([
	[["POCSAG1200"]],
	[["POCSAG512", "POCSAG1200", "POCSAG2400", "FLEX"]],
	[undefined],
	[["not-a-mode"]],
])(
	"paging-only multimon-ng (modes %j) is suspended out of band at 1090 MHz",
	async modes => {
		const { f, status } = await multimonAt(1_090_000_000, modes)
		expect(status?.running).toBe(false)
		expect(status?.bandAssessment?.verdict).toBe("out-of-band")
		expect(status?.suspension?.reasonCode).toBe("frequency-out-of-band")
		expect(f.provider.requestChannel).not.toHaveBeenCalled()
	},
)

// R3: EAS is heard on the US/Canadian weather radio band and FSK9600 on the
// amateur 2 m / 70 cm plans (ITU-wide ranges where the catalogue has none).
it.each([
	[["EAS"], 1_090_000_000, "US"],
	[["EAS"], 162_475_000, "EU"],
	[["EAS"], 1_090_000_000, "JP"],
	[["FSK9600"], 1_090_000_000, "EU"],
	[["FSK9600"], 162_475_000, "JP"],
	[["EAS", "DTMF"], 868_950_000, "EU"],
	[["AFSK1200", "EAS"], 1_090_000_000, "US"],
] as const)(
	"multimon-ng with modes %j is suspended out of band at %d Hz in %s",
	async (modes, hz, region) => {
		const { f, status } = await multimonAt(hz, modes, 2_400_000, region)
		expect(status?.running).toBe(false)
		expect(status?.bandAssessment?.verdict).toBe("out-of-band")
		expect(status?.suspension?.reasonCode).toBe("frequency-out-of-band")
		expect(f.provider.requestChannel).not.toHaveBeenCalled()
	},
)

it.each([
	[["EAS"], 162_475_000, "US"],
	[["EAS"], 162_550_000, "CA"],
	[["FSK9600"], 432_500_000, "EU"],
	[["FSK9600"], 145_050_000, "US"],
	[["FSK9600"], 144_660_000, "JP"],
	[["AFSK1200"], 145_825_000, "AU"],
	[["AFSK1200"], 437_800_000, "EU"],
	[["POCSAG1200", "AFSK1200"], 931_000_000, "US"],
	[["AFSK1200", "EAS"], 162_400_000, "US"],
] as const)(
	"multimon-ng with modes %j is admitted in band at %d Hz in %s",
	async (modes, hz, region) => {
		const { status } = await multimonAt(hz, modes, 2_400_000, region)
		expect(status?.running).toBe(true)
		expect(status?.bandAssessment?.verdict).toBe("in-band")
		expect(status?.suspension).toBeUndefined()
	},
)

// R3: AFSK1200 is heard on APRS, amateur and satellite packet ranges, DTMF on analog FM voice ranges and
// POCSAG/FLEX on paging ranges; elsewhere the decoder is out of band.
it.each([
	[["AFSK1200"], 1_090_000_000],
	[["AFSK1200"], 868_950_000],
	[["AFSK1200"], 162_475_000],
	[["DTMF"], 1_090_000_000],
	[["DTMF"], 868_950_000],
	[["AFSK1200", "DTMF"], 868_950_000],
	[MIXED, 1_090_000_000],
	[MIXED, 868_950_000],
] as const)(
	"multimon-ng with modes %j is suspended out of band at %d Hz",
	async (modes, hz) => {
		const { f, status } = await multimonAt(hz, modes)
		expect(status?.running).toBe(false)
		expect(status?.bandAssessment?.verdict).toBe("out-of-band")
		expect(status?.suspension?.reasonCode).toBe("frequency-out-of-band")
		expect(f.provider.requestChannel).not.toHaveBeenCalled()
	},
)

it.each([
	[["AFSK1200"], 144_800_000],
	[["AFSK1200", "POCSAG1200"], 144_800_000],
	[["DTMF"], 432_500_000],
	[["DTMF"], 156_800_000],
	[MIXED, 432_500_000],
] as const)(
	"multimon-ng with modes %j is admitted in band at %d Hz",
	async (modes, hz) => {
		const { status } = await multimonAt(hz, modes)
		expect(status?.running).toBe(true)
		expect(status?.bandAssessment?.verdict).toBe("in-band")
		expect(status?.suspension).toBeUndefined()
	},
)

// R3: every region publishes a 2 m APRS channel, so AFSK1200 is in band there
// and suspended at 1090 MHz everywhere (never an unknown band).
it.each([
	["EU", 144_800_000],
	["US", 144_390_000],
	["CA", 144_390_000],
	["AU", 145_175_000],
	["NZ", 144_575_000],
	["JP", 144_660_000],
	["CN", 144_640_000],
] as const)(
	"multimon-ng AFSK1200 in %s: in band at %d Hz, out of band at 1090 MHz",
	async (region, aprsHz) => {
		const away = await multimonAt(
			1_090_000_000,
			["AFSK1200"],
			2_400_000,
			region,
		)
		expect(away.status?.running).toBe(false)
		expect(away.status?.bandAssessment?.verdict).toBe("out-of-band")
		expect(away.status?.bandAssessment?.region?.code).toBe(region)
		expect(away.status?.suspension?.reasonCode).toBe("frequency-out-of-band")
		await manager?.destroy()
		manager = undefined
		const home = await multimonAt(aprsHz, ["AFSK1200"], 2_400_000, region)
		expect(home.status?.running).toBe(true)
		expect(home.status?.bandAssessment?.verdict).toBe("in-band")
	},
)

it.each([
	[["AFSK1200", "DTMF"], false],
	[["AFSK1200", "DTMF"], true],
	[["POCSAG1200"], false],
	[["POCSAG1200"], true],
	[undefined, false],
] as const)(
	"an explicit channel pin overrides the mode band check of %j at 868.95 MHz (configured band: %s)",
	async (modes, withBand) => {
		const hz = 868_950_000
		const f = setup({
			type: "multimon-ng",
			vfo: hz,
			options: { ...(modes ? { modes: [...modes] } : {}), channelHz: hz },
		})
		if (withBand) f.decoder().band = { targetsHz: [hz], basis: "configured" }
		f.sources.caps.set("rtl", { ...iqCaps(2_400_000), centerFreq: hz })
		f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: hz })
		await f.manager.startAll()
		const status = f.manager.getStatus("configured")
		expect(status?.bandAssessment?.verdict).toBe(
			withBand ? "in-band" : "unknown",
		)
		expect(status?.running).toBe(true)
		expect(status?.suspension).toBeUndefined()
		expect(status?.placements).toEqual([
			expect.objectContaining({ origin: "configured", primary: true }),
		])
	},
)

it("a mixed mode set covers the paging raster where a paging band is in view", async () => {
	const { f, status } = await multimonAt(466_103_300, MIXED, 1_024_000)
	expect(status?.running).toBe(true)
	expect(status?.bandAssessment?.verdict).toBe("in-band")
	const channels = (status?.placements ?? []).map(p => p.channelHz)
	expect(channels).toHaveLength(33)
	expect(status?.placements?.every(p => p.origin === "bandplan")).toBe(true)
	expect(channels[0]).toBe(466_106_250)
	expect(f.provider.requestChannel).toHaveBeenCalledTimes(1)
})

it("a mode set without a paging mode keeps the VFO channel inside a paging band", async () => {
	const { status } = await multimonAt(466_103_300, ["DTMF"], 1_024_000)
	expect(status?.running).toBe(true)
	expect(status?.placements).toEqual([
		expect.objectContaining({ origin: "vfo", channelHz: 466_103_300 }),
	])
})

it("a band override keeps multimon-ng running at 1090 MHz", async () => {
	const f = setup({ type: "multimon-ng", vfo: 1_090_000_000 })
	f.sources.caps.set("rtl", { ...iqCaps(2_400_000), centerFreq: 1_090_000_000 })
	f.manager.notifyVfoSettled({ sourceId: "rtl", frequencyHz: 1_090_000_000 })
	await f.manager.startAll()
	expect(f.manager.getStatus("configured")?.running).toBe(false)
	await f.manager.setBandOverride("configured", {
		rangesHz: [{ minHz: 1_089_000_000, maxHz: 1_091_000_000 }],
	})
	await vi.advanceTimersByTimeAsync(3_000)
	const status = f.manager.getStatus("configured")
	expect(status?.bandAssessment).toMatchObject({
		verdict: "in-band",
		basis: "override",
	})
	expect(status?.running).toBe(true)
})

it("a channelised IQ decoder reports the decoder input its own pipeline makes of the channel", async () => {
	const f = setup({
		type: "dumpvdl2",
		vfo: 446_100_000,
		useChannelizer: true,
		options: { channelHz: 446_100_000 },
	})
	const decoder = f.decoder()
	decoder.getChannelRequest = input => ({
		centerHz: input.centerHz ?? 0,
		bandwidthHz: 40_000,
		transitionHz: 2_500,
		outputRateHz: 48_000,
		format: "cf32",
	})
	decoder.getRateRequirements = () => undefined
	// Like dumpvdl2 (a 512 kHz channel resampled to 525 kHz): the channel rate
	// is converted once more before the process reads it.
	decoder.getRateAdapter = input => ({
		adaptation:
			input.sampleRateHz === 48_000 ? "resample" : "integer-decimation",
		frontendRateHz: input.sampleRateHz === 48_000 ? 52_500 : 48_000,
		decoderInputKind: "iq",
		decoderInputRateHz: 52_500,
		decoderInputFormat: "u8",
	})
	await f.manager.startAll()
	const status = f.manager.getStatus("configured")
	expect(status?.running).toBe(true)
	expect(f.provider.requestChannel).toHaveBeenCalledTimes(1)
	expect(status?.rateAssessment).toMatchObject({
		adaptation: "resample",
		frontendRateHz: 48_000,
		decoderInputKind: "iq",
		decoderInputRateHz: 52_500,
	})
})
