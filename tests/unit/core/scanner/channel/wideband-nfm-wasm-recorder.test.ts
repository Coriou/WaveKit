/** Drive both arithmetic paths through the real recorder and its privacy hold. */
import { describe, expect, it, vi } from "vitest"
import { widebandNfmRuntime } from "../../../../../src/core/scanner/channel/wideband-nfm.js"
import type { AnalogGap } from "../../../../../src/core/scanner/store/analog-operations.js"
import { harness, input, snapshot } from "../wideband-recorder-harness.js"
import { NfmSource } from "../wideband-nfm-fixtures.js"
import {
	concat,
	lsbDiff,
	nfmWasmAvailable,
	testRuntime,
	wasmChain,
} from "./nfm-wasm-harness.js"
import { previousChain } from "./nfm-previous.js"

const scenes = [
	"digital",
	"gap",
	"retune",
	"reopen",
	"private",
	"weak",
	"noise",
] as const
type Scene = (typeof scenes)[number]

// Capture the actual input positions, before conversion to receipt timestamps.
interface FilePositions {
	startSample: number
	endSample: number | null
	headTrimSamples: number
	judged: number
	heard: number
	toneHz: number | null
}

interface Session {
	file: FilePositions
	voiceAt: number | null
}

async function replay(
	fs: number,
	scene: Scene,
	iq: Uint8Array,
	path: "previous" | "wasm" | "split",
) {
	const { runtime } = testRuntime()
	const factory = vi.spyOn(widebandNfmRuntime(), "chain")
	factory.mockImplementation(opts => {
		if (path === "previous") return previousChain(opts)
		const chain = wasmChain(runtime, opts)
		if (path === "wasm") return chain

		// Split the recorder's own pieces, including its initial backfill and
		// the first piece on a fresh chain after the input gap.
		const run = chain.process.bind(chain)
		const readTone = chain.toneAudio.bind(chain)
		let tone: Int16Array = new Int16Array()
		chain.process = bytes => {
			const cut = 2 * 4093
			const first = run(bytes.subarray(0, cut))
			tone = readTone().slice()
			if (bytes.length <= cut) return first
			const last = run(bytes.subarray(cut))
			tone = concat([tone, readTone()])
			return concat([first, last])
		}
		chain.toneAudio = () => tone
		return chain
	})
	try {
		const gaps: AnalogGap[] = []
		const writes: Int16Array[] = []
		const h = harness({
			fs,
			clock: () => 0,
			liveClock: true,
			manualReports: true,
			beginWrap: begin => i => {
				const op = begin(i)
				return {
					...op,
					push: pcm => {
						writes.push(pcm.slice())
						return op.push(pcm)
					},
					addGap: gap => {
						gaps.push(gap)
						op.addGap(gap)
					},
				}
			},
		})
		const recorder = h.rec as unknown as {
			openFile(s: Session, start: number): void
		}
		const files: { session: Session; file: FilePositions }[] = []
		const open = recorder.openFile.bind(recorder)
		recorder.openFile = (session, start) => {
			open(session, start)
			files.push({ session, file: session.file })
		}
		const chunk = fs / 40
		const end = iq.length / 2
		const epoch = { stream: 1, epoch: 1 }
		const activity: ReturnType<typeof h.rec.recordingActive>[] = []
		const second = 2 * fs + 12 * chunk
		for (let at = 0; at < end; at += chunk) {
			if (scene === "gap" && at === fs) continue
			h.engine.write(
				iq.subarray(2 * at, 2 * (at + chunk)),
				scene === "gap" && at === fs + chunk ? chunk : 0,
			)
			// Late first report forces backfill from the ring.
			if (scene === "reopen" && at >= 2 * fs) {
				if (at === 2 * fs) h.rec.closed("a", snapshot("a", 0, at), null)
				if (at >= second + fs / 8)
					h.rec.track(input("b", snapshot("b", second, h.engine.liveEdge())))
			} else if (at >= fs / 8)
				h.rec.track(input("a", snapshot("a", 0, h.engine.liveEdge())))
			await h.pump()
			activity.push(h.rec.recordingActive("rtl", epoch))
		}
		if (scene === "retune") {
			h.engine.epoch = { ...h.engine.epoch, epoch: 2, startSample: end }
		} else {
			h.rec.track(
				input("cut", snapshot("cut", end, end + fs / 10), {
					discoveryId: "d_2",
					analogFm: false,
					nonAnalog: true,
					digitalClass: true,
				}),
			)
		}
		await h.feed(0.3, false)
		if (scene === "private") {
			// Evidence arriving after the cut overlaps the file by one sample.
			h.rec.closed("bar", snapshot("bar", end - 1, end + fs / 5), null, {
				discoveryId: "d_1",
				analogFm: true,
				encrypted: true,
			})
		}
		h.rec.reportsThrough("rtl", epoch, Infinity)
		await h.rec.idle()
		expect(h.warnings).toEqual([])
		expect(runtime.faults).toBe(0)
		expect(factory).toHaveBeenCalled()
		expect(files.length).toBeGreaterThan(0)
		return {
			pcm: concat(writes),
			activity,
			positions: files.map(({ session, file }) => ({
				start: file.startSample,
				end: file.endSample,
				trim: file.headTrimSamples,
				voiceAt: session.voiceAt,
				judged: file.judged,
				heard: file.heard,
				tone: file.toneHz,
			})),
			decisions: h.rec.diagnostics().recent.map(d => d.code),
			tones: h.tones,
			gaps,
			files: h.ops.map(op => ({
				frames: op.frames,
				verdict: op.verdict,
				cut: op.cut,
				cutActive: op.cutActive,
				outcome: op.outcome,
				cancelled: op.cancelled,
				noise: op.noise && [op.noise.reason, op.noise.branch],
			})),
		}
	} finally {
		factory.mockRestore()
	}
}

describe.skipIf(!nfmWasmAvailable)("recorder decisions with SIMD", () => {
	for (const fs of [1_024_000, 2_400_000]) {
		for (const scene of scenes) {
			it(`${scene} at ${fs} keeps cuts, positions and verdicts`, async () => {
				const src = new NfmSource({
					fs,
					offsetHz: 50_000,
					syllables: true,
					noiseSigma: scene === "noise" ? 0.08 : 0.02,
					...(scene === "weak"
						? {
								amp: 0.12 * Math.sqrt(2 * (12_500 / fs) * 10 ** 0.5),
								noiseSigma: 0.12 * Math.sqrt(3),
								ctcssHz: null,
							}
						: {}),
				})
				const iq =
					scene === "reopen"
						? Buffer.concat([
								src.next(2 * fs, true),
								src.next((3 * fs) / 10, false),
								src.next(2 * fs, true),
							])
						: src.next((scene === "noise" ? 4 : 2) * fs, scene !== "noise")
				const { pcm: ref, ...old } = await replay(fs, scene, iq, "previous")
				const { pcm, ...actual } = await replay(fs, scene, iq, "wasm")
				expect(actual).toEqual(old)
				expect(lsbDiff(ref, pcm).max).toBeLessThanOrEqual(1)
				const split = await replay(fs, scene, iq, "split")
				expect(split).toEqual({ pcm, ...actual })
				if (scene === "private") {
					expect(actual.files.map(f => f.outcome)).toEqual(["aborted"])
					expect(actual.files[0]!.noise).toBeUndefined()
				} else if (scene !== "noise" && scene !== "weak") {
					expect(actual.files.map(f => f.outcome)).toEqual(["finalized"])
					expect(pcm.length).toBeGreaterThan(0)
					if (scene === "gap") expect(actual.gaps.length).toBeGreaterThan(0)
					if (scene === "reopen") {
						expect(actual.activity[80]).toBe(false)
						expect(actual.activity.at(-1)).toMatchObject({ voice: "b" })
					}
				}
			}, 60_000)
		}
	}
})
