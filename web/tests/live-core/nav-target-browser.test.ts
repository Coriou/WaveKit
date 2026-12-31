/**
 * Target mode end to end (`--scenario=… --target=<core URL>`, ui-check.ts and nav-scenarios.ts) against the web
 * app's mock core started here on an ephemeral loopback port, standing in for a core the run does not own: the
 * harness's own HTTP (a recording shim around fetch) holds GETs only, while every write the core receives is one
 * the page sent from a UI gesture and counted in the report. external-retune-mid-drag is skipped, retune-100
 * retunes by clicks, and the run ends on the tuning it found.
 *
 * Opt-in like the browser smoke: WAVEKIT_BROWSER_SMOKE=1 and a Chrome or Chromium.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildMockServer, type MockServer } from "../../mock/server.ts"
import { chromiumPath } from "./browser.ts"
import { LOOPBACK } from "./harness.ts"
import {
	writeKey,
	type ScenarioReport,
	type TuningRestore,
} from "./nav-scenarios.ts"
import { ABORT_RESTORE_MS, AbortHooks, parseOptions, run } from "./ui-check.ts"

const enabled =
	process.env["WAVEKIT_BROWSER_SMOKE"] === "1" && chromiumPath() !== null

describe.skipIf(!enabled)(
	"ui-check target mode on a core it does not own",
	() => {
		let server: MockServer
		let target = ""
		/** Every write the core received (by writeKey: classifyWrite's label, else `METHOD /path`), whoever sent it. */
		const coreWrites: string[] = []
		/** Every request the harness sent through fetch (`METHOD url`). */
		const harnessCalls: string[] = []
		const realFetch = globalThis.fetch
		const liveBefore = process.env["WAVEKIT_UI_CHECK_LIVE"]

		beforeAll(async () => {
			server = await buildMockServer({ host: LOOPBACK, port: 0, audioPort: 0 })
			server.app.addHook("preHandler", async request => {
				const method = request.method.toUpperCase()
				if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS")
					coreWrites.push(
						writeKey(
							method,
							request.url,
							request.body === undefined ? null : JSON.stringify(request.body),
						),
					)
			})
			const { port } = await server.listen()
			target = `http://${LOOPBACK}:${port}`
			globalThis.fetch = ((
				input: string | URL | Request,
				init?: RequestInit,
			) => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url
				const method =
					init?.method ?? (input instanceof Request ? input.method : "GET")
				harnessCalls.push(`${method.toUpperCase()} ${url}`)
				return realFetch(input, init)
			}) as typeof fetch
			process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		})

		afterAll(async () => {
			globalThis.fetch = realFetch
			if (liveBefore === undefined) delete process.env["WAVEKIT_UI_CHECK_LIVE"]
			else process.env["WAVEKIT_UI_CHECK_LIVE"] = liveBefore
			await server.close()
			server.audio.closeAllConnections()
			await new Promise<void>(resolve => server.audio.close(() => resolve()))
		})

		it("sends no write of its own, counts the page's, skips the scenario that needs one and restores the tuning", async () => {
			const start = (
				(await (await realFetch(`${target}/api/tuner`)).json()) as {
					frequency: number
				}[]
			)[0]?.frequency
			const { report } = await run(
				parseOptions([
					"--scenario=retune-100,external-retune-mid-drag,click-near-edge",
					`--target=${target}`,
					"--retune-count=5",
					"--gpu=on",
				]),
			)
			const scenarios = report["scenarios"] as ScenarioReport | undefined
			expect(scenarios?.target).toBe("core")
			// the page's /ws sockets went through the message filter (and it blocked none: blockedWrites below)
			expect(
				(report["target"] as { routedSockets?: number }).routedSockets,
			).toBeGreaterThan(0)
			const byName = new Map(scenarios?.results.map(r => [r.scenario, r]))
			// the harness's own HTTP: reads only
			expect(harnessCalls.length).toBeGreaterThan(0)
			expect(harnessCalls.filter(c => !c.startsWith("GET "))).toEqual([])
			// skipped, not run
			expect(byName.get("external-retune-mid-drag")).toMatchObject({
				ok: true,
				skipped: "unsupported in target mode",
				metrics: null,
			})
			// retune-100: five clicks, five centre retunes the page sent
			const retunes = byName.get("retune-100")
			expect(retunes?.error ?? null).toBeNull()
			expect(retunes?.ok).toBe(true)
			expect(Number(retunes?.metrics?.["retunesSent"])).toBe(5)
			expect(retunes?.metrics?.["gestureRetunes"]).toBe(5)
			expect(retunes?.metrics?.["tuneToFrameMsP50"]).not.toBeNull()
			expect(retunes?.metrics?.["gestureToFrameMsP50"]).not.toBeNull()
			// no frame log on a core: no row is known wrong
			expect(retunes?.metrics?.["wrongRowsCommanded"]).toBeNull()
			// keyed by classifyWrite's label: five distinct centre retunes
			expect(
				Object.entries(retunes?.pageWrites ?? {})
					.filter(([k]) => k.startsWith("retune:"))
					.reduce((n, [, v]) => n + v, 0),
			).toBeGreaterThanOrEqual(5)
			// the page sent nothing the guard had to block, and only the two tune commands
			for (const r of scenarios?.results ?? [])
				expect(r.blockedWrites).toEqual([])
			expect(scenarios?.restore?.blockedWrites).toEqual([])
			for (const r of scenarios?.results ?? [])
				for (const key of Object.keys(r.pageWrites))
					expect(key).toMatch(/^(retune|offset):-?\d+$/)
			expect(byName.get("click-near-edge")?.ok).toBe(true)
			// every write the core received is one the page sent (counted per scenario and in the restore)
			const pageWrites: Record<string, number> = {}
			for (const counts of [
				...(scenarios?.results ?? []).map(r => r.pageWrites),
				scenarios?.restore?.pageWrites ?? {},
			])
				for (const [key, n] of Object.entries(counts))
					pageWrites[key] = (pageWrites[key] ?? 0) + n
			const received: Record<string, number> = {}
			for (const key of coreWrites) received[key] = (received[key] ?? 0) + 1
			expect(coreWrites.length).toBeGreaterThan(0)
			expect(received).toEqual(pageWrites)
			// it ends on the tuning it found, typed back in the tuner island, live audio as it was
			expect(scenarios?.restore?.ok).toBe(true)
			expect(scenarios?.restore?.via).toBe("end")
			expect(scenarios?.restore?.liveAudioMismatch).toEqual([])
			expect(scenarios?.restore?.liveAudioStart).toMatchObject({
				modulation: expect.any(String),
			})
			const end = (
				(await (await realFetch(`${target}/api/tuner`)).json()) as {
					frequency: number
				}[]
			)[0]?.frequency
			expect(end).toBe(start)
		}, 300_000)

		it("an abort mid-run stops the clicks and types the start tuning back before it ends", async () => {
			const tuner = async () =>
				(
					(await (await realFetch(`${target}/api/tuner`)).json()) as {
						frequency: number
					}[]
				)[0]?.frequency
			const start = await tuner()
			const aborts = new AbortHooks()
			const running = run(
				parseOptions([
					"--scenario=retune-100",
					`--target=${target}`,
					"--retune-count=40",
					"--gpu=on",
				]),
				undefined,
				aborts,
			)
			let restoreMs = 0
			let aborted: Awaited<ReturnType<AbortHooks["run"]>> | null = null
			let outcome: Awaited<typeof running> | Error
			try {
				// the restore hook is there once the start tuning is read; then let the clicks move the centre
				const began = Date.now()
				while (aborts.size === 0 && Date.now() - began < 120_000)
					await new Promise(resolve => setTimeout(resolve, 100))
				expect(aborts.size).toBe(1)
				const moved = Date.now()
				while ((await tuner()) === start && Date.now() - moved < 60_000)
					await new Promise(resolve => setTimeout(resolve, 200))
				expect(await tuner()).not.toBe(start)
				// what giveUp does on a signal or the deadline (bounded there by ABORT_RESTORE_MS)
				const abortedAt = Date.now()
				aborted = await aborts.run(60_000)
				restoreMs = Date.now() - abortedAt
				process.stderr.write(`abort restore took ${restoreMs} ms\n`)
			} finally {
				// the run always ends (its finally removes its scratch directory), whatever failed above
				if (aborted === null && aborts.size > 0) await aborts.run(60_000)
				outcome = await running.catch((error: unknown) =>
					error instanceof Error ? error : new Error(String(error)),
				)
			}
			expect(aborted?.timedOut).toBe(false)
			// inside the bound giveUp holds the exit for
			expect(restoreMs).toBeLessThan(ABORT_RESTORE_MS)
			const restore = aborted?.results[0] as TuningRestore | null
			expect(restore?.via).toBe("abort")
			expect(restore?.error ?? null).toBeNull()
			expect(restore?.ok).toBe(true)
			expect(await tuner()).toBe(start)
			if (outcome instanceof Error) throw outcome
			const scenarios = outcome.report["scenarios"] as
				| ScenarioReport
				| undefined
			const retunes = scenarios?.results.find(r => r.scenario === "retune-100")
			// cut short: fewer than the 40 clicks asked, and the run says why
			expect(retunes?.ok).toBe(false)
			expect(retunes?.error).toMatch(/aborted/)
			expect(scenarios?.restore?.via).toBe("abort")
			expect(await tuner()).toBe(start)
		}, 300_000)
	},
)
