// Offline only. Run the recorder's own finish with no prior, tone or joined
// observation. Never print a path, filename, sample, id or error detail.
import assert from "node:assert/strict"
import { readdir, open } from "node:fs/promises"
import { registerHooks } from "node:module"
import { join } from "node:path"

// Node 24 strips TS types but the core uses emitted .js import names.
const src = new URL("../src/", import.meta.url).href
const liveAudio = new URL(
	"../packages/api-types/src/live-audio.ts",
	import.meta.url,
)
const hooks = registerHooks({
	resolve(specifier, context, next) {
		if (
			specifier === "@wavekit/api-types" &&
			context.parentURL === src + "core/audio-tones/dcs.ts"
		)
			return next(liveAudio.href, context)
		if (
			context.parentURL?.startsWith(src) &&
			specifier.startsWith(".") &&
			specifier.endsWith(".js")
		)
			specifier = specifier.slice(0, -3) + ".ts"
		return next(specifier, context)
	},
})
const { SpeechContentMeter, speechReadings } =
	await import("../src/core/scanner/channel/speech-content.ts")
const { fileAdmission, finishPath, recordedAudio, quarantineNoise } =
	await import("../src/core/scanner/channel/recording-verdict.ts")
const { CtcssBank, CTCSS_HZ } = await import("../src/core/audio-tones/ctcss.ts")
const { DcsDecoder, DCS_WORD_BITS, packDcs } =
	await import("../src/core/audio-tones/dcs.ts")
const { DCS_MIN_AUDIO_SECONDS, DCS_MIN_WORDS, DCS_BIT_RATE_BPS } = await import(
	liveAudio.href
)
hooks.deregister()

// WidebandNfmChain writes the 300 Hz high-pass output. Its paired low-pass
// has the same poles, with LP/HP = (tan(pi*300/fs)/tan(pi*f/fs))^4.
// Approximate that ratio with a forward/backward second-order Butterworth
// (zero phase), flattening below 20 Hz to bound DC and quantisation noise.
// This cannot undo clipping, a fade, or the loss of the lowest DCS harmonics.
function scannerResidual(pcm) {
	const k = Math.tan((Math.PI * 20) / 8000)
	const norm = 1 / (1 + Math.SQRT2 * k + k * k)
	const b = Math.tan((Math.PI * 300) / 8000) ** 2 * norm
	const a1 = 2 * (k * k - 1) * norm
	const a2 = (1 - Math.SQRT2 * k + k * k) * norm
	const samples = Float64Array.from(pcm)
	for (const step of [1, -1]) {
		let s1 = 0
		let s2 = 0
		for (
			let i = step === 1 ? 0 : samples.length - 1;
			i >= 0 && i < samples.length;
			i += step
		) {
			const x = b * samples[i]
			const y = x + s1
			s1 = 2 * x - a1 * y + s2
			s2 = x - a2 * y
			samples[i] = y
		}
	}
	return samples
}

// Level in the detector input, not RF power. Project a winning CTCSS
// block on its frequency. For DCS, average inside nominal bit intervals
// ending at the decoder's word boundary, to suppress voice-band energy.
function linePower(samples, end, hz) {
	const w = (2 * Math.PI * hz) / 8000
	let re = 0
	let im = 0
	for (let i = 0; i < 4000; i++) {
		const x = samples[end - 4000 + i] / 32768
		re += x * Math.cos(w * i)
		im += x * Math.sin(w * i)
	}
	return (2 * (re * re + im * im)) / 4000 ** 2
}

function bitEnergy(samples, end, words) {
	let energy = 0
	let to = end
	for (let bit = 1; bit <= words * DCS_WORD_BITS && to > 0; bit++) {
		const from = Math.max(0, end - Math.round((bit * 8000) / DCS_BIT_RATE_BPS))
		let sum = 0
		for (let i = from; i < to; i++) sum += samples[i] / 32768
		energy += (sum / (to - from)) ** 2
		to = from
	}
	return energy
}

// Independent observations only. Keep the existing tone-blind verdict
// comparable across runs. Count a chain's first words only once it confirms.
function readTone(samples) {
	const bank = new CtcssBank()
	const decoder = new DcsDecoder()
	const wins = new Uint32Array(CTCSS_HZ.length)
	const power = new Float64Array(CTCSS_HZ.length)
	const longest = new Uint32Array(CTCSS_HZ.length)
	const codes = new Map()
	let previous = -1
	let run = 0
	for (const value of samples) {
		const x = value / 32768
		const blocks = bank.blockCount()
		bank.pushSample(x)
		if (bank.blockCount() !== blocks) {
			const index = bank.lastBlockToneIndex()
			run = index === previous ? run + 1 : 1
			previous = index
			if (index >= 0) {
				wins[index]++
				power[index] += linePower(samples, bank.sampleCount(), CTCSS_HZ[index])
				longest[index] = Math.max(longest[index], run)
			}
		}
		const before = decoder.wordHits()
		decoder.pushSample(x)
		const hits = decoder.wordHits()
		if (hits < DCS_MIN_WORDS || hits === before) continue
		const code = decoder.wordReading()
		const counts = codes.get(code) ?? { words: 0, longest: 0, energy: 0 }
		const added = hits === DCS_MIN_WORDS ? hits : 1
		counts.words += added
		counts.energy += bitEnergy(samples, decoder.sampleCount(), added)
		counts.longest = Math.max(counts.longest, hits)
		codes.set(code, counts)
	}
	const dcs = decoder.result()
	if (dcs && samples.length >= DCS_MIN_AUDIO_SECONDS * 8000) {
		const { words, longest, energy } = codes.get(packDcs(dcs))
		return {
			kind: "dcs",
			...dcs,
			share: Math.min(
				1,
				(words * DCS_WORD_BITS * 8000) / (DCS_BIT_RATE_BPS * samples.length),
			),
			longestWords: longest,
			strengthDbfs: 10 * Math.log10(energy / (words * DCS_WORD_BITS)),
		}
	}
	const hz = bank.result()
	if (hz === null) return null
	const i = CTCSS_HZ.indexOf(hz)
	return {
		kind: "ctcss",
		hz,
		share: wins[i] / bank.blockCount(),
		longestBlocks: longest[i],
		strengthDbfs: 10 * Math.log10(power[i] / wins[i]),
	}
}

// WaveKit writes ordinary little-endian 8 kHz mono PCM. Skip other RIFF
// chunks, including padded metadata. Never interpret another rate as 8 kHz.
function samples(wav) {
	assert(
		wav.toString("ascii", 0, 4) === "RIFF" &&
			wav.toString("ascii", 8, 12) === "WAVE",
	)
	assert(wav.readUInt32LE(4) + 8 === wav.length)
	let fmt = false
	for (let i = 12; i + 8 <= wav.length; ) {
		const tag = wav.toString("ascii", i, i + 4)
		const bytes = wav.readUInt32LE(i + 4)
		i += 8
		assert(i + bytes <= wav.length)
		if (tag === "fmt ") {
			assert(
				!fmt &&
					bytes >= 16 &&
					wav.readUInt16LE(i) === 1 &&
					wav.readUInt16LE(i + 2) === 1 &&
					wav.readUInt32LE(i + 4) === 8000 &&
					wav.readUInt32LE(i + 8) === 16000 &&
					wav.readUInt16LE(i + 12) === 2 &&
					wav.readUInt16LE(i + 14) === 16,
			)
			fmt = true
		}
		if (tag === "data") {
			assert(fmt && bytes > 0 && bytes % 2 === 0)
			return new Int16Array(wav.buffer, wav.byteOffset + i, bytes / 2)
		}
		i += bytes + (bytes % 2)
	}
	assert.fail()
}

async function judge(path) {
	const file = await open(path, "r")
	try {
		const { size } = await file.stat()
		// A 120 s scanner file plus room for metadata.
		assert(size <= 2 * 1024 * 1024)
		const pcm = samples(await file.readFile())
		const meter = new SpeechContentMeter({ quieting: true, symbolClock: true })
		meter.push(pcm)
		const c = meter.result()
		const admission = fileAdmission(c, meter, true, "recording")
		const q = admission.quieting
		const pathResult = finishPath({
			prior: null,
			backedClass: false,
			ownTone: false,
			snapshotClassed: true,
			decodedOwn: false,
			joinedVoice: false,
			final: true,
			now: 0,
			admission,
			...speechReadings(c),
		})
		const audio = recordedAudio(
			meter,
			c,
			q?.quietedPeriodicShare ?? null,
			false,
			{ joinedVoice: false },
			null,
			pathResult,
		)
		return {
			verdict:
				pathResult.reason === "noise"
					? "noise"
					: audio.digital
						? "digital"
						: audio.content,
			d: pcm.length / 8000,
			wavTone: readTone(pcm),
			residualTone: readTone(scannerResidual(pcm)),
			frames: c.levelFrames,
			per: c.periodicShare,
			top: Number.isFinite(c.maxLoudLevelDbfs) ? c.maxTopSpreadDb : null,
			loud: c.maxLoudLevelDbfs,
			pitch: c.maxLoudPitchShare,
			spread: c.maxWindowSpreadDb,
			p10: c.minWindowP10Dbfs,
			range: c.maxRangeDb,
			burst: c.maxBurstFrames,
			run: Number(q?.quietedRun ?? false),
			pitchedRun: Number(q?.pitchedRun ?? false),
			quietedMajority: Number(q?.quietedMajority ?? false),
			quietPitched: q?.quietedPitchedFrames ?? null,
			rnew: Number(quarantineNoise(c, q, false, false)),
			joinedNoise: Number(quarantineNoise(c, q, false, true, false)),
			quiet: q?.quietedPeriodicShare ?? null,
			heard: Number(audio.speechHeard),
			...meter.clock.reading(),
		}
	} finally {
		await file.close()
	}
}

async function main(folder) {
	const files = (
		await readdir(folder, { recursive: true, withFileTypes: true })
	)
		.filter(f => f.isFile() && /\.wav$/i.test(f.name))
		.map(f => join(f.parentPath, f.name))
		.sort()
	for (const [n, path] of files.entries()) {
		const result = await judge(path).catch(() => ({ verdict: "invalid" }))
		process.stdout.write(
			JSON.stringify({ n, ...result }, (_, v) =>
				typeof v === "boolean"
					? Number(v)
					: typeof v === "number"
						? Math.round(v * 1000) / 1000
						: v,
			) + "\n",
		)
	}
}

if (process.argv.length !== 3) {
	process.stderr.write("Usage: node scripts/judge-recordings.mjs <folder>\n")
	process.exitCode = 1
} else
	await main(process.argv[2]).catch(() => {
		process.stderr.write("Cannot read input directory\n")
		process.exitCode = 1
	})
