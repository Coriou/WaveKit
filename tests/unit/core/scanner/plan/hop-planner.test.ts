import { describe, expect, it } from "vitest"
import { makeObs } from "../../../../mocks/scanner/observations.js"
import { dcCentredOf } from "../../../../../src/core/scanner/scanner-service.js"
import { DiscoveryStore } from "../../../../../src/core/scanner/store/discovery-store.js"
import { resolveBandplan } from "../../../../../src/core/scanner/bandplan/index.js"
import {
	dcGuardBins,
	usableEdgeBins,
} from "../../../../../src/core/spectrum/detector.js"
import {
	describeHop,
	rasterItems,
	planHops,
} from "../../../../../src/core/scanner/plan/hop-planner.js"
import type { HopPlanInput } from "../../../../../src/core/scanner/plan/hop-planner.js"

const MHz = (x: number) => Math.round(x * 1e6)
function input(over: Partial<HopPlanInput>): HopPlanInput {
	return {
		ranges: [],
		exclusions: [],
		sampleRateHz: 2_048_000,
		usableFraction: 0.8,
		rbwHz: 1000,
		dcGuardHz: 1500,
		ppmMargin: 2,
		tunerRange: { startHz: 24_000_000, endHz: 1_766_000_000 },
		...over,
	}
}
const pmr = (obwHz: number[]) => [
	{
		startHz: MHz(446.0),
		endHz: MHz(446.2),
		rasters: [{ spacingHz: 12_500, firstChannelHz: MHz(446.00625) }],
		obwHz,
	},
]

describe("planHops worked examples", () => {
	it("covers 400–470 MHz at 2.048 Msps with a 12.5 kHz raster in 44 hops", () => {
		const plan = planHops(
			input({
				ranges: [
					{
						startHz: MHz(400),
						endHz: MHz(470),
						rasters: [{ spacingHz: 12_500, firstChannelHz: MHz(400.00625) }],
						obwHz: [9000],
					},
				],
			}),
		)
		expect(plan.hops).toHaveLength(44)
		expect(plan.usableHalfSpanHz).toBe(819_200)
		expect(plan.dcGuardHz).toBe(2000)
		expect(plan.hops.map(h => h.index)).toEqual(
			Array.from({ length: 44 }, (_, i) => i),
		)
		for (let i = 1; i < 44; i++)
			expect(
				plan.hops[i]!.centreHz - plan.hops[i - 1]!.centreHz,
			).toBeLessThanOrEqual(2 * 819_200 - 12_500)
		expect(
			plan.hops.reduce((n, h) => n + h.channelCount, 0),
		).toBeGreaterThanOrEqual(5600)
		expect(plan.ppmMarginHz).toBeCloseTo(2e-6 * plan.hops[43]!.centreHz, 6)
	})

	it("plans PMR446 as one hop with DC between channels and reports the analog-class neighbours", () => {
		const plan = planHops(input({ ranges: pmr([9000, 11_000]) }))
		expect(plan.hops).toHaveLength(1)
		const hop = plan.hops[0]!
		expect(hop.centreHz).toBe(MHz(446.1))
		expect((hop.centreHz - MHz(446.00625)) % 12_500).toBe(6250)
		expect(hop.channelCount).toBe(16)
		expect(hop.dcMinEdgeHz).toBe(750)
		expect(hop.dcAdjacentChannelsHz).toEqual([MHz(446.09375), MHz(446.10625)])
	})

	for (const sampleRateHz of [1_024_000, 2_400_000]) {
		const rbwHz = sampleRateHz / (sampleRateHz === 1_024_000 ? 1024 : 2048)
		it(`admits all 48 PMR centres on first sight at ${sampleRateHz}, still vetoing DC and spurs`, () => {
			const ranges = resolveBandplan("pmr446", "EU")!.ranges
			const spec = input({ ranges, sampleRateHz, rbwHz })
			const { hops } = planHops(spec)
			expect(hops).toHaveLength(1)
			const hop = hops[0]!
			expect(hop.channelCount).toBe(48)
			const admit = (centreHz: number, obwHz: number, spur = false) => {
				const store = new DiscoveryStore({
					maxDiscoveries: 100,
					now: () => 2000,
					newId: () => "first",
				})
				const o = makeObs({
					id: "first",
					startedAt: 1000,
					centreHz,
					obwHz,
					snrDb: 25,
					gate: "passed",
					spur,
				})
				return store.ingest({
					...o,
					dcCentred: dcCentredOf(centreHz, obwHz, hop.centreHz),
				}).change
			}
			for (const { hz, widthHz } of rasterItems(ranges, [])) {
				const width = widthHz === 6250 ? 4500 : 11_000
				expect(admit(hz, width), String(hz)).toBe("created")
				expect(admit(hz, width, true)).toBe("transient")
			}
			expect(admit(hop.centreHz, 4500)).toBe("transient")
			const cut = planHops({
				...spec,
				tunerRange: { startHz: MHz(445), endHz: MHz(446.2) },
				exclusions: [{ startHz: MHz(446.09), endHz: MHz(446.11) }],
			})
			expect(cut.hops).toHaveLength(1)
			expect(cut.hops[0]!.centreHz).toBeLessThan(MHz(446))
			expect(cut.hops[0]!.channelCount).toBe(42)
		})

		for (const id of ["marine-vhf", "amateur-2m", "amateur-70cm", "airband"])
			it(`covers every ${id} channel at ${sampleRateHz}`, () => {
				const ranges = resolveBandplan(id, "EU")!.ranges
				const spec = input({ ranges, sampleRateHz, rbwHz })
				const { hops, usableHalfSpanHz } = planHops(spec)
				const dc = dcGuardBins(spec.dcGuardHz, rbwHz, rbwHz)
				for (const { hz, widthHz } of rasterItems(ranges, []))
					expect(
						hops.some(h => {
							const d = Math.abs(hz - h.centreHz)
							return (
								d + widthHz / 2 <= usableHalfSpanHz &&
								Math.round(d / rbwHz) > dc
							)
						}),
						String(hz),
					).toBe(true)
			})
	}

	it("keeps all 16 PMR voice channels clear of the segment edge at 1.024 Msps", () => {
		const ranges = resolveBandplan("pmr446", "EU")!.ranges
		const spec = input({ ranges, sampleRateHz: 1_024_000 })
		const plan = planHops(spec)
		expect(plan.hops).toHaveLength(1)
		const wide = planHops({
			...spec,
			ranges: [...ranges, ...resolveBandplan("uhf-land-mobile", "EU")!.ranges],
		})
		const n = spec.sampleRateHz / spec.rbwHz
		const edge = usableEdgeBins(n, spec.usableFraction)
		const dc = dcGuardBins(spec.dcGuardHz, spec.rbwHz, spec.rbwHz)
		// 11 kHz emission on the 12.5 kHz raster, including the 2 kHz segment gap.
		for (let i = 0; i < 16; i++) {
			const hz = 446_006_250 + i * 12_500
			for (const { hops } of [plan, wide]) {
				const clear = hops.some(hop => {
					const offset = Math.abs(hz - hop.centreHz)
					return (
						Math.round(offset / spec.rbwHz) > dc &&
						Math.floor((offset + 5500) / spec.rbwHz) + 2 < n / 2 - edge
					)
				})
				expect(clear, String(hz)).toBe(true)
			}
		}
	})

	it("gives 1.75 kHz for 9 kHz digital: clears g but not g + m at 446 MHz", () => {
		const withMargin = planHops(input({ ranges: pmr([9000]), rbwHz: 500 }))
			.hops[0]!
		expect(withMargin.dcMinEdgeHz).toBe(1750)
		expect(withMargin.dcAdjacentChannelsHz).toEqual([
			MHz(446.09375),
			MHz(446.10625),
		])
		const noMargin = planHops(
			input({ ranges: pmr([9000]), rbwHz: 500, ppmMargin: 0 }),
		).hops[0]!
		expect(noMargin.dcAdjacentChannelsHz).toEqual([])
	})

	it("uses the coarse-RBW guard at 2.4 Msps", () => {
		const plan = planHops(
			input({
				ranges: pmr([9000]),
				sampleRateHz: 2_400_000,
				rbwHz: 2_400_000 / 2048,
			}),
		)
		expect(plan.dcGuardHz).toBeCloseTo(2343.75, 6)
	})

	it("drops all-excluded windows and reports exclusions clipped to each hop", () => {
		const ranges = [
			{
				startHz: MHz(400),
				endHz: MHz(410),
				rasters: [{ spacingHz: 12_500, firstChannelHz: MHz(400.00625) }],
				obwHz: [9000],
			},
		]
		const full = planHops(input({ ranges }))
		const cut = planHops(
			input({
				ranges,
				exclusions: [{ startHz: MHz(401.5), endHz: MHz(408.5) }],
			}),
		)
		expect(cut.hops.length).toBeLessThan(full.hops.length)
		for (const h of cut.hops) expect(h.channelCount).toBeGreaterThan(0)
		const withEx = cut.hops.filter(h => h.excluded.length > 0)
		expect(withEx.length).toBeGreaterThan(0)
		for (const h of withEx) {
			for (const x of h.excluded) {
				expect(x.startHz).toBeGreaterThanOrEqual(h.covered.startHz)
				expect(x.endHz).toBeLessThanOrEqual(h.covered.endHz)
			}
		}
	})

	it("keeps every hop centre inside the tuner range", () => {
		const plan = planHops(
			input({
				ranges: [
					{
						startHz: MHz(400.0),
						endHz: MHz(400.1),
						rasters: [{ spacingHz: 12_500, firstChannelHz: MHz(400.00625) }],
						obwHz: [9000],
					},
				],
				tunerRange: { startHz: MHz(400.06), endHz: MHz(1766) },
			}),
		)
		expect(plan.hops).toHaveLength(1)
		expect(plan.hops[0]!.centreHz).toBeGreaterThanOrEqual(MHz(400.06))
	})

	it("returns no hops when a channel is wider than the usable span", () => {
		const plan = planHops(
			input({
				ranges: [
					{
						startHz: MHz(400),
						endHz: MHz(410),
						rasters: [{ spacingHz: 2_000_000, firstChannelHz: MHz(401) }],
					},
				],
			}),
		)
		expect(plan.hops).toEqual([])
	})

	it.each([20_000, 20_001])(
		"tunes one offset hop for a %i Hz free range",
		width => {
			const startHz = MHz(100)
			const plan = planHops(
				input({
					ranges: [{ startHz, endHz: startHz + width, rasters: [] }],
					sampleRateHz: 1_024_000,
					rbwHz: 250,
					ppmMargin: 0,
				}),
			)
			expect(plan.hops).toHaveLength(1)
			const centre = plan.hops[0]!.centreHz
			expect(Number.isInteger(centre)).toBe(true)
			expect(centre - (startHz + width)).toBeGreaterThan(1_625)
			expect(centre - startHz).toBeLessThanOrEqual(397_100)
		},
	)

	it("rejects a sweep when the entire usable band is masked", () => {
		expect(
			planHops(
				input({
					ranges: [{ startHz: MHz(100), endHz: MHz(101) }],
					sampleRateHz: 250_000,
					dcGuardHz: 100_000,
					rbwHz: 250_000 / 512,
				}),
			).hops,
		).toEqual([])
	})

	it.each([100_180_000, 101_250_000])(
		"parks on one shared window for two short ranges ending near %i",
		second => {
			const ranges = [100_000_000, second].map(startHz => ({
				startHz,
				endHz: startHz + 20_000,
				rasters: [],
			}))
			const plan = planHops(input({ ranges }))
			expect(plan.hops).toHaveLength(1)
			for (const r of ranges) {
				const c = plan.hops[0]!.centreHz
				expect(Math.max(c - r.endHz, r.startHz - c)).toBeGreaterThan(2500)
				expect(Math.max(c - r.startHz, r.endHz - c)).toBeLessThanOrEqual(806700)
			}
		},
	)

	it("covers 70 MHz of free spectrum in 58 hops at 2.048 Msps", () => {
		const plan = planHops(
			input({ ranges: [{ startHz: MHz(400), endHz: MHz(470), rasters: [] }] }),
		)
		expect(plan.hops).toHaveLength(58)
	})

	it("covers a free ISM range with 25 kHz planning width", () => {
		const plan = planHops(
			input({
				ranges: [{ startHz: MHz(433.05), endHz: MHz(434.79), obwHz: [] }],
			}),
		)
		expect(plan.hops).toHaveLength(2)
		for (let p = MHz(433.05); p <= MHz(434.79); p += 1000) {
			expect(
				plan.hops.some(
					h =>
						Math.abs(p - h.centreHz) + 12_500 <= plan.usableHalfSpanHz + 1e-6,
				),
			).toBe(true)
		}
		expect(
			plan.hops.every(
				h => h.channelCount === 0 && h.dcMinEdgeHz === plan.usableHalfSpanHz,
			),
		).toBe(true)
	})

	it("describeHop reports a fixed in-window centre with the same rules", () => {
		const hop = describeHop(
			0,
			MHz(446.1),
			input({ ranges: pmr([9000, 11_000]) }),
		)
		expect(hop).toEqual(
			planHops(input({ ranges: pmr([9000, 11_000]) })).hops[0],
		)
	})

	it("pairs free hops across their DC masks independently of raster placement", () => {
		const plan = planHops(
			input({
				ranges: [
					{ startHz: MHz(433.05), endHz: MHz(434.79), obwHz: [] },
					{
						startHz: MHz(446.0),
						endHz: MHz(447.0),
						rasters: [{ spacingHz: 12_500, firstChannelHz: MHz(446.00625) }],
						obwHz: [9000],
					},
				],
			}),
		)
		expect(plan.hops).toHaveLength(3)
		for (let hz = MHz(433.05); hz <= MHz(434.79); hz += 1000)
			expect(
				plan.hops.some(h => {
					const d = Math.abs(hz - h.centreHz)
					return d > 2500 && d + 12500 <= plan.usableHalfSpanHz
				}),
			).toBe(true)
		const [free1, free2, raster] = plan.hops
		for (const h of [free1!, free2!]) {
			expect(h.channelCount).toBe(0)
			expect(h.dcMinEdgeHz).toBe(plan.usableHalfSpanHz)
		}
		// The raster midpoint is a half-raster point.
		expect(raster!.centreHz).toBe(MHz(446.5))
		expect((raster!.centreHz - MHz(446.00625)) % 12_500).toBe(6250)
		expect(raster!.dcMinEdgeHz).toBe(1750)
	})
})
