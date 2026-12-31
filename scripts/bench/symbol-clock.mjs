// Bundle with esbuild for the synthetic symbol-clock.py trial. No decoder or source is started.
import fs from "node:fs/promises"
import pino from "pino"
import { DsdFmeDecoder } from "../../src/decoders/builtin/dsd-fme.js"
import { configureCsdrBuffers } from "../../src/decoders/csdr-buffers.js"
import { DvWavWriter } from "../../src/core/dv-recorder/wav-writer.js"
import { AnalogRecorder } from "../../src/core/scanner/channel/analog-recorder.js"
import { WavFileWriter } from "../../src/core/scanner/channel/wav-writer.js"
import {
	createWidebandNfmChain,
	widebandNfmChainPath,
} from "../../src/core/scanner/channel/wideband-nfm.js"
import { WavRecorder } from "../../web/src/features/listen/recorder.js"

function decoder(options) {
	return new DsdFmeDecoder(
		{
			id: "clock",
			type: "dsd-fme",
			enabled: true,
			options: { mode: "dmr", ...options },
		},
		pino({ level: "silent" }),
	)
}

function stages(dsd) {
	return dsd.buildPipelineCommand().split(" | ").slice(0, -1)
}

async function trial() {
	const [inputRateHz, offsetHz, lossMs] = process.argv.slice(2).map(Number)
	configureCsdrBuffers({ enabled: true, elements: 65536 })
	const raw = decoder({ inputSampleRate: inputRateHz, offsetHz })
	await fs.writeFile(
		"plan.json",
		JSON.stringify({
			channel: raw.getChannelRequest({
				sampleRateHz: inputRateHz,
				centerHz: 446500000,
			}),
			raw: stages(raw),
			tail: stages(decoder({ inputSampleRate: 48000, inputIqFormat: "cf32" })),
		}),
	)
	if (!process.argv[4]) return
	const wav = await WavFileWriter.open("wide.wav")
	const second = await fs.readFile("second")
	let chain
	for (let s = 0; s < 60; s++) {
		const gap = s % 10 === 5 ? (lossMs * inputRateHz) / 1000 : 0
		// wideband-analog-recorder readSlice/gapTo: short losses bypass DSP and reset history.
		if (gap)
			await wav.write(new Int16Array(Math.round((gap * 8000) / inputRateHz)))
		if (!chain || gap) chain = createWidebandNfmChain({ inputRateHz, offsetHz })
		const slice = (inputRateHz / 40) * 2
		for (let i = gap * 2; i < second.length; i += slice)
			await wav.write(chain.process(second.subarray(i, i + slice)))
	}
	await wav.finish()
	process.stdout.write(widebandNfmChainPath(chain) + "\n")

	const listen = new WavRecorder()
	const audio = new Int16Array((await fs.readFile("fm")).buffer)
	listen.push(
		Float32Array.from(audio, x => x / 32768),
		48000,
	)
	await fs.writeFile(
		"listen.wav",
		new Uint8Array(await listen.toWav().arrayBuffer()),
	)

	const out = await WavFileWriter.open("analog.wav")
	const dv = new DvWavWriter(fs, "tap.wav")
	const recorder = new AnalogRecorder({
		thresholdDbfs: null,
		operation: {
			ready: Promise.resolve(),
			push(pcm) {
				dv.append(pcm)
				return out.write(pcm)
			},
			addGap: () => {},
			finish: () => out.finish(),
		},
	})
	const iq = new Float32Array((await fs.readFile("channel")).buffer)
	let start = 0
	for (let i = 0; i <= 6; i++) {
		const end =
			i === 6 ? iq.length : ((5 + 10 * i) * 48000 - i * lossMs * 48) * 2
		for (; start < end; ) {
			const next = Math.min(end, start + 9600)
			await recorder.push(iq.subarray(start, next))
			start = next
		}
		if (lossMs && i < 6)
			recorder.gap({
				cause: "input-gap",
				inputSampleIndex: start / 2,
				droppedInputSamples: lossMs * 48,
				outputFrameIndex: null,
			})
	}
	await recorder.finish()
	await dv.finish()
}
void trial().catch(err => {
	process.stderr.write(String(err.stack) + "\n")
	process.exitCode = 1
})
