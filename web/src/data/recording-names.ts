// What a scanner analog recording is called, in one place: every surface that names one (Activity, its detail,
// the tuned card, Recordings, the Transmission view, the player) asks here, so one recording has one name. The
// catalogue and Activity both carry the file's content. Remember it for views with only a recording key
// (including a live row with attached audio), and for older cores that lack it in the catalogue.
import type {
	ActivityRecord,
	ActivitySummary,
	RecordingContent,
	RecordingInventoryItem,
	RecordingSpeech,
} from "@wavekit/api-types"

import { Store, useStore } from "./store.ts"

/** Recordings whose evidence is remembered (the newest win). */
export const RECORDING_NAMES_MAX = 2000

/** Speech was measured in it. */
export const SPEECH_NAME = "FM voice"
/** Something was sent on FM; what it was is not known. */
export const NEUTRAL_NAME = "FM transmission"

/** The core's row titles by content (src/core/activity/storage/row.ts), for a record read without its row. */
const CONTENT_NAMES: Readonly<Record<RecordingContent, string>> = {
	speech: SPEECH_NAME,
	unknown: NEUTRAL_NAME,
	"pager-burst": "Digital signal",
	"data-burst": "Digital signal",
	"decoded-data": "Data",
	pocsag: "POCSAG",
	flex: "FLEX",
	aprs: "APRS",
}

/** What is known of a recording's sound. */
export interface RecordingEvidence {
	/** The core's content code; a newer core may send one this web does not know. */
	content?: string | undefined
	/** The title of the recording's Activity row. */
	title?: string | undefined
	/** The catalogue's speech verdict. */
	speech?: RecordingSpeech | undefined
}

/** Recording key → its evidence, from the Activity rows, records and catalogue items read in this browser. */
export const recordingEvidence = new Store<
	ReadonlyMap<string, RecordingEvidence>
>(new Map())

/** Subscribes a component to the names, so it re-renders when a recording's evidence arrives. */
export function useRecordingNames(): ReadonlyMap<string, RecordingEvidence> {
	return useStore(recordingEvidence)
}

/** What a recording's own Activity row says; nothing for any other row. */
export function evidenceOfRow(s: ActivitySummary): RecordingEvidence {
	if (s.kind !== "recording-change") return {}
	const content = s.fields.find(f => f.key === "content")?.value
	// A row an older core stored titled an undecoded burst "Data": its content names it.
	const renamed =
		s.title === "Data" &&
		(content === "data-burst" || content === "pager-burst")
	return {
		...(typeof content === "string" && content !== "" ? { content } : {}),
		...(s.title && !renamed ? { title: s.title } : {}),
	}
}

/** What a recording's own Activity record says; nothing for any other record. */
export function evidenceOfRecord(
	record: ActivityRecord | null,
): RecordingEvidence {
	if (record?.kind !== "recording-change") return {}
	const { content } = record.payload
	return content === undefined ? {} : { content }
}

/** `next` over `known`: content, once known, is never lost to a source without it, nor its title. */
function merged(
	known: RecordingEvidence,
	next: RecordingEvidence,
): RecordingEvidence {
	// An overlapping page read before a late identification can arrive after it.
	if (
		next.content === "unknown" &&
		known.content &&
		known.content !== "unknown"
	)
		next = { speech: next.speech }
	const content = next.content ?? known.content
	const title =
		next.content === undefined && known.content !== undefined
			? known.title
			: next.content !== undefined && next.content !== known.content
				? next.title
				: (next.title ?? known.title)
	const speech = next.speech ?? known.speech
	return {
		...(content !== undefined ? { content } : {}),
		...(title !== undefined ? { title } : {}),
		...(speech !== undefined ? { speech } : {}),
	}
}

function note(entries: readonly (readonly [string, RecordingEvidence])[]) {
	const before = recordingEvidence.get()
	let next: Map<string, RecordingEvidence> | null = null
	for (const [key, evidence] of entries) {
		const known = (next ?? before).get(key) ?? {}
		const now = merged(known, evidence)
		if (
			now.content === known.content &&
			now.title === known.title &&
			now.speech === known.speech
		)
			continue
		next ??= new Map(before)
		next.delete(key)
		next.set(key, now)
	}
	if (next === null) return
	for (const oldest of next.keys()) {
		if (next.size <= RECORDING_NAMES_MAX) break
		next.delete(oldest)
	}
	recordingEvidence.set(next)
}

/** Remembers what Activity rows just read or received say of their recordings. */
export function noteRecordingRows(rows: readonly ActivitySummary[]): void {
	note(
		rows.flatMap(s =>
			s.kind === "recording-change" && s.recording
				? [[s.recording.id, evidenceOfRow(s)] as const]
				: [],
		),
	)
}

/** Remembers what a stored record just read says of its recording. */
export function noteRecordingRecord(record: ActivityRecord | null): void {
	if (record?.kind !== "recording-change") return
	note([[record.payload.recordingId, evidenceOfRecord(record)]])
}

/** Remembers the content and speech verdict of catalogue items just read. */
export function noteRecordingItems(
	items: readonly RecordingInventoryItem[],
): void {
	note(
		items.flatMap(r =>
			r.kind === "scanner-analog" &&
			(r.content !== undefined || r.speech !== undefined)
				? [[r.key ?? r.id, { content: r.content, speech: r.speech }] as const]
				: [],
		),
	)
}

/**
 * A recording's name from its evidence; null when nothing says what it holds. The content decides, by the core's
 * own title. Without content (an older core, a row not read here) the catalogue's speech verdict does, else an
 * old row already titled "FM voice" keeps it. A file with speech heard is never named as data.
 */
export function knownRecordingName(
	key: string | null,
	own: RecordingEvidence = {},
): string | null {
	const known = key === null ? undefined : recordingEvidence.get().get(key)
	const { content, title, speech } = merged(known ?? {}, own)
	if (content !== undefined) {
		const name =
			title ??
			(Object.hasOwn(CONTENT_NAMES, content)
				? CONTENT_NAMES[content as RecordingContent]
				: NEUTRAL_NAME)
		return speech === "heard" && content !== "speech" ? NEUTRAL_NAME : name
	}
	if (speech === "heard") return SPEECH_NAME
	if (speech === "not-heard") return NEUTRAL_NAME
	return title === SPEECH_NAME ? SPEECH_NAME : null
}

/** A recording's name, never empty: "FM voice", "Digital signal", "POCSAG", else "FM transmission". */
export function recordingName(
	key: string | null,
	own: RecordingEvidence = {},
): string {
	return knownRecordingName(key, own) ?? NEUTRAL_NAME
}

/** A live analog transmission's name, from its modulation alone: nothing says yet that it is voice. */
export function liveTransmissionName(
	modulation: string | null | undefined,
): string {
	const mode = (modulation ?? "").toLowerCase()
	if (mode === "am") return "AM transmission"
	if (mode === "" || mode === "fm" || mode === "nfm" || mode === "wfm")
		return NEUTRAL_NAME
	return `${mode.toUpperCase()} transmission`
}
