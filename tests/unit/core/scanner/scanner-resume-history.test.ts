import { expect, it, vi } from "vitest"
import type { ScanJob } from "@wavekit/api-types"
import {
	IDENTIFY_KEEP_JOBS,
	type IdentifyRunner,
} from "../../../../src/core/scanner/identify.js"
import type { JobDriver } from "../../../../src/core/scanner/job-runner.js"
import type { ScannerServiceDeps } from "../../../../src/core/scanner/scanner-service.js"
import type { PersistedJob } from "../../../../src/core/scanner/store/persistence.js"
import { makeNormalisedSpec } from "../../../mocks/scanner/job-spec.js"
import { CENTRE, serviceHarness } from "../../../mocks/scanner/service-fakes.js"

function setup() {
	let now = 100
	const { service } = serviceHarness({
		now: () => now,
		patch: s => {
			s.passive.enabled = false
		},
	})
	const scanner = service as unknown as {
		deps: ScannerServiceDeps
		drivers: Map<string, JobDriver>
		resumeViews: Map<string, unknown>
		restoreJob(job: PersistedJob): Promise<void>
		pruneIdentifyJobs(): void
		tick(): void
	}
	const restore = async (id: string, delay = 1000) => {
		const rawSpec = { sourceId: "rtl", mode: "in-window" as const }
		const at = new Date(now++).toISOString()
		await scanner.restoreJob({
			id,
			spec: makeNormalisedSpec({
				...rawSpec,
				ranges: [],
				resume: { autoAfterIdleMs: delay, onBoot: false },
			}),
			rawSpec,
			state: "cancelled",
			createdAt: at,
			updatedAt: at,
		})
		return scanner.drivers.get(id)!
	}
	return { service, scanner, restore, advance: (ms: number) => (now += ms) }
}

it("ticks 500 restored cancelled jobs in order without rescanning the history", async () => {
	const { service, scanner, restore } = setup()
	await service.start()
	try {
		const ids = Array.from({ length: 500 }, (_, i) => `job-${i}`)
		for (const id of ids) await restore(id)
		const events: string[] = []
		service.on("job", (job: ScanJob) => events.push(job.id))
		const scans = vi.spyOn(scanner.drivers, "values")
		scanner.tick()
		expect(events).toEqual(ids)
		events.length = 0
		scanner.tick()
		expect(events).toEqual([])
		expect(scans.mock.calls.length).toBeLessThanOrEqual(4)
	} finally {
		await service.stop()
	}
})

it("drops the cached views of pruned Identify jobs", async () => {
	const { service, scanner, restore } = setup()
	await service.start()
	try {
		// Seed the terminal records directly to avoid opening 501 engines.
		for (let i = 0; i < 501; i++) {
			const { record } = await restore(String(i))
			record.spec = { ...record.spec, kind: "identify" }
		}
		scanner.tick()
		expect(scanner.resumeViews.size).toBe(501)
		scanner.pruneIdentifyJobs()
		expect(scanner.resumeViews.size).toBe(IDENTIFY_KEEP_JOBS)
		expect([...scanner.resumeViews.keys()]).toEqual([...scanner.drivers.keys()])
	} finally {
		await service.stop()
	}
})

it("sees a trial start between two drivers, then audio hang and each idle delay", async () => {
	const { service, scanner, restore, advance } = setup()
	let audio = true
	scanner.deps.operatorActivity = {
		current: () => ({ audio, recording: false }),
		onChange: () => () => {},
	}
	await service.start()
	try {
		const first = await restore("first")
		const second = await restore("second", 2000)
		const job = await service.identify({
			sourceId: "rtl",
			target: { frequencyHz: CENTRE + 100_000 },
		})
		const runner = scanner.drivers.get(job.id) as IdentifyRunner
		let active = false
		vi.spyOn(runner, "hasActiveTrials").mockImplementation(() => active)
		for (const driver of [first, second]) {
			driver.record.state = "paused"
			driver.record.reason = "preempted-operator"
			vi.spyOn(driver, "tick").mockImplementation(() => {})
		}
		vi.mocked(first.tick).mockImplementationOnce(() => {
			active = true
		})
		const events: string[] = []
		service.on("job", (dto: ScanJob) => {
			if (dto.id !== job.id)
				events.push(`${dto.id} ${dto.resumeHeldBy ?? dto.resumeAt}`)
		})
		scanner.tick()
		expect(events).toEqual(["first audio", "second identify"])
		active = false
		audio = false
		scanner.tick()
		expect(events.slice(2)).toEqual(["second audio"])
		const at = advance(3000)
		scanner.tick()
		expect(events.slice(3)).toEqual([
			`first ${new Date(at + 1000).toISOString()}`,
			`second ${new Date(at + 2000).toISOString()}`,
		])
	} finally {
		await service.stop()
	}
})
