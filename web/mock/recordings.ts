/**
 * Recordings (WG8 inventory, WG9 Keep and delete), served as a protected core serves them so the
 * Recordings drawer can be exercised (a real legacy core does not mount these routes: 404).
 *
 * - GET /api/recordings: newest `modifiedAt` first, ties by id; `limit` (1–200, default 50),
 *   opaque `cursor`, `kind`, `decoderId`, `copies` (default true; `false` leaves copies out of the
 *   listing and `matched`, never `counts`, whose `copiesTotal` counts them; a Kept copy is never
 *   left out nor counted); 400
 *   RECORDINGS_QUERY_INVALID otherwise. Scanner analog items carry `copyOf` (null, or the original's
 *   key and the copy's evidence: one seeded ghost pair).
 * - `sort` (`date`, `frequency`, `duration`), `groupBy=frequency` (a page of channels in `groups`, `sort`
 *   `latest`, `count` or `frequency`) and `groupHz` (one channel, or `unknown`), as the core. Simplified: every
 *   channel is the nearest multiple of 6.25 kHz, where the core asks the band plan for its centres.
 * - GET /api/recordings/:id/file: the WAV (synthetic speech-like bursts, 8 kHz 16-bit mono),
 *   `Content-Disposition: attachment`, no ranges.
 * - PUT / DELETE /api/recordings/:id/keep, DELETE /api/recordings/:id with the core's codes:
 *   RECORDING_NOT_FOUND 404, RECORDING_KEPT and RECORDING_DELETE_UNSUPPORTED 409.
 * Seeds: dsd-fme YSF calls on the mock's talkgroups (a core serves no dsd-fme P25, NXDN, dPMR,
 * ProVoice or M17 call file), digital-voice recorder calls (kind `dv-call`:
 * a P25 call and a D-STAR call, each linked to its Activity row; a core lists no DMR call recording
 * yet) and scanner recordings of seeded
 * discoveries, over three days; a new call lands every NEW_CALL_MS so the drawer's refresh shows something.
 */
import type { FastifyInstance, FastifyReply } from "fastify"
import {
	DISCOVERY_NEAR_DEFAULT_TOLERANCE_HZ,
	RECORDING_DSD_KEY,
	RECORDING_INVENTORY_ID,
	RECORDINGS_CHANNELS_MAX,
	RECORDINGS_NEAR_MAX_TOLERANCE_HZ,
	RECORDINGS_PAGE_LIMIT_DEFAULT,
	RECORDINGS_IN_PROGRESS_MS,
	RECORDINGS_PAGE_LIMIT_MAX,
	recordingCategory,
} from "@wavekit/api-types"
import type {
	RecordingContent,
	RecordingCut,
	RecordingFrequencyGroup,
	RecordingSpeech,
	RecordingInventoryItem,
	RecordingInventoryKind,
	RecordingInventoryPage,
	RecordingsChangedEventData,
} from "@wavekit/api-types"
import type {
	RecordingFacts,
	RecordingTone,
} from "../src/features/transmission/contract.ts"
import { DISCOVERY_SEEDS, seedDiscoveryId } from "./data.ts"
import { manyRecordings } from "./recordings-many.ts"

const RATE = 8000
export const NEW_CALL_MS = 60_000
/** The same with the large catalogue: a busier receiver. */
export const MANY_NEW_CALL_MS = 15_000

interface Seed {
	kind: RecordingInventoryKind
	/** Minutes before the mock started. */
	agoMin: number
	durationS: number
	callType?: "group" | "private" | "unit"
	talkgroup?: string
	source?: string
	/** Scanner recordings: the seeded discovery's frequency (MHz). */
	mhz?: number
	kept?: boolean
	/** Scanner analog recordings: why the file ended early, and its roll-over part. */
	cut?: RecordingCut | null
	part?: number
	parts?: number
	/**
	 * Scanner analog recordings: what the core measured in the file. Default: speech when speech was heard, else unknown.
	 */
	content?: RecordingContent
	/** Scanner analog recordings: the recorder's verdict at the finish (default heard, final). */
	speech?: RecordingSpeech
	keptBy?: string
	/**
	 * Scanner analog recordings: the facts sidecar's tone (the value, null: measured and none heard, "absent": the
	 * member left out), or `false` for a file with no facts at all (an older file). Default: facts without a tone.
	 */
	tone?: RecordingTone | null | "absent" | false
	/** Scanner analog recordings: the core found no clear voice in the file (facts `noClearVoice`). */
	noClearVoice?: boolean
	/**
	 * Scanner analog recordings: a copy (a ghost: the same audio heard again on another frequency) of the seed
	 * with the same `agoMin` at this frequency (MHz), with the copy's own evidence.
	 */
	copyOf?: { mhz: number; evidence: string[] }
}

/**
 * A busy channel's files without a clear voice (WAVEKIT_MOCK_NO_CLEAR_VOICE=1), made up: two runs, one file on
 * its own, and a run the evening before.
 */
const NO_CLEAR_VOICE: readonly Seed[] = [
	...[
		4, 4.4, 4.9, 5.2, 5.6, 12.3, 12.6, 13, 13.2, 13.5, 13.7, 22, 33, 33.4, 34,
		34.5, 35, 35.3, 36, 36.4, 37, 37.6, 38, 38.5, 1500, 1502, 1503, 1505, 1509,
		1511, 1514,
	].map((agoMin, i) => ({
		kind: "scanner-analog" as const,
		agoMin,
		durationS: 4 + ((i * 7) % 11),
		mhz: i % 3 === 0 ? 149.5125 : 149.525,
		content: "unknown" as const,
		speech: "not-heard" as const,
		keptBy: "prior-none",
		noClearVoice: true,
	})),
]

const SEEDS: readonly Seed[] = [
	// The digital-voice call recorder's files (synthetic ids and callsigns): a P25 call, and a
	// D-STAR call, whose file names UR as TGT and MY as SRC.
	{
		kind: "dv-call",
		agoMin: 6,
		durationS: 14,
		callType: "group",
		talkgroup: "2081",
		source: "2081045",
	},
	{
		kind: "dv-call",
		agoMin: 17,
		durationS: 9,
		callType: "group",
		talkgroup: "CQCQCQ",
		source: "N0CALL",
	},
	{
		kind: "dsd-fme-call",
		agoMin: 3,
		durationS: 24,
		callType: "group",
		talkgroup: "2081",
		source: "2081012",
	},
	{
		kind: "dsd-fme-call",
		agoMin: 11,
		durationS: 8,
		callType: "group",
		talkgroup: "9",
		source: "2081045",
	},
	// What a scanner recording can hold besides speech (made-up channels): a pager burst, a data burst, and FM
	// nothing was recognised in. Their Activity rows read "Digital signal" twice and "FM transmission".
	{
		kind: "scanner-analog",
		agoMin: 8,
		durationS: 3,
		mhz: 148.2125,
		content: "pager-burst",
		speech: "not-heard",
		keptBy: "prior-none",
		tone: false,
	},
	{
		kind: "scanner-analog",
		agoMin: 10,
		durationS: 2,
		mhz: 151.0375,
		content: "data-burst",
		speech: "not-heard",
		keptBy: "prior-none",
		tone: false,
	},
	{
		kind: "scanner-analog",
		agoMin: 12,
		durationS: 7,
		mhz: 149.5125,
		content: "unknown",
		speech: "not-heard",
		keptBy: "prior-none",
		tone: false,
	},
	// An unsaved channel heard with its carrier 0.3 kHz off the raster, rolled over before its chain is known:
	// it reads "FM voice", "145.5625" and "Continues…" (naming.ts, recordingCutLabel).
	{
		kind: "scanner-analog",
		agoMin: 20,
		durationS: 90,
		mhz: 145.5628,
		cut: "duration-rollover",
		tone: { kind: "ctcss", hz: 123 },
	},
	// The tone states of the facts sidecar (Transmission view, Tone row): CTCSS, DCS, measured none, not measured,
	// and no facts at all.
	// A ghost pair (made-up frequencies): one voice heard on its channel and again, weaker, off the raster as an
	// intermodulation product at the same time. The copy shows with its "copy" chip until Hide copies.
	{
		kind: "scanner-analog",
		agoMin: 14,
		durationS: 18,
		mhz: 156.8,
		tone: null,
	},
	{
		kind: "scanner-analog",
		agoMin: 14,
		durationS: 18,
		mhz: 156.9137,
		tone: null,
		copyOf: { mhz: 156.8, evidence: ["intermod", "off-raster"] },
	},
	{
		kind: "scanner-analog",
		agoMin: 26,
		durationS: 42,
		mhz: 156.8,
		kept: true,
		keptBy: "own-tone",
		tone: { kind: "ctcss", hz: 88.5 },
	},
	// One long transmission split by roll-overs, its last part cut when the sweep moved on.
	{
		kind: "scanner-analog",
		agoMin: 32,
		durationS: 60,
		mhz: 156.8,
		cut: "duration-rollover",
		part: 1,
		parts: 3,
		tone: { kind: "dcs", code: "023", polarity: "normal" },
	},
	{
		kind: "scanner-analog",
		agoMin: 31,
		durationS: 60,
		mhz: 156.8,
		cut: "duration-rollover",
		part: 2,
		parts: 3,
		tone: { kind: "dcs", code: "023", polarity: "normal" },
	},
	{
		kind: "scanner-analog",
		agoMin: 30,
		durationS: 21,
		mhz: 156.8,
		cut: "scanner-moved",
		part: 3,
		parts: 3,
		tone: { kind: "dcs", code: "023", polarity: "normal" },
	},
	{
		kind: "scanner-analog",
		agoMin: 40,
		durationS: 12,
		mhz: 156.8,
		cut: "source-lost",
		tone: null,
	},
	{
		kind: "scanner-analog",
		agoMin: 44,
		durationS: 9,
		mhz: 156.8,
		cut: "shutdown",
		tone: "absent",
	},
	// Kept with no voice prior and no speech heard in it (the "No speech found" case).
	{
		kind: "scanner-analog",
		agoMin: 52,
		durationS: 30,
		mhz: 156.8,
		speech: "not-heard",
		keptBy: "prior-none",
		tone: false,
	},
	{
		kind: "dsd-fme-call",
		agoMin: 48,
		durationS: 15,
		callType: "group",
		talkgroup: "1201",
		source: "4410022",
	},
	{ kind: "scanner-dv", agoMin: 75, durationS: 19, mhz: 161.15 },
	{
		kind: "dsd-fme-call",
		agoMin: 130,
		durationS: 6,
		callType: "private",
		talkgroup: "2081045",
		source: "2081012",
	},
	{
		kind: "dsd-fme-call",
		agoMin: 205,
		durationS: 31,
		callType: "group",
		talkgroup: "2081",
		source: "2081045",
		kept: true,
	},
	{
		kind: "dsd-fme-call",
		agoMin: 22 * 60,
		durationS: 12,
		callType: "group",
		talkgroup: "9",
		source: "2081012",
	},
	{ kind: "scanner-dv", agoMin: 26 * 60, durationS: 27, mhz: 163.0875 },
	{
		kind: "dsd-fme-call",
		agoMin: 29 * 60,
		durationS: 44,
		callType: "group",
		talkgroup: "1201",
		source: "4410022",
	},
	{
		kind: "dsd-fme-call",
		agoMin: 31 * 60,
		durationS: 9,
		callType: "unit",
		talkgroup: "2081",
		source: "2081099",
	},
	{
		kind: "dsd-fme-call",
		agoMin: 50 * 60,
		durationS: 18,
		callType: "group",
		talkgroup: "2081",
		source: "2081012",
		kept: true,
	},
	{
		kind: "scanner-analog",
		agoMin: 53 * 60,
		durationS: 36,
		mhz: 156.8,
		tone: false,
	},
	{
		kind: "dsd-fme-call",
		agoMin: 55 * 60,
		durationS: 21,
		callType: "group",
		talkgroup: "9",
		source: "2081045",
	},
]

interface Rec {
	item: RecordingInventoryItem
	seed: number
	/** Scanner analog recordings: what the Activity row and record say of the file (the core's payload members). */
	content?: RecordingContent
	signal?: { startedAt: string; durationMs: number }
	/**
	 * A Kept call file whose Keep recorded its clear call verdict (the core's keep entry
	 * `callClear`): listed and served without its call's row. Seeded kept call files have it.
	 */
	callClear?: boolean
	/** A call file listed without its Activity row: the large catalogue's, which seeds no history. */
	unlinked?: boolean
	/**
	 * As the core's catalogue: a file still being written (modified under RECORDINGS_IN_PROGRESS_MS ago) is
	 * neither listed nor served (404) until then, though its Activity row already links it. Only new calls.
	 */
	listedAt?: number
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0")
const localStamp = (d: Date) =>
	`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
const localIso = (d: Date) =>
	`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`

let serial = 0

function makeRec(s: Seed, at: Date): Rec {
	const n = ++serial
	const bytes = 44 + s.durationS * RATE * 2
	const modifiedAt = new Date(at.getTime() + s.durationS * 1000).toISOString()
	if (s.kind === "dsd-fme-call" || s.kind === "dv-call") {
		const type = (s.callType ?? "group").toUpperCase()
		// dsd-fme names its own files; the recorder writes the decoder id in their place. The
		// dsd-fme seeds are YSF: a core lists and plays no dsd-fme P25, NXDN, dPMR, ProVoice or M17
		// call file (dsdFmeCallRecordable), whose name does not carry the call's clear print.
		const name =
			s.kind === "dv-call"
				? `${localStamp(at)}_${pad(n, 5)}_dsd-fme_${type}_TGT_${s.talkgroup ?? "0"}_SRC_${s.source ?? "0"}.wav`
				: `${localStamp(at)}_${pad(n, 5)}_YSF_${type}_TGT_${s.talkgroup ?? "0"}_SRC_${s.source ?? "0"}.wav`
		return {
			seed: n,
			callClear: s.kept === true,
			item: {
				// The recorder's directory is the core's last dsd source.
				id: `dsd:${s.kind === "dv-call" ? 1 : 0}~${name}`,
				key: `dsd~${name}`,
				activityEventId: null,
				kind: s.kind,
				decoderId: "dsd-fme",
				discoveryId: null,
				startedAtLocal: localIso(at),
				modifiedAt,
				bytes,
				durationMs: s.durationS * 1000,
				callType: s.callType ?? null,
				talkgroup: s.talkgroup ?? null,
				source: s.source ?? null,
				frequencyHz: null,
				kept: s.kept === true,
				startedAt: null,
				observationId: null,
				speech: "unchecked",
				keptBy: null,
				facts: null,
			},
		}
	}
	const hz = Math.round((s.mhz ?? 0) * 1e6)
	const index = DISCOVERY_SEEDS.findIndex(d => Math.round(d.mhz * 1e6) === hz)
	const discoveryId =
		index >= 0 ? seedDiscoveryId(index, hz) : `d_01JBRZMOCK${n}`
	const prefix = s.kind === "scanner-dv" ? "dv" : "analog"
	return {
		seed: n,
		...(s.kind === "scanner-analog"
			? {
					content:
						s.content ?? (s.speech === "not-heard" ? "unknown" : "speech"),
					signal: signalOf(s, at),
				}
			: {}),
		item: {
			id: `scan:${discoveryId}~${prefix}-${localStamp(at)}.wav`,
			key: `scan:${discoveryId}~${prefix}-${localStamp(at)}.wav`,
			activityEventId: null,
			kind: s.kind,
			decoderId: null,
			discoveryId,
			startedAtLocal: null,
			modifiedAt,
			bytes,
			durationMs: s.durationS * 1000,
			callType: null,
			talkgroup: null,
			source: null,
			frequencyHz: hz,
			kept: s.kept === true,
			...(s.kind === "scanner-analog"
				? {
						cut: s.cut ?? null,
						part: s.part ?? null,
						parts: s.parts ?? null,
						// linked to its original once every seed is made (createRecordingsState)
						copyOf: null,
					}
				: {}),
			// The receipt's verdict facts (scanner analog only); roll-over parts share an observation.
			startedAt: s.kind === "scanner-analog" ? at.toISOString() : null,
			observationId:
				s.kind === "scanner-analog"
					? s.parts === undefined
						? `o_MOCK${n}`
						: `o_MOCKROLL${hz}`
					: null,
			speech: s.kind === "scanner-analog" ? (s.speech ?? "heard") : "unchecked",
			keptBy: s.kind === "scanner-analog" ? (s.keptBy ?? "final") : null,
			// The kept file's facts sidecar (scanner analog only; null as an older file reads).
			facts:
				s.kind === "scanner-analog" && s.tone !== false
					? factsOf(s, n, discoveryId, hz, at, modifiedAt)
					: null,
		},
	}
}

/** A file opens a little before its signal (the pre-roll) and closes after it (the hang). */
const PRE_ROLL_MS = 250
const HANG_MS = 500

function signalOf(
	s: Seed,
	at: Date,
): { startedAt: string; durationMs: number } {
	return {
		startedAt: new Date(at.getTime() + PRE_ROLL_MS).toISOString(),
		durationMs: s.durationS * 1000 - PRE_ROLL_MS - HANG_MS,
	}
}

/** The store's cut code of a file the item says ended so (facts `finish.cut`). */
const FINISH_CUT: Record<RecordingCut, string> = {
	"scanner-moved": "epoch-changed",
	"duration-rollover": "duration-limit",
	"source-lost": "source-lost",
	shutdown: "shutdown",
}

/** A kept analog file's facts sidecar, as the core writes it (its tone member per `s.tone`). */
function factsOf(
	s: Seed,
	n: number,
	discoveryId: string,
	hz: number,
	at: Date,
	modifiedAt: string,
): RecordingFacts & { noClearVoice?: boolean } {
	const durationMs = s.durationS * 1000
	const facts: RecordingFacts & { noClearVoice?: boolean } = {
		version: 1,
		operationId: `00000000-0000-4000-8000-${pad(n, 12)}`,
		discoveryId,
		observationId: s.parts === undefined ? `o_MOCK${n}` : `o_MOCKROLL${hz}`,
		// the demodulated centre sits a little off the channel
		frequencyHz: hz + 180,
		startedAt: at.toISOString(),
		endedAt: new Date(at.getTime() + durationMs).toISOString(),
		keptAt: modifiedAt,
		durationMs,
		finish: {
			cut: s.cut ? FINISH_CUT[s.cut] : "completed",
			keptBy: s.keptBy ?? "final",
			speechHeard: s.speech === undefined ? true : s.speech === "heard",
			cutActive: s.cut === "scanner-moved" ? true : null,
		},
		admission: {
			frequencyHz: hz + 180,
			reason: null,
			strength: "strong",
			levelFrames: 42,
			spreadDb: 18.4,
			p10Dbfs: -61.2,
			periodicShare: 0.12,
			burstFrames: 7,
		},
	}
	if (s.tone !== undefined && s.tone !== "absent" && s.tone !== false)
		facts.tone = s.tone
	if (s.noClearVoice !== undefined) facts.noClearVoice = s.noClearVoice
	return facts
}

/** Speech-like bursts: a few harmonics of a wandering pitch under a syllable envelope, plus hiss. */
export function synthWav(durationS: number, seed: number): Buffer {
	const frames = Math.round(durationS * RATE)
	const buf = Buffer.alloc(44 + frames * 2)
	buf.write("RIFF", 0, "ascii")
	buf.writeUInt32LE(36 + frames * 2, 4)
	buf.write("WAVE", 8, "ascii")
	buf.write("fmt ", 12, "ascii")
	buf.writeUInt32LE(16, 16)
	buf.writeUInt16LE(1, 20)
	buf.writeUInt16LE(1, 22)
	buf.writeUInt32LE(RATE, 24)
	buf.writeUInt32LE(RATE * 2, 28)
	buf.writeUInt16LE(2, 32)
	buf.writeUInt16LE(16, 34)
	buf.write("data", 36, "ascii")
	buf.writeUInt32LE(frames * 2, 40)
	let x = (seed * 9301 + 49297) % 233280
	const rnd = () => {
		x = (x * 9301 + 49297) % 233280
		return x / 233280
	}
	let phase = 0
	let talk = true
	let left = Math.round(RATE * (0.6 + rnd() * 1.6))
	for (let i = 0; i < frames; i++) {
		if (--left <= 0) {
			talk = !talk
			left = Math.round(RATE * (talk ? 0.8 + rnd() * 2.2 : 0.4 + rnd() * 1.2))
		}
		const t = i / RATE
		const pitch = 120 + 40 * Math.sin(t * 2.1 + seed) + 25 * Math.sin(t * 7.3)
		phase += (2 * Math.PI * pitch) / RATE
		const syll = Math.max(0, Math.sin(t * Math.PI * 4.2 + seed))
		const env = talk ? 0.15 + 0.85 * syll : 0
		const voice =
			Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase)
		const v = env * voice * 0.28 + (rnd() - 0.5) * 0.02
		buf.writeInt16LE(
			Math.max(-32768, Math.min(32767, Math.round(v * 32767))),
			44 + i * 2,
		)
	}
	return buf
}

const KINDS: readonly string[] = [
	"dsd-fme-call",
	"dv-call",
	"scanner-dv",
	"scanner-analog",
]

/** The channel scope of a recordings query, as the core checks it; null when none. */
function recordingsChannelScope(q: {
	channelHz?: string
	nearHz?: string
	toleranceHz?: string
}): { minHz: number; maxHz: number } | null | "invalid" {
	const hz = (v: string | undefined) =>
		v === undefined ? undefined : /^\d{1,13}$/.test(v) ? Number(v) : Number.NaN
	const channel = hz(q.channelHz)
	const near = hz(q.nearHz)
	const tolerance = hz(q.toleranceHz)
	if ([channel, near, tolerance].some(v => Number.isNaN(v))) return "invalid"
	if (channel !== undefined && near !== undefined) return "invalid"
	if (tolerance !== undefined && near === undefined) return "invalid"
	if (tolerance !== undefined && tolerance > RECORDINGS_NEAR_MAX_TOLERANCE_HZ)
		return "invalid"
	if (channel !== undefined) return { minHz: channel, maxHz: channel }
	if (near === undefined) return null
	const t = tolerance ?? DISCOVERY_NEAR_DEFAULT_TOLERANCE_HZ
	return { minHz: near - t, maxHz: near + t }
}

/** `matchedByChannel` of a `nearHz` listing, as the core orders and bounds it. */
function matchedByChannel(
	list: readonly RecordingInventoryItem[],
): { frequencyHz: number; count: number }[] {
	const counts = new Map<number, number>()
	for (const r of list)
		if (r.frequencyHz !== null)
			counts.set(r.frequencyHz, (counts.get(r.frequencyHz) ?? 0) + 1)
	return [...counts]
		.map(([frequencyHz, count]) => ({ frequencyHz, count }))
		.sort((a, b) => b.count - a.count || a.frequencyHz - b.frequencyHz)
		.slice(0, RECORDINGS_CHANNELS_MAX)
}

function compare(a: RecordingInventoryItem, b: RecordingInventoryItem): number {
	if (a.modifiedAt !== b.modifiedAt) return a.modifiedAt < b.modifiedAt ? 1 : -1
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function error(
	reply: FastifyReply,
	status: number,
	code: string,
	message: string,
	err: string,
) {
	return reply
		.code(status)
		.header("Cache-Control", "no-store")
		.send({ error: err, code, message })
}

export interface RecordingsMock {
	/** Adds one fresh call now (also run by the timer). */
	addCall(): RecordingInventoryItem
	stop(): void
}

/** The seeded recordings, made before the routes so Activity history can link them. */
export interface RecordingsState {
	readonly started: number
	readonly recs: Map<string, Rec>
	/** Channel names by Hz (the large catalogue's); a channel without one has none here. */
	readonly names: ReadonlyMap<number, string>
	/** The large catalogue (recordings-many.ts) is in. */
	readonly many: boolean
}

export function createRecordingsState(
	now: () => number = Date.now,
	options: { many?: boolean; noClearVoice?: boolean } = {},
): RecordingsState {
	const started = now()
	const recs = new Map<string, Rec>()
	const made: { s: Seed; r: Rec }[] = []
	const seeds =
		options.noClearVoice === true ? [...SEEDS, ...NO_CLEAR_VOICE] : SEEDS
	for (const s of seeds) {
		const r = makeRec(s, new Date(started - s.agoMin * 60_000))
		recs.set(r.item.id, r)
		made.push({ s, r })
	}
	// a copy names its original: the seed of the same time at the named frequency
	for (const { s, r } of made) {
		const of = s.copyOf
		if (of === undefined) continue
		const root = made.find(
			m =>
				m.s.agoMin === s.agoMin &&
				m.s.mhz === of.mhz &&
				m.s.copyOf === undefined,
		)
		if (root === undefined) continue
		r.item = {
			...r.item,
			copyOf: {
				key: root.r.item.key ?? root.r.item.id,
				evidence: [...of.evidence],
			},
		}
	}
	const many = options.many === true ? manyRecordings() : null
	for (const [i, m] of (many?.recordings ?? []).entries()) {
		// with both options about four files in ten have no clear voice, in runs and alone
		const unclear =
			options.noClearVoice === true && m.content === "speech" && i % 9 < 5
		const r = makeRec(
			unclear
				? { ...m, content: "unknown", speech: "not-heard", noClearVoice: true }
				: { ...m, tone: false },
			new Date(started - m.agoMin * 60_000),
		)
		r.unlinked = true
		if (m.content !== undefined)
			r.item = { ...r.item, content: unclear ? "unknown" : m.content }
		recs.set(r.item.id, r)
	}
	return {
		started,
		recs,
		names: many?.names ?? new Map<number, string>(),
		many: many !== null,
	}
}

/** The mock's channel of a frequency: the nearest multiple of 6.25 kHz (the core asks the band plan). */
export function mockChannelHz(hz: number | null): number | null {
	return hz === null ? null : Math.round(hz / 6250) * 6250
}

/** The channels of a listing, as the core counts them. */
function frequencyGroups(
	list: readonly RecordingInventoryItem[],
	nameOf: (hz: number) => string | null,
): RecordingFrequencyGroup[] {
	const groups = new Map<number | null, RecordingFrequencyGroup>()
	for (const item of list) {
		const hz = mockChannelHz(item.frequencyHz)
		let g = groups.get(hz)
		if (g === undefined) {
			g = {
				frequencyHz: hz,
				name: hz === null ? null : nameOf(hz),
				count: 0,
				analog: 0,
				digital: 0,
				data: 0,
				kept: 0,
				durationMs: 0,
				unknownDurations: 0,
				latest: item.modifiedAt,
			}
			groups.set(hz, g)
		}
		g.count++
		if (item.kept === true) g.kept++
		if (item.kind !== "scanner-analog") g.digital++
		else if (recordingCategory(item.content) === "voice") g.analog++
		else g.data++
		if (item.durationMs === null) g.unknownDurations++
		else g.durationMs += item.durationMs
		if (item.modifiedAt > g.latest) g.latest = item.modifiedAt
	}
	return [...groups.values()]
}

const LAST_HZ = Number.MAX_SAFE_INTEGER

/** The groups' orders, as the core: ties by increasing frequency, null last. */
const GROUP_ORDER: Record<
	string,
	(a: RecordingFrequencyGroup, b: RecordingFrequencyGroup) => number
> = {
	latest: (a, b) => b.latest.localeCompare(a.latest),
	count: (a, b) => b.count - a.count,
	frequency: () => 0,
}

/** The rows' orders, as the core: unknown values last, ties newest first. */
const ROW_ORDER: Record<
	string,
	(a: RecordingInventoryItem, b: RecordingInventoryItem) => number
> = {
	date: () => 0,
	frequency: (a, b) => (a.frequencyHz ?? LAST_HZ) - (b.frequencyHz ?? LAST_HZ),
	duration: (a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1),
}

/** The seeded recordings, oldest first. */
export function recordingSeeds(
	state: RecordingsState,
): readonly RecordingInventoryItem[] {
	return [...state.recs.values()]
		.map(r => r.item)
		.sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt))
}

/**
 * Rule six, as the core: a per-call file (dsd-fme's or the call recorder's) is listed, counted
 * and served only while its call's Activity row links it (`activityEventId`; the core's link
 * index answers only a call row that proves its call clear), or while it is Kept with the clear
 * verdict its Keep recorded (`callClear`). Otherwise: absent, 404.
 */
function callFileShown(r: Rec): boolean {
	const item = r.item
	if (item.kind !== "dsd-fme-call" && item.kind !== "dv-call") return true
	if (item.kept && r.callClear === true) return true
	if (r.unlinked === true) return true
	return (
		typeof item.activityEventId === "string" && item.activityEventId.length > 0
	)
}

/** As the core's link index: the recording's Activity row (`activityEventId`). */
export function linkRecordingActivity(
	state: RecordingsState,
	id: string,
	eventId: string,
): void {
	const r = state.recs.get(id)
	if (r)
		r.item = {
			...r.item,
			activityEventId: eventId,
			...(r.content ? { content: r.content } : {}),
			...(r.signal ? { signal: r.signal } : {}),
		}
}

export function registerRecordingsMock(
	app: FastifyInstance,
	options: {
		now?: () => number
		newCallMs?: number
		state?: RecordingsState
		/** A new call's Activity row (a `call_end` with its link); returns its eventId. */
		onRecording?: (item: RecordingInventoryItem) => string | null
		/** The catalogue changed (the `recordings` socket channel's `recordings:changed`). */
		onChanged?: (event: RecordingsChangedEventData) => void
		/** A channel's saved name; the large catalogue's own names come after it. */
		nameOf?: (hz: number) => string | null
	} = {},
): RecordingsMock {
	const now = options.now ?? Date.now
	const state = options.state ?? createRecordingsState(now)
	const recs = state.recs
	const files = new Map<string, Buffer>()
	const nameOf = (hz: number) =>
		options.nameOf?.(hz) ?? state.names.get(hz) ?? null
	let revision = recs.size
	const changed = (what: "added" | "removed" | "changed") => {
		revision += 1
		options.onChanged?.({
			revision,
			added: what === "added" ? 1 : 0,
			removed: what === "removed" ? 1 : 0,
			changed: what === "changed" ? 1 : 0,
			indexing: false,
		})
	}
	const settling = new Set<ReturnType<typeof setTimeout>>()
	const settled = (r: Rec) => r.listedAt === undefined || now() >= r.listedAt
	const sorted = () =>
		[...recs.values()]
			.filter(r => callFileShown(r) && settled(r))
			.map(r => r.item)
			.sort(compare)

	const NEW_CALLS: readonly Seed[] = [
		{
			kind: "dsd-fme-call",
			agoMin: 0,
			durationS: 11,
			callType: "group",
			talkgroup: "2081",
			source: "2081045",
		},
		{
			kind: "dsd-fme-call",
			agoMin: 0,
			durationS: 7,
			callType: "group",
			talkgroup: "9",
			source: "2081012",
		},
		{
			kind: "dsd-fme-call",
			agoMin: 0,
			durationS: 16,
			callType: "group",
			talkgroup: "1201",
			source: "4410022",
		},
	]
	let fresh = 0
	/** The large catalogue's arrivals: an analog file on one of its named channels, in turn. */
	const manyHz = [...state.names.keys()]
	const nextSeed = (): Seed | undefined => {
		const n = fresh++
		const hz = manyHz[(n * 37) % Math.max(1, manyHz.length)]
		return hz === undefined
			? (NEW_CALLS[n % NEW_CALLS.length] ?? NEW_CALLS[0])
			: {
					kind: "scanner-analog",
					agoMin: 0,
					durationS: 6 + (n % 20),
					mhz: hz / 1e6,
					tone: false,
				}
	}
	const addCall = () => {
		const s = nextSeed()
		if (!s) throw new Error("no new call seed")
		const r = makeRec(s, new Date(now() - s.durationS * 1000 - 2000))
		// linked at once (its call row), served only once quiet: the web shows "Saving", then Play
		r.listedAt = now() + RECORDINGS_IN_PROGRESS_MS
		recs.set(r.item.id, r)
		const listed = setTimeout(() => {
			settling.delete(listed)
			changed("added")
		}, RECORDINGS_IN_PROGRESS_MS)
		listed.unref()
		settling.add(listed)
		const eventId = options.onRecording?.(r.item) ?? null
		if (eventId !== null) r.item = { ...r.item, activityEventId: eventId }
		return r.item
	}
	const timer = setInterval(
		addCall,
		options.newCallMs ?? (state.many ? MANY_NEW_CALL_MS : NEW_CALL_MS),
	)
	timer.unref()

	const lookup = (id: unknown): Rec | null => {
		if (
			typeof id !== "string" ||
			id.length > 100 ||
			!RECORDING_INVENTORY_ID.test(id)
		)
			return null
		const r = recs.get(id)
		return r !== undefined && callFileShown(r) && settled(r) ? r : null
	}
	/** The file route also takes a dsd-fme call's stable key (an Activity row's recording id). */
	const lookupFile = (id: unknown): Rec | null => {
		const r = lookup(id)
		if (r !== null || typeof id !== "string" || !RECORDING_DSD_KEY.test(id))
			return r
		for (const x of recs.values())
			if (x.item.key === id) return callFileShown(x) && settled(x) ? x : null
		return null
	}
	const notFound = (reply: FastifyReply) =>
		error(reply, 404, "RECORDING_NOT_FOUND", "Recording not found", "Not Found")

	app.get<{
		Querystring: {
			limit?: string
			cursor?: string
			kind?: string
			decoderId?: string
			kept?: string
			discoveryId?: string
			talkgroup?: string
			source?: string
			minHz?: string
			maxHz?: string
			channelHz?: string
			nearHz?: string
			toleranceHz?: string
			since?: string
			until?: string
			q?: string
			copies?: string
			sort?: string
			groupBy?: string
			groupHz?: string
		}
	}>("/api/recordings", async (request, reply) => {
		const q = request.query
		const known = new Set([
			"limit",
			"cursor",
			"kind",
			"decoderId",
			"kept",
			"discoveryId",
			"talkgroup",
			"source",
			"minHz",
			"maxHz",
			"channelHz",
			"nearHz",
			"toleranceHz",
			"since",
			"until",
			"q",
			"copies",
			"sort",
			"groupBy",
			"groupHz",
		])
		const invalid = () =>
			error(
				reply,
				400,
				"RECORDINGS_QUERY_INVALID",
				"The recordings query is invalid",
				"Bad Request",
			)
		if (Object.keys(q).some(k => !known.has(k))) return invalid()
		let limit = RECORDINGS_PAGE_LIMIT_DEFAULT
		if (q.limit !== undefined) {
			if (!/^\d{1,3}$/.test(q.limit)) return invalid()
			limit = Number(q.limit)
			if (limit < 1 || limit > RECORDINGS_PAGE_LIMIT_MAX) return invalid()
		}
		if (q.kind !== undefined && !KINDS.includes(q.kind)) return invalid()
		const grouped = q.groupBy !== undefined
		if (grouped && (q.groupBy !== "frequency" || q.groupHz !== undefined))
			return invalid()
		if (
			q.groupHz !== undefined &&
			q.groupHz !== "unknown" &&
			!/^\d{1,13}$/.test(q.groupHz)
		)
			return invalid()
		const sort = q.sort ?? (grouped ? "latest" : "date")
		if (!Object.hasOwn(grouped ? GROUP_ORDER : ROW_ORDER, sort))
			return invalid()
		const groupHz =
			q.groupHz === undefined || q.groupHz === "unknown"
				? null
				: Number(q.groupHz)
		let after: { i: string } | null = null
		if (q.cursor !== undefined) {
			try {
				const parsed = JSON.parse(
					Buffer.from(q.cursor, "base64url").toString("utf8"),
				) as unknown
				const c = parsed as { s?: unknown; i?: unknown }
				// a cursor belongs to its order
				if (c.s !== sort || typeof c.i !== "string") return invalid()
				after = { i: c.i }
			} catch {
				return invalid()
			}
		}
		if (q.kept !== undefined && q.kept !== "true" && q.kept !== "false")
			return invalid()
		if (q.copies !== undefined && q.copies !== "true" && q.copies !== "false")
			return invalid()
		const text = q.q?.trim().toLowerCase()
		const minHz = q.minHz === undefined ? null : Number(q.minHz)
		const maxHz = q.maxHz === undefined ? null : Number(q.maxHz)
		const scope = recordingsChannelScope(q)
		if (scope === "invalid") return invalid()
		const all = sorted()
		const list = all.filter(
			r =>
				(q.kind === undefined || r.kind === q.kind) &&
				(q.decoderId === undefined || r.decoderId === q.decoderId) &&
				(q.kept === undefined || (r.kept === true) === (q.kept === "true")) &&
				(q.copies !== "false" ||
					(r.copyOf ?? null) === null ||
					r.kept === true) &&
				(q.discoveryId === undefined || r.discoveryId === q.discoveryId) &&
				(q.talkgroup === undefined || r.talkgroup === q.talkgroup) &&
				(q.source === undefined || r.source === q.source) &&
				(minHz === null || (r.frequencyHz ?? -1) >= minHz) &&
				(maxHz === null ||
					(r.frequencyHz !== null && r.frequencyHz <= maxHz)) &&
				(scope === null ||
					(r.frequencyHz !== null &&
						r.frequencyHz >= scope.minHz &&
						r.frequencyHz <= scope.maxHz)) &&
				(q.groupHz === undefined || mockChannelHz(r.frequencyHz) === groupHz) &&
				(q.since === undefined || r.modifiedAt >= q.since) &&
				(q.until === undefined || r.modifiedAt <= q.until) &&
				(text === undefined ||
					`${r.talkgroup ?? ""} ${r.source ?? ""} ${r.decoderId ?? ""} ${r.kind} ${
						r.frequencyHz === null ? "" : String(r.frequencyHz / 1e6)
					}`
						.toLowerCase()
						.includes(text)),
		)
		const matched = list.length
		const channels = matchedByChannel(list)
		const rowOrder = ROW_ORDER[sort]
		if (rowOrder) list.sort((a, b) => rowOrder(a, b) || compare(a, b))
		const groups = grouped ? frequencyGroups(list, nameOf) : []
		const groupOrder = GROUP_ORDER[sort]
		if (groupOrder)
			groups.sort(
				(a, b) =>
					groupOrder(a, b) ||
					(a.frequencyHz ?? LAST_HZ) - (b.frequencyHz ?? LAST_HZ),
			)
		const keys = grouped
			? groups.map(g => String(g.frequencyHz ?? "unknown"))
			: list.map(r => r.id)
		// simplified: a cursor names the last row or channel read; one gone since starts over
		const from = after === null ? 0 : keys.indexOf(after.i) + 1
		const last = keys[from + limit - 1]
		const page: RecordingInventoryPage = {
			...(grouped
				? {
						groups: groups.slice(from, from + limit),
						matchedGroups: groups.length,
					}
				: {}),
			items: grouped ? [] : list.slice(from, from + limit),
			nextCursor:
				keys.length > from + limit && last !== undefined
					? Buffer.from(JSON.stringify({ s: sort, i: last })).toString(
							"base64url",
						)
					: null,
			scannedFiles: all.length,
			truncated: false,
			scannedAt: new Date(now()).toISOString(),
			revision,
			indexing: false,
			matched,
			...(q.nearHz === undefined ? {} : { matchedByChannel: channels }),
			counts: {
				total: all.length,
				kept: all.filter(r => r.kept === true).length,
				bytes: all.reduce((n, r) => n + r.bytes, 0),
				byKind: {
					"dsd-fme-call": all.filter(r => r.kind === "dsd-fme-call").length,
					"scanner-dv": all.filter(r => r.kind === "scanner-dv").length,
					"scanner-analog": all.filter(r => r.kind === "scanner-analog").length,
					"dv-call": all.filter(r => r.kind === "dv-call").length,
				},
				copiesTotal: all.filter(
					r => (r.copyOf ?? null) !== null && r.kept !== true,
				).length,
			},
			truncatedBefore: null,
		}
		return reply.header("Cache-Control", "no-store").send(page)
	})

	app.get<{ Params: { id: string } }>(
		"/api/recordings/:id/file",
		async (request, reply) => {
			const r = lookupFile(request.params.id)
			if (!r) return notFound(reply)
			let wav = files.get(r.item.id)
			if (!wav) {
				wav = synthWav((r.item.durationMs ?? 0) / 1000, r.seed)
				files.set(r.item.id, wav)
			}
			const name = r.item.id.slice(r.item.id.indexOf("~") + 1)
			return reply
				.type("audio/wav")
				.header("Content-Disposition", `attachment; filename="${name}"`)
				.header("Accept-Ranges", "none")
				.header("Cache-Control", "no-store")
				.send(wav)
		},
	)

	const keep =
		(kept: boolean) =>
		async (request: { params: { id: string } }, reply: FastifyReply) => {
			const r = lookup(request.params.id)
			if (!r) return notFound(reply)
			const isChange = r.item.kept !== kept
			r.item = { ...r.item, kept }
			// A Keep is reached only while the file is shown (lookup): it records the verdict.
			r.callClear = kept
			if (isChange) changed("changed")
			return reply
				.header("Cache-Control", "no-store")
				.send({ id: r.item.id, kept, changed: isChange })
		}
	app.put<{ Params: { id: string } }>("/api/recordings/:id/keep", keep(true))
	app.delete<{ Params: { id: string } }>(
		"/api/recordings/:id/keep",
		keep(false),
	)

	app.delete<{ Params: { id: string } }>(
		"/api/recordings/:id",
		async (request, reply) => {
			const r = lookup(request.params.id)
			if (!r) return notFound(reply)
			if (r.item.kept)
				return error(
					reply,
					409,
					"RECORDING_KEPT",
					"Recording is kept; unkeep it first",
					"Conflict",
				)
			if (r.item.kind !== "dsd-fme-call" && r.item.kind !== "dv-call")
				return error(
					reply,
					409,
					"RECORDING_DELETE_UNSUPPORTED",
					"This recording cannot be deleted",
					"Conflict",
				)
			recs.delete(r.item.id)
			files.delete(r.item.id)
			changed("removed")
			return reply
				.header("Cache-Control", "no-store")
				.send({ id: r.item.id, deleted: true })
		},
	)

	return {
		addCall,
		stop: () => {
			clearInterval(timer)
			for (const t of settling) clearTimeout(t)
		},
	}
}
