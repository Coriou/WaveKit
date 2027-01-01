/**
 * pnpm exec esbuild scripts/bench/gain-advice.ts --bundle --platform=node --format=esm --outfile=trial.mjs
 * node trial.mjs
 * Compare the existing level check with the same check plus the CU8 sampler
 * and source event dispatch. Unpaced for CPU resolution, paced for loop delay.
 * No receiver, socket, decoder or file input.
 */
import { EventEmitter } from "node:events"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { setTimeout as sleep } from "node:timers/promises"
import { GainAdviceMonitor } from "../../src/core/gain-advice.js"
import { SignalLevelTracker } from "../../src/core/signal-level.js"

function stream(rate: number, enabled: boolean) {
	const block = Buffer.alloc(
		(rate * 2) / 100,
		Buffer.from(
			Array.from({ length: 256 }, (_, i) => (i < 40 ? 0 : i >= 216 ? 255 : i)),
		),
	)
	const level = new SignalLevelTracker()
	level.setFormat({ bytes: 1, zero: 127.5, fullScale: 127.5 })
	const events = new EventEmitter()
	const monitors = new Map([["rtl", new GainAdviceMonitor(0)]])
	if (enabled) {
		events.on("data", (id: string, chunk: Buffer) =>
			monitors.get(id)?.feed(chunk),
		)
		events.on("metrics", (id: string, now: number) =>
			monitors.get(id)?.observe(now, rate),
		)
	}
	return (tick: number) => {
		level.feed(block)
		events.emit("data", "rtl", block)
		if (tick % 500 === 0) {
			level.observe({ atMs: tick * 10, elapsedMs: 5000 })
			events.emit("metrics", "rtl", tick * 10)
		}
	}
}

function cpu(rate: number, enabled: boolean) {
	const feed = stream(rate, enabled)
	const seconds = 600
	const start = process.cpuUsage()
	for (let i = 1; i <= seconds * 100; i++) feed(i)
	const elapsed = process.cpuUsage(start)
	return (elapsed.user + elapsed.system) / 10000 / seconds
}

async function delay(rate: number, enabled: boolean) {
	const feed = stream(rate, enabled)
	const loop = monitorEventLoopDelay({ resolution: 1 })
	loop.enable()
	const start = performance.now()
	for (let i = 1; i <= 200; i++) {
		await sleep(Math.max(0, start + i * 10 - performance.now()))
		feed(i)
	}
	loop.disable()
	return loop.percentile(99) / 1e6
}

function median(values: number[]) {
	return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!
}

for (const rate of [2048000, 2400000]) {
	cpu(rate, false)
	cpu(rate, true)
	const off: number[] = []
	const on: number[] = []
	const delays: number[] = []
	for (let pair = 0; pair < 7; pair++) {
		for (const enabled of pair % 2 ? [true, false] : [false, true]) {
			;(enabled ? on : off).push(cpu(rate, enabled))
		}
		if (pair < 3) {
			const first = await delay(rate, pair === 1)
			const second = await delay(rate, pair !== 1)
			delays.push(pair === 1 ? first - second : second - first)
		}
	}
	const added = on.map((v, i) => v - off[i]!)
	process.stdout.write(
		JSON.stringify({
			rate,
			offPercent: median(off),
			onPercent: median(on),
			addedPercent: median(added),
			p99AddedMs: median(delays),
			added,
			delays,
		}) + "\n",
	)
}
