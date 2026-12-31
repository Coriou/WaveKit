import type {
	ActivityRecord,
	ActivitySummary,
	RecordingContent,
	RecordingInventoryItem,
} from "@wavekit/api-types"
import { beforeEach, describe, expect, it } from "vitest"

import {
	evidenceOfRow,
	noteRecordingItems,
	noteRecordingRecord,
	noteRecordingRows,
	RECORDING_NAMES_MAX,
	recordingEvidence,
	recordingName,
} from "../../src/data/recording-names.ts"
import { rowTimeOf } from "../../src/features/activity/row-time.ts"
import { rowView } from "../../src/features/activity/rows.ts"
import {
	messageView,
	summaryOfRecord,
} from "../../src/features/messages/card.ts"
import {
	recordedAt,
	recordingTitle,
} from "../../src/features/recordings/model.ts"
import { transmissionWhat } from "../../src/features/transmission/TransmissionView.tsx"
import { loadTransmission } from "../../src/features/transmission/load.ts"
import { nowView } from "../../src/features/tuned/now.ts"

const KEY = "scan:d1~a.wav"
const START = "2026-12-28T10:00:00.250Z"
const KEPT = "2026-12-28T10:00:12.000Z"

/** The core's titles (src/core/activity/storage/row.ts). */
const TITLES: Record<RecordingContent, string> = {
	speech: "FM voice",
	unknown: "FM transmission",
	"pager-burst": "Digital signal",
	"data-burst": "Digital signal",
	"decoded-data": "Data",
	pocsag: "POCSAG",
	flex: "FLEX",
	aprs: "APRS",
}
const CONTENTS = Object.keys(TITLES) as RecordingContent[]

const row = (
	content: RecordingContent | null,
	patch: Partial<ActivitySummary> = {},
): ActivitySummary => ({
	eventId: "evt_1",
	commitSeq: "1",
	kind: "recording-change",
	producedAt: content === null ? KEPT : START,
	receivedAt: KEPT,
	decoderId: null,
	sourceId: "src",
	protocol: "analog",
	category: "voice",
	frequencyHz: 145_600_000,
	entityKey: null,
	title: content === null ? "Recording 145.6 MHz" : TITLES[content],
	fields: [
		{ key: "durationMs", label: "Duration", value: 9000, unit: "ms" },
		...(content === null
			? []
			: [
					{
						key: "signalDurationMs",
						label: "Signal duration",
						value: 4000,
						unit: "ms",
					},
					{ key: "content", label: "Content", value: content },
				]),
	],
	recording: { id: KEY, durationMs: 9000 },
	...patch,
})

const record = (content: RecordingContent): ActivityRecord => ({
	version: 1,
	eventId: "evt_1",
	commitSeq: "1",
	producedAt: START,
	receivedAt: KEPT,
	kind: "recording-change",
	payload: {
		change: "finalized",
		recordingId: KEY,
		recordingKind: "scanner-analog",
		discoveryId: "d1",
		observationId: "o1",
		sourceId: "src",
		frequencyHz: 145_600_100,
		channel: { discoveryId: "d1", frequencyHz: 145_600_000 },
		observationStartedAt: "2026-12-28T09:59:00.000Z",
		durationMs: 9000,
		finalizedAt: KEPT,
		signal: { startedAt: START, durationMs: 4000 },
		content,
	},
})

const item = (
	patch: Partial<RecordingInventoryItem> = {},
): RecordingInventoryItem => ({
	id: KEY,
	key: KEY,
	kind: "scanner-analog",
	decoderId: null,
	discoveryId: "d1",
	startedAtLocal: null,
	modifiedAt: KEPT,
	bytes: 1000,
	durationMs: 9000,
	callType: null,
	talkgroup: null,
	source: null,
	frequencyHz: 145_600_000,
	...patch,
})

const card = (s: ActivitySummary) =>
	nowView({
		items: [s],
		decoderTypes: [],
		modulation: "nfm",
		channelName: null,
		bandMode: null,
		hz: 145_600_000,
		count: null,
		live: false,
		now: Date.parse(KEPT) + 5000,
	})

beforeEach(() => recordingEvidence.set(new Map()))

describe("one recording, one name", () => {
	it.each(CONTENTS)("%s reads the same everywhere", async content => {
		const s = row(content)
		const name = TITLES[content]
		// Recordings opened first, before any Activity row or detail was read.
		expect(recordingTitle(item({ content }))).toBe(name)
		noteRecordingRows([s])
		expect(rowView(s).title).toBe(name)
		expect(messageView(s, null).title).toBe(name)
		expect(messageView(s, null).protocol).toBe(name)
		expect(rowView(summaryOfRecord(record(content))).title).toBe(name)
		expect(recordingTitle(item())).toBe(name)
		expect(card(s).big).toBe(name)
		// Activity only: neither the record nor the file can be read
		const t = await loadTransmission(
			{ event: "evt_1" },
			{
				api: { get: () => Promise.reject(new Error("offline")) } as never,
				recordings: () => [],
				summary: s,
			},
		)
		expect(transmissionWhat(t)).toBe(name)
		// the signal's start and length, not the file's
		expect(t.startedAt).toBe(START)
		expect(t.durationMs).toBe(4000)
	})

	it.each([
		["pocsag", "paging", "paging"],
		["flex", "paging", "paging"],
		["aprs", "aprs", "aprs"],
		["data-burst", "other", null],
		["decoded-data", "other", null],
		["pager-burst", "other", null],
	] as const)(
		"rebuilds the %s category without inventing a tone-only page",
		(content, category, icon) => {
			const summary = summaryOfRecord(record(content))
			expect(summary.category).toBe(category)
			expect(messageView(summary)).toMatchObject({
				icon,
				toneOnly: false,
				large: true,
			})
		},
	)

	it("claims no voice without a measurement, except an old row that already says so", () => {
		expect(rowView(row(null)).title).toBe("FM transmission")
		expect(rowView(row(null, { title: null })).title).toBe("FM transmission")
		expect(rowView(row(null, { title: "FM voice" })).title).toBe("FM voice")
	})

	it("uses the core's title for a content this web does not know", () => {
		const s = row("unknown", { title: "RTTY" })
		const fields = s.fields.map(f =>
			f.key === "content" ? { ...f, value: "rtty" } : f,
		)
		expect(rowView({ ...s, fields }).title).toBe("RTTY")
		expect(recordingName(null, { content: "rtty" })).toBe("FM transmission")
	})

	it("never names a file with speech heard as data", () => {
		noteRecordingItems([item({ speech: "heard" })])
		for (const content of CONTENTS)
			expect(rowView(row(content)).title).toBe(
				content === "speech" ? "FM voice" : "FM transmission",
			)
	})

	it("falls back to the catalogue's speech verdict, which the content then replaces", () => {
		expect(recordingTitle(item({ speech: "heard" }))).toBe("FM voice")
		expect(recordingTitle(item({ speech: "not-heard" }))).toBe(
			"FM transmission",
		)
		expect(recordingTitle(item({ speech: "unchecked" }))).toBe(
			"FM transmission",
		)
		noteRecordingRecord(record("pocsag"))
		expect(recordingTitle(item({ speech: "not-heard" }))).toBe("POCSAG")
		// a later row without content takes nothing back
		noteRecordingRows([row(null, { title: "FM voice" })])
		expect(recordingTitle(item({ speech: "not-heard" }))).toBe("POCSAG")
	})

	it("a live transmission promises no voice until its recording says so", () => {
		const live = row(null, {
			kind: "analog-transmission",
			title: null,
			fields: [{ key: "modulation", label: "Modulation", value: "nfm" }],
		})
		expect(rowView(live).subtitle).toBe("FM transmission")
		expect(card(live).big).toBe("FM transmission")
		noteRecordingRows([row("speech")])
		expect(rowView(live).subtitle).toBe("FM voice")
		const am = {
			...live,
			recording: undefined,
			fields: [{ key: "modulation", label: "Modulation", value: "am" }],
		} as unknown as ActivitySummary
		expect(rowView(am).subtitle).toBe("AM transmission")
	})

	it("remembers a bounded number of recordings, the newest", () => {
		noteRecordingRows(
			Array.from({ length: RECORDING_NAMES_MAX + 5 }, (_, i) =>
				row("speech", { recording: { id: `scan:d~${i}`, durationMs: 1 } }),
			),
		)
		expect(recordingEvidence.get().size).toBe(RECORDING_NAMES_MAX)
		expect(recordingEvidence.get().has("scan:d~0")).toBe(false)
		expect(recordingEvidence.get().has("scan:d~2004")).toBe(true)
		// nothing new: the same snapshot, so nothing re-renders
		const before = recordingEvidence.get()
		noteRecordingRows([
			row("speech", { recording: { id: "scan:d~2004", durationMs: 1 } }),
		])
		expect(recordingEvidence.get()).toBe(before)
	})
})

describe("names an older core or a call type leaves behind", () => {
	it.each(["data-burst", "pager-burst"] as const)(
		"a stored row titled Data never renames a %s",
		content => {
			const old = { ...row(content), title: "Data" }
			expect(evidenceOfRow(old)).toEqual({ content })
			expect(recordingName(null, evidenceOfRow(old))).toBe("Digital signal")
		},
	)

	it("keeps Data for confirmed data, and a title it does not know", () => {
		expect(
			recordingName(
				null,
				evidenceOfRow({ ...row("decoded-data"), title: "Data" }),
			),
		).toBe("Data")
		expect(
			recordingName(
				null,
				evidenceOfRow({ ...row("data-burst"), title: "dPMR" }),
			),
		).toBe("dPMR")
	})

	it("a private call is named by the radio it was for, as in the list", async () => {
		const r = item({
			kind: "dv-call",
			callType: "private",
			talkgroup: "1234",
			source: "9",
		})
		const t = await loadTransmission(
			{ recording: KEY },
			{
				api: { get: () => Promise.reject(new Error("offline")) } as never,
				recordings: () => [r],
			},
		)
		expect(transmissionWhat(t)).toBe("Private call to 1234")
		expect(t.identity?.talkgroup).toBeNull()
	})

	it.each([
		["group", "Digital voice"],
		["private", "Private call"],
		["unit", "Unit call"],
	] as const)(
		"a %s call whose ids were not read names nobody",
		async (callType, title) => {
			const r = item({
				kind: "dv-call",
				callType,
				talkgroup: "0",
				source: "0",
			})
			const t = await loadTransmission(
				{ recording: KEY },
				{
					api: { get: () => Promise.reject(new Error("offline")) } as never,
					recordings: () => [r],
				},
			)
			expect(transmissionWhat(t)).toBe(title)
			expect(t.identity?.talkgroup).toBeNull()
			expect(t.identity?.radio).toBeNull()
		},
	)
})

describe("when it began and how long it lasted", () => {
	it("uses the listed signal and name even when the Activity detail is unavailable", async () => {
		const r = item({
			content: "data-burst",
			startedAt: "2026-12-28T10:00:00.000Z",
			signal: { startedAt: START, durationMs: 4000 },
			activityEventId: "evt_1",
		})
		expect(recordedAt(r).toISOString()).toBe(START)
		const t = await loadTransmission(
			{ recording: KEY },
			{
				api: { get: () => Promise.reject(new Error("offline")) } as never,
				recordings: () => [r],
			},
		)
		expect(transmissionWhat(t)).toBe("Digital signal")
		expect(t.startedAt).toBe(START)
		expect(t.durationMs).toBe(4000)
		expect(t.artefacts[0]?.durationMs).toBe(9000)
	})

	it("a row with signal timing shows the signal's start and length", () => {
		const s = row("speech")
		expect(
			rowTimeOf(s, { recording: "2026-12-28T10:00:00.000Z", record: null }),
		).toBe(START)
		expect(rowView(s).subtitle).toBe("145.6000 · 0:04")
	})

	it("an older row keeps the recording's start and the file's length", () => {
		const s = row(null)
		const file = "2026-12-28T10:00:00.000Z"
		expect(rowTimeOf(s, { recording: file, record: null })).toBe(file)
		expect(rowView(s).subtitle).toBe("145.6000 · 0:09")
	})

	it("the detail says when the signal started and how long it lasted", () => {
		const r = record("speech")
		for (const v of [
			messageView(row("speech"), null),
			messageView(row("speech"), r),
		]) {
			const labels = v.fields.map(f => f.label)
			expect(labels).toContain("Started")
			expect(labels).not.toContain("Transmission started")
			expect(v.fields.find(f => f.label === "Duration")?.value).toBe("4 s")
		}
	})
})
