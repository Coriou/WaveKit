/**
 * `node scripts/ui-check.mjs`: the web app seen and driven without a person. It pairs a headless
 * Chrome with a core, loads a route and reports, as JSON on stdout (one section per line):
 * console errors, failed requests, access state, the spectrum's health readout, whether the trace
 * is drawn and the waterfall moving, the notes and chips on screen, and where it saved screenshots.
 *
 * Targets:
 * - `--target=fake` (default, the only one for lanes): the real core as a child process fed by an
 *   in-process fake receiver (harness.ts), in protected mode, behind the Vite dev server, all on
 *   loopback ports picked at run time.
 * - `--target=live --url=<preview>`: an already running web server. Refused unless
 *   WAVEKIT_UI_CHECK_LIVE=1. The machine token is read from `--token-file` or `--access-dir`, never
 *   from the command line or the environment, and never printed.
 *
 * - `--flow=listen` (fake target only): the Listen flow against the web app's own mock core (web/mock, in
 *   this process, loopback ports; the real core needs csdr for live audio). It drives Listen, Waiting for
 *   voice → Play anyway → Listening, Open, Source through all three, `Q` twice, and from the defaults to
 *   hearing noise, counting the audio stream attaches. The report gains `listen`.
 * - `--flow=notices` (fake target only): the link notices on the same mock core (notices-flow.ts): dropping,
 *   recovered and dropping again in one episode is one notice; ✕ then persisting is none; a new episode is one
 *   more; a busy core never says "lower the sample rate"; a reload while it persists shows the Receiver chip and
 *   no notice; the notice box is measured against the islands, dock, tuned card and frequency readout at
 *   1440×900 and 390×844, and with Activity expanded (Cards, full width) against its cards and header controls
 *   too, alone and stacked with a receipt with Undo; at 390×844 each drawer docks it in its notice slot, clear of
 *   the drawer's header and first row (all gated). The report gains `notices`.
 *
 * - `--flow=play` (fake target only): play anywhere on the same mock core: a row's disc plays its recording in
 *   the one dock, which outlives the drawer, Recordings marks it, Listen holds and gets live audio back, and
 *   "With audio" asks for `hasRecording=true`. The report gains `play`.
 * - `--flow=transmission` (fake target only): the Transmission view on the same mock core (transmission-flow.ts):
 *   Details on a Recordings row and Back to the same open, focused row; the same from Activity; the Tone row for
 *   each tone state the mock seeds (CTCSS, DCS, none heard, missing, no facts); Esc goes Back with the drawer
 *   open. A screenshot per step. The report gains `transmission` (a boolean per step, the screenshots, a status).
 * - `--flow=hints` (fake target only): every hint in Listen's Audio options on the same mock core, at 1440×900
 *   and 390×844: each mark reached by Tab, its hint shown on focus inside its host and the window, clear of
 *   other islands and its own row; Enter pins, Escape closes the hint only, a tap pins (hints-flow.ts). The
 *   report gains `hints`.
 * - `--flow=layout` (fake target only): the shell layout on the same mock core (layout-flow.ts): with Listen on, a
 *   recording playing, a link condition and a receipt held on screen, at 1440×900, 1280×800, 1100×800 and 390×844
 *   and in each drawer state (none, Activity, Recordings, Scanner, expanded Cards; sheets on a phone; the card
 *   minimised to its line where it shows), every `[data-wk-slot]` box: none may intersect or crowd another or
 *   leave the window's margin, each must equal its `data-wk-rect`, no chip may lie under one, no status item or the
 *   player on the plot's chips or rows, and the frame, the player and the card's home may not move between a
 *   viewport's cells; every expected island must be on screen or listed as waiting; playback starting and one
 *   drawer opening per viewport are sampled frame by frame with the transitions on; the Map view's chrome is
 *   checked at every viewport with and without Activity open, and the phone's Listen panel against the Receiver.
 *   The report gains `layout`.
 * - `--scenario=<name>[,<name>…]|all` (fake target only): band navigation scenarios on the same mock core
 *   (nav-scenarios.ts): drag-3-spans, drag-inside-zoomed, pinch, wheel-zoom, needle-drag-edge,
 *   external-retune-mid-drag, click-near-edge, step-across-edge, tuner-island-jump, pointer events at 120 Hz
 *   through the DevTools protocol, each traced with `window.__wavekit.navTrace` (dev server only) and reduced to
 *   the navigation metrics. `--retune-ms=<ms>[,<ms>…]` (default 250) runs them at each mock retune latency,
 *   `--frame-lag-ms=<ms>` sets the mock's frame lag, `--centre-error-share=<0–1>` its share of mislabelled frames
 *   after a write (and gives the mislabelled metrics), `--second-actor=<everyMs>:<stepHz>` another client's
 *   retunes and `--scan-hops=<hz>,<hz>,…@<dwellMs>` scanner hops (web/mock/README.md); `--out=<dir>` also keeps
 *   each raw trace there. The report gains `scenarios` (results and a table). `retune-100` (named alone, not in
 *   `all`) clicks the plot 100 times with click-to-tune moving the centre: a seeded walk of retunes 50-500 kHz
 *   apart (`--retune-count=<n>` for fewer or more).
 * - `--scenario=<name>,… --target=<core URL>` (target mode, the session that owns that core:
 *   WAVEKIT_UI_CHECK_LIVE=1): the same scenarios on the dev server proxying to a core this run does not own,
 *   in legacy access (pairing would be a write). No mock knob (a knob flag is refused), no frame log, and the
 *   harness sends no write of its own (nav-scenarios.ts HarnessHttp): every reset and retune is a UI gesture,
 *   the page's writes are counted per scenario, external-retune-mid-drag is skipped, and the run types the
 *   start tuning back at the end. It prints its plan on stderr before it starts.
 * - `--flow=naming` (fake target only): names and the removed Messages view on the same mock core: `#/messages`
 *   lands on Activity in Cards, scanner rows read "FM voice", "Digital signal" and "FM transmission", whole at phone width
 *   too, a roll-over part "Part 1 of 3 · continues", a tag at a saved frequency its saved name, and no visible "Show in" (naming-flow.ts). The report gains `naming`.
 *
 * Every pairing it makes is named "ui-check" and is signed out when the run ends.
 * Exit: 0 healthy, 1 unhealthy, 2 could not run (also a crash: an uncaught exception or unhandled rejection ends the
 * run through the same restore as a signal, its report's `cannotRun` starting "Crashed"), 3 not observed (`--flow=layout` only: no violation, but the host
 * painted too few frames for a sampled cell even after its retry; the report's `layout.status` is
 * "infra-unobserved" and `layout.infra` names the cells; never a pass).
 */
import type {
	ClientRequest,
	IncomingMessage,
	Server,
	ServerResponse,
} from "node:http"
import type { Duplex } from "node:stream"
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import {
	chromium,
	type Browser,
	type Page,
	type Request,
} from "playwright-core"
import type { Plugin, ProxyOptions } from "vite"
import { WebSocket, WebSocketServer, type RawData } from "ws"
import {
	chromiumPath,
	loopbackPort,
	plotBand,
	traceDrawn,
	waterfallToneSide,
} from "./browser.ts"
import {
	SEED_RECORDINGS_MAX,
	benchPanel,
	panelOfRoute,
	seedRecordings,
	settleLoadFailures,
	settlePanel,
	type PanelBench,
	type PanelLook,
} from "./panel-check.ts"
import { hintsFlow, type HintsReport } from "./hints-flow.ts"
import { listenFlow, type ListenReport } from "./listen-flow.ts"
import { noticesFlow, type NoticesReport } from "./notices-flow.ts"
import { playFlow, type PlayReport } from "./play-flow.ts"
import {
	transmissionFlow,
	type TransmissionReport,
} from "./transmission-flow.ts"
import { layoutFlow, type LayoutReport } from "./layout-flow.ts"
import { NAMING_ROUTE, namingFlow, type NamingReport } from "./naming-flow.ts"
import {
	EXTRA_SCENARIOS,
	SCENARIOS,
	SCENARIO_GESTURES,
	ReceiverOwned,
	TARGET_UNSUPPORTED,
	TargetWriteGuard,
	harnessHttp,
	isScenario,
	receiverOwner,
	runScenarios,
	type ScenarioMock,
	type ScenarioName,
	type ScenarioReport,
} from "./nav-scenarios.ts"
import {
	FORBIDDEN_PORTS,
	LOOPBACK,
	assertAllowedPort,
	startRealCore,
	within,
	type RealCore,
} from "./harness.ts"

const repository = fileURLToPath(new URL("../../../", import.meta.url))
const webRoot = fileURLToPath(new URL("../../", import.meta.url))

/** The name every pairing made here carries (Settings › Devices). */
export const DEVICE_NAME = "ui-check"
/** How long the spectrum may take to draw before the run reports what it sees (ms). */
const DRAW_WAIT_MS = 60_000
/** Between the two looks at the waterfall on a target whose signal the run does not control (ms). */
const LOOK_GAP_MS = 2000
/** Mean luminance change (0–255) of the newest waterfall rows that counts as moving. */
const MOVING_LUMA = 0.3
/** How long a seeded catalogue may take to finish its first build (10 000 files took 14 s on a loaded host). */
const INDEX_WAIT_MS = 120_000
/** How long a panel may stay on its first load before the run reports what it shows. */
const PANEL_WAIT_MS = 30_000
/** How long a view that failed to load has to recover by itself (its first retries come after 2 and 4 s). */
const FAILURE_WAIT_MS = 10_000

export const ACTIONS = [
	"pause",
	"resume",
	"retune",
	"rate",
	"hide",
	"show",
	"reload",
	"wait",
] as const
export type ActionName = (typeof ACTIONS)[number]
export interface Action {
	name: ActionName
	/** Hz for retune and rate, seconds for wait. */
	value: number | null
}

export interface Options {
	/** "core": target mode, `--target=<core URL>` (scenarios only). */
	target: "fake" | "live" | "core"
	/** Target mode: the core's URL. */
	targetUrl: string | null
	/** The mock knob flags given (refused in target mode). */
	knobFlags: string[]
	/** retune-100's retunes (`--retune-count`). */
	retuneCount: number
	url: string | null
	accessDir: string | null
	tokenFile: string | null
	gpu: "on" | "off" | "software"
	route: string
	screenshot: boolean
	out: string | null
	actions: Action[]
	allow: ActionName[]
	/** Fake target only: synthetic scanner recordings the core starts with (0: none). */
	seedRecordings: number
	/** With a panel route: measure the panel budgets (opens, a scroll through the list, the heap). */
	measure: boolean
	/** `--allow=measure`: the live target may be measured (it opens and scrolls the panel many times). */
	allowMeasure: boolean
	/** Fake target: the production build (vite build, then vite preview) instead of the dev server. */
	built: boolean
	/** `--flow=listen`, `--flow=play`, `--flow=transmission`, `--flow=naming`, `--flow=notices`, `--flow=hints` or `--flow=layout`: drive that flow on the mock core (fake target only). */
	flow:
		| "listen"
		| "play"
		| "naming"
		| "notices"
		| "hints"
		| "layout"
		| "transmission"
		| null
	/** `--scenario`: band navigation scenarios to run on the mock core (fake target only). */
	scenarios: ScenarioName[]
	/** `--retune-ms`: the mock retune latencies the scenarios run at (ms). */
	retuneMs: number[]
	/** `--frame-lag-ms`: the mock's frame lag for the scenarios (ms). */
	frameLagMs: number
	/** `--centre-error-share`: the mock's share of mislabelled frames after a write (0–1). */
	centreErrorShare: number
	/** `--second-actor=<everyMs>:<stepHz>`: another client retunes the mock. */
	secondActor: { everyMs: number; stepHz: number } | null
	/** `--scan-hops=<hz>,<hz>,…@<dwellMs>`: the mock's scanner hops. */
	scanHops: { frequenciesHz: number[]; dwellMs: number } | null
}

/** The run cannot start or finish (exit 2); the message never holds a credential. */
export class CannotRun extends Error {}

const isAction = (name: string): name is ActionName =>
	(ACTIONS as readonly string[]).includes(name)

/** `pause,retune:100.2e6,wait:5` → actions; throws CannotRun on anything it does not know. */
export function parseActions(text: string): Action[] {
	return text
		.split(",")
		.filter(part => part !== "")
		.map(part => {
			const [name = "", raw] = part.split(":")
			if (!isAction(name)) throw new CannotRun(`Unknown action: ${name}`)
			const needsValue = name === "retune" || name === "rate" || name === "wait"
			const value = raw === undefined ? null : Number(raw)
			if (needsValue !== (value !== null) || (value !== null && !(value > 0)))
				throw new CannotRun(
					needsValue
						? `Action ${name} needs a positive number: ${name}:<value>`
						: `Action ${name} takes no value`,
				)
			return { name, value }
		})
}

export function parseOptions(argv: readonly string[]): Options {
	const options: Options = {
		target: "fake",
		targetUrl: null,
		knobFlags: [],
		retuneCount: 100,
		url: null,
		accessDir: null,
		tokenFile: null,
		gpu: "software",
		route: "",
		screenshot: false,
		out: null,
		actions: [],
		allow: [],
		seedRecordings: 0,
		measure: false,
		allowMeasure: false,
		built: false,
		flow: null,
		scenarios: [],
		retuneMs: [250],
		frameLagMs: 0,
		centreErrorShare: 0,
		secondActor: null,
		scanHops: null,
	}
	for (const arg of argv) {
		const [flag = "", ...rest] = arg.split("=")
		const value = rest.join("=")
		if (KNOB_FLAGS.includes(flag)) options.knobFlags.push(flag)
		if (flag === "--screenshot" && rest.length === 0) options.screenshot = true
		else if (flag === "--measure" && rest.length === 0) options.measure = true
		else if (flag === "--built" && rest.length === 0) options.built = true
		else if (
			flag === "--flow" &&
			(value === "listen" ||
				value === "play" ||
				value === "transmission" ||
				value === "naming" ||
				value === "notices" ||
				value === "hints" ||
				value === "layout")
		)
			options.flow = value
		else if (flag === "--scenario" && value) {
			const names = value === "all" ? [...SCENARIOS] : value.split(",")
			const unknown = names.filter(n => !isScenario(n))
			if (unknown.length > 0)
				throw new CannotRun(
					`Unknown scenario: ${unknown.join(", ")} (one of ${[...SCENARIOS, ...EXTRA_SCENARIOS].join(", ")}, or all)`,
				)
			options.scenarios = names.filter(isScenario)
		} else if (flag === "--retune-ms" && /^\d{1,5}(,\d{1,5})*$/.test(value))
			options.retuneMs = value.split(",").map(Number)
		else if (flag === "--frame-lag-ms" && /^\d{1,5}$/.test(value))
			options.frameLagMs = Number(value)
		else if (
			flag === "--centre-error-share" &&
			/^(0(\.\d+)?|1(\.0+)?)$/.test(value)
		)
			options.centreErrorShare = Number(value)
		else if (flag === "--second-actor" && /^\d{1,6}:-?\d{1,9}$/.test(value)) {
			const [everyMs = 0, stepHz = 0] = value.split(":").map(Number)
			if (everyMs <= 0 || stepHz === 0)
				throw new CannotRun(
					"--second-actor takes <everyMs>:<stepHz>, both non-zero",
				)
			options.secondActor = { everyMs, stepHz }
		} else if (
			flag === "--scan-hops" &&
			/^\d{1,10}(,\d{1,10})*@\d{1,6}$/.test(value)
		) {
			const [list = "", dwell = "0"] = value.split("@")
			const dwellMs = Number(dwell)
			if (dwellMs <= 0)
				throw new CannotRun(
					"--scan-hops takes <hz>,<hz>,…@<dwellMs>, dwell over 0",
				)
			options.scanHops = { frequenciesHz: list.split(",").map(Number), dwellMs }
		} else if (flag === "--seed-recordings" && /^\d{1,6}$/.test(value)) {
			const n = Number(value)
			if (n < 1 || n > SEED_RECORDINGS_MAX)
				throw new CannotRun(
					`--seed-recordings takes 1 to ${SEED_RECORDINGS_MAX}`,
				)
			options.seedRecordings = n
		} else if (flag === "--retune-count" && /^\d{1,3}$/.test(value)) {
			const n = Number(value)
			if (n < 1 || n > 500) throw new CannotRun("--retune-count takes 1 to 500")
			options.retuneCount = n
		} else if (flag === "--target" && (value === "fake" || value === "live"))
			options.target = value
		else if (flag === "--target" && /^https?:\/\//.test(value)) {
			options.target = "core"
			options.targetUrl = value
		} else if (
			flag === "--gpu" &&
			(value === "on" || value === "off" || value === "software")
		)
			options.gpu = value
		else if (flag === "--url" && value) options.url = value
		else if (flag === "--access-dir" && value) options.accessDir = value
		else if (flag === "--token-file" && value) options.tokenFile = value
		else if (flag === "--route" && rest.length > 0) options.route = value
		else if (flag === "--out" && value) options.out = value
		else if (flag === "--do" && rest.length > 0)
			options.actions = parseActions(value)
		else if (flag === "--allow" && rest.length > 0) {
			const names = value.split(",")
			options.allowMeasure = names.includes("measure")
			options.allow = parseActions(
				names
					.filter(name => name !== "measure")
					.map(name =>
						name === "retune" || name === "rate" || name === "wait"
							? `${name}:1`
							: name,
					)
					.join(","),
			).map(action => action.name)
		} else throw new CannotRun(`Unknown or incomplete option: ${flag}`)
	}
	if (options.route !== "" && !options.route.startsWith("#"))
		throw new CannotRun("--route is a hash route, e.g. --route=#/scanner")
	if (options.measure && panelOfRoute(options.route) === null)
		throw new CannotRun(
			"--measure needs a panel route: --route=#/recordings or --route=#/activity",
		)
	if (
		options.flow !== null &&
		(options.target !== "fake" || options.seedRecordings > 0 || options.measure)
	)
		throw new CannotRun(
			`--flow=${options.flow} runs on --target=fake alone (it drives the web app's own mock core, changing its shared settings and playing its recordings)`,
		)
	if (options.target === "core") checkTargetMode(options)
	else if (
		options.scenarios.length > 0 &&
		(options.target !== "fake" ||
			options.flow !== null ||
			options.built ||
			options.seedRecordings > 0 ||
			options.measure ||
			options.actions.length > 0)
	)
		throw new CannotRun(
			"--scenario runs alone on --target=fake (the dev server: the navigation trace is not in a production build)",
		)
	if (options.flow === "naming") {
		if (options.route !== "" && options.route !== NAMING_ROUTE)
			throw new CannotRun(`--flow=naming loads ${NAMING_ROUTE}`)
		options.route = NAMING_ROUTE
	}
	if (options.target === "live") {
		if (process.env["WAVEKIT_UI_CHECK_LIVE"] !== "1")
			throw new CannotRun(
				"The live target is for the session that owns the live core: set WAVEKIT_UI_CHECK_LIVE=1. Lanes use --target=fake.",
			)
		if (options.url === null)
			throw new CannotRun("--target=live needs --url=<the preview>")
		let preview: URL
		try {
			preview = new URL(options.url)
		} catch {
			throw new CannotRun("--url is not a URL")
		}
		// the machine token goes to this host: never in clear text beyond this machine
		if (
			preview.protocol !== "https:" &&
			!(
				preview.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(preview.hostname)
			)
		)
			throw new CannotRun(
				"--url must be https, or http on this machine (localhost, 127.0.0.1, [::1])",
			)
		const refused = options.actions.filter(
			action => action.name !== "wait" && !options.allow.includes(action.name),
		)
		if (refused.length > 0)
			throw new CannotRun(
				`On the live target every action must be named in --allow: ${refused.map(a => a.name).join(", ")}`,
			)
		if (options.seedRecordings > 0 || options.built)
			throw new CannotRun(
				"--seed-recordings and --built belong to --target=fake",
			)
		if (options.measure && !options.allowMeasure)
			throw new CannotRun(
				"On the live target --measure must be named in --allow: --allow=measure",
			)
	} else if (
		options.url !== null ||
		options.accessDir !== null ||
		options.tokenFile !== null
	)
		throw new CannotRun(
			"--url, --access-dir and --token-file belong to --target=live",
		)
	return options
}

/** The mock's knob flags: none may come with --target=<core URL>. */
export const KNOB_FLAGS: readonly string[] = [
	"--retune-ms",
	"--frame-lag-ms",
	"--centre-error-share",
	"--second-actor",
	"--scan-hops",
]

/** Target mode's rules: scenarios only, no knob, no fake-target or live-target option, an explicit opt-in. */
function checkTargetMode(options: Options): void {
	if (options.scenarios.length === 0)
		throw new CannotRun(
			"--target=<core URL> runs --scenario only (target mode)",
		)
	if (options.knobFlags.length > 0)
		throw new CannotRun(
			`Target mode sets no mock knob: ${[...new Set(options.knobFlags)].join(", ")} belong to the fake target (the core's own latency is what it measures)`,
		)
	if (
		options.flow !== null ||
		options.built ||
		options.seedRecordings > 0 ||
		options.measure ||
		options.actions.length > 0 ||
		options.url !== null ||
		options.accessDir !== null ||
		options.tokenFile !== null ||
		options.route !== ""
	)
		throw new CannotRun(
			"Target mode takes --scenario, --retune-count, --gpu, --out and --screenshot only (no --flow, --do, --route, --built, --measure, --seed-recordings, --url, --access-dir or --token-file)",
		)
	if (process.env["WAVEKIT_UI_CHECK_LIVE"] !== "1")
		throw new CannotRun(
			"Target mode drives a core this run does not own: it is for the session that owns it (set WAVEKIT_UI_CHECK_LIVE=1). Lanes use the fake target.",
		)
	let target: URL
	try {
		target = new URL(options.targetUrl ?? "")
	} catch {
		throw new CannotRun("--target is not a URL")
	}
	if (
		!(target.protocol === "http:" || target.protocol === "https:") ||
		!TARGET_HOSTS.includes(target.hostname)
	)
		throw new CannotRun(
			"--target must be a core on this machine: http(s) on localhost, 127.0.0.1 or [::1] (never a LAN or remote host)",
		)
	if (options.retuneCount > TARGET_MAX_RETUNES)
		throw new CannotRun(
			`Target mode takes --retune-count up to ${TARGET_MAX_RETUNES} (the run must fit its deadline: see the plan's arithmetic)`,
		)
}

/** The hosts target mode drives: this machine's loopback alone. */
const TARGET_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"]
/** retune-100's cap in target mode: 200 × 3.2 s ≈ 11 min of the deadline. */
export const TARGET_MAX_RETUNES = 200

/**
 * Target mode's deadline, worst case (ms): the start (dev server, page, reads) 3 min; per scenario run 2 min (a
 * reload ≤ 60 s, the tuning typed back ≤ 3 × 10 s, the 1.5 s settle, the gesture ≤ 15 s and the 5.5 s release
 * window: 112 s); retune-100's clicks 3.2 s each (a 3 s wait for the capture, the 150 ms rest, the click); the
 * final restore 2 min.
 */
export function targetDeadline(options: Options): {
	ms: number
	arithmetic: string
} {
	const run = options.scenarios.filter(n => TARGET_UNSUPPORTED[n] === undefined)
	const clicks = run.includes("retune-100") ? options.retuneCount : 0
	const ms =
		TARGET_START_MS +
		run.length * TARGET_SCENARIO_MS +
		clicks * TARGET_CLICK_MS +
		TARGET_RESTORE_MS
	return {
		ms,
		arithmetic: `deadline ${Math.round(ms / 1000)} s = start ${TARGET_START_MS / 1000} s + ${run.length} scenario(s) × ${TARGET_SCENARIO_MS / 1000} s + ${clicks} click(s) × ${TARGET_CLICK_MS / 1000} s + final restore ${TARGET_RESTORE_MS / 1000} s`,
	}
}
const TARGET_START_MS = 180_000
const TARGET_SCENARIO_MS = 120_000
const TARGET_CLICK_MS = 3200
const TARGET_RESTORE_MS = 120_000
/** On a signal or the deadline: how long the start tuning may take to be typed back before the exit (ms). The
 * reload and the recentres took 8.6 s at a load average of 50-100 and 15.7 s at 160-260 (the mock, this Mac,
 * 2026-11-26); past this the plan's start tuning line is the hand restore. */
export const ABORT_RESTORE_MS = 30_000

/** What target mode will do, printed on stderr before it starts. */
export function targetPlan(options: Options): string {
	const origin = new URL(options.targetUrl ?? "").origin
	const names = options.scenarios
	const lines = [
		`ui-check target mode: ${origin} (a core this run does not own)`,
		"The harness sends GET requests only (the tuning it starts on, GET /api/tuner); every tune and reset is a UI gesture in the page,",
		"and the page sends its tune commands itself (POST /api/tuner/<source>/frequency, PATCH /api/live-audio/config), counted per scenario.",
		"Before each scenario it reloads the page and types the start tuning back in the tuner island (a recentre 1.5 capture widths away first when the centre lies inside the capture).",
		"Scenarios:",
		...names.map(n => {
			const skip = TARGET_UNSUPPORTED[n]
			const what = SCENARIO_GESTURES[n].replace(
				/\bN\b/g,
				String(options.retuneCount),
			)
			return skip !== undefined
				? `  - ${n}: skipped (${skip})`
				: `  - ${n}: ${what}`
		}),
		"It ends by typing the start tuning back in the tuner island, and compares the live-audio settings with the start's.",
		"It does not start while a scan, sweep or hunt owns the receiver (GET /api/scanner/jobs), and stops if one starts.",
		"The page's writes pass only as POST /api/tuner/<the start tuner>/frequency {hz} and PATCH /api/live-audio/config {offsetHz}; any other is blocked and fails its scenario.",
		`On a signal or the deadline it stops the gestures and types the start tuning back (up to ${ABORT_RESTORE_MS / 1000} s) before it exits; the start tuning line below is for a hand restore.`,
		`Retunes: at most ${TARGET_MAX_RETUNES}; ${targetDeadline(options).arithmetic}.`,
	]
	return lines.join("\n") + "\n"
}

/** Whether `path` is inside the repository checkout (screenshots never go there). */
export async function insideRepository(path: string): Promise<boolean> {
	const root = await realpath(repository)
	let target = resolve(path)
	// the directory may not exist yet: resolve its nearest existing parent
	for (;;) {
		try {
			target = join(await realpath(target), "")
			break
		} catch {
			const parent = resolve(target, "..")
			if (parent === target) break
			target = parent
		}
	}
	const base = root.endsWith(sep) ? root : root + sep
	return target === root || (target + sep).startsWith(base)
}

/** The machine token from a file, or from the one token file of an access directory. */
export async function readToken(
	options: Pick<Options, "accessDir" | "tokenFile">,
): Promise<string> {
	let file = options.tokenFile
	if (file === null && options.accessDir !== null) {
		const names = (await readdir(options.accessDir)).filter(name =>
			/machine.*token/i.test(name),
		)
		const only = names.length === 1 ? names[0] : undefined
		if (only === undefined)
			throw new CannotRun(
				"--access-dir holds no single machine token file: name the file with --token-file",
			)
		file = join(options.accessDir, only)
	}
	if (file === null)
		throw new CannotRun(
			"A protected core needs the machine token: --token-file=<file> or --access-dir=<dir>",
		)
	let text: string
	try {
		text = await readFile(file, "utf8")
	} catch {
		throw new CannotRun("The token file cannot be read")
	}
	const token = (text.split("\n")[0] ?? "").trim()
	if (!/^[A-Za-z0-9_-]{43}$/.test(token))
		throw new CannotRun("The token file does not hold a machine token")
	return token
}

/**
 * What a run paired, and how it takes it back. One per run, shared with the signal handlers, the
 * deadline and the report, so a device is revoked however the run ends: through the machine
 * route (it needs no browser), else by signing the page out.
 */
export class Pairing {
	/** The pairing form was submitted: from here on a device may exist on the core. */
	submitted = false
	deviceId: string | null = null
	/** null: nothing was paired; true or false: whether the device is gone. */
	revoked: boolean | null = null
	/** POST with the machine token; the HTTP status. */
	machinePost: ((path: string, body: unknown) => Promise<number>) | null = null
	/** Whether the core still lists the device (asked with the machine token). */
	machineHolds: ((deviceId: string) => Promise<boolean>) | null = null
	/** The device id of the page's session, null when it has none. */
	readDeviceId: (() => Promise<string | null>) | null = null
	/** Signs the page's session out; whether it is gone. */
	logout: (() => Promise<boolean>) | null = null
	private running: Promise<boolean | null> | null = null

	/** Revokes what was paired, once; later calls wait for the same outcome. */
	revoke(): Promise<boolean | null> {
		this.running ??= this.run()
		return this.running
	}

	private async run(): Promise<boolean | null> {
		if (!this.submitted) return null
		if (this.deviceId === null && this.readDeviceId)
			this.deviceId = await this.readDeviceId().catch(() => null)
		const id = this.deviceId
		let gone = false
		if (id !== null && this.machinePost) {
			const status = await this.machinePost(
				"/api/access/machine/devices/revoke",
				{ deviceId: id },
			).catch(() => 0)
			gone = status >= 200 && status < 300
			if (gone && this.machineHolds)
				gone = !(await this.machineHolds(id).catch(() => false))
		}
		if (!gone && this.logout) gone = await this.logout().catch(() => false)
		this.revoked = gone
		return gone
	}
}

export interface SpectrumHealth {
	rendererKind: string
	rendererThread: string
	reason: string | null
	framesReceived: number
	framesDrawn: number
	link: string
	lastError: string | null
}

export interface Look {
	health: SpectrumHealth | null
	traceDrawn: boolean
	/** moving: rows drawn after the look began; still: drawn but not changing; empty: nothing there. */
	waterfall: "moving" | "still" | "empty"
	framesAdvancing: boolean
	notes: string[]
	chips: string[]
}

/** The one-line reading of a look, for a person. */
export function summaryLine(look: Look): string {
	const h = look.health
	if (h === null) return "spectrum: no health readout (the plot is not mounted)"
	const drawn = look.traceDrawn ? "" : ", trace NOT drawn"
	const why =
		h.rendererKind === "webgl2" || h.reason === null ? "" : ` (${h.reason})`
	return `spectrum: ${h.rendererKind}${why}, ${h.framesReceived} frames received, ${h.framesDrawn} drawn, waterfall ${look.waterfall}${drawn}`
}

export function lookHealthy(look: Look): boolean {
	return (
		look.health !== null &&
		look.health.rendererKind !== "none" &&
		look.traceDrawn &&
		look.framesAdvancing &&
		look.waterfall === "moving"
	)
}

/** A flow judges its own steps. A failed view counts in every mode. */
export function pageHealthy(
	look: Look,
	loadFailures: readonly string[],
	flow?: boolean,
): boolean {
	return (flow ?? lookHealthy(look)) && loadFailures.length === 0
}

const readHealth = (page: Page): Promise<SpectrumHealth | null> =>
	page.evaluate(
		() =>
			(
				window as unknown as {
					__wavekit?: { spectrumHealth?: () => SpectrumHealth }
				}
			).__wavekit?.spectrumHealth?.() ?? null,
	)

/** Mean luminance change of the newest waterfall rows between two shots. */
async function stripChange(page: Page): Promise<number> {
	const first = await plotBand(page, 0.56, 0.62)
	await delay(LOOK_GAP_MS)
	const second = await plotBand(page, 0.56, 0.62)
	const n = Math.min(first.luma.length, second.luma.length)
	let sum = 0
	for (let i = 0; i < n; i++)
		sum += Math.abs((first.luma[i] ?? 0) - (second.luma[i] ?? 0))
	return n === 0 ? 0 : sum / n
}

/** Start counting again at the pairing reload, before the new document runs its first script. */
export function pageErrors(page: Page) {
	const consoleErrors: string[] = []
	const failed = new Map<string, number>()
	let requests = new WeakSet<Request>()
	/** The navigation under way and its own failures: they belong to the new document. */
	let leaving: Request | null = null
	let leavingFailed: string[] = []
	const count = (request: Request, reason: string | number) => {
		// A cancelled request from the pairing page can finish after navigation.
		if (!requests.has(request)) return
		const key = `${request.method()} ${new URL(request.url()).pathname} ${reason}`
		failed.set(key, (failed.get(key) ?? 0) + 1)
		if (request === leaving) leavingFailed.push(key)
	}
	page.on("pageerror", error =>
		consoleErrors.push(`uncaught: ${error.message}`),
	)
	page.on("console", message => {
		if (message.type() === "error")
			consoleErrors.push(message.text().slice(0, 300))
	})
	page.on("request", request => {
		requests.add(request)
		if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
			leaving = request
			leavingFailed = []
		}
	})
	page.on("requestfailed", request =>
		count(request, request.failure()?.errorText ?? "failed"),
	)
	page.on("response", response => {
		if (response.status() >= 400) count(response.request(), response.status())
	})
	const pairedDocument = () => {
		leaving = null
		return page.waitForEvent("framenavigated", {
			predicate: frame => {
				// Changing the history state also raises this event, in the old document.
				if (frame !== page.mainFrame() || !leaving) return false
				requests = new WeakSet([leaving])
				leaving = null
				failed.clear()
				for (const key of leavingFailed) failed.set(key, 1)
				consoleErrors.length = 0
				return true
			},
			timeout: DRAW_WAIT_MS,
		})
	}
	return { consoleErrors, failed, pairedDocument }
}

/** Bootstrap and drawing share one budget, even if the session probe beat the new bundle. */
export async function waitForTrace(page: Page) {
	const canvas = page.locator(".wk-plot-body canvas").first()
	let hasPlot = false
	const trace = await within(DRAW_WAIT_MS, async () => {
		hasPlot = await canvas.isVisible()
		return hasPlot && traceDrawn(page)
	})
	return { hasPlot, trace }
}

/** Looks at the plot. With `core` (the fake target) the test tone changes side to prove new rows are drawn. */
async function look(page: Page, core: RealCore | null): Promise<Look> {
	const { hasPlot, trace } = await waitForTrace(page)
	const before = await readHealth(page)
	let waterfall: Look["waterfall"] = "empty"
	if (hasPlot && core !== null) {
		// the band read lies a little under the newest rows: wait until the waterfall has reached it
		let side: "upper" | "lower" | null = null
		await within(DRAW_WAIT_MS, async () => {
			side = await waterfallToneSide(page)
			return side !== null
		})
		if (side !== null) {
			const other = (side as string) === "upper" ? "lower" : "upper"
			core.upstream.setToneSide(other)
			waterfall = (await within(
				DRAW_WAIT_MS,
				async () => (await waterfallToneSide(page)) === other,
			))
				? "moving"
				: "still"
		}
	} else if (hasPlot) {
		const change = await stripChange(page)
		const band = await plotBand(page, 0.56, 0.62)
		let lit = false
		for (const v of band.luma)
			if (v > 24) {
				lit = true
				break
			}
		waterfall = change > MOVING_LUMA ? "moving" : lit ? "still" : "empty"
	}
	const after = await readHealth(page)
	return {
		health: after,
		traceDrawn: trace,
		waterfall,
		framesAdvancing:
			before !== null &&
			after !== null &&
			after.framesReceived > before.framesReceived &&
			after.framesDrawn > before.framesDrawn,
		notes: await page.locator(".wk-plot-note").allInnerTexts(),
		chips: [
			...(await page.locator(".wkf-conn-chip").allInnerTexts()),
			...(await page.locator(".wk-plot-chip").allInnerTexts()),
		].map(text => text.replace(/\s+/g, " ").trim()),
	}
}

/** POSTs as the page does: with this browser's session and its CSRF token. */
const postFromPage = (
	page: Page,
	path: string,
	body: unknown,
): Promise<number> =>
	page.evaluate(
		async ({ path, body }) => {
			const session = await fetch("/api/access/session")
			const csrf = session.ok
				? ((await session.json()) as { csrfToken?: string }).csrfToken
				: undefined
			const answer = await fetch(path, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(csrf ? { "X-WaveKit-CSRF": csrf } : {}),
				},
				body: JSON.stringify(body),
			})
			return answer.status
		},
		{ path, body },
	)

async function act(page: Page, action: Action): Promise<string> {
	const source = await page.evaluate(async () => {
		const answer = await fetch("/api/sources")
		const rows = answer.ok ? ((await answer.json()) as { id?: string }[]) : []
		return rows[0]?.id ?? null
	})
	const id = encodeURIComponent(source ?? "")
	switch (action.name) {
		case "pause":
		case "resume":
			return `HTTP ${await postFromPage(page, `/api/sources/${id}/${action.name}`, {})}`
		case "retune":
			return `HTTP ${await postFromPage(page, `/api/tuner/${id}/frequency`, { hz: action.value })}`
		case "rate":
			return `HTTP ${await postFromPage(page, `/api/tuner/${id}/sample-rate`, { hz: action.value })}`
		case "hide":
		case "show": {
			// simulated: the page is told it went out of (or came back into) view
			const state = action.name === "hide" ? "hidden" : "visible"
			await page.evaluate(value => {
				Object.defineProperty(document, "visibilityState", {
					configurable: true,
					get: () => value,
				})
				document.dispatchEvent(new Event("visibilitychange"))
			}, state)
			return `visibility ${state} (simulated)`
		}
		case "reload":
			await page.reload({ waitUntil: "load" })
			return "reloaded"
		case "wait":
			await delay((action.value ?? 0) * 1000)
			return `waited ${action.value} s`
	}
}

/**
 * The production build served as `vite preview` serves it, with the same proxy to the fake core: what a
 * user's browser runs (React's production build), for measurements.
 */
async function startBuiltServer(
	port: number,
	corePort: number,
	scratchDir: string,
): Promise<{ close(): Promise<void> }> {
	assertAllowedPort(port)
	assertAllowedPort(corePort)
	const { build, preview } = await import("vite")
	const outDir = join(scratchDir, "dist")
	await build({
		root: webRoot,
		logLevel: "silent",
		cacheDir: join(scratchDir, "vite"),
		build: { outDir, emptyOutDir: true },
	})
	const server = await preview({
		root: webRoot,
		logLevel: "silent",
		build: { outDir },
		preview: {
			host: LOOPBACK,
			port,
			strictPort: true,
			proxy: coreProxy(corePort),
		},
	})
	return {
		close: () =>
			new Promise<void>(resolve => {
				server.httpServer.close(() => resolve())
			}),
	}
}

/** /api, /health and /ws to the fake core, which sees the browser's host name on its own port; or (a URL, target
 * mode) to that core, which sees its own host. */
function coreProxy(core: number | string): Record<string, ProxyOptions> {
	const api =
		typeof core === "number"
			? `http://${LOOPBACK}:${core}`
			: new URL(core).origin
	const withCorePort = (outgoing: ClientRequest, incoming: IncomingMessage) => {
		if (typeof core !== "number") return
		const host = incoming.headers.host
		if (host) outgoing.setHeader("host", host.replace(/:\d+$/, `:${core}`))
	}
	// target mode: targetProxyFilter read the body of a write it let through; it goes on from here
	const withBody = (outgoing: ClientRequest, incoming: IncomingMessage) => {
		const body = filteredBodies.get(incoming)
		if (body !== undefined && body.length > 0) outgoing.write(body)
	}
	const entry = (target: string, ws: boolean): ProxyOptions => ({
		target,
		ws,
		changeOrigin: typeof core !== "number",
		configure: proxy => {
			proxy.on("proxyReq", withCorePort)
			proxy.on("proxyReq", withBody)
			proxy.on("proxyReqWs", withCorePort)
		},
	})
	return {
		"/api": entry(api, false),
		"/health": entry(api, false),
		// target mode: relayCoreSockets carries /ws, filtering what the page sends. The entry stays, as an
		// HTTP target with ws off, so web/vite.config.ts's own /ws proxy (merged in key by key) does not take the
		// upgrade (Vite's proxy takes one only with ws on or a ws: target)
		"/ws":
			typeof core === "number"
				? entry(api.replace(/^http/, "ws"), true)
				: entry(api, false),
	}
}

/** The largest request body target mode's proxy filter reads (bytes): the two tune commands are a few dozen. */
export const TARGET_BODY_MAX = 16 * 1024

/** The bodies targetProxyFilter read and passed: the proxy writes them on (coreProxy's `withBody`). */
const filteredBodies = new WeakMap<IncomingMessage, Buffer>()

/**
 * Target mode's second line behind the page's route guard, in the dev server ahead of its `/api` proxy: reads go
 * on; a write is read whole (up to TARGET_BODY_MAX) and goes on only as one of the two tune commands
 * (`guard.proxyRequest`, the same verdict as the page's route guard), any other is answered 403 and recorded.
 * It holds whatever reaches the dev server (a worker, the harness, anything the page's route did not see).
 */
export function targetProxyFilter(
	guard: Pick<TargetWriteGuard, "proxyRequest">,
): (req: IncomingMessage, res: ServerResponse, next: () => void) => void {
	return (req, res, next) => {
		const method = (req.method ?? "GET").toUpperCase()
		if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
			next()
			return
		}
		const url = req.url ?? ""
		const chunks: Buffer[] = []
		let size = 0
		const refuse = () => {
			if (res.headersSent) return
			res.statusCode = 403
			res.setHeader("content-type", "application/json")
			res.end(
				JSON.stringify({
					error: "Forbidden",
					message: "ui-check target mode passes only the two tune commands",
				}),
			)
		}
		req.on("data", (chunk: Buffer) => {
			size += chunk.length
			if (size <= TARGET_BODY_MAX) chunks.push(chunk)
		})
		req.on("error", () => {
			guard.proxyRequest(method, url, null, true)
			refuse()
		})
		req.on("end", () => {
			const tooLarge = size > TARGET_BODY_MAX
			const body = Buffer.concat(chunks)
			if (!guard.proxyRequest(method, url, body.toString("utf8"), tooLarge)) {
				refuse()
				return
			}
			filteredBodies.set(req, body)
			next()
		})
	}
}

/** The dev server plugin that puts targetProxyFilter ahead of every other middleware (the proxy included). */
function targetFilterPlugin(guard: TargetWriteGuard): Plugin {
	return {
		name: "ui-check-target-write-filter",
		enforce: "pre",
		configureServer(server) {
			// a configureServer hook's middleware comes before Vite's own (its proxy among them)
			server.middlewares.use(targetProxyFilter(guard))
		},
	}
}

/** Close codes a WebSocket endpoint may send (RFC 6455 7.4): the others (1005, 1006, 1015…) are only reported. */
const sendableClose = (code: number) =>
	(code >= 1000 && code <= 1003) ||
	(code >= 1007 && code <= 1014) ||
	(code >= 3000 && code <= 4999)

/**
 * Target mode's `/ws` (in place of the dev server's proxy): each socket the page opens, from the page or one of its
 * workers (the events and spectrum sockets live in workers, which Playwright's routeWebSocket does not see), is
 * relayed to the core here. What the core sends reaches the page untouched; what the page sends goes on only when
 * `guard.socketMessage` allows it (its subscriptions), the rest is dropped and recorded as a blocked write.
 * Returns the stop (it ends every relayed socket).
 */
export function relayCoreSockets(
	httpServer: Pick<Server, "on" | "off">,
	core: string,
	guard: Pick<TargetWriteGuard, "socketOpened" | "socketMessage">,
): () => void {
	const wss = new WebSocketServer({ noServer: true })
	const upstreamOrigin = new URL(core).origin.replace(/^http/, "ws")
	const onUpgrade = (
		request: IncomingMessage,
		socket: Duplex,
		head: Buffer,
	) => {
		const url = request.url ?? ""
		// the proxy's own match (a prefix); the HMR socket and anything else are the dev server's
		if (!url.startsWith("/ws")) return
		const path = new URL(url, "http://relay").pathname
		wss.handleUpgrade(request, socket, head, client => {
			const headers: Record<string, string> = {}
			for (const name of ["origin", "cookie", "user-agent"]) {
				const value = request.headers[name]
				if (typeof value === "string") headers[name] = value
			}
			// the path alone: the upstream is always the core's origin
			const upstream = new WebSocket(upstreamOrigin + url, { headers })
			const pending: { data: string | Buffer; binary: boolean }[] = []
			client.on("message", (data: RawData, binary: boolean) => {
				const bytes = Buffer.isBuffer(data)
					? data
					: Array.isArray(data)
						? Buffer.concat(data)
						: Buffer.from(data)
				const message = binary ? bytes : bytes.toString("utf8")
				if (!guard.socketMessage(path, message)) return
				if (upstream.readyState === WebSocket.OPEN)
					upstream.send(message, { binary })
				else if (upstream.readyState === WebSocket.CONNECTING)
					pending.push({ data: message, binary })
			})
			upstream.on("open", () => {
				// counted once the core answered: a socket that never reached it is not relayed
				guard.socketOpened()
				for (const { data, binary } of pending.splice(0))
					upstream.send(data, { binary })
			})
			upstream.on("message", (data: RawData, binary: boolean) => {
				if (client.readyState === WebSocket.OPEN) client.send(data, { binary })
			})
			upstream.on("close", (code: number, reason: Buffer) => {
				if (sendableClose(code)) client.close(code, reason)
				else client.terminate()
			})
			client.on("close", (code: number, reason: Buffer) => {
				if (upstream.readyState === WebSocket.OPEN)
					upstream.close(sendableClose(code) ? code : 1000, reason)
				else upstream.terminate()
			})
			upstream.on("error", () => client.terminate())
			client.on("error", () => upstream.terminate())
		})
	}
	httpServer.on("upgrade", onUpgrade)
	return () => {
		httpServer.off("upgrade", onUpgrade)
		for (const client of wss.clients) client.terminate()
		wss.close()
	}
}

/** The signals that end a run: each goes through giveUp alone (main), never a library's own handler. */
export const END_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const
type EndSignal = (typeof END_SIGNALS)[number]
type AnyListener = (...args: unknown[]) => void
/** The process's signal listeners and stdin's `end` listeners (raw: a once wrapper as registered). */
export interface ListenerSnapshot {
	signals: Record<EndSignal, readonly AnyListener[]>
	stdinEnd: readonly AnyListener[]
}

export function listenerSnapshot(): ListenerSnapshot {
	const signals = {} as Record<EndSignal, readonly AnyListener[]>
	for (const signal of END_SIGNALS)
		signals[signal] = process.rawListeners(signal) as AnyListener[]
	return {
		signals,
		stdinEnd: process.stdin.rawListeners("end") as AnyListener[],
	}
}

/** The listeners added since `before`, as `SIGTERM`, `stdin end`… one entry each. */
export function foreignListeners(before: ListenerSnapshot): string[] {
	const now = listenerSnapshot()
	const added: string[] = []
	for (const signal of END_SIGNALS)
		for (const l of now.signals[signal])
			if (!before.signals[signal].includes(l)) added.push(signal)
	for (const l of now.stdinEnd)
		if (!before.stdinEnd.includes(l)) added.push("stdin end")
	return added
}

/** Removes the listeners added since `before` (a library's exit on a signal or stdin's end); returns what it removed. */
export function dropForeignListeners(before: ListenerSnapshot): string[] {
	const now = listenerSnapshot()
	const dropped: string[] = []
	for (const signal of END_SIGNALS)
		for (const l of now.signals[signal])
			if (!before.signals[signal].includes(l)) {
				process.off(signal, l)
				dropped.push(signal)
			}
	for (const l of now.stdinEnd)
		if (!before.stdinEnd.includes(l)) {
			process.stdin.off("end", l)
			dropped.push("stdin end")
		}
	return dropped
}

/**
 * The dev server as `pnpm dev` runs it, proxying to the fake core, which sees the browser's host name on its own port.
 * Vite's dev server exits the process on SIGTERM (and when stdin ends) through its own listeners, which would
 * skip giveUp and target mode's restore: they are removed once it listens. Middleware mode would not add them,
 * but it drops the dev server's own HTTP server, which the `/ws` proxy's upgrade handling and the HMR socket
 * hang off; removing two listeners keeps the server exactly as `pnpm dev` runs it.
 */
export async function startDevServer(
	port: number,
	corePort: number | string,
	cacheDir: string,
	guard: TargetWriteGuard | null = null,
): Promise<{ close(): Promise<void> }> {
	assertAllowedPort(port)
	// target mode's core is the operator's: its port is theirs to name
	if (typeof corePort === "number") assertAllowedPort(corePort)
	const { createServer } = await import("vite")
	const before = listenerSnapshot()
	const server = await createServer({
		root: webRoot,
		logLevel: "silent",
		cacheDir,
		// target mode: every write that reaches the dev server passes the same verdict as the page's
		plugins:
			typeof corePort === "string" && guard !== null
				? [targetFilterPlugin(guard)]
				: [],
		server: {
			host: LOOPBACK,
			port,
			strictPort: true,
			proxy: coreProxy(corePort),
		},
	})
	const stopRelay =
		typeof corePort === "string" && guard !== null && server.httpServer
			? relayCoreSockets(server.httpServer as Server, corePort, guard)
			: null
	if (typeof corePort === "string" && stopRelay === null)
		throw new CannotRun(
			"Target mode needs the dev server's own HTTP server for /ws",
		)
	await server.listen()
	dropForeignListeners(before)
	return {
		close: async () => {
			stopRelay?.()
			await server.close()
		},
	}
}

const GPU_ARGS: Readonly<Record<Options["gpu"], string[]>> = {
	on: [],
	software: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
	off: ["--disable-gpu", "--disable-software-rasterizer"],
}

/** One section per line, so a report reads and diffs line by line. */
export function formatReport(report: Record<string, unknown>): string {
	const lines = Object.entries(report).map(
		([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
	)
	return `{\n${lines.join(",\n")}\n}`
}

/** What an abort (a signal, the deadline) runs before the process exits: target mode's tuning restore. */
export class AbortHooks {
	private readonly hooks = new Set<() => Promise<unknown>>()

	/** Adds a hook; returns its removal. */
	add(hook: () => Promise<unknown>): () => void {
		this.hooks.add(hook)
		return () => {
			this.hooks.delete(hook)
		}
	}

	get size(): number {
		return this.hooks.size
	}

	/** Runs every hook at once, bounded by `ms`: what each returned, or why it did not. */
	async run(ms: number): Promise<{ results: unknown[]; timedOut: boolean }> {
		const results: unknown[] = []
		let timer: ReturnType<typeof setTimeout> | undefined
		const all = Promise.all(
			[...this.hooks].map(hook =>
				hook().then(
					value => {
						results.push(value)
					},
					(error: unknown) => {
						results.push({
							error: error instanceof Error ? error.message : String(error),
						})
					},
				),
			),
		).then(() => false)
		const timeout = new Promise<boolean>(resolve => {
			timer = setTimeout(() => resolve(true), ms)
		})
		const timedOut = await Promise.race([all, timeout])
		clearTimeout(timer)
		return { results, timedOut }
	}
}

export async function run(
	options: Options,
	pairing: Pairing = new Pairing(),
	aborts: AbortHooks = new AbortHooks(),
): Promise<{
	report: Record<string, unknown>
	healthy: boolean
	/** Unhealthy only because a layout cell was not observed (exit 3). */
	unobserved: boolean
}> {
	const listenersAtStart = listenerSnapshot()
	/** Target mode: what the page may write (HTTP routes, the /ws relay). */
	const writeGuard = new TargetWriteGuard()
	const exe = chromiumPath()
	if (exe === null)
		throw new CannotRun(
			"No Chrome or Chromium found (PLAYWRIGHT_CHROMIUM_PATH names one)",
		)
	const scratch = await mkdtemp(join(tmpdir(), "wavekit-ui-check-"))
	let shotDir: string | null = null
	if (options.screenshot) {
		shotDir =
			options.out === null ? join(scratch, "shots") : resolve(options.out)
		if (await insideRepository(shotDir))
			throw new CannotRun("Screenshots are never saved inside the repository")
		await mkdir(shotDir, { recursive: true })
	}
	let core: RealCore | null = null
	let mock: { close(): Promise<void> } | null = null
	let mockAudioPort = 0
	let mockApi = ""
	let mockNav: ScenarioMock | null = null
	let dev: { close(): Promise<void> } | null = null
	let browser: Browser | null = null
	try {
		let base: string
		let token: string | null = null
		if (
			options.flow !== null ||
			(options.scenarios.length > 0 && options.target === "fake")
		) {
			// the web app's mock core, in this process: it plays live audio without csdr (legacy access)
			const port = await loopbackPort()
			const apiPort = await loopbackPort()
			mockAudioPort = await loopbackPort()
			for (const p of [port, apiPort, mockAudioPort]) assertAllowedPort(p)
			base = `http://${LOOPBACK}:${port}/`
			const { buildMockServer } = await import("../../mock/server.ts")
			const server = await buildMockServer({
				host: LOOPBACK,
				port: apiPort,
				audioPort: mockAudioPort,
				audioOrigin: `http://${LOOPBACK}:${mockAudioPort}`,
				// the notices and layout flows count the core's onset in snapshot ticks: a quicker tick, same rule
				...(options.flow === "notices" || options.flow === "layout"
					? { resourcesIntervalMs: 1000 }
					: {}),
			})
			mockApi = `http://${LOOPBACK}:${apiPort}`
			mockNav = {
				setNavKnobs: knobs => server.setNavKnobs(knobs),
				takeNavFrames: () => server.takeNavFrames(),
			}
			await server.listen()
			mock = {
				close: async () => {
					await server.close()
					// open audio streams would hold close() for good
					server.audio.closeAllConnections()
					await new Promise<void>(resolve =>
						server.audio.close(() => resolve()),
					)
				},
			}
			dev = await startDevServer(port, apiPort, join(scratch, "vite"))
		} else if (options.target === "core") {
			// a scan, sweep or hunt owns the receiver: no start (a GET, straight to the core)
			const owner = await receiverOwner(
				harnessHttp(new URL(options.targetUrl ?? "").origin, "target"),
			).catch((error: unknown) => {
				throw new CannotRun(
					error instanceof Error ? error.message : "cannot read the scanner",
				)
			})
			if (owner !== null)
				throw new CannotRun(
					`${owner} owns the receiver: target mode does not start while a scan, sweep or hunt runs (stop it, or wait for it to end)`,
				)
			const port = await loopbackPort()
			assertAllowedPort(port)
			base = `http://${LOOPBACK}:${port}/`
			process.stderr.write(targetPlan(options))
			dev = await startDevServer(
				port,
				options.targetUrl ?? "",
				join(scratch, "vite"),
				writeGuard,
			)
		} else if (options.target === "fake") {
			const port = await loopbackPort()
			base = `http://${LOOPBACK}:${port}/`
			const seed = options.seedRecordings
			core = await startRealCore({
				protectedOrigins: [`http://${LOOPBACK}:${port}`],
				// scanner recordings are listed only with a scanner
				...(seed > 0
					? {
							scanner: true,
							prepareState: (dir: string) => seedRecordings(dir, seed),
							// the scanner backs the seeded files up before it starts (one link a file)
							startTimeoutMs: 180_000,
						}
					: {}),
			})
			dev = options.built
				? await startBuiltServer(port, core.apiPort, scratch)
				: await startDevServer(port, core.apiPort, join(scratch, "vite"))
		} else {
			base = new URL(options.url ?? "").origin + "/"
			if (options.accessDir !== null || options.tokenFile !== null)
				token = await readToken(options)
		}
		// the machine route revokes without a browser: wired as soon as there is a credential
		const machine = async (
			method: "GET" | "POST",
			path: string,
			body?: unknown,
		): Promise<{ status: number; text: string }> => {
			if (core !== null) {
				if (method === "GET")
					return { status: 200, text: JSON.stringify(await core.get(path)) }
				const answer = await core.post(path, body)
				return { status: answer.status, text: JSON.stringify(answer.body) }
			}
			if (token === null) token = await readToken(options)
			const answer = await fetch(base + path.replace(/^\//, ""), {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			})
			return { status: answer.status, text: await answer.text() }
		}
		if (core !== null || token !== null) {
			pairing.machinePost = async (path, body) =>
				(await machine("POST", path, body)).status
			pairing.machineHolds = async deviceId =>
				(await machine("GET", "/api/access/machine/devices")).text.includes(
					deviceId,
				)
		}
		browser = await chromium.launch({
			executablePath: exe,
			headless: true,
			// a signal ends the run through giveUp (main), which restores target mode's tuning with this browser:
			// Playwright's own handlers would close it and exit first
			handleSIGINT: false,
			handleSIGTERM: false,
			handleSIGHUP: false,
			// The flow's first Listen is a real click; the autoplay policy keeps a headless audio context from
			// staying suspended. The fake audio output renders on a timer: on the machine's real output device,
			// headless Chrome left about one run in three with a "running" context whose currentTime stopped
			// at 0.016 s, so the worklet never rendered and Listen stayed on Connecting… with bytes arriving.
			args: [
				...GPU_ARGS[options.gpu],
				...(options.flow !== null
					? [
							"--autoplay-policy=no-user-gesture-required",
							"--disable-audio-output",
						]
					: []),
			],
		})
		const context = await browser.newContext({
			// wide: the tuned card must not lie over the waterfall columns the look reads
			viewport: { width: 2000, height: 900 },
		})
		if (options.target === "core") {
			// target mode: the page reaches the dev server alone (its proxy is the one way to the core)
			const own = (href: string) => {
				const url = new URL(href)
				return url.hostname === LOOPBACK && url.port === new URL(base).port
			}
			// and its writes pass only as the two tune commands (nav-scenarios.ts targetWriteVerdict)
			await context.route("**/*", route =>
				own(route.request().url()) ? writeGuard.handle(route) : route.abort(),
			)
			await context.routeWebSocket(
				url => !own(url.href),
				ws => ws.close(),
			)
			// nothing but giveUp may end this run on a signal: no library listener added since the run began
			const foreign = foreignListeners(listenersAtStart)
			if (foreign.length > 0)
				throw new CannotRun(
					`Target mode found exit listeners it did not install (${foreign.join(", ")}): a signal would skip the tuning restore`,
				)
		} else if (options.target === "fake") {
			// only this machine, and never a port of the live receiver or its tools (harness.ts)
			const allowed = (href: string) => {
				const url = new URL(href)
				const secure = url.protocol === "https:" || url.protocol === "wss:"
				const port = Number(url.port || (secure ? 443 : 80))
				return url.hostname === LOOPBACK && !FORBIDDEN_PORTS.has(port)
			}
			await context.route("**/*", route =>
				allowed(route.request().url()) ? route.continue() : route.abort(),
			)
			await context.routeWebSocket(
				url => !allowed(url.href),
				ws => ws.close(),
			)
		}
		const page = await context.newPage()
		const { failed, consoleErrors, pairedDocument } = pageErrors(page)
		await page.goto(base + options.route, { waitUntil: "load" })
		await page.locator("#root > *").first().waitFor({ timeout: DRAW_WAIT_MS })

		const shots: string[] = []
		const shoot = async (name: string) => {
			if (shotDir === null) return
			const file = join(shotDir, `${name}.png`)
			await page.screenshot({ path: file })
			shots.push(file)
		}
		// access: legacy, or protected and paired or not
		const access = await page.evaluate(async () => {
			const bootstrap = await fetch("/api/access/bootstrap")
			const session = await fetch("/api/access/session")
			return { bootstrap: bootstrap.status, paired: session.ok }
		})
		const mode =
			access.bootstrap === 404
				? "legacy"
				: access.bootstrap === 200
					? "protected"
					: `refused (HTTP ${access.bootstrap})`
		let pairedByRun = false
		if (options.target === "core" && mode !== "legacy")
			throw new CannotRun(
				`Target mode runs on a core in legacy access only: pairing would be a write (access ${mode})`,
			)
		if (mode === "protected" && !access.paired) {
			let code: string
			if (core !== null) code = await core.pairingCode()
			else {
				if (token === null) token = await readToken(options)
				const issued = await fetch(`${base}api/access/pairing-codes`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
					},
					body: "{}",
				}).catch(() => null)
				const body = issued?.ok
					? ((await issued.json()) as { code?: unknown })
					: null
				if (typeof body?.code !== "string")
					throw new CannotRun(
						`The core issued no pairing code (HTTP ${issued?.status ?? "no answer"})`,
					)
				code = body.code
			}
			const codeField = page.locator("input[data-wk-pair]")
			await codeField.waitFor({ timeout: DRAW_WAIT_MS })
			await shoot("0-pairing")
			await codeField.fill(code)
			// the page pairs under the default name: this run's device carries its own
			await page.route("**/api/access/pair", route =>
				route.continue({
					postData: JSON.stringify({
						...(route.request().postDataJSON() as object),
						name: DEVICE_NAME,
					}),
				}),
			)
			pairing.readDeviceId = () =>
				page.evaluate(async () => {
					const session = await fetch("/api/access/session")
					return session.ok
						? (((await session.json()) as { deviceId?: string }).deviceId ??
								null)
						: null
				})
			pairing.logout = async () => {
				const status = await postFromPage(
					page,
					"/api/access/session/logout",
					{},
				)
				const still = await page.evaluate(
					async () => (await fetch("/api/access/session")).ok,
				)
				return status === 200 && !still
			}
			// from the click on, a device may exist: it is revoked however this run ends
			pairing.submitted = true
			await Promise.all([
				pairedDocument(),
				page.locator('button[type="submit"]').click(),
			])
			await within(DRAW_WAIT_MS, async () => {
				pairing.deviceId = (await pairing.readDeviceId?.()) ?? null
				return pairing.deviceId !== null
			})
			if (pairing.deviceId === null)
				throw new CannotRun("Pairing did not complete")
			if (process.env["WAVEKIT_UI_CHECK_FAULT"] === "after-pairing")
				throw new Error("fault injected after pairing")
			pairedByRun = true
		}

		// a panel route: wait for the catalogue the run seeded, then what the panel shows
		const panelTitle = panelOfRoute(options.route)
		if (
			panelTitle === "Recordings" &&
			core !== null &&
			options.seedRecordings > 0
		)
			await within(INDEX_WAIT_MS, async () => {
				const page = (await core?.get("/api/recordings?limit=1")) as {
					indexing?: boolean
					counts?: { total?: number }
				} | null
				return (
					page?.indexing === false &&
					(page.counts?.total ?? 0) >= options.seedRecordings
				)
			})
		let panel: PanelLook | null = null
		if (panelTitle !== null)
			panel = await settlePanel(page, panelTitle, PANEL_WAIT_MS)
		const first = await look(page, core)
		await shoot("1-loaded")
		const done: { action: string; result: string }[] = []
		for (const action of options.actions)
			done.push({
				action:
					action.value === null
						? action.name
						: `${action.name}:${action.value}`,
				result: await act(page, action),
			})
		let listen: ListenReport | null = null
		if (options.flow === "listen") {
			listen = await listenFlow(page, mockAudioPort)
			await shoot("2-listen")
		}
		let play: PlayReport | null = null
		if (options.flow === "play") {
			play = await playFlow(page)
			await shoot("2-play")
		}
		let transmission: TransmissionReport | null = null
		if (options.flow === "transmission") {
			const before = shots.length
			transmission = await transmissionFlow(page, mockApi, shoot)
			transmission.screenshots = shots.slice(before)
		}
		let hints: HintsReport | null = null
		if (options.flow === "hints") {
			hints = await hintsFlow(page, shoot, mockApi)
			await shoot("2-hints")
		}
		let naming: NamingReport | null = null
		if (options.flow === "naming") {
			naming = await namingFlow(page, shoot)
			await shoot("2-naming")
		}
		let notices: NoticesReport | null = null
		if (options.flow === "notices") {
			notices = await noticesFlow(page, mockApi, async () => {
				await page.reload({ waitUntil: "load" })
				await page
					.locator("#root > *")
					.first()
					.waitFor({ timeout: DRAW_WAIT_MS })
			})
			await shoot("2-notices")
		}
		let layout: LayoutReport | null = null
		if (options.flow === "layout") {
			layout = await layoutFlow(page, mockApi)
			await shoot("2-layout")
		}
		let scenarios: ScenarioReport | null = null
		if (options.scenarios.length > 0) {
			const nav = mockNav
			let outDir: string | null = null
			if (options.out !== null) {
				outDir = resolve(options.out)
				if (await insideRepository(outDir))
					throw new CannotRun("Traces are never saved inside the repository")
				await mkdir(outDir, { recursive: true })
			}
			const targetMode = options.target === "core"
			scenarios = await runScenarios(page, {
				base,
				names: options.scenarios,
				retuneMs: options.retuneMs,
				knobs: {
					frameLagMs: options.frameLagMs,
					centreErrorShare: options.centreErrorShare,
					secondActor: options.secondActor,
					scanHops: options.scanHops,
				},
				mock: targetMode ? null : nav,
				// target mode: the harness reads through the dev server's proxy, as the page does
				http: harnessHttp(
					targetMode ? new URL(base).origin : mockApi,
					targetMode ? "target" : "mock",
				),
				retuneCount: options.retuneCount,
				outDir,
				...(targetMode
					? {
							guard: writeGuard,
							onAbort: (hook: () => Promise<unknown>) => aborts.add(hook),
							log: (line: string) => process.stderr.write(line + "\n"),
						}
					: {}),
			})
		}
		const last = options.actions.length > 0 ? await look(page, core) : null
		if (last !== null) await shoot("2-after-actions")
		const panelAfter =
			panelTitle !== null && options.actions.length > 0
				? await settlePanel(page, panelTitle, PANEL_WAIT_MS)
				: null
		let bench: PanelBench | null = null
		if (options.measure && panelTitle !== null) {
			bench = await benchPanel(page, panelTitle, {
				runs: 20,
				reloads: 5,
				scrollTarget: Math.max(options.seedRecordings, 1),
				built: options.built,
			})
			await shoot("3-after-measure")
		}

		const loadFailures = await settleLoadFailures(page, FAILURE_WAIT_MS)
		// what the page logged and failed, before the run's own sign-out adds to it
		const errors = [...consoleErrors]
		const failures = [...failed].map(([what, times]) => ({ what, times }))
		// leave no device behind (the finally below does the same when the run ends early)
		const revoked = await pairing.revoke()
		const final = last ?? first
		const flow =
			scenarios ??
			listen ??
			play ??
			transmission ??
			hints ??
			naming ??
			notices ??
			layout
		const healthy =
			pageHealthy(final, loadFailures, flow?.ok) &&
			!errors.some(text => text.startsWith("uncaught:")) &&
			revoked !== false
		const report: Record<string, unknown> = {
			healthy,
			summary:
				scenarios !== null
					? `scenarios: ${scenarios.results.filter(r => r.ok).length}/${scenarios.results.length} ran`
					: listen !== null
						? `listen: ${listen.ok ? "ok" : "FAILED"}, ${listen.title}, ${listen.attaches} attach(es); ${summaryLine(final)}`
						: transmission !== null
							? `transmission: ${transmission.status}, ${Object.values(transmission.steps).filter(Boolean).length} of ${Object.keys(transmission.steps).length} steps; ${summaryLine(final)}`
							: play !== null
								? `play: ${play.ok ? "ok" : "FAILED"}, ${play.steps.filter(s => s.ok).length} of ${play.steps.length} steps; ${summaryLine(final)}`
								: hints !== null
									? `hints: ${hints.ok ? "ok" : "FAILED"}, ${hints.cases.filter(c => c.ok).length}/${hints.cases.length} cases, marks ${Object.entries(
											hints.reached,
										)
											.map(([v, n]) => `${v} ${n}/${hints?.marks[v] ?? 0}`)
											.join(", ")}; ${summaryLine(final)}`
									: naming !== null
										? `naming: ${naming.ok ? "ok" : "FAILED"}, ${naming.steps.filter(s => s.ok).length}/${naming.steps.length} steps; ${summaryLine(final)}`
										: notices !== null
											? `notices: ${notices.ok ? "ok" : "FAILED"}, ${notices.steps.filter(s => s.ok).length}/${notices.steps.length} steps, layouts ${notices.layouts.map(l => `${l.viewport} ${l.ok ? "clear" : "OVERLAP"}`).join(", ")}`
											: layout !== null
												? `layout: ${layout.status === "infra-unobserved" ? `INFRA-UNOBSERVED (${layout.infra.length} cell(s) the host painted too few frames for)` : layout.ok ? "ok" : "FAILED"}, ${layout.cells.filter(c => c.violations.length === 0).length}/${layout.cells.length} cells clear, ${layout.moved.length} moved, ${layout.frames.length} frame overlaps`
												: summaryLine(final),
			target: {
				kind: options.target,
				url: base + options.route,
				gpu: options.gpu,
				...(options.target === "core"
					? { routedSockets: writeGuard.routedSockets }
					: {}),
			},
			access: {
				mode,
				pairedBefore: access.paired,
				pairedByRun,
				device: pairedByRun ? DEVICE_NAME : null,
				revokedAtEnd: revoked,
			},
			consoleErrors: errors,
			failedRequests: failures,
			loadFailures,
			spectrum: first,
			...(panel !== null ? { panel } : {}),
			...(last !== null ? { actions: done, spectrumAfterActions: last } : {}),
			...(panelAfter !== null ? { panelAfterActions: panelAfter } : {}),
			...(bench !== null ? { panelBench: bench } : {}),
			...(listen !== null ? { listen } : {}),
			...(play !== null ? { play } : {}),
			...(transmission !== null ? { transmission } : {}),
			...(hints !== null ? { hints } : {}),
			...(naming !== null ? { naming } : {}),
			...(notices !== null ? { notices } : {}),
			...(layout !== null ? { layout } : {}),
			...(scenarios !== null ? { scenarios } : {}),
			screenshots: shots,
		}
		if (loadFailures.length)
			report["summary"] =
				`NOT LOADED: ${loadFailures.join(" | ")}; ${String(report["summary"])}`
		// unobserved, not unhealthy: every other check passed and the layout saw no violation, but too few frames
		const unobserved =
			!healthy &&
			layout?.status === "infra-unobserved" &&
			loadFailures.length === 0 &&
			!errors.some(text => text.startsWith("uncaught:")) &&
			revoked !== false
		return { report, healthy, unobserved }
	} finally {
		// first of all, while the core (and maybe the browser) is still there
		await pairing.revoke().catch(() => null)
		await browser?.close().catch(() => undefined)
		await dev?.close().catch(() => undefined)
		await core?.stop().catch(() => undefined)
		await mock?.close().catch(() => undefined)
		// the scratch directory goes, unless the screenshots were saved in it
		const keepShots = options.screenshot && options.out === null
		await rm(keepShots ? join(scratch, "vite") : scratch, {
			recursive: true,
			force: true,
		}).catch(() => undefined)
	}
}

/** A run that has not ended after this long (ms) is given up: its device is revoked and it exits 2. */
const DEADLINE_MS = 6 * 60_000
/** With --measure: the opens, reloads and a scroll through up to 50 000 rows take longer. */
const MEASURE_DEADLINE_MS = 15 * 60_000
/** With --flow=layout: 4 viewports, each waiting up to 15 s for a link notice's onset and opening 5 drawer states
 * (about 5 minutes on a loaded host, the dev server's start included). */
const LAYOUT_DEADLINE_MS = 12 * 60_000
/** With --scenario: per scenario and latency, a reload, a settle, the gesture and the 5.5 s release window. */
const SCENARIO_DEADLINE_MS = 30 * 60_000

/**
 * Ends the process on a signal or the deadline: first the abort hooks (target mode types the start tuning back,
 * bounded by ABORT_RESTORE_MS), then the pairing's revoke, then the report and exit 2.
 */
export async function giveUp(
	why: string,
	pairing: Pairing,
	aborts: AbortHooks,
	write: (text: string) => void = text => process.stdout.write(text),
	exit: (code: number) => void = code => process.exit(code),
): Promise<void> {
	const restore = aborts.size > 0 ? await aborts.run(ABORT_RESTORE_MS) : null
	await pairing.revoke().catch(() => false)
	write(
		formatReport({
			healthy: false,
			cannotRun: why,
			revokedAtEnd: pairing.revoked,
			...(restore !== null
				? {
						restoreOnAbort: restore.timedOut
							? `not finished after ${ABORT_RESTORE_MS / 1000} s: restore by hand from the start tuning line`
							: restore.results,
					}
				: {}),
		}) + "\n",
	)
	exit(2)
}

/** The run's one ending (signals, the deadline, a crash, the wrapper gone): the first runs giveUp, the rest wait for it. */
export function endOnce(
	pairing: Pairing,
	aborts: AbortHooks,
	write?: (text: string) => void,
	exit?: (code: number) => void,
): (why: string) => void {
	let ending = false
	return why => {
		if (ending) return
		ending = true
		void giveUp(why, pairing, aborts, write, exit)
	}
}

/**
 * Ends the run on a crash the run's own try did not catch (an uncaught exception, an unhandled rejection: a throw
 * in a page or socket callback) the way a signal does: `end`, which is giveUp's single, bounded restore, then
 * exit 2 with a report whose `cannotRun` starts "Crashed". Returns the removal.
 */
export function installCrashHandlers(
	target: Pick<NodeJS.Process, "on" | "off">,
	end: (why: string) => void,
): () => void {
	const text = (error: unknown) =>
		error instanceof Error
			? (error.message.split("\n")[0] ?? "")
			: String(error)
	const onException = (error: unknown) =>
		end(`Crashed (uncaught exception): ${text(error)}`)
	const onRejection = (reason: unknown) =>
		end(`Crashed (unhandled rejection): ${text(reason)}`)
	target.on("uncaughtException", onException)
	target.on("unhandledRejection", onRejection)
	return () => {
		target.off("uncaughtException", onException)
		target.off("unhandledRejection", onRejection)
	}
}

async function main(): Promise<void> {
	const pairing = new Pairing()
	const aborts = new AbortHooks()
	let options: Options
	try {
		options = parseOptions(process.argv.slice(2))
	} catch (error) {
		process.stdout.write(
			formatReport({
				healthy: false,
				cannotRun:
					error instanceof CannotRun
						? error.message
						: `ui-check failed: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`,
				revokedAtEnd: null,
			}) + "\n",
		)
		process.exitCode = 2
		return
	}
	const end = endOnce(pairing, aborts)
	// on, not once: a second signal (Ctrl-C reaches scripts/ui-check.mjs and this process, which forwards it)
	// must not take the default exit while giveUp restores
	process.on("SIGINT", () => end("Interrupted"))
	process.on("SIGTERM", () => end("Terminated"))
	process.on("SIGHUP", () => end("Hung up"))
	installCrashHandlers(process, end)
	// scripts/ui-check.mjs runs this in its own process group and holds an IPC channel to it: the channel closing
	// means the wrapper went (killed, crashed) and nobody forwards a Ctrl-C any more, so the run ends, restoring
	// first, instead of driving a core alone. Unreferenced: it must not keep a finished run alive.
	if (process.channel) {
		process.channel.unref()
		process.on("disconnect", () =>
			end("The scripts/ui-check.mjs wrapper went away"),
		)
	}
	const limit =
		options.target === "core"
			? targetDeadline(options).ms
			: options.measure
				? MEASURE_DEADLINE_MS
				: options.scenarios.length > 0
					? SCENARIO_DEADLINE_MS
					: options.flow === "layout"
						? LAYOUT_DEADLINE_MS
						: DEADLINE_MS
	const deadline = setTimeout(
		() => end(`Not finished after ${limit / 1000} s`),
		limit,
	)
	try {
		const { report, healthy, unobserved } = await run(options, pairing, aborts)
		process.stdout.write(formatReport(report) + "\n")
		process.stderr.write(String(report["summary"]) + "\n")
		process.exitCode = healthy ? 0 : unobserved ? 3 : 1
	} catch (error) {
		const message =
			error instanceof CannotRun || error instanceof ReceiverOwned
				? error.message
				: `ui-check failed: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`
		process.stdout.write(
			formatReport({
				healthy: false,
				cannotRun: message,
				revokedAtEnd: pairing.revoked,
			}) + "\n",
		)
		process.exitCode = 2
	} finally {
		clearTimeout(deadline)
	}
}

const invoked = process.argv[1]
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href)
	void main()
