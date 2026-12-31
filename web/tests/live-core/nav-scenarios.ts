/**
 * `node scripts/ui-check.mjs --scenario=<name>|all [--retune-ms=50,250,400]`: band navigation scenarios on the
 * web app's mock core (web/mock, in this process, loopback ports). Each scenario reloads the page on the
 * mock's default tuning, starts `window.__wavekit.navTrace` (dev builds only, web/src/plot/nav-trace.ts),
 * drives the plot with input events sent through the DevTools protocol at 120 Hz, waits 5.5 s for the
 * release window, stops the trace and reduces it in the page with the same reducer the unit tests run.
 * It measures today's behaviour; it judges little: a scenario is ok when it ran, recorded frames and, for a
 * drag, panned about as far as its pointer asked (panCheck).
 *
 * Target mode (`--target=<core URL>`, a core the run does not own): no mock knobs and no frame log, and the
 * harness itself sends no write (HarnessHttp refuses one): every reset and retune is a UI gesture on the page
 * (the tuner island's typed frequency, a click on the plot), so the page's own writes are the only ones, and
 * they are counted per scenario (`pageWrites`). external-retune-mid-drag needs the harness's own write: it is
 * skipped there. The run ends by typing the start tuning back.
 */
import { loadavg } from "node:os"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { CDPSession, Page, Request, Route } from "playwright-core"
import { DRAG_THRESHOLD_PX } from "../../src/plot/layout.ts"
import type { NavFrameSent, NavTraceRecord } from "../../src/plot/nav-trace.ts"
import { within } from "./harness.ts"

/** The gesture scenarios `--scenario=all` runs. */
export const SCENARIOS = [
	"drag-3-spans",
	"drag-inside-zoomed",
	"pinch",
	"wheel-zoom",
	"needle-drag-edge",
	"external-retune-mid-drag",
	"click-near-edge",
	"step-across-edge",
	"tuner-island-jump",
] as const
/** Scenarios named one by one (not in `all`): `retune-100`, 100 click-to-tune retunes. */
export const EXTRA_SCENARIOS = ["retune-100"] as const
export type ScenarioName =
	| (typeof SCENARIOS)[number]
	| (typeof EXTRA_SCENARIOS)[number]

export const isScenario = (name: string): name is ScenarioName =>
	(SCENARIOS as readonly string[]).includes(name) ||
	(EXTRA_SCENARIOS as readonly string[]).includes(name)

/** What target mode skips, and why: these need the harness's own API write. */
export const TARGET_UNSUPPORTED: Readonly<
	Partial<Record<ScenarioName, string>>
> = { "external-retune-mid-drag": "unsupported in target mode" }

/** What each scenario does with the page, for the plan target mode prints before it starts. */
export const SCENARIO_GESTURES: Readonly<Record<ScenarioName, string>> = {
	"drag-3-spans":
		"4 mouse drags of 3/4 of the plot's width towards lower frequencies (a pan may retune on release)",
	"drag-inside-zoomed":
		"3 zoom-in keys (+), then one held drag right by 1/5 of the width and back left by 3/10",
	pinch: "touch emulation on, a two-finger pinch about 60 % of the width",
	"wheel-zoom": "8 ctrl+wheel notches in, then 8 out, at 70 % of the width",
	"needle-drag-edge":
		"a press on the needle dragged to the plot's right edge, held 1.5 s (tunes the channel, may recentre)",
	"external-retune-mid-drag":
		"a drag while another client retunes 400 kHz up (mock only: the harness's own write)",
	"click-near-edge":
		"a click at 98 % of the width, then one at 2 % (click-to-tune: each sends a tune command)",
	"step-across-edge":
		"3 zoom-in keys (+), then 90 ArrowRight presses 80 ms apart (each a tuning step)",
	"tuner-island-jump":
		"types the tuned frequency + 1.7 MHz in the tuner island, Enter, then the start frequency back",
	"retune-100":
		"click-to-tune set to move the centre (this browser's own setting), then N clicks on the plot, each 50-500 kHz from the last (seeded), within 1 MHz of the start centre: N centre retunes",
}

/** The mock's default tuning (web/mock/data.ts): each scenario starts from it. */
const MOCK_CENTRE_HZ = 161_500_000
/** Input events per second (a 120 Hz pointer). */
const INPUT_HZ = 120
/** After the last release: the release window (5 s) and a little more. */
const REST_MS = 5500
/** Before the trace starts: the reloaded plot settles (backfill, first meta, zoom). */
const SETTLE_MS = 1500
const PLOT_WAIT_MS = 60_000

/** The navigation knobs the run sets on the mock (web/mock/server.ts `setNavKnobs`). */
export interface ScenarioKnobs {
	retuneMs: number
	frameLagMs: number
	/** The mock logs its frames around each write (the ground truth of the mislabelled metrics). */
	frameLog: boolean
	/** Share of frames mislabelled after a write (0 off). */
	centreErrorShare: number
	/** Another client's retunes; null none. */
	secondActor: { everyMs: number; stepHz: number } | null
	/** Scanner hops; null none. */
	scanHops: { frequenciesHz: number[]; dwellMs: number } | null
}

/** The knobs a whole run holds (every one but the retune latency, which it steps through, and the frame log,
 * which a mock run always keeps). */
export type RunKnobs = Omit<ScenarioKnobs, "retuneMs" | "frameLog">

/** A frame in the mock's navigation log (web/mock/server.ts `takeNavFrames`), epoch ms. */
export interface ScenarioMockFrame {
	atMs: number
	centreHz: number
	mislabelled: boolean
}

/** What a scenario run needs of the mock core. */
export interface ScenarioMock {
	setNavKnobs(knobs: ScenarioKnobs): void
	/** The frames logged since the last take (only while centreErrorShare or frameLog is on). */
	takeNavFrames(): ScenarioMockFrame[]
}

/** A gesture cut short: the run is aborting (a signal or the deadline). */
export class ScenarioAborted extends Error {}

/** A scan, sweep or hunt owns the receiver: target mode does not start, or stops. */
export class ReceiverOwned extends Error {}

/** A write the harness itself tried in target mode: refused before anything is sent. */
export class TargetWriteRefused extends Error {}

/**
 * The harness's own HTTP to the core (never the page's). In target mode it reads only: `write` throws
 * TargetWriteRefused without sending, so a reset or retune there can only be a UI gesture.
 */
export interface HarnessHttp {
	readonly mode: "mock" | "target"
	get(path: string): Promise<unknown>
	write(method: "POST" | "PATCH", path: string, body: unknown): Promise<number>
}

export function harnessHttp(
	api: string,
	mode: "mock" | "target",
	fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): HarnessHttp {
	const url = (path: string) => `${api.replace(/\/$/, "")}${path}`
	return {
		mode,
		async get(path) {
			const answer = await fetchImpl(url(path), { method: "GET" })
			if (!answer.ok) throw new Error(`GET ${path}: HTTP ${answer.status}`)
			return (await answer.json()) as unknown
		},
		async write(method, path, body) {
			if (mode === "target")
				throw new TargetWriteRefused(
					`target mode: the harness sends no ${method} ${path} (a UI gesture does it, or nothing does)`,
				)
			const answer = await fetchImpl(url(path), {
				method,
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			})
			return answer.status
		},
	}
}

/** A write that is not one of the page's two tune commands, aborted in target mode before it left. */
export interface BlockedWrite {
	method: string
	path: string
	/** classifyWrite's label, or `METHOD /path`. */
	label: string
	why: string
}

/**
 * classifyWrite's label (web/src/plot/nav-trace.ts), mirrored here: that module reads `import.meta.env` and
 * React at load, which Node's type stripping (scripts/ui-check.mjs) does not have. nav-scenarios.test.ts
 * holds the two to the same answers.
 */
export function writeLabel(
	method: string,
	url: string,
	body: unknown,
): string | null {
	const verb = method.toUpperCase()
	if (verb === "GET" || verb === "HEAD") return null
	let path: string
	try {
		path = new URL(url, "http://local").pathname
	} catch {
		return null
	}
	let parsed: unknown = null
	if (typeof body === "string")
		try {
			parsed = JSON.parse(body) as unknown
		} catch {
			parsed = null
		}
	const record =
		typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null
	const num = (v: unknown): v is number =>
		typeof v === "number" && !Number.isNaN(v)
	if (/^\/api\/tuner\/[^/]+\/frequency$/.test(path)) {
		const hz = record?.["hz"]
		return `retune:${num(hz) ? Math.round(hz) : "?"}`
	}
	if (path.startsWith("/api/")) {
		const tuned = record?.["tunedHz"]
		if (num(tuned)) return `tuned:${Math.round(tuned)}`
	}
	if (path === "/api/live-audio/config") {
		if (record === null) return "audio:?"
		const offset = record["offsetHz"]
		if (typeof offset === "number") return `offset:${Math.round(offset)}`
		return `audio:${Object.keys(record).sort().join(",")}`
	}
	if (path.startsWith("/api/tuner/"))
		return `tuner:${path.split("/").pop() ?? ""}`
	return null
}

/** The key a page write is counted under: classifyWrite's label (`retune:<hz>`, `offset:<hz>`, …), else
 * `METHOD /path`. */
export function writeKey(
	method: string,
	url: string,
	body: string | null,
): string {
	let path = url
	try {
		path = new URL(url, "http://local").pathname
	} catch {
		// counted under the raw URL
	}
	return writeLabel(method, url, body) ?? `${method.toUpperCase()} ${path}`
}

/** The body's JSON object, or null. */
function jsonObject(body: string | null): Record<string, unknown> | null {
	if (body === null) return null
	try {
		const value = JSON.parse(body) as unknown
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null
	} catch {
		return null
	}
}

const onlyKey = (body: Record<string, unknown> | null, key: string) =>
	body !== null &&
	Object.keys(body).length === 1 &&
	typeof body[key] === "number" &&
	Number.isFinite(body[key])

/**
 * Target mode's rule for a page request: reads go; of writes, only the two the page sends to tune (the plot's
 * click, drag, keys and the tuner island all go through web/src/features/tuning.ts): `POST
 * /api/tuner/<the pinned tuner>/frequency` with `{hz}` alone (tuner-store.ts `tune`) and `PATCH
 * /api/live-audio/config` with `{offsetHz}` alone (applyTunePlan, restoreCentre, the plot's setOffset). Those
 * bodies are fixed sets: a body with any other key (bandwidth, squelch, mode…) is not a tune and is refused,
 * as is any write before the tuner is pinned, to another tuner, or with a query.
 */
export function targetWriteVerdict(
	method: string,
	url: string,
	body: string | null,
	pinnedSource: string | null,
): { allowed: boolean; why: string | null } {
	const verb = method.toUpperCase()
	if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS")
		return { allowed: true, why: null }
	let parsed: URL
	try {
		parsed = new URL(url, "http://local")
	} catch {
		return { allowed: false, why: "not a URL" }
	}
	if (parsed.search !== "")
		return { allowed: false, why: "a write with a query" }
	const json = jsonObject(body)
	if (
		verb === "POST" &&
		/^\/api\/tuner\/[^/]+\/frequency$/.test(parsed.pathname)
	) {
		if (pinnedSource === null)
			return { allowed: false, why: "a tune before the run pinned its tuner" }
		if (
			parsed.pathname !==
			`/api/tuner/${encodeURIComponent(pinnedSource)}/frequency`
		)
			return { allowed: false, why: `another tuner than ${pinnedSource}` }
		return onlyKey(json, "hz")
			? { allowed: true, why: null }
			: { allowed: false, why: "a frequency body other than {hz}" }
	}
	if (verb === "PATCH" && parsed.pathname === "/api/live-audio/config")
		return onlyKey(json, "offsetHz")
			? { allowed: true, why: null }
			: {
					allowed: false,
					why: `a live-audio change other than offsetHz (${json === null ? "no JSON body" : Object.keys(json).sort().join(",")})`,
				}
	return { allowed: false, why: "not a tune command" }
}

/**
 * Target mode's guard on the page's requests (ui-check.ts routes every same-origin request through `handle`):
 * reads and the two tune commands go on, every other write is aborted and kept until the scenario takes it.
 */
/**
 * The client→server messages target mode lets through on the core's `/ws` socket: the subscriptions the page
 * sends today (web/src/spectrum/socket.ts `subscribeMessage`/`UNSUBSCRIBE_MESSAGE`, web/src/data/events-client.ts
 * `sendSubscribe`, the channel unsubscribe and the activity feed's pair). They change what this socket is sent,
 * nothing on the core; any other message (an unknown type, a binary frame, text that is not a JSON object) is
 * not forwarded.
 */
export function targetSocketVerdict(message: string | Buffer): {
	allowed: boolean
	/** The message's `type`, when it has one. */
	type: string | null
	why: string | null
} {
	if (typeof message !== "string")
		return { allowed: false, type: null, why: "binary frame" }
	let parsed: unknown
	try {
		parsed = JSON.parse(message)
	} catch {
		return { allowed: false, type: null, why: "not JSON" }
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		return { allowed: false, type: null, why: "not a JSON object" }
	const record = parsed as Record<string, unknown>
	const type = typeof record["type"] === "string" ? record["type"] : null
	const keys = Object.keys(record)
	const only = (allowed: readonly string[]) =>
		keys.every(k => allowed.includes(k))
	const channels = record["channels"]
	const channelList =
		Array.isArray(channels) &&
		channels.length > 0 &&
		channels.every(c => typeof c === "string")
	const options = record["options"]
	const optionsOk =
		options === undefined ||
		(typeof options === "object" && options !== null && !Array.isArray(options))
	let ok = false
	if (type === "subscribe")
		ok = only(["type", "channels", "options"]) && channelList && optionsOk
	else if (type === "unsubscribe")
		ok = only(["type", "channels"]) && channelList
	else if (type === "activity:subscribe")
		ok =
			only(["type", "id", "query", "cursor"]) &&
			typeof record["id"] === "string" &&
			(record["cursor"] === undefined || typeof record["cursor"] === "string")
	else if (type === "activity:unsubscribe")
		ok = only(["type", "id"]) && typeof record["id"] === "string"
	if (ok) return { allowed: true, type, why: null }
	let why = "no message type"
	if (type !== null)
		why = SOCKET_MESSAGE_TYPES.includes(type)
			? `unexpected ${type} shape`
			: `message type ${type} is not a subscription`
	return { allowed: false, type, why }
}

/** The `/ws` message types targetSocketVerdict knows. */
const SOCKET_MESSAGE_TYPES: readonly string[] = [
	"subscribe",
	"unsubscribe",
	"activity:subscribe",
	"activity:unsubscribe",
]

export class TargetWriteGuard {
	private pinned: string | null = null
	private blocked: BlockedWrite[] = []
	/** The page's `/ws` sockets relayed to the core through socketMessage's filter. */
	routedSockets = 0

	/** The tuner the run started on: the one tune target allowed. */
	pin(sourceId: string): void {
		this.pinned = sourceId
	}

	get pinnedSource(): string | null {
		return this.pinned
	}

	verdict(method: string, url: string, body: string | null) {
		return targetWriteVerdict(method, url, body, this.pinned)
	}

	async handle(route: Route): Promise<void> {
		const request = route.request()
		const method = request.method()
		const body = request.postData()
		const verdict = this.verdict(method, request.url(), body)
		if (verdict.allowed) {
			await route.continue()
			return
		}
		let path = request.url()
		try {
			path = new URL(path).pathname
		} catch {
			// kept raw
		}
		this.blocked.push({
			method: method.toUpperCase(),
			path,
			label: writeKey(method, request.url(), body),
			why: verdict.why ?? "refused",
		})
		await route.abort("blockedbyclient")
	}

	/**
	 * A request that reached the dev server (ui-check.ts targetProxyFilter, the second line behind `handle`): whether
	 * it may go on through the proxy, by the same verdict. A refused one is answered 403 by the caller and recorded
	 * here, `why` prefixed `dev server:`; `tooLarge` refuses a body the filter did not read whole.
	 */
	proxyRequest(
		method: string,
		url: string,
		body: string | null,
		tooLarge = false,
	): boolean {
		const verdict = tooLarge
			? { allowed: false, why: "a body over the proxy filter's limit" }
			: this.verdict(method, url, body)
		if (verdict.allowed) return true
		let path = url
		try {
			path = new URL(url, "http://local").pathname
		} catch {
			// kept raw
		}
		this.blocked.push({
			method: method.toUpperCase(),
			path,
			label: writeKey(method, url, tooLarge ? null : body),
			why: `dev server: ${verdict.why ?? "refused"}`,
		})
		return false
	}

	/** One more `/ws` socket relayed to the core, once the core accepted it (ui-check.ts relayCoreSockets). */
	socketOpened(): void {
		this.routedSockets += 1
	}

	/**
	 * A message the page sent on a `/ws` socket: whether it may go on to the core (targetSocketVerdict). A refused
	 * one is dropped by the caller and recorded here as a blocked write (`WS <type>`).
	 */
	socketMessage(path: string, message: string | Buffer): boolean {
		const verdict = targetSocketVerdict(message)
		if (verdict.allowed) return true
		this.blocked.push({
			method: "WS",
			path,
			label: `WS ${verdict.type ?? "message"}`,
			why: verdict.why ?? "refused",
		})
		return false
	}

	/** The writes blocked since the last take. */
	take(): BlockedWrite[] {
		const out = this.blocked
		this.blocked = []
		return out
	}
}

/** Job states in which a scan, sweep or identify hunt holds (or will take back) the receiver. */
const OWNING_STATES = new Set([
	"pending",
	"starting",
	"running",
	"holding",
	"paused",
])

/**
 * Who owns the receiver now (GET /api/scanner/jobs, as web/src/data/scanner-store.ts reads it), or null: a
 * live job that is not the passive one (a sweep, a listen-scan or an identify hunt). A paused one counts: it
 * resumes on its own and retunes. A core without a scanner (404) has none; any other failure throws (the run
 * cannot know, so it does not start).
 */
export async function receiverOwner(http: HarnessHttp): Promise<string | null> {
	let rows: unknown
	try {
		rows = await http.get("/api/scanner/jobs")
	} catch (error) {
		if (error instanceof Error && /HTTP 404$/.test(error.message)) return null
		throw new Error(
			`cannot tell whether a scan owns the receiver (${errorText(error)})`,
		)
	}
	if (!Array.isArray(rows))
		throw new Error(
			"cannot tell whether a scan owns the receiver (GET /api/scanner/jobs is no list)",
		)
	for (const row of rows as unknown[]) {
		if (typeof row !== "object" || row === null) continue
		const job = row as {
			id?: unknown
			state?: unknown
			passive?: unknown
			spec?: { kind?: unknown; mode?: unknown }
		}
		if (job.passive === true) continue
		if (typeof job.state !== "string" || !OWNING_STATES.has(job.state)) continue
		const kind =
			typeof job.spec?.kind === "string" && job.spec.kind !== "discover"
				? job.spec.kind
				: typeof job.spec?.mode === "string"
					? job.spec.mode
					: "scan"
		return `a ${kind} job (${String(job.id)}, ${job.state})`
	}
	return null
}

/** The live-audio settings a run must leave as it found them (GET /api/live-audio/status `config`, its source
 * and whether it runs), the channel offset aside: the tuning restore puts that back. */
export type LiveAudioSnapshot = Record<string, unknown>

export async function liveAudioSnapshot(
	http: HarnessHttp,
): Promise<LiveAudioSnapshot | null> {
	let status: unknown
	try {
		status = await http.get("/api/live-audio/status")
	} catch {
		return null
	}
	if (typeof status !== "object" || status === null) return null
	const s = status as {
		config?: unknown
		sourceId?: unknown
		running?: unknown
	}
	const config =
		typeof s.config === "object" && s.config !== null
			? { ...(s.config as Record<string, unknown>) }
			: {}
	delete config["offsetHz"]
	return { ...config, sourceId: s.sourceId ?? null, running: s.running ?? null }
}

/** The keys whose values differ between two snapshots (sorted). */
export function snapshotMismatch(
	a: LiveAudioSnapshot | null,
	b: LiveAudioSnapshot | null,
): string[] {
	if (a === null || b === null) return a === b ? [] : ["(unreadable)"]
	const keys = new Set([...Object.keys(a), ...Object.keys(b)])
	return [...keys]
		.filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
		.sort()
}

/** The start tuning and live audio, one line for a person: what to put back by hand if the run cannot. */
export function startTuningLine(
	start: TuningNow,
	audio: LiveAudioSnapshot | null,
	offsetHz: number | null,
): string {
	const a = audio ?? {}
	const squelch =
		a["squelchMode"] !== undefined
			? `${String(a["squelchMode"])} ${String(a["squelch"])}`
			: String(a["squelch"] ?? "?")
	return (
		`Start tuning: source ${start.sourceId}, centre ${start.centreHz} Hz, rate ${start.sampleRateHz} Hz, tuned ${start.tunedHz} Hz` +
		(start.gain !== null || start.gainMode !== null
			? `, gain ${start.gainMode ?? "?"} ${start.gain === null ? "?" : `${start.gain / 10} dB`}`
			: "") +
		(offsetHz !== null ? ` (offset ${offsetHz} Hz)` : "") +
		`; live audio ${audio === null ? "unreadable" : `${String(a["modulation"] ?? "?")}, bandwidth ${String(a["bandwidth"] ?? "?")} Hz, squelch ${squelch}, listen ${String(a["listenMode"] ?? "?")}, running ${String(a["running"] ?? "?")}`}`
	)
}

/** The reducer's output (web/src/plot/nav-trace.ts NavMetrics), as the page returns it. */
export type ScenarioMetrics = Record<string, number | boolean | null>

/** Whether a drag panned as far as its pointer asked. */
export interface PanCheck {
	expectedPx: number
	achievedPx: number
	tolerancePx: number
	ok: boolean
	/** The sum, for a person: what was expected, from what, and the tolerance's arithmetic. */
	arithmetic: string
}

export interface ScenarioResult {
	scenario: ScenarioName
	/** The mock's retune latency; null in target mode (the core's own). */
	retuneMs: number | null
	frameLagMs: number
	centreErrorShare: number
	ok: boolean
	/** Why it did not run (target mode), or null. */
	skipped: string | null
	error: string | null
	metrics: ScenarioMetrics | null
	/** Input events the harness dispatched (pointer, touch, wheel, key) and their achieved rate inside paced
	 * bursts (events/s over gaps under 100 ms); null with fewer than two. */
	inputEvents: number
	inputRateHz: number | null
	/** The host's load averages (1, 5, 15 min) as the scenario started and ended. */
	loadAvgStart: number[]
	loadAvgEnd: number[]
	panCheck: PanCheck | null
	/** The page's own writes during the scenario, its reset included, by writeKey (classifyWrite's label,
	 * `retune:<hz>`, `offset:<hz>`…, else `METHOD /path`): count. The UI's, never the harness's; in target mode
	 * the ones the guard let through. */
	pageWrites: Record<string, number>
	/** Target mode: the page's writes the guard aborted (any fails the scenario). */
	blockedWrites: BlockedWrite[]
}

/** The tuning a target-mode run started on and ended on (typed back through the tuner island). */
export interface TuningRestore {
	start: TuningNow
	end: TuningNow | null
	ok: boolean
	error: string | null
	/** The page's writes while it typed the tuning back at the end. */
	pageWrites: Record<string, number>
	/** The page's writes the guard aborted then. */
	blockedWrites: BlockedWrite[]
	/** The live-audio settings at the start and the end (offsetHz aside), and the keys that differ. */
	liveAudioStart: LiveAudioSnapshot | null
	liveAudioEnd: LiveAudioSnapshot | null
	liveAudioMismatch: string[]
	/** The sample rate and gain at the end against the start (GET only; never written back). */
	receiverMismatch: ReceiverMismatch[]
	/** Why the restore ran: the run's end, an abort (a signal or the deadline), or an abort that came while the
	 * end's restore was running (it waited for that restore). */
	via: "end" | "abort" | "end+abort"
}

export interface ScenarioReport {
	ok: boolean
	target: "mock" | "core"
	results: ScenarioResult[]
	/** Target mode: the start tuning and whether the run put it back. */
	restore: TuningRestore | null
	/** One line per result, for a person: the metrics in a fixed order. */
	table: string[]
}

interface Geometry {
	left: number
	top: number
	width: number
	height: number
	/** A height where the plot takes presses across its width (page px). */
	y: number
	/** Where the needle is now (page px), null when none is shown. */
	needleX: number | null
}

interface Sample {
	view: { startHz: number; endHz: number } | null
	live: { startHz: number; endHz: number } | null
	tunedHz: number | null
	widthPx: number
	leftPx: number
}

const readSample = (page: Page): Promise<Sample | null> =>
	page.evaluate(
		() =>
			(
				window as unknown as {
					__wavekit?: { navTrace?: { sample(): Sample | null } }
				}
			).__wavekit?.navTrace?.sample() ?? null,
	)

/** The plot's box and needle, and a height free across `fractions` of its width (default: every x the scenarios press). */
async function geometry(
	page: Page,
	fractions: readonly number[] = [0.02, 0.1, 0.3, 0.5, 0.7, 0.85, 0.97, 0.995],
): Promise<Geometry> {
	const box = await page.locator(".wk-plot-body").first().boundingBox()
	const s = await readSample(page)
	if (!box || !s)
		throw new Error("the plot or its navigation trace is not there")
	const span = s.view ? s.view.endHz - s.view.startHz : 0
	const needleX =
		s.view && s.tunedHz !== null && span > 0
			? box.x + ((s.tunedHz - s.view.startHz) / span) * box.width
			: null
	// a height where the plot itself takes the press across the width (islands and drawers lie over it)
	const xs = fractions.map(f => box.x + box.width * f)
	const probe = await page.evaluate(
		({ xs, top, height }) => {
			const misses: string[] = []
			// the waterfall first, then the trace (the tuned card and the dock sit low on the left and middle)
			for (const f of [
				0.62, 0.55, 0.7, 0.48, 0.78, 0.42, 0.85, 0.36, 0.3, 0.25, 0.2, 0.33,
				0.28,
			]) {
				const y = top + height * f
				const miss = xs
					.map(x => document.elementFromPoint(x, y))
					.find(
						el =>
							!el ||
							!el.closest(".wk-plot-body") ||
							el.closest("button, [role=dialog], a, input"),
					)
				if (miss === undefined) return { y, misses }
				misses.push(
					`${Math.round(f * 100)}%: ${miss ? `${miss.tagName.toLowerCase()}.${String(miss.className).split(" ")[0]}` : "nothing"}`,
				)
			}
			return { y: null, misses }
		},
		{ xs, top: box.y, height: box.height },
	)
	if (probe.y === null)
		throw new Error(
			`no height where the plot takes a press across its width (${probe.misses.join("; ")})`,
		)
	return {
		left: box.x,
		top: box.y,
		width: box.width,
		height: box.height,
		y: probe.y,
		needleX,
	}
}

/** Input through the DevTools protocol, paced on an absolute 120 Hz clock; it counts what it sends. */
class Input {
	private readonly cdp: CDPSession
	private next = 0
	/** When each event since the last `take` went (ms, this process's clock). */
	private sentAt: number[] = []
	constructor(cdp: CDPSession) {
		this.cdp = cdp
	}

	private stopped = false

	/** No event after this one: an aborted run stops its gesture where it is (each send throws). */
	stop(): void {
		this.stopped = true
	}

	/** One event sent (also the page's keyboard presses, counted by their callers). Throws once stopped. */
	count(): void {
		if (this.stopped) throw new ScenarioAborted("the run was aborted")
		this.sentAt.push(performance.now())
	}

	/** The events since the last take, and their achieved rate inside paced bursts (gaps under 100 ms). */
	take(): { events: number; rateHz: number | null } {
		const at = this.sentAt
		this.sentAt = []
		return { events: at.length, rateHz: inputRate(at) }
	}

	private async pace(): Promise<void> {
		const now = performance.now()
		if (this.next === 0 || this.next < now - 50) this.next = now
		const wait = this.next - now
		if (wait > 0) await delay(wait)
		this.next += 1000 / INPUT_HZ
	}

	async mouse(
		type: "mousePressed" | "mouseMoved" | "mouseReleased",
		x: number,
		y: number,
		pressed: boolean,
	): Promise<void> {
		await this.pace()
		this.count()
		await this.cdp.send("Input.dispatchMouseEvent", {
			type,
			x,
			y,
			button: type === "mouseMoved" && !pressed ? "none" : "left",
			buttons: pressed || type === "mousePressed" ? 1 : 0,
			clickCount: type === "mouseMoved" ? 0 : 1,
			pointerType: "mouse",
		})
	}

	/** A left-button drag from (x0, y) to (x1, y) over `ms`, released unless `hold`. */
	async drag(
		x0: number,
		x1: number,
		y: number,
		ms: number,
		hold = false,
	): Promise<void> {
		await this.mouse("mouseMoved", x0, y, false)
		await this.mouse("mousePressed", x0, y, true)
		const steps = Math.max(1, Math.round((ms / 1000) * INPUT_HZ))
		for (let k = 1; k <= steps; k++)
			await this.mouse("mouseMoved", x0 + ((x1 - x0) * k) / steps, y, true)
		if (!hold) await this.mouse("mouseReleased", x1, y, false)
	}

	async click(x: number, y: number): Promise<void> {
		await this.mouse("mouseMoved", x, y, false)
		await this.mouse("mousePressed", x, y, true)
		await this.mouse("mouseReleased", x, y, false)
	}

	/** Ctrl + notched wheel at (x, y): `notches` of `deltaY` every `everyMs`. */
	async wheel(
		x: number,
		y: number,
		deltaY: number,
		notches: number,
		everyMs: number,
	): Promise<void> {
		await this.mouse("mouseMoved", x, y, false)
		for (let k = 0; k < notches; k++) {
			this.count()
			await this.cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x,
				y,
				deltaX: 0,
				deltaY,
				modifiers: 2,
				pointerType: "mouse",
			})
			await delay(everyMs)
		}
	}

	/** Touch emulation on or off: a touch-capable page lays itself out for touch, so the pinch scenario turns it
	 * on before it measures the plot and off once its trace is read. */
	async touch(enabled: boolean): Promise<void> {
		await this.cdp.send(
			"Emulation.setTouchEmulationEnabled",
			enabled ? { enabled, maxTouchPoints: 2 } : { enabled },
		)
	}

	/** Two fingers about `mid`, from `from` px apart to `to` apart over `ms`, the midpoint still (touch on). */
	async pinch(
		mid: number,
		y: number,
		from: number,
		to: number,
		ms: number,
	): Promise<void> {
		const points = (d: number) => [
			{ x: mid - d / 2, y, id: 1 },
			{ x: mid + d / 2, y, id: 2 },
		]
		await this.pace()
		this.count()
		await this.cdp.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: points(from),
		})
		const steps = Math.max(1, Math.round((ms / 1000) * INPUT_HZ))
		for (let k = 1; k <= steps; k++) {
			await this.pace()
			this.count()
			await this.cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: points(from + ((to - from) * k) / steps),
			})
		}
		await this.pace()
		this.count()
		await this.cdp.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		})
	}
}

/** Achieved events per second inside paced bursts: over the gaps under 100 ms between consecutive events. */
export function inputRate(sentAt: readonly number[]): number | null {
	let sum = 0
	let n = 0
	for (let k = 1; k < sentAt.length; k++) {
		const gap = (sentAt[k] ?? 0) - (sentAt[k - 1] ?? 0)
		if (gap > 0 && gap < 100) {
			sum += gap
			n++
		}
	}
	return n === 0 ? null : 1000 / (sum / n)
}

/** The share of the expected pan a run may miss, and the plot's dead zone per stroke (px) on top. */
export const PAN_TOLERANCE_SHARE = 0.1

/**
 * Whether a drag panned as far as its pointer asked: `achievedPx` (the camera's travel, panTravelPx) at least
 * `expectedPx` less 10 % and the plot's dead zone (DRAG_THRESHOLD_PX) once per stroke. The 10 % covers the
 * first frame past the dead zone, which the travel leaves out (a 120 Hz pointer moves a few events per page
 * frame), and the release frame's rounding.
 */
export function panCheck(
	expectedPx: number,
	strokes: number,
	achievedPx: number,
	what: string,
): PanCheck {
	const share = PAN_TOLERANCE_SHARE * expectedPx
	const dead = strokes * DRAG_THRESHOLD_PX
	const tolerancePx = share + dead
	const r = (v: number) => Math.round(v * 10) / 10
	const ok = achievedPx >= expectedPx - tolerancePx
	return {
		expectedPx: r(expectedPx),
		achievedPx: r(achievedPx),
		tolerancePx: r(tolerancePx),
		ok,
		arithmetic: `expected ${r(expectedPx)} px (${what}); achieved ${r(achievedPx)} px; tolerance ${PAN_TOLERANCE_SHARE * 100} % × ${r(expectedPx)} = ${r(share)} px + ${strokes} stroke(s) × ${DRAG_THRESHOLD_PX} px dead zone = ${r(tolerancePx)} px; needs ≥ ${r(expectedPx - tolerancePx)} px: ${ok ? "ok" : "the pan did not happen"}`,
	}
}

/** The pan each drag scenario asks of its pointer, for a plot `widthPx` wide; null for the others. */
export function expectedPan(
	name: ScenarioName,
	widthPx: number,
): { px: number; strokes: number; what: string } | null {
	const w = Math.round(widthPx)
	switch (name) {
		case "drag-3-spans":
			return {
				px: 4 * 0.75 * widthPx,
				strokes: 4,
				what: `4 strokes × 0.75 × ${w} px`,
			}
		case "drag-inside-zoomed":
			return {
				px: (0.2 + 0.3) * widthPx,
				strokes: 1,
				what: `one stroke, 0.2 × ${w} px right then 0.3 × ${w} px back`,
			}
		default:
			return null
	}
}

/** mulberry32: the seeded sequence retune-100 walks (the same seed, the same retunes). */
function seeded(seed: number): () => number {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

/** retune-100's step bounds and how far it may wander from the start centre (Hz). */
export const RETUNE_STEP_MIN_HZ = 50_000
export const RETUNE_STEP_MAX_HZ = 500_000
export const RETUNE_EXCURSION_HZ = 1_000_000
/** The seed every retune-100 run walks with. */
export const RETUNE_SEED = 27

/**
 * retune-100's walk: `count` offsets from the start centre (Hz), each 50–500 kHz (1 kHz steps) from the one
 * before (the first from 0), up or down as the seeded draw says, turned back where it would leave ±1 MHz.
 */
export function retuneWalk(seed: number, count: number): number[] {
	const next = seeded(seed)
	const out: number[] = []
	let at = 0
	const steps = (RETUNE_STEP_MAX_HZ - RETUNE_STEP_MIN_HZ) / 1000
	for (let k = 0; k < count; k++) {
		const d = RETUNE_STEP_MIN_HZ + Math.round(next() * steps) * 1000
		let dir = next() < 0.5 ? -1 : 1
		if (Math.abs(at + dir * d) > RETUNE_EXCURSION_HZ) dir = -dir
		at += dir * d
		out.push(at)
	}
	return out
}

/** The mock's default passband (NFM 12.5 kHz), and the WFM one click-near-edge tunes with. */
const NFM_BANDWIDTH_HZ = 12_500
const WIDE_BANDWIDTH_HZ = 150_000
/** The browser's device settings key (web/src/shell/device-prefs.ts DEVICE_STORAGE_KEY). */
const DEVICE_STORAGE_KEY = "wavekit.web.device"

/** This browser's click-to-tune setting (Settings › Spectrum; localStorage, never the core): "centre" makes a
 * click on the plot retune the receiver's centre. Takes effect on the next load. */
async function setClickTuning(
	page: Page,
	clickTuning: "free" | "centre",
): Promise<void> {
	await page.evaluate(
		({ key, clickTuning }) => {
			try {
				const raw = localStorage.getItem(key)
				const prev = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
				localStorage.setItem(key, JSON.stringify({ ...prev, clickTuning }))
			} catch {
				// no storage: the default (free) holds
			}
		},
		{ key: DEVICE_STORAGE_KEY, clickTuning },
	)
}

/** Loads `base` and waits for the plot to show a span. */
async function load(page: Page, base: string): Promise<void> {
	await page.goto(base, { waitUntil: "load" })
	const ready = await within(PLOT_WAIT_MS, async () => {
		const s = await readSample(page).catch(() => null)
		return s !== null && s.view !== null && s.live !== null && s.widthPx > 0
	})
	if (!ready) throw new Error("the plot did not show a span")
}

/**
 * Mock mode: puts the mock back on its default tuning with no offset (and the passband the scenario wants: a
 * wide one reaches past the usable edge sooner) through the harness's own writes, then reloads the page on it.
 */
async function resetMock(
	page: Page,
	http: HarnessHttp,
	base: string,
	bandwidthHz: number,
	clickTuning: "free" | "centre",
): Promise<void> {
	await http.write("POST", "/api/tuner/rtl-0/frequency", {
		hz: MOCK_CENTRE_HZ,
	})
	await http.write("PATCH", "/api/live-audio/config", {
		offsetHz: 0,
		bandwidth: bandwidthHz,
	})
	await setClickTuning(page, clickTuning)
	await load(page, base)
}

/** The receiver's centre and rate (GET /api/tuner, the source the plot shows) and the needle. */
export interface TuningNow {
	sourceId: string
	centreHz: number
	sampleRateHz: number
	tunedHz: number
	/** TunerState `gain` (tenths of a dB) and `gainMode`, null when GET /api/tuner does not say. */
	gain: number | null
	gainMode: string | null
}

/** A receiver setting the run never writes that differs between its start and its end (read by GET alone). */
export interface ReceiverMismatch {
	field: "sampleRateHz" | "gain" | "gainMode"
	start: number | string | null
	end: number | string | null
}

/**
 * The receiver settings target mode never writes, start against end: the sample rate and the gain (value and
 * mode). A difference fails the restore and is reported with both values; nothing is written to fix it (a
 * person, or the core's owner, puts it back from the start tuning line).
 */
export function receiverMismatch(
	start: TuningNow,
	end: TuningNow,
): ReceiverMismatch[] {
	const out: ReceiverMismatch[] = []
	for (const field of ["sampleRateHz", "gain", "gainMode"] as const)
		if (start[field] !== end[field])
			out.push({ field, start: start[field], end: end[field] })
	return out
}

/** Reads the tuning: the tuner `pinned` (the one the run started on), else the one nearest the plot's capture
 * (a GET), and the needle from the page. */
async function tuningNow(
	page: Page,
	http: HarnessHttp,
	pinned: string | null = null,
): Promise<TuningNow> {
	const s = await readSample(page)
	if (!s?.live || s.tunedHz === null)
		throw new Error("the plot shows no capture or needle")
	const mid = (s.live.startHz + s.live.endHz) / 2
	const rows = await http.get("/api/tuner")
	const tuners = (Array.isArray(rows) ? (rows as unknown[]) : []).filter(
		(t): t is { sourceId: string; frequency: number; sampleRate: number } =>
			typeof t === "object" &&
			t !== null &&
			typeof (t as { sourceId?: unknown }).sourceId === "string" &&
			typeof (t as { frequency?: unknown }).frequency === "number" &&
			typeof (t as { sampleRate?: unknown }).sampleRate === "number",
	)
	let best: (typeof tuners)[number] | null = null
	if (pinned !== null) {
		best = tuners.find(t => t.sourceId === pinned) ?? null
		if (best === null)
			throw new Error(`GET /api/tuner no longer lists tuner ${pinned}`)
	}
	for (const t of pinned === null ? tuners : [])
		if (
			best === null ||
			Math.abs(t.frequency - mid) < Math.abs(best.frequency - mid)
		)
			best = t
	if (best === null) throw new Error("GET /api/tuner lists no tuner")
	const row = best as { gain?: unknown; gainMode?: unknown }
	return {
		sourceId: best.sourceId,
		centreHz: best.frequency,
		sampleRateHz: best.sampleRate,
		tunedHz: s.tunedHz,
		gain: typeof row.gain === "number" ? row.gain : null,
		gainMode: typeof row.gainMode === "string" ? row.gainMode : null,
	}
}

/** Types `hz` in the tuner island and presses Enter: the page tunes there (an offset inside the capture, a
 * recentre outside it: web/src/features/tuning.ts). */
async function typeFrequency(
	page: Page,
	input: Input,
	hz: number,
): Promise<void> {
	const digit = page.locator('.wkf-digit[data-digit="4"]').first()
	await digit.focus({ timeout: 10_000 })
	const text = String(Math.round(hz))
	for (const ch of text) {
		input.count()
		await page.keyboard.type(ch, { delay: 0 })
		await delay(30)
	}
	input.count()
	await page.keyboard.press("Enter")
}

/** How long a typed tune may take to show (ms), and how close counts as there (Hz). */
const TUNE_WAIT_MS = 10_000
const TUNE_TOLERANCE_HZ = 1

/**
 * Target mode: puts the start tuning back through the tuner island only. A centre typed inside the capture
 * would only move the channel, so the island first recentres 1.5 capture widths away, then on the centre
 * (outside that capture, so a recentre), then types the tuned frequency (inside it: the offset).
 */
async function restoreByUi(
	page: Page,
	input: Input,
	http: HarnessHttp,
	start: TuningNow,
): Promise<TuningNow> {
	const pinned = start.sourceId
	let now = await tuningNow(page, http, pinned)
	const centreAt = async (hz: number) =>
		within(TUNE_WAIT_MS, async () => {
			now = await tuningNow(page, http, pinned)
			return Math.abs(now.centreHz - hz) <= TUNE_TOLERANCE_HZ
		})
	if (Math.abs(now.centreHz - start.centreHz) > TUNE_TOLERANCE_HZ) {
		if (Math.abs(start.centreHz - now.centreHz) < now.sampleRateHz / 2 + 1) {
			const hop = 1.5 * Math.max(now.sampleRateHz, start.sampleRateHz)
			const away =
				start.centreHz + hop <= 1_700_000_000
					? start.centreHz + hop
					: start.centreHz - hop
			await typeFrequency(page, input, away)
			if (!(await centreAt(away)))
				throw new Error(`the tuner island did not recentre on ${away} Hz`)
		}
		await typeFrequency(page, input, start.centreHz)
		if (!(await centreAt(start.centreHz)))
			throw new Error(
				`the tuner island did not recentre on ${start.centreHz} Hz`,
			)
	}
	if (Math.abs(now.tunedHz - start.tunedHz) > TUNE_TOLERANCE_HZ) {
		await typeFrequency(page, input, start.tunedHz)
		await within(TUNE_WAIT_MS, async () => {
			now = await tuningNow(page, http, pinned)
			return Math.abs(now.tunedHz - start.tunedHz) <= TUNE_TOLERANCE_HZ
		})
	}
	return now
}

/** Focus the plot and press a key `times`, `everyMs` apart. */
async function plotKeys(
	page: Page,
	input: Input,
	key: string,
	times: number,
	everyMs: number,
): Promise<void> {
	await page.locator(".wk-plot-body").first().focus()
	for (let k = 0; k < times; k++) {
		input.count()
		await page.keyboard.press(key)
		await delay(everyMs)
	}
}

/** How long retune-100 waits for each retune's capture, and the rest after it (ms). */
const RETUNE_LAND_MS = 3000
const RETUNE_REST_MS = 150

/** retune-100: clicks on the plot at each step of the walk, waiting for the capture to follow each. */
async function retuneClicks(
	page: Page,
	input: Input,
	count: number,
): Promise<{ outOfView: number; notLanded: number }> {
	const s0 = await readSample(page)
	if (!s0?.live) throw new Error("the plot shows no capture")
	const centre0 = (s0.live.startHz + s0.live.endHz) / 2
	let outOfView = 0
	let notLanded = 0
	for (const offset of retuneWalk(RETUNE_SEED, count)) {
		const target = centre0 + offset
		const s = await readSample(page)
		const box = await page.locator(".wk-plot-body").first().boundingBox()
		if (!s?.view || !box) throw new Error("the plot is gone")
		let f = (target - s.view.startHz) / (s.view.endHz - s.view.startHz)
		if (f < 0.03 || f > 0.97) {
			outOfView++
			f = Math.min(0.97, Math.max(0.03, f))
		}
		const g = await geometry(page, [f])
		await input.click(g.left + g.width * f, g.y)
		const tolerance = Math.max(25_000, 0.02 * (s.view.endHz - s.view.startHz))
		const landed = await within(RETUNE_LAND_MS, async () => {
			const n = await readSample(page)
			return (
				n?.live !== null &&
				n?.live !== undefined &&
				Math.abs((n.live.startHz + n.live.endHz) / 2 - target) <= tolerance
			)
		})
		if (!landed) notLanded++
		await delay(RETUNE_REST_MS)
	}
	return { outOfView, notLanded }
}

/** What a drive tells beside the trace. */
interface DriveNotes {
	retuneOutOfView?: number
	retuneNotLanded?: number
}

/** Drives one scenario between the trace's start and stop. */
async function drive(
	name: ScenarioName,
	page: Page,
	input: Input,
	http: HarnessHttp,
	retuneCount: number,
): Promise<DriveNotes> {
	const g = await geometry(page)
	const y = g.y
	const x = (f: number) => g.left + g.width * f
	switch (name) {
		case "drag-3-spans":
			// four strokes of three quarters of the width: three view widths towards lower frequencies
			for (let k = 0; k < 4; k++) {
				// chips move with the band: find a free height again before each press
				const at = k === 0 ? y : (await geometry(page)).y
				await input.drag(x(0.1), x(0.85), at, 1000)
				await delay(300)
			}
			return {}
		case "drag-inside-zoomed":
			await input.drag(x(0.4), x(0.6), y, 1000, true)
			for (let k = 1; k <= 180; k++)
				await input.mouse(
					"mouseMoved",
					x(0.6) - (g.width * 0.3 * k) / 180,
					y,
					true,
				)
			await input.mouse("mouseReleased", x(0.3), y, false)
			return {}
		case "pinch":
			await input.pinch(x(0.6), y, 200, 600, 1000)
			return {}
		case "wheel-zoom":
			await input.wheel(x(0.7), y, -100, 8, 60)
			await delay(1000)
			await input.wheel(x(0.7), y, 100, 8, 60)
			return {}
		case "needle-drag-edge": {
			const from = g.needleX ?? x(0.5)
			await input.drag(from, x(0.995), y, 1000, true)
			await delay(1500)
			await input.mouse("mouseReleased", x(0.995), y, false)
			return {}
		}
		case "external-retune-mid-drag": {
			await input.mouse("mouseMoved", x(0.3), y, false)
			await input.mouse("mousePressed", x(0.3), y, true)
			const steps = 2 * INPUT_HZ
			let retune: Promise<unknown> | null = null
			for (let k = 1; k <= steps; k++) {
				if (k === INPUT_HZ)
					// another client retunes the receiver 400 kHz up, halfway through the drag (mock only:
					// HarnessHttp refuses it in target mode, which skips this scenario anyway)
					retune = http
						.write("POST", "/api/tuner/rtl-0/frequency", {
							hz: MOCK_CENTRE_HZ + 400_000,
						})
						.catch(() => null)
				await input.mouse(
					"mouseMoved",
					x(0.3) + (g.width * 0.4 * k) / steps,
					y,
					true,
				)
			}
			await input.mouse("mouseReleased", x(0.7), y, false)
			await retune
			return {}
		}
		case "click-near-edge":
			// a 150 kHz passband (mock): the outer few percent of the view lie past the usable edge
			await input.click(x(0.98), y)
			await delay(3000)
			// the first tune may open a card over part of the plot: a height free where the second press lands
			await input.click(x(0.02), (await geometry(page, [0.02])).y)
			return {}
		case "step-across-edge":
			// zoomed in, from the centre: across the view's edge, then the capture's usable edge
			await plotKeys(page, input, "ArrowRight", 90, 80)
			return {}
		case "tuner-island-jump": {
			// 1.7 MHz up and back (on the mock: 163.2 MHz and 161.5 MHz, as typed before)
			const from = (await readSample(page))?.tunedHz ?? MOCK_CENTRE_HZ
			for (const target of [from + 1_700_000, from]) {
				await typeFrequency(page, input, target)
				await delay(3000)
			}
			return {}
		}
		case "retune-100": {
			const { outOfView, notLanded } = await retuneClicks(
				page,
				input,
				retuneCount,
			)
			return { retuneOutOfView: outOfView, retuneNotLanded: notLanded }
		}
	}
}

/** What a scenario sets up before its trace starts (a zoom, touch), so the trace holds only the gesture. */
async function prepare(
	name: ScenarioName,
	page: Page,
	input: Input,
): Promise<void> {
	if (name === "drag-inside-zoomed" || name === "step-across-edge")
		await plotKeys(page, input, "+", 3, 200)
	// the page lays itself out for touch: on before the settle, so geometry() measures that layout
	if (name === "pinch") await input.touch(true)
}

/**
 * Why a needle drag did not grab the needle, or null when it did: the tuned frequency moved while the
 * pointer was down, and the view did not slide with the pointer (a pan instead of a needle drag).
 */
export function needleGrabError(
	trace: readonly NavTraceRecord[],
): string | null {
	const held = trace.filter(r => r.pointers > 0)
	const press = held[0]
	const last = held[held.length - 1]
	if (!press || !last) return "the trace holds no press"
	if (
		press.tunedHz === null ||
		last.tunedHz === null ||
		press.startHz === null ||
		press.endHz === null ||
		press.pointerX === null
	)
		return "the press shows no needle or view"
	const hzPerPx = (press.endHz - press.startHz) / Math.max(1, press.widthPx)
	if (Math.abs(last.tunedHz - press.tunedHz) <= hzPerPx)
		return "the needle did not move: the press missed it"
	// halfway through the pointer's travel, well before any edge follow
	const pressX = press.pointerX
	const travel = (last.pointerX ?? pressX) - pressX
	const mid = held.find(
		r =>
			r.pointerX !== null &&
			Math.abs(r.pointerX - pressX) >= Math.abs(travel) / 2,
	)
	if (mid && mid.startHz !== null) {
		const slidPx = Math.abs(mid.startHz - press.startHz) / hzPerPx
		if (slidPx > Math.max(2, Math.abs(travel) / 4))
			return `the view slid ${Math.round(slidPx)} px with the pointer: a pan, not a needle drag`
	}
	return null
}

const METRIC_ORDER = [
	"anchorDriftPxMax",
	"anchorDriftPxP95",
	"releaseDeltaPx",
	"stepOutsideMotionPxMax",
	"stillDragCameraStepPxMax",
	"discontinuities",
	"panTravelPx",
	"tuneCommandsDuringPan",
	"tuneCommandsAtRelease",
	"retunesSent",
	"plotCommitsPer2sPan",
	"drawIntervalMsP95",
	"tuneToFrameMsP50",
	"tuneToFrameMsP90",
	"tuneToFrameMissed",
	"gestureToFrameMsP50",
	"gestureToFrameMsP90",
	"mislabelledFrames",
	"mislabelledDraws",
	"mislabelledDrawShare",
	"wrongRowsCommanded",
	"wrongRowsRelay",
	"wrongRowsUnverified",
	"newCentreDrawsCommanded",
	"newCentreDrawsRelay",
	"newCentreDrawsUnverified",
	"truncated",
] as const

const cell = (v: number | boolean | null | undefined): string =>
	v === null || v === undefined
		? "–"
		: typeof v === "boolean"
			? v
				? "yes"
				: "no"
			: Number.isInteger(v)
				? String(v)
				: v.toFixed(v < 1 && v > -1 ? 3 : 1)

export function scenarioTable(results: readonly ScenarioResult[]): string[] {
	const tail = (r: ScenarioResult) =>
		`${cell(r.inputRateHz)} | ${cell(r.loadAvgStart[0] ?? null)} | ${r.panCheck === null ? "–" : r.panCheck.ok ? "ok" : "MISSED"}`
	return [
		`scenario | retuneMs | ${METRIC_ORDER.join(" | ")} | inputHz | load1 | pan`,
		...results.map(r =>
			r.skipped !== null
				? `${r.scenario} | ${cell(r.retuneMs)} | SKIPPED: ${r.skipped}`
				: r.metrics === null
					? `${r.scenario} | ${cell(r.retuneMs)} | FAILED: ${r.error ?? "unknown"}`
					: `${r.scenario} | ${cell(r.retuneMs)} | ${METRIC_ORDER.map(k => cell(r.metrics?.[k])).join(" | ")} | ${tail(r)}`,
		),
	]
}

export interface ScenarioRun {
	/** The page's origin (the dev server). */
	base: string
	names: readonly ScenarioName[]
	/** Mock mode: the retune latencies to step through. Ignored in target mode. */
	retuneMs: readonly number[]
	/** Mock mode: the knobs the whole run holds. Ignored in target mode. */
	knobs: RunKnobs
	/** The mock core, or null: target mode (no knobs, no frame log, `http` in target mode). */
	mock: ScenarioMock | null
	/** The harness's own HTTP to the core: in target mode it refuses every write. */
	http: HarnessHttp
	/** retune-100's retunes (100 unless a test asks for fewer). */
	retuneCount: number
	/** Keeps each raw trace there (outside the repository), or null. */
	outDir: string | null
	/** Target mode: the guard every page request goes through (ui-check.ts routes them); the run pins the
	 * start tuner on it and takes its blocked writes per scenario. */
	guard?: TargetWriteGuard
	/** Target mode: registers what an abort (a signal, the deadline) runs before the process exits: it stops
	 * the gestures and types the start tuning back; returns the unregister. */
	onAbort?: (hook: () => Promise<unknown>) => () => void
	/** Target mode: where the start tuning line goes (for a person to restore by hand). */
	log?: (line: string) => void
}

const errorText = (error: unknown) =>
	error instanceof Error ? (error.message.split("\n")[0] ?? "error") : "error"

const loads = () => loadavg().map(v => Math.round(v * 100) / 100)

/**
 * Runs every scenario (in mock mode at every retune latency). In target mode the harness reads the start
 * tuning, makes every reset a UI gesture (restoreByUi) and refuses its own writes (HarnessHttp).
 */
export async function runScenarios(
	page: Page,
	run: ScenarioRun,
): Promise<ScenarioReport> {
	const { base, names, mock, http, outDir, retuneCount } = run
	const targetMode = mock === null
	if (targetMode !== (http.mode === "target"))
		throw new Error("target mode needs a target-mode HarnessHttp, and back")
	const { frameLagMs, centreErrorShare } = run.knobs
	const cdp = await page.context().newCDPSession(page)
	const input = new Input(cdp)
	const results: ScenarioResult[] = []
	// the page's own writes, per scenario
	let pageWrites: Record<string, number> = {}
	const guard = run.guard ?? null
	if (targetMode && guard === null)
		throw new Error("target mode needs the page's write guard")
	const onRequest = (request: Request) => {
		const method = request.method().toUpperCase()
		if (method === "GET" || method === "HEAD" || method === "OPTIONS") return
		const body = request.postData()
		// a write the guard aborts never reaches the core: it is listed in blockedWrites instead
		if (guard !== null && !guard.verdict(method, request.url(), body).allowed)
			return
		const key = writeKey(method, request.url(), body)
		pageWrites[key] = (pageWrites[key] ?? 0) + 1
	}
	page.on("request", onRequest)
	let restore: TuningRestore | null = null
	if (targetMode) {
		const owner = await receiverOwner(http)
		if (owner !== null)
			throw new ReceiverOwned(
				`${owner} owns the receiver: target mode does not start while a scan, sweep or hunt runs`,
			)
		const start = await tuningNow(page, http)
		guard?.pin(start.sourceId)
		const liveAudioStart = await liveAudioSnapshot(http)
		const offset = await http
			.get("/api/live-audio/status")
			.then(st => (st as { config?: { offsetHz?: unknown } }).config?.offsetHz)
			.catch(() => null)
		run.log?.(
			startTuningLine(
				start,
				liveAudioStart,
				typeof offset === "number" ? offset : null,
			),
		)
		restore = {
			start,
			end: null,
			ok: false,
			error: null,
			pageWrites: {},
			blockedWrites: [],
			liveAudioStart,
			liveAudioEnd: null,
			liveAudioMismatch: [],
			receiverMismatch: [],
			via: "end",
		}
	}
	// target mode: an abort stops the gestures (the input throws) and shares the end's restore
	let aborted = false
	/** A scan took the receiver during the run: the remaining scenarios do not run. */
	let ownedStop = false
	let restoring: Promise<void> | null = null
	const restoreInput = new Input(cdp)
	const finishRestore = (via: "end" | "abort"): Promise<void> =>
		(restoring ??= (async () => {
			if (restore === null) return
			restore.via = via
			pageWrites = {}
			try {
				// a scan that took the receiver meanwhile is not fought: a tune would preempt it
				const owner = await receiverOwner(http)
				if (owner !== null)
					throw new ReceiverOwned(
						`${owner} owns the receiver now: the start tuning was not typed back`,
					)
				// a button a cut-short drag held comes up first
				await cdp
					.send("Input.dispatchMouseEvent", {
						type: "mouseReleased",
						x: 0,
						y: 0,
						button: "left",
						buttons: 0,
						clickCount: 1,
					})
					.catch(() => undefined)
				await setClickTuning(page, "free")
				await load(page, base)
				restore.end = await restoreByUi(page, restoreInput, http, restore.start)
				const tuned =
					Math.abs(restore.end.centreHz - restore.start.centreHz) <=
						TUNE_TOLERANCE_HZ &&
					Math.abs(restore.end.tunedHz - restore.start.tunedHz) <=
						TUNE_TOLERANCE_HZ
				restore.liveAudioEnd = await liveAudioSnapshot(http)
				restore.liveAudioMismatch = snapshotMismatch(
					restore.liveAudioStart,
					restore.liveAudioEnd,
				)
				restore.receiverMismatch = receiverMismatch(restore.start, restore.end)
				restore.ok =
					tuned &&
					restore.liveAudioMismatch.length === 0 &&
					restore.receiverMismatch.length === 0
				if (!tuned) restore.error = "the tuning typed back did not land"
				else if (restore.liveAudioMismatch.length > 0)
					restore.error = `live audio changed: ${restore.liveAudioMismatch.join(", ")}`
				else if (restore.receiverMismatch.length > 0)
					restore.error = `receiver changed (not written back): ${restore.receiverMismatch.map(m => `${m.field} ${String(m.start)} -> ${String(m.end)}`).join(", ")}`
			} catch (error) {
				restore.error = errorText(error)
			}
			restore.pageWrites = pageWrites
			restore.blockedWrites = guard?.take() ?? []
			if (restore.blockedWrites.length > 0) restore.ok = false
		})())
	const unregister =
		targetMode && run.onAbort
			? run.onAbort(async () => {
					aborted = true
					input.stop()
					// the end's restore already running: this abort waits for it, and the report says both
					if (restoring !== null && restore?.via === "end")
						restore.via = "end+abort"
					await finishRestore("abort")
					return restore
				})
			: null
	/** Between steps of a target-mode reset: an abort stops here. */
	const notAborted = () => {
		if (aborted) throw new ScenarioAborted("the run was aborted")
	}
	const latencies: readonly (number | null)[] = targetMode
		? [null]
		: run.retuneMs
	try {
		for (const latency of latencies)
			for (const name of names) {
				if (aborted || ownedStop) break
				const result: ScenarioResult = {
					scenario: name,
					retuneMs: latency,
					frameLagMs: targetMode ? 0 : frameLagMs,
					centreErrorShare: targetMode ? 0 : centreErrorShare,
					ok: false,
					skipped: null,
					error: null,
					metrics: null,
					inputEvents: 0,
					inputRateHz: null,
					loadAvgStart: loads(),
					loadAvgEnd: [],
					panCheck: null,
					pageWrites: {},
					blockedWrites: [],
				}
				const unsupported = targetMode ? TARGET_UNSUPPORTED[name] : undefined
				if (unsupported !== undefined) {
					result.ok = true
					result.skipped = unsupported
					result.loadAvgEnd = loads()
					results.push(result)
					continue
				}
				pageWrites = {}
				const clickTuning = name === "retune-100" ? "centre" : "free"
				try {
					if (mock !== null) {
						mock.setNavKnobs({
							...run.knobs,
							retuneMs: latency ?? 0,
							frameLog: true,
						})
						await resetMock(
							page,
							http,
							base,
							name === "click-near-edge" ? WIDE_BANDWIDTH_HZ : NFM_BANDWIDTH_HZ,
							clickTuning,
						)
					} else if (restore !== null) {
						// a scan that started since: stop here, without a tune that would preempt it
						const owner = await receiverOwner(http)
						if (owner !== null)
							throw new ReceiverOwned(
								`${owner} took the receiver during the run: the remaining scenarios were not run`,
							)
						guard?.take()
						// every reset a UI gesture: the tuner island types the start tuning back
						notAborted()
						await setClickTuning(page, "free")
						notAborted()
						await load(page, base)
						await restoreByUi(page, input, http, restore.start)
						if (clickTuning !== "free") {
							notAborted()
							await setClickTuning(page, clickTuning)
							notAborted()
							await load(page, base)
						}
					}
					await prepare(name, page, input)
					await delay(SETTLE_MS)
					// the frame log starts with the trace
					mock?.takeNavFrames()
					await page.evaluate(() =>
						(
							window as unknown as {
								__wavekit?: { navTrace?: { start(): void } }
							}
						).__wavekit?.navTrace?.start(),
					)
					input.take()
					const widthPx = (await readSample(page))?.widthPx ?? 0
					const notes = await drive(name, page, input, http, retuneCount)
					const sent = input.take()
					result.inputEvents = sent.events
					result.inputRateHz =
						sent.rateHz === null ? null : Math.round(sent.rateHz * 10) / 10
					await delay(REST_MS)
					const drag = name === "needle-drag-edge" ? "still" : "pan"
					const logged = mock?.takeNavFrames() ?? []
					const out = await page.evaluate(
						({ drag, keep, logged, withLog }) => {
							const api = (
								window as unknown as {
									__wavekit?: {
										navTrace?: {
											stop(): unknown[]
											metrics(
												t: unknown[],
												o: { drag: string; frames?: NavFrameSent[] },
											): Record<string, number | boolean | null>
										}
									}
								}
							).__wavekit?.navTrace
							if (!api) return null
							const trace = api.stop()
							// the mock's epoch ms on this page's performance clock
							const origin = performance.timeOrigin
							const frames = logged.map(f => ({ ...f, atMs: f.atMs - origin }))
							return {
								metrics: api.metrics(
									trace,
									withLog ? { drag, frames } : { drag },
								),
								trace: keep ? trace : null,
							}
						},
						{
							drag,
							keep: outDir !== null || name === "needle-drag-edge",
							logged,
							// a mock run always logs its frames (the ground truth); a core has no log
							withLog: mock !== null,
						},
					)
					if (out === null)
						throw new Error(
							"no navigation trace in this build (dev builds only)",
						)
					result.metrics = {
						...out.metrics,
						...(notes.retuneOutOfView !== undefined
							? { retuneClicksOutOfView: notes.retuneOutOfView }
							: {}),
						...(notes.retuneNotLanded !== undefined
							? { retuneClicksNotLanded: notes.retuneNotLanded }
							: {}),
					}
					result.ok = Number(out.metrics["frames"] ?? 0) > 0
					if (!result.ok) result.error = "the trace recorded no frames"
					else if (name === "needle-drag-edge") {
						const missed = needleGrabError(
							(out.trace ?? []) as NavTraceRecord[],
						)
						if (missed !== null) {
							result.ok = false
							result.error = missed
						}
					}
					const pan = expectedPan(name, widthPx)
					if (pan !== null) {
						result.panCheck = panCheck(
							pan.px,
							pan.strokes,
							Number(out.metrics["panTravelPx"] ?? 0),
							pan.what,
						)
						if (!result.panCheck.ok && result.ok) {
							result.ok = false
							result.error = `pan: ${result.panCheck.arithmetic}`
						}
					}
					if (outDir !== null && out.trace !== null)
						await writeFile(
							join(
								outDir,
								`nav-${name}-${latency === null ? "target" : `${latency}ms`}.json`,
							),
							JSON.stringify(out.trace),
						)
				} catch (error) {
					// an abort's restore reloads the page under the gesture: whatever failed then, the abort did it
					result.error = aborted ? "the run was aborted" : errorText(error)
					if (error instanceof ReceiverOwned) ownedStop = true
					// what the page showed when it failed, beside the traces
					if (outDir !== null)
						await page
							.screenshot({
								path: join(
									outDir,
									`nav-${name}-${latency === null ? "target" : `${latency}ms`}-error.png`,
								),
							})
							.catch(() => undefined)
					// a trace left running would hold the next scenario's start
					await page
						.evaluate(() =>
							(
								window as unknown as {
									__wavekit?: { navTrace?: { stop(): unknown } }
								}
							).__wavekit?.navTrace?.stop(),
						)
						.catch(() => undefined)
				} finally {
					if (name === "pinch") await input.touch(false).catch(() => undefined)
					result.pageWrites = pageWrites
					result.loadAvgEnd = loads()
					if (guard !== null) {
						result.blockedWrites = guard.take()
						if (result.blockedWrites.length > 0) {
							result.ok = false
							result.error = `the page sent ${result.blockedWrites.length} write(s) target mode blocks: ${result.blockedWrites
								.map(b => `${b.method} ${b.path} (${b.why})`)
								.join("; ")}`
						}
					}
				}
				results.push(result)
				if (ownedStop) break
			}
	} finally {
		// the run ends on the tuning it found, typed back in the tuner island (shared with an abort's)
		await finishRestore(aborted ? "abort" : "end")
		unregister?.()
		page.off("request", onRequest)
		await cdp.detach().catch(() => undefined)
	}
	return {
		ok: results.every(r => r.ok) && (restore === null || restore.ok),
		target: targetMode ? "core" : "mock",
		results,
		restore,
		table: scenarioTable(results),
	}
}
