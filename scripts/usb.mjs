#!/usr/bin/env node
import { spawn } from "node:child_process"
import { randomInt, randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as tcpServer } from "node:net"
import { text } from "node:stream/consumers"
import { setTimeout as delay } from "node:timers/promises"
import { listener, settings } from "./usb-receiver.mjs"

const host = "127.0.0.1"
const image = process.env.WAVEKIT_APP_IMAGE || "wavekit:local-core"
const say = line => process.stdout.write(`[wavekit] ${line}\n`)
const published = {
	WAVEKIT_API_PORT: [9000, "core API"],
	WAVEKIT_AUDIO_TCP_PORT: [8080, "raw audio"],
	WAVEKIT_TUNER_RELAY__PORT: [4713, "tuner relay"],
	WAVEKIT_LIVE_DEMOD__HTTP_PORT: [8081, "live audio"],
	WAVEKIT_DIGITAL_VOICE__HTTP_PORT: [8082, "digital voice"],
}
const sessionPort = () => randomInt(20000, 40001)
const roles = {
	...published,
	WAVEKIT_WEB_PORT: [5174, "web app"],
	RTL_TCP_PORT: [sessionPort(), "USB receiver"],
}
const options = settings(roles)
const stop = new AbortController()
const groups = new Set()
const fullId = /^[a-f0-9]{64}$/
let pendingLabel
let container
let facts
const status = createServer((request, response) => {
	if (request.method !== "GET" || request.url !== "/api/status")
		return response.writeHead(404).end()
	response.writeHead(200, { "Content-Type": "application/json" })
	response.end(JSON.stringify(facts ?? { rtlTcp: { running: false } }))
})

// Bind without connecting to a single-client receiver or somebody else's app.
async function reserve(number, probes) {
	for (const address of [host, "::1"]) {
		const probe = tcpServer(socket => socket.destroy())
		probe.listen(number, address)
		try {
			await once(probe, "listening")
			probes.push(probe)
		} catch (error) {
			if (error.code === "EADDRINUSE") return false
			if (
				address === "::1" &&
				["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes(error.code)
			)
				continue
			throw error
		}
	}
	return true
}

async function preflight() {
	if (!existsSync("packages/api-types/dist/index.js"))
		throw new TypeError(
			"Missing web dependency. Run pnpm --filter @wavekit/api-types build",
		)
	const probes = []
	const configured = new Map()
	try {
		for (const [name, [, role]] of Object.entries(roles)) {
			stop.signal.throwIfAborted()
			let retries =
				name === "RTL_TCP_PORT" && process.env.RTL_TCP_PORT === undefined
					? 15
					: 0
			while (!(await reserve(options[name], probes))) {
				if (retries-- > 0) {
					options[name] = sessionPort()
					continue
				}
				const number = options[name]
				if (configured.has(number))
					throw new TypeError(
						`Port ${number} is set for both ${configured.get(number)} and ${name}.`,
					)
				for (const held of probes.splice(0)) held.close()
				let owner
				try {
					owner = listener(number)
				} catch {
					/* The bind error still stands. */
				}
				throw new TypeError(
					`Port ${number} (${role}, ${name}) is in use by ${owner ?? "an unknown listener"} (EADDRINUSE). Stop the old session or set ${name} to a free port and restart. No services started.`,
				)
			}
			configured.set(options[name], name)
		}
		status.listen(0, host)
		await once(status, "listening")
	} finally {
		for (const probe of probes) probe.close()
	}
}

function fail(message) {
	if (stop.signal.aborted) return
	process.exitCode = 1
	say(message)
	stop.abort()
}
process.stdout.on("error", () => stop.abort())
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
	process.on(signal, () => stop.abort())

// Give run time to return the ID even on Ctrl-C. Only wait lives for the session.
async function docker(command, ...args) {
	const child = spawn("docker", [command, ...args], {
		detached: true,
		timeout: command === "wait" ? 0 : 20000,
		killSignal: "SIGKILL",
	})
	if (command === "wait" && child.pid) groups.add(child.pid)
	const [[code], output, error] = await Promise.all([
		once(child, "close"),
		text(child.stdout),
		text(child.stderr),
	])
	if (code === null)
		throw new TypeError(`docker ${command} timed out or was interrupted.`)
	if (code !== 0)
		throw new TypeError(error.trim() || `docker ${command} failed`)
	return output.trim()
}

async function startCore() {
	const gain = options.RTL_TCP_GAIN
	const cwd = process.cwd()
	const ports = Object.keys(published).flatMap(name => [
		`-p${host}:${options[name]}:${options[name]}`,
		`-e${name}=${options[name]}`,
	])
	// Same final-core image as wavekit-app, with a separate name and state.
	pendingLabel = `wavekit.usb.session=${randomUUID()}`
	const id = await docker(
		"run",
		`--label=${pendingLabel}`,
		"-d",
		"--rm",
		"--pull=never",
		"--name=wavekit-usb-app",
		"--stop-timeout=15",
		"--log-driver=local",
		"--add-host=host.docker.internal:host-gateway",
		`-v${cwd}/config:/app/config:ro`,
		`-v${cwd}/data/usb:/app/data`,
		`-v${cwd}/data/usb/decoded_calls:/app/decoded_calls`,
		...ports,
		"-eWAVEKIT_CONFIG=/app/config/docker-usb-bridge.yaml",
		"-eWAVEKIT_STATE_DIR=/app/data",
		`-eWAVEKIT_SOURCES_0_PORT=${options.RTL_TCP_PORT}`,
		`-eWAVEKIT_SOURCES_0_CAPS__SAMPLE_RATE=${options.RTL_TCP_SAMPLE_RATE}`,
		`-eWAVEKIT_SOURCES_0_CAPS__CENTER_FREQ=${options.RTL_TCP_FREQUENCY}`,
		`-eWAVEKIT_SOURCES_0_TUNER__GAIN_MODE=${gain ? "manual" : "agc"}`,
		...(gain ? [`-eWAVEKIT_SOURCES_0_TUNER__GAIN_DB=${gain}`] : []),
		`-eWAVEKIT_SOURCES_0_SDR_HOST__API_URL=http://host.docker.internal:${status.address().port}`,
		"-eWAVEKIT_RESOURCES__SDR_HOST_POLLER__ENABLED=true",
		"-eWAVEKIT_RESOURCES__SDR_HOST_POLLER__POLL_INTERVAL_MS=1000",
		"--",
		image,
	)
	if (!fullId.test(id))
		throw new TypeError("Docker did not return a container ID.")
	container = id
	pendingLabel = undefined
	stop.signal.throwIfAborted()
	void docker("wait", id).then(
		code => {
			if (stop.signal.aborted) return
			container = undefined
			fail(`Core stopped (exit ${code}).`)
		},
		error => fail(error.message),
	)
}

function start(name, args, options) {
	stop.signal.throwIfAborted()
	const child = spawn(process.execPath, args, { detached: true, ...options })
	if (child.pid) groups.add(child.pid)
	child.on("error", error =>
		fail(`Could not start ${name} (${error.message}).`),
	)
	child.once("exit", (code, signal) =>
		fail(`${name} stopped (${signal ?? code}).`),
	)
	return child
}

function signalGroups(signal) {
	for (const pid of groups) {
		try {
			process.kill(-pid, signal)
		} catch (error) {
			// macOS answers EPERM for a group whose processes have ended but are not reaped yet.
			if (error.code === "ESRCH" || error.code === "EPERM") groups.delete(pid)
			else throw error
		}
	}
}

async function shutdown() {
	status.close()
	status.closeAllConnections()
	signalGroups("SIGTERM")
	const deadline = performance.now() + 5000
	while (groups.size && performance.now() < deadline) {
		await delay(50)
		signalGroups(0)
	}
	signalGroups("SIGKILL")
	if (container) await docker("stop", container)
	// A lost run reply may leave a created container, even before it starts.
	if (pendingLabel) {
		const match = await docker(
			"ps",
			"-a",
			"--no-trunc",
			"--format={{.ID}} {{.State}}",
			`--filter=label=${pendingLabel}`,
		)
		if (!match) return
		const [id, state, extra] = match.split(/\s+/)
		if (!fullId.test(id) || !state || extra)
			throw new TypeError("Cannot identify a unique USB container.")
		await docker(state === "created" ? "rm" : "stop", id)
	}
}

async function waitFor(url, name, ready) {
	const deadline = performance.now() + 60000
	while (true) {
		stop.signal.throwIfAborted()
		try {
			const response = await fetch(url, {
				signal: AbortSignal.any([stop.signal, AbortSignal.timeout(1500)]),
				redirect: "error",
			})
			const body = await response.text()
			if (response.ok && ready(body)) return
		} catch {
			// A refused connection is expected during startup.
		}
		if (performance.now() >= deadline)
			throw new TypeError(`${name} did not answer within 60 seconds.`)
		await delay(200, undefined, { signal: stop.signal })
	}
}

try {
	await preflight()
	stop.signal.throwIfAborted()
	status.on("error", error =>
		fail(`Receiver status stopped (${error.message}).`),
	)
	await startCore()
	const owner = start(
		"Receiver supervisor",
		[import.meta.dirname + "/rtl-serve.mjs", "--usb"],
		{
			env: { ...process.env, RTL_TCP_PORT: String(options.RTL_TCP_PORT) },
			stdio: ["ignore", "inherit", "inherit", "ipc"],
		},
	)
	owner.on("message", message => {
		facts = message
	})
	const api = `http://${host}:${options.WAVEKIT_API_PORT}`
	const web = `http://${host}:${options.WAVEKIT_WEB_PORT}`
	const vite = [
		"node_modules/vite/bin/vite.js",
		`--host=${host}`,
		`--port=${options.WAVEKIT_WEB_PORT}`,
		"--strictPort",
		"--logLevel=error",
	]
	start("Web app", vite, {
		cwd: "web",
		stdio: ["ignore", "ignore", "inherit"],
		env: { ...process.env, CI: "true", WAVEKIT_WEB_API: api },
	})
	await waitFor(
		`${api}/api/sources`,
		"Core or receiver status via host.docker.internal",
		body =>
			JSON.parse(body).some(
				source =>
					source.id === "local-iq" &&
					["present", "absent", "probe-failed"].includes(
						source.verdict?.deviceFacts,
					),
			),
	)
	await waitFor(web, "Web app", body => /<html\b/i.test(body))
	stop.signal.throwIfAborted()
	say(`Open ${web}/  Ctrl-C stops this session.`)
	await once(stop.signal, "abort")
} catch (error) {
	fail(
		/no such image/i.test(error.message)
			? `Missing ${image}. Run docker build --target final-core -t ${image} .`
			: error.message,
	)
} finally {
	await shutdown().catch(error => {
		process.exitCode = 1
		say(`Could not clean up ${container ?? pendingLabel}: ${error.message}`)
	})
}
