import { describe, expect, it } from "vitest"
import { SpectrumPipeline } from "../../src/spectrum/pipeline.ts"
import {
	DEFAULT_LAYOUT,
	DEFAULT_LEVELS,
	MAX_BINS,
	type NavDrawnMessage,
	type WorkerToMain,
} from "../../src/spectrum/protocol.ts"
import type { SocketHandlers } from "../../src/spectrum/socket.ts"
import { FakeFrames, FakeRenderer, FakeTimers } from "./fakes.ts"
import { frame } from "./frames.ts"

function setup() {
	const posted: WorkerToMain[] = []
	const frames = new FakeFrames()
	const timers = new FakeTimers()
	let handlers: SocketHandlers | null = null
	let wall = 1_000_000
	const pipeline = new SpectrumPipeline({
		post: msg => posted.push(msg),
		openSocket: (_url, h) => {
			handlers = h
			return { setSubscription: () => {}, dispose: () => {} }
		},
		createRenderer: () => new FakeRenderer(),
		frame: frames,
		timers,
		wallNow: () => (wall += 5),
	})
	pipeline.handle({
		type: "init",
		wsUrl: "ws://x/ws",
		size: { widthCss: 100, heightCss: 100, dpr: 1 },
		layout: DEFAULT_LAYOUT,
		levels: DEFAULT_LEVELS,
		ramp: new Uint8Array(1024),
		historyRows: 16,
		texWidth: MAX_BINS,
		canvas: {} as OffscreenCanvas,
	})
	pipeline.handle({
		type: "subscribe",
		subscription: { sourceId: "rtl", hz: 25, bins: 2048 },
	})
	;(handlers as SocketHandlers | null)?.opened?.()
	timers.advance(0)
	posted.length = 0
	const drawn = () =>
		posted.filter((m): m is NavDrawnMessage => m.type === "navDrawn")
	return { pipeline, frames, drawn }
}

describe("navigation trace draw echo (spectrum worker)", () => {
	it("echoes nothing while no trace runs", () => {
		const t = setup()
		t.pipeline.onServer({ type: "spectrum:frame", data: frame({}) })
		t.frames.tick()
		expect(t.drawn()).toEqual([])
	})

	it("echoes each draw with the view sequence it drew with, its span, the newest row's centre and the time", () => {
		const t = setup()
		t.pipeline.handle({ type: "navTrace", on: true })
		t.pipeline.onServer({ type: "spectrum:frame", data: frame({}) })
		t.frames.tick()
		t.pipeline.handle({
			type: "view",
			view: { startHz: 445_001_000, endHz: 445_003_000 },
			seq: 7,
		})
		t.frames.tick()
		const [first, second] = t.drawn()
		// four bins of 1 kHz from 445.000 MHz: the whole row, centred at 445.002 MHz
		expect(first).toEqual({
			type: "navDrawn",
			seq: 0,
			atEpochMs: 1_000_005,
			startHz: 445_000_000,
			endHz: 445_004_000,
			rowCentreHz: 445_002_000,
			tuningTrust: "commanded",
		})
		expect(second).toMatchObject({
			seq: 7,
			startHz: 445_001_000,
			endHz: 445_003_000,
			rowCentreHz: 445_002_000,
		})
		t.pipeline.handle({ type: "navTrace", on: false })
		t.pipeline.handle({ type: "view", view: null, seq: 8 })
		t.frames.tick()
		expect(t.drawn()).toHaveLength(2)
	})

	it("echoes the newest row's own tuning trust, not a later frame's", () => {
		const t = setup()
		t.pipeline.handle({ type: "navTrace", on: true })
		t.pipeline.onServer({
			type: "spectrum:frame",
			data: frame({ tuningTrust: "unverified" }),
		})
		t.frames.tick()
		t.pipeline.onServer({
			type: "spectrum:frame",
			data: frame({
				tuningTrust: "commanded",
				at: new Date(Date.parse(frame({}).at) + 40).toISOString(),
			}),
		})
		t.frames.tick()
		expect(t.drawn().map(d => d.tuningTrust)).toEqual([
			"unverified",
			"commanded",
		])
	})
})
