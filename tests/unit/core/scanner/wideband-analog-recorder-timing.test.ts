import { describe, expect, it } from "vitest"
import { onsetTrim } from "../../../../src/core/scanner/channel/onset-trim.js"
import { createWidebandNfmChain } from "../../../../src/core/scanner/channel/wideband-nfm.js"
import {
	FakeEngine,
	HARNESS_T0,
	LOW,
	LOW_FS,
	LOW_OFFSET,
	harness,
	input,
	snapshot,
	transmission,
} from "./wideband-recorder-harness.js"

const shadow = { analogFm: false, shadowAllowed: true }
const radio = { fs: LOW_FS, offset: LOW_OFFSET, clock: () => 0 }

describe("wideband recorder timing", () => {
	it("keeps the original start when a disconnect resets the edge after ten seconds", async () => {
		let now = HARNESS_T0
		const h = harness({ ...radio, source: { syllables: true }, now: () => now })
		await h.feed(10, true, () => {
			const edge = h.engine.liveEdge()
			now = HARNESS_T0 + (edge * 1000) / h.fs
			if (edge >= 0.1 * h.fs)
				h.rec.track(input("a", snapshot("a", 0, edge, LOW)))
		})
		h.rec.reportsThrough("rtl", h.engine.epoch, Infinity)
		h.engine.liveEdge = () => 0
		h.rec.endStream(h.engine)
		await h.pump()
		await h.rec.idle()
		expect(h.ops[0]).toMatchObject({
			outcome: "finalized",
			cut: "stream-changed",
			signal: {
				startedAt: new Date(HARNESS_T0).toISOString(),
				durationMs: 10_000,
			},
		})
	}, 60_000)

	it("rolls at 120 s in a 15 s hang and dates part two from the reply at 128 s", async () => {
		const h = harness({
			...radio,
			source: { syllables: true },
			liveClock: true,
			hangMs: 15_000,
		})
		await transmission(h, "a", 118, {}, LOW)
		await h.feed(9.4, false) // transmission closes 600 ms after the last sample
		await transmission(h, "b", 4, {}, LOW)
		await h.feed(16, false)
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual(["finalized", "finalized"])
		expect(h.ops.map(o => o.signal)).toEqual([
			{ startedAt: new Date(HARNESS_T0).toISOString(), durationMs: 118_000 },
			{
				startedAt: new Date(HARNESS_T0 + 128_000).toISOString(),
				durationMs: 4_000,
			},
		])
	}, 120_000)

	it("judges the last syllables of a short shadow at either close delay, after privacy checks", async () => {
		for (const [delay, queued] of [
			[0.6, false],
			[0.9, false],
			[0.6, true],
		] as const) {
			for (const kind of [
				"speech",
				"noise",
				"encrypted",
				"disabled",
				"late veto",
			]) {
				const h = harness({ ...radio, source: { syllables: true } })
				await h.feed(0.5, false)
				const start = h.engine.liveEdge()
				const report = () => {
					const edge = h.engine.liveEdge()
					if (edge >= start + 0.1 * h.fs)
						h.rec.track(
							input("v", snapshot("v", start, edge, LOW), {
								analogFm: false,
								shadowAllowed: true,
							}),
						)
				}
				await h.feed(queued ? 2.4 : 2.85, kind !== "noise", report)
				if (queued) {
					h.engine.write(h.src.next(0.45 * h.fs, kind !== "noise"))
					report()
				}
				const end = h.engine.liveEdge()
				if (queued) h.engine.write(h.src.next(delay * h.fs, false))
				else await h.feed(delay, false)
				const veto = h.rec.closed("v", snapshot("v", start, end, LOW), null, {
					analogFm: false,
					discoveryId: "d_1",
					encrypted: kind === "encrypted",
					recordAllowed: kind !== "disabled",
				})
				expect(veto).toBeTypeOf("function")
				if (kind === "noise") {
					expect(h.rec.diagnostics().counts["discarded:unclassed"]).toBe(1)
					expect(h.rec.activeOn("rtl")).toBe(0)
				}
				if (kind === "encrypted" || kind === "disabled")
					expect(h.rec.diagnostics().recent.at(-1)?.code).toBe(
						kind === "encrypted"
							? "refused:encrypted"
							: "refused:record-disabled",
					)
				if (kind === "late veto") {
					// The final samples class the file before independent evidence arrives.
					await h.pump()
					expect(h.ops.map(o => o.outcome)).toEqual([null])
					veto!()
				}
				await h.feed(4 - delay, false)
				await h.fire()
				expect(h.warnings).toEqual([])
				if (kind === "speech") {
					expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
					expect(h.ops[0]!.frames).toBeGreaterThan(2.85 * 8000)
				} else if (kind === "late veto") {
					expect(h.ops.map(o => o.outcome)).toEqual(["aborted"])
					expect(h.ops[0]!.noise).toBeUndefined()
				} else {
					expect(h.ops.filter(o => o.outcome === "finalized")).toEqual([])
					expect(h.ops.some(o => o.noise !== undefined)).toBe(false)
					if (kind === "noise" || delay === 0.6) expect(h.ops).toEqual([])
				}
			}
		}
	}, 60_000)
})

it.each([0, 2000])(
	"a closed shadow cannot claim the next voice with a %i ms hang",
	async hangMs => {
		const h = harness({ ...radio, hangMs, txOf: id => "tx_" + id })
		await h.feed(0.5, false)
		const a = h.engine.liveEdge()
		await h.feed(2, true, () =>
			h.rec.track(
				input("a", snapshot("a", a, h.engine.liveEdge(), LOW), {
					...shadow,
					discoveryId: "x",
				}),
			),
		)
		const end = h.engine.liveEdge()
		// A closes 600 ms late, when the first 100 ms of B are already in the ring.
		await h.feed(0.5, false)
		const b = h.engine.liveEdge()
		await h.feed(0.1, true)
		expect(h.rec.diagnostics().recent.at(-1)?.code).toBe("voiced")
		h.rec.closed("a", snapshot("a", a, end, LOW), null)
		const report = () =>
			h.rec.track(
				input("b", snapshot("b", b, h.engine.liveEdge(), LOW), {
					discoveryId: "y",
				}),
			)
		report()
		await h.feed(2, true, report)
		h.rec.closed("b", snapshot("b", b, h.engine.liveEdge(), LOW), null)
		await h.feed(3.5, false)
		await h.rec.idle()
		expect(
			h.ops.map(o => [
				o.input.observationId,
				o.input.discoveryId,
				o.txIds,
				o.outcome,
			]),
		).toEqual([["b", "y", ["tx_b"], "finalized"]])
		expect(h.tones.map(t => t.observationId)).toEqual(["b"])
	},
	60_000,
)

it("frees the closing shadow's slot before the next channel can evict a live shadow", async () => {
	const h = harness(radio)
	await h.feed(0.3, true)
	const t = (id: string, offset: number) =>
		snapshot(id, 0, h.engine.liveEdge(), { centreHz: LOW.centreHz - offset })
	const a = t("a", 0)
	const b = t("b", 20000)
	h.rec.track(input("a", a, shadow))
	h.rec.track(input("b", b, shadow))
	expect(h.rec.activeOn("rtl")).toBe(2)
	h.rec.closed("b", b, null)
	h.rec.track(input("c", t("c", 40000)))
	h.rec.track(input("a", a))
	expect(h.rec.owns("a")).toBe(true)
	expect(h.rec.owns("c")).toBe(true)
	expect(h.rec.diagnostics().counts.evicted).toBeUndefined()
	await h.rec.stop()
})

it.each(["pending retune", "over limit", "at limit"])(
	"settles the shadow without another turn or more IQ: %s",
	async mode => {
		const h = harness({ ...radio, source: { syllables: true } })
		await h.feed(0.5, false)
		const start = h.engine.liveEdge()
		const report = () =>
			h.rec.track(
				input("a", snapshot("a", start, h.engine.liveEdge(), LOW), shadow),
			)
		await h.feed(2.4, true, report)
		const at = h.engine.liveEdge()
		if (mode === "pending retune")
			Object.assign(h.engine.epoch, { pendingRetuneSample: at })
		h.engine.write(h.src.next(h.fs / 2 + Number(mode === "over limit"), true))
		report()
		const end = h.engine.liveEdge()
		h.rec.closed("a", snapshot("a", start, end, LOW), null)
		if (mode === "at limit") {
			expect(h.ops).toHaveLength(1)
		} else {
			expect(h.rec.diagnostics().counts["discarded:unclassed"]).toBe(1)
			expect(h.rec.activeOn("rtl")).toBe(0)
			expect(h.engine.tapCount).toBe(0)
		}
		await h.rec.stop()
	},
)

it("shares 15 ms across closes and starts fresh next turn", async () => {
	let ms = 0
	const h = harness({ ...radio, clock: () => ms })
	await h.feed(0.1, false)
	const read = h.engine.readRing.bind(h.engine)
	h.engine.readRing = (from, to) => {
		ms += 3
		return read(from, to)
	}
	const close = (id: string, offset: number) => {
		const t = snapshot(id, 0, h.engine.liveEdge(), {
			centreHz: LOW.centreHz - offset,
		})
		h.rec.track(input(id, t, shadow))
		h.rec.closed(id, t, null)
	}
	close("a", 0)
	expect(ms).toBe(12) // Four slices.
	close("b", 10000)
	expect(ms).toBe(15) // Only one slice remains.
	close("c", 20000)
	expect(ms).toBe(15)
	expect(h.rec.diagnostics().counts["discarded:unclassed"]).toBe(3)
	expect(h.rec.activeOn("rtl")).toBe(0)
	await h.turn()
	close("d", 30000)
	expect(ms).toBe(27)
	expect(h.rec.diagnostics().counts["discarded:unclassed"]).toBe(4)
	await h.rec.stop()
})

it.each([14, 15])(
	"checks the deadline before judging a 450 ms rescue after %i ms",
	async elapsed => {
		let lastRead = false
		let ms = 0
		const h = harness({
			...radio,
			// The check after the last slice sees 14 ms in both cases.
			clock: () => {
				const now = ms
				if (lastRead) ms = elapsed
				return now
			},
			source: { syllables: true },
		})
		await h.feed(0.5, false)
		const start = h.engine.liveEdge()
		const report = () =>
			h.rec.track(
				input("a", snapshot("a", start, h.engine.liveEdge(), LOW), shadow),
			)
		await h.feed(2.4, true, report)
		h.engine.write(h.src.next(0.45 * h.fs, true))
		report()
		const end = h.engine.liveEdge()
		const read = h.engine.readRing.bind(h.engine)
		h.engine.readRing = (from, to) => {
			if (to === end) {
				lastRead = true
				ms = 14
			}
			return read(from, to)
		}
		h.rec.closed("a", snapshot("a", start, end, LOW), null)
		expect(ms).toBe(elapsed)
		expect(h.ops).toHaveLength(elapsed < 15 ? 1 : 0)
		if (elapsed === 15) {
			expect(h.rec.diagnostics().counts["discarded:unclassed"]).toBe(1)
			expect(h.rec.activeOn("rtl")).toBe(0)
		}
		await h.rec.stop()
	},
)

it.each(["pre-roll", "privacy bar", "previous file"])(
	"an unwritten shadow leaves the next call's start at the %s",
	async floor => {
		const h = harness(radio)
		const fs = h.fs
		if (floor === "previous file") {
			await transmission(h, "first", 2, {}, LOW)
			await h.feed(1.4, false) // End of the first file's hang.
		} else await h.feed(0.5, false)
		const start = h.engine.liveEdge()
		await h.feed(floor === "previous file" ? 0.2 : 1.9, true)
		const onset = h.engine.liveEdge()
		await h.feed(0.1, true)
		const a = snapshot("a", start, h.engine.liveEdge(), LOW)
		// Report both calls late, after any previous file cleared its holdback.
		await h.feed(0.725, true)
		if (floor === "previous file") await h.rec.idle()
		h.rec.track(input("a", a, shadow))
		await h.pump()
		h.rec.closed("a", a, null)
		expect(h.rec.diagnostics().counts["discarded:unclassed"]).toBe(1)
		expect(h.rec.activeOn("rtl")).toBe(0)

		let expected = onset - (3 * fs) / 10
		if (floor === "previous file") {
			expect(h.ops[0]?.outcome).toBe("finalized")
			expected = start
		} else if (floor === "privacy bar") {
			expected = onset - fs / 20
			h.rec.notePrivacy(snapshot("v", start, expected, LOW), true, true, true)
		}
		const read = h.engine.readRing.bind(h.engine)
		let firstRead: number | undefined
		h.engine.readRing = (from, to) => {
			firstRead ??= from
			return read(from, to)
		}
		const report = () =>
			h.rec.track(input("b", snapshot("b", onset, h.engine.liveEdge(), LOW)))
		report()
		await h.pump()
		expect(firstRead).toBe(expected)
		await h.feed(1.5, true, report)
		h.rec.closed("b", snapshot("b", onset, h.engine.liveEdge(), LOW), null)
		await h.feed(3.5, false)
		await h.rec.idle()
		expect(h.ops.at(-1)).toMatchObject({
			input: { observationId: "b" },
			outcome: "finalized",
		})
	},
	60_000,
)

it.each([1.975, 2, 2.3])(
	"keeps call ownership across a %s s gap while the first write settles",
	async gap => {
		const { promise: hold, resolve } = Promise.withResolvers<void>()
		const open = new Set(["a", "b"])
		const h = harness({
			...radio,
			hold,
			source: { syllables: true },
			txOf: id => (open.has(id) ? "tx_" + id : null),
		})
		await h.feed(0.5, false)
		const start = h.engine.liveEdge()
		await h.feed(2.85, true, () =>
			h.rec.track(
				input("a", snapshot("a", start, h.engine.liveEdge(), LOW), {
					...shadow,
					discoveryId: "x",
				}),
			),
		)
		const end = h.engine.liveEdge()
		await h.feed(0.6, false)
		h.rec.closed("a", snapshot("a", start, end, LOW), null)
		open.delete("a")
		expect(h.ops).toHaveLength(1)
		await h.feed(gap - 0.6, false)
		const b = h.engine.liveEdge()
		await h.feed(0.1, true)
		const report = () =>
			h.rec.track(
				input("b", snapshot("b", b, h.engine.liveEdge(), LOW), {
					discoveryId: "y",
				}),
			)
		const split = gap >= 2
		const read = h.engine.readRing.bind(h.engine)
		let firstRead: number | undefined
		h.engine.readRing = (from, to) => {
			firstRead ??= from
			return read(from, to)
		}
		report()
		expect(h.rec.activeOn("rtl")).toBe(split ? 2 : 1)
		await h.pump()
		if (split) expect(firstRead).toBe(Math.max(end + 2 * h.fs, b - 0.3 * h.fs))
		await h.feed(3, true, report)
		h.rec.closed("b", snapshot("b", b, h.engine.liveEdge(), LOW), null)
		open.delete("b")
		await h.feed(3.5, false)
		expect(h.ops).toHaveLength(split ? 2 : 1)
		for (const op of h.ops) {
			expect(op.cut).toBe("completed")
			expect(op.outcome).toBeNull()
			expect(h.rec.bindingLive(op.input.binding)).toBe(true)
		}
		resolve()
		await h.rec.idle()
		expect(h.rec.activeOn("rtl")).toBe(0)
		expect(
			h.ops.map(o => [
				o.input.observationId,
				o.input.discoveryId,
				o.input.txId,
				o.txIds,
				o.input.binding.channelGeneration,
				o.outcome,
			]),
		).toEqual(
			split
				? [
						["a", "x", "tx_a", ["tx_a"], 1, "finalized"],
						["b", "y", "tx_b", ["tx_b"], 1, "finalized"],
					]
				: [["a", "x", "tx_a", ["tx_a", "tx_b"], 1, "finalized"]],
		)
		expect(new Set(h.ops.map(o => o.input.binding.channelId)).size).toBe(
			split ? 2 : 1,
		)
		expect(
			h.rec
				.diagnostics()
				.recent.filter(d => d.code === "finalized")
				.map(d => [d.observationId, d.discoveryId, d.receipt?.outcome])
				.sort(),
		).toEqual(
			split
				? [
						["a", "x", "finalized"],
						["b", "y", "finalized"],
					]
				: [["a", "x", "finalized"]],
		)
		// A qualified by its own audio. Only the snapshot-classed file publishes a tone.
		expect(h.tones).toEqual([{ observationId: split ? "b" : "a", hz: 67 }])
	},
	60_000,
)

it.each([true, false])(
	"a full source retries B from the hang boundary once A settles (syllables %s)",
	async syllables => {
		const { promise: hold, resolve } = Promise.withResolvers<void>()
		const h = harness({
			...radio,
			hold,
			source: { syllables },
			liveClock: true,
		})
		await transmission(h, "a", 2, {}, LOW)
		await h.feed(1.4, false)
		const seam = h.engine.liveEdge()
		// A second channel is too young for eviction. Neither session may be stolen.
		const other = snapshot("other", seam, seam + 1, {
			centreHz: LOW.centreHz - 2 * LOW_OFFSET,
		})
		h.rec.track(input("other", other))
		const report = () =>
			h.rec.track(input("b", snapshot("b", seam, h.engine.liveEdge(), LOW)))
		// A has left the ring reader before the first report, so its writer still
		// counts and no live predecessor can hand off a slot.
		await h.feed(1.025, true)
		expect(h.ops[0]).toMatchObject({ cut: "completed", outcome: null })
		expect(h.engine.tapCount).toBe(1)
		report()
		expect(h.rec.owns("b")).toBe(false)
		expect(h.rec.diagnostics().counts["refused:slots"]).toBe(1)
		expect(h.rec.activeOn("rtl")).toBe(2)
		resolve()
		await h.feed(0.075, true)
		expect(h.ops[0]?.outcome).toBe("finalized")
		expect(h.rec.activeOn("rtl")).toBe(1)
		report()
		expect(h.rec.owns("b")).toBe(true)
		expect(h.rec.owns("other")).toBe(true)
		h.rec.closed("other", other, null)
		await h.feed(0.2, true, report)
		// Measure the expected trim on fresh IQ. The steady fixture's high tones
		// can sound like static. Speech must keep every frame from the boundary.
		const chain = createWidebandNfmChain({
			inputRateHz: h.fs,
			offsetHz: LOW_OFFSET,
		})
		const head = chain.process(
			h.engine.readRing(seam, h.engine.liveEdge())!.bytes,
		)
		const trim = onsetTrim(head, head.length).cutSamples
		if (syllables) expect(trim).toBe(0)
		await h.feed(1.7, true, report)
		h.rec.closed("b", snapshot("b", seam, h.engine.liveEdge(), LOW), null)
		await h.feed(3.5, false)
		await h.rec.idle()
		expect(
			h.ops.map(o => [o.input.observationId, o.frames, o.outcome]),
		).toEqual([
			["a", 32000, "finalized"],
			["b", 40000 - trim, "finalized"],
		])
		expect(h.ops[1]?.verdict?.startedAt).toBe(
			new Date(HARNESS_T0 + 4000 + trim / 8).toISOString(),
		)
		expect(h.rec.diagnostics().counts.evicted).toBeUndefined()
	},
	60_000,
)

it("shutdown during the holdback caps A even if it already demodulated B", async () => {
	const h = harness(radio)
	await transmission(h, "a", 2, {}, LOW)
	await h.feed(1.4, false)
	const seam = h.engine.liveEdge()
	await h.feed(0.3, true)
	h.rec.track(input("b", snapshot("b", seam, h.engine.liveEdge(), LOW)))
	await h.feed(0.5, true)
	h.rec.reportsThrough("rtl", h.engine.epoch, Infinity)
	await h.rec.stop()
	expect(h.ops[0]).toMatchObject({
		input: { observationId: "a" },
		frames: 32000,
		cut: "shutdown",
		outcome: "finalized",
	})
	expect(h.rec.activeOn("rtl")).toBe(0)
}, 60_000)

it("a late digital decode of A still vetoes A while B records independently", async () => {
	let decoded = false
	const h = harness({
		...radio,
		decodedLabel: id =>
			decoded && id === "x"
				? { protocol: "dmr", observationId: "a", at: HARNESS_T0 }
				: null,
	})
	await transmission(h, "a", 2, { discoveryId: "x" }, LOW)
	await h.feed(1.4, false)
	const seam = h.engine.liveEdge()
	await h.feed(0.3, true)
	const report = () =>
		h.rec.track(
			input("b", snapshot("b", seam, h.engine.liveEdge(), LOW), {
				discoveryId: "y",
			}),
		)
	report()
	decoded = true
	await h.feed(2, true, report)
	h.rec.closed("b", snapshot("b", seam, h.engine.liveEdge(), LOW), null)
	await h.feed(3.5, false)
	await h.rec.idle()
	expect(
		h.ops.map(o => [o.input.observationId, o.input.discoveryId, o.outcome]),
	).toEqual([
		["a", "x", "aborted"],
		["b", "y", "finalized"],
	])
	expect(h.tones).toEqual([{ observationId: "b", hz: 67 }])
}, 60_000)

it.each([
	"suspect prior",
	"protected neighbour",
	"digital shadow",
	"full store",
])(
	"a sealed predecessor leaves room for a single-report reply beside a %s",
	async scenario => {
		const suspect = scenario === "suspect prior"
		let reservations = 0
		let full = false
		const h = harness({
			analogActive: () => (full ? 8 : 0),
			budget: 0.25,
			reserveCores: cores => {
				if (reservations >= 2 || cores > 0.25) return null
				reservations++
				return () => {
					reservations--
				}
			},
			...radio,
			source: { ctcssHz: null },
			voicePrior: () =>
				suspect
					? {
							class: "fsk2-wide",
							labels: [],
							analogVoice: () => false,
						}
					: null,
		})
		// Relative to A's last activity. B at 2.1–2.7 s has only the 2.4 s report.
		await transmission(h, "a", 3.2, {}, LOW)
		await h.feed(1.5, false)
		const b = h.engine.liveEdge()
		const other = snapshot("other", b, b + 1, {
			centreHz: LOW.centreHz - 2 * LOW_OFFSET,
		})
		if (!suspect)
			h.rec.track(
				input(
					"other",
					other,
					scenario === "digital shadow"
						? { ...shadow, spectralDigital: true }
						: {},
				),
			)
		full = scenario === "full store"
		const reply = async (id: string) => {
			const start = h.engine.liveEdge()
			await h.feed(0.3, true)
			h.rec.track(input(id, snapshot(id, start, h.engine.liveEdge(), LOW)))
			expect(h.rec.owns(id)).toBe(true)
			await h.feed(0.3, true)
			const end = h.engine.liveEdge()
			await h.feed(0.5, false)
			h.rec.closed(id, snapshot(id, start, end, LOW), null)
		}
		await reply("b")
		full = false
		// B closed at 3.2 s, after A's ordinary finish. No grace timer has fired.
		const outcome = h.ops[0]?.outcome
		if (suspect) {
			await h.feed(1.6, false)
			await reply("c") // 4.8–5.4 s, reported only at 5.1 s.
		} else {
			expect(h.rec.owns("other")).toBe(true)
			h.rec.closed("other", other, null)
		}
		expect(outcome).toBe("finalized")
		expect(h.rec.diagnostics().counts.evicted).toBeUndefined()
		expect(h.rec.diagnostics().counts["refused:slots"]).toBeUndefined()
		await h.feed(3.5, false)
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => [o.input.observationId, o.outcome])).toEqual(
			(suspect ? ["a", "b", "c"] : ["a", "b"]).map(id => [id, "finalized"]),
		)
		expect(h.rec.activeOn("rtl")).toBe(0)
		expect(reservations).toBe(0)
	},
	60_000,
)

it("a sealed roll-over already ended in the same drain releases its slot", async () => {
	const h = harness(radio)
	await transmission(h, "a", 118.2, {}, LOW)
	await h.feed(1.15, false)
	expect(h.engine.liveEdge()).toBe(119.95 * h.fs)
	// No drains from 119.95 to 121.25. One advance sees end, start, end.
	h.engine.write(h.src.next(0.25 * h.fs, false))
	const b = h.engine.liveEdge()
	h.engine.write(h.src.next(0.3 * h.fs, true))
	const report = () =>
		h.rec.track(input("b", snapshot("b", b, h.engine.liveEdge(), LOW)))
	report()
	h.engine.write(h.src.next(0.75 * h.fs, true))
	expect(h.engine.liveEdge()).toBe(121.25 * h.fs)
	await h.pump()
	expect(h.rec.diagnostics().sessions.map(s => s.observationId)).toEqual(["b"])
	expect(h.engine.tapCount).toBe(1)
	await h.feed(2, true, report)
	h.rec.closed("b", snapshot("b", b, h.engine.liveEdge(), LOW), null)
	await h.feed(3.5, false)
	await h.rec.idle()
	expect(h.ops.map(o => [o.input.observationId, o.cut, o.outcome])).toEqual([
		["a", "duration-limit", "finalized"],
		["b", "completed", "finalized"],
	])
	expect(h.engine.tapCount).toBe(0)
	expect(h.rec.activeOn("rtl")).toBe(0)
}, 120_000)

it("a chain of immediate replies cannot keep adding draining sessions", async () => {
	const h = harness({ ...radio, hangMs: 0 })
	// No intervening drains, even with no hang. A full source can overlap once.
	for (const id of ["a", "b", "c", "d"]) {
		const start = h.engine.liveEdge()
		h.engine.write(h.src.next(h.fs / 10, true))
		const t = snapshot(id, start, h.engine.liveEdge(), LOW)
		h.rec.track(input(id, t))
		expect(h.rec.owns(id)).toBe(id !== "d")
		h.rec.closed(id, t, null)
	}
	expect(h.rec.activeOn("rtl")).toBe(3)
	expect(h.rec.diagnostics().counts["refused:slots"]).toBe(1)
	expect(h.rec.diagnostics().counts.evicted).toBeUndefined()
	await h.feed(1.1, false)
	await h.rec.idle()
	expect(h.rec.activeOn("rtl")).toBe(0)
})

it.each(["opted out", "not analog", "no CPU"])(
	"an unstarted reply (%s) preserves the first call's late encryption check",
	async reason => {
		let full = false
		const h = harness({
			...radio,
			source: { ctcssHz: null },
			voicePrior: () => ({
				class: "fsk2-wide",
				labels: [],
				analogVoice: () => false,
			}),
			reserveCores: () => (full ? null : () => undefined),
		})
		await h.feed(3.2, true, () =>
			h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
		)
		const end = h.engine.liveEdge()
		await h.feed(0.6, false)
		const encrypted = h.rec.closed("a", snapshot("a", 0, end, LOW), null)
		await h.feed(1.5, false)
		const b = h.engine.liveEdge() // +2.1 s
		await h.feed(0.3, true)
		full = reason === "no CPU"
		const info = {
			analogFm: reason !== "not analog",
			discoveryId: "d_1",
			recordAllowed: reason !== "opted out",
		}
		h.rec.track(input("b", snapshot("b", b, h.engine.liveEdge(), LOW), info))
		expect(h.rec.owns("b")).toBe(false)
		await h.feed(0.3, true)
		const last = h.engine.liveEdge()
		await h.feed(0.5, false)
		h.rec.closed("b", snapshot("b", b, last, LOW), null, info) // +3.2 s
		await h.feed(0.8, false)
		expect(h.engine.liveEdge()).toBe(end + 4 * h.fs)
		const before = h.ops[0]?.outcome
		encrypted!()
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => [o.input.observationId, o.outcome])).toEqual([
			["a", "aborted"],
		])
		expect(before).toBeNull()
		expect(h.ops[0]?.noise).toBeUndefined()
	},
	60_000,
)

it("a lagging handoff keeps the offset probe's CPU room until A catches up", async () => {
	const fs = 2_400_000
	const second = new FakeEngine(fs)
	let used = 2 * 0.08 // Two engines within one core.
	const requests: number[] = []
	const h = harness({
		fs,
		budget: 1,
		clock: () => 0,
		engine: (id, first) => (id === "rtl" ? first : second),
		recordingCpu: () => ({
			label: "calm",
			ownCores: 0.5,
			capacityCores: 8,
			guardPercent: 90,
			hostPercent: 0,
		}),
		reserveCores: cores => {
			requests.push(cores)
			if (used + cores > 1) return null
			used += cores
			return () => {
				used -= cores
			}
		},
	})
	const end = 0.6 * fs
	const a = snapshot("a", 0, end)
	h.engine.write(new Uint8Array(end * 2).fill(128))
	h.rec.track(input("a", a))
	h.rec.closed("a", a, null)
	h.engine.write(new Uint8Array(2 * 1.95 * fs).fill(128))
	await h.pump()
	const at = h.engine.liveEdge()
	expect(at).toBe(end + 1.95 * fs)
	for (const [id, sourceId, centreHz] of [
		["x", "rtl", 100_100_000],
		["y", "rtl", 100_150_000],
		["z", "rtl2", 100_100_000],
	] as const) {
		const t = snapshot(id, at - 1, at, { sourceId, centreHz })
		h.rec.track(input(id, t, { sourceId }))
	}
	expect(h.rec.activeOn("rtl")).toBe(3)
	expect(h.rec.activeOn("rtl2")).toBe(1)
	expect(used).toBeCloseTo(0.4464, 6)
	// B reports at +2.4 s while A still owes the final 50 ms to its +2 s seal.
	h.engine.write(new Uint8Array(2 * 0.45 * fs).fill(128))
	const b = input("b", snapshot("b", end + 2.1 * fs, h.engine.liveEdge()))
	h.rec.track(b)
	expect(h.rec.owns("b")).toBe(false)
	expect(requests.at(-1)).toBeCloseTo(0.6716, 6)
	expect(h.rec.diagnostics().counts["refused:cpu"]).toBe(1)
	expect(used + 0.5).toBeLessThan(1)
	await h.pump()
	h.rec.track(b)
	expect(h.rec.owns("b")).toBe(true)
	expect(used).toBeCloseTo(0.4464, 6)
	await h.rec.stop()
	expect(used).toBeCloseTo(0.16, 6)
}, 60_000)
