/**
 * Target mode ended from outside: `node scripts/ui-check.mjs --scenario=retune-100 --target=<core URL>` runs
 * against the web app's mock core started here on an ephemeral loopback port, and mid-run (once the clicks moved
 * the centre) the test ends it: SIGINT to the command's whole process group (a terminal Ctrl-C: the wrapper runs
 * the run in its own group, so only the wrapper's forward reaches it), SIGTERM to the command's own process, a
 * crash inside the run (crash-preload.mjs: an uncaught exception, an unhandled rejection), or SIGKILL of the
 * wrapper (the run notices its IPC channel close). Nothing but giveUp may end the run: it reports the restore,
 * and the core is back on the start tuning.
 *
 * Opt-in like the browser smoke: WAVEKIT_BROWSER_SMOKE=1 and a Chrome or Chromium.
 */
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildMockServer, type MockServer } from "../../mock/server.ts"
import { chromiumPath } from "./browser.ts"
import { LOOPBACK } from "./harness.ts"

const enabled =
	process.env["WAVEKIT_BROWSER_SMOKE"] === "1" && chromiumPath() !== null
const repository = fileURLToPath(new URL("../../../", import.meta.url))
const preload = fileURLToPath(new URL("./crash-preload.mjs", import.meta.url))

type Ending =
	| { kind: "group-sigint" }
	| { kind: "sigterm" }
	| { kind: "crash"; mode: "exception" | "rejection" }
	| { kind: "wrapper-killed" }

interface Report {
	healthy: boolean
	cannotRun: string
	restoreOnAbort?: {
		via: string
		ok: boolean
		error: string | null
		blockedWrites: unknown[]
		receiverMismatch: unknown[]
	}[]
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

describe.skipIf(!enabled)("ui-check target mode ended from outside", () => {
	let server: MockServer
	let target = ""
	/** The child's TMPDIR (its scratch directory and the browser's profile): removed here, an abort skips the run's own cleanup. */
	let scratch = ""

	beforeAll(async () => {
		server = await buildMockServer({ host: LOOPBACK, port: 0, audioPort: 0 })
		const { port } = await server.listen()
		target = `http://${LOOPBACK}:${port}`
		scratch = await mkdtemp(join(tmpdir(), "wavekit-ui-check-signal-"))
	})

	afterAll(async () => {
		await server.close()
		server.audio.closeAllConnections()
		await new Promise<void>(resolve => server.audio.close(() => resolve()))
		if (scratch) await rm(scratch, { recursive: true, force: true })
	})

	const tuner = async () =>
		(
			(await (await fetch(`${target}/api/tuner`)).json()) as {
				frequency: number
			}[]
		)[0]?.frequency

	const ended = async (ending: Ending): Promise<Report> => {
		const start = await tuner()
		expect(typeof start).toBe("number")
		const env: NodeJS.ProcessEnv = {
			...process.env,
			WAVEKIT_UI_CHECK_LIVE: "1",
			TMPDIR: scratch,
		}
		if (ending.kind === "crash") {
			env["NODE_OPTIONS"] =
				`${process.env["NODE_OPTIONS"] ?? ""} --import=${preload}`.trim()
			env["WAVEKIT_TEST_CRASH"] = ending.mode
			env["WAVEKIT_TEST_CRASH_TARGET"] = target
		}
		const child = spawn(
			process.execPath,
			[
				join(repository, "scripts", "ui-check.mjs"),
				"--scenario=retune-100",
				`--target=${target}`,
				"--retune-count=40",
				"--gpu=on",
			],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env,
				// its own group: the group signal below reaches this command and nothing of the test's
				detached: true,
			},
		)
		let stdout = ""
		let stderr = ""
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
		// the run's own stdout closes when the run (the wrapper's child, which holds it too) has exited
		const closed = new Promise<void>(resolve =>
			child.stdout.once("close", () => resolve()),
		)
		const exited = new Promise<{
			code: number | null
			signal: NodeJS.Signals | null
		}>(resolve =>
			child.once("exit", (code, sig) => resolve({ code, signal: sig })),
		)
		let done: { code: number | null; signal: NodeJS.Signals | null } | null =
			null
		void exited.then(result => (done = result))
		const runPid = () => {
			const m = /ui-check: run pid (\d+)/.exec(stderr)
			return m ? Number(m[1]) : null
		}
		try {
			// the clicks have moved the centre: the start tuning is read and the restore hook is in place
			const began = Date.now()
			while (
				done === null &&
				(await tuner()) === start &&
				Date.now() - began < 180_000
			)
				await new Promise(resolve => setTimeout(resolve, 200))
			if (ending.kind === "crash") {
				// the preload crashes the run once it sees the move: the run ends on its own
			} else {
				expect(done, `ended before the clicks: ${stdout}\n${stderr}`).toBeNull()
				expect(await tuner()).not.toBe(start)
				if (child.pid === undefined) throw new Error("no child pid")
				if (ending.kind === "group-sigint") process.kill(-child.pid, "SIGINT")
				else if (ending.kind === "sigterm") process.kill(child.pid, "SIGTERM")
				else process.kill(child.pid, "SIGKILL")
			}
			const result = await Promise.race([
				Promise.all([exited, closed]).then(([r]) => r),
				new Promise<null>(resolve => setTimeout(() => resolve(null), 90_000)),
			])
			expect(result, `no end after ${ending.kind}: ${stderr}`).not.toBeNull()
			expect(result).toEqual(
				ending.kind === "wrapper-killed"
					? { code: null, signal: "SIGKILL" }
					: { code: 2, signal: null },
			)
		} finally {
			// only what this test spawned, by its pid: the wrapper, and the run's own group (it is detached)
			if (done === null && child.exitCode === null && child.pid !== undefined)
				process.kill(child.pid, "SIGKILL")
			const pid = runPid()
			if (pid !== null && alive(pid)) process.kill(-pid, "SIGKILL")
		}
		const report = JSON.parse(stdout) as Report
		expect(report.healthy).toBe(false)
		expect(stdout).toContain('"restoreOnAbort": [')
		expect(report.restoreOnAbort).toHaveLength(1)
		expect(report.restoreOnAbort?.[0]).toMatchObject({
			via: "abort",
			ok: true,
			error: null,
			blockedWrites: [],
			receiverMismatch: [],
		})
		expect(await tuner()).toBe(start)
		return report
	}

	it("Ctrl-C to the command's process group: the wrapper forwards it, exit 2, the start tuning back", async () => {
		const report = await ended({ kind: "group-sigint" })
		expect(report.cannotRun).toBe("Interrupted")
	}, 300_000)

	it("SIGTERM to the command's own process: the same", async () => {
		const report = await ended({ kind: "sigterm" })
		expect(report.cannotRun).toBe("Terminated")
	}, 300_000)

	it("an uncaught exception inside the run: the same restore, exit 2, a crash reason", async () => {
		const report = await ended({ kind: "crash", mode: "exception" })
		expect(report.cannotRun).toBe(
			"Crashed (uncaught exception): injected exception",
		)
	}, 300_000)

	it("the wrapper killed: the run sees its channel close and restores on its own", async () => {
		const report = await ended({ kind: "wrapper-killed" })
		expect(report.cannotRun).toBe("The scripts/ui-check.mjs wrapper went away")
	}, 300_000)
})
