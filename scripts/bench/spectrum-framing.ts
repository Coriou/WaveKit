/**
 * Synthetic CU8 framing cost, including raw frame staging. Run on both revisions.
 *
 *   pnpm exec esbuild scripts/bench/spectrum-framing.ts --bundle --platform=node \
 *     --format=esm --packages=external --outfile=output/bench/spectrum-framing.mjs
 *   node output/bench/spectrum-framing.mjs
 */
import { FrameSource } from "../../src/core/spectrum/frame-source.js"
import { synthesizeCu8 } from "../profile-spectrum-iq.js"

const rate = 1_024_000
const iq = synthesizeCu8(rate, 1)
const seconds = 12

function measure(chunkBytes: number) {
	const source = new FrameSource({ format: "U8_IQ", fftSize: 1024, raw: true })
	const staging = new Uint8Array(2048)
	let frames = 0
	let runs = 0
	const frame = () => {
		source.copyFrame(staging, 0)
		frames++
	}
	const run = () => {
		runs++
	}
	const start = process.threadCpuUsage()
	for (let s = 0; s < seconds; s++) {
		for (let i = 0; i < iq.length; i += chunkBytes) {
			source.push(s * rate + i / 2, iq.subarray(i, i + chunkBytes))
			source.drain(frame, run)
		}
	}
	const cpu = process.threadCpuUsage(start)
	return {
		frames,
		runs,
		cpuMsPerIqSecond: (cpu.user + cpu.system) / (1000 * seconds),
	}
}

for (const chunkBytes of [40_960, 131_072]) {
	for (let i = 0; i < 7; i++)
		process.stdout.write(
			JSON.stringify({ chunkBytes, ...measure(chunkBytes) }) + "\n",
		)
}
