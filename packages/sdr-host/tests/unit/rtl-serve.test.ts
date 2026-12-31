import { spawn } from "node:child_process"
import { once } from "node:events"
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

const launcher = new URL("../../../../scripts/rtl-serve.mjs", import.meta.url)
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close()
})

function alive(pid: number) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

// Real sockets with invented USB listings. The ss fixture also covers Linux output on macOS.
async function trial({
	ids = [1],
	choice = "",
	diagnostic = "",
	mode = "listen",
	occupied = false,
	rate = "1024000",
	failCheck = "",
	unlisted = false,
} = {}) {
	const dir = mkdtempSync(join(tmpdir(), "wavekit-rtl-"))
	const server = createServer(socket => socket.destroy()).listen(0, "127.0.0.1")
	const connected = vi.fn()
	server.on("connection", connected)
	await once(server, "listening")
	const address = server.address()
	if (!address || typeof address === "string")
		throw new TypeError("Expected TCP address")
	const port = String(address.port)
	if (!occupied) {
		server.close()
		await once(server, "close")
	}
	const path = (name: string) => join(dir, name)
	const write = (name: string, value: string) =>
		writeFileSync(path(name), value, { mode: 0o755 })
	const lines = (name: string) =>
		existsSync(path(name))
			? readFileSync(path(name), "utf8").trim().split("\n")
			: []
	const mac = process.platform === "darwin" && mode !== "ss"
	const root = mac
		? "+-o Root <class IORegistryEntry, id 0x100, retain 12>"
		: "Bus 001 Device 001: ID 1d6b:0002 Hub"
	const radio = (id: number) =>
		mac
			? `  +-o Test <class IOUSBHostDevice, id 0x${id}, registered>
    "idProduct" = ${unlisted ? 12345 : 10296}
    "idVendor" = 3034`
			: `Bus 099 Device ${id}: ID 0bda:${unlisted ? "3039" : "2838"} Fake`
	const inventory = (...devices: number[]) =>
		write("listing", [root, ...devices.map(radio)].join("\n"))
	inventory(...ids)
	write(
		mac ? "ioreg" : "lsusb",
		"#!/bin/sh\necho poll >> polls\n/bin/cat listing\n",
	)
	if (mode === "ss")
		write(
			"ss",
			`#!/bin/sh
[ "$5" = ":${port}" ] || exit 2
if [ -f listening ]; then
	read -r pid rest < args
	printf 'LISTEN 0 1 127.0.0.1:${port} 0.0.0.0:* users:(("rtl_tcp",pid=%s,fd=4))\\n' "$pid"
fi
`,
		)
	if (failCheck) {
		const tool = mac ? "lsof" : "ss"
		write(
			tool,
			`#!/bin/sh
# The receiver can bind between this check and the real socket lookup.
# Keep the socket invisible until we can inject the post-bind failure.
if [ "${failCheck}" = after ] && [ ! -f listening ]; then exit ${mac ? 1 : 0}; fi
if [ ! -f failed ] && {
	{ [ "${failCheck}" = before ] && [ -f polls ]; } ||
	{ [ "${failCheck}" = after ] && [ -f listening ]; } ||
	{ [ "${failCheck}" = exit ] && [ -f exited ] && [ "$3" != "-p" ]; }
}; then
	touch failed
	echo 'temporary error' >&2
	exit 2
fi
PATH="$ORIGINAL_PATH" exec ${tool} "$@"
`,
		)
	}
	if (mode !== "missing")
		write(
			"receiver",
			`#!${process.execPath}
const fs = require("node:fs")
fs.appendFileSync("args", [process.pid, ...process.argv.slice(2)].join(" ") + "\\n")
fs.writeSync(2, process.env.DIAGNOSTIC)
if (process.env.MODE === "exit") { fs.writeFileSync("exited","yes"); process.exit(1) }
if (process.env.MODE === "wait") setInterval(() => {}, 500)
else require("node:net").createServer(socket => {
	fs.appendFileSync("connected", "1")
	socket.destroy()
}).listen(Number(process.env.RTL_TCP_PORT), "127.0.0.1", () => fs.writeFileSync("listening", "yes"))
`,
		)
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
			if (process.env.MODE === "ss") Object.defineProperty(process, "platform", {value:"linux"})
			if (process.env.MODE === "managed") {
				process.argv.push("--usb")
				process.send = () => true
			}
			const timeout = setTimeout
			globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 5000 ? 150 : ms, ...args)
			await import(${JSON.stringify(launcher.href)})
		`,
		],
		{
			cwd: dir,
			env: {
				PATH: mode === "no-tool" ? dir : `${dir}:${process.env["PATH"]}`,
				RTL_TCP_BIN: path("receiver"),
				RTL_TCP_PORT: port,
				RTL_TCP_DEVICE: choice,
				RTL_TCP_SAMPLE_RATE: rate,
				ORIGINAL_PATH: process.env["PATH"],
				RTL_TCP_FREQUENCY: "433920000",
				RTL_TCP_GAIN: "30.5",
				RTL_TCP_PPM: "-9",
				DIAGNOSTIC: diagnostic,
				MODE: mode,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	)
	const done = once(child, "close")
	let output = ""
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", data => {
			output += String(data)
		})
	const calls = () => lines("args")
	const pid = () => Number(calls().at(-1)?.split(" ")[0])
	const until = (check: () => boolean) =>
		vi.waitFor(() => expect(check(), output).toBe(true), { timeout: 25000 })
	cleanup.push(async () => {
		child.kill("SIGINT")
		await done
		if (server.listening) server.close()
		for (const call of calls()) {
			const receiver = Number(call.split(" ")[0])
			if (receiver > 0 && alive(receiver)) process.kill(receiver, "SIGKILL")
		}
		rmSync(dir, { recursive: true, force: true })
	})
	return {
		child,
		done,
		calls,
		pid,
		port,
		inventory,
		until,
		write,
		server,
		connected,
		output: () => output,
		dials: () => lines("connected").join(""),
		polls: () => lines("polls").length,
	}
}

it.each([
	{ choice: "", diagnostic: "", ids: [1] },
	{ choice: "1", diagnostic: "write failed with -9\n", ids: [1, 2] },
	{ choice: "Radio A", diagnostic: "device busy\n", ids: [1] },
	{ choice: "00000002", diagnostic: "", ids: [1, 2], mode: "ss" },
])(
	"waits for the socket with choice '$choice' and reaps on Ctrl-C",
	async options => {
		const t = await trial(options)
		await t.until(() => t.output().includes("running"))
		expect(t.output()).toBe(
			`[wavekit] rtl_tcp is running on 127.0.0.1:${t.port}. Run pnpm start:rtl in another terminal.\n`,
		)
		expect(t.calls()).toHaveLength(1)
		expect(t.calls()[0]).toContain(
			`-a 127.0.0.1 -p ${t.port} -s 1024000 -f 433920000 -g 30.5 -P -9 -d ${options.choice || "0"}`,
		)
		expect(t.dials()).toBe("")
		t.child.kill("SIGINT")
		expect(await t.done).toEqual([0, null])
		expect(alive(t.pid())).toBe(false)
	},
	30000,
)

it.each([
	{ mode: "listen", choice: "" },
	{ mode: "managed", choice: "Radio B" },
])(
	"waits on unlisted USB devices in $mode mode with choice '$choice'",
	async options => {
		const t = await trial({ ...options, unlisted: true })
		await t.until(() => t.output().includes("Waiting for the receiver"))
		expect(t.calls()).toEqual([])
	},
	30000,
)

it("retries an explicit serial after an unlisted device reattaches", async () => {
	const t = await trial({
		unlisted: true,
		choice: "Radio B",
		mode: "exit",
		diagnostic: "Access denied",
	})
	await t.until(() => t.output().includes("Access denied"))
	t.inventory(2)
	await t.until(() => t.calls().length === 2)
	expect(t.calls()[1]).toContain("-d Radio B")
}, 30000)

it("passes an unlisted radio's serial to rtl_tcp and ignores unrelated USB changes", async () => {
	const t = await trial({ unlisted: true, choice: "Radio B", ids: [1, 2] })
	await t.until(() => t.output().includes("running"))
	expect(t.calls()[0]).toContain("-d Radio B")
	const first = t.pid()
	t.inventory(2)
	const polls = t.polls()
	await t.until(() => t.polls() >= polls + 3)
	expect(t.calls()).toHaveLength(1)
	expect(alive(first)).toBe(true)
}, 30000)

it("still detects replacement of the only listed radio with an explicit serial", async () => {
	const t = await trial({ choice: "Radio B" })
	await t.until(() => t.output().includes("running"))
	const first = t.pid()
	t.inventory(3)
	await t.until(() => t.output().match(/running/g)?.length === 2)
	expect(alive(first)).toBe(false)
	expect(t.calls()).toHaveLength(2)
}, 30000)

it("waits for one radio, ignores failed listings and detects a fast replug", async () => {
	const t = await trial({ ids: [] })
	await t.until(() => t.output().includes("Waiting for the receiver"))
	t.inventory(1, 2)
	await t.until(() => t.output().includes("Unplug"))
	expect(t.calls()).toEqual([])
	t.inventory(1)
	await t.until(() => t.output().includes("running"))
	const first = t.pid()
	t.write("listing", "bad listing")
	const polls = t.polls()
	await t.until(() => t.polls() > polls + 2)
	expect(alive(first)).toBe(true)
	t.inventory(3)
	await t.until(() => t.output().match(/running/g)?.length === 2)
	expect(alive(first)).toBe(false)
	expect(t.calls()).toHaveLength(2)
}, 30000)

it.each([
	["usb_claim_interface error -6\n", "Another program or driver"],
	["usb_open error -3\n", "Access denied"],
	[
		"claimed by another program\nusb_claim_interface error -3\n",
		"Another program or driver",
	],
	[
		"usb_claim_interface error -3\n",
		process.platform === "darwin" ? "other SDR app first" : "Access denied",
	],
	["WARNING: Failed to set sample rate.\n", "RTL_TCP_SAMPLE_RATE"],
	["missing", "Cannot find rtl_tcp"],
])(
	"explains an exit with %s once",
	async (diagnostic, message) => {
		const t = await trial({
			diagnostic,
			mode: diagnostic === "missing" ? "missing" : "exit",
		})
		await t.until(() => t.output().includes(message))
		const polls = t.polls()
		await t.until(() => t.polls() >= polls + 3)
		expect(t.output()).not.toContain("running")
		expect(t.output().includes("Will retry")).toBe(
			message === "Another program or driver",
		)
		expect(t.calls()).toHaveLength(diagnostic === "missing" ? 0 : 1)
	},
	30000,
)

it("ignores a listening banner, bounds the wait and shortens the last line", async () => {
	const t = await trial({
		mode: "wait",
		diagnostic: "listening...\n" + "x".repeat(500) + " last detail",
	})
	await t.until(() => t.output().includes("last detail"))
	expect(t.output()).not.toContain("running")
	expect(t.output().length).toBeLessThan(400)
	expect(alive(t.pid())).toBe(false)
}, 30000)

it("names an existing listener even with no dongle and leaves it alone", async () => {
	const t = await trial({ occupied: true, ids: [] })
	await t.until(() => t.output().includes(`PID ${process.pid}`))
	expect(t.output()).toContain(t.port)
	expect(t.output()).toContain("RTL_TCP_PORT")
	expect(t.server.listening).toBe(true)
	expect(t.connected).not.toHaveBeenCalled()
	expect(t.calls()).toEqual([])
}, 30000)

it("names the missing socket tool before opening a radio", async () => {
	const t = await trial({ mode: "no-tool" })
	await t.until(() =>
		t.output().includes(process.platform === "darwin" ? "lsof" : "ss "),
	)
	expect(t.calls()).toEqual([])
}, 30000)

it.each(["SIGHUP", "closed output"] as const)(
	"reaps on %s",
	async cause => {
		const t = await trial()
		if (cause === "closed output") t.child.stdout.destroy()
		else {
			await t.until(() => t.output().includes("running"))
			t.child.kill(cause)
		}
		await t.done
		expect(t.calls()).toHaveLength(1)
		expect(alive(t.pid())).toBe(false)
	},
	30000,
)

it("rejects a rate in the RTL2832U gap before opening the receiver", async () => {
	const t = await trial({ rate: "500000" })
	expect(await t.done).toEqual([1, null])
	expect(t.output()).toContain("RTL_TCP_SAMPLE_RATE")
	expect(t.calls()).toEqual([])
})

it.each(["before", "after"])(
	"retries a failed socket check %s launch",
	async failCheck => {
		const t = await trial({ failCheck })
		await t.until(() => t.output().includes("running"))
		expect(t.output().match(/Cannot check port/g)).toHaveLength(1)
		expect(t.calls()).toHaveLength(1)
		expect(t.dials()).toBe("")
		const socket = connect(Number(t.port), "127.0.0.1")
		await once(socket, "close")
		expect(t.dials()).toBe("1")
	},
	30000,
)

it("keeps the exit reason and retries when the port lookup fails", async () => {
	const t = await trial({
		mode: "exit",
		diagnostic: "lost device",
		failCheck: "exit",
	})
	await t.until(() => t.calls().length >= 2)
	expect(t.output()).toContain("lost device Will retry")
	expect(t.output()).not.toContain("Cannot check port")
}, 30000)
