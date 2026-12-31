// Test-only preload for nav-target-signal-browser.test.ts (loaded through NODE_OPTIONS=--import, never by the
// harness itself). In the ui-check run process alone (not the scripts/ui-check.mjs wrapper), once the core's
// tuner has moved off the frequency it first read, it crashes the process from outside the run's own try:
// WAVEKIT_TEST_CRASH=exception throws from a timer, =rejection leaves a rejected promise unhandled.
// WAVEKIT_TEST_CRASH_TARGET is the test's own mock core on 127.0.0.1 (a GET of /api/tuner, nothing else).
const target = process.env["WAVEKIT_TEST_CRASH_TARGET"]
const mode = process.env["WAVEKIT_TEST_CRASH"]
if (
	target !== undefined &&
	mode !== undefined &&
	new URL(target).hostname === "127.0.0.1" &&
	process.argv.some(arg => arg.endsWith("ui-check.ts"))
) {
	let start = null
	const tick = async () => {
		try {
			const rows = await (await fetch(`${target}/api/tuner`)).json()
			const now = rows[0]?.frequency
			if (start === null) start = now
			else if (now !== start) {
				if (mode === "rejection")
					void Promise.reject(new Error("injected rejection"))
				else
					setTimeout(() => {
						throw new Error("injected exception")
					}, 0)
				return
			}
		} catch {
			// the core not up yet: try again
		}
		setTimeout(() => void tick(), 200).unref()
	}
	void tick()
}
