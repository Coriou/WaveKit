import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { JobRunner } from "../../../../src/core/scanner/job-runner.js"
import {
	type PersistedJob,
	ScannerPersistence,
} from "../../../../src/core/scanner/store/persistence.js"
import { SCANNER_STATE_FILE_VERSION } from "../../../../src/core/state-backup.js"
import { WaveKitError } from "../../../../src/utils/errors.js"
import { serviceHarness, settled } from "../../../mocks/scanner/service-fakes.js"

const now = () => Date.UTC(2026, 11, 1)
const job = {
	sourceId: "rtl",
	mode: "in-window" as const,
	ranges: [{ startHz: 446_000_000, endHz: 446_300_000 }],
}

async function savedJobs(pending: boolean, passive = false) {
	const { service, dir } = serviceHarness({
		now,
		patch: s => {
			s.passive.enabled = passive
		},
	})
	const at = new Date(now()).toISOString()
	const running: PersistedJob = {
		id: "running",
		rawSpec: job,
		spec: service.preview(job).spec,
		state: "running",
		createdAt: at,
		updatedAt: at,
	}
	const jobs = [running]
	if (pending) {
		const sweep = { ...job, mode: "sweep" as const }
		jobs.push({
			...running,
			id: "sweep",
			rawSpec: sweep,
			spec: service.preview(sweep).spec,
			lease: {
				sourceId: job.sourceId,
				jobId: "sweep",
				acquiredAt: now(),
				snapshot: { frequency: 446_100_000 },
				changedFields: ["frequency"],
			},
		})
	}
	// This last job requests no save of its own.
	jobs.push({ ...running, id: "paused", state: "paused", reason: "operator" })
	await writeFile(
		join(dir, "jobs.json"),
		JSON.stringify({ version: SCANNER_STATE_FILE_VERSION, jobs }),
	)
	return { service, jobs, dir }
}

describe("scanner job storage", () => {
	it.each([false, true])(
		"writes only one complete boot snapshot (pending lease: %s)",
		async pending => {
			const { service, jobs } = await savedJobs(pending)
			const writes = vi.spyOn(ScannerPersistence.prototype, "writeJobs")
			try {
				await service.start()
				expect(service.getJob("paused")?.reason).toBe("operator")
				expect(service.getJob("running")?.reason).toBe("core-restart")
				// Every queued snapshot can become the last durable file before a crash.
				expect(writes.mock.calls.map(([rows]) => rows.map(r => r.id))).toEqual([
					jobs.map(j => j.id),
				])
				if (pending) {
					const [rows, leases] = writes.mock.calls[0]!
					expect(rows[1]?.lease).toEqual(jobs[1]?.lease)
					expect(leases).toEqual([])
				}
			} finally {
				writes.mockRestore()
				await service.stop()
			}
		},
	)

	it.each([false, true])(
		"starts with a complete save still pending (passive: %s)",
		async passive => {
			const { service, jobs } = await savedJobs(false, passive)
			const gate = Promise.withResolvers<void>()
			const writes = vi
				.spyOn(ScannerPersistence.prototype, "writeJobs")
				.mockReturnValueOnce(gate.promise)
			try {
				await service.start()
				expect(writes.mock.calls[0]?.[0].map(row => row.id)).toEqual(
					jobs.map(j => j.id),
				)
				if (passive) {
					await settled(service)
					expect(service.getJob("passive-rtl")?.state).toBe("running")
				}
			} finally {
				gate.resolve()
				writes.mockRestore()
				await service.stop()
			}
		},
	)

	it("waits for the boot save when stopped immediately after start", async () => {
		const { service } = await savedJobs(false)
		const gate = Promise.withResolvers<void>()
		// Hold only this promise, outside the persistence queue. Later writes cannot
		// accidentally make the shutdown test pass by waiting on the same queue.
		const writes = vi
			.spyOn(ScannerPersistence.prototype, "writeJobs")
			.mockReturnValueOnce(gate.promise)
		const idle = vi.spyOn(JobRunner.prototype, "idle")
		const stopSpectrum = vi.spyOn(service.spectrum, "stop")
		try {
			await service.start()
			idle.mockClear()
			const stopped = vi.fn()
			const stopping = service.stop().then(stopped)
			try {
				// Cleanup awaits driver idle and background work together before spectrum stop.
				await vi.waitFor(() => expect(idle).toHaveBeenCalled())
				expect(stopped).not.toHaveBeenCalled()
				expect(stopSpectrum).not.toHaveBeenCalled()
				expect(writes).toHaveBeenCalledOnce()
			} finally {
				gate.resolve()
				await stopping
			}
			expect(stopped).toHaveBeenCalledOnce()
			expect(stopSpectrum).toHaveBeenCalledOnce()
			expect(writes).toHaveBeenCalledTimes(2)
		} finally {
			writes.mockRestore()
			idle.mockRestore()
			stopSpectrum.mockRestore()
		}
	})

	it("retains the remaining jobs and lease when registration throws midway", async () => {
		const { service, jobs, dir } = await savedJobs(true)
		const scanner = service as unknown as {
			createDriver(record: { id: string }): unknown
		}
		const create = scanner.createDriver.bind(service)
		scanner.createDriver = record => {
			if (record.id === "sweep")
				throw new WaveKitError("registration interrupted", "TEST_FAILURE")
			return create(record)
		}
		const writes = vi.spyOn(ScannerPersistence.prototype, "writeJobs")
		try {
			await expect(service.start()).rejects.toThrow("registration interrupted")
			expect(writes).not.toHaveBeenCalled()
			await expect(service.stop()).rejects.toMatchObject({
				code: "SCANNER_COMPONENT_CLEANUP_FAILED",
			})
			expect(writes).toHaveBeenCalledOnce()
			const file = await readFile(join(dir, "jobs.json"), "utf8")
			expect(JSON.parse(file)).toEqual({
				version: SCANNER_STATE_FILE_VERSION,
				jobs,
			})
		} finally {
			writes.mockRestore()
		}
	})

	it.each(["unreadable", "collision"])(
		"leaves %s jobs intact across shutdown and restart, with passive scanning",
		async fault => {
			const first = serviceHarness({ now })
			const { dir } = first
			const file = join(dir, "jobs.json")
			const aside = `${file}.invalid-${now()}`
			if (fault === "unreadable") {
				await mkdir(file)
				await writeFile(join(file, "original"), "unchanged")
			} else {
				await writeFile(file, "{")
				await writeFile(aside, "previous")
			}
			for (let boot = 0; boot < 2; boot++) {
				const h = boot === 0 ? first : serviceHarness({ dir, now })
				try {
					await h.service.start()
					await settled(h.service)
					expect(h.service.getJob("passive-rtl")?.state).toBe("running")
					await expect(h.service.createJob(job)).rejects.toMatchObject({
						statusCode: 503,
						code: "SCANNER_STATE_UNAVAILABLE",
					})
					await expect(
						h.service.createJob({
							sourceId: "rtl",
							mode: "sweep",
							ranges: [{ startHz: 450_000_000, endHz: 450_200_000 }],
							takeover: true,
						}),
					).rejects.toMatchObject({ statusCode: 503 })
					expect(h.tuner.sent).toEqual([])
				} finally {
					await h.service.stop()
				}
				if (fault === "unreadable") {
					expect(await readFile(join(file, "original"), "utf8")).toBe("unchanged")
				} else {
					expect(await readFile(file, "utf8")).toBe("{")
					expect(await readFile(aside, "utf8")).toBe("previous")
				}
			}
		},
	)

	it("preserves malformed contents and allows new jobs after rescue", async () => {
		const h = serviceHarness({ now })
		const file = join(h.dir, "jobs.json")
		await writeFile(file, "{")
		try {
			await h.service.start()
			await settled(h.service)
			const created = await h.service.createJob(job)
			expect(await readFile(file, "utf8")).toContain(created.id)
		} finally {
			await h.service.stop()
		}
		expect(await readFile(`${file}.invalid-${now()}`, "utf8")).toBe("{")
	})
})
