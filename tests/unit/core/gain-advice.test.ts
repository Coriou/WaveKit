import { readFileSync } from "node:fs"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { GainAdviceMonitor } from "../../../src/core/gain-advice.js"

// Five seconds at the slow end of the tuner range.
const rate = 240_000
const high = Buffer.alloc(
	rate * 10,
	Buffer.from(
		Array.from({ length: 256 }, (_, i) => (i < 40 ? 0 : i >= 216 ? 255 : i)),
	),
)
const quiet = Buffer.alloc(rate * 10, Buffer.from([126, 127, 128, 129]))

function run(blocks: Buffer[], interval = 5000) {
	const monitor = new GainAdviceMonitor(0)
	return blocks.map((block, i) => {
		monitor.feed(block)
		monitor.observe((i + 1) * interval, rate)
		return monitor.advice
	})
}

describe("CU8 gain advice", () => {
	it("requires consecutive severe intervals to enter and sustained relief to leave", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 23 }),
				fc.integer({ min: 0, max: 5 }),
				(before, relief) => {
					const blocks = [
						...Array<Buffer>(before).fill(high),
						quiet,
						...Array<Buffer>(24).fill(high),
						...Array<Buffer>(relief).fill(quiet),
						...Array<Buffer>(6).fill(high),
						...Array<Buffer>(6).fill(quiet),
					]
					const states = run(blocks)
					expect(
						states.slice(0, before + 24).every(s => s.state === "none"),
					).toBe(true)
					const raised = states[before + 24]
					expect(raised).toMatchObject({
						state: "too-high",
						since: new Date((before + 25) * 5000).toISOString(),
						durationMs: 120000,
					})
					expect(states.slice(before + 24, -1).every(s => s === raised)).toBe(
						true,
					)
					expect(states.at(-1)).toEqual({ state: "none" })
				},
			),
			{ numRuns: 100 },
		)
	})

	it("does not turn short ticks into minutes or bridge a gap", () => {
		expect(run(Array<Buffer>(24).fill(high), 4000).at(-1)?.state).toBe("none")
		for (const gap of [Buffer.alloc(0), high.subarray(0, 10000)]) {
			const states = run([
				...Array<Buffer>(24).fill(high),
				gap,
				...Array<Buffer>(23).fill(high),
			])
			expect(states[23]?.state).toBe("too-high")
			expect(states.slice(24).every(s => s.state === "none")).toBe(true)
		}
	})

	it("rejects a coherent quarter-rate carrier just inside both converter limits", () => {
		// (127.25 + 73.25j) * j^n after rounding to CU8. No analogue clipping.
		const carrier = Buffer.alloc(
			rate * 10,
			Buffer.from([255, 201, 54, 255, 0, 54, 201, 0]),
		)
		expect(run(Array<Buffer>(24).fill(carrier)).at(-1)?.state).toBe("none")
	})

	it("ignores stuck codes, one-sided clipping, a loud neighbour, pulses and a narrow distribution", () => {
		for (const pattern of [
			[0, 255],
			[0, 30, 210],
			[40, 215],
			[0, 255, 32, 220, 127, 128],
			[126, 127, 128, 129],
		]) {
			const block = Buffer.alloc(rate * 10, Buffer.from(pattern))
			expect(
				run(Array<Buffer>(30).fill(block)).every(s => s.state === "none"),
			).toBe(true)
		}
	})

	it.each([
		["aprs/aprs_144800_c144600_cnr20", "none"],
		["lora/lora_longfast_dc_snr10", "none"],
		["lora/lora_longfast_dc_snrm5", "too-high"],
	])(
		"matches the study distribution when looping synthetic %s",
		(path, expected) => {
			const fixture = readFileSync(
				new URL(`../../../fixtures/${path}.cu8`, import.meta.url),
			)
			const monitor = new GainAdviceMonitor(0)
			// Loop the short file to test the sampler, not to infer duration from a recording.
			const block = Buffer.alloc(10240000, fixture)
			for (let i = 1; i <= 24; i++) {
				monitor.feed(block)
				monitor.observe(i * 5000, 1024000)
			}
			expect(monitor.advice.state).toBe(expected)
			if (monitor.advice.state === "too-high") {
				const { lowRailPercent, highRailPercent } = monitor.advice
				expect(lowRailPercent + highRailPercent).toBeCloseTo(27.2, 0)
			}
		},
	)

	it("keeps the same samples across odd TCP splits", () => {
		const split = new GainAdviceMonitor(0)
		for (let i = 1; i <= 24; i++) {
			for (let j = 0; j < high.length; j += 8191)
				split.feed(high.subarray(j, j + 8191))
			split.observe(i * 5000, rate)
		}
		expect(split.advice).toEqual(run(Array<Buffer>(24).fill(high)).at(-1))
		expect(split.advice).toMatchObject({
			state: "too-high",
			sampledComponents: expect.any(Number),
		})
	})
})
