import pino from "pino"
import { expect, it } from "vitest"
import { createActivityIngress } from "../../../src/core/activity/ingress.js"
import type { DecodeEnvelope } from "../../../src/core/activity/types.js"
import { FanoutManager } from "../../../src/core/fanout-manager.js"
import type { SourceManager } from "../../../src/core/source-manager.js"
import {
	DSD_FME_CAPS,
	DsdFmeDecoder,
} from "../../../src/decoders/builtin/dsd-fme.js"
import { DecoderManager } from "../../../src/decoders/manager.js"
import { DecoderRegistry } from "../../../src/decoders/registry.js"
import { FakeSources, iqCaps } from "../../mocks/rate-fakes.js"
import { T0 } from "./dsd-fme-call-first-helpers.js"

const logger = pino({ level: "silent" })
const centre = 446_000_000
const rate = 1_024_000

it.each([
	{ options: {}, expected: centre },
	{ options: { offsetHz: -6250 }, expected: centre - 6250 },
	{
		options: { channelHz: centre + 12500, offsetHz: -6250 },
		expected: centre + 12500,
	},
	{ options: { offsetHz: 6250 }, expected: null },
])(
	"freezes the main decoder's first sync on $expected Hz across live retunes",
	async ({ options, expected }) => {
		let now = T0
		const sources = new FakeSources()
		sources.rtlTcp.add("rtl")
		let frequency: number | null = 150_000_000
		const tune = (hz: number | null) => {
			frequency = hz
			sources.caps.set("rtl", {
				...iqCaps(rate),
				centerFreq: hz ?? 150_000_000,
			})
		}
		tune(frequency)
		Object.assign(sources, {
			tuningLedger: {
				trustNow: () => ({
					frequency,
					sampleRate: rate,
					trust: frequency === null ? "unverified" : "commanded",
				}),
			},
		})
		const registry = new DecoderRegistry()
		registry.register(
			"dsd-fme",
			config =>
				new DsdFmeDecoder(config, logger, { mono: () => now, wall: () => now }),
			DSD_FME_CAPS,
		)
		const fanout = new FanoutManager(logger)
		const manager = new DecoderManager(registry, fanout, logger, {
			validateVersions: false,
		})
		try {
			manager.setSourceManager(sources as unknown as SourceManager)
			const adapter = manager.createDecoder({
				id: "dsd-fme",
				type: "dsd-fme",
				enabled: true,
				sourceId: "rtl",
				frequencies: [150_000_000],
				options,
			})
			const seen: DecodeEnvelope[] = []
			const ingress = createActivityIngress({
				logger,
				sink: envelope => seen.push(envelope),
				resolveProvenance: () => ({
					sourceId: "rtl",
					targetFrequenciesHz: [frequency ?? 150_000_000],
					tuningTrust: "unverified",
				}),
			})
			manager.setActivityPublisher(ingress.publish)
			const parser = adapter as unknown as {
				handleOutputLine(line: string): void
				checkCallTimeoutAsync(): void
			}
			const sync = (ms: number) => {
				now = T0 + ms
				parser.handleOutputLine("03:04:05 Sync: +DSTAR VOICE ")
			}
			tune(expected === null ? null : centre)
			sync(17)
			// The second sync creates the call and backdates it to the first.
			tune(455_000_000)
			sync(437)
			sync(857)
			tune(460_000_000)
			now = T0 + 8000
			parser.checkCallTimeoutAsync()
			tune(470_000_000)
			expect(ingress.counters().buildFailures).toBe(0)
			const calls = seen.filter(e => e.outputType.startsWith("call_"))
			expect(calls.map(e => e.outputType)).toEqual(["call_start", "call_end"])
			for (const call of calls) {
				expect(call.decodedData).toMatchObject({
					startedAt: new Date(T0 + 17).toISOString(),
				})
				expect(call.provenance.sourceId).toBe("rtl")
				expect(call.provenance.frequency?.hz ?? null).toBe(expected)
			}
		} finally {
			await manager.destroy()
			fanout.destroy()
		}
	},
)
