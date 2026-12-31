import type { ResolvedBandPlanView } from "@wavekit/api-types"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
	channelAnchors,
	frequencyName,
} from "../../../../src/core/recordings/frequency-groups.js"

describe("recording channels", () => {
	it("groups off-grid drift, never bridges adjacent channels even through a chain", () => {
		const first = 446_003_125
		const next = first + 6250
		const hz = [first - 250, first + 250, next - 130, next + 130, first + 12500]
		expect([...channelAnchors(new Set(hz)).values()]).toEqual([
			hz[0],
			hz[0],
			hz[2],
			hz[2],
			hz[4],
		])
		const chain = new Set(Array.from({ length: 51 }, (_, i) => first + 250 * i))
		const keys = channelAnchors(chain)
		expect(
			new Set([keys.get(first), keys.get(next), keys.get(first + 12500)]).size,
		).toBe(3)
	})

	it("property: group membership is independent of arrival order and bounded in span", () => {
		const frequencies = fc.array(
			fc.integer({ min: 446000000, max: 446050000 }),
			{ minLength: 2, maxLength: 80 },
		)
		fc.assert(
			fc.property(
				frequencies.chain(values =>
					fc.tuple(
						fc.constant(values),
						fc.shuffledSubarray(values, { minLength: values.length }),
					),
				),
				([a, b]) => {
					const groups = channelAnchors(new Set(a))
					expect(groups).toEqual(channelAnchors(new Set(b)))
					for (const hz of a) {
						const first = groups.get(hz)!
						expect(hz - first).toBeLessThan(6250 / 4)
						expect(groups.get(first)).toBe(first)
					}
				},
			),
			{ numRuns: 100 },
		)
	})

	it("uses the nearest saved name, then plan channel and narrowest visible band", () => {
		const band = {
			name: "Local",
			startHz: 100000,
			endHz: 200000,
			stepHz: 6250,
			bandwidthHz: null,
			channels: [{ name: "One", frequencyHz: 150000 }],
		}
		const plan = {
			bands: [
				{
					band: { ...band, name: "Hidden" },
					segments: [{ startHz: 100000, endHz: 110000 }],
				},
				{ band: { ...band, startHz: 90000, name: "Wide" }, segments: [band] },
				{ band, segments: [band] },
			],
		} as unknown as ResolvedBandPlanView
		expect(
			frequencyName(
				150000,
				[
					{ frequencyHz: 150400, name: "Other" },
					{ frequencyHz: 150320, name: " Home " },
				],
				plan,
			),
		).toBe("Home")
		expect(
			frequencyName(150000, [{ frequencyHz: 153125, name: "Neighbour" }], plan),
		).toBe("One")
		expect(frequencyName(160000, [], plan)).toBe("Local")
		expect(frequencyName(220000, [], plan)).toBeNull()
	})
})
