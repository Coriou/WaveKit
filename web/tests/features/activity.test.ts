import { describe, expect, it } from "vitest"
import type { ActivitySummary } from "@wavekit/api-types"
import {
	durationText,
	fieldText,
	groupLabel,
	listEntries,
	stackEntries,
	rowView,
} from "../../src/features/activity/rows.ts"
import {
	buildQuery,
	frequencyToken,
	parseFrequency,
	searchTitle,
	suggest,
	token,
} from "../../src/features/activity/search.ts"
import { indexAt, prefixOffsets, virtualWindow } from "../../src/ui/virtual.ts"

const at = (
	iso: string,
	over: Partial<ActivitySummary> = {},
): ActivitySummary => ({
	eventId: `e-${iso}`,
	commitSeq: "1",
	kind: "decoder-reception",
	producedAt: iso,
	receivedAt: iso,
	decoderId: "d",
	sourceId: "s",
	protocol: "pocsag",
	category: "paging",
	frequencyHz: 160_450_000,
	entityKey: null,
	title: "Capcode 1234567",
	fields: [],
	...over,
})

describe("activity search", () => {
	it("reads frequencies with and without units", () => {
		expect(parseFrequency("145.6375")).toBe(145_637_500)
		expect(parseFrequency("433920 kHz")).toBe(433_920_000)
		expect(parseFrequency("161,15 MHz")).toBe(161_150_000)
		expect(parseFrequency("2081")).toBeNull()
		expect(parseFrequency("12 Hz")).toBeNull()
	})

	it("suggests typed meanings, best first, and always Anywhere", () => {
		expect(suggest("tg 2081")).toEqual([token("talkgroup", "2081")])
		expect(suggest("ctcss 88.5").map(t => t.label)).toEqual(["CTCSS 88.5 Hz"])
		expect(suggest("dcs 023")[0]).toMatchObject({ kind: "dcs", value: "023" })
		expect(suggest("88.5").map(t => t.kind)).toEqual([
			"ctcss",
			"frequency",
			"text",
		])
		expect(suggest("145.6375").map(t => t.kind)).toEqual(["frequency", "text"])
		expect(suggest("1234567").map(t => t.kind)).toEqual([
			"capcode",
			"talkgroup",
			"text",
		])
		expect(suggest("227006760")[0]?.kind).toBe("mmsi")
		expect(suggest("3944ef")[0]).toMatchObject({
			kind: "icao",
			value: "3944EF",
		})
		expect(suggest("f4abc-9")[0]).toMatchObject({
			kind: "callsign",
			value: "F4ABC-9",
		})
		expect(suggest("berth four").map(t => t.kind)).toEqual(["text"])
		expect(suggest("  ")).toEqual([])
	})

	it("builds one core query: words AND-ed, categories narrowed, a frequency range", () => {
		expect(buildQuery([], null)).toEqual({})
		expect(buildQuery([token("capcode", "1234567")], null)).toEqual({
			categories: ["paging"],
			text: "1234567",
		})
		expect(
			buildQuery(
				[frequencyToken(160_450_000), token("text", "test page")],
				"paging",
			),
		).toEqual({
			categories: ["paging"],
			frequencyHz: { min: 160_443_750, max: 160_456_250 },
			text: "test page",
		})
		expect(buildQuery([token("dcs", "023N")], null)?.text).toBe("023")
		expect(
			buildQuery([token("entity", "mmsi:1", { label: "Kerlouan" })], null),
		).toEqual({
			entityKey: "mmsi:1",
		})
		expect(
			buildQuery([token("icao", "3944EF")], "aircraft")?.categories,
		).toEqual(["aircraft", "aviation-data"])
	})

	it("refuses searches that cannot match", () => {
		expect(buildQuery([token("capcode", "1")], "marine")).toBeNull()
		expect(
			buildQuery([frequencyToken(1e8), frequencyToken(2e8)], null),
		).toBeNull()
	})

	it("titles a search for pins and the list header", () => {
		expect(searchTitle([], null)).toBe("All activity")
		expect(searchTitle([token("talkgroup", "2081")], "voice")).toBe(
			"Voice · TG 2081",
		)
	})
})

describe("activity rows", () => {
	it("names an aircraft row from the live fleet: callsign for a bare address, airline and type below", () => {
		const row = at("2026-10-17T08:00:00Z", {
			protocol: "adsb",
			category: "aircraft",
			entityKey: "icao:0A0B31",
			title: "0A0B31",
		})
		const v = rowView(row, { name: "ZZ0131", about: "WaveKit Air · A320 214" })
		expect(v.title).toBe("ZZ0131")
		expect(v.subtitle).toBe("ADS-B · WaveKit Air · A320 214")
		// a row already titled by its callsign keeps it; no fleet entry: as before
		expect(
			rowView({ ...row, title: "ZZ0132" }, { name: "N0WK01", about: "" }).title,
		).toBe("ZZ0132")
		expect(rowView(row).title).toBe("0A0B31")
	})

	it("shows a pager message in full and the protocol in the subtitle", () => {
		const v = rowView(
			at("2026-10-17T08:00:00Z", {
				fields: [
					{ key: "capcode", label: "Capcode", value: 1234567 },
					{ key: "function", label: "Function", value: 3 },
					{ key: "message", label: "Message", value: "Test page" },
				],
			}),
		)
		expect(v).toMatchObject({
			icon: "paging",
			title: "Capcode 1234567",
			subtitle: "POCSAG · Function 3",
			message: "Test page",
			readings: null,
		})
	})

	it("does not repeat in the subtitle who the title already names", () => {
		const v = rowView(
			at("2026-10-17T08:00:00Z", {
				protocol: "dmr",
				category: "voice",
				title: "TG 2081 · radio 2081045",
				fields: [
					{ key: "talkgroup", label: "Talkgroup", value: 2081 },
					{ key: "source", label: "Radio", value: 2081045 },
					{ key: "slot", label: "Slot", value: 1 },
				],
			}),
		)
		expect(v.subtitle).toBe("DMR · 160.450 MHz")
		expect(v.readings).toBe("Slot 1")
	})

	it("formats readings with units", () => {
		expect(
			fieldText({ key: "alt", label: "Altitude", value: 36000, unit: "ft" }),
		).toBe("36 000 ft")
		expect(fieldText({ key: "t", label: "Track", value: 284, unit: "°" })).toBe(
			"284°",
		)
		expect(
			fieldText({ key: "h", label: "Humidity", value: 61, unit: "%" }),
		).toBe("61 %")
		expect(fieldText({ key: "b", label: "Battery", value: true })).toBe("Yes")
	})

	it("reads the core's analog transmission summary", () => {
		const v = rowView(
			at("2026-10-17T08:00:00Z", {
				kind: "analog-transmission",
				protocol: "analog",
				category: "voice",
				decoderId: null,
				title: "NFM 160.625 MHz",
				fields: [
					{ key: "durationMs", label: "Duration", value: 9400, unit: "ms" },
					{ key: "modulation", label: "Modulation", value: "nfm" },
					{ key: "ctcssHz", label: "CTCSS", value: 88.5, unit: "Hz" },
				],
			}),
		)
		expect(v).toMatchObject({
			icon: "voice",
			title: "NFM 160.625 MHz",
			subtitle: "FM transmission · CTCSS 88.5 Hz",
			readings: "9 s",
		})
		expect(durationText(72_000)).toBe("1 min 12 s")
	})

	it("turns an ingestion gap into a plain notice", () => {
		const v = rowView(
			at("2026-10-17T08:00:00Z", {
				kind: "ingestion-gap",
				category: "other",
				title: "Ingestion gap (rate-limited)",
				fields: [{ key: "dropped", label: "Dropped", value: 37 }],
			}),
		)
		expect(v).toMatchObject({
			notice: true,
			title: "37 events not kept",
			subtitle: "Activity skipped them: too many at once",
		})
	})

	it("groups by minute with Just now for the last minute", () => {
		const now = Date.parse("2026-10-17T08:05:30Z")
		expect(groupLabel("2026-10-17T08:05:00Z", now)).toBe("Just now")
		const items = [
			at("2026-10-17T08:05:10Z"),
			at("2026-10-17T08:03:10Z"),
			at("2026-10-17T08:03:05Z"),
		]
		const entries = listEntries(items, now)
		expect(entries.map(e => e.type)).toEqual([
			"group",
			"row",
			"group",
			"row",
			"row",
		])
	})

	it("never repeats a group when decodes arrive late", () => {
		const now = Date.parse("2026-10-17T08:05:30Z")
		const items = [
			at("2026-10-17T08:05:20Z"),
			at("2026-10-17T08:02:50Z"),
			at("2026-10-17T08:05:10Z"),
			at("2026-10-17T08:02:40Z"),
			at("2026-10-17T08:03:10Z"),
			at("2026-10-17T08:02:05Z"),
		]
		const labels = (entries: ReturnType<typeof listEntries>) =>
			entries.flatMap(e => (e.type === "group" ? [e.label] : []))
		const three = [
			"Just now",
			groupLabel("2026-10-17T08:03:10Z", now),
			groupLabel("2026-10-17T08:02:05Z", now),
		]
		const list = listEntries(items, now)
		expect(labels(list)).toEqual(three)
		// the rows keep the order they came in
		expect(list.flatMap(e => (e.type === "row" ? [e.item] : []))).toEqual(items)
		const stacks = items.map((latest, i) => ({
			key: `s${i}`,
			latest,
			members: [latest],
		})) as unknown as Parameters<typeof stackEntries>[0]
		expect(labels(stackEntries(stacks, now, new Set()))).toEqual(three)
	})

	it("a time ahead of the clock groups its own row alone", () => {
		const now = Date.parse("2026-10-17T20:15:00Z")
		const items = [
			at("2026-10-17T20:12:00Z"),
			at("2026-10-17T20:10:00Z"),
			at("2026-10-17T21:00:00Z"),
		]
		expect(
			listEntries(items, now).flatMap(e =>
				e.type === "group" ? [e.label] : [],
			),
		).toEqual([
			groupLabel("2026-10-17T20:12:00Z", now),
			groupLabel("2026-10-17T20:10:00Z", now),
			"Just now",
		])
	})

	it("a wrong clock keeps to its own row once this clock has caught up", () => {
		const items = [
			at("2026-10-17T20:12:00Z"),
			at("2026-10-17T20:10:00Z"),
			// received at 20:09, stamped a minute and more ahead
			at("2026-10-17T20:15:10Z", { receivedAt: "2026-10-17T20:09:00Z" }),
		]
		for (const clock of ["2026-10-17T20:15:00Z", "2026-10-17T20:15:30Z"]) {
			const now = Date.parse(clock)
			expect(
				listEntries(items, now).flatMap(e =>
					e.type === "group" ? [e.label] : [],
				),
			).toEqual([
				groupLabel("2026-10-17T20:12:00Z", now),
				groupLabel("2026-10-17T20:10:00Z", now),
				"Just now",
			])
		}
	})
})

describe("activity list window", () => {
	const offsets = prefixOffsets([28, 60, 60, 60, 60, 60])

	it("finds the entry under a y offset", () => {
		expect(indexAt(offsets, 0)).toBe(0)
		expect(indexAt(offsets, 29)).toBe(1)
		expect(indexAt(offsets, 10_000)).toBe(5)
	})

	it("mounts only what is in view plus overscan", () => {
		expect(virtualWindow(offsets, 0, 100, 0)).toEqual({
			start: 0,
			end: 3,
			offset: 0,
			total: 328,
		})
		expect(virtualWindow(offsets, 150, 60, 0)).toMatchObject({
			start: 3,
			end: 5,
			offset: 148,
		})
		expect(virtualWindow(prefixOffsets([]), 0, 100)).toEqual({
			start: 0,
			end: 0,
			offset: 0,
			total: 0,
		})
	})

	it("stays cheap for thousands of rows", () => {
		const many = prefixOffsets(Array.from({ length: 5000 }, () => 70))
		const w = virtualWindow(many, 200_000, 800, 400)
		expect(w.end - w.start).toBeLessThan(30)
	})
})

describe("activity row flags", () => {
	it("names true flags and drops false ones from the readings", () => {
		const v = rowView(
			at("2026-10-17T12:00:00.000Z", {
				protocol: "p25p1",
				category: "voice",
				title: "TG 1201",
				fields: [
					{ key: "encrypted", label: "Encrypted", value: true },
					{ key: "emergency", label: "Emergency", value: false },
				],
			}),
		)
		expect(v.readings).toBe("Encrypted")
	})
})
