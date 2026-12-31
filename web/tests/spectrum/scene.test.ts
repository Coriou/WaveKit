import { describe, expect, it } from "vitest"
import { DEFAULT_LAYOUT, type RowAxis } from "../../src/spectrum/protocol.ts"
import { SpectrumScene } from "../../src/spectrum/scene.ts"
import { FakeRenderer } from "./fakes.ts"

const axis: RowAxis = {
	sourceId: "rtl",
	epoch: 1,
	profile: "25:2048",
	binHz: 1000,
	startHz: 1e8,
	binCount: 4,
}

function setup(peakHold = false) {
	const renderer = new FakeRenderer()
	let invalidations = 0
	let now = 0
	const scene = new SpectrumScene(renderer, {
		depth: 3,
		texWidth: 8,
		layout: { ...DEFAULT_LAYOUT, peakHold, splitRatio: 0.25 },
		levels: { minDb: -120, maxDb: -20 },
		size: { widthCss: 100, heightCss: 200, dpr: 2 },
		invalidate: () => invalidations++,
		now: () => now,
	})
	return {
		renderer,
		scene,
		invalidations: () => invalidations,
		tick: (ms: number) => (now += ms),
	}
}

describe("SpectrumScene", () => {
	it("sizes the drawing buffer in device px", () => {
		expect(setup().renderer.size).toEqual([200, 400])
	})

	it("uploads each row once into the next ring slot and points `newest` at it", () => {
		const { renderer, scene } = setup()
		for (let i = 0; i < 4; i++)
			scene.addRow(axis, Uint8Array.from([i, 0, 0, 0]), 4)
		expect(renderer.rows.map(r => r.index)).toEqual([0, 1, 2, 0])
		const p = scene.drawParams()
		expect(p.newest).toBe(0)
		expect(p.filled).toBe(3)
		expect(p.tracePx).toBe(100)
		expect(p.rows).toBe(3)
		expect(p.map.limit).toBe(4 / 8)
	})

	it("restarts the ring when the axis changes", () => {
		const { scene } = setup()
		scene.addRow(axis, new Uint8Array(4), 4)
		scene.addRow(axis, new Uint8Array(4), 4)
		expect(scene.addRow({ ...axis, binHz: 500 }, new Uint8Array(4), 4)).toBe(
			"axis",
		)
		expect(scene.drawParams().filled).toBe(1)
		expect(scene.drawParams().newest).toBe(0)
	})

	it("a retune keeps the rows and gives each its offset from the newest row", () => {
		const { renderer, scene } = setup()
		scene.addRow(axis, new Uint8Array(4), 4)
		scene.addRow(axis, new Uint8Array(4), 4)
		// The receiver moved up 2 bins: older rows sit 2 bins below the newest one.
		expect(
			scene.addRow({ ...axis, startHz: 1e8 + 2000 }, new Uint8Array(4), 4),
		).toBeNull()
		expect(scene.drawParams().filled).toBe(3)
		expect(renderer.offsets.at(-1)).toEqual([-2, -2, 0])
		// Ring wraps over the oldest row: offsets follow the slot.
		scene.addRow({ ...axis, startHz: 1e8 + 3000 }, new Uint8Array(4), 4)
		expect(renderer.offsets.at(-1)).toEqual([0, -3, -1])
	})

	it("clears just the overwritten offset as the ring catches up after retuning", () => {
		const { renderer, scene } = setup()
		const offsets = new Float32Array(3)
		let bytes = 0
		renderer.uploadRowOffsets = (values, first = 0) => {
			offsets.set(values, first)
			bytes += values.byteLength
		}
		const row = new Uint8Array(4)
		const moved = { ...axis, startHz: axis.startHz + 1500 }
		for (let i = 0; i < 3; i++) scene.addRow(axis, row, 4)
		scene.addRow(moved, row, 4)
		expect([...offsets]).toEqual([0, -1.5, -1.5])
		expect(bytes).toBe(12)
		scene.addRow(moved, row, 4)
		expect([...offsets]).toEqual([0, 0, -1.5])
		scene.addRow(moved, row, 4)
		expect([...offsets]).toEqual([0, 0, 0])
		scene.addRow(moved, row, 4)
		expect(bytes).toBe(20)
		scene.addRow(axis, row, 4)
		expect([...offsets]).toEqual([1.5, 0, 1.5])
		scene.reset()
		expect([...offsets]).toEqual([0, 0, 0])
	})

	it("view and level changes only invalidate (no row re-upload)", () => {
		const { renderer, scene, invalidations } = setup()
		scene.addRow(axis, new Uint8Array(4), 4)
		const before = invalidations()
		scene.setView({ startHz: 1e8 + 1000, endHz: 1e8 + 3000 })
		scene.setLevels({ minDb: -100, maxDb: -40 })
		expect(invalidations()).toBe(before + 2)
		expect(renderer.rows.length).toBe(1)
		const m = scene.drawParams().map
		expect(m.offset).toBeCloseTo(1 / 8, 12)
		expect(m.scale).toBeCloseTo(2 / 8, 12)
	})

	it("smooths the trace by layout.traceAlpha (Settings › Averaging), live", () => {
		const { renderer, scene } = setup()
		scene.addRow(axis, Uint8Array.from([0, 0, 0, 0]), 4)
		scene.addRow(axis, Uint8Array.from([100, 100, 100, 100]), 4)
		expect(renderer.traces.at(-1)).toEqual([35, 35, 35, 35])
		scene.setLayout({ ...DEFAULT_LAYOUT, traceAlpha: 1 })
		scene.addRow(axis, Uint8Array.from([200, 200, 200, 200]), 4)
		expect(renderer.traces.at(-1)).toEqual([200, 200, 200, 200])
	})

	it("peak hold decays by peakDecayDbPerSec over the real interval", () => {
		const { renderer, scene, tick } = setup(true)
		scene.addRow(axis, Uint8Array.from([100, 100, 100, 100]), 4)
		tick(1000)
		scene.addRow(axis, Uint8Array.from([0, 0, 0, 0]), 4)
		// 3 dB/s → 6 bytes after one second.
		expect(renderer.peaks.at(-1)).toEqual([94, 94, 94, 94])
	})

	it("draws the trace from a smoothed row (0.35 of each new row)", () => {
		const { renderer, scene } = setup()
		scene.addRow(axis, Uint8Array.from([100, 100, 100, 100]), 4)
		expect(renderer.traces.at(-1)).toEqual([100, 100, 100, 100])
		scene.addRow(axis, Uint8Array.from([0, 200, 100, 100]), 4)
		expect(renderer.traces.at(-1)).toEqual([65, 135, 100, 100])
		// A retune starts the average over (its bins are other frequencies).
		scene.addRow({ ...axis, startHz: 2e8 }, Uint8Array.from([7, 7, 7, 7]), 4)
		expect(renderer.traces.at(-1)).toEqual([7, 7, 7, 7])
	})
})
