// Activity row anatomy (Activity board): type tile, title and time, a subtitle (protocol and who), then
// the message in full (up to three lines) or the readings. Pure functions over ActivitySummary.
import type {
	ActivityCategory,
	ActivitySummary,
	DecodeField,
} from "@wavekit/api-types"
import type { CategoryName } from "@wavekit/brand/react"

import {
	evidenceOfRow,
	knownRecordingName,
	liveTransmissionName,
	recordingName,
} from "../../data/recording-names.ts"
import { clockText, convertMeasure, dateText, startOfDay } from "../display.ts"
import { formatMHz } from "../format.ts"
import {
	channelMHz,
	protocolSpelling,
	savedNameAt,
	transmissionSubtitle,
	transmissionTitle,
} from "../naming.ts"
import { formatDuration } from "../recordings/model.ts"
import { QUIET_LINE_PX } from "../../ui/quiet-folds.ts"
import type { QuietEntry, QuietLine } from "../../ui/quiet-folds.ts"
import type { ActivityStack } from "./fold.ts"
import { MESSAGE_KEYS } from "./fold.ts"

export interface RowView {
	icon: CategoryName | null
	title: string
	subtitle: string
	/** The message or transcript; null when the event carries none. */
	message: string | null
	/** Readings line ("36 000 ft · 452 kn · 284°"); null when none. */
	readings: string | null
	/** An ingestion gap or another notice row, drawn as a quiet divider. */
	notice: boolean
}

const WORD = /[\p{L}\p{N}]+/gu
const TONE_KEYS = new Set(["ctcss", "ctcssHz", "dcs"])
/** Fields the subtitle names (who), in preference order. */
const WHO_KEYS = [
	"talkgroup",
	"tg",
	"source",
	"radio",
	"capcode",
	"address",
	"mmsi",
	"icao",
	"callsign",
	"flight",
	"model",
	"id",
	"channel",
	"function",
	"type",
]

const KIND_TEXT: Partial<Record<ActivitySummary["kind"], string>> = {
	"call-lifecycle": "Call",
	"scanner-result": "Scanner",
}

const CATEGORY_ICON: Record<ActivityCategory, CategoryName | null> = {
	aircraft: "aircraft",
	marine: "marine",
	"aviation-data": "aviation-data",
	voice: "voice",
	paging: "paging",
	aprs: "aprs",
	sensors: "sensors",
	mesh: "mesh",
	other: null,
}

const GAP_REASON: Record<string, string> = {
	"rate-limited": "too many at once",
	"queue-full": "the store was busy",
	"write-failed": "a write failed",
	"store-paused": "the store was paused",
}

const groupNumber = (n: number): string =>
	Math.abs(n) >= 10_000
		? n.toLocaleString("en-GB").replace(/,/g, " ")
		: String(n)

/** "18.4 °C", "36 000 ft", "Yes". Only measurements (with a unit) get digit groups: identifiers stay as sent. */
export function fieldText(field: DecodeField): string {
	// a duration reads as a clock ("0:07"), not "7000 ms"
	if (
		typeof field.value === "number" &&
		/^duration/i.test(field.key) &&
		(field.unit === "ms" || field.unit === "s")
	)
		return formatDuration(
			field.unit === "ms" ? field.value / 1000 : field.value,
		)
	// speeds, distances, altitudes and temperatures follow Settings › Display › Units
	const m =
		typeof field.value === "number" && field.unit
			? convertMeasure(field.value, field.unit)
			: null
	const f = m ? { ...field, value: m.value, unit: m.unit } : field
	const v =
		typeof f.value === "number"
			? f.unit
				? groupNumber(Math.round(f.value * 100) / 100)
				: String(f.value)
			: typeof f.value === "boolean"
				? f.value
					? "Yes"
					: "No"
				: (f.value ?? "—")
	if (!f.unit) return String(v)
	return f.unit === "°" || f.unit === "%"
		? `${v}${f.unit === "%" ? " %" : "°"}`
		: `${v} ${f.unit}`
}

/** A reading in the row: measurements as "452 kn", bare numbers with their label ("Slot 1"), flags by name. */
function readingText(f: DecodeField): string | null {
	if (typeof f.value === "boolean") return f.value ? f.label : null
	return !f.unit && typeof f.value === "number"
		? `${f.label} ${fieldText(f)}`
		: fieldText(f)
}

export function protocolText(s: ActivitySummary): string | null {
	if (s.protocol && s.protocol !== "analog")
		return (
			protocolSpelling(s.protocol) ??
			s.protocol.toUpperCase().replace(/_/g, " ")
		)
	return analogText(s) ?? KIND_TEXT[s.kind] ?? null
}

/**
 * What an analog row holds, claiming no more than is known: a kept recording by its name (recording-names.ts),
 * a live transmission by the name of the recording it carries, else its modulation. Null for any other row.
 */
export function analogText(s: ActivitySummary): string | null {
	if (s.kind === "recording-change")
		return recordingName(s.recording?.id ?? null, evidenceOfRow(s))
	if (s.kind !== "analog-transmission") return null
	const mod = s.fields.find(f => f.key === "modulation")?.value
	return (
		(s.recording ? knownRecordingName(s.recording.id) : null) ??
		liveTransmissionName(typeof mod === "string" ? mod : null)
	)
}

/** How long a row's signal lasted, in ms: the detected signal's length, else its duration (a file's length). */
export function signalMs(s: ActivitySummary): number | null {
	for (const v of [
		s.fields.find(f => f.key === "signalDurationMs")?.value,
		s.recording?.durationMs,
		s.fields.find(f => f.key === "durationMs")?.value,
	])
		if (typeof v === "number") return v
	return null
}

/** What the live fleet says about the row's aircraft: its name (callsign or registration) and who flies what. */
export interface RowAircraft {
	readonly name: string
	readonly about: string
}

/**
 * What the core stored about the row's aircraft (`aircraft`: callsign, registration, type, operator as known
 * when the row was stored), in the live fleet's shape. Null when the row carries none.
 */
export function storedAircraft(s: ActivitySummary): RowAircraft | null {
	const id = s.aircraft
	if (!id || !s.entityKey) return null
	const hex = hexOf(s.entityKey)
	const name = id.callsign?.trim() || id.registration || hex
	const about = [id.operator, id.typeDescription ?? id.typeCode]
		.filter(Boolean)
		.join(" · ")
	return name === hex && about === "" ? null : { name, about }
}

/** The address part of an entity key, upper case ("icao:a0b001" → "A0B001"). */
function hexOf(entityKey: string): string {
	return entityKey.slice(entityKey.indexOf(":") + 1).toUpperCase()
}

/**
 * Who the row's aircraft is, field by field: the callsign the row stored (what it flew as when heard), else
 * the live fleet's name unless that is only the hex address, else the stored registration; the stored
 * operator and type, else the live fleet's. Null when neither knows anything.
 */
export function rowAircraft(
	s: ActivitySummary,
	live: RowAircraft | null,
): RowAircraft | null {
	const stored = storedAircraft(s)
	if (live === null) return stored
	const own = s.aircraft?.callsign?.trim()
	const liveName =
		s.entityKey !== null &&
		live.name.trim().toUpperCase() === hexOf(s.entityKey)
			? null
			: live.name
	return {
		name: own || liveName || stored?.name || live.name,
		about: stored?.about || live.about,
	}
}

export function rowView(
	s: ActivitySummary,
	live: RowAircraft | null = null,
): RowView {
	// Per field: the row's own stored identity, the live fleet filling what it lacks.
	const aircraft = rowAircraft(s, live)
	if (s.kind === "ingestion-gap") {
		const dropped = s.fields.find(f => f.key === "dropped")?.value
		// The core titles gaps "Ingestion gap (<reason>)".
		const reason =
			s.fields.find(f => f.key === "reason")?.value ??
			/\(([a-z-]+)\)/.exec(s.title ?? "")?.[1]
		return {
			icon: null,
			title:
				typeof dropped === "number"
					? `${dropped} event${dropped === 1 ? "" : "s"} not kept`
					: "Some events were not kept",
			subtitle:
				typeof reason === "string"
					? `Activity skipped them: ${GAP_REASON[reason] ?? reason}`
					: "Activity skipped some decodes",
			message: null,
			readings: null,
			notice: true,
		}
	}
	if (
		s.category === "paging" &&
		s.fields.some(f => f.key === "label" && f.value === "tone only")
	) {
		return {
			icon: null,
			title: s.title ?? "tone only",
			subtitle: protocolText(s) ?? "Paging",
			message: null,
			readings: null,
			notice: true,
		}
	}
	if (s.kind === "analog-transmission") return analogView(s)
	if (s.kind === "recording-change") return recordingChangeView(s)
	if (s.category === "aviation-data") return aviationView(s, aircraft)
	const message = s.fields.find(
		f =>
			MESSAGE_KEYS.has(f.key) &&
			typeof f.value === "string" &&
			f.value.length > 0,
	)
	// Who sent it, unless the title already names it (DMR titles carry the talkgroup).
	const titleWords = new Set((s.title ?? "").toLowerCase().match(WORD) ?? [])
	const inTitle = (f: DecodeField) => {
		const words = String(f.value).toLowerCase().match(WORD) ?? []
		return words.length > 0 && words.every(w => titleWords.has(w))
	}
	const named = s.fields.filter(
		f => WHO_KEYS.includes(f.key) && f.value !== null && inTitle(f),
	)
	const who = WHO_KEYS.map(k => s.fields.find(f => f.key === k)).find(
		f => f !== undefined && f.value !== null && !inTitle(f),
	)
	const used = new Set([message?.key, who?.key, ...named.map(f => f.key)])
	const tone = s.fields.find(f => TONE_KEYS.has(f.key))
	if (tone) used.add(tone.key)
	const sub = [
		protocolText(s),
		aircraft?.about || null,
		who ? `${who.label} ${fieldText(who)}` : null,
		tone ? `${tone.label} ${fieldText(tone)}` : null,
	].filter((p): p is string => p !== null && p.length > 0)
	if (sub.length < 2 && s.frequencyHz !== null)
		sub.push(`${formatMHz(s.frequencyHz)} MHz`)
	const readings = s.fields
		.filter(f => !used.has(f.key) && !MESSAGE_KEYS.has(f.key))
		.map(readingText)
		.filter((r): r is string => r !== null)
		.slice(0, 4)
	return {
		icon: CATEGORY_ICON[s.category],
		title:
			aircraftTitle(s, aircraft) ??
			s.title ??
			s.entityKey ??
			protocolText(s) ??
			"Event",
		subtitle: sub.join(" · "),
		message: message ? String(message.value) : null,
		readings: readings.length > 0 ? readings.join(" · ") : null,
		notice: false,
	}
}

/** A row titled only by the ICAO address takes the fleet's callsign or registration instead. */
function aircraftTitle(
	s: ActivitySummary,
	aircraft: RowAircraft | null,
): string | null {
	if (!aircraft || !s.entityKey) return null
	const hex = s.entityKey.slice(s.entityKey.indexOf(":") + 1)
	const bare =
		s.title === null || s.title.trim().toUpperCase() === hex.toUpperCase()
	return bare && aircraft.name.toUpperCase() !== hex.toUpperCase()
		? aircraft.name
		: null
}

/** Aviation datalink fields the row reads as "Label H1", "Frame S" (an identifier, not a measurement). */
const AVIATION_NAMED = new Set(["label", "frame"])
/** In the title already ("N0WK01 ZZ0101 · Link test") or in the subtitle. */
const AVIATION_SKIP = new Set(["meaning", "direction"])

/**
 * A datalink title that opens with the bare ICAO address ("0A0B01 · Link supervision") takes the fleet's
 * callsign or registration in its place, like aircraftTitle does for a title that is only the address.
 */
function aviationTitle(
	s: ActivitySummary,
	aircraft: RowAircraft | null,
): string | null {
	const whole = aircraftTitle(s, aircraft)
	if (whole !== null || !aircraft || !s.entityKey || s.title === null)
		return whole
	const hex = s.entityKey.slice(s.entityKey.indexOf(":") + 1).toUpperCase()
	const lead = `${hex} · `
	if (aircraft.name.toUpperCase() === hex) return null
	return s.title.toUpperCase().startsWith(lead)
		? `${aircraft.name} · ${s.title.slice(lead.length)}`
		: null
}

/**
 * ACARS and VDL2 (core presentation acars-vdl2.ts): the title already says who and what in plain words.
 * The subtitle says how it travelled (protocol, who flies what from the live fleet, direction, channel); the
 * readings keep the raw label or frame beside its kind and how sure the explanation is; the message is the text
 * when there is one.
 */
function aviationView(
	s: ActivitySummary,
	aircraft: RowAircraft | null,
): RowView {
	const field = (key: string) => s.fields.find(f => f.key === key)
	const direction = field("direction")?.value
	const message = field("text")?.value
	const readings = s.fields
		.filter(
			f =>
				!AVIATION_SKIP.has(f.key) &&
				!MESSAGE_KEYS.has(f.key) &&
				f.value !== null,
		)
		.map(f =>
			AVIATION_NAMED.has(f.key) ? `${f.label} ${fieldText(f)}` : fieldText(f),
		)
		.slice(0, 4)
	return {
		icon: CATEGORY_ICON[s.category],
		title:
			aviationTitle(s, aircraft) ??
			s.title ??
			s.entityKey ??
			protocolText(s) ??
			"Datalink",
		subtitle: [
			protocolText(s),
			aircraft?.about || null,
			typeof direction === "string" ? direction : null,
			s.frequencyHz !== null ? `${formatMHz(s.frequencyHz)} MHz` : null,
		]
			.filter((p): p is string => p !== null && p.length > 0)
			.join(" · "),
		message: typeof message === "string" && message !== "" ? message : null,
		readings: readings.length > 0 ? readings.join(" · ") : null,
		notice: false,
	}
}

/**
 * A scanner analog recording's row (naming.ts): a transmission, never "Recording <Hz>". Title: the channel's
 * saved name, else what it holds (analogText); subtitle: that under a saved name, the channel frequency, how
 * long the signal lasted.
 */
function recordingChangeView(s: ActivitySummary): RowView {
	const saved = savedNameAt(s.frequencyHz)
	const ms = signalMs(s)
	const what = transmissionTitle({ what: analogText(s) })
	const title = saved ?? what
	return {
		icon: CATEGORY_ICON[s.category],
		title,
		subtitle: transmissionSubtitle({
			title,
			channel: saved === null ? null : what,
			frequency: s.frequencyHz !== null ? channelMHz(s.frequencyHz) : null,
			duration: ms !== null ? formatDuration(ms / 1000) : null,
		}),
		message: null,
		readings: null,
		notice: false,
	}
}

/** "9 s", "1 min 12 s". */
export function durationText(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000))
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`
}

/** An analog transmission (core summary: durationMs, modulation, ctcssHz, dcs, dtmf). */
function analogView(s: ActivitySummary): RowView {
	const field = (key: string) => s.fields.find(f => f.key === key)
	const tone = s.fields.find(f => TONE_KEYS.has(f.key))
	const ms = field("durationMs")?.value
	const secs = field("duration")?.value
	const dtmf = field("dtmf")?.value
	const duration =
		typeof ms === "number"
			? durationText(ms)
			: typeof secs === "number"
				? durationText(secs * 1000)
				: null
	return {
		icon: "voice",
		title:
			savedNameAt(s.frequencyHz) ??
			s.title ??
			(s.frequencyHz !== null
				? `${formatMHz(s.frequencyHz)} MHz`
				: "Transmission"),
		subtitle: [analogText(s), tone ? `${tone.label} ${fieldText(tone)}` : null]
			.filter((p): p is string => p !== null)
			.join(" · "),
		message: null,
		readings:
			[duration, typeof dtmf === "string" ? `DTMF ${dtmf}` : null]
				.filter((p): p is string => p !== null)
				.join(" · ") || null,
		notice: false,
	}
}

/** "14:02" on the chosen clock (Settings › Display › Time). */
export function timeText(iso: string): string {
	return clockText(iso)
}

/** The group a row sits under: "Just now" for the last minute, else its minute, else its day. */
export function groupLabel(iso: string, now: number): string {
	return groupLabels(now)(Date.parse(iso))
}

/** Reuse the date across adjacent minutes, only within this pass (the clock and time zone can change). */
function groupLabels(now: number) {
	const today = startOfDay(now)
	let previousDay: number | null = null
	let date = ""
	return (t: number): string => {
		if (!Number.isFinite(t)) return ""
		if (now - t < 60_000) return "Just now"
		const day = startOfDay(t)
		if (day === today) return clockText(t)
		if (day !== previousDay) {
			previousDay = day
			date = dateText(t)
		}
		return `${date} ${clockText(t)}`
	}
}

/** A folded earlier row shown under its expanded stack. */
export interface MemberEntry {
	type: "member"
	key: string
	item: ActivitySummary
	/** The stack it is folded into. */
	stackKey: string
	/** The stack's first folded row (its toggle controls it). */
	first: boolean
}

interface StackEntry {
	type: "stack"
	key: string
	stack: ActivityStack
	expanded: boolean
	/** A recording without a clear voice: drawn softly. */
	quiet?: boolean
	/** The open quiet line it is listed under. */
	line?: string | null
}

export type ListEntry =
	| { type: "group"; key: string; label: string }
	| { type: "row"; key: string; item: ActivitySummary }
	| StackEntry
	| MemberEntry
	| { type: "quiet"; key: string; line: QuietLine<ActivityStack> }

/** The event a row-like entry opens, or null for a group header and a quiet line. */
export function entryEventId(entry: ListEntry): string | null {
	if (entry.type === "group" || entry.type === "quiet") return null
	return entry.type === "stack"
		? entry.stack.latest.eventId
		: entry.item.eventId
}

/** How far past its reception a decode may be stamped before its clock counts as wrong (stamps in whole seconds). */
const CLOCK_SLACK_MS = 2_000

/**
 * The time each entry is grouped by: the list runs by reception, so a decode that arrived late can sit
 * above fresher ones. It takes the freshest time from itself down, so the groups never go back and forth;
 * the row keeps its own time. An entry with no time stays without one, and one from a wrong clock at the
 * source (ahead of this clock, or of its own reception) groups that entry alone, also once the clock catches up.
 */
function groupTimes(items: readonly ActivitySummary[], now: number): number[] {
	const out = items.map(producedMs)
	let freshest = -Infinity
	for (let i = out.length - 1; i >= 0; i--) {
		const t = out[i] as number
		if (!Number.isFinite(t) || t > now) continue
		const item = items[i] as ActivitySummary
		if (t > Date.parse(item.receivedAt) + CLOCK_SLACK_MS) continue
		freshest = Math.max(freshest, t)
		out[i] = freshest
	}
	return out
}

/** Flattens a newest-first list into group headers and rows. */
export function listEntries(
	items: readonly ActivitySummary[],
	now: number,
): ListEntry[] {
	const out: ListEntry[] = []
	const labelAt = groupLabels(now)
	const times = groupTimes(items, now)
	let last = ""
	for (const [i, item] of items.entries()) {
		const label = labelAt(times[i] as number)
		if (label !== last) {
			out.push({ type: "group", key: `g:${item.eventId}`, label })
			last = label
		}
		out.push({ type: "row", key: item.eventId, item })
	}
	return out
}

/** groupLabel's bucket for a time: one per minute, "Just now" for the last one, one for no time. */
function groupBucket(t: number, now: number): string {
	if (!Number.isFinite(t)) return ""
	return now - t < 60_000 ? "now" : String(Math.floor(t / 60_000))
}

/**
 * Stacks under group headers by their latest decode, newest first; an expanded stack is followed by its
 * folded earlier rows (newest first), each keyed by its event so expanding never remounts the stack. A
 * group's label is worked out once per group (by its minute), not once per stack. With `folded` (the stacks
 * through ui/quiet-folds.ts) a run without a clear voice is one line, under the header of its newest stack.
 * `groupedAt` keeps the groups of an earlier moment, under labels that stay true.
 */
export function stackEntries(
	stacks: readonly ActivityStack[],
	now: number,
	expanded: ReadonlySet<string>,
	folded?: readonly QuietEntry<ActivityStack>[],
	groupedAt = now,
): ListEntry[] {
	const out: ListEntry[] = []
	const labelAt = groupLabels(groupedAt)
	const labelNow = groupedAt === now ? labelAt : groupLabels(now)
	const times = groupTimes(
		stacks.map(s => s.latest),
		now,
	)
	let lastBucket: string | null = null
	let last = ""
	const shown: Iterable<QuietEntry<ActivityStack>> =
		folded ??
		stacks.map((item, index) => ({
			type: "item" as const,
			item,
			index,
			quiet: false,
			line: null,
		}))
	for (const e of shown) {
		const time = times[e.index] as number
		const bucket = groupBucket(time, groupedAt)
		if (bucket !== lastBucket) {
			lastBucket = bucket
			const label = labelAt(time)
			if (label !== last) {
				const at = e.type === "line" ? e.key : e.item.key
				out.push({ type: "group", key: `g:${at}`, label: labelNow(time) })
				last = label
			}
		}
		if (e.type === "line") {
			out.push({ type: "quiet", key: e.key, line: e })
			continue
		}
		const stack = e.item
		const open = expanded.has(stack.key) && stack.members.length > 1
		out.push({
			type: "stack",
			key: stack.key,
			stack,
			expanded: open,
			...(e.quiet ? { quiet: true, line: e.line } : {}),
		})
		if (open)
			stack.members.forEach((m, i) => {
				if (i > 0)
					out.push({
						type: "member",
						key: `m:${m.eventId}`,
						item: m,
						stackKey: stack.key,
						first: i === 1,
					})
			})
	}
	return out
}

const produced = new WeakMap<ActivitySummary, number>()

/** producedAt in epoch ms (NaN when unparseable), once per summary. */
function producedMs(s: ActivitySummary): number {
	let t = produced.get(s)
	if (t === undefined) produced.set(s, (t = Date.parse(s.producedAt)))
	return t
}

/** The one line a folded earlier row shows: what changed (message, readings), else its subtitle. */
export function memberLine(s: ActivitySummary): string {
	const v = rowView(s)
	return v.message ?? v.readings ?? (v.subtitle || v.title)
}

// A stack's height guess, once per stack object (an unchanged stack is the same object across folds).
const rowGuess = new WeakMap<ActivityStack, number>()
const cardGuess = new WeakMap<ActivityStack, number>()

/** A first height guess per entry, refined by measurement. */
export function estimateHeight(entry: ListEntry): number {
	if (entry.type === "group") return 28
	if (entry.type === "quiet") return QUIET_LINE_PX
	if (entry.type === "member") return 30
	if (entry.type === "row") return rowHeight(entry.item, false)
	let h = rowGuess.get(entry.stack)
	if (h === undefined)
		rowGuess.set(
			entry.stack,
			(h = rowHeight(entry.stack.view, entry.stack.channelsHz.length > 1)),
		)
	return h
}

function rowHeight(item: ActivitySummary, channels: boolean): number {
	const v = rowView(item)
	// a simulcast stack adds its channels line (one 19 px line, as readings)
	let h = channels ? 62 + 19 : 62
	if (v.message !== null)
		h += Math.min(3, Math.ceil(v.message.length / 44)) * 19
	if (v.readings !== null) h += 19
	return h
}

/** A first height guess for an event shown as its message card (Cards layout), refined by measurement. */
export function estimateCardHeight(entry: ListEntry): number {
	if (entry.type === "group") return 28
	if (entry.type === "quiet") return QUIET_LINE_PX
	if (entry.type === "member") return 30
	if (entry.type === "row") return cardHeight(entry.item)
	let h = cardGuess.get(entry.stack)
	if (h === undefined)
		cardGuess.set(entry.stack, (h = cardHeight(entry.stack.view)))
	return h
}

function cardHeight(item: ActivitySummary): number {
	const v = rowView(item)
	let h = 150
	if (v.message !== null) h += Math.ceil(v.message.length / 40) * 22
	if (item.fields.length > 0) h += Math.ceil(item.fields.length / 3) * 44
	return h + 8
}
