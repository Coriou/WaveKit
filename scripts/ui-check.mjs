#!/usr/bin/env node
// Looks at the web app the way a person would, for an agent: starts the dev server against an
// isolated fake core (or attaches to a preview, Main only), pairs a headless browser, loads a
// route and reports console errors, failed requests, the spectrum's health and whether the plot
// and waterfall are drawn and moving. See docs/AGENT-SETUP.md "Looking at the web app".
// `--scenario=<name>|all [--retune-ms=50,250,400]` runs the band navigation scenarios on the web
// app's mock core and reports their metrics (web/tests/live-core/nav-scenarios.ts, web/mock/README.md);
// `--scenario=<name> --target=<core URL>` runs them on a core it does not own, through UI gestures only
// (target mode: WAVEKIT_UI_CHECK_LIVE=1, no knobs, the harness sends no write of its own).
//
// The work is in web/tests/live-core/ui-check.ts (it shares the test suites' core harness and
// browser helpers); this file only runs it with Node's type stripping.
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const web = fileURLToPath(new URL("../web/", import.meta.url))
const entry = fileURLToPath(
	new URL("../web/tests/live-core/ui-check.ts", import.meta.url),
)
// The run gets its own process group (detached): a terminal Ctrl-C reaches this process's group alone, so it
// cannot kill the run's Vite, esbuild or browser before target mode types the start tuning back. This process
// forwards SIGINT, SIGTERM and SIGHUP to the run (its giveUp restores, reports and exits 2) and exits with the
// run's code. The IPC channel is the run's lifeline: if this process dies anyway (SIGKILL, a crash), the channel
// closes and the run ends on its own through the same restore (report `cannotRun`: "The scripts/ui-check.mjs
// wrapper went away"), still writing to this terminal; its pid is on stderr for a hand stop.
const child = spawn(
	process.execPath,
	[
		"--experimental-strip-types",
		"--no-warnings",
		entry,
		...process.argv.slice(2),
	],
	{ cwd: web, stdio: ["inherit", "inherit", "inherit", "ipc"], detached: true },
)
if (child.pid !== undefined)
	process.stderr.write(`ui-check: run pid ${child.pid} (own process group)\n`)
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
	process.on(signal, () => {
		if (child.exitCode === null && child.signalCode === null) child.kill(signal)
	})
// a crash here asks the run to end (it restores first) and waits for it, rather than leaving it alone
process.on("uncaughtException", () => {
	if (child.exitCode === null && child.signalCode === null)
		child.kill("SIGTERM")
	process.exitCode = 2
})
child.on("error", () => process.exit(2))
child.on("exit", code => process.exit(code ?? 2))
