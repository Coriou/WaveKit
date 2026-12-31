/**
 * WG10 req 3 / 4.2 wiring in the scanner service: `deps.analogEvidence` reaches the identify
 * runner's deps; the passive attempt is skipped (debug) while the source has no caps and a start
 * failure with caps keeps its warn; the `connected` retry builds the job.
 */
import { rm } from "node:fs/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { JobDriver } from "../../../../src/core/scanner/job-runner.js"
import type { IdentifyAnalogEvidence } from "../../../../src/core/scanner/identify-analog-contract.js"
import type { SpectrumServiceDeps } from "../../../../src/core/spectrum/spectrum-service.js"
import { CENTRE, serviceHarness } from "../../../mocks/scanner/service-fakes.js"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c()
})
function harness(opts: Parameters<typeof serviceHarness>[0] = {}) {
	const h = serviceHarness(opts)
	cleanups.push(async () => {
		await h.service.stop()
		await rm(h.dir, { recursive: true, force: true })
	})
	return h
}
interface Internals {
	log: {
		debug(...a: unknown[]): void
		warn(...a: unknown[]): void
	}
	deps: { analogEvidence?: IdentifyAnalogEvidence }
	drivers: Map<string, JobDriver>
}
const internals = (h: ReturnType<typeof harness>): Internals =>
	h.service as unknown as Internals

const port: IdentifyAnalogEvidence = {
	transmissionsNear: () => [],
	monitoring: () => false,
}
const noPassive = (s: { passive: { enabled: boolean } }): void => {
	s.passive.enabled = false
}

async function identifyDriverDeps(h: ReturnType<typeof harness>) {
	await h.service.start()
	const job = await h.service.identify({
		sourceId: "rtl",
		target: { frequencyHz: CENTRE + 100_000 },
		timeoutMs: 1000,
	})
	const driver = internals(h).drivers.get(job.id)!
	return (driver as unknown as { deps: Record<string, unknown> }).deps
}

describe("ScannerService analog evidence wiring (WG10 req 3)", () => {
	it("passes deps.analogEvidence into the identify runner deps", async () => {
		const h = harness({ patch: noPassive })
		internals(h).deps.analogEvidence = port
		const deps = await identifyDriverDeps(h)
		expect(deps["analogEvidence"]).toBe(port)
	})

	it("passes nothing without the port (no key at all)", async () => {
		const h = harness({ patch: noPassive })
		const deps = await identifyDriverDeps(h)
		expect("analogEvidence" in deps).toBe(false)
	})
})

describe("ScannerService passive attempt before the source has caps (WG10 req 4.2)", () => {
	it("skips the attempt at debug (no warn) while the source has no caps", async () => {
		const h = harness({ liveCaps: false })
		const warn = vi.spyOn(internals(h).log, "warn")
		const debug = vi.spyOn(internals(h).log, "debug")
		await h.service.start()
		expect(h.service.getJob("passive-rtl")).toBeUndefined()
		expect(
			warn.mock.calls.filter(c => String(c[1]).includes("Passive job")),
		).toEqual([])
		expect(
			debug.mock.calls.some(c => String(c[1]).includes("Passive job")),
		).toBe(true)
		// no engine start was attempted
		expect(h.decoders.held.size).toBe(0)
	})

	it("the connected retry builds the job after the skip", async () => {
		const h = harness({ liveCaps: false })
		await h.service.start()
		h.sources.caps.set("rtl", h.configCaps)
		h.sources.emit("connected", "rtl")
		await vi.waitFor(
			() => expect(h.service.getJob("passive-rtl")?.state).toBe("running"),
			{ timeout: 5000 },
		)
	})

	it("a start failure with caps present keeps the warn", async () => {
		const h = harness()
		const svc = h.service as unknown as {
			createDriver(r: unknown): { start(): Promise<void> }
		}
		const createDriver = svc.createDriver.bind(h.service)
		svc.createDriver = r => {
			const d = createDriver(r)
			d.start = () => Promise.reject(new Error("start refused"))
			return d
		}
		const warn = vi.spyOn(internals(h).log, "warn")
		await h.service.start()
		expect(
			warn.mock.calls.some(c =>
				String(c[1]).startsWith("Passive job failed to start"),
			),
		).toBe(true)
	})
})

it.each(["last release", "shutdown"])(
	"detaches the recorder's listeners only after the engine stops on %s",
	async end => {
		const h = harness({ patch: noPassive })
		await h.service.start()
		const { spectrum } = h.service
		const engine = await spectrum.acquire("rtl", "ws:first")
		const restart = engine.listeners("stream")[0]
		const incomplete = engine.listeners("reports-incomplete")[0]
		expect(restart).toBeDefined()
		expect(incomplete).toBeDefined()
		await spectrum.acquire("rtl", "ws:last")
		await spectrum.release("rtl", "ws:first")
		expect(engine.listeners("stream")).toContain(restart)
		expect(engine.listeners("reports-incomplete")).toContain(incomplete)
		if (end === "last release") await spectrum.release("rtl", "ws:last")
		else await h.service.stop()
		expect(engine.listeners("stream")).not.toContain(restart)
		expect(engine.listeners("reports-incomplete")).not.toContain(incomplete)
	},
)

it("detaches recorder listeners when the engine fails before its first stream", async () => {
	const h = harness({ patch: noPassive, liveCaps: false })
	await h.service.start()
	const { spectrum } = h.service
	const { deps } = spectrum as unknown as { deps: SpectrumServiceDeps }
	const watched = vi.fn(deps.engineCreated!)
	deps.engineCreated = watched
	await expect(spectrum.acquire("rtl", "ws:display")).rejects.toMatchObject({
		code: "SCANNER_SOURCE_NOT_IQ",
	})
	const engine = watched.mock.calls[0]![1]
	await vi.waitFor(() =>
		expect(engine.listenerCount("reports-incomplete")).toBe(0),
	)
})

it("logs a failed removal hook and still persists engine state and occupancy", async () => {
	// Stay before the first maintenance tick that independently persists occupancy.
	const h = harness({ patch: noPassive, now: () => 1000 })
	await h.service.start()
	const { spectrum } = h.service
	const { deps, log } = spectrum as unknown as {
		deps: SpectrumServiceDeps
		log: Internals["log"]
	}
	const engine = await spectrum.acquire("rtl", "ws:display")
	const writeEngine = vi.spyOn(deps.persistence, "writeEngine")
	const writeOccupancy = vi.spyOn(deps.persistence, "writeOccupancy")
	const warn = vi.spyOn(log, "warn")
	const err = new Error("removal failed")
	deps.engineRemoved = () => {
		throw err
	}
	await spectrum.release("rtl", "ws:display")
	expect(spectrum.engine("rtl")).toBeUndefined()
	expect(warn).toHaveBeenCalledWith(
		{ err, sourceId: "rtl" },
		expect.any(String),
	)
	expect(writeEngine).toHaveBeenCalledTimes(1)
	expect(writeOccupancy).toHaveBeenCalledTimes(1)
	expect(await spectrum.acquire("rtl", "ws:again")).not.toBe(engine)
})
