import fc from "fast-check"
import { expect, it } from "vitest"
import {
	FakeEngine,
	HARNESS_T0,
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
import { fadeIn } from "../../../../src/core/scanner/channel/onset-trim.js"
import { createWidebandNfmChain } from "../../../../src/core/scanner/channel/wideband-nfm.js"
import { RecordingPrivacy } from "../../../../src/core/scanner/channel/recording-privacy.js"
import { FskSource, NfmSource } from "./wideband-nfm-fixtures.js"

const vetoes = [{ encrypted: true }, { recordAllowed: false }] as const
const clear = { discoveryId: "d_1", analogFm: true }
const epoch = { stream: 1, epoch: 1 }
const digital = {
	discoveryId: "d_2",
	analogFm: false,
	nonAnalog: true,
	digitalClass: true,
}
const opts = { fs, offset, manualReports: true }
type H = ReturnType<typeof harness>

function cut(h: H, at: number) {
	h.rec.track(input("c", snapshot("c", at, at + fs / 10, LOW), digital))
}

function drained(h: H) {
	h.rec.reportsThrough("rtl", epoch, Infinity)
	return h.rec.idle()
}

// Independent of the recorder, demodulate each contiguous run from scratch.
// A 25 ms hole at 1 s consumes no signal samples and occupies 200 zero frames.
function reference(gap: boolean) {
	const src = new NfmSource({ fs, offsetHz: offset })
	const fresh = () =>
		createWidebandNfmChain({ inputRateHz: fs, offsetHz: offset })
	let chain = fresh()
	const out = new Int16Array(32000)
	for (let i = 0; i < 160; i++) {
		if (gap && i === 40) chain = fresh()
		else out.set(chain.process(src.next(fs / 40, true)), i * 200)
	}
	return Buffer.from(fadeIn(out).buffer)
}

// Reuse the same seeded IQ across runs. Each recorder still demodulates it
// independently of the reference, with a fresh chain on either side of a gap.
function replay(h: H, iq: Uint8Array, report: () => void) {
	let at = 0
	return async (chunks: number, active = true, skip = 0) => {
		for (let i = 0; i < chunks; ++i) {
			const end = at + fs / 20
			h.engine.write(iq.subarray(at, end), i ? 0 : skip)
			at = end
			if (active) report()
			await h.pump()
		}
	}
}

it("no barred PCM reaches a recording or noise quarantine, and clean controls survive", async () => {
	const expected = [reference(false), reference(true)]
	const iq = new NfmSource({ fs, offsetHz: offset }).next(5 * fs, true)
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				path: fc.constantFrom("digital", "retune", "stream", "hang", "roll"),
				veto: fc.constantFrom(...vetoes),
				early: fc.boolean(),
				wait: fc.boolean(),
				gap: fc.boolean(),
				hz: fc.constantFrom(-5001, -5000, 0, 4900, 5100),
				drift: fc.constantFrom(-200, 0, 200),
				edge: fc.constantFrom(-1, 0, 1, -fs / 5),
			}),
			async ({ path, veto, early, wait, gap, hz, drift, edge }) => {
				const pcm: Buffer[][] = []
				let busy = false
				const h = harness({
					...opts,
					analogActive: () => (busy ? 8 : 0),
					beginWrap: begin => i => {
						const op = begin(i)
						const chunks: Buffer[] = []
						pcm.push(chunks)
						return {
							...op,
							push: chunk => {
								chunks.push(Buffer.from(chunk.slice().buffer))
								return op.push(chunk)
							},
						}
					},
				})
				const reportA = () => {
					h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW)))
					busy = wait
				}
				const feed = replay(h, iq, reportA)
				await feed(40)
				if (path === "roll") shortRoll(h)
				await feed(gap ? 39 : 40, true, gap ? fs / 40 : 0)
				const end = (path === "hang" ? 4 : 2) * fs
				const from = end + edge
				const b = (delta: number) =>
					snapshot("b", from, from + fs / 4, { centreHz: LOW.centreHz + delta })
				const report = () => {
					h.rec.track(input("b", b(hz), { channelOwned: true }))
					h.rec.closed("b", b(hz + drift), null, { ...clear, ...veto })
				}
				if (early) report()
				if (path === "digital") cut(h, end)
				else if (path === "hang")
					h.rec.closed("a", snapshot("a", 0, 2 * fs, LOW), null)
				else if (path !== "roll")
					h.engine.epoch = {
						...h.engine.epoch,
						[path === "stream" ? "stream" : "epoch"]: 2,
						startSample: end,
					}
				if (path === "roll") await feed(40)
				else await feed(path === "hang" ? 120 : 12, false)
				h.rec.reportsThrough("rtl", epoch, end + fs - 1)
				if (!early) report()
				busy = false
				h.rec.closed("tick", snapshot("tick", 0, 1, LOW), null)
				h.rec.reportsThrough("rtl", epoch, end + fs)
				if (path === "roll") {
					await feed(30)
					busy = false
					h.rec.reportsThrough("rtl", epoch, Infinity)
					await h.rec.stop()
				}
				await h.rec.idle()
				const near =
					Math.min(hz, hz + drift) <= 5000 && Math.max(hz, hz + drift) >= -5000
				const ranges: [number, number][] = [[0, end]]
				if (path === "roll") ranges.push([2 * fs, 3.75 * fs])
				expect(h.ops).toHaveLength(ranges.length)
				for (const [i, [start, stop]] of ranges.entries()) {
					const op = h.ops[i]!
					const barred = near && from < stop && from + fs / 4 > start
					expect(op.outcome === "finalized" || !!op.noise).toBe(!barred)
					const actual = Buffer.concat(pcm[i]!)
					const oracle = expected[Number(gap)]!.subarray(start / 6, stop / 6)
					if (!barred) expect(actual.equals(oracle)).toBe(true)
				}
			},
		),
		{ numRuns: 100 },
	)
}, 120_000)

// A fresh chain sees the same pre-roll and filter history, but no IQ at or
// after the private track. The recorder fades the head after trimming it.
function digitalCutReference(h: H, from: number, end: number) {
	const chain = createWidebandNfmChain({ inputRateHz: fs, offsetHz: offset })
	const samplesPerFrame = fs / 8000
	const pcm = new Int16Array((end - from) / samplesPerFrame)
	for (let at = from; at < end; at += fs / 40) {
		const slice = h.engine.readRing(at, Math.min(at + fs / 40, end))!
		expect(slice.startSample).toBe(at)
		pcm.set(chain.process(slice.bytes), (at - from) / samplesPerFrame)
	}
	return pcm
}

for (const veto of vetoes) {
	const label = "encrypted" in veto ? "encrypted" : "opted out"
	it.each([0, 3, fs / 20])(
		`digital cut, either order, joined or close-only, including queued (${label}, %i samples of overlap)`,
		async overlap => {
			for (const queued of [true, false])
				for (const before of [true, false]) {
					const { promise: hold, resolve: release } =
						Promise.withResolvers<void>()
					const chunks: Buffer[] = []
					let full = false
					const h = harness({
						...opts,
						hold,
						liveClock: true,
						beginWrap: begin => i => {
							const op = begin(i)
							if (i.observationId !== "a") return op
							return {
								...op,
								push: chunk => {
									chunks.push(Buffer.from(chunk.slice().buffer))
									return op.push(chunk)
								},
							}
						},
						analogActiveOn: () => (full ? 6 : 0),
					})
					if (queued) {
						await transmission(h, "first", 2, {}, LOW)
						await h.feed(1.9, false)
						// Separate sessions can write concurrently. Fill the source to queue A.
						full = true
					}
					const planned = Math.max(0, h.engine.liveEdge() - 0.3 * fs)
					await transmission(h, "a", 2, {}, LOW)
					if (queued) {
						expect(h.ops.map(o => o.input.observationId)).toEqual(["first"])
						expect(h.rec.diagnostics().counts.voiced).toBe(2)
					}
					const at = h.engine.liveEdge()
					h.rec.reportsThrough("rtl", epoch, at)
					const b = snapshot("b", at - overlap, at + fs / 5, LOW)
					const reference = overlap ? null : digitalCutReference(h, planned, at)
					if (!before) h.rec.track(input("b", b))
					await h.feed(0.3, true)
					const bar = () => h.rec.closed("b", b, null, { ...clear, ...veto })
					if (before) bar()
					cut(h, at + fs / 5)
					await microtasks(16)
					if (!before) bar()
					full = false
					release()
					await drained(h)
					expect(h.ops.map(o => [o.input.observationId, o.outcome])).toEqual([
						...(queued ? [["first", "finalized"]] : []),
						["a", overlap ? "aborted" : "finalized"],
					])
					expect(h.ops.some(o => o.noise)).toBe(false)
					if (!reference) continue

					// Starts in this fixture are on whole milliseconds. Counting every
					// pushed frame gives the exclusive end, including any earlier writes.
					const a = h.ops.at(-1)!
					const start =
						((Date.parse(a.verdict!.startedAt!) - HARNESS_T0) * fs) / 1000
					expect(start + a.frames * (fs / 8000)).toBe(b.startSample)
					const expected = fadeIn(
						reference.subarray((start - planned) / (fs / 8000)),
					)
					expect(
						Buffer.concat(chunks).equals(Buffer.from(expected.buffer)),
					).toBe(true)
				}
		},
		60_000,
	)

	it(`retune with an admitted or parked file (${label})`, async () => {
		for (const parked of [true, false]) {
			const h = harness({ ...opts, source: { ctcssHz: null } })
			const end = 2 * fs
			await h.feed(2, true, () =>
				h.rec.track(
					input(
						"a",
						snapshot("a", 0, h.engine.liveEdge(), LOW),
						parked
							? { analogFm: false, shadowAllowed: true, discoveryId: null }
							: {},
					),
				),
			)
			h.engine.epoch = { ...h.engine.epoch, epoch: 2, startSample: end }
			await h.feed(0.3, false)
			if (parked)
				h.rec.closed("b", snapshot("b", end - fs / 5, end, LOW), null, {
					...clear,
					...veto,
				})
			h.rec.closed(
				"a",
				snapshot("a", 0, end, LOW),
				"epoch-changed",
				parked ? clear : { ...clear, ...veto },
			)
			await drained(h)
			expect(h.ops.some(o => o.outcome === "finalized" || o.noise)).toBe(false)
		}
	}, 60_000)

	it(`moving centre covers pre-roll in both directions (${label})`, async () => {
		for (const first of [4900, 5100]) {
			const h = harness({ fs, offset })
			const d = (hz: number) =>
				snapshot("d", 0, fs / 5, { centreHz: LOW.centreHz + hz })
			await h.feed(0.2, true)
			h.rec.track(input("d", d(first), { channelOwned: true }))
			await transmission(h, "a", 2, {}, LOW)
			h.rec.closed("d", d(10000 - first), null, { ...clear, ...veto })
			await h.feed(3, false)
			await h.rec.idle()
			expect(h.ops.some(o => o.outcome === "finalized" || o.noise)).toBe(false)
		}
	}, 60_000)

	it(`roll with a known end, veto one sample before the seam (${label})`, async () => {
		const h = harness(opts)
		await h.feed(1.8, true, () =>
			h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
		)
		shortRoll(h, 3)
		await h.feed(0.6, true)
		h.rec.closed("a", snapshot("a", 0, 1.8 * fs, LOW), null)
		await h.feed(0.7, true)
		expect(h.ops[0]?.frames).toBe(24000)
		expect(h.timers.filter(t => t.live).map(t => t.ms)).toEqual([2000])
		expect(h.ops[0]?.cut).toBeNull()
		h.rec.closed("b", snapshot("b", 3 * fs - 1, 3 * fs, LOW), null, {
			...clear,
			...veto,
		})
		await h.feed(2, false)
		await drained(h)
		expect(h.ops[0]?.outcome).toBe("aborted")
	}, 120_000)
}

it("overflow beyond 33 vetoes still spares a stable neighbour 5001 Hz away", async () => {
	const h = harness({ fs, offset })
	await transmission(h, "a", 2, {}, LOW)
	for (let i = 0; i < 2048; i++)
		h.rec.closed(
			String(i),
			snapshot(String(i), 0, fs, { centreHz: LOW.centreHz + 5001 }),
			null,
			{ ...clear, encrypted: true },
		)
	await h.feed(3, false)
	await h.rec.idle()
	expect(h.ops[0]?.outcome).toBe("finalized")
}, 60_000)

it("missing reports at the two second deadline or stop cancel exactly once", async () => {
	for (const stop of [false, true]) {
		let cancels = 0
		const h = harness({
			...opts,
			// Adding and subtracting the 2 s deadline here rounds up by a fraction of a ms.
			clock: () => 16000.000003,
			beginWrap: begin => i => {
				const op = begin(i)
				return {
					...op,
					cancel: (...args) => {
						cancels++
						op.cancel(...args)
					},
				}
			},
		})
		await transmission(h, "a", 2, {}, LOW)
		await h.feed(3, false)
		expect(h.ops[0]?.cut).toBeNull()
		if (stop) await h.rec.stop()
		else {
			expect(h.timers.find(t => t.live)?.ms).toBe(2000)
			await h.fire()
		}
		await drained(h)
		expect(cancels).toBe(1)
		expect(h.ops[0]?.outcome).toBe("aborted")
	}
}, 60_000)

it.each([false, true])(
	"a late veto blocks quarantine of otherwise identical noise (class at close: %s)",
	async atClose => {
		for (const cause of ["encrypted", "gap", "tail", "clear"]) {
			const encrypted = cause === "encrypted"
			const h = harness({
				...opts,
				voicePrior: () => ({
					labels: [],
					class: "analog-fm",
					analogVoice: () => false,
				}),
			})
			const fsk = new FskSource({
				fs,
				offsetHz: offset,
				levelsHz: [-1944, -648, 648, 1944],
			})
			await h.feed(1, false)
			for (let i = 0; i < 240; i++) {
				h.engine.write(fsk.next(fs / 40, true))
				h.rec.track(
					input(
						"a",
						snapshot("a", fs, h.engine.liveEdge(), LOW),
						atClose ? { analogFm: false, shadowAllowed: true } : {},
					),
				)
				await h.pump()
			}
			const veto = h.rec.closed(
				"a",
				snapshot("a", fs, 7 * fs, LOW),
				null,
				atClose ? clear : undefined,
			)
			await h.feed(3, false)
			if (atClose) {
				if (encrypted) veto!()
			} else
				h.rec.closed("b", snapshot("b", fs, 2 * fs, LOW), null, {
					...clear,
					encrypted,
				})
			if (cause === "gap") {
				h.rec.reportsThrough("rtl", epoch, fs)
				h.rec.reportsThrough("rtl", epoch, 10 * fs, 2 * fs)
			}
			if (cause === "tail") {
				h.rec.reportsThrough("rtl", epoch, 9 * fs - 1)
				h.rec.reportsDrained(h.engine)
				await h.rec.idle()
			} else await drained(h)
			expect(h.ops).toHaveLength(1)
			expect(h.ops[0]?.outcome).toBe("aborted")
			expect(h.ops[0]?.noise !== undefined).toBe(cause === "clear")
		}
	},
	60_000,
)

it("a late cut keeps the real samples beyond 240 sub-frame holes inside the gate", async () => {
	const h = harness(opts)
	const report = () =>
		h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW)))
	await h.feed(2, true, report)
	for (let i = 0; i < 240; i++) {
		h.engine.write(h.src.next(2395, true), 5)
		report()
		await h.pump()
	}
	await h.feed(1.2, true, report)
	cut(h, 9 * fs)
	h.rec.closed("b", snapshot("b", 9 * fs, 9.1 * fs, LOW), null, {
		...clear,
		encrypted: true,
	})
	await drained(h)
	expect(h.ops[0]?.outcome).toBe("aborted")
	expect(h.ops[0]?.noise).toBeUndefined()
}, 60_000)

it("no filter memory crosses silence at a rollover", async () => {
	const second: Buffer[] = []
	const h = harness({
		...opts,
		beginWrap: begin => i => {
			const op = begin(i)
			return {
				...op,
				push: chunk => {
					if (i.binding.channelGeneration === 2)
						second.push(Buffer.from(chunk.slice().buffer))
					return op.push(chunk)
				},
			}
		},
	})
	const report = () =>
		h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW)))
	await h.feed(1.9, true, report)
	shortRoll(h)
	const after = h.src.next(fs / 40, true)
	h.engine.write(after, fs / 10)
	report()
	await h.pump()
	await h.feed(1.75, true, report)
	h.rec.closed("b", snapshot("b", 1.8 * fs, 1.9 * fs, LOW), null, {
		...clear,
		encrypted: true,
	})
	h.rec.reportsThrough("rtl", epoch, Infinity)
	await h.rec.stop()
	expect(h.ops.map(o => o.outcome)).toEqual(["aborted", "finalized"])
	const fresh = createWidebandNfmChain({
		inputRateHz: fs,
		offsetHz: offset,
	}).process(after)
	expect(
		Buffer.concat(second)
			.subarray(0, fresh.byteLength)
			.equals(Buffer.from(fresh.buffer, fresh.byteOffset, fresh.byteLength)),
	).toBe(true)
}, 60_000)

it("a real close extends a synthetic veto after compaction, including all-barred overflow", () => {
	for (const allowed of [true, false]) {
		const p = new RecordingPrivacy("rtl", 1, 1)
		const report = (
			id: string,
			delta: number,
			ok: boolean,
			closed: boolean | "synthetic" = true,
			last = fs,
		) =>
			p.note(
				snapshot(id, 0, last, { centreHz: LOW.centreHz + delta }),
				false,
				ok,
				closed,
			)
		for (let i = 0; i < 1023; i++) report(String(i), 15001, allowed)
		report("d", 5100, false, "synthetic")
		for (let i = 0; i < 1025; i++) report("extra" + i, 20001, allowed)
		expect(p.conflict(LOW.centreHz, 0, fs)).toBeNull()
		report("d", 5100, true, false, 5 * fs)
		expect(p.conflict(LOW.centreHz + 5100, 4 * fs, 5 * fs)).not.toBeNull()
		report("d", 4900, true, true, 6 * fs)
		expect(p.conflict(LOW.centreHz, 5 * fs, 6 * fs)).not.toBeNull()
		expect(p.conflict(LOW.centreHz, 0, fs)).not.toBeNull()
	}
})

it("known veto trims only the pre-roll and retains two seconds of clear speech", async () => {
	const h = harness({ fs, offset })
	await h.feed(0.2, true)
	h.rec.closed("d", snapshot("d", 0, fs / 5, LOW), null, {
		...clear,
		recordAllowed: false,
	})
	await transmission(h, "a", 2, {}, LOW)
	await h.feed(3, false)
	await h.rec.idle()
	expect(h.ops[0]).toMatchObject({ outcome: "finalized", frames: 32000 })
}, 60_000)

it("keeps a completed hang when the first missing block starts at its end", async () => {
	const h = harness(opts)
	await transmission(h, "a", 4, {}, LOW)
	await h.feed(1.375, false)
	// Offset the demodulator by half a slice. The next slice straddles
	// the 6 s hang end, then analysis skips [6, 6.05) and recovers.
	h.engine.write(h.src.next(fs / 80, false))
	await h.pump()
	await h.feed(0.025, false)
	h.rec.reportsThrough("rtl", epoch, 6 * fs)
	await h.feed(0.975, false)
	h.rec.reportsThrough("rtl", epoch, 6.95 * fs, 6.05 * fs)
	// At 6.995 s the writer could push 60 frames of the crossing slice.
	h.engine.write(h.src.next((fs * 75) / 10000, false))
	await h.pump()
	expect(h.engine.liveEdge()).toBe(6.995 * fs)
	expect(h.ops[0]?.frames).toBe(47_900)
	await h.feed(0.025, false)
	h.rec.reportsThrough("rtl", epoch, 7 * fs)
	await h.rec.idle()
	expect(h.ops[0]).toMatchObject({ outcome: "finalized", frames: 47_900 })
}, 60_000)

it("only worker gaps overlapping the file veto it, including on a clean shutdown", async () => {
	for (const at of [0, 3 * fs, 5 * fs - 1, 5 * fs, 6 * fs]) {
		const h = harness(opts)
		await h.feed(1, false)
		await transmission(h, "a", 2, {}, LOW)
		await h.feed(3, false)
		if (at > 0) h.rec.reportsThrough("rtl", epoch, at)
		h.rec.reportsThrough("rtl", epoch, 6 * fs, at === 0 ? fs / 2 : at + fs / 40)
		h.rec.reportsDrained(h.engine)
		await h.rec.stop()
		const overlap = at === 3 * fs || at === 5 * fs - 1
		expect(h.ops.map(o => o.outcome)).toEqual([
			overlap ? "aborted" : "finalized",
		])
		expect(h.ops[0]?.noise).toBeUndefined()
	}
}, 60_000)

it("a retune clears its old visit only if the worker drained", async () => {
	for (const failed of [false, true]) {
		let ms = 0
		const h = harness({ ...opts, clock: () => ms })
		await h.feed(2, true, () =>
			h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
		)
		h.rec.reportsThrough("rtl", epoch, 1.8 * fs)
		if (failed) h.rec.reportsIncomplete(h.engine)
		h.engine.epoch = { ...h.engine.epoch, epoch: 2, startSample: 2 * fs }
		h.rec.epochStarted("rtl", h.engine.epoch)
		await h.feed(0.3, false)
		ms = 1000
		await h.fire()
		await h.rec.idle()
		expect(h.ops.map(o => o.outcome)).toEqual([
			failed ? "aborted" : "finalized",
		])
		if (!failed) expect(h.ops[0]?.frames).toBe(1.8 * 8000)
	}
}, 60_000)

it("a stream restart still allows independent encryption evidence during the remaining second", async () => {
	for (const encrypted of [true, false]) {
		let ms = 0
		const h = harness({ ...opts, clock: () => ms })
		const a = snapshot("a", 0, 2 * fs, LOW)
		await h.feed(2, true, () =>
			h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
		)
		const veto = h.rec.closed("a", a, "stream-changed", clear)
		h.rec.reportsThrough("rtl", epoch, 2.4 * fs)
		h.engine.epoch = { ...h.engine.epoch, stream: 2 }
		h.rec.epochStarted("rtl", h.engine.epoch)
		await h.feed(0.3, false)
		ms = 300
		expect(h.ops[0]?.cut).toBeNull()
		expect(h.timers.find(t => t.live)?.ms).toBe(600)
		if (encrypted) veto!()
		ms = 600
		await h.fire()
		await h.rec.idle()
		expect(h.ops[0]?.outcome).toBe(encrypted ? "aborted" : "finalized")
	}
}, 60_000)

it("undrained shutdown refuses both open and queued files", async () => {
	for (const busy of [false, true]) {
		const h = harness({ ...opts, analogActiveOn: () => (busy ? 6 : 0) })
		await h.feed(2, true, () =>
			h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
		)
		expect(h.ops).toHaveLength(busy ? 0 : 1)
		await h.rec.stop()
		expect(h.ops.map(o => o.outcome)).toEqual(["aborted"])
	}
}, 60_000)

it("a late first veto reaches either drift order after a real or synthetic clear close under pressure", async () => {
	for (const first of [4900, 5100])
		for (const order of ["real", "synthetic", "extended"]) {
			const h = harness(opts)
			const d = (hz: number) =>
				snapshot("d", 0, fs / 5, { centreHz: LOW.centreHz + hz })
			await h.feed(0.2, true)
			h.rec.track(input("d", d(first), { channelOwned: true }))
			const veto = h.rec.closed(
				"d",
				d(10000 - first),
				null,
				clear,
				order === "real",
			)
			for (let i = 0; i < 2048; ++i)
				h.rec.notePrivacy(
					snapshot(String(i), 0, fs, { centreHz: LOW.centreHz + 20001 }),
					true,
					true,
					true,
				)
			await transmission(h, "a", 2, {}, LOW)
			if (order === "extended") h.rec.notePrivacy(d(5100), false, true, true)
			veto!()
			if (order === "synthetic") h.rec.notePrivacy(d(5100), false, true, true)
			await h.feed(3, false)
			await drained(h)
			expect(h.ops.map(o => o.outcome)).toEqual(["aborted"])
			expect(h.ops[0]?.noise).toBeUndefined()
		}
}, 60_000)

it("either drift order known before opening keeps exactly the permitted PCM", async () => {
	const src = new NfmSource({ fs, offsetHz: offset })
	src.next(fs / 5, true)
	const chain = createWidebandNfmChain({ inputRateHz: fs, offsetHz: offset })
	const expected = new Int16Array(32000)
	for (let i = 0; i < 160; ++i)
		expected.set(chain.process(src.next(fs / 40, i < 80)), 200 * i)
	const pcm = Buffer.from(fadeIn(expected).buffer)
	for (const first of [4900, 5100])
		for (const veto of vetoes) {
			const chunks: Buffer[] = []
			const h = harness({
				fs,
				offset,
				beginWrap: begin => i => {
					const op = begin(i)
					return {
						...op,
						push: chunk => {
							chunks.push(Buffer.from(chunk.slice().buffer))
							return op.push(chunk)
						},
					}
				},
			})
			const d = (hz: number) =>
				snapshot("d", 0, fs / 5, { centreHz: LOW.centreHz + hz })
			await h.feed(0.2, true)
			h.rec.track(input("d", d(first), { channelOwned: true }))
			h.rec.closed("d", d(10000 - first), null, { ...clear, ...veto })
			await transmission(h, "a", 2, {}, LOW)
			await h.feed(3, false)
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
			expect(Buffer.concat(chunks).equals(pcm)).toBe(true)
		}
}, 60_000)

it("missing and replacement engines cannot clear pending files by time alone", async () => {
	for (const replacement of [undefined, new FakeEngine(fs)])
		for (const cleared of [false, true]) {
			let ms = 0
			let detached = false
			const h = harness({
				...opts,
				clock: () => ms,
				engine: (_, engine) => (detached ? replacement : engine),
			})
			await h.feed(2, true, () =>
				h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge(), LOW))),
			)
			h.rec.closed("a", snapshot("a", 0, 2 * fs, LOW), "stream-changed", clear)
			h.rec.reportsThrough("rtl", epoch, 2.4 * fs)
			h.engine.epoch = { ...h.engine.epoch, stream: 2 }
			h.rec.epochStarted("rtl", h.engine.epoch)
			await h.feed(0.3, false)
			expect(h.timers.find(t => t.live)?.ms).toBe(600)
			if (cleared) h.rec.reportsThrough("rtl", epoch, 3 * fs)
			detached = true
			ms = 600
			await h.fire()
			await h.rec.idle()
			expect(h.ops.map(o => o.outcome)).toEqual([
				cleared ? "finalized" : "aborted",
			])
			expect(h.ops[0]?.noise).toBeUndefined()
		}
}, 60_000)

it("a drain at 100 ms finishes once before shutdown persistence stalls past 2 s", async () => {
	let ms = 0
	let finishes = 0
	const h = harness({
		...opts,
		clock: () => ms,
		beginWrap: begin => i => {
			const op = begin(i)
			return {
				...op,
				finish: (...args) => {
					finishes++
					return op.finish(...args)
				},
			}
		},
	})
	await transmission(h, "a", 2, {}, LOW)
	await h.feed(3, false)
	expect(h.timers.find(t => t.live)?.ms).toBe(2000)
	ms = 100
	h.rec.reportsThrough("rtl", epoch, 4 * fs)
	h.rec.reportsDrained(h.engine)
	expect(finishes).toBe(1)
	ms = 2200
	await h.fire()
	await h.rec.stop()
	expect(finishes).toBe(1)
	expect(h.ops.map(o => o.outcome)).toEqual(["finalized"])
}, 60_000)

it("a veto either side of the hang boundary spares the other call in both report orders", async () => {
	for (const veto of vetoes)
		for (const firstClear of [true, false]) {
			const h = harness(opts)
			await transmission(h, "a", 2, {}, LOW)
			const seam = 4 * fs
			await h.feed(1.2, false)
			await h.feed(0.4, true)
			const c = firstClear ? seam : seam - fs / 5
			const b = firstClear ? seam - fs / 5 : seam
			const report = () =>
				h.rec.track(
					input("c", snapshot("c", c, h.engine.liveEdge(), LOW), {
						discoveryId: "d_3",
					}),
				)
			const bar = () =>
				h.rec.track(input("b", snapshot("b", b, b + fs / 5, LOW), veto))
			if (firstClear) report()
			bar()
			if (!firstClear) report()
			if (firstClear) await h.feed(2, true, report)
			h.rec.closed("c", snapshot("c", c, h.engine.liveEdge(), LOW), null)
			await h.feed(3.5, false)
			await drained(h)
			expect(
				h.ops
					.filter(o => o.outcome === "finalized" || o.noise)
					.map(o => o.input.observationId),
			).toEqual([firstClear ? "c" : "a"])
		}
}, 60_000)

it("a second call turning private before the next drain cannot erase clear voice", async () => {
	for (const veto of vetoes) {
		const h = harness(opts)
		await transmission(h, "a", 2, {}, LOW)
		await h.feed(1.4, false)
		await h.feed(0.3, true)
		const b = snapshot("b", 4 * fs, h.engine.liveEdge(), LOW)
		h.rec.track(input("b", b))
		h.rec.track(input("b", b, veto))
		await h.feed(1, false)
		await drained(h)
		expect(
			h.ops.map(o => [o.input.observationId, o.frames, o.outcome]),
		).toEqual([["a", 4 * 8000, "finalized"]])
		expect(h.ops.some(o => o.noise)).toBe(false)
		expect(h.rec.activeOn("rtl")).toBe(0)
	}
}, 60_000)

it("a late veto can still recall a disposed first call only on overlap", async () => {
	for (const via of ["encrypted", "opt-out", "callback"])
		for (const overlap of [0, 1]) {
			const { promise: hold, resolve } = Promise.withResolvers<void>()
			const h = harness({ fs, offset, hold })
			await transmission(h, "a", 2, {}, LOW)
			await h.feed(1.4, false)
			const seam = h.engine.liveEdge()
			await h.feed(1.2, true, () =>
				h.rec.track(input("b", snapshot("b", seam, h.engine.liveEdge(), LOW))),
			)
			expect(h.engine.tapCount).toBe(1)
			expect(h.rec.owns("b")).toBe(true)
			expect(h.ops[0]).toMatchObject({ cut: "completed", outcome: null })
			const t = snapshot("v", seam - overlap, seam + fs / 10, LOW)
			if (via === "callback") {
				const veto = h.rec.closed("v", t, null)
				veto!()
			} else
				h.rec.track(
					input(
						"v",
						t,
						via === "encrypted"
							? { encrypted: true }
							: { recordAllowed: false },
					),
				)
			resolve()
			await h.rec.stop()
			expect(h.ops[0]?.outcome).toBe(overlap ? "aborted" : "finalized")
			expect(h.ops[0]?.noise).toBeUndefined()
		}
}, 60_000)
