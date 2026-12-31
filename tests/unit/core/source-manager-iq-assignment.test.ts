import pino from "pino"
import { expect, it } from "vitest"
import { SourceManager } from "../../../src/core/source-manager.js"

it.each(["S16_IQ", "FLOAT32LE", "S16LE", "auto"] as const)(
	"refuses %s IQ before reserving a decoder branch",
	async format => {
		const sources = new SourceManager(pino({ level: "silent" }), {
			feedPersistence: {
				load: async () => new Set(["test"]),
				save: async () => true,
			},
		})
		try {
			await sources.connect({
				id: "test",
				type: "sdrpp-network",
				host: "mock.invalid",
				port: 1,
				loop: false,
				playbackSpeed: 1,
				caps: { kind: "iq", format, sampleRate: 2_400_000, exclusive: false },
			})
			const iq = { input: "iq" } as const
			expect(sources.isCompatible("test", iq)).toBe(false)
			expect(sources.getAvailableSources(iq)).toEqual([])
			expect(() => sources.assignDecoder("readsb", "test", iq)).toThrow(
				`IQ decoder requires U8_IQ, source provides ${format}`,
			)
			expect(sources.getSourceAssignments("test")).toEqual([])
			expect(sources.isCompatible("test", { input: "external" })).toBe(true)
			sources.updateSourceCaps("test", { format: "U8_IQ" })
			sources.assignDecoder("readsb", "test", iq)
			expect(sources.getAssignedSource("readsb")).toBe("test")
		} finally {
			await sources.disconnectAll()
		}
	},
)
