import { readFileSync } from "node:fs"
import pino from "pino"
import { describe, expect, it, vi } from "vitest"
import { dpmrFrequency } from "../../../scripts/fixtures/dpmr-4fsk.mjs"
import { dstarFrequency } from "../../../scripts/fixtures/dstar-gmsk.mjs"
import { AIR_SHAPES } from "../../../scripts/fixtures/fsk-iq.mjs"
import { nxdnFrequency } from "../../../scripts/fixtures/nxdn-4fsk.mjs"
import { p25Frequency } from "../../../scripts/fixtures/p25-c4fm.mjs"
import { MultimonDecoder } from "../../../src/decoders/builtin/multimon-ng.js"
import { SYNTHETIC } from "../../helpers/synthetic-decodes.js"
import {
	matchExpected,
	selectFixtures,
	type ObservedOutput,
} from "../../integration/fixtures/harness.js"
import { loadManifest } from "../../integration/fixtures/manifest.js"
import {
	checkVoice,
	useVoiceFiles,
	voiceSamples,
} from "../../integration/fixtures/voice.js"

const fixtures = loadManifest().fixtures
const fixture = (id: string) => fixtures.find(f => f.id === id)!
const silent = pino({ level: "silent" })
const lines = (name: string) =>
	readFileSync(`tests/mocks/fixtures/synthetic/${name}.txt`, "latin1")
		.split("\n")
		.filter(line => line && !line.startsWith("#"))

class Pager extends MultimonDecoder {
	parse(line: string) {
		return this.parseOutput(line) as ObservedOutput
	}
}

it("requires each generated page in its mode, even with the stray and a duplicate", () => {
	const f = fixture("composed_pocsag_466075k_2048k")
	const pager = new Pager(
		{ id: "pager", type: f.decoder, enabled: true, options: f.decoder_options },
		silent,
	)
	const pages = lines("multimon-pocsag").map(line => pager.parse(line))
	const compare = (outputs: ObservedOutput[]) => matchExpected(f, outputs)
	expect(compare(pages)).toEqual({ ok: true, count: 4, missing: [] })
	for (const i of [0, 2, 3, 4]) {
		const rest = pages.filter((_, j) => i !== j)
		const other = rest.find(o => o.data["message"])!
		expect(compare([...rest, other]).ok).toBe(false)
		for (const change of [
			{ message: "466076" },
			{ messageType: "unknown" },
			{ function: 1 },
			{ protocol: "POCSAG2400" },
			{ address: 300010 },
		]) {
			const wrong = { type: "message", data: { ...pages[i]!.data, ...change } }
			expect(compare([...rest, wrong]).ok).toBe(false)
		}
	}
})

it("counts only aircraft with a matching CRC-checked ADS-B address and format", () => {
	const f = fixture("sdrangel_adsb")
	expect(f.decoder_options["outputFormat"]).toBe("beast")
	const frame = "8df00001202cc371c32ce0732043" // synthetic DF17 from ambient-readsb
	const modeS = { frame, df: 17, crcOk: true }
	const valid = { icao: "F00001", modeS }
	const aircraft = (data: Record<string, unknown>) => ({
		type: "aircraft",
		data,
	})
	const junk = [
		{ type: "stats", data: valid },
		aircraft({}),
		aircraft({ icao: valid.icao }),
		aircraft({ modeS }),
		...["000000", "FFFFFF", "Z00001", "F00002", "F0001"].map(icao =>
			aircraft({ icao, modeS }),
		),
		...[
			{ df: 11 },
			{ df: 18 },
			{ crcOk: false },
			{ frame: frame.slice(2) },
		].map(change => aircraft({ ...valid, modeS: { ...modeS, ...change } })),
	]
	expect(matchExpected(f, junk)).toEqual({ ok: false, count: 0, missing: [] })
	expect(matchExpected(f, [...junk, aircraft(valid)])).toEqual({
		ok: true,
		count: 1,
		missing: [],
	})
})

it("reports an absent optional large capture separately without losing other checks", () => {
	const adsb = fixture("sdrangel_adsb")
	const page = fixture("composed_pocsag_466075k_2048k")
	const selected = selectFixtures({
		fixtures: [adsb, page],
		pathsEnv: undefined,
		idsEnv: undefined,
		exists: file => file === page.file,
	})
	expect(selected.fixtures).toEqual([page])
	expect(selected.skippedLarge).toEqual([adsb.id])
	expect(() =>
		selectFixtures({
			fixtures: [adsb],
			pathsEnv: undefined,
			idsEnv: adsb.id,
			exists: () => false,
		}),
	).toThrow(/not run.*sdrangel_adsb.*unknown/)
})

it("requires the Acurite floor and three bursts of each recipe PWM code", () => {
	const f = fixture("composed_ism_433920k_2048k")
	const recipe = JSON.parse(
		readFileSync(`fixtures/recipes/${f.id}.json`, "utf8"),
	) as {
		components: { expected: { flex: string; codes: string[] }[] }[]
	}
	const { flex, codes } = recipe.components[1]!.expected[0]!
	expect(f.decoder_options["extraArgs"]).toEqual(["-X", flex])
	const sensor = { type: "signal", data: { model: "Acurite-3n1", id: 7992 } }
	const sensors = Array.from({ length: 6 }, () => sensor)
	const pwm = (codes: string[], model = "sdrflex_fixture") => ({
		type: "signal",
		data: { model, codes },
	})
	const bursts = [pwm(codes), pwm(codes), pwm(codes)]
	const passes = (...samples: ObservedOutput[]) => matchExpected(f, samples).ok
	expect(passes(...sensors, ...bursts)).toBe(true)
	expect(passes(...sensors)).toBe(false)
	expect(passes(...sensors.slice(1), ...bursts)).toBe(false)
	for (const code of codes) {
		const partial = pwm([code, code, "{24}000000"])
		expect(passes(...sensors, ...bursts.slice(1), partial)).toBe(false)
	}
	expect(passes(...sensors, ...bursts.slice(1), pwm(codes, "other"))).toBe(
		false,
	)
	expect(
		passes(...sensors, ...bursts.slice(1), { ...pwm(codes), type: "stats" }),
	).toBe(false)
})

for (const sample of voiceSamples) {
	it(`${sample.id}: checks recorded metadata and rejects a wrong identity`, () => {
		const recorded = lines(`dsd-fme-${sample.id}`)
		const corrupted = recorded.map(line =>
			line.replaceAll(sample.identity, "999999"),
		)
		expect(corrupted).not.toEqual(recorded)
		try {
			checkVoice(sample, recorded)
			expect(() => checkVoice(sample, corrupted)).toThrow()
		} finally {
			vi.useRealTimers()
		}
	})
}

// Reference the identities from the recorded transcripts, independently of
// the CLI's settings. The byte lengths pin the original transmission durations.
const expectedSignals = [
	["dstar", 156_378, () => dstarFrequency(SYNTHETIC.dstar)],
	["p25", 110_478, () => p25Frequency(SYNTHETIC.p25, { shape: AIR_SHAPES.p25 })],
	[
		"nxdn48",
		123_518,
		() =>
			nxdnFrequency(SYNTHETIC.nxdn, {
				variant: "nxdn48",
				shape: AIR_SHAPES.nxdn,
			}),
	],
	["nxdn96", 71_358, () => nxdnFrequency(SYNTHETIC.nxdn, { variant: "nxdn96" })],
	[
		"dpmr",
		131_198,
		() => dpmrFrequency(SYNTHETIC.dpmr, { shape: AIR_SHAPES.dpmr }),
	],
] as const

describe("generated digital voice IQ", () => {
	const first = useVoiceFiles()
	const repeat = useVoiceFiles()

	for (const [id, length, frequency] of expectedSignals) {
		it(`${id}: reproduces the seeded burst and its modulation`, () => {
			const iq = first(id)
			if (!iq) return expect.fail(`not run: ${id}.cu8 missing`)
			expect(iq.length).toBe(length)
			expect(iq.length).toBeLessThan(2 * 48_000 * 3)
			// Compare bytes only between two runs on this host.
			const again = repeat(id)
			if (!again) return expect.fail(`not run: repeated ${id}.cu8 missing`)
			expect(again.equals(iq)).toBe(true)

			// Recover FM from consecutive IQ pairs. Allow quantisation and
			// seeded noise, including at the edges of the 100 ms quiet pads.
			const hz = frequency()
			const pad = 4_800
			const burst = iq.length / 2 - 2 * pad
			expect(burst).toBe(hz.length - 1)
			let maxLevelError = 0
			let squaredError = 0
			let prevI = 0
			let prevQ = 0
			for (let n = 0; n < iq.length / 2; n++) {
				const i = iq[2 * n]! - 127.5
				const q = iq[2 * n + 1]! - 127.5
				const k = n - pad
				const level = k >= 0 && k < burst ? 127.5 * 0.5 : 0
				const error = Math.abs(Math.hypot(i, q) - level)
				maxLevelError = Math.max(maxLevelError, error)
				if (k > 0 && k < burst) {
					const phase = Math.atan2(q * prevI - i * prevQ, i * prevI + q * prevQ)
					squaredError += ((phase * 48_000) / (2 * Math.PI) - hz[k]!) ** 2
				}
				prevI = i
				prevQ = q
			}
			// At half scale, 0.003 full-scale noise and CU8 rounding give
			// about 81 Hz RMS error in the phase difference at 48 kS/s.
			expect(maxLevelError).toBeLessThan(4)
			expect(Math.sqrt(squaredError / (burst - 1))).toBeLessThan(125)
		})
	}
})
