import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { WebSocket, WebSocketServer } from "ws"
import { chromiumPath, loopbackPort } from "./browser.ts"
import { chromium, type Page } from "playwright-core"
import {
	panelOfRoute,
	readLoadFailures,
	settleLoadFailures,
	stats,
	viewOfRoute,
} from "./panel-check.ts"
import {
	CannotRun,
	DEVICE_NAME,
	Pairing,
	formatReport,
	insideRepository,
	lookHealthy,
	pageHealthy,
	pageErrors,
	waitForTrace,
	parseActions,
	parseOptions,
	readToken,
	summaryLine,
	ABORT_RESTORE_MS,
	AbortHooks,
	TARGET_BODY_MAX,
	dropForeignListeners,
	endOnce,
	foreignListeners,
	giveUp,
	installCrashHandlers,
	listenerSnapshot,
	relayCoreSockets,
	run,
	startDevServer,
	targetDeadline,
	targetProxyFilter,
	targetPlan,
	type Look,
} from "./ui-check.ts"
import { buildMockServer } from "../../mock/server.ts"
import { SCENARIOS, TargetWriteGuard } from "./nav-scenarios.ts"
import { LOOPBACK } from "./harness.ts"

const repository = fileURLToPath(new URL("../../../", import.meta.url))
const TOKEN = "t".repeat(43)

const look = (over: Partial<Look> = {}): Look => ({
	health: {
		rendererKind: "webgl2",
		rendererThread: "worker",
		reason: null,
		framesReceived: 412,
		framesDrawn: 410,
		link: "live",
		lastError: null,
	},
	traceDrawn: true,
	waterfall: "moving",
	framesAdvancing: true,
	notes: [],
	chips: [],
	...over,
})

describe("ui-check options", () => {
	afterEach(() => {
		delete process.env["WAVEKIT_UI_CHECK_LIVE"]
	})

	it("defaults to the fake core and a software GPU", () => {
		expect(parseOptions([])).toMatchObject({
			target: "fake",
			gpu: "software",
			route: "",
			screenshot: false,
			actions: [],
		})
	})

	it("reads a route, the GPU mode and scripted actions", () => {
		expect(
			parseOptions([
				"--route=#/scanner",
				"--gpu=off",
				"--screenshot",
				"--do=pause,wait:5,resume,retune:100.2e6",
			]),
		).toMatchObject({
			route: "#/scanner",
			gpu: "off",
			screenshot: true,
			actions: [
				{ name: "pause", value: null },
				{ name: "wait", value: 5 },
				{ name: "resume", value: null },
				{ name: "retune", value: 100_200_000 },
			],
		})
	})

	it("drives the naming flow on the fake target, on the Messages link", () => {
		const o = parseOptions(["--flow=naming"])
		expect(o.flow).toBe("naming")
		expect(o.route).toBe("#/messages")
		expect(parseOptions(["--flow=naming", "--route=#/messages"]).route).toBe(
			"#/messages",
		)
		for (const argv of [
			["--flow=naming", "--route=#/scanner"],
			["--flow=naming", "--seed-recordings=5"],
			["--flow=naming", "--measure", "--route=#/recordings"],
		])
			expect(() => parseOptions(argv)).toThrow(CannotRun)
	})

	it("drives the Listen and play flows on the fake target alone", () => {
		expect(parseOptions([]).flow).toBeNull()
		expect(parseOptions(["--flow=listen"]).flow).toBe("listen")
		expect(parseOptions(["--flow=notices"]).flow).toBe("notices")
		expect(parseOptions(["--flow=play"]).flow).toBe("play")
		expect(parseOptions(["--flow=hints"]).flow).toBe("hints")
		for (const argv of [
			["--flow=hints", "--seed-recordings=5"],
			["--flow=scan"],
			["--flow"],
			["--flow=listen", "--seed-recordings=5"],
			["--flow=notices", "--measure", "--route=#/recordings"],
			["--flow=play", "--measure", "--route=#/recordings"],
		])
			expect(() => parseOptions(argv)).toThrow(CannotRun)
		process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		expect(() =>
			parseOptions([
				"--target=live",
				"--url=http://127.0.0.1:1/",
				"--flow=listen",
			]),
		).toThrow(/--target=fake/)
		expect(() =>
			parseOptions([
				"--target=live",
				"--url=http://127.0.0.1:1/",
				"--flow=play",
			]),
		).toThrow(/--target=fake/)
	})

	it("runs band navigation scenarios on the fake target alone, at the mock latencies asked", () => {
		expect(parseOptions([])).toMatchObject({
			scenarios: [],
			retuneMs: [250],
			frameLagMs: 0,
			centreErrorShare: 0,
			secondActor: null,
			scanHops: null,
		})
		expect(
			parseOptions([
				"--scenario=drag-3-spans",
				"--centre-error-share=0.3",
				"--second-actor=3000:250000",
				"--scan-hops=161000000,162000000@1500",
			]),
		).toMatchObject({
			centreErrorShare: 0.3,
			secondActor: { everyMs: 3000, stepHz: 250_000 },
			scanHops: { frequenciesHz: [161_000_000, 162_000_000], dwellMs: 1500 },
		})
		const all = parseOptions(["--scenario=all", "--retune-ms=50,250,400"])
		expect(all.scenarios).toHaveLength(9)
		expect(all.retuneMs).toEqual([50, 250, 400])
		expect(
			parseOptions(["--scenario=pinch,wheel-zoom", "--frame-lag-ms=120"]),
		).toMatchObject({ scenarios: ["pinch", "wheel-zoom"], frameLagMs: 120 })
		for (const argv of [
			["--scenario=fling"],
			["--scenario=pinch", "--built"],
			["--scenario=pinch", "--flow=listen"],
			["--scenario=pinch", "--do=pause"],
			["--retune-ms=fast"],
			["--retune-ms=-5"],
			["--centre-error-share=1.5"],
			["--centre-error-share=-0.1"],
			["--second-actor=0:1000"],
			["--second-actor=100:0"],
			["--second-actor=fast"],
			["--scan-hops=161000000@0"],
			["--scan-hops=@100"],
		])
			expect(() => parseOptions(argv)).toThrow(CannotRun)
	})

	it("target mode: --target=<core URL> runs scenarios only, with no knob, behind an explicit opt-in", () => {
		const url = "http://127.0.0.1:45678"
		// without the opt-in it refuses
		expect(() =>
			parseOptions(["--scenario=retune-100", `--target=${url}`]),
		).toThrow(/WAVEKIT_UI_CHECK_LIVE=1/)
		process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		expect(
			parseOptions([
				"--scenario=retune-100,pinch",
				`--target=${url}`,
				"--retune-count=7",
			]),
		).toMatchObject({
			target: "core",
			targetUrl: url,
			scenarios: ["retune-100", "pinch"],
			retuneCount: 7,
			knobFlags: [],
		})
		// the fake target stays the default: no --target, no target mode
		expect(parseOptions(["--scenario=retune-100"]).target).toBe("fake")
		for (const [argv, why] of [
			[[`--target=${url}`], /--scenario only/],
			[
				["--scenario=pinch", `--target=${url}`, "--retune-ms=250"],
				/--retune-ms/,
			],
			[
				["--scenario=pinch", `--target=${url}`, "--frame-lag-ms=50"],
				/--frame-lag-ms/,
			],
			[
				["--scenario=pinch", `--target=${url}`, "--centre-error-share=0.5"],
				/--centre-error-share/,
			],
			[
				["--scenario=pinch", `--target=${url}`, "--second-actor=500:25000"],
				/--second-actor/,
			],
			[
				["--scenario=pinch", `--target=${url}`, "--scan-hops=161000000@500"],
				/--scan-hops/,
			],
			[
				["--scenario=pinch", `--target=${url}`, "--do=pause"],
				/takes --scenario/,
			],
			[
				["--scenario=pinch", `--target=${url}`, "--flow=listen"],
				/--target=fake alone/,
			],
			[
				["--scenario=pinch", `--target=${url}`, "--route=#/scanner"],
				/takes --scenario/,
			],
			// loopback alone: never a LAN host, a remote one, or https to one
			[
				["--scenario=pinch", "--target=http://192.0.2.1:9000"],
				/a core on this machine/,
			],
			[
				["--scenario=pinch", "--target=http://10.0.0.5:8080"],
				/never a LAN or remote host/,
			],
			[
				["--scenario=pinch", "--target=https://core.example.org"],
				/a core on this machine/,
			],
			[
				["--scenario=pinch", "--target=http://host.docker.internal:9000"],
				/a core on this machine/,
			],
			[
				["--scenario=pinch", "--target=http://127.0.0.2:45678"],
				/a core on this machine/,
			],
			[
				["--scenario=retune-100", `--target=${url}`, "--retune-count=201"],
				/up to 200/,
			],
			[["--scenario=pinch", `--target=${url}`, "--retune-count=0"], /1 to 500/],
		] as const)
			expect(() => parseOptions([...argv])).toThrow(why)
	})

	it("target mode prints what it will do before it starts", () => {
		process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		const plan = targetPlan(
			parseOptions([
				"--scenario=retune-100,external-retune-mid-drag,click-near-edge",
				"--target=http://127.0.0.1:45678/x",
				"--retune-count=12",
			]),
		)
		expect(plan).toContain("ui-check target mode: http://127.0.0.1:45678")
		expect(plan).toContain("The harness sends GET requests only")
		expect(plan).toContain("every tune and reset is a UI gesture")
		expect(plan).toContain(
			"the page sends its tune commands itself (POST /api/tuner/<source>/frequency, PATCH /api/live-audio/config)",
		)
		expect(plan).toContain("then 12 clicks on the plot")
		expect(plan).toContain(
			"  - external-retune-mid-drag: skipped (unsupported in target mode)",
		)
		expect(plan).toContain("  - click-near-edge: a click at 98 %")
		expect(plan).toContain("It ends by typing the start tuning back")
		expect(plan).toContain(
			"It does not start while a scan, sweep or hunt owns the receiver",
		)
		expect(plan).toContain("any other is blocked and fails its scenario")
		expect(plan).toContain("On a signal or the deadline it stops the gestures")
		// 2 scenarios run (one skipped), 12 clicks: 180 + 240 + 38.4 + 120 s
		expect(plan).toContain(
			"Retunes: at most 200; deadline 578 s = start 180 s + 2 scenario(s) × 120 s + 12 click(s) × 3.2 s + final restore 120 s.",
		)
		for (const host of ["localhost:1", "[::1]:1"])
			expect(
				parseOptions(["--scenario=pinch", `--target=http://${host}`]).target,
			).toBe("core")
	})

	it("target mode's deadline holds the longest run it takes", () => {
		process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		const all = parseOptions([
			`--scenario=${[...SCENARIOS, "retune-100"].join(",")}`,
			"--target=http://127.0.0.1:45678",
			"--retune-count=200",
		])
		// 8 scenarios run (external-retune-mid-drag skipped) + retune-100, 200 clicks
		expect(targetDeadline(all).ms).toBe(
			180_000 + 9 * 120_000 + 200 * 3200 + 120_000,
		)
	})

	it("refuses what it does not know", () => {
		for (const argv of [
			["--target=prod"],
			["--gpu=fast"],
			["--route=/scanner"],
			["--do=explode"],
			["--do=retune"],
			["--do=pause:3"],
			["--token=abc"],
			["--url=http://127.0.0.1:1/"],
			["--token-file=/x"],
		])
			expect(() => parseOptions(argv)).toThrow(CannotRun)
		expect(() => parseActions("wait:-1")).toThrow(CannotRun)
	})

	it("seeds recordings and measures a panel on the fake target only", () => {
		expect(
			parseOptions([
				"--route=#/recordings",
				"--seed-recordings=10000",
				"--measure",
			]),
		).toMatchObject({ seedRecordings: 10_000, measure: true, built: false })
		expect(parseOptions(["--built"]).built).toBe(true)
		expect(parseOptions([])).toMatchObject({
			seedRecordings: 0,
			measure: false,
		})
		for (const argv of [
			["--seed-recordings=0"],
			["--seed-recordings=50001"],
			["--seed-recordings=many"],
			["--measure"],
			["--route=#/settings", "--measure"],
		])
			expect(() => parseOptions(argv)).toThrow(CannotRun)
		process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		expect(() =>
			parseOptions([
				"--target=live",
				"--url=http://127.0.0.1:1/",
				"--seed-recordings=5",
			]),
		).toThrow(/--target=fake/)
		const live = [
			"--target=live",
			"--url=http://127.0.0.1:1/",
			"--route=#/recordings",
			"--measure",
		]
		expect(() => parseOptions(live)).toThrow(/--allow=measure/)
		expect(parseOptions([...live, "--allow=measure"])).toMatchObject({
			measure: true,
			allowMeasure: true,
			allow: [],
		})
		expect(parseOptions([...live, "--allow=pause,measure"]).allow).toEqual([
			"pause",
		])
	})

	it("names the panel a route opens", () => {
		expect(panelOfRoute("#/recordings")).toBe("Recordings")
		expect(panelOfRoute("#/activity/x?view=map")).toBe("Activity")
		expect(panelOfRoute("#/settings")).toBeNull()
		expect(panelOfRoute("")).toBeNull()
		expect(viewOfRoute("#/recordings?view=messages")).toBe("#/messages")
		expect(viewOfRoute("#/recordings")).toBe("#/")
		expect(stats([3, 1, null, 2])).toEqual({ runs: 3, p50: 2, p95: 3, max: 3 })
		expect(stats([])).toEqual({ runs: 0, p50: null, p95: null, max: null })
	})

	it("keeps the live target for the session that owns the live core", () => {
		const live = ["--target=live", "--url=http://127.0.0.1:1/"]
		expect(() => parseOptions(live)).toThrow(/WAVEKIT_UI_CHECK_LIVE=1/)
		process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		expect(() => parseOptions(["--target=live"])).toThrow(/--url/)
		expect(parseOptions(live)).toMatchObject({ target: "live" })
		// every action on the live target must be allowed by name; waiting changes nothing
		expect(() => parseOptions([...live, "--do=pause,wait:1"])).toThrow(
			/--allow: pause/,
		)
		expect(
			parseOptions([
				...live,
				"--do=pause,wait:1,resume",
				"--allow=pause,resume",
			]).actions,
		).toHaveLength(3)
	})
})

describe("ui-check: the address the token goes to", () => {
	afterEach(() => {
		delete process.env["WAVEKIT_UI_CHECK_LIVE"]
	})

	it("takes https anywhere and plain http on this machine only", () => {
		process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
		for (const url of [
			"http://127.0.0.1:1/",
			"http://localhost:1/",
			"http://[::1]:1/",
			"https://radio.example/",
		])
			expect(parseOptions(["--target=live", `--url=${url}`]).url).toBe(url)
		for (const url of [
			"http://radio.example/",
			"http://192.0.2.7:5199/",
			"http://localhost.example/",
			"ftp://127.0.0.1/",
			"not a url",
		])
			expect(() => parseOptions(["--target=live", `--url=${url}`])).toThrow(
				CannotRun,
			)
	})
})

describe("ui-check: a device it paired is revoked however the run ends", () => {
	const DEVICE = `device_${"d".repeat(43)}`
	function pairing(over: Partial<Pairing> = {}) {
		const log: string[] = []
		const p = new Pairing()
		p.submitted = true
		p.deviceId = DEVICE
		p.machinePost = async (path, body) => {
			log.push(`machine ${path} ${JSON.stringify(body)}`)
			return 200
		}
		p.machineHolds = async () => false
		p.logout = async () => {
			log.push("logout")
			return true
		}
		Object.assign(p, over)
		return { p, log }
	}

	it("revokes through the machine route, by device id, without the browser", async () => {
		const { p, log } = pairing({ logout: null })
		expect(await p.revoke()).toBe(true)
		expect(p.revoked).toBe(true)
		expect(log).toEqual([
			`machine /api/access/machine/devices/revoke {"deviceId":"${DEVICE}"}`,
		])
	})

	it("revokes once, however many endings ask (the finally, a signal, the deadline)", async () => {
		const { p, log } = pairing()
		expect(await Promise.all([p.revoke(), p.revoke(), p.revoke()])).toEqual([
			true,
			true,
			true,
		])
		expect(log).toHaveLength(1)
	})

	it("reads the device id late when the run stopped between the submit and the read", async () => {
		const { p, log } = pairing({
			deviceId: null,
			readDeviceId: async () => DEVICE,
		})
		expect(await p.revoke()).toBe(true)
		expect(log[0]).toContain(DEVICE)
	})

	it("falls back to signing the page out when the machine route refuses or still lists the device", async () => {
		const refused = pairing({ machinePost: async () => 403 })
		expect(await refused.p.revoke()).toBe(true)
		expect(refused.log).toEqual(["logout"])
		const listed = pairing({ machineHolds: async () => true })
		expect(await listed.p.revoke()).toBe(true)
		expect(listed.log.at(-1)).toBe("logout")
	})

	it("says false when nothing could take the device back, and null when nothing was paired", async () => {
		const stuck = pairing({
			machinePost: async () => {
				throw new Error("core gone")
			},
			logout: async () => {
				throw new Error("browser gone")
			},
		})
		expect(await stuck.p.revoke()).toBe(false)
		expect(stuck.p.revoked).toBe(false)
		const none = new Pairing()
		expect(await none.revoke()).toBeNull()
		expect(none.revoked).toBeNull()
	})
})

describe("ui-check credentials and paths", () => {
	it("reads the machine token from a file or from an access directory, and never repeats it", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wavekit-ui-check-test-"))
		try {
			const file = join(dir, "machine-token")
			await writeFile(file, `${TOKEN}\n`)
			expect(await readToken({ tokenFile: file, accessDir: null })).toBe(TOKEN)
			expect(await readToken({ tokenFile: null, accessDir: dir })).toBe(TOKEN)
			await writeFile(file, "not a token\n")
			const refusal = await readToken({
				tokenFile: file,
				accessDir: null,
			}).catch((error: unknown) => error)
			expect(refusal).toBeInstanceOf(CannotRun)
			expect((refusal as Error).message).not.toContain("not a token")
			await expect(
				readToken({ tokenFile: join(dir, "missing"), accessDir: null }),
			).rejects.toThrow(CannotRun)
			await expect(
				readToken({ tokenFile: null, accessDir: null }),
			).rejects.toThrow(/--token-file/)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("knows a path inside the repository, existing or not", async () => {
		expect(await insideRepository(join(repository, "web"))).toBe(true)
		expect(
			await insideRepository(join(repository, "web", "new", "shots")),
		).toBe(true)
		expect(await insideRepository(join(tmpdir(), "wavekit-ui-check-x"))).toBe(
			false,
		)
		expect(await insideRepository(dirname(repository.replace(/\/$/, "")))).toBe(
			false,
		)
	})
})

describe("ui-check report", () => {
	it("reads a look in one line", () => {
		expect(summaryLine(look())).toBe(
			"spectrum: webgl2, 412 frames received, 410 drawn, waterfall moving",
		)
		expect(
			summaryLine(
				look({
					health: {
						rendererKind: "canvas2d",
						rendererThread: "worker",
						reason: "no WebGL2",
						framesReceived: 9,
						framesDrawn: 0,
						link: "live",
						lastError: null,
					},
					traceDrawn: false,
					waterfall: "empty",
				}),
			),
		).toBe(
			"spectrum: canvas2d (no WebGL2), 9 frames received, 0 drawn, waterfall empty, trace NOT drawn",
		)
		expect(summaryLine(look({ health: null }))).toContain("no health readout")
	})

	it("is healthy only with a renderer, a drawn trace, advancing frames and a moving waterfall", () => {
		expect(lookHealthy(look())).toBe(true)
		expect(lookHealthy(look({ traceDrawn: false }))).toBe(false)
		expect(lookHealthy(look({ waterfall: "still" }))).toBe(false)
		expect(lookHealthy(look({ framesAdvancing: false }))).toBe(false)
		expect(lookHealthy(look({ health: null }))).toBe(false)
	})

	it("prints one section per line, as JSON", () => {
		const text = formatReport({ healthy: true, target: { kind: "fake" } })
		expect(text.split("\n")).toEqual([
			"{",
			'  "healthy": true,',
			'  "target": {"kind":"fake"}',
			"}",
		])
		expect(JSON.parse(text)).toEqual({
			healthy: true,
			target: { kind: "fake" },
		})
	})
})

const browser =
	process.env["WAVEKIT_BROWSER_SMOKE"] === "1" && chromiumPath() !== null

// The command itself, end to end, as an agent runs it.
describe.skipIf(!browser)("node scripts/ui-check.mjs --target=fake", () => {
	it("pairs, reports a healthy spectrum, saves a screenshot outside the repository and signs out", async () => {
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[join(repository, "scripts", "ui-check.mjs"), "--screenshot"],
			{ timeout: 400_000, maxBuffer: 4 * 1024 * 1024 },
		)
		const report = JSON.parse(stdout) as {
			healthy: boolean
			summary: string
			access: Record<string, unknown>
			spectrum: Look
			screenshots: string[]
		}
		const shot = report.screenshots[0] ?? ""
		try {
			expect(report.healthy).toBe(true)
			expect(report.summary).toMatch(
				/^spectrum: webgl2, \d+ frames received, \d+ drawn, waterfall moving$/,
			)
			expect(report.access).toEqual({
				mode: "protected",
				pairedBefore: false,
				pairedByRun: true,
				device: DEVICE_NAME,
				revokedAtEnd: true,
			})
			expect(existsSync(shot)).toBe(true)
			expect(await insideRepository(shot)).toBe(false)
		} finally {
			if (shot)
				await rm(dirname(dirname(shot)), { recursive: true, force: true })
		}
	}, 420_000)

	it("revokes the device when the run fails right after pairing, and says so in its report", async () => {
		const outcome = await promisify(execFile)(
			process.execPath,
			[join(repository, "scripts", "ui-check.mjs")],
			{
				timeout: 400_000,
				maxBuffer: 4 * 1024 * 1024,
				env: { ...process.env, WAVEKIT_UI_CHECK_FAULT: "after-pairing" },
			},
		).then(
			() => ({ code: 0, stdout: "" }),
			(error: { code?: number; stdout?: string }) => ({
				code: error.code ?? -1,
				stdout: error.stdout ?? "",
			}),
		)
		expect(outcome.code).toBe(2)
		// revokedAtEnd is true only after the machine route answered and the core no longer lists the device
		expect(JSON.parse(outcome.stdout)).toEqual({
			healthy: false,
			cannotRun: "ui-check failed: fault injected after pairing",
			revokedAtEnd: true,
		})
	}, 420_000)
})

describe("ui-check: a signal ends the run through giveUp alone", () => {
	it("finds and removes the signal and stdin-end listeners a library added, and keeps the ones before", () => {
		const ours = () => undefined
		process.on("SIGHUP", ours)
		try {
			const before = listenerSnapshot()
			expect(foreignListeners(before)).toEqual([])
			// what Vite's dev server and Playwright's launch (with its handlers on) add
			const library = () => undefined
			const onEnd = () => undefined
			process.once("SIGTERM", library)
			process.on("SIGINT", library)
			process.stdin.on("end", onEnd)
			expect(foreignListeners(before).sort()).toEqual(
				["SIGINT", "SIGTERM", "stdin end"].sort(),
			)
			expect(dropForeignListeners(before).sort()).toEqual(
				["SIGINT", "SIGTERM", "stdin end"].sort(),
			)
			expect(foreignListeners(before)).toEqual([])
			expect(process.listeners("SIGTERM")).not.toContain(library)
			expect(process.listeners("SIGINT")).not.toContain(library)
			expect(process.stdin.listeners("end")).not.toContain(onEnd)
			expect(process.listeners("SIGHUP")).toContain(ours)
		} finally {
			process.off("SIGHUP", ours)
		}
	})
})

describe("ui-check target mode: the /ws relay", () => {
	it("relays the core's messages, passes the page's subscriptions and blocks anything else", async () => {
		// a stand-in core and a stand-in dev server, both on ephemeral loopback ports this test owns
		const core = new WebSocketServer({ host: LOOPBACK, port: 0 })
		await new Promise<void>(resolve => core.once("listening", resolve))
		const received: string[] = []
		let corePath = ""
		core.on("connection", (socket, request) => {
			corePath = request.url ?? ""
			socket.on("message", data => {
				received.push(String(data))
			})
			socket.send(JSON.stringify({ type: "hello" }))
		})
		const dev: Server = createServer()
		await new Promise<void>(resolve => dev.listen(0, LOOPBACK, resolve))
		const guard = new TargetWriteGuard()
		const stop = relayCoreSockets(
			dev,
			`http://${LOOPBACK}:${(core.address() as AddressInfo).port}`,
			guard,
		)
		const page = new WebSocket(
			`ws://${LOOPBACK}:${(dev.address() as AddressInfo).port}/ws?x=1`,
		)
		try {
			const hello = await new Promise<string>((resolve, reject) => {
				page.once("message", data => resolve(String(data)))
				page.once("error", reject)
			})
			expect(hello).toBe('{"type":"hello"}')
			expect(corePath).toBe("/ws?x=1")
			const subscribe = JSON.stringify({
				type: "subscribe",
				channels: ["tuner"],
			})
			page.send(JSON.stringify({ type: "tune", hz: 1 }))
			page.send(Buffer.from([1, 2]))
			page.send(subscribe)
			const began = Date.now()
			while (received.length === 0 && Date.now() - began < 5000)
				await new Promise(resolve => setTimeout(resolve, 20))
			expect(received).toEqual([subscribe])
			expect(guard.routedSockets).toBe(1)
			expect(guard.take().map(b => `${b.label}: ${b.why}`)).toEqual([
				"WS tune: message type tune is not a subscription",
				"WS message: binary frame",
			])
			// the core closing ends the page's socket with its code
			const closed = new Promise<number>(resolve =>
				page.once("close", code => resolve(code)),
			)
			for (const socket of core.clients) socket.close(4001, "bye")
			expect(await closed).toBe(4001)
		} finally {
			page.terminate()
			stop()
			await new Promise<void>(resolve => dev.close(() => resolve()))
			await new Promise<void>(resolve => core.close(() => resolve()))
		}
	})
})

describe("ui-check target mode: an abort and a busy receiver", () => {
	afterEach(() => {
		delete process.env["WAVEKIT_UI_CHECK_LIVE"]
	})

	it("an abort runs the restore hook before the revoke, the report and exit 2", async () => {
		const order: string[] = []
		const aborts = new AbortHooks()
		const off = aborts.add(async () => {
			order.push("restore")
			return { via: "abort", ok: true }
		})
		const pairing = new Pairing()
		pairing.revoke = async () => {
			order.push("revoke")
			return null
		}
		let written = ""
		let code: number | null = null
		await giveUp(
			"Interrupted",
			pairing,
			aborts,
			text => {
				order.push("report")
				written += text
			},
			c => {
				order.push("exit")
				code = c
			},
		)
		expect(order).toEqual(["restore", "revoke", "report", "exit"])
		expect(code).toBe(2)
		expect(written).toContain('"restoreOnAbort": [{"via":"abort","ok":true}]')
		off()
		expect(aborts.size).toBe(0)
	})

	it("an abort's restore is bounded: past the bound the report says to restore by hand", async () => {
		expect(ABORT_RESTORE_MS).toBeLessThanOrEqual(30_000)
		const aborts = new AbortHooks()
		aborts.add(() => new Promise(() => undefined))
		await expect(aborts.run(20)).resolves.toEqual({
			results: [],
			timedOut: true,
		})
		aborts.add(async () => {
			throw new Error("page gone")
		})
		const failing = new AbortHooks()
		failing.add(async () => {
			throw new Error("page gone")
		})
		await expect(failing.run(1000)).resolves.toEqual({
			results: [{ error: "page gone" }],
			timedOut: false,
		})
	})

	it("a failed view fails the default look and a successful flow", () => {
		expect(pageHealthy(look(), [])).toBe(true)
		const failed = ["Could not load Activity: 401 Try again"]
		expect(pageHealthy(look(), failed)).toBe(false)
		expect(pageHealthy(look(), failed, true)).toBe(false)
		expect(pageHealthy(look({ health: null }), [], true)).toBe(true)
		expect(pageHealthy(look(), [], false)).toBe(false)
	})

	it("ignores late failures of pairing requests and counts new requests", async () => {
		const events = new EventEmitter()
		const main = {}
		const page = Object.assign(events, {
			mainFrame: () => main,
			waitForEvent: async (
				_name: string,
				opts: { predicate(frame: object): boolean },
			) => {
				expect(opts.predicate({})).toBe(false)
				// history.replaceState before the reload
				expect(opts.predicate(main)).toBe(false)
				events.emit("request", {
					isNavigationRequest: () => true,
					frame: () => main,
				})
				expect(opts.predicate(main)).toBe(true)
				return main
			},
		})
		const { failed, pairedDocument } = pageErrors(page as unknown as Page)
		const request = {
			url: () => "http://rx/api/access/session",
			method: () => "GET",
			failure: () => null,
			isNavigationRequest: () => false,
		}
		events.emit("request", request)
		await pairedDocument()
		events.emit("requestfailed", request)
		expect(failed.size).toBe(0)
		const next = { ...request }
		events.emit("request", next)
		events.emit("response", { request: () => next, status: () => 500 })
		expect([...failed]).toEqual([["GET /api/access/session 500", 1]])
	})

	it.each(["before", "after"])(
		"keeps the pairing reload's own failure when it arrives %s the new document",
		async when => {
			const events = new EventEmitter()
			const main = {}
			const reload = {
				url: () => "http://rx/",
				method: () => "GET",
				failure: () => null,
				isNavigationRequest: () => true,
				frame: () => main,
			}
			const fail = () =>
				events.emit("response", { request: () => reload, status: () => 503 })
			const page = Object.assign(events, {
				mainFrame: () => main,
				waitForEvent: async (
					_name: string,
					opts: { predicate(frame: object): boolean },
				) => {
					events.emit("request", reload)
					if (when === "before") fail()
					expect(opts.predicate(main)).toBe(true)
					if (when === "after") fail()
				},
			})
			const { failed, pairedDocument } = pageErrors(page as unknown as Page)
			failed.set("old", 1)
			await pairedDocument()
			expect([...failed]).toEqual([["GET / 503", 1]])
		},
	)

	it.skipIf(chromiumPath() === null)(
		"keeps early errors from the paired document and waits for its delayed canvas",
		async () => {
			const browser = await chromium.launch({
				executablePath: chromiumPath() ?? "",
				headless: true,
				args: ["--disable-gpu"],
			})
			try {
				const page = await browser.newPage()
				const html = `<script>
					if (history.state) throw new Error("new bundle")
					globalThis.pair = () => {
						history.replaceState({ paired: true }, "")
						setTimeout(() => location.reload(), 100)
					}
				</script>`
				await page.route("http://rx.test/", route =>
					route.fulfill({ contentType: "text/html", body: html }),
				)
				await page.goto("http://rx.test/")
				const { failed, consoleErrors, pairedDocument } = pageErrors(page)
				failed.set("old", 1)
				consoleErrors.push("old")
				await Promise.all([
					pairedDocument(),
					page.evaluate(() => {
						;(globalThis as unknown as { pair(): void }).pair()
					}),
				])
				expect(failed.size).toBe(0)
				// The reload is seen before the new document's scripts report their errors.
				await expect
					.poll(() => consoleErrors)
					.toEqual(["uncaught: new bundle"])
				await page.evaluate(() => {
					document.body.className = "wk-plot-body"
					document.body.style.background = "black"
					setTimeout(() => {
						const canvas = document.createElement("canvas")
						document.body.appendChild(canvas)
						const ctx = canvas.getContext("2d")!
						ctx.fillStyle = "white"
						ctx.fillRect(0, 30, canvas.width, 3)
					}, 500)
				})
				expect(await waitForTrace(page)).toEqual({ hasPlot: true, trace: true })
			} finally {
				await browser.close()
			}
		},
		60_000,
	)

	it.skipIf(chromiumPath() === null)(
		"reads failed views only: not a hidden one, an empty one, one that is off or one that recovers",
		async () => {
			const browser = await chromium.launch({
				executablePath: chromiumPath() ?? "",
				headless: true,
				args: ["--disable-gpu"],
			})
			try {
				const page = await browser.newPage()
				await page.setContent(
					`<p>Nothing heard yet</p><p>Scanner is off</p><div hidden><p data-wk-load-failed>hidden</p></div>`,
				)
				expect(await readLoadFailures(page)).toEqual([])
				await page.setContent(
					`<p data-wk-load-failed>Could not load Activity:  401</p>`,
				)
				expect(await settleLoadFailures(page, 300)).toEqual([
					"Could not load Activity: 401",
				])
				await page.evaluate(() =>
					setTimeout(() => {
						document.body.textContent = "rows"
					}, 300),
				)
				expect(await settleLoadFailures(page, 10_000)).toEqual([])
			} finally {
				await browser.close()
			}
		},
		60_000,
	)

	it.skipIf(chromiumPath() === null)(
		"refuses to start while a sweep owns the receiver",
		async () => {
			const server = await buildMockServer({
				host: LOOPBACK,
				port: 0,
				audioPort: 0,
			})
			const writes: string[] = []
			let counting = false
			server.app.addHook("onRequest", async request => {
				if (counting && request.method !== "GET") writes.push(request.url)
			})
			try {
				const { port } = await server.listen()
				const created = await server.app.inject({
					method: "POST",
					url: "/api/scanner/jobs",
					payload: {
						name: "Marine test",
						bandplans: ["marine-vhf"],
						integrationMs: 5,
						dwellMs: 60,
						hold: { policy: "never" },
						takeover: true,
					},
				})
				expect(created.statusCode).toBe(201)
				counting = true
				process.env["WAVEKIT_UI_CHECK_LIVE"] = "1"
				await expect(
					run(
						parseOptions([
							"--scenario=pinch",
							`--target=http://${LOOPBACK}:${port}`,
						]),
					),
				).rejects.toThrow(
					/a sweep job \(.+\) owns the receiver: target mode does not start/,
				)
				expect(writes).toEqual([])
			} finally {
				await server.close()
				server.audio.closeAllConnections()
				await new Promise<void>(resolve => server.audio.close(() => resolve()))
			}
		},
		60_000,
	)
})

describe("ui-check target mode: a crash ends the run through the abort's restore", () => {
	const ending = () => {
		const order: string[] = []
		const aborts = new AbortHooks()
		aborts.add(async () => {
			order.push("restore")
			return { via: "abort", ok: true }
		})
		const pairing = new Pairing()
		pairing.revoke = async () => {
			order.push("revoke")
			return null
		}
		let written = ""
		const codes: number[] = []
		let exited: () => void = () => undefined
		const done = new Promise<void>(resolve => (exited = resolve))
		const end = endOnce(
			pairing,
			aborts,
			text => {
				order.push("report")
				written += text
			},
			code => {
				order.push("exit")
				codes.push(code)
				exited()
			},
		)
		return { order, end, done, codes, written: () => written }
	}

	it("an uncaught exception restores once, then reports the crash and exits 2", async () => {
		const target = new EventEmitter()
		const e = ending()
		const off = installCrashHandlers(
			target as unknown as Pick<NodeJS.Process, "on" | "off">,
			e.end,
		)
		target.emit(
			"uncaughtException",
			new Error("boom in a page callback\nstack"),
		)
		// a second crash, or a signal, while the restore runs: the same single ending
		target.emit("unhandledRejection", new Error("later"))
		e.end("Interrupted")
		await e.done
		expect(e.order).toEqual(["restore", "revoke", "report", "exit"])
		expect(e.codes).toEqual([2])
		const report = JSON.parse(e.written()) as {
			cannotRun: string
			restoreOnAbort: unknown
		}
		expect(report.cannotRun).toBe(
			"Crashed (uncaught exception): boom in a page callback",
		)
		expect(report.restoreOnAbort).toEqual([{ via: "abort", ok: true }])
		off()
		expect(target.listenerCount("uncaughtException")).toBe(0)
		expect(target.listenerCount("unhandledRejection")).toBe(0)
	})

	it("an unhandled rejection does the same, with its own reason line", async () => {
		const target = new EventEmitter()
		const e = ending()
		installCrashHandlers(
			target as unknown as Pick<NodeJS.Process, "on" | "off">,
			e.end,
		)
		target.emit("unhandledRejection", "socket gone")
		await e.done
		expect(e.order).toEqual(["restore", "revoke", "report", "exit"])
		expect(e.codes).toEqual([2])
		expect((JSON.parse(e.written()) as { cannotRun: string }).cannotRun).toBe(
			"Crashed (unhandled rejection): socket gone",
		)
	})
})

describe("ui-check target mode: the dev server's proxy filter", () => {
	/** A stand-in for what follows the filter (the proxy): it records what reached it, with the body it saw. */
	const behind = async (guard: TargetWriteGuard) => {
		const passed: string[] = []
		const filter = targetProxyFilter(guard)
		const server: Server = createServer((req, res) =>
			filter(req, res, () => {
				passed.push(`${req.method ?? ""} ${req.url ?? ""}`)
				res.statusCode = 200
				res.end("passed")
			}),
		)
		await new Promise<void>(resolve => server.listen(0, LOOPBACK, resolve))
		const base = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`
		return { passed, server, base }
	}

	it("passes reads and the two tune commands, answers 403 to every other write and records it", async () => {
		const guard = new TargetWriteGuard()
		guard.pin("rtl-0")
		const { passed, server, base } = await behind(guard)
		const send = async (method: string, path: string, body?: string) =>
			(
				await fetch(base + path, {
					method,
					...(body !== undefined
						? { body, headers: { "content-type": "application/json" } }
						: {}),
				})
			).status
		try {
			expect(await send("GET", "/api/tuner")).toBe(200)
			expect(
				await send(
					"POST",
					"/api/tuner/rtl-0/frequency",
					JSON.stringify({ hz: 1 }),
				),
			).toBe(200)
			expect(
				await send(
					"PATCH",
					"/api/live-audio/config",
					JSON.stringify({ offsetHz: 5 }),
				),
			).toBe(200)
			expect(
				await send(
					"POST",
					"/api/tuner/rtl-0/gain",
					JSON.stringify({ gain: 1 }),
				),
			).toBe(403)
			expect(
				await send(
					"PATCH",
					"/api/live-audio/config",
					JSON.stringify({ offsetHz: 5, bandwidth: 1 }),
				),
			).toBe(403)
			expect(await send("DELETE", "/api/recordings/x")).toBe(403)
			expect(await send("POST", "/health", "{}")).toBe(403)
			expect(
				await send(
					"POST",
					"/api/tuner/rtl-0/frequency",
					JSON.stringify({ hz: 1, pad: "x".repeat(TARGET_BODY_MAX) }),
				),
			).toBe(403)
			expect(passed).toEqual([
				"GET /api/tuner",
				"POST /api/tuner/rtl-0/frequency",
				"PATCH /api/live-audio/config",
			])
			expect(guard.take().map(b => `${b.method} ${b.path}`)).toEqual([
				"POST /api/tuner/rtl-0/gain",
				"PATCH /api/live-audio/config",
				"DELETE /api/recordings/x",
				"POST /health",
				"POST /api/tuner/rtl-0/frequency",
			])
		} finally {
			await new Promise<void>(resolve => server.close(() => resolve()))
		}
	})

	it("through the dev server's proxy to a mock core: the tune passes with its body, the rest never reach the core", async () => {
		const mock = await buildMockServer({
			host: LOOPBACK,
			port: 0,
			audioPort: 0,
		})
		const coreWrites: string[] = []
		mock.app.addHook("preHandler", async request => {
			if (request.method !== "GET" && request.method !== "HEAD")
				coreWrites.push(
					`${request.method} ${request.url} ${JSON.stringify(request.body ?? null)}`,
				)
		})
		const cacheDir = await mkdtemp(join(tmpdir(), "wavekit-ui-check-proxy-"))
		let dev: { close(): Promise<void> } | null = null
		try {
			const { port: corePort } = await mock.listen()
			const core = `http://${LOOPBACK}:${corePort}`
			const rows = (await (await fetch(`${core}/api/tuner`)).json()) as {
				sourceId: string
				frequency: number
			}[]
			const sourceId = rows[0]?.sourceId ?? ""
			expect(sourceId).not.toBe("")
			const guard = new TargetWriteGuard()
			guard.pin(sourceId)
			const port = await loopbackPort()
			dev = await startDevServer(port, core, join(cacheDir, "vite"), guard)
			const base = `http://${LOOPBACK}:${port}`
			const json = { "content-type": "application/json" }
			const hz = (rows[0]?.frequency ?? 0) + 25_000
			const tune = await fetch(
				`${base}/api/tuner/${encodeURIComponent(sourceId)}/frequency`,
				{ method: "POST", headers: json, body: JSON.stringify({ hz }) },
			)
			expect(tune.status).toBe(200)
			expect(((await tune.json()) as { frequency: number }).frequency).toBe(hz)
			const gain = await fetch(
				`${base}/api/tuner/${encodeURIComponent(sourceId)}/gain`,
				{ method: "POST", headers: json, body: JSON.stringify({ gain: 100 }) },
			)
			expect(gain.status).toBe(403)
			const band = await fetch(`${base}/api/tuner-band-gain`, {
				method: "PUT",
				headers: json,
				body: "{}",
			})
			expect(band.status).toBe(403)
			// a read still goes through
			expect((await fetch(`${base}/api/tuner`)).status).toBe(200)
			expect(coreWrites).toEqual([
				`POST /api/tuner/${encodeURIComponent(sourceId)}/frequency ${JSON.stringify({ hz })}`,
			])
			expect(guard.take().map(b => `${b.method} ${b.path}`)).toEqual([
				`POST /api/tuner/${encodeURIComponent(sourceId)}/gain`,
				"PUT /api/tuner-band-gain",
			])
		} finally {
			await dev?.close().catch(() => undefined)
			await mock.close()
			mock.audio.closeAllConnections()
			await new Promise<void>(resolve => mock.audio.close(() => resolve()))
			await rm(cacheDir, { recursive: true, force: true })
		}
	}, 60_000)
})
