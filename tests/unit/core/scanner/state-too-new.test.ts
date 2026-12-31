import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { startupStateIssue } from "../../../../src/core/scanner/store/persistence.js"
import {
	CURRENT_SCANNER_STATE_FORMAT as current,
	STATE_FORMAT_FILE,
} from "../../../../src/core/state-backup.js"
import {
	feedTone,
	serviceHarness,
	tick,
} from "../../../mocks/scanner/service-fakes.js"
import { makeTmpDir } from "../../../helpers/tmp-dir.js"

describe("scanner state compatibility", () => {
	it.each([current.revision, current.revision - 1])(
		"keeps compatible revision %i writable through a restart",
		async revision => {
			const root = makeTmpDir("wk-compatible-")
			await writeFile(
				join(root, STATE_FORMAT_FILE),
				JSON.stringify({ ...current, revision }),
			)
			await writeFile(join(root, "jobs.json"), '{"version":1,"jobs":[]}')
			const { service } = serviceHarness({ dir: root })
			await service.start()
			try {
				expect(service.status().stateIssue).toBeUndefined()
				await service.patchSettings({ cpuBudgetCores: 1.25 })
			} finally {
				await service.stop()
			}
			expect(
				JSON.parse(await readFile(join(root, STATE_FORMAT_FILE), "utf8")),
			).toEqual(current)
			const again = serviceHarness({ dir: root }).service
			await again.start()
			expect(again.settings().cpuBudgetCores).toBe(1.25)
			await again.stop()
		},
		20000,
	)

	it("serves a real discovery after only the revision changes", async () => {
		const first = serviceHarness()
		await first.service.start()
		feedTone(first.fanout, 2, 93_750)
		feedTone(first.fanout, 1, 0, 0, 12)
		await tick(1500)
		await first.service.stop()
		const ids = first.service.listDiscoveries({}).items.map(d => d.id)
		expect(ids.length).toBeGreaterThan(0)
		await writeFile(
			join(first.dir, STATE_FORMAT_FILE),
			JSON.stringify({ ...current, revision: current.revision + 1 }),
		)
		const trial = {
			protocol: "nfm",
			decoder: "analog-demod",
			attempts: 2,
			decoded: 1,
			consecutiveFailures: 0,
			lastOutcome: "decoded",
			lastAt: 123,
		}
		const trials = join(first.dir, "trial-memory.json")
		const text = JSON.stringify({
			version: 1,
			discoveries: { [ids[0]!]: [trial] },
		})
		await writeFile(trials, text)
		const next = serviceHarness({ dir: first.dir }).service
		await next.start()
		try {
			expect(next.status().stateIssue).toBe("state-too-new")
			expect(next.listDiscoveries({}).items.map(d => d.id)).toEqual(ids)
			expect(next.trialMemoryOf(ids[0]!)).toEqual([trial])
		} finally {
			await next.stop()
		}
		expect(await readFile(trials, "utf8")).toBe(text)
	}, 20000)

	it.each(["fileVersion", "heldJournalFormat", "revision"] as const)(
		"checks %s independently of older fields",
		async field => {
			const root = makeTmpDir("wk-format-")
			await writeFile(
				join(root, STATE_FORMAT_FILE),
				JSON.stringify({
					fileVersion: 0,
					heldJournalFormat: 0,
					revision: 0,
					[field]: current[field] + 1,
				}),
			)
			expect(await startupStateIssue(root)).toBe("state-too-new")
		},
	)

	it.each([
		"discoveries",
		"jobs",
		"settings",
		"consolidation-plan",
		"trial-memory",
	])("detects a newer %s.json with a current marker", async name => {
		const root = makeTmpDir("wk-format-")
		await writeFile(join(root, STATE_FORMAT_FILE), JSON.stringify(current))
		await writeFile(
			join(root, name + ".json"),
			JSON.stringify({
				version: current.fileVersion + 1,
				data: "x".repeat(8192),
			}),
		)
		expect(await startupStateIssue(root)).toBe("state-too-new")
	})

	it("checks the top-level version even if a future writer changes key order", async () => {
		const dir = makeTmpDir("wk-format-")
		const file = join(dir, "discoveries.json")
		for (const version of [1, 2]) {
			await writeFile(
				file,
				JSON.stringify({
					nested: { version: 3, data: "x".repeat(8192) },
					version,
				}),
			)
			expect(await startupStateIssue(dir)).toBe(
				version > current.fileVersion ? "state-too-new" : undefined,
			)
		}
	})

	it("checks the parsed version of short files even when a current version comes first", async () => {
		const dir = makeTmpDir("scanner-version-")
		const path = join(dir, "jobs.json")
		const text = '{"version":1,"jobs":[],"version":2}'
		await writeFile(path, text)
		expect(await startupStateIssue(dir)).toBe("state-too-new")
		const { service } = serviceHarness({ dir })
		await service.start()
		try {
			expect(service.status().stateIssue).toBe("state-too-new")
		} finally {
			await service.stop()
		}
		expect(await readFile(path, "utf8")).toBe(text)
	})
	it("leaves fresh, current, older and malformed formats on the ordinary path", async () => {
		const root = makeTmpDir("wk-format-")
		expect(await startupStateIssue(root)).toBeUndefined()
		for (const text of [
			JSON.stringify(current),
			JSON.stringify({ ...current, revision: 0 }),
			"{",
			'{"revision":"9"}',
		]) {
			await writeFile(join(root, STATE_FORMAT_FILE), text)
			expect(await startupStateIssue(root)).toBeUndefined()
		}
	})
})
