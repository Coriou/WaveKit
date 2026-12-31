import { spawn } from "node:child_process"
import { once } from "node:events"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, it, vi } from "vitest"
import { loadConfig } from "../../../src/config.js"
import { SdrHostPoller } from "../../../src/core/sdr-host-poller.js"
import { SourceManager } from "../../../src/core/source-manager.js"
import { sourceVerdict } from "../../../src/core/source-verdict.js"
import { createLogger } from "../../../src/utils/logger.js"

const host = "127.0.0.1"
const script = fileURLToPath(
	new URL("../../../scripts/usb.mjs", import.meta.url),
)
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close()
	vi.unstubAllEnvs()
})

async function reserved() {
	const server = createServer().listen(0, host)
	await once(server, "listening")
	const address = server.address()
	if (!address || typeof address === "string")
		throw new TypeError("Expected TCP")
	return { port: String(address.port), server }
}

const ports = [
	"RTL_TCP_PORT",
	"WAVEKIT_API_PORT",
	"WAVEKIT_AUDIO_TCP_PORT",
	"WAVEKIT_TUNER_RELAY__PORT",
	"WAVEKIT_LIVE_DEMOD__HTTP_PORT",
	"WAVEKIT_DIGITAL_VOICE__HTTP_PORT",
	"WAVEKIT_WEB_PORT",
] as const

const id = "b".repeat(64)
// The only Docker executable used is the fixture below.
async function trial({
	conflict = "",
	lookupFailed = false,
	missingTypes = false,
	autoPort = false,
	hang = false,
	dockerError = "",
	interrupt = false,
	rate = "1024000",
	attached = false,
	busy = false,
} = {}) {
	const dir = mkdtempSync(join(tmpdir(), "usb-"))
	const path = (name: string) => join(dir, name)
	const write = (name: string, value: string) =>
		writeFileSync(path(name), value, { mode: 0o755 })
	const read = (name: string) => readFileSync(path(name), "utf8")
	if (!missingTypes) {
		mkdirSync(path("packages/api-types/dist"), { recursive: true })
		write("packages/api-types/dist/index.js", "")
	}
	mkdirSync(path("data"))
	write("data/source-feed.json", '{"pi-iq":"paused"}')
	mkdirSync(path("web/node_modules/vite/bin"), { recursive: true })
	if (lookupFailed)
		write(process.platform === "darwin" ? "lsof" : "ss", "#!/bin/sh\nexit 2\n")
	write(
		"docker",
		`#!${process.execPath}
const fs = require("node:fs")
const [cmd, ...args] = process.argv.slice(2)
fs.appendFileSync("commands", cmd+" "+args.join(" ")+"\\n")
if (cmd === "run") {
	fs.writeFileSync("args", JSON.stringify(args))
	if (process.env.DOCKER_ERROR) { console.error(process.env.DOCKER_ERROR); process.exit(125) }
	if (process.env.HANG) { setInterval(()=>{},1000); return }
	if (process.env.INTERRUPT) process.kill(process.ppid,"SIGINT")
	console.log("${id}")
} else if (cmd === "ps") {
	const label = JSON.parse(fs.readFileSync("args")).find(a => a.startsWith("--label="))
	if (!label || !args.includes("--filter=label="+label.slice(8))) process.exit(1)
	if (process.env.HANG) console.log("${id} "+process.env.HANG)
} else if (cmd === "wait" && args[0] === "${id}") {
	fs.writeFileSync("wait-pid", String(process.pid))
	process.on("SIGUSR2", () => { console.log(7); process.exit(0) })
	require("node:http").createServer((req,res)=>res.end(JSON.stringify([
		{id:"local-iq",verdict:{deviceFacts:"absent"}}
	]))).listen(Number(process.env.WAVEKIT_API_PORT),"127.0.0.1")
} else if (!["stop", "rm"].includes(cmd) || args[0] !== "${id}") process.exit(1)
`,
	)
	write(
		"ioreg",
		`#!/bin/sh
echo '+-o Root <class IORegistryEntry, id 0x100, retain 12>'
if [ -f attached ]; then
echo '  +-o Test <class IOUSBHostDevice, id 0x110, registered>
    "idProduct" = 10296
    "idVendor" = 3034
    "USB Serial Number" = "FAKE"'
fi
`,
	)
	write(
		"lsusb",
		`#!/bin/sh
echo 'Bus 001 Device 001: ID 1d6b:0002 Hub'
if [ -f attached ]; then echo 'Bus 099 Device 099: ID 0bda:2838 Fake'; fi
`,
	)
	if (attached) write("attached", "")
	if (busy) write("busy", "")
	write(
		"receiver",
		`#!/bin/sh
echo "$$ $*" >> calls
if [ -f busy ]; then echo "device busy" >&2; exit 1; fi
exec "${process.execPath}" -e '
const net = require("node:net")
const receiver = net.createServer(socket => {
	require("node:fs").appendFileSync("dials", "1")
	socket.on("error", () => {})
	socket.write(Buffer.concat([Buffer.from("RTL0"),Buffer.alloc(8)]))
	socket.write(Buffer.alloc(1024, 17))
})
const timer = setInterval(() => {
	if (!require("node:fs").existsSync("hold")) {
		clearInterval(timer)
		receiver.listen(Number(process.env.RTL_TCP_PORT), "127.0.0.1")
	}
}, 25)'
`,
	)
	write(
		"web/node_modules/vite/bin/vite.js",
		`
const fs = require("node:fs")
fs.writeFileSync("../web-pid", String(process.pid))
require("node:http").createServer((req,res)=>{
	fs.writeFileSync("../requested",process.env.WAVEKIT_WEB_API)
	if(!fs.existsSync("../ready")) res.writeHead(503)
	res.end("<html>test</html>")
}).listen(Number(process.argv.find(arg=>arg.startsWith("--port=")).slice(7)),"127.0.0.1")
`,
	)
	const listeners = await Promise.all(ports.map(reserved))
	const values = Object.fromEntries(
		ports.map((name, i) => [name, listeners[i]!.port]),
	) as Record<(typeof ports)[number], string>
	const held = listeners.find((_, i) => ports[i] === conflict)?.server
	for (const { server } of listeners) {
		if (server !== held)
			await new Promise<void>(resolve => server.close(() => resolve()))
	}
	const child = spawn(process.execPath, [script], {
		cwd: dir,
		env: {
			PATH: `${dir}:${process.env["PATH"]}`,
			WAVEKIT_STATE_DIR: path("data"),
			WAVEKIT_APP_CONFIG: "pi.yaml",
			DOCKER_ERROR: dockerError,
			HANG: hang ? "created" : "",
			INTERRUPT: interrupt ? "yes" : "",
			RTL_TCP_BIN: path("receiver"),
			...(busy ? {} : { RTL_TCP_GAIN: "30.5" }),
			RTL_TCP_SAMPLE_RATE: rate,
			RTL_TCP_FREQUENCY: "433920000",
			WAVEKIT_API_HOST: "0.0.0.0",
			...values,
			...(autoPort ? { RTL_TCP_PORT: undefined } : {}),
		},
		stdio: ["ignore", "pipe", "pipe"],
	})
	const done = once(child, "close")
	let output = ""
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", chunk => {
			output += String(chunk)
		})
	cleanup.push(async () => {
		child.kill("SIGINT")
		await done
		held?.close()
		rmSync(dir, { recursive: true, force: true })
	})
	const until = (check: () => boolean) =>
		vi.waitFor(() => expect(check(), output).toBe(true), { timeout: 25000 })
	return {
		read,
		write,
		path,
		output: () => output,
		values,
		child,
		done,
		held,
		until,
	}
}

it.each(ports)(
	"leaves an occupied %s alone before running Docker",
	async conflict => {
		const t = await trial({ conflict })
		expect(await t.done).toEqual([1, null])
		expect(t.output()).toContain(`Port ${t.values[conflict]}`)
		expect(t.output()).toContain(`PID ${process.pid}`)
		expect(t.output()).toContain(`set ${conflict} to a free port`)
		expect(t.held?.listening).toBe(true)
		expect(existsSync(t.path("commands"))).toBe(false)
		expect(existsSync(t.path("calls"))).toBe(false)
	},
)

it("keeps the bind error when the owner lookup fails", async () => {
	const t = await trial({ conflict: "WAVEKIT_WEB_PORT", lookupFailed: true })
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain("web app, WAVEKIT_WEB_PORT")
	expect(t.output()).toContain("unknown listener (EADDRINUSE)")
})

it("gives the API types build command before starting anything on a fresh checkout", async () => {
	const t = await trial({ missingTypes: true, attached: true })
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain("pnpm --filter @wavekit/api-types build")
	for (const file of ["commands", "calls", "web-pid"])
		expect(existsSync(t.path(file))).toBe(false)
})

it("rejects an unsupported rate before starting Docker", async () => {
	const t = await trial({ rate: "500000" })
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain("RTL_TCP_SAMPLE_RATE")
	expect(existsSync(t.path("commands"))).toBe(false)
})

it.each([
	[
		"No such image: wavekit:local-core",
		"docker build --target final-core -t wavekit:local-core .",
	],
	["Conflict: name already in use", "name already in use"],
])("does not claim a container on %s", async (dockerError, message) => {
	const t = await trial({ dockerError, attached: true })
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain(message)
	expect(t.read("commands")).not.toMatch(/^(rm|stop|wait) /m)
	expect(t.read("commands")).toMatch(/^run .*--pull=never/)
	expect(existsSync(t.path("calls"))).toBe(false)
})

it("bounds a hung run and recovers only the ID matching this launch label", async () => {
	const t = await trial({ hang: true })
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain("docker run timed out")
	const [run, ...recovery] = t.read("commands").trim().split("\n")
	const label = run!.match(/--label=(wavekit\.usb\.session=[a-f0-9-]{36})/)?.[1]
	expect(label).toBeDefined()
	expect(recovery).toEqual([
		`ps -a --no-trunc --format={{.ID}} {{.State}} --filter=label=${label}`,
		`rm ${id}`,
	])
}, 45000)

it("cleans up by ID on Ctrl-C during docker run", async () => {
	const t = await trial({ interrupt: true })
	expect(await t.done).toEqual([0, null])
	expect(t.read("commands").trim().split("\n").slice(1)).toEqual([`stop ${id}`])
	expect(existsSync(t.path("calls"))).toBe(false)
}, 20000)

it("isolates USB state, waits for the page and reconnects through the normal poller and source manager", async () => {
	const t = await trial({ autoPort: true })
	await t.until(
		() =>
			existsSync(t.path("requested")) &&
			t.output().includes("Waiting for the receiver"),
	)
	expect(t.output()).not.toContain("Open ")
	expect(t.read("requested")).toBe(
		`http://${host}:${t.values.WAVEKIT_API_PORT}`,
	)
	t.write("ready", "")
	await t.until(() =>
		t.output().includes(`Open http://${host}:${t.values.WAVEKIT_WEB_PORT}/`),
	)
	expect(t.output().match(/Open /g)).toHaveLength(1)
	const args = JSON.parse(t.read("args")) as string[]
	expect(args).toContain("--rm")
	expect(args).toContain("--name=wavekit-usb-app")
	expect(args.at(-1)).toBe("wavekit:local-core")
	expect(args.filter(a => a.endsWith(":/app/data"))).toEqual([
		expect.stringMatching(/\/data\/usb:\/app\/data$/),
	])
	expect(args.filter(a => a.endsWith(":/app/decoded_calls"))).toEqual([
		expect.stringMatching(/\/data\/usb\/decoded_calls:\/app\/decoded_calls$/),
	])
	expect(args.join(" ")).not.toContain("/app/fixtures")
	expect(t.read("data/source-feed.json")).toContain("pi-iq")
	expect(args.filter(a => a.startsWith("-p"))).toEqual(
		expect.arrayContaining(
			ports
				.slice(1, -1)
				.map(key => `-p127.0.0.1:${t.values[key]}:${t.values[key]}`),
		),
	)
	for (const arg of args.filter(a => a.startsWith("-e"))) {
		const [name, value] = arg.slice(2).split("=")
		vi.stubEnv(name!, value)
	}
	expect(process.env["WAVEKIT_CONFIG"]).toBe(
		"/app/config/docker-usb-bridge.yaml",
	)
	const config = loadConfig("config/docker-usb-bridge.yaml")
	expect(config.stateDir).toBe("/app/data")
	const source = config.sources[0]!
	expect(source).toMatchObject({
		id: "local-iq",
		host: "host.docker.internal",
		caps: { centerFreq: 433920000, sampleRate: 1024000 },
		tuner: { gainMode: "manual", gainDb: 30.5 },
	})
	expect(config.api.port).toBe(Number(t.values.WAVEKIT_API_PORT))
	expect(config.resources.sdrHostPoller).toMatchObject({
		enabled: true,
		pollIntervalMs: 1000,
	})
	const url = new URL(source.sdrHost!.apiUrl!)
	expect(url.hostname).toBe(source.host)
	url.hostname = host
	const logger = createLogger({ level: "fatal" })
	const poller = new SdrHostPoller(
		logger,
		[{ sourceId: source.id, apiUrl: url.origin }],
		config.resources.sdrHostPoller,
	)
	// Simulate port 1234 on a private ephemeral port. Never bind or dial the real one.
	const otherPort = Number(t.values.RTL_TCP_PORT)
	const contacted = vi.fn()
	const other = createServer(socket => {
		contacted()
		socket.destroy()
	})
	const manager = new SourceManager(logger)
	manager.on("error", vi.fn())
	cleanup.push(async () => {
		poller.stop()
		other.close()
		await manager.disconnectAll()
	})
	poller.on("error", vi.fn())
	poller.start()
	const port = source.port === 1234 ? otherPort : source.port
	await expect(manager.connect({ ...source, host, port })).rejects.toThrow()
	other.listen(otherPort, host)
	await once(other, "listening")
	const stream = manager.getStream(source.id)!
	stream.resume()
	const verdict = () =>
		sourceVerdict(
			manager.getStatus(source.id)!,
			poller.getStatus(source.id),
			Date.now(),
		).code
	await t.until(() => verdict() === "receiver-no-device")
	await t.until(() => manager.getStatus(source.id)!.reconnectAttempts >= 2)
	expect(contacted).not.toHaveBeenCalled()
	expect(source.port).toBeGreaterThanOrEqual(20000)
	expect(source.port).toBeLessThanOrEqual(40000)
	expect(existsSync(t.path("calls"))).toBe(false)
	t.write("hold", "")
	t.write("attached", "")
	await t.until(() => verdict() === "receiver-not-running")
	rmSync(t.path("hold"))
	await t.until(() => t.output().includes("rtl_tcp is running"))
	await t.until(() => verdict() === "ok")
	expect(t.read("calls")).toContain(
		`-a ${host} -p ${source.port} -s 1024000 -f 433920000 -g 30.5`,
	)
	expect(t.read("dials")).toBe("1")
	const pid = Number(t.read("calls").split(" ")[0])
	rmSync(t.path("attached"))
	await t.until(() => verdict() === "receiver-no-device")
	expect(() => process.kill(pid, 0)).toThrow()
	t.write("attached", "")
	await t.until(() => verdict() === "ok")
	expect(manager.getStream(source.id)).toBe(stream)
	expect(contacted).not.toHaveBeenCalled()
	const second = Number(t.read("calls").trim().split("\n")[1]?.split(" ")[0])
	expect(second).not.toBe(pid)
	poller.stop()
	t.child.kill("SIGINT")
	expect(await t.done).toEqual([0, null])
	expect(() => process.kill(second, 0)).toThrow()
	expect(() => process.kill(Number(t.read("web-pid")), 0)).toThrow()
	expect(t.read("commands").trim().split("\n").slice(1)).toEqual([
		`wait ${id}`,
		`stop ${id}`,
	])
}, 65000)

it("reports a web process exit and reaps only the owned receiver and container", async () => {
	const t = await trial({ attached: true })
	await t.until(
		() => existsSync(t.path("calls")) && existsSync(t.path("requested")),
	)
	const pid = Number(t.read("calls").split(" ")[0])
	process.kill(Number(t.read("web-pid")), "SIGTERM")
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain("Web app stopped (SIGTERM)")
	expect(t.read("commands")).toContain(`stop ${id}`)
	expect(() => process.kill(pid, 0)).toThrow()
}, 35000)

it("keeps the page up for a busy receiver, recovers on release and stops when the container exits", async () => {
	const t = await trial({ attached: true, busy: true })
	t.write("ready", "")
	await t.until(
		() =>
			t.output().includes("Open ") &&
			t.output().includes("Another program or driver"),
	)
	expect(t.output()).toContain("Will retry")
	expect(t.read("args")).toContain(
		`WAVEKIT_SOURCES_0_PORT=${t.values.RTL_TCP_PORT}`,
	)
	expect(t.read("calls")).toContain(` -p ${t.values.RTL_TCP_PORT} `)
	expect(t.read("args")).toContain("WAVEKIT_SOURCES_0_TUNER__GAIN_MODE=agc")
	expect(t.read("calls")).toContain(" -g 0 ")
	await t.until(() => t.read("calls").trim().split("\n").length === 2)
	rmSync(t.path("busy"))
	await t.until(() => t.output().includes("rtl_tcp is running"))
	expect(t.output().match(/Another program or driver/g)).toHaveLength(1)
	process.kill(Number(t.read("wait-pid")), "SIGUSR2")
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain("Core stopped (exit 7)")
	expect(t.read("commands")).not.toContain("stop ")
	expect(() => process.kill(Number(t.read("web-pid")), 0)).toThrow()
}, 75000)
