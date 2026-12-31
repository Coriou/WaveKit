import { expect, it } from "vitest"
import { NfmSource } from "./wideband-nfm-fixtures.js"
import {
	FakeEngine,
	LOW,
	LOW_FS as fs,
	LOW_OFFSET as offset,
	harness,
	input,
	microtasks,
	shortRoll,
	snapshot,
	transmission,
} from "./wideband-recorder-harness.js"

it.each([0.1, 2])(
	"ends an engine's open call after %s seconds of speech",
	async seconds => {
		let removed = false
		const h = harness({
			fs,
			offset,
			engine: (_, engine) => (removed ? undefined : engine),
		})
		await h.feed(seconds, true, () =>
			h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
		)
		expect(h.rec.activeOn("rtl")).toBe(1)
		expect(h.ops).toHaveLength(seconds === 2 ? 1 : 0)
		removed = true
		h.rec.engineRemoved(h.engine)
		expect(h.engine.tapCount).toBe(0)
		expect(h.rec.owns("a")).toBe(false)
		await h.rec.idle()
		expect(h.rec.activeOn("rtl")).toBe(0)
		expect(h.ops.every(o => o.outcome === "aborted" && !o.noise)).toBe(true)
	},
)

it.each([false, true])(
	"checks a late encryption verdict while the removed engine's finish settles (encrypted %s)",
	async encrypted => {
		const { promise: hold, resolve } = Promise.withResolvers<void>()
		let removed = false
		const h = harness({
			fs,
			offset,
			hold,
			engine: (_, engine) => (removed ? undefined : engine),
		})
		await h.feed(2, true, () =>
			h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
		)
		const end = h.engine.liveEdge()
		await h.feed(0.6, false)
		const veto = h.rec.closed("a", snapshot("a", 0, end, LOW), null)
		await h.pump()
		// Reports cover the demodulated audio, but this last IQ hasn't drained yet.
		h.engine.write(h.src.next(fs, false))
		h.rec.reportsThrough("rtl", h.engine.epoch, h.engine.liveEdge())
		removed = true
		h.rec.engineRemoved(h.engine)
		await microtasks(32)
		expect(h.ops[0]).toMatchObject({ cut: "stream-changed", outcome: null })
		if (encrypted) veto!()
		resolve()
		await h.rec.idle()
		expect(h.ops[0]?.outcome).toBe(encrypted ? "aborted" : "finalized")
		expect(h.ops[0]?.noise).toBeUndefined()
		expect(h.rec.activeOn("rtl")).toBe(0)
	},
)

it.each(["replacement", "other source"])(
	"removal spares a call at the same frequency (%s)",
	async kind => {
		const old = new FakeEngine(fs)
		const sourceId = kind === "replacement" ? "rtl" : "second"
		let removed = false
		const h = harness({
			fs,
			offset,
			engine: (id, engine) => {
				if (id === sourceId && !removed) return old
				return id === "rtl" ? engine : undefined
			},
		})
		const a = snapshot("a", 0, fs / 10, { ...LOW, sourceId })
		old.write(h.src.next(fs / 10, true))
		h.rec.track(
			input("a", a, { sourceId, analogFm: false, shadowAllowed: true }),
		)
		await h.pump()
		expect(old.tapCount).toBe(1)
		await h.feed(0.1, true)
		removed = true
		const report = () =>
			h.rec.track(input("b", snapshot("b", 0, h.engine.liveEdge(), LOW)))
		report()
		h.rec.engineRemoved(old)
		expect(old.tapCount).toBe(0)
		expect(h.rec.owns("b")).toBe(true)
		await h.feed(2, true, report)
		h.rec.closed("b", snapshot("b", 0, h.engine.liveEdge(), LOW), null)
		await h.feed(3.5, false)
		await h.rec.idle()
		expect(h.ops.map(o => [o.input.observationId, o.outcome])).toEqual([
			["b", "finalized"],
		])
	},
)

it.each(["parked", "checking"])(
	"settles a %s file on removal without more samples or a timer",
	async state => {
		let removed = false
		const h = harness({
			fs,
			offset,
			manualReports: true,
			source: { ctcssHz: null },
			engine: (_, engine) => (removed ? undefined : engine),
		})
		const extra =
			state === "parked"
				? { analogFm: false, shadowAllowed: true, discoveryId: null }
				: {}
		await h.feed(2, true, () =>
			h.rec.track(
				input("a", snapshot("a", 0, h.engine.liveEdge(), LOW), extra),
			),
		)
		h.engine.epoch = { ...h.engine.epoch, epoch: 2, startSample: 2 * fs }
		await h.feed(0.3, false)
		if (state === "parked") expect(h.rec.diagnostics().parked).toBe(1)
		else expect(h.timers.some(t => t.live)).toBe(true)
		removed = true
		h.rec.engineRemoved(h.engine)
		expect(h.rec.diagnostics().parked).toBe(0)
		expect(h.timers.some(t => t.live)).toBe(false)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(
			state === "parked" ? [] : ["aborted"],
		)
	},
)

it("keeps the whole replacement call after a rollover on the removed engine", async () => {
	const old = new FakeEngine(fs)
	let current: FakeEngine | undefined = old
	const h = harness({ fs, offset, engine: () => current })
	const source = new NfmSource({ fs, offsetHz: offset })
	// Roll at 5 s, then let the first file settle while the second records.
	for (let i = 0; i < 32; i++) {
		old.write(source.next(fs / 4, true))
		h.rec.track(input("a", snapshot("a", 0, old.liveEdge(), LOW)))
		if (i === 0) shortRoll(h, 5)
		h.rec.reportsThrough("rtl", old.epoch, old.liveEdge())
		await h.pump()
	}
	const end = old.liveEdge()
	old.write(source.next(0.6 * fs, false))
	h.rec.reportsThrough("rtl", old.epoch, old.liveEdge())
	h.rec.closed("a", snapshot("a", 0, end, LOW), null)
	await h.pump()
	expect(h.ops.map(o => [o.cut, o.outcome])).toEqual([
		["duration-limit", "finalized"],
		[null, null],
	])
	current = undefined
	h.rec.engineRemoved(old)
	h.rec.engineRemoved(old)
	await h.rec.idle()
	expect(h.rec.activeOn("rtl")).toBe(0)
	expect(h.ops[1]?.outcome).toBe("aborted")

	// Same source, stream, epoch and frequency, but a fresh clock.
	current = h.engine
	expect(current.liveEdge()).toBe(0)
	await h.feed(1, false)
	await transmission(h, "b", 3, {}, LOW)
	await h.feed(3.5, false)
	await h.rec.idle()
	expect(h.ops.slice(2)).toMatchObject([
		{ input: { observationId: "b" }, cut: "completed", outcome: "finalized" },
	])
	// All three seconds of speech and two seconds of hang, plus any pre-roll.
	expect(h.ops[2]!.frames).toBeGreaterThanOrEqual(5 * 8000)
}, 60_000)
