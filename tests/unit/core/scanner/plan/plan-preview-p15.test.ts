import fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
	planForSpec,
	previewPlan,
	toJobSpec,
} from "../../../../../src/core/scanner/plan/plan-preview.js"
import type {
	ScanJobSpec,
	ScannerProtocol,
	ScanRange,
} from "../../../../../src/core/scanner/types.js"
import { context } from "./preview-context.js"

function deepFreeze<T>(x: T): T {
	if (x !== null && typeof x === "object" && !Object.isFrozen(x)) {
		Object.freeze(x)
		for (const v of Object.values(x)) deepFreeze(v)
	}
	return x
}

const rangeArb = fc
	.record({
		startKhz: fc.integer({ min: 400_000, max: 468_000 }),
		widthKhz: fc.integer({ min: 10, max: 2000 }),
		raster: fc.constantFrom("inherit", "free", "12k5"),
	})
	.map(({ startKhz, widthKhz, raster }): ScanRange => {
		const base = {
			startHz: startKhz * 1000,
			endHz: (startKhz + widthKhz) * 1000,
		}
		if (raster === "inherit") return base
		if (raster === "free") return { ...base, rasters: [] }
		return {
			...base,
			rasters: [{ spacingHz: 12_500, firstChannelHz: base.startHz + 6250 }],
			obwHz: [9000],
		}
	})
const specArb = fc
	.record({
		ranges: fc.array(rangeArb, { maxLength: 2 }),
		bandplans: fc.subarray(["pmr446", "dpmr446", "uhf-land-mobile", "ism-433"]),
		exclusions: fc.array(
			fc.record({
				startKhz: fc.integer({ min: 400_000, max: 470_000 }),
				widthKhz: fc.integer({ min: 1, max: 500 }),
			}),
			{ maxLength: 2 },
		),
		mode: fc.constantFrom(
			"auto" as const,
			"sweep" as const,
			"in-window" as const,
			null,
		),
		fftSize: fc.constantFrom(1024, 2048, 4096, null),
		sensitivity: fc.constantFrom(
			"low" as const,
			"normal" as const,
			"high" as const,
			null,
		),
		sampleRateHz: fc.constantFrom(2_048_000, 2_400_000, null),
		protocols: fc.option(
			fc.subarray<ScannerProtocol>(["dmr", "analog-fm", "pocsag", "ism"]),
			{ nil: null },
		),
		confirmHoldMs: fc.option(fc.integer({ min: 500, max: 5000 }), {
			nil: null,
		}),
	})
	.map(r => {
		const spec: ScanJobSpec = {
			ranges: r.ranges,
			bandplans: r.bandplans,
			exclusions: r.exclusions.map(x => ({
				startHz: x.startKhz * 1000,
				endHz: (x.startKhz + x.widthKhz) * 1000,
			})),
		}
		if (r.mode !== null) spec.mode = r.mode
		if (r.fftSize !== null) spec.fftSize = r.fftSize
		if (r.sensitivity !== null) spec.sensitivity = r.sensitivity
		if (r.sampleRateHz !== null) spec.tuner = { sampleRateHz: r.sampleRateHz }
		if (r.protocols !== null) spec.protocols = r.protocols
		if (r.confirmHoldMs !== null)
			spec.hold = { policy: "hold", confirmHoldMs: r.confirmHoldMs }
		return spec
	})

describe("plan preview agreement", () => {
	it("is side-effect free and agrees with the plan a job created from it would use", () => {
		// Feature: signal-discovery-scanner, Property 15: Preview agreement
		// Validates: spec § 5.4, § 12.1
		fc.assert(
			fc.property(specArb, spec => {
				const ctx = deepFreeze(context())
				deepFreeze(spec)
				const first = previewPlan(spec, ctx)
				expect(previewPlan(spec, ctx)).toEqual(first)
				expect(planForSpec(first.spec, ctx)).toEqual(first.plan)
				const again = previewPlan(toJobSpec(first.spec), ctx)
				expect(again.plan).toEqual(first.plan)
				const { provenance: _a, ...normalised } = first.spec
				const { provenance: _b, ...renormalised } = again.spec
				expect(renormalised).toEqual(normalised)
			}),
			{ numRuns: 100 },
		)
	}, 60_000) // 100 full previews (planner + POI per hop): ~5 s on a loaded laptop
})
