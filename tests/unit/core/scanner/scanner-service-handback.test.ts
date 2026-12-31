import { copyFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ScanJobSpec } from "../../../../src/core/scanner/types.js"
import type { DecoderStatus } from "../../../../src/decoders/types.js"
import { ScannerApiError } from "../../../../src/core/scanner/errors.js"
import type { ScannerServiceDeps } from "../../../../src/core/scanner/scanner-service.js"
import type { JobDriver } from "../../../../src/core/scanner/job-runner.js"
import type { PersistedLease } from "../../../../src/core/scanner/store/persistence.js"
import type { LockoutTarget } from "../../../../src/core/scanner/plan/lockouts.js"
import {
	CENTRE,
	FS,
	feedTone,
	serviceHarness,
	settled,
} from "../../../mocks/scanner/service-fakes.js"

const manual = 433_920_000
const sweep = (priority: number, autoAfterIdleMs: number | null = null) => ({
	sourceId: "rtl",
	mode: "sweep" as const,
	ranges: [{ startHz: 450_000_000, endHz: 450_010_000, rasters: [] }],
	tuner: { sampleRateHz: FS },
	priority,
	takeover: true,
	resume: { autoAfterIdleMs },
})

// Unlocking just the second range raises the widest channel to 28,750 Hz.
// At 256 ksps that leaves 17 Hz per side outside the guard, so even
// perfect packing needs over 16,384 hops for the first MHz.
const limited = (priority: number, start = 100_000_000) => ({
	...sweep(priority),
	ranges: [
		{ startHz: start, endHz: start + 1_000_000, rasters: [], obwHz: [5000] },
		{
			startHz: start + 2_000_000,
			endHz: start + 2_040_000,
			rasters: [],
			obwHz: [28_750],
		},
	],
	tuner: { sampleRateHz: 256_000 },
	fftSize: 16384,
})
const lock = (start = 100_000_000) => ({
	discoveryId: String(start),
	centreHz: start + 2_020_000,
	bandwidthHz: 40_000,
})

describe("sweep lease hand-back", { timeout: 30_000 }, () => {
	let h: ReturnType<typeof serviceHarness>
	let runtime: {
		arbiter: { holder(source: string): { jobId: string } | undefined }
		drivers: Map<string, JobDriver>
		store: { lockouts(): LockoutTarget[] }
		persistence: { writeJobs(): Promise<void> }
		replanLockouts(): Promise<void>
		tick(): void
		resumeIdleWaiters(now: number): void
		onPersistLease(source: string, lease: PersistedLease | null): Promise<void>
	}
	let now: number
	let listeners: number
	beforeEach(async () => {
		now = 100_000
		listeners = 0
		h = serviceHarness({
			now: () => now,
			liveDemod: {
				getStatus: () => ({
					running: listeners > 0,
					sourceId: "rtl",
					clientCount: listeners,
				}),
			} as unknown as ScannerServiceDeps["liveDemod"],
			patch: s => {
				s.passive.enabled = false
				s.detection.dcGuardHz = 88_000
			},
		})
		await h.service.start()
		runtime = h.service as unknown as typeof runtime
		runtime.store.lockouts = () => [lock(), lock(200_000_000)]
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await h.service.stop()
		await rm(h.dir, { recursive: true, force: true })
	})

	const holder = () => runtime.arbiter.holder("rtl")?.jobId
	const keys = () => h.decoders.held.get("rtl") ?? new Set<string>()
	const tune = (hz = manual) =>
		h.tuner.setFrequency("rtl", hz, { origin: "rest" })
	const resume = (id: string) => h.service.resumeJob(id, { takeover: true })
	async function start(spec: ScanJobSpec) {
		const { id } = await h.service.createJob(spec)
		for (let i = 0; i < 50 && h.service.getJob(id)?.state === "starting"; i++) {
			feedTone(h.fanout, 0.1, 0, 0, 20 + i)
			await settled(h.service)
		}
		expect(h.service.getJob(id)?.state).toBe("running")
		return id
	}
	async function park(id: string) {
		await h.service.pauseJob(id)
		await tune(CENTRE)
		await settled(h.service)
	}
	async function finish(id: string) {
		// Natural completion has no second election from the cancel request.
		await runtime.drivers.get(id)!.dispatch({ type: "stop-condition" })
		await settled(h.service)
	}
	async function edit(...remaining: LockoutTarget[]) {
		runtime.store.lockouts = () => remaining
		await runtime.replanLockouts()
	}
	function duringRefresh(change: (id: string | undefined) => Promise<void>) {
		const { spectrum } = h.service
		const refresh = spectrum.refreshTuning.bind(spectrum)
		vi.spyOn(spectrum, "refreshTuning").mockImplementation(async source => {
			await refresh(source)
			await change(holder())
		})
	}

	it("releases the lease and hold on reconnect with no legal hop", async () => {
		const id = await start(limited(50))
		h.sources.emit("disconnected", "rtl")
		await settled(h.service)
		await edit()
		expect(h.service.getJob(id)?.plan.hops).toHaveLength(0)
		h.sources.emit("connected", "rtl")
		h.sources.emit("payload-started", "rtl")
		await settled(h.service)
		expect([holder(), keys()]).toEqual([undefined, new Set()])
	})

	it("drops an invalid waiter's key while the new holder keeps its own", async () => {
		const id = await start(limited(50))
		const high = await start(sweep(70))
		await edit()
		await settled(h.service)
		expect(h.service.getJob(id)?.plan.hops).toHaveLength(0)
		expect(keys()).toEqual(new Set([high]))
	})

	it("drops the key even when the paused plan emptied before displacement", async () => {
		const id = await start(limited(50))
		await h.service.pauseJob(id)
		await edit()
		const high = await start(sweep(70))
		await settled(h.service)
		expect(keys()).toEqual(new Set([high]))
	})

	it("skips a higher empty plan on explicit resume after a manual tune", async () => {
		const low = await start(sweep(30))
		const high = await start(limited(50))
		await tune()
		await settled(h.service)
		await edit()
		expect(h.service.getJob(high)?.plan.hops).toHaveLength(0)
		await expect(resume(low)).resolves.toMatchObject({ state: "running" })
	})

	it("returns the tuner to a consenting waiter below an empty plan", async () => {
		const mid = await start(limited(50))
		await park(mid)
		const low = await start(sweep(30))
		await resume(mid)
		const high = await start(sweep(70))
		await edit()
		await finish(high)
		expect([holder(), keys()]).toEqual([low, new Set([low])])
	})

	it("checks every waiter after impact grows on natural completion", async () => {
		const low = await start(sweep(30))
		const mid = await start(sweep(50))
		const high = await start(sweep(70))
		await h.service.createJob({ sourceId: "rtl", mode: "in-window" })
		await finish(high)
		expect(h.service.getJob(mid)?.reason).toBe("resume-blocked")
		expect([h.service.getJob(low)?.reason, keys()]).toEqual([
			"resume-blocked",
			new Set(),
		])
	})

	it("rejects a resume invalidated during acquisition and returns the displaced lease", async () => {
		const mid = await start(limited(50))
		await park(mid)
		const low = await start(sweep(30))
		duringRefresh(async id => {
			if (id === mid) await edit()
		})
		const outcome = await resume(mid).catch((err: unknown) => err)
		await settled(h.service)
		expect(h.service.getJob(mid)?.plan.hops).toHaveLength(0)
		expect(outcome).toMatchObject({
			statusCode: 400,
			code: "SCANNER_PLAN_TOO_LARGE",
		})
		expect([holder(), keys()]).toEqual([low, new Set([low])])
	})

	it("continues past two plans invalidated on successive acquisitions", async () => {
		const a = await start(limited(60))
		await park(a)
		const b = await start(limited(50, 200_000_000))
		await park(b)
		const low = await start(sweep(30))
		await resume(b)
		await resume(a)
		const high = await start(sweep(70))
		duringRefresh(async id => {
			if (id === a) await edit(lock(200_000_000))
			if (id === b) await edit()
		})
		await finish(high)
		expect([holder(), keys()]).toEqual([low, new Set([low])])
	})

	it("bounds hold retries per waiter and keeps the source suspended through transfer", async () => {
		const mid = await start(sweep(50))
		await park(mid)
		const low = await start(sweep(30))
		await resume(mid)
		const high = await start(sweep(70))
		const attempts: string[] = []
		const held: boolean[] = []
		const hold = h.decoders.holdSource.bind(h.decoders)
		vi.spyOn(h.decoders, "holdSource").mockImplementation(
			async (source, reason, id) => {
				attempts.push(id)
				held.push(h.decoders.isSourceHeld(source))
				await hold(source, reason, id)
				if (id === mid) throw new Error("Cannot suspend decoders")
			},
		)
		await h.service.cancelJob(high)
		expect(attempts).toEqual([mid, mid, low])
		expect(held).toEqual([true, true, true])
		expect([holder(), keys()]).toEqual([low, new Set([low])])
		const engine = h.service.status().engines.find(e => e.sourceId === "rtl")
		expect(engine?.lastLeaseRefusal).toMatchObject({
			kind: "hand-back",
			code: "SCANNER_HOLD_FAILED",
		})
	})

	it.each(["rest", "relay", "shutdown"])(
		"stops a cancellation round on %s during a retry",
		async interruption => {
			const mid = await start(sweep(50))
			await park(mid)
			await start(sweep(30))
			await resume(mid)
			const high = await start(sweep(70))
			let attempts = 0
			let mark = 0
			const hold = h.decoders.holdSource.bind(h.decoders)
			vi.spyOn(h.decoders, "holdSource").mockImplementation(async (...args) => {
				if (++attempts === 1) throw new Error("Cannot suspend decoders")
				await hold(...args)
				if (interruption === "rest") await tune()
				else if (interruption === "relay") {
					h.tuner.setControl("rtl", "external")
					h.tuner.setControl("rtl", "internal")
				} else h.service.sealAdmission()
				mark = h.tuner.sent.length
			})
			await h.service.cancelJob(high)
			await settled(h.service)
			expect(attempts).toBe(2)
			expect(
				h.tuner.sent.slice(mark).filter(c => c.name === "set-frequency"),
			).toEqual([])
			expect([holder(), keys()]).toEqual([undefined, new Set()])
			if (interruption === "rest")
				expect(h.tuner.getState("rtl")?.frequency).toBe(manual)
		},
	)

	it("keeps an operator pause on disk when resume fails and the core crashes", async () => {
		const id = await start({
			...sweep(50),
			tuner: {},
			ranges: [
				{
					startHz: 100_000_000,
					endHz: 101_000_000,
					rasters: [],
					obwHz: [50_000],
				},
			],
			resume: { onBoot: true },
		})
		await h.service.pauseJob(id)
		await h.tuner.setSampleRate("rtl", 256_000, { origin: "rest" })
		await settled(h.service)
		await expect(resume(id)).rejects.toMatchObject({
			code: "SCANNER_PLAN_INVALID",
		})
		// Boot at the original rate from the last write, before stop can save anything.
		const boot = serviceHarness({
			patch: s => {
				s.passive.enabled = false
				s.detection.dcGuardHz = 88_000
			},
		})
		try {
			await copyFile(join(h.dir, "jobs.json"), join(boot.dir, "jobs.json"))
			await boot.service.start()
			boot.sources.emit("payload-started", "rtl")
			await settled(boot.service)
			expect(boot.service.getJob(id)).toMatchObject({
				state: "paused",
				reason: "operator",
			})
			expect(boot.tuner.sent).toEqual([])
		} finally {
			await boot.service.stop()
			await rm(boot.dir, { recursive: true, force: true })
		}
	})

	async function failedTakeover(paused: boolean) {
		const high = await start({
			...sweep(50),
			tuner: {},
			ranges: [
				{
					startHz: 100_000_000,
					endHz: 101_000_000,
					rasters: [],
					obwHz: [50_000],
				},
			],
		})
		await park(high)
		const low = await start({
			...sweep(30),
			tuner: { sampleRateHz: 256_000 },
		})
		if (paused) await h.service.pauseJob(low)
		const mark = h.tuner.sent.length
		let heldDuringTransfer = false
		const hold = h.decoders.holdSource.bind(h.decoders)
		vi.spyOn(h.decoders, "holdSource").mockImplementationOnce((...args) => {
			heldDuringTransfer = keys().has(low)
			return hold(...args)
		})
		await expect(resume(high)).rejects.toMatchObject({
			statusCode: 400,
			code: "SCANNER_PLAN_INVALID",
		})
		await settled(h.service)
		expect(heldDuringTransfer).toBe(true)
		return { low, mark }
	}

	it("hands back after a displaced resume fails at the held rate", async () => {
		const { low } = await failedTakeover(false)
		expect([holder(), keys()]).toEqual([low, new Set([low])])
	})

	it("keeps a manual pause after a failed takeover", async () => {
		const { low, mark } = await failedTakeover(true)
		expect(h.service.getJob(low)).toMatchObject({
			state: "paused",
			reason: "operator",
		})
		expect([holder(), keys()]).toEqual([undefined, new Set()])
		expect(
			h.tuner.sent
				.slice(mark)
				.filter(c => c.name === "set-frequency")
				.map(c => c.value),
		).toEqual([CENTRE])
	})

	it.each(["lockout", "patch"])(
		"reconsiders a skipped waiter as soon as a %s edit repairs its plan",
		async via => {
			const id = await start({
				...limited(50),
				resume: { autoAfterIdleMs: 1000 },
			})
			const high = await start(sweep(70))
			await edit()
			await finish(high)
			expect(h.service.getJob(id)?.plan.hops).toHaveLength(0)
			expect([holder(), keys()]).toEqual([undefined, new Set()])
			if (via === "lockout") await edit(lock())
			else
				await h.service.patchJob(id, {
					exclusions: [{ startHz: 102_000_000, endHz: 102_040_000 }],
				})
			await settled(h.service)
			expect(h.service.getJob(id)?.plan.hops.length).toBeGreaterThan(0)
			expect([holder(), keys()]).toEqual([id, new Set([id])])
		},
	)

	it("does not revive a repaired waiter after a newer manual tune", async () => {
		const id = await start(limited(50))
		const high = await start(sweep(70))
		await edit()
		await finish(high)
		await tune()
		await edit(lock())
		await settled(h.service)
		expect(h.service.getJob(id)?.reason).toBe("preempted-job")
		expect([holder(), keys()]).toEqual([undefined, new Set()])
		expect(h.tuner.getState("rtl")?.frequency).toBe(manual)
	})

	it("waits for payload when data stops during the returning sweep's FFT refresh", async () => {
		const id = await start(sweep(30))
		const high = await start(sweep(70))
		let dropped = false
		duringRefresh(async job => {
			if (job !== id || dropped) return
			dropped = true
			h.sources.emit("disconnected", "rtl")
		})
		await finish(high)
		expect(dropped).toBe(true)
		expect([holder(), keys()]).toEqual([undefined, new Set()])
		expect(h.service.getJob(id)?.reason).toBe("preempted-job")
		h.sources.emit("payload-started", "rtl")
		await settled(h.service)
		expect([holder(), keys()]).toEqual([id, new Set([id])])
	})

	it("reconsiders a plan repaired during rollback at a lower rate", async () => {
		// The first sweep saves 256 ksps and raises the rate. The second
		// inherits the snapshot but plans at the higher rate until hand-back.
		await h.tuner.setSampleRate("rtl", 256_000, { origin: "rest" })
		await start(sweep(30))
		await edit()
		const mid = await start({ ...limited(50), tuner: {} })
		const high = await start(sweep(70))
		let attempted = false
		let repaired = false
		duringRefresh(async id => {
			if (id === mid) attempted = true
			if (attempted && !id && !repaired) {
				repaired = true
				await edit(lock())
			}
		})
		await finish(high)
		expect(repaired).toBe(true)
		expect(h.service.getJob(mid)?.plan.hops.length).toBeGreaterThan(0)
		expect(holder()).toBe(mid)
	})

	it("retries on the idle tick a waiter whose failed hand-back an edit repaired", async () => {
		// Unlocked under the higher rate, the plan fits; at the restored 256 ksps it does not.
		await h.tuner.setSampleRate("rtl", 256_000, { origin: "rest" })
		const id = await start({
			...limited(50),
			tuner: {},
			resume: { autoAfterIdleMs: 1000 },
		})
		const high = await start(sweep(70))
		await edit()
		await finish(high)
		expect(h.service.getJob(id)?.state).toBe("paused")
		expect([holder(), keys()]).toEqual([undefined, new Set()])
		await edit(lock())
		await settled(h.service)
		now += 1000
		runtime.resumeIdleWaiters(now)
		await settled(h.service)
		expect([holder(), keys()]).toEqual([id, new Set([id])])
	})

	async function expectNoRetries() {
		const holds = vi.spyOn(h.decoders, "holdSource")
		const writes = vi.spyOn(runtime.persistence, "writeJobs")
		for (let i = 0; i < 5; i++) await idleTick(i ? 100 : 1000)
		expect(holds).not.toHaveBeenCalled()
		expect(writes).not.toHaveBeenCalled()
		expect([holder(), keys()]).toEqual([undefined, new Set()])
	}

	it.each(["rate", "guard", "job", "source"])(
		"leaves an oversized waiter alone until its %s changes",
		async change => {
			await h.tuner.setSampleRate("rtl", 256_000, { origin: "rest" })
			const id = await start({
				...limited(50),
				tuner: {},
				resume: { autoAfterIdleMs: 1000 },
			})
			const high = await start(sweep(70))
			await edit()
			await finish(high)
			expect(h.service.getJob(id)?.reason).toBe("preempted-job")
			await expectNoRetries()
			if (change === "rate") {
				await h.tuner.setSampleRate("rtl", FS, { origin: "rest" })
				await idleTick(999)
				expect(holder()).toBeUndefined()
				await idleTick(1)
			} else if (change === "guard") {
				h.service.settings().detection.dcGuardHz = 4000
				await idleTick(100)
			} else if (change === "source") {
				// Another lockout refresh while the plan still cannot fit.
				await edit()
				expect(h.service.getJob(id)?.plan.hops).toHaveLength(0)
				h.sources.emit("disconnected", "rtl")
				await settled(h.service)
				await h.tuner.setSampleRate("rtl", FS, { origin: "config" })
				h.sources.emit("connected", "rtl")
				h.sources.emit("payload-started", "rtl")
				await settled(h.service)
			} else {
				await h.service.patchJob(id, {
					exclusions: [{ startHz: 102_000_000, endHz: 102_040_000 }],
				})
				await settled(h.service)
			}
			expect([holder(), keys()]).toEqual([id, new Set([id])])
		},
	)

	it("also stops retrying an impossible plan after a manual rate change", async () => {
		const id = await start({
			...sweep(50, 1000),
			tuner: {},
			ranges: [
				{
					startHz: 100_000_000,
					endHz: 101_000_000,
					rasters: [],
					obwHz: [50_000],
				},
			],
		})
		await h.tuner.setSampleRate("rtl", 256_000, { origin: "rest" })
		await settled(h.service)
		await idleTick(1000)
		expect(h.service.getJob(id)?.reason).toBe("preempted-operator")
		await expectNoRetries()
		// Asking for it by hand is refused without interrupting the decoders.
		await expect(
			h.service.resumeJob(id, { takeover: true }),
		).rejects.toBeInstanceOf(ScannerApiError)
		expect(h.decoders.holdSource).not.toHaveBeenCalled()
		expect(runtime.persistence.writeJobs).not.toHaveBeenCalled()
		expect(h.service.getJob(id)?.reason).toBe("preempted-operator")
		await h.tuner.setSampleRate("rtl", FS, { origin: "rest" })
		await idleTick(1000)
		expect([holder(), keys()]).toEqual([id, new Set([id])])
	})

	const fiveMinutes = 300_000

	it("checks the measured lockout at five minutes and resumes once when it fits", async () => {
		await h.tuner.setSampleRate("rtl", 256_000, { origin: "rest" })
		const id = await start({ ...limited(50), tuner: {} })
		const high = await start(sweep(70))
		const target = { ...lock(), bandwidthHz: 38_000 }
		await edit(target)
		const clock = vi.spyOn(performance, "now").mockReturnValue(0)
		await finish(high)
		expect(h.service.getJob(id)?.reason).toBe("preempted-job")
		const plans = vi.spyOn(runtime.store, "lockouts")
		const holds = vi.spyOn(h.decoders, "holdSource").mockClear()
		const writes = vi.spyOn(runtime.persistence, "writeJobs").mockClear()

		// Only the discovery's measured bandwidth moves. A 40 kHz exclusion
		// covers the whole second range, making the remaining sweep fit.
		target.bandwidthHz = 42_000
		clock.mockReturnValue(fiveMinutes - 1)
		await idleTick(fiveMinutes - 1)
		expect(plans).not.toHaveBeenCalled()
		expect(holds).not.toHaveBeenCalled()
		target.bandwidthHz = 38_000
		clock.mockReturnValue(fiveMinutes)
		await idleTick(1)
		expect(plans).toHaveBeenCalledTimes(1)
		expect(holds).not.toHaveBeenCalled()
		expect(writes).not.toHaveBeenCalled()
		expect(holder()).toBeUndefined()

		target.bandwidthHz = 42_000
		clock.mockReturnValue(2 * fiveMinutes - 1)
		await idleTick(fiveMinutes - 1)
		expect(plans).toHaveBeenCalledTimes(1)
		expect(holds).not.toHaveBeenCalled()
		expect(writes).not.toHaveBeenCalled()
		clock.mockReturnValue(2 * fiveMinutes)
		await idleTick(1)
		expect(h.service.getJob(id)?.state).toBe("running")
		clock.mockReturnValue(2 * fiveMinutes + 1)
		await idleTick(1)
		expect(plans).toHaveBeenCalledTimes(2)
		expect(holds).toHaveBeenCalledTimes(1)
		expect([holder(), keys()]).toEqual([id, new Set([id])])
	})

	it("checks an overdue plan before handing the tuner to a lower waiter", async () => {
		const high = await start(limited(60))
		await park(high)
		const mid = await start(sweep(50))
		await park(mid)
		await start(sweep(30))
		await resume(mid)
		await resume(high)
		const top = await start(sweep(70))
		const clock = vi.spyOn(performance, "now").mockReturnValue(0)
		const target = { ...lock(), bandwidthHz: 38_000 }
		await edit(target)
		expect(h.service.getJob(high)?.plan.hops).toHaveLength(0)
		await finish(top)
		expect(holder()).toBe(mid)

		target.bandwidthHz = 42_000
		clock.mockReturnValue(fiveMinutes)
		await finish(mid)
		expect([holder(), keys()]).toEqual([high, new Set([high])])
	})

	it("checks three refused waiters once per period without holds or writes across wall-clock steps", async () => {
		// Each job consents to the other two before the manual rate change.
		const waiter = (priority: number) => ({
			...limited(priority),
			tuner: {},
			resume: { autoAfterIdleMs: 1000 },
		})
		const high = await start(waiter(60))
		await park(high)
		const mid = await start(waiter(50))
		await park(mid)
		const low = await start(waiter(30))
		await resume(mid)
		await resume(high)
		await edit()
		const clock = vi.spyOn(performance, "now").mockReturnValue(0)
		await h.tuner.setSampleRate("rtl", 256_000, { origin: "rest" })
		await settled(h.service)
		await idleTick(1000)
		for (const id of [low, mid, high])
			expect(h.service.getJob(id)?.reason).toMatch(/^preempted-/)
		const plans = vi.spyOn(runtime.store, "lockouts")
		const holds = vi.spyOn(h.decoders, "holdSource").mockClear()
		const writes = vi.spyOn(runtime.persistence, "writeJobs").mockClear()
		const mark = h.tuner.sent.length

		for (let period = 1; period <= 3; period++) {
			clock.mockReturnValue(period * fiveMinutes - 1)
			await idleTick(2 * fiveMinutes)
			expect(plans).toHaveBeenCalledTimes((period - 1) * 3)
			clock.mockReturnValue(period * fiveMinutes)
			await idleTick(-2 * fiveMinutes)
			clock.mockReturnValue(period * fiveMinutes + 1)
			await idleTick(1)
			expect(plans).toHaveBeenCalledTimes(period * 3)
			expect(holds).not.toHaveBeenCalled()
			expect(writes).not.toHaveBeenCalled()
			expect(h.tuner.sent).toHaveLength(mark)
			expect([holder(), keys()]).toEqual([undefined, new Set()])
		}
	})

	function configuredDecoders(ids: string[], pinned = false) {
		h.decoders.getAllStatus = () => {
			const held = h.decoders.isSourceHeld("rtl")
			return ids.map<DecoderStatus>(id => ({
				id,
				type: "dsd-fme",
				sourceId: "rtl",
				owner: "config",
				desiredRunning: true,
				startMode: pinned ? "operator" : "auto",
				running: !held,
				suspended: held,
				suspension: held
					? { reasonCode: "tuner-scanning", since: new Date(now) }
					: undefined,
				health: held ? "idle" : "running",
				stats: { bytesIn: 0, eventsOut: 0, errors: 0 },
				restartCount: 0,
				uptime: 0,
			}))
		}
	}

	async function idleTick(ms: number) {
		now += ms
		runtime.tick()
		await settled(h.service)
	}

	it("returns the tuner to the consenting waiter when the other sweep never saw the decoder", async () => {
		configuredDecoders(["dmr"])
		const low = await start(sweep(50, 5000))
		// The hold suspends the decoder: the new job cannot name it, nor borrow the old consent.
		const high = await start(sweep(60, 5000))
		expect(h.service.getJob(high)?.consentedImpact?.runningDecoders).toEqual([])
		await tune()
		await settled(h.service)
		await idleTick(5000)
		expect(h.service.getJob(high)).toMatchObject({
			reason: "resume-blocked",
			impact: { runningDecoders: ["dmr"], scannerJobs: [low] },
		})
		expect([holder(), keys()]).toEqual([low, new Set([low])])
		// The blocked sweep stays out of the way of every later return, timed or explicit.
		await tune()
		await settled(h.service)
		await idleTick(5000)
		expect(holder()).toBe(low)
		await tune()
		await settled(h.service)
		await h.service.pauseJob(low)
		await h.service.resumeJob(low, { takeover: false })
		expect(holder()).toBe(low)
		expect(h.service.getJob(high)?.reason).toBe("resume-blocked")
	})

	it("asks before interrupting a blocked sweep that has just taken the tuner back", async () => {
		const high = await start(sweep(60, null))
		await park(high)
		const low = await start(sweep(50, 5000))
		await tune()
		await settled(h.service)
		listeners++
		await idleTick(5000)
		listeners--
		expect(h.service.getJob(low)?.reason).toBe("resume-blocked")
		let asked: unknown
		duringRefresh(async id => {
			if (id !== low || asked !== undefined) return
			expect(h.service.getJob(low)?.reason).toBe("resume-blocked")
			asked = await h.service
				.resumeJob(high, { takeover: false })
				.catch((err: unknown) => err)
		})
		await h.service.resumeJob(low, { takeover: false })
		expect(asked).toMatchObject({
			code: "SCANNER_TAKEOVER_REQUIRED",
			details: { impact: { scannerJobs: [low] } },
		})
		expect([holder(), keys()]).toEqual([low, new Set([low])])
	})

	it.each(["listener", "pin", "decoder"])(
		"keeps both sweeps blocked after a manual tune with a new %s",
		async change => {
			configuredDecoders(["dmr"])
			const low = await start(sweep(50, 5000))
			const high = await start(sweep(60, 5000))
			await tune()
			await settled(h.service)
			if (change === "listener") listeners++
			if (change === "pin") configuredDecoders(["dmr"], true)
			if (change === "decoder") configuredDecoders(["dmr", "dmr-2"])
			await idleTick(5000)
			for (const id of [low, high])
				expect(h.service.getJob(id)?.reason).toBe("resume-blocked")
			expect([holder(), keys()]).toEqual([undefined, new Set()])
			expect(h.tuner.getState("rtl")?.frequency).toBe(manual)
		},
	)

	it("tries a failing decoder hold once per idle tick", async () => {
		// Not due on the service's own timer: only the tick below is.
		await tune(CENTRE)
		const id = await start(sweep(50, 1000))
		const high = await start(sweep(70))
		let attempts = 0
		vi.spyOn(h.decoders, "holdSource").mockImplementation(async () => {
			attempts++
			throw new Error("Cannot suspend decoders")
		})
		await h.service.cancelJob(high)
		await settled(h.service)
		expect(attempts).toBe(2)
		runtime.resumeIdleWaiters(now + 1000)
		await settled(h.service)
		expect(attempts).toBe(3)
		expect(h.service.getJob(id)?.reason).toBe("preempted-job")
		expect(holder()).toBeUndefined()
	})

	it("lets a fresh REST write cancel an already queued idle resume", async () => {
		await start(sweep(30, 1000))
		const high = await start(sweep(70))
		await tune(CENTRE)
		await settled(h.service)
		await h.service.cancelJob(high)
		now += 1000
		runtime.resumeIdleWaiters(now)
		await tune()
		await settled(h.service)
		expect([h.tuner.getState("rtl")?.frequency, holder(), keys()]).toEqual([
			manual,
			undefined,
			new Set(),
		])
	})

	it("rechecks a single sweep's queued idle tick even when timestamps repeat", async () => {
		const id = await start(sweep(50, 1000))
		await tune(CENTRE)
		await settled(h.service)
		runtime.drivers.get(id)!.tick(now + 1000)
		await tune()
		await settled(h.service)
		expect([h.tuner.getState("rtl")?.frequency, holder(), keys()]).toEqual([
			manual,
			undefined,
			new Set(),
		])
	})

	it("lets a later REST tune supersede a queued explicit resume", async () => {
		const id = await start(sweep(50))
		await tune(CENTRE)
		await settled(h.service)
		const pending = resume(id).catch(() => undefined)
		await tune()
		await pending
		await settled(h.service)
		expect([h.tuner.getState("rtl")?.frequency, holder(), keys()]).toEqual([
			manual,
			undefined,
			new Set(),
		])
	})

	it("does not send the old centre if a lockout moves the hop during persistence", async () => {
		const id = await start({
			...sweep(50),
			ranges: [450_000_000, 455_000_000].map(startHz => ({
				startHz,
				endHz: startHz + 10_000,
				rasters: [],
			})),
		})
		await tune()
		await settled(h.service)
		const save = runtime.onPersistLease.bind(runtime)
		let edited = false
		vi.spyOn(runtime, "onPersistLease").mockImplementation(
			async (source, lease) => {
				await save(source, lease)
				if (!edited && lease?.changedFields.includes("frequency")) {
					edited = true
					await edit({
						discoveryId: "first",
						centreHz: 450_005_000,
						bandwidthHz: 10_000,
					})
				}
			},
		)
		const mark = h.tuner.sent.length
		await resume(id)
		await settled(h.service)
		const hops = h.service.getJob(id)!.plan.hops
		expect(hops).toHaveLength(1)
		const tunes = h.tuner.sent
			.slice(mark)
			.filter(c => c.name === "set-frequency" && c.origin === "scanner")
		expect(tunes.map(c => c.value)).toEqual([hops[0]!.centreHz])
	})

	it("handles a replan with no usable bins without throwing from the scheduler", async () => {
		const spec = limited(50)
		spec.ranges[1]!.obwHz = [30_000]
		const id = await start(spec)
		const high = await start(sweep(70))
		await expect(edit()).resolves.toBeUndefined()
		await settled(h.service)
		expect(h.service.getJob(id)?.plan.hops).toHaveLength(0)
		expect(keys()).toEqual(new Set([high]))
	})

	it("keeps a REST frequency written after TEST_MODE off during release", async () => {
		const id = await start(sweep(50))
		const write = h.tuner.setTestMode.bind(h.tuner)
		vi.spyOn(h.tuner, "setTestMode").mockImplementationOnce(async (...args) => {
			await write(...args)
			await tune()
		})
		await h.service.cancelJob(id)
		await settled(h.service)
		expect(h.tuner.getState("rtl")?.frequency).toBe(manual)
	})
})
