#!/usr/bin/env node
import { spawn } from "node:child_process"
import { startUsbOwner } from "../packages/sdr-host/src/supervisor/usb-owner.ts"
import { listUsbDevices } from "../packages/sdr-host/src/utils/usb-inventory.ts"
import { listener, settings } from "./usb-receiver.mjs"

if (process.argv.includes("--help")) {
	process.stdout.write(`Wait for a USB RTL-SDR and serve it on 127.0.0.1:1234.
Environment overrides:
  RTL_TCP_PORT         default 1234 (also update your source config)
  RTL_TCP_SAMPLE_RATE  default 2048000 (also update source caps)
  RTL_TCP_FREQUENCY    default 446524920 Hz
  RTL_TCP_GAIN         default 0 (automatic); manual gain in dB
  RTL_TCP_PPM          default 0
  RTL_TCP_DEVICE       index or serial passed directly to rtl_tcp
  RTL_TCP_BIN          default rtl_tcp (path to the executable)
Run pnpm start:rtl in another terminal. Ctrl-C stops rtl_tcp.\n`)
	process.exit(0)
}

const managed = process.argv.includes("--usb") && process.send !== undefined
const explicitDevice = Boolean(process.env.RTL_TCP_DEVICE?.trim())
const options = settings()
const port = options.RTL_TCP_PORT
const args = [
	"-a",
	"127.0.0.1",
	"-p",
	String(port),
	"-s",
	String(options.RTL_TCP_SAMPLE_RATE),
	"-f",
	String(options.RTL_TCP_FREQUENCY),
	"-g",
	String(options.RTL_TCP_GAIN),
	"-P",
	String(options.RTL_TCP_PPM),
	"-d",
	process.env.RTL_TCP_DEVICE || "0",
]
const command = managed ? "make usb" : "make rtl-serve"
const messages = {
	absent: "Waiting for the receiver. Plug in your USB RTL-SDR.",
	ambiguous:
		"Several receivers found. Unplug the others or set RTL_TCP_DEVICE and restart.",
	unknown: `Cannot check USB. Check ${process.platform === "darwin" ? "ioreg" : "lsusb"}. Will try again.`,
	running: `rtl_tcp is running on 127.0.0.1:${port}.${managed ? "" : " Run pnpm start:rtl in another terminal."}`,
	stuck: "rtl_tcp did not stop. Check the process before restarting.",
}

let previous
function say(message) {
	if (message && message !== previous)
		process.stdout.write(`[wavekit] ${message}\n`)
	previous = message
}

function conflict(afterExit = false) {
	try {
		const other = listener(port)
		if (other)
			return {
				reason: `Port ${port} is in use by ${other}. Stop it or set RTL_TCP_PORT to a free port and restart.`,
			}
	} catch (error) {
		if (!afterExit)
			return { reason: error.message, retry: error.cause?.code !== "ENOENT" }
	}
}

// Use the bounded tail only after exit or a confirmed startup timeout.
function explain(text, error, timedOut) {
	const again = `run ${command} again.`
	if (error?.code === "ENOENT")
		return {
			reason: `Cannot find rtl_tcp. Install it or set RTL_TCP_BIN and ${again}`,
		}
	if (
		/(?:device|resource) busy|LIBUSB_ERROR_BUSY|usb_\w+ error -6\b|kernel driver is active|claimed by/i.test(
			text,
		)
	)
		return {
			busy: true,
			reason: "Another program or driver is using the receiver. Release it.",
		}
	if (
		process.platform === "darwin" &&
		/usb_claim_interface error -3\b/i.test(text)
	)
		return {
			reason: `Close any other SDR app first, then check USB permissions and ${again}`,
		}
	if (
		["EACCES", "EPERM"].includes(error?.code) ||
		/permission denied|access denied|operation not permitted|LIBUSB_ERROR_ACCESS|usb_\w+ error -3\b/i.test(
			text,
		)
	)
		return {
			reason: `Access denied. Check USB and executable permissions and ${again}`,
		}
	for (const [pattern, setting] of [
		[/failed to set sample rate|invalid sample rate/i, "SAMPLE_RATE"],
		[/failed to set center freq/i, "FREQUENCY"],
		[/failed to (?:set|enable).*gain/i, "GAIN"],
		[/failed to set ppm/i, "PPM"],
	]) {
		if (pattern.test(text))
			return {
				reason: `rtl_tcp refused a setting. Check RTL_TCP_${setting} and ${again}`,
			}
	}
	const last = (
		error?.message ||
		text
			.trim()
			.split(/[\r\n]/)
			.at(-1)
	)
		.replace(/\p{Cc}/gu, " ")
		.slice(-160)
	const reason = timedOut
		? `rtl_tcp did not listen on port ${port} within 15 seconds.`
		: "rtl_tcp stopped unexpectedly."
	const detail = `${reason} ${last}`.trim()
	if (timedOut) return { reason: `${detail} Check RTL_TCP_BIN and ${again}` }
	return { reason: detail, unexpected: true }
}

function launch() {
	const problem = conflict()
	if (problem) return problem
	const child = spawn(process.env.RTL_TCP_BIN || "rtl_tcp", args, {
		stdio: ["ignore", "pipe", "pipe"],
	})
	const ready = Promise.withResolvers()
	let tail = ""
	let failure
	let timedOut = false
	let timer
	for (const stream of [child.stdout, child.stderr]) {
		stream.setEncoding("utf8")
		stream.on("data", chunk => {
			tail = (tail + chunk).slice(-4096)
		})
		stream.on("error", () => stream.destroy())
	}
	child.on("error", error => {
		failure = error
	})
	const deadline = performance.now() + 15000
	function check() {
		try {
			if (listener(port, child.pid)) return ready.resolve()
		} catch (error) {
			// A broken check proves nothing about the child. Keep ownership.
			say(`${error.message} Will check again.`)
			timer = setTimeout(check, 1000)
			return
		}
		if (performance.now() >= deadline) {
			timedOut = true
			child.kill("SIGKILL")
		} else timer = setTimeout(check, 250)
	}
	child.once("spawn", check)
	return {
		listening: ready.promise,
		signal(name) {
			clearTimeout(timer)
			child.kill(name)
		},
		exited: new Promise(resolve =>
			child.once("close", () => {
				clearTimeout(timer)
				const other = !child.killed || timedOut ? conflict(true) : undefined
				resolve(other ?? explain(tail, failure, timedOut))
			}),
		),
	}
}

// Report a surviving listener even if its dongle has since been unplugged.
if (!managed) {
	const problem = conflict()
	if (problem && !problem.retry) {
		say(problem.reason)
		process.exit(1)
	}
}
// In standalone mode rtl_tcp may know more IDs than our inventory. Other
// attachments can wake a blocked selection, but only recognized radios
// can establish removal: while a child runs the others stay as they were at
// launch. For an unlisted radio wait for rtl_tcp to exit.
let others = []
async function inventory() {
	if (managed || !explicitDevice) return listUsbDevices()
	const other = []
	const radios = await listUsbDevices(undefined, undefined, other)
	const { status } = owner.state
	if (status !== "starting" && status !== "running")
		others = [...other, "explicit"]
	return [...radios, ...others]
}
const owner = startUsbOwner({
	...(managed ? { pollMs: 2000 } : {}),
	explicitDevice,
	inventory,
	launch,
	onChange(state) {
		if (managed && process.connected) {
			process.send(
				{
					dongle:
						state.inventory === "unknown"
							? { probeFailed: true }
							: { probeFailed: false, present: state.inventory !== "absent" },
					rtlTcp: { running: state.status === "running" },
				},
				error => {
					if (error) shutdown()
				},
			)
		}
		if (state.status === "blocked") say(state.reason)
		else if (state.status === "restarting")
			say(
				state.inventory === "unknown"
					? messages.unknown
					: `${state.reason} Will retry after checking USB.`,
			)
		else if (state.status === "idle") say(messages[state.inventory])
		else if (state.status !== "starting") say(messages[state.status])
	},
})
function shutdown() {
	void owner.shutdown().then(stopped => {
		if (!stopped) process.exitCode = 1
		if (managed && process.connected) process.disconnect()
	})
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
	process.on(signal, shutdown)
process.stdout.on("error", shutdown)
if (managed) process.on("disconnect", shutdown)
