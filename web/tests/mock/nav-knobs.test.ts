import { afterEach, describe, expect, it } from "vitest"
import WebSocket from "ws"
import {
	buildMockServer,
	parseScanHops,
	parseSecondActor,
	type MockServer,
} from "../../mock/server.ts"

interface Frame {
	type: string
	data: {
		centerHz?: number
		startHz?: number
		binHz?: number
		bins?: string
		epoch?: number
		sourceId?: string
		at?: string
	}
}

/** When the mock built the frame (its `at`), epoch ms. */
const builtAt = (f: Frame): number => Date.parse(f.data.at ?? "")

/** The frequency the frame's bins peak at (the strongest bin's centre), Hz. */
function peakHz(f: Frame): number {
	const bytes = Buffer.from(f.data.bins ?? "", "base64")
	let best = 0
	for (let i = 1; i < bytes.length; i++)
		if ((bytes[i] ?? 0) > (bytes[best] ?? 0)) best = i
	return (f.data.startHz ?? 0) + (best + 0.5) * (f.data.binHz ?? 0)
}

/** Waits until `ok` holds, polling every 20 ms, for at most `ms` (a loaded host may be slow). */
async function until(ok: () => boolean | Promise<boolean>, ms: number) {
	const end = Date.now() + ms
	while (!(await ok())) {
		if (Date.now() > end) throw new Error("timed out")
		await new Promise(resolve => setTimeout(resolve, 20))
	}
}

const retune = (server: MockServer, hz: number) =>
	server.app.inject({
		method: "POST",
		url: "/api/tuner/rtl-0/frequency",
		payload: { hz },
	})

async function subscribe(
	port: number,
): Promise<{ ws: WebSocket; frames: Frame[] }> {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
	const frames: Frame[] = []
	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve())
		ws.once("error", reject)
	})
	ws.on("message", raw => {
		const m = JSON.parse(String(raw)) as Frame
		if (m.type === "spectrum:frame") frames.push(m)
	})
	ws.send(
		JSON.stringify({
			type: "subscribe",
			channels: ["spectrum"],
			options: { spectrum: { sourceId: "rtl-0", hz: 25, bins: 512 } },
		}),
	)
	return { ws, frames }
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe("mock navigation knobs", () => {
	let server: MockServer | null = null
	afterEach(async () => {
		await server?.close()
		server = null
	})

	it("parses the second actor and scan hops from their env forms", () => {
		expect(parseSecondActor("3000:250000")).toEqual({
			everyMs: 3000,
			stepHz: 250_000,
		})
		expect(parseSecondActor("0:1")).toBeNull()
		expect(parseSecondActor("x")).toBeNull()
		expect(parseSecondActor(undefined)).toBeNull()
		expect(parseScanHops("161000000,162000000@1500")).toEqual({
			frequenciesHz: [161_000_000, 162_000_000],
			dwellMs: 1500,
		})
		expect(parseScanHops("161000000@0")).toBeNull()
		expect(parseScanHops("")).toBeNull()
	})

	it("with no knobs, frames follow a write at once", async () => {
		server = await buildMockServer({ port: 0, audioPort: 0 })
		const { port } = await server.listen()
		const { ws, frames } = await subscribe(port)
		await wait(150)
		await server.app.inject({
			method: "POST",
			url: "/api/tuner/rtl-0/frequency",
			payload: { hz: 162_000_000 },
		})
		const from = frames.length
		await wait(150)
		ws.close()
		expect(frames.slice(from).every(f => f.data.centerHz === 162_000_000)).toBe(
			true,
		)
	})

	it("frameLagMs keeps the old centre and epoch on frames for that long after a write", async () => {
		const LAG_MS = 400
		server = await buildMockServer({ port: 0, audioPort: 0 })
		server.setNavKnobs({ frameLagMs: LAG_MS })
		const { port } = await server.listen()
		const { ws, frames } = await subscribe(port)
		await until(() => frames.length > 0, 5000)
		const before = frames[frames.length - 1]?.data
		const t0 = Date.now()
		await retune(server, 162_000_000)
		// judged by when each frame was built, so a slow host only means fewer frames, never wrong ones
		await until(() => frames.some(f => f.data.centerHz === 162_000_000), 5000)
		const atLeast = (ms: number) =>
			frames.filter(f => builtAt(f) > t0 + ms).length >= 2
		await until(() => atLeast(LAG_MS + 1000), 5000)
		ws.close()
		// the lag timer cannot fire early: every frame built before it holds the old centre and epoch
		const early = frames.filter(
			f => builtAt(f) >= t0 && builtAt(f) < t0 + LAG_MS - 50,
		)
		expect(early.every(f => f.data.centerHz === before?.centerHz)).toBe(true)
		expect(early.every(f => f.data.epoch === before?.epoch)).toBe(true)
		// a timer may fire late on a loaded host: allow it a second
		const late = frames.filter(f => builtAt(f) > t0 + LAG_MS + 1000)
		expect(late.length).toBeGreaterThan(0)
		expect(late.every(f => f.data.centerHz === 162_000_000)).toBe(true)
	})

	it("centreErrorShare 1 labels the frames right after a write with the new centre over the old bins", async () => {
		// a steady FM broadcast carrier at 93.5 MHz (web/mock/data.ts): its hump is the frame's peak
		const OLD_HZ = 93_400_000
		const NEW_HZ = 93_000_000
		const CARRIER_HZ = 93_500_000
		server = await buildMockServer({ port: 0, audioPort: 0 })
		const { port } = await server.listen()
		await retune(server, OLD_HZ)
		const { ws, frames } = await subscribe(port)
		await until(() => frames.some(f => f.data.centerHz === OLD_HZ), 5000)
		server.setNavKnobs({ centreErrorShare: 1 })
		server.takeNavFrames()
		const before = frames.filter(f => f.data.centerHz === OLD_HZ).pop()
		const t0 = Date.now()
		await retune(server, NEW_HZ)
		const t1 = Date.now()
		// the window is 300 ms from the write; judged by when each frame was built
		await until(() => frames.some(f => builtAt(f) > t1 + 400), 5000)
		ws.close()
		const log = server.takeNavFrames()
		expect(before).toBeDefined()
		// the hump's flat top is 180 kHz wide: the peak lies within it; the label shift is 400 kHz
		const TOL_HZ = 100_000
		// before the write, the carrier is where it is
		expect(Math.abs(peakHz(before as Frame) - CARRIER_HZ)).toBeLessThan(TOL_HZ)
		// mislabelled, by the mock's own log (built in the same ms as the logged entry), and by the clock
		const logged = (f: Frame) =>
			log.some(e => e.mislabelled && Math.abs(e.atMs - builtAt(f)) <= 1)
		const wrong = frames.filter(
			f =>
				f.data.centerHz === NEW_HZ &&
				builtAt(f) >= t0 &&
				(logged(f) || builtAt(f) < t0 + 250),
		)
		const right = frames.filter(f => builtAt(f) > t1 + 350)
		// share 1: every frame in the window is mislabelled, and the window spans several frames
		expect(wrong.length).toBeGreaterThan(0)
		expect(right.length).toBeGreaterThan(0)
		for (const f of wrong) {
			// labelled with the new centre, its start moved with it …
			expect(f.data.centerHz).toBe(NEW_HZ)
			expect((f.data.startHz ?? 0) - (before?.data.startHz ?? 0)).toBe(
				NEW_HZ - OLD_HZ,
			)
			// … but the bins are the old centre's: the carrier sits where it sat in the old frame's bins
			expect(Math.abs(peakHz(f) - (CARRIER_HZ + NEW_HZ - OLD_HZ))).toBeLessThan(
				TOL_HZ,
			)
		}
		// once the window closes, the bins match the label: the carrier is back at its frequency
		for (const f of right) {
			expect(f.data.centerHz).toBe(NEW_HZ)
			expect(Math.abs(peakHz(f) - CARRIER_HZ)).toBeLessThan(TOL_HZ)
		}
		// the frame log says which were mislabelled, and that the first frame after the window was not
		expect(log.some(f => f.mislabelled && f.centreHz === NEW_HZ)).toBe(true)
		expect(log.some(f => !f.mislabelled && f.centreHz === NEW_HZ)).toBe(true)
		expect(log.every(f => !f.mislabelled || f.atMs < t1 + 300)).toBe(true)
	})

	it("with centreErrorShare off, the frame log stays empty", async () => {
		server = await buildMockServer({ port: 0, audioPort: 0 })
		const { port } = await server.listen()
		const { ws, frames } = await subscribe(port)
		await until(() => frames.length > 0, 5000)
		await retune(server, 162_000_000)
		await until(() => frames.some(f => f.data.centerHz === 162_000_000), 5000)
		ws.close()
		expect(server.takeNavFrames()).toEqual([])
	})

	it("frameLog logs the frames around a write with centreErrorShare off, none mislabelled", async () => {
		server = await buildMockServer({ port: 0, audioPort: 0 })
		server.setNavKnobs({ frameLog: true })
		const { port } = await server.listen()
		const { ws, frames } = await subscribe(port)
		await until(() => frames.length > 0, 5000)
		server.takeNavFrames()
		const t1 = Date.now()
		await retune(server, 162_000_000)
		// past the 300 ms window, judged by when each frame was built
		await until(
			() =>
				frames.some(f => builtAt(f) > Date.now() - 50 && builtAt(f) > t1 + 400),
			5000,
		)
		ws.close()
		const log = server.takeNavFrames()
		expect(log.length).toBeGreaterThan(0)
		expect(log.every(f => !f.mislabelled)).toBe(true)
		expect(log.some(f => f.centreHz === 162_000_000)).toBe(true)
		// the frames sent carry what the log says: the new centre over its own bins
		expect(
			frames
				.filter(f => builtAt(f) > t1 + 400)
				.every(f => f.data.centerHz === 162_000_000),
		).toBe(true)
	})

	it("a second actor and scan hops retune on their own timers, and stop when cleared", async () => {
		server = await buildMockServer({ port: 0, audioPort: 0 })
		const tuner = async () =>
			(
				await server?.app.inject({ method: "GET", url: "/api/tuner/rtl-0" })
			)?.json<{
				frequency: number
			}>().frequency
		expect(await tuner()).toBe(161_500_000)
		server.setNavKnobs({ secondActor: { everyMs: 60, stepHz: 100_000 } })
		// up and down in turn: the step shows, and every reading is one of the two
		await until(async () => (await tuner()) === 161_600_000, 5000)
		expect([161_500_000, 161_600_000]).toContain(await tuner())
		server.setNavKnobs({
			secondActor: null,
			scanHops: { frequenciesHz: [150_000_000], dwellMs: 40 },
		})
		await until(async () => (await tuner()) === 150_000_000, 5000)
		server.setNavKnobs({ scanHops: null })
		// cleared: nothing retunes any more
		await retune(server, 155_000_000)
		await wait(300)
		expect(await tuner()).toBe(155_000_000)
	})
})
