/**
 * Startup path of a paused receiver feed: the real core entry (src/index.ts, bundled as in
 * tests/unit/access/legacy-port-conflict.test.ts) pauses its source, shuts down, and comes up
 * paused on the same state dir: no connect to the upstream, the boot log says paused, the
 * status feed reads paused and /health counts the pause as intentional. Resume reconnects.
 *
 * main() is not exported and the config schema has no API port 0, so the core runs as a child
 * process on reserved ports outside the ephemeral range. The upstream is an in-process fake
 * rtl_tcp on an ephemeral loopback port; nothing else is contacted.
 *
 * Isolation: the bundle lives in an OS temp dir (deleted after the run), and the child runs with
 * its cwd in a fresh temp dir and an explicit environment only: no inherited WAVEKIT_* or DOTENV_*
 * variable, DOTENV_CONFIG_PATH on an empty file there (src/bootstrap.ts loads dotenv/config), so
 * neither a checkout .env nor the caller's shell can point it elsewhere. Every port is checked
 * against the live receiver's ports before the child starts, and every source endpoint the child
 * logs must be the fake upstream, or the child is killed and the test fails.
 */
import { createHash } from "node:crypto"
import { PrivateAccessStorage } from "../../../src/access/private-storage.js"
import { CURRENT_SCANNER_STATE_FORMAT as current } from "../../../src/core/state-backup.js"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	stat,
	utimes,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises"
import { request } from "node:http"
import * as net from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

const repository = fileURLToPath(new URL("../../../", import.meta.url))
let buildDirectory = ""
let entry = ""
const roots: string[] = []
const children: ChildProcess[] = []
const servers: net.Server[] = []

/** The live receiver's and dev tools' ports: a test core never listens on or connects to one. */
const FORBIDDEN_PORTS: ReadonlySet<number> = new Set([
	15555, 15556, 18080, 9000, 5173, 8081, 8082,
])
const LOOPBACK = "127.0.0.1"

beforeAll(async () => {
	// the real path: src/index.ts runs main() only when argv[1] is its own resolved URL, and the
	// macOS temp dir sits behind the /var -> /private/var link
	buildDirectory = await realpath(
		await mkdtemp(join(tmpdir(), "wavekit-feed-restart-build-")),
	)
	entry = join(buildDirectory, "index.js")
	// packages stay external: the bundle resolves them through this link to the checkout's
	await symlink(
		join(repository, "node_modules"),
		join(buildDirectory, "node_modules"),
		"dir",
	)
	await build({
		absWorkingDir: repository,
		entryPoints: [
			{ in: "src/index.ts", out: "index" },
			{ in: "src/core/spectrum/spectrum-worker.ts", out: "spectrum-worker" },
			{
				in: "src/core/activity/storage/activity-writer-worker.ts",
				out: "activity-writer-worker",
			},
			{
				in: "src/core/activity/query/activity-query-worker.ts",
				out: "activity-query-worker",
			},
		],
		bundle: true,
		outdir: buildDirectory,
		platform: "node",
		format: "esm",
		packages: "external",
	})
}, 60_000)

afterEach(async () => {
	for (const child of children.splice(0))
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL")
			await new Promise(resolve => child.once("close", resolve))
		}
	for (const server of servers.splice(0))
		if (server.listening)
			await new Promise<void>(resolve => server.close(() => resolve()))
})

afterAll(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true })
	// rm removes the node_modules link itself, never the checkout's packages behind it
	if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true })
})

/** rtl_tcp-like on an ephemeral loopback port: header on accept, then IQ every 20 ms. */
async function fakeRtlTcp(): Promise<{
	port: number
	connections: () => number
}> {
	let accepted = 0
	const sockets = new Set<net.Socket>()
	const server = net.createServer(socket => {
		accepted++
		sockets.add(socket)
		socket.on("error", () => undefined)
		socket.on("end", () => socket.end())
		const header = Buffer.alloc(12)
		header.write("RTL0", 0, "ascii")
		header.writeUInt32BE(5, 4)
		header.writeUInt32BE(29, 8)
		socket.write(header)
		const iq = setInterval(() => {
			if (!socket.destroyed && socket.writable)
				socket.write(Buffer.alloc(512, 127))
		}, 20)
		socket.on("close", () => {
			clearInterval(iq)
			sockets.delete(socket)
		})
	})
	server.on("close", () => {
		for (const s of sockets) s.destroy()
	})
	servers.push(server)
	await new Promise<void>(resolve => server.listen(0, LOOPBACK, resolve))
	const port = (server.address() as net.AddressInfo).port
	if (FORBIDDEN_PORTS.has(port))
		throw new Error(`The fake upstream landed on a forbidden port ${port}`)
	return { port, connections: () => accepted }
}

/**
 * A port in 24000–29999 (outside the OS ephemeral range and every forbidden port, as in
 * legacy-port-conflict.test.ts) that was free when probed and is not in `taken`; it joins `taken`,
 * so one core's ports are distinct. Another process may still take it before the core binds:
 * bootCore retries the startup for that.
 */
async function freePort(taken: Set<number>, host?: string): Promise<number> {
	for (;;) {
		const port = 24000 + Math.floor(Math.random() * 6000)
		if (taken.has(port) || FORBIDDEN_PORTS.has(port)) continue
		const probe = net.createServer()
		const error = await new Promise<string | null>(resolve => {
			probe.once("error", (e: NodeJS.ErrnoException) =>
				resolve(e.code ?? "unknown"),
			)
			const done = () => resolve(null)
			if (host) probe.listen(port, host, done)
			else probe.listen(port, done)
		})
		if (error === null) {
			await new Promise<void>(resolve => probe.close(() => resolve()))
			taken.add(port)
			return port
		}
	}
}

interface Core {
	child: ChildProcess
	stdout: () => string
	/** Output on either stream, for telling a port clash from another startup failure. */
	output: () => string
	/** Why the endpoint guard killed the child, or null. */
	violation: () => string | null
	exited: Promise<number | null>
}

/**
 * The child's whole environment: nothing inherited but PATH (and TMPDIR, for os.tmpdir()), so no
 * WAVEKIT_* override, DOTENV_* setting or NODE_OPTIONS reaches it. HOME is the scratch root.
 */
function childEnv(root: string, configFile: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env["PATH"] ?? "",
		HOME: root,
		NODE_ENV: "test",
		WAVEKIT_CONFIG: configFile,
		DOTENV_CONFIG_PATH: join(root, "empty-fixture"),
		DOTENV_CONFIG_QUIET: "true",
	}
	const tmp = process.env["TMPDIR"]
	if (tmp !== undefined) env["TMPDIR"] = tmp
	return env
}

/**
 * Kills the child as soon as it logs a source endpoint (a line with sourceId and host or port,
 * as the boot log's "Connected to source" / paused line) other than the fake upstream.
 */
function guardEndpoints(
	core: { child: ChildProcess; flag: (why: string) => void },
	line: string,
	upstreamPort: number,
): void {
	let record: unknown
	try {
		record = JSON.parse(line)
	} catch {
		return
	}
	if (typeof record !== "object" || record === null) return
	const r = record as Record<string, unknown>
	if (!("sourceId" in r) || (!("host" in r) && !("port" in r))) return
	if (r["host"] === LOOPBACK && r["port"] === upstreamPort) return
	core.flag(
		`The core logged a source endpoint other than the fake upstream: ${String(r["host"])}:${String(r["port"])}`,
	)
	core.child.kill("SIGKILL")
}

function runCore(
	root: string,
	configFile: string,
	upstreamPort: number,
	protectedMode = false,
	preload?: string,
): Core {
	const env = childEnv(root, configFile)
	for (const name of Object.keys(env))
		if (
			(name.startsWith("WAVEKIT_") && name !== "WAVEKIT_CONFIG") ||
			(name.startsWith("DOTENV_") &&
				name !== "DOTENV_CONFIG_PATH" &&
				name !== "DOTENV_CONFIG_QUIET")
		)
			throw new Error(`Unexpected ${name} in the child environment`)
	if (protectedMode)
		env["WAVEKIT_ACCESS_PRIVATE_DIRECTORY"] = join(root, "private")
	const child = spawn(
		process.execPath,
		preload ? ["--import", preload, entry] : [entry],
		{
			cwd: root,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		},
	)
	children.push(child)
	let stdout = ""
	let stderr = ""
	let pending = ""
	let violation: string | null = null
	const flag = (why: string) => (violation ??= why)
	child.stdout?.on("data", (c: Buffer) => {
		const text = c.toString()
		stdout += text
		pending += text
		const lines = pending.split("\n")
		pending = lines.pop() ?? ""
		for (const line of lines)
			guardEndpoints({ child, flag }, line, upstreamPort)
	})
	child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()))
	const exited = new Promise<number | null>(resolve =>
		child.once("close", code => resolve(code)),
	)
	return {
		child,
		stdout: () => stdout,
		output: () => stdout + stderr,
		violation: () => violation,
		exited,
	}
}

/** Startup attempts per core: 5 probed ports from 6000 rarely clash, three in a row means a real fault. */
const STARTUP_ATTEMPTS = 3

/**
 * Writes the config with freshly probed, distinct ports and starts the core, again with new ports
 * (up to STARTUP_ATTEMPTS in all) when a listener lost its port to another process (EADDRINUSE).
 */
async function bootCore(
	root: string,
	upstreamPort: number,
	stateDir: string,
	options: {
		enabled?: boolean
		protectedMode?: boolean
		dir?: string
		preload?: string
	} = {},
): Promise<{ core: Core; api: number }> {
	const configFile = join(root, "config.yaml")
	for (let attempt = 1; ; attempt++) {
		const taken = new Set<number>([upstreamPort])
		const api = await freePort(taken, LOOPBACK)
		const ports = {
			audio: await freePort(taken),
			relay: await freePort(taken, LOOPBACK),
			liveDemod: await freePort(taken, LOOPBACK),
			digitalVoice: await freePort(taken, LOOPBACK),
		}
		const config = {
			sources: [
				{
					id: "rtl",
					type: "rtl_tcp",
					host: LOOPBACK,
					port: upstreamPort,
					caps: {
						kind: "iq",
						format: "U8_IQ",
						sampleRate: 2_048_000,
						centerFreq: 100_000_000,
						exclusive: false,
					},
				},
			],
			decoders: [],
			decoderPolicy: { catalogue: false },
			stateDir,
			scanner: {
				enabled: options.enabled ?? false,
				storage: { dir: options.dir },
				iqCapture: { enabled: options.protectedMode ?? false },
			},
			resources: { enabled: false },
			channelizer: { enabled: false },
			api: { host: LOOPBACK, port: api },
			audio: { tcpPort: ports.audio },
			tunerRelay: { enabled: false, port: ports.relay },
			liveDemod: { enabled: false, httpPort: ports.liveDemod },
			digitalVoice: { enabled: false, httpPort: ports.digitalVoice },
			logging: { level: "info" },
			access: options.protectedMode
				? {
						mode: "protected",
						listenerScheme: "http",
						exposure: "local-http",
						allowedAuthorities: [`${LOOPBACK}:${api}`],
						allowedOrigins: [`http://${LOOPBACK}:${api}`],
						audio: {
							analog: {
								allowedAuthorities: [`${LOOPBACK}:${ports.liveDemod}`],
								bindHost: LOOPBACK,
							},
							digital: {
								allowedAuthorities: [`${LOOPBACK}:${ports.digitalVoice}`],
								bindHost: LOOPBACK,
							},
						},
						publicOrigins: {
							api: `http://${LOOPBACK}:${api}`,
							analogAudio: `http://${LOOPBACK}:${ports.liveDemod}`,
							digitalAudio: `http://${LOOPBACK}:${ports.digitalVoice}`,
						},
						healthProbe: {
							target: `http://${LOOPBACK}:${api}`,
							host: `${LOOPBACK}:${api}`,
						},
					}
				: { mode: "legacy" },
		}
		const source = config.sources[0]
		if (source?.host !== LOOPBACK || source.port !== upstreamPort)
			throw new Error("The config's source is not the fake upstream")
		for (const port of [upstreamPort, api, ...Object.values(ports)])
			if (FORBIDDEN_PORTS.has(port))
				throw new Error(`Refusing a forbidden port ${port}`)
		await writeFile(configFile, JSON.stringify(config))
		await writeFile(join(root, "empty-fixture"), "")

		const core = runCore(
			root,
			configFile,
			upstreamPort,
			options.protectedMode,
			options.preload,
		)
		try {
			await started(core)
			return { core, api }
		} catch (error) {
			if (core.violation() !== null) throw error
			if (core.child.exitCode === null && core.child.signalCode === null) {
				core.child.kill("SIGKILL")
				await core.exited
			} else await core.exited
			if (!core.output().includes("EADDRINUSE") || attempt >= STARTUP_ATTEMPTS)
				throw error
		}
	}
}

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 15_000
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`)
		await delay(20)
	}
}

async function started(core: Core): Promise<void> {
	await until(
		() =>
			core.stdout().includes("WaveKit started successfully") ||
			core.violation() !== null ||
			core.child.exitCode !== null ||
			core.child.signalCode !== null,
		"core startup",
	)
	const violation = core.violation()
	if (violation !== null) throw new Error(violation)
	if (core.child.exitCode !== null || core.child.signalCode !== null)
		throw new Error(
			`The core exited before startup completed: ${core.output().slice(-1500)}`,
		)
}

async function http(
	port: number,
	method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT",
	path: string,
	token?: string,
	body?: object,
): Promise<{ status: number | undefined; body: unknown }> {
	return new Promise((resolve, reject) => {
		const req = request(
			{
				host: "127.0.0.1",
				port,
				path,
				method,
				headers: {
					Connection: "close",
					...(token ? { Authorization: `Bearer ${token}` } : {}),
					...(body ? { "Content-Type": "application/json" } : {}),
				},
			},
			response => {
				let text = ""
				response.on("data", (c: Buffer) => (text += c.toString()))
				response.on("error", reject)
				response.on("end", () =>
					resolve({
						status: response.statusCode,
						body: text ? (JSON.parse(text) as unknown) : null,
					}),
				)
			},
		)
		req.setTimeout(5000, () => req.destroy(new Error("Request timed out")))
		req.on("error", reject)
		req.end(body ? JSON.stringify(body) : undefined)
	})
}

const feedOf = (body: unknown, id: string) =>
	(body as Array<{ id: string; feed?: { state: string } }>).find(
		s => s.id === id,
	)?.feed?.state

/** How the boot log records the source endpoint (src/index.ts logs sourceId, host, port). */
const endpoint = (port: number) =>
	`"sourceId":"rtl","host":"${LOOPBACK}","port":${port}`

async function stop(core: Core): Promise<number | null> {
	core.child.kill("SIGTERM")
	return core.exited
}

describe("paused receiver feed across a core restart", () => {
	it("comes up paused on the same state dir without connecting, then resumes", async () => {
		const upstream = await fakeRtlTcp()
		const root = await mkdtemp(join(tmpdir(), "wavekit-feed-restart-"))
		roots.push(root)
		const stateDir = join(root, "state")
		await mkdir(stateDir, { mode: 0o700 })
		// First run: connects, then the operator pauses the feed.
		const { core: first, api: firstApi } = await bootCore(
			root,
			upstream.port,
			stateDir,
		)
		expect(first.stdout()).toContain("Connected to source")
		expect(first.stdout()).toContain(endpoint(upstream.port))
		// A startup retried after a port clash may have connected before failing: count from here.
		await until(() => upstream.connections() >= 1, "first connect")
		const connects = upstream.connections()
		const paused = await http(firstApi, "POST", "/api/sources/rtl/pause")
		expect(paused.status).toBe(200)
		expect(paused.body).toMatchObject({
			id: "rtl",
			feed: { state: "paused" },
			changed: true,
			persisted: true,
		})
		expect(await stop(first)).toBe(0)

		// Second run on the same state dir: paused from boot, no connection made.
		const { core: second, api: secondApi } = await bootCore(
			root,
			upstream.port,
			stateDir,
		)
		// Boot connects (or not) before "started": the count is final here.
		expect(upstream.connections()).toBe(connects)
		expect(second.stdout()).toContain(
			"Source feed paused; not connecting until resumed",
		)
		expect(second.stdout()).not.toContain("Connected to source")
		expect(second.stdout()).toContain(endpoint(upstream.port))
		const listed = await http(secondApi, "GET", "/api/sources")
		expect(listed.status).toBe(200)
		expect(feedOf(listed.body, "rtl")).toBe("paused")
		const status = await http(secondApi, "GET", "/api/status")
		expect(status.body).toMatchObject({
			status: "healthy",
			health: {
				components: { source: { status: "up", metrics: { paused: 1 } } },
			},
		})
		// /api/status carries the feed too (its response schema must not strip it).
		expect(feedOf((status.body as { sources: unknown }).sources, "rtl")).toBe(
			"paused",
		)
		expect((await http(secondApi, "GET", "/health/ready")).status).toBe(200)

		const resumed = await http(secondApi, "POST", "/api/sources/rtl/resume")
		expect(resumed.status).toBe(200)
		expect(resumed.body).toMatchObject({ feed: { state: "live" } })
		await until(() => upstream.connections() === connects + 1, "resume connect")
		expect(
			feedOf((await http(secondApi, "GET", "/api/sources")).body, "rtl"),
		).toBe("live")
		expect(await stop(second)).toBe(0)
	}, 60_000)
})

/** Include directories and mtimes, so even a same-byte rewrite or an empty new store fails. */
async function tree(root: string) {
	const entries: Record<string, unknown> = {}
	for (const name of (await readdir(root, { recursive: true })).sort()) {
		const path = join(root, name)
		const info = await stat(path)
		entries[name] = [
			info.mode,
			info.mtimeMs,
			info.isDirectory()
				? "dir"
				: createHash("sha256")
						.update(await readFile(path))
						.digest("hex"),
		]
	}
	return entries
}

const marks = ["fileVersion", "heldJournalFormat", "revision"] as const
const cases = marks.flatMap(field =>
	[false, true].flatMap(enabled =>
		[false, true].map(populated => ({ field, enabled, populated })),
	),
)

describe("newer scanner state through real startup and SIGTERM", () => {
	it.each(cases)(
		"$field alone, scanner enabled=$enabled, populated=$populated",
		async ({ field, enabled, populated }) => {
			const upstream = await fakeRtlTcp()
			const root = await mkdtemp(join(tmpdir(), "wavekit-newer-"))
			roots.push(root)
			const state = join(root, "state")
			const scanner = join(state, "scanner")
			await mkdir(scanner, { recursive: true })
			if (populated) {
				const first = await bootCore(root, upstream.port, state, { enabled })
				expect(
					await http(first.api, "PATCH", "/api/scanner/settings", undefined, {
						cpuBudgetCores: 1.25,
					}),
				).toMatchObject({ status: 200 })
				expect(await stop(first.core)).toBe(0)
				expect(
					JSON.parse(
						await readFile(join(scanner, "state-format.json"), "utf8"),
					),
				).toEqual(current)
				expect(await readdir(scanner)).toEqual(
					expect.arrayContaining([
						"jobs.json",
						"settings.json",
						"discoveries.json",
					]),
				)
			}
			await writeFile(
				join(scanner, "state-format.json"),
				JSON.stringify({ ...current, [field]: current[field] + 1 }),
			)
			const before = await tree(state)
			const { core, api } = await bootCore(root, upstream.port, state, {
				enabled,
			})
			expect(core.stdout().match(/state-too-new/g)).toHaveLength(1)
			expect(await http(api, "GET", "/api/scanner")).toMatchObject({
				status: 200,
				body: { stateIssue: "state-too-new" },
			})
			expect(
				await http(api, "PATCH", "/api/scanner/settings", undefined, {
					cpuBudgetCores: 2,
				}),
			).toMatchObject({ status: 503, body: { code: "state-too-new" } })
			expect((await http(api, "GET", "/api/scanner/settings")).status).toBe(200)
			if (populated)
				expect(
					JSON.stringify(
						(await http(api, "GET", "/api/scanner/settings")).body,
					),
				).toContain("1.25")
			for (const path of [
				"/api/spectrum",
				"/api/live-audio/status",
				"/api/scanner/jobs",
				"/api/scanner/discoveries",
			]) {
				expect((await http(api, "GET", path)).status, path).toBe(200)
			}
			expect(
				(
					await http(api, "PATCH", "/api/live-audio/config", undefined, {
						squelch: -60,
					})
				).status,
			).toBe(200)
			expect((await http(api, "POST", "/api/live-audio/stop")).status).toBe(200)
			expect(await tree(state)).toEqual(before)
			expect(await stop(core)).toBe(0)
			expect(await tree(state)).toEqual(before)
		},
		60000,
	)

	it("keeps all repair, capture, recording, backup and settings paths closed in protected mode", async () => {
		const upstream = await fakeRtlTcp()
		const root = await mkdtemp(join(tmpdir(), "wavekit-newer-protected-"))
		roots.push(root)
		const state = join(root, "state")
		const dir = join(state, "custom")
		const storage = await PrivateAccessStorage.open({
			directory: join(root, "private"),
			mode: "provision",
			ownership: "single-host-pid-namespace",
		})
		const token = storage.useMachineCredential(value => value)
		await storage.close()
		const files = {
			"source-feed.json": '{"version":1,"paused":["old-source"]}',
			"station.json": '{"schemaVersion":2,"revision":7,"fields":{}}',
			"station.json.corrupt-1": "prior",
			"decoder-settings.json": '{"schemaVersion":2,"revision":7}',
			"station.json.123.tmp": "temp",
			"decoder-settings.json.123.tmp": "temp",
			"recording-keeps.json.123.tmp": "temp",
			"recordings/dv-calls/.wavekit-delete-ABC123/verified": "recording",
			"iq-captures/example.cu8.partial": "partial",
			"custom/state-format.json": JSON.stringify({
				...current,
				revision: current.revision + 1,
			}),
			"custom/jobs.json": '{"version":2,"leases":[]}',
			"custom/settings.json": '{"version":2}',
			"custom/discoveries.json": '{"version":2}',
			"custom/engine/rtl.json":
				'{"version":2,"absoluteFloors":[],"spurs":[],"kByRange":[]}',
			"custom/engine/occupancy/rtl.json": '{"version":2}',
			"custom/journal/observations-20200101.jsonl":
				'{"at":"2020-01-01T00:00:00Z","seq":1,"op":"operator","payload":{"discoveries":[],"observations":[],"deleted":[],"heldFormat":4}}\n',
			"custom/journal/observations-20260101.jsonl": '{"seq":2',
			"custom/consolidation-plan.json": "{",
			"custom/.backups/pre-unmarked.1/backup.json": "{}",
			"custom/trial-memory.json": "{",
			"custom/iq-captures/11111111-1111-4111-8111-111111111111.cf32.tmp":
				"partial",
			"custom/captures/.tmp/capture.cu8": "partial",
			"custom/captures/example.tmp": "orphan",
			"custom/recordings/dv/probe-a/audio.wav": "probe",
			"custom/recordings/dv/d_old/.wavekit-delete-ABC123/verified": "recording",
			"custom/evidence/d_old/psd.json": "{}",
		}
		for (const [name, text] of Object.entries(files)) {
			const path = join(state, name)
			await mkdir(dirname(path), { recursive: true, mode: 0o700 })
			await writeFile(path, text)
			await utimes(path, 1, 1)
		}
		const before = await tree(state)
		const { core, api } = await bootCore(root, upstream.port, state, {
			enabled: true,
			protectedMode: true,
			dir,
		})
		expect((await http(api, "GET", "/api/scanner")).status).toBe(401)
		expect(await http(api, "GET", "/api/scanner", token)).toMatchObject({
			status: 200,
			body: { jobs: { active: null, total: null } },
		})
		expect(await http(api, "GET", "/api/agent/status", token)).toMatchObject({
			status: 200,
			body: { scanner: { activeJobs: null, heldJobs: null, job: null } },
		})
		expect((await http(api, "GET", "/api/spectrum", token)).status).toBe(200)
		for (const [method, path] of [
			["GET", "/api/scanner/discoveries"],
			["GET", "/api/scanner/jobs"],
			["GET", "/api/scanner/settings"],
			["GET", "/api/scanner/captures"],
			["DELETE", "/api/scanner/captures/test"],
			["POST", "/api/scanner/jobs"],
			["PATCH", "/api/scanner/jobs/test"],
			["POST", "/api/scanner/identify"],
			["PATCH", "/api/scanner/discoveries/test"],
			["DELETE", "/api/scanner/discoveries/test"],
			["GET", "/api/iq/captures"],
			["POST", "/api/iq/captures"],
			["DELETE", "/api/iq/captures/test"],
			["PUT", "/api/recordings/test/keep"],
			["DELETE", "/api/recordings/test"],
			["PATCH", "/api/station"],
			["PUT", "/api/tuner-band-gain"],
			["POST", "/api/sources/rtl/pause"],
			["GET", "/api/operator-data"],
			["GET", "/api/activity"],
		] as const) {
			expect(
				await http(api, method, path, token),
				method + " " + path,
			).toMatchObject({ status: 503, body: { code: "state-too-new" } })
		}
		expect(await tree(state)).toEqual(before)
		expect(await stop(core)).toBe(0)
		expect(await tree(state)).toEqual(before)
	}, 60000)
})

describe("publication before state writers", () => {
	it.each([false, true])(
		"fails closed on marker directory sync, enabled=%s",
		async enabled => {
			const upstream = await fakeRtlTcp()
			const root = await mkdtemp(join(tmpdir(), "wavekit-marker-"))
			roots.push(root)
			const state = join(root, "state")
			const scanner = join(state, "scanner")
			const marker = join(scanner, "state-format.json")
			await mkdir(state)
			const storage = await PrivateAccessStorage.open({
				directory: join(root, "private"),
				mode: "provision",
				ownership: "single-host-pid-namespace",
			})
			const token = storage.useMachineCredential(value => value)
			await storage.close()
			const station = join(state, "station.json")
			const settings = join(state, "decoder-settings.json")
			// Writable opens move these aside, even if nobody calls the API.
			await writeFile(station, "{")
			await writeFile(settings, "{")
			const preload = join(root, "fault.mjs")
			// Only the synthetic child sees the fault. Confirm fsync of the file, then the
			// published name, before failing its directory sync. No test hooks in the core.
			await writeFile(
				preload,
				`
			import fs from "node:fs/promises"
			import { syncBuiltinESMExports } from "node:module"
			const open = fs.open
			let fileSynced = false
			fs.open = async (path, ...args) => {
				const handle = await open(path, ...args)
				const sync = handle.sync.bind(handle)
				if (String(path).includes("/state-format.json.")) {
					handle.sync = async () => { await sync(); fileSynced = true }
				}
				if (String(path).endsWith("/state/scanner")) {
					handle.sync = async () => {
						if (fileSynced && await fs.readFile(path + "/state-format.json", "utf8"))
							process.stdout.write("marker-published-before-sync-fault\\n")
						throw new Error("synthetic directory sync failure")
					}
				}
				return handle
			}
			syncBuiltinESMExports()
		`,
			)
			const { core, api } = await bootCore(root, upstream.port, state, {
				enabled,
				protectedMode: true,
				preload,
			})
			expect(core.stdout()).toContain("marker-published-before-sync-fault")
			expect((await stat(scanner)).mode & 0o777).toBe(0o700)
			expect(JSON.parse(await readFile(marker, "utf8"))).toEqual(current)
			expect(await http(api, "GET", "/api/scanner", token)).toMatchObject({
				status: 200,
				body: { stateIssue: "state-marker-unavailable" },
			})
			expect(await http(api, "PATCH", "/api/station", token, {})).toMatchObject(
				{
					status: 503,
					body: {
						code: "state-marker-unavailable",
						message: expect.stringMatching(
							/scanner\.storage\.dir.*parent folder/,
						),
					},
				},
			)
			expect(await stop(core)).toBe(0)
			expect(await readFile(station, "utf8")).toBe("{")
			expect(await readFile(settings, "utf8")).toBe("{")
			expect(await readdir(scanner)).toEqual(["state-format.json"])
			// Retry must sync the already visible marker before admitting writers again.
			const retry = await bootCore(root, upstream.port, state, {
				enabled,
				protectedMode: true,
			})
			expect(
				(
					await http(retry.api, "PATCH", "/api/scanner/settings", token, {
						cpuBudgetCores: 1.25,
					})
				).status,
			).toBe(200)
			expect(await stop(retry.core)).toBe(0)
			expect(
				(await readdir(state)).some(n => n.startsWith("station.json.corrupt-")),
			).toBe(true)
			expect(
				(await readdir(state)).some(n =>
					n.startsWith("decoder-settings.json.corrupt-"),
				),
			).toBe(true)
		},
		60000,
	)
})

describe("unknown backup inventory at startup", () => {
	it.each([false, true])(
		"keeps live controls and refuses all saved changes until restart, scanner enabled=%s",
		async enabled => {
			const upstream = await fakeRtlTcp()
			const root = await mkdtemp(join(tmpdir(), "wk-hidden-"))
			roots.push(root)
			const state = join(root, "state")
			const files = {
				"scanner/state-format.json": JSON.stringify(current),
				"scanner/.backups/pre-unmarked.1/backup.json": "{",
				"scanner/captures/.tmp/capture.cu8": "preserve",
				"scanner/recordings/dv/d_old/.wavekit-delete-ABC123/verified":
					"recording",
				"scanner/iq-captures/11111111-1111-4111-8111-111111111111.cf32.tmp":
					"scratch",
				"scanner/jobs.json": "{",
				"scanner/settings.json": "{",
				"station.json": "{",
			}
			for (const [name, text] of Object.entries(files)) {
				const path = join(state, name)
				await mkdir(dirname(path), { recursive: true, mode: 0o700 })
				await writeFile(path, text)
				await utimes(path, 1, 1)
			}
			const before = await tree(state)
			const { core, api } = await bootCore(root, upstream.port, state, {
				enabled,
			})
			expect(await http(api, "GET", "/api/scanner")).toMatchObject({
				status: 200,
				body: {
					stateIssue: "state-marker-unavailable",
					stateBackup: { outcome: "skipped", reason: "unreadable" },
				},
			})
			for (const path of [
				"/api/scanner/discoveries/d_old",
				"/api/scanner/captures/example",
				"/api/recordings/example",
			]) {
				expect((await http(api, "DELETE", path)).status, path).toBe(503)
			}
			expect(
				(
					await http(api, "PATCH", "/api/live-audio/config", undefined, {
						squelch: -60,
					})
				).status,
			).toBe(200)
			expect((await http(api, "GET", "/api/spectrum")).status).toBe(200)
			expect(upstream.connections()).toBeGreaterThan(0)
			expect(await stop(core)).toBe(0)
			expect(await tree(state)).toEqual(before)
		},
		60000,
	)
})

it("protects originals while a private backup stalls and again when the next start fails", async () => {
	const upstream = await fakeRtlTcp()
	const root = await mkdtemp(join(tmpdir(), "wk-stage-"))
	roots.push(root)
	const state = join(root, "state")
	const scanner = join(state, "scanner")
	const storage = await PrivateAccessStorage.open({
		directory: join(root, "private"),
		mode: "provision",
		ownership: "single-host-pid-namespace",
	})
	const token = storage.useMachineCredential(value => value)
	await storage.close()
	for (const [name, text] of Object.entries({
		"state-format.json": JSON.stringify({ ...current, revision: 0 }),
		"jobs.json": '{"version":1,"jobs":[]}',
		"recordings/dv/d_old/a.wav": "original recording",
		"recordings/dv/d_old/.wavekit-delete-ABC123/verified": "pending deletion",
		"captures/.tmp/old.cu8": "capture",
		"iq-captures/11111111-1111-4111-8111-111111111111.cf32.tmp":
			"disposable IQ",
		"evidence/d_old/psd.json": "{}",
	})) {
		const file = join(scanner, name)
		await mkdir(dirname(file), { recursive: true, mode: 0o700 })
		await writeFile(file, text)
		await utimes(file, 1, 1)
	}
	const originals = async () =>
		Object.fromEntries(
			Object.entries(await tree(scanner)).filter(
				([name]) => !name.startsWith(".backups"),
			),
		)
	const before = await originals()
	for (const outcome of ["pending", "skipped"]) {
		const preload = join(root, "interrupt.mjs")
		// Stop after the private tree is durable, before the marker can change.
		await writeFile(
			preload,
			`
   import fs from "node:fs/promises"
   import {syncBuiltinESMExports} from "node:module"
   const open=fs.open
   fs.open=async(path,...args)=>{
    const handle=await open(path,...args)
    if(String(path).endsWith("/state/scanner")){
     const sync=handle.sync.bind(handle)
     handle.sync=async()=>{
      await sync()
      if(${outcome === "pending"}) await new Promise(resolve=>setTimeout(resolve,60000))
      throw Object.assign(new Error("synthetic interruption"),{code:"EIO"})
     }
    }
    return handle
   }
   syncBuiltinESMExports()
  `,
		)
		const { core, api } = await bootCore(root, upstream.port, state, {
			enabled: true,
			protectedMode: true,
			preload,
		})
		expect(await http(api, "GET", "/api/scanner", token)).toMatchObject({
			body: {
				stateIssue: "state-marker-unavailable",
				stateBackup: { outcome },
			},
		})
		expect(
			(await readdir(join(scanner, ".backups"))).some(n =>
				n.startsWith(".pre-"),
			),
		).toBe(true)
		for (const path of [
			"/api/recordings/test",
			"/api/scanner/discoveries/d_old",
			"/api/scanner/captures/test",
			"/api/iq/captures/test",
		]) {
			expect((await http(api, "DELETE", path, token)).status, path).toBe(503)
		}
		expect((await http(api, "GET", "/api/spectrum", token)).status).toBe(200)
		expect(await originals()).toEqual(before)
		if (outcome === "pending") {
			expect(
				await http(api, "GET", "/api/activity/status", token),
			).toMatchObject({
				status: 503,
				body: { message: expect.stringContaining("Preparing scanner history") },
			})
			core.child.kill("SIGKILL")
			await core.exited
		} else expect(await stop(core)).toBe(0)
		expect(await originals()).toEqual(before)
	}
}, 60000)

it("holds writes for the whole start when only the initial marker read is denied", async () => {
	const upstream = await fakeRtlTcp()
	const root = await mkdtemp(join(tmpdir(), "wk-marker-read-"))
	roots.push(root)
	const state = join(root, "state")
	const scanner = join(state, "scanner")
	await mkdir(scanner, { recursive: true })
	await writeFile(
		join(scanner, "state-format.json"),
		JSON.stringify({ ...current, revision: 0 }),
	)
	await writeFile(join(scanner, "jobs.json"), '{"version":1,"jobs":[]}')
	const before = await tree(state)
	const preload = join(root, "deny.mjs")
	await writeFile(
		preload,
		`
 import fs from "node:fs/promises"
 import {syncBuiltinESMExports} from "node:module"
 const readFile=fs.readFile
 let denied=false
 fs.readFile=async(path,...args)=>{
  if(!denied && String(path).endsWith("/scanner/state-format.json")){
   denied=true
   throw Object.assign(new Error("denied"),{code:"EACCES"})
  }
  return readFile(path,...args)
 }
 syncBuiltinESMExports()
 `,
	)
	const { core, api } = await bootCore(root, upstream.port, state, {
		enabled: true,
		preload,
	})
	expect(await http(api, "GET", "/api/scanner")).toMatchObject({
		body: { stateIssue: "state-marker-unavailable" },
	})
	expect(
		(await http(api, "DELETE", "/api/scanner/discoveries/test")).status,
	).toBe(503)
	expect(await stop(core)).toBe(0)
	expect(await tree(state)).toEqual(before)
}, 60000)

it("keeps Activity and listening live when a journal read stalls before migration", async () => {
	const upstream = await fakeRtlTcp()
	const root = await mkdtemp(join(tmpdir(), "wavekit-history-"))
	roots.push(root)
	const state = join(root, "state")
	const scanner = join(state, "scanner")
	await mkdir(join(scanner, "journal"), { recursive: true })
	await writeFile(
		join(scanner, "state-format.json"),
		JSON.stringify({ ...current, revision: 0 }),
	)
	await writeFile(join(scanner, "journal", "observations-20261212.jsonl"), "{")
	const before = await tree(scanner)
	const preload = join(root, "stall.mjs")
	await writeFile(
		preload,
		`
		import fs from "node:fs/promises"
		import { syncBuiltinESMExports } from "node:module"
		const readdir = fs.readdir
		fs.readdir = (path, ...args) => String(path).endsWith("/scanner/journal")
			? new Promise(resolve => setTimeout(resolve, 60000))
			: readdir(path, ...args)
		syncBuiltinESMExports()
	`,
	)
	const { core, api } = await bootCore(root, upstream.port, state, {
		enabled: true,
		preload,
	})
	expect(await http(api, "GET", "/api/scanner")).toMatchObject({
		body: { stateIssue: "state-unreadable" },
	})
	for (const method of ["DELETE", "PATCH"] as const) {
		expect(
			await http(api, method, "/api/scanner/discoveries/d_test"),
		).toMatchObject({
			status: 503,
			body: { code: "state-unreadable" },
		})
	}
	expect((await http(api, "GET", "/api/spectrum")).status).toBe(200)
	expect(
		(
			await http(api, "PATCH", "/api/live-audio/config", undefined, {
				squelch: -60,
			})
		).status,
	).toBe(200)
	expect(await http(api, "GET", "/api/activity/status")).toMatchObject({
		status: 200,
		body: { enabled: true },
	})
	expect(await stop(core)).toBe(0)
	expect(await tree(scanner)).toEqual(before)
}, 60000)

it.each(["complete", "stop"] as const)(
	"slow migration can %s in the same process",
	async mode => {
		const upstream = await fakeRtlTcp()
		const root = await mkdtemp(join(tmpdir(), "wk-slow-"))
		roots.push(root)
		const state = join(root, "state")
		const scanner = join(state, "scanner")
		await mkdir(scanner, { recursive: true })
		const marker = join(scanner, "state-format.json")
		const old = JSON.stringify({ ...current, revision: 0 })
		await writeFile(marker, old)
		await writeFile(join(scanner, "jobs.json"), '{"version":1,"jobs":[]}')
		const preload = join(root, "slow.mjs")
		await writeFile(
			preload,
			`
 import fs from "node:fs/promises"
 import {syncBuiltinESMExports} from "node:module"
 const open=fs.open
 fs.open=async(path,...args)=>{
  const handle=await open(path,...args)
  if(String(path).endsWith("/.building/jobs.json")){
   const sync=handle.sync.bind(handle)
   handle.sync=async()=>{
    await new Promise(resolve=>setTimeout(resolve,5600))
    if(${mode === "stop"}) process.kill(process.pid,"SIGTERM")
    await new Promise(resolve=>setTimeout(resolve,100))
    await sync()
   }
  }
  return handle
 }
 syncBuiltinESMExports()
 `,
		)
		const storage = await PrivateAccessStorage.open({
			directory: join(root, "private"),
			mode: "provision",
			ownership: "single-host-pid-namespace",
		})
		const token = storage.useMachineCredential(value => value)
		await storage.close()
		const boot = bootCore(root, upstream.port, state, {
			enabled: true,
			protectedMode: true,
			preload,
		})
		if (mode === "stop") {
			await expect(boot).rejects.toThrow("exited before startup completed")
			expect(children.at(-1)?.exitCode).toBe(0)
			expect(await readFile(marker, "utf8")).toBe(old)
			expect(upstream.connections()).toBe(0)
			return
		}
		const { core, api } = await boot
		expect(await http(api, "GET", "/api/scanner", token)).toMatchObject({
			body: { stateBackup: { outcome: "taken" } },
		})
		expect(core.stdout()).toContain("Preparing scanner history")
		expect(await http(api, "GET", "/api/activity/status", token)).toMatchObject(
			{
				status: 200,
				body: { enabled: true },
			},
		)
		expect(
			(
				await http(api, "PATCH", "/api/scanner/settings", token, {
					cpuBudgetCores: 1.25,
				})
			).status,
		).toBe(200)
		expect((await http(api, "GET", "/api/recordings", token)).status).toBe(200)
		expect(await stop(core)).toBe(0)
	},
	30000,
)

it("stops a recovery inventory before publishing after shutdown", async () => {
	const upstream = await fakeRtlTcp()
	const root = await mkdtemp(join(tmpdir(), "wk-recovery-stop-"))
	roots.push(root)
	const state = join(root, "state")
	const scanner = join(state, "scanner")
	await mkdir(join(scanner, "recordings", "dv", "d_previous"), {
		recursive: true,
	})
	await writeFile(join(scanner, "state-format.json"), JSON.stringify(current))
	const preload = join(root, "cancel.mjs")
	await writeFile(
		preload,
		`
	import fs from "node:fs/promises"
	import {syncBuiltinESMExports} from "node:module"
	const read=fs.readdir
	fs.readdir=async(path,...args)=>{
		const result=await read(path,...args)
		if(String(path).endsWith("/dv/d_previous")){
			process.kill(process.pid,"SIGTERM")
			await new Promise(resolve=>setTimeout(resolve,150))
		}
		return result
	}
	syncBuiltinESMExports()
	`,
	)
	const storage = await PrivateAccessStorage.open({
		directory: join(root, "private"),
		mode: "provision",
		ownership: "single-host-pid-namespace",
	})
	await storage.close()
	await expect(
		bootCore(root, upstream.port, state, {
			enabled: true,
			protectedMode: true,
			preload,
		}),
	).rejects.toThrow("exited before startup completed")
	expect(children.at(-1)?.exitCode).toBe(0)
	await expect(
		readFile(join(scanner, ".history-recovery", "hold.json")),
	).rejects.toMatchObject({ code: "ENOENT" })
}, 30000)
