/**
 * Recording links in the Activity store: a row's playable recording lives in its summary
 * (`recording`) and in one `recordingId` ref; a late call file updates the call's row (never a
 * row of its own); a deleted file's link goes; stores written before links are backfilled. The
 * stored record is never rewritten. Synthetic rows only.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { afterAll, afterEach, describe, expect, it } from "vitest"
import { createActivityQueryService } from "../../../../../src/core/activity/query/service.js"
import type {
	ActivityLinkEvent,
	ActivityStoreHandle,
	RecordingChangePayload,
} from "../../../../../src/core/activity/storage/contract.js"
import { pruneActivityFair } from "../../../../../src/core/activity/storage/database.js"
import { backfillRecordingLinks } from "../../../../../src/core/activity/storage/links.js"
import { openSqliteFile } from "../../../../../src/core/activity/storage/probe.js"
import { openActivityStore } from "../../../../../src/core/activity/storage/store.js"
import type { DecodeEnvelope } from "../../../../../src/core/activity/types.js"
import {
	envelope,
	fixtureClock,
	logger,
	openStore,
	roots,
	stores,
	tempDir,
} from "./helpers.js"

const NAME_A = "20261012_100000_12345_YSF_1A3_GROUP_TGT_9_SRC_2001.wav"
const NAME_B = "20261012_100100_54321_YSF_1A3_GROUP_TGT_9_SRC_2002.wav"
const KEY_A = `dsd~${NAME_A}`
const KEY_B = `dsd~${NAME_B}`
const SCAN_KEY =
	"scan:d_01JTESTDISCOVERY~analog-6f0a2c1e-1111-4222-8333-444455556666.wav"

afterEach(async () => {
	await Promise.all(
		stores.splice(0).map(store => store.close().catch(() => undefined)),
	)
	await Promise.all(
		roots.splice(0).map(root => rm(root, { recursive: true, force: true })),
	)
})

/** A dsd-fme `call_end` reception of `callId` (its `callId` ref, as the ingress sets it). */
function callEnd(
	callId: string,
	patch: {
		decoderId?: string
		wavFile?: string
		late?: boolean
		/** The decoder's protocol label (dsd-fme's call data); null leaves it out. */
		protocol?: string | null
		/** The call_end's encryptionKnown (default true); null leaves it out. */
		known?: boolean | null
		/** The call_end's clearEvidence marker (default true); null leaves it out. */
		evidence?: boolean | null
	} = {},
): DecodeEnvelope {
	const protocol = patch.protocol === undefined ? "ysf" : patch.protocol
	const base = envelope({
		decoderId: patch.decoderId ?? "dsd-a",
		outputType: "call_end",
		protocol: protocol ?? "ysf",
		category: "voice",
		entityKey: "talkgroup:9",
		title: "TG 9 from 2001",
		fields: [{ key: "talkgroup", label: "Talkgroup", value: 9 }],
		decodedData: {
			callId,
			...(protocol !== null ? { protocol } : {}),
			encrypted: false,
			...(patch.known !== null ? { encryptionKnown: patch.known ?? true } : {}),
			...(patch.evidence !== null
				? { clearEvidence: patch.evidence ?? true }
				: {}),
			talkgroup: 9,
			duration: 4200,
			...(patch.wavFile !== undefined ? { wavFile: patch.wavFile } : {}),
			...(patch.late === true ? { flags: { wavFileUpdate: true } } : {}),
		},
	})
	return { ...base, refs: { callId } }
}

function service(store: ActivityStoreHandle) {
	return createActivityQueryService({ store, logger, execution: "inline" })
}

async function rows(dbPath: string): Promise<
	{
		eventId: string
		summary: Record<string, unknown>
		recordJson: string
		recordBytes: number
		refs: string[]
	}[]
> {
	const db = await openSqliteFile(dbPath, true)
	try {
		const out = db
			.prepare(
				"SELECT seq, event_id, summary_json, record_json, record_bytes FROM activity ORDER BY seq",
			)
			.all()
		return out.map(row => ({
			eventId: String(row["event_id"]),
			summary: JSON.parse(String(row["summary_json"])) as Record<
				string,
				unknown
			>,
			recordJson: String(row["record_json"]),
			recordBytes: Number(row["record_bytes"]),
			refs: db
				.prepare(
					"SELECT ref_type, ref_value FROM activity_refs WHERE seq = ? ORDER BY ref_type",
				)
				.all(row["seq"] ?? null)
				.map(r => `${String(r["ref_type"])}:${String(r["ref_value"])}`),
		}))
	} finally {
		db.close()
	}
}

describe("recording links in the store", () => {
	it("a row admitted with its recording carries it; hasRecording and the recordingId ref find it", async () => {
		const store = await openStore()
		const events: ActivityLinkEvent[] = []
		store.onLinks?.(e => events.push(...e))
		const linked = callEnd("call-1")
		expect(
			store.admit(linked, undefined, { id: KEY_A, durationMs: 4200 }),
		).toEqual({ admitted: true })
		store.admit(envelope({ eventId: "plain" }))
		const q = service(store)
		const withAudio = await q.search({ query: { hasRecording: true } })
		expect(withAudio.items.map(i => i.eventId)).toEqual([linked.eventId])
		expect(withAudio.items[0]?.recording).toEqual({
			id: KEY_A,
			durationMs: 4200,
		})
		const without = await q.search({ query: { hasRecording: false } })
		expect(without.items.map(i => i.eventId)).toEqual(["plain"])
		const byKey = await q.search({
			query: { refs: [{ type: "recordingId", value: KEY_A }] },
		})
		expect(byKey.items.map(i => i.eventId)).toEqual([linked.eventId])
		expect(store.recordingEventId?.(KEY_A)).toBe(linked.eventId)
		expect(events.map(e => [e.recordingId, e.linked])).toEqual([[KEY_A, true]])
		await q.close()
	})

	it("a refused late ref survives for cleanup but cannot match a key search or replay", async () => {
		const stateDir = await tempDir()
		const store = await openStore({ stateDir })
		const query = { refs: [{ type: "recordingId" as const, value: KEY_A }] }
		const q = service(store)
		const { replayCursor } = await q.search({ query })
		const good = callEnd("good")
		const refused = callEnd("refused", { known: false })
		try {
			store.admit(good, undefined, { id: KEY_A, durationMs: 2000 })
			store.admit(refused)
			store.link?.({
				type: "link-call",
				decoderId: "dsd-a",
				callId: "refused",
				recording: { id: KEY_A, durationMs: 1500 },
			})
			expect(store.recordingLinkRefused?.(KEY_A)).toBe(true)
			expect((await rows(store.dbPath))[1]?.refs).toContain(
				`recordingId:${KEY_A}`,
			)
			const page = await q.search({ query, limit: 1 })
			expect(page.items.map(row => row.eventId)).toEqual([good.eventId])
			expect(page.nextPageToken).toBeNull()
			const scoped = { ...query, channelHz: 1090 }
			const facets = await q.facets({ query: scoped, dimensions: ["category"] })
			expect(facets.scanned).toBe(1)
			const hidden = await q.search({ query: { ...query, hasRecording: false } })
			expect(hidden.items).toEqual([])
			const seen: string[] = []
			let through = ""
			const handle = q.replay(
				{ query, cursor: replayCursor },
				{
					send(frame) {
						if (frame.type === "records")
							seen.push(...frame.items.map(row => row.eventId))
						if (frame.type !== "reset") through = frame.scannedThrough
						return true
					},
				},
			)
			await expect.poll(() => through).toBe(store.identity().committedMax)
			handle.stop()
			expect(seen).toEqual([good.eventId])
		} finally {
			await q.close()
		}
		await store.close()
		const reopened = service(await openStore({ stateDir }))
		try {
			const result = await reopened.search({ query })
			expect(result.items.map(row => row.eventId)).toEqual([good.eventId])
			expect((await reopened.search({ query: {} })).items).toHaveLength(2)
		} finally {
			await reopened.close()
		}
	})

	it("a late file links its call's row still queued in place: one row, stored with the link", async () => {
		const stateDir = await tempDir()
		const store = await openStore({
			stateDir,
			limits: { batchWindowMs: 60_000 },
		})
		const call = callEnd("call-2")
		store.admit(call)
		store.link?.({
			type: "link-call",
			decoderId: "dsd-a",
			callId: "call-2",
			recording: { id: KEY_B, durationMs: 1000 },
		})
		await store.close()
		const stored = await rows(store.dbPath)
		expect(stored).toHaveLength(1)
		expect(stored[0]?.summary["recording"]).toEqual({
			id: KEY_B,
			durationMs: 1000,
		})
		expect(stored[0]?.refs).toContain(`recordingId:${KEY_B}`)
	})

	it("a late file updates the stored call row, not adding one; the record stays as received", async () => {
		const store = await openStore()
		const events: ActivityLinkEvent[] = []
		store.onLinks?.(e => events.push(...e))
		const call = callEnd("call-3")
		store.admit(call)
		// Another decoder's call with the same id and a call_start without the ref stay unlinked.
		store.admit(callEnd("call-3", { decoderId: "dsd-b" }))
		const before = await rows(store.dbPath)
		store.link?.({
			type: "link-call",
			decoderId: "dsd-a",
			callId: "call-3",
			recording: { id: KEY_A, durationMs: 4200 },
		})
		const after = await rows(store.dbPath)
		expect(after).toHaveLength(before.length)
		const row = after.find(r => r.eventId === call.eventId)
		const was = before.find(r => r.eventId === call.eventId)
		expect(row?.summary["recording"]).toEqual({ id: KEY_A, durationMs: 4200 })
		expect(row?.recordJson).toBe(was?.recordJson)
		expect(row?.recordBytes).toBe(was?.recordBytes)
		expect(
			after.filter(r => r.summary["recording"] !== undefined),
		).toHaveLength(1)
		expect(store.recordingEventId?.(KEY_A)).toBe(call.eventId)
		expect(events).toEqual([
			expect.objectContaining({
				recordingId: KEY_A,
				eventId: call.eventId,
				linked: true,
			}),
		])
	})

	it("an unlink removes the link from stored and queued rows", async () => {
		const stateDir = await tempDir()
		const first = await openStore({ stateDir })
		const stored = callEnd("call-4")
		first.admit(stored, undefined, { id: KEY_A, durationMs: 1 })
		await first.close()
		// Reopened: the writer loads the link; the next row waits in the queue (60 s window).
		const store = await openStore({
			stateDir,
			limits: { batchWindowMs: 60_000 },
		})
		expect(store.recordingEventId?.(KEY_A)).toBe(stored.eventId)
		const queued = callEnd("call-5")
		store.admit(queued, undefined, { id: KEY_A, durationMs: 1 })
		store.link?.({ type: "unlink", recordingIds: [KEY_A] })
		await store.close()
		expect(store.recordingEventId?.(KEY_A)).toBeNull()
		const after = await rows(store.dbPath)
		expect(after.map(r => r.eventId)).toEqual([stored.eventId, queued.eventId])
		for (const row of after) {
			expect(row.summary["recording"]).toBeUndefined()
			expect(row.refs.some(r => r.startsWith("recordingId:"))).toBe(false)
		}
	})

	it("an unlink of a key no row holds any more makes the index forget it", async () => {
		const store = await openStore()
		const events: ActivityLinkEvent[] = []
		store.onLinks?.(e => events.push(...e))
		const call = callEnd("call-12")
		store.admit(call, undefined, { id: KEY_A, durationMs: 1 })
		expect(store.recordingEventId?.(KEY_A)).toBe(call.eventId)
		// The row goes behind the index's back (as a fair-share delete of an older core would).
		const db = await openSqliteFile(store.dbPath)
		db.prepare("DELETE FROM activity WHERE event_id = ?").run(call.eventId)
		db.close()
		store.link?.({ type: "unlink", recordingIds: [KEY_A] })
		expect(store.recordingEventId?.(KEY_A)).toBeNull()
		expect(store.linkedRecordings?.()).toEqual([])
		expect(events.at(-1)).toEqual({
			recordingId: KEY_A,
			eventId: "",
			seq: "0",
			linked: false,
		})
	})

	it("a prefix prune that drops a linked row tells the link listeners the link went", async () => {
		// Fixture rows are stamped 2026-10-12; a clock 30 days later makes the next write's age
		// prune remove them (a prefix prune: its watermark passes the linked row).
		let clock = Date.parse("2026-10-12T00:00:30.000Z")
		const store = await openStore({ now: () => clock })
		const events: ActivityLinkEvent[] = []
		store.onLinks?.(e => events.push(...e))
		const call = callEnd("call-prune")
		store.admit(call, undefined, { id: KEY_A, durationMs: 1 })
		expect(store.recordingEventId?.(KEY_A)).toBe(call.eventId)
		events.length = 0
		clock = Date.parse("2026-11-12T00:00:00.000Z")
		store.admit(
			envelope({
				eventId: "fresh",
				receivedAt: "2026-11-12T00:00:00.000Z",
			}),
		)
		expect(store.recordingEventId?.(KEY_A)).toBeNull()
		expect(events).toContainEqual(
			expect.objectContaining({
				recordingId: KEY_A,
				eventId: call.eventId,
				linked: false,
			}),
		)
	})

	it("a fair-share delete reports the links of the rows it removes", async () => {
		const store = await openStore()
		const linked = callEnd("call-13")
		store.admit(linked, undefined, { id: KEY_B, durationMs: 1 })
		store.admit(callEnd("call-14"))
		await store.close()
		const db = await openSqliteFile(store.dbPath)
		const done = pruneActivityFair(
			db,
			{ incrementalVacuumPages: 0 },
			[{ decoderId: "dsd-a", kind: "decoder-reception", rows: 2 }],
			{ rowCount: 2, dbBytes: 0 },
		)
		db.close()
		expect(done.deleted).toBe(2)
		expect(done.unlinked).toEqual([
			expect.objectContaining({
				recordingId: KEY_B,
				eventId: linked.eventId,
				linked: false,
			}),
		])
	})

	it("a kept scanner recording is one recording-change row linked to its file, discovery and observation", async () => {
		const store = await openStore()
		const payload: RecordingChangePayload = {
			change: "finalized",
			recordingId: SCAN_KEY,
			recordingKind: "scanner-analog",
			discoveryId: "d_01JTESTDISCOVERY",
			observationId: "o_01JTESTOBSERVATION",
			sourceId: "source-1",
			frequencyHz: 446_006_250,
			observationStartedAt: "2026-10-12T00:00:00.000Z",
			durationMs: 3500,
			finalizedAt: "2026-10-12T00:00:30.000Z",
		}
		expect(
			store.admitRecording?.({
				payload,
				receivedAt: "2026-10-12T00:00:30.100Z",
			}),
		).toEqual({ admitted: true })
		const q = service(store)
		const page = await q.search({ query: { hasRecording: true } })
		expect(page.items).toHaveLength(1)
		const item = page.items[0]!
		expect(item).toMatchObject({
			kind: "recording-change",
			category: "voice",
			protocol: "analog",
			frequencyHz: 446_006_250,
			title: "Recording 446.00625 MHz",
			recording: { id: SCAN_KEY, durationMs: 3500 },
		})
		for (const ref of [
			{ type: "discoveryId" as const, value: payload.discoveryId },
			{ type: "observationId" as const, value: payload.observationId },
		]) {
			const found = await q.search({ query: { refs: [ref] } })
			expect(found.items.map(i => i.eventId)).toEqual([item.eventId])
		}
		const detail = await q.detail(item.eventId)
		expect(detail).toMatchObject({ kind: "recording-change", payload })
		expect(store.recordingEventId?.(SCAN_KEY)).toBe(item.eventId)
		await q.close()
	})

	it("a kept recording's row says it has no clear voice only when measured and not named by a decoder", async () => {
		const store = await openStore()
		const cases = [
			[{ noClearVoice: true, content: "unknown" as const }, true],
			[{ noClearVoice: true }, true],
			[{ noClearVoice: true, content: "pocsag" as const }, false],
			[{ noClearVoice: false, content: "speech" as const }, false],
			[{}, false],
		] as const
		for (const [i, [facts]] of cases.entries())
			store.admitRecording?.({
				payload: {
					change: "finalized",
					recordingId: SCAN_KEY.replace(/.\.wav$/, `${i}.wav`),
					recordingKind: "scanner-analog",
					discoveryId: "d_01JTESTDISCOVERY",
					observationId: "o_01JTESTOBSERVATION",
					sourceId: "source-1",
					frequencyHz: 446_006_250,
					observationStartedAt: "2026-10-12T00:00:00.000Z",
					durationMs: 3500,
					finalizedAt: `2026-10-12T00:00:3${i}.000Z`,
					...facts,
				},
				receivedAt: `2026-10-12T00:00:3${i}.100Z`,
			})
		const q = service(store)
		const { items } = await q.search({ query: { hasRecording: true } })
		const shown = new Map(
			items.map(item => [
				item.recording!.id,
				item.fields.find(f => f.key === "noClearVoice")?.value,
			]),
		)
		for (const [i, [, expected]] of cases.entries())
			expect(shown.get(SCAN_KEY.replace(/.\.wav$/, `${i}.wav`))).toBe(
				expected ? true : undefined,
			)
		await q.close()
	})

	it("backfills a store written before links; the stored path is served as a file name", async () => {
		const stateDir = await tempDir()
		const first = await openStore({ stateDir })
		const immediate = callEnd("call-6", {
			wavFile: `/var/lib/wavekit/calls/${NAME_A}`,
		})
		const pending = callEnd("call-7")
		const lateRow = callEnd("call-7", {
			wavFile: `/var/lib/wavekit/calls/${NAME_B}`,
			late: true,
		})
		const notACall = callEnd("call-8", { wavFile: "/tmp/notes.wav" })
		for (const e of [immediate, pending, lateRow, notACall]) {
			// Rows of an older core: no callId ref, the absolute path in the data.
			const { refs: _refs, ...legacy } = e
			first.admit(legacy)
		}
		await first.close()
		const db = await openSqliteFile(first.dbPath)
		db.prepare("UPDATE store_meta SET value = '0' WHERE key = ?").run(
			"recordingLinkBackfill",
		)
		db.close()
		const second = await openStore({ stateDir })
		expect(second.recordingEventId?.(KEY_A)).toBe(immediate.eventId)
		expect(second.recordingEventId?.(KEY_B)).toBe(pending.eventId)
		const after = await rows(second.dbPath)
		expect(after).toHaveLength(4)
		const linked = after.filter(r => r.summary["recording"] !== undefined)
		expect(linked.map(r => r.eventId).sort()).toEqual(
			[immediate.eventId, pending.eventId].sort(),
		)
		const q = service(second)
		const detail = await q.detail(immediate.eventId)
		expect(
			(detail?.payload as unknown as { decodedData: { wavFile: string } })
				.decodedData.wavFile,
		).toBe(NAME_A)
		const meta = await openSqliteFile(second.dbPath, true)
		expect(
			meta
				.prepare("SELECT value FROM store_meta WHERE key = ?")
				.get("recordingLinkBackfill")?.["value"],
		).toBe("done")
		meta.close()
		await q.close()
	})

	it("a waiting call pruned between chunks is skipped: the backfill goes on", async () => {
		const stateDir = await tempDir()
		const first = await openStore({ stateDir })
		const pending = callEnd("call-17")
		const lateRow = callEnd("call-17", {
			wavFile: `/c/${NAME_B}`,
			late: true,
		})
		const next = callEnd("call-18", { wavFile: `/c/${NAME_A}` })
		for (const e of [pending, lateRow, next]) {
			const { refs: _refs, ...legacy } = e
			first.admit(legacy)
		}
		await first.close()
		const db = await openSqliteFile(first.dbPath)
		// As the writer runs it: foreign keys on (a ref of a missing row fails its insert).
		db.exec("PRAGMA foreign_keys=ON")
		db.prepare("UPDATE store_meta SET value = '0' WHERE key = ?").run(
			"recordingLinkBackfill",
		)
		const carry = new Map()
		expect(backfillRecordingLinks(db, carry, 1).events).toEqual([])
		// A prune removes the waiting call's row before the chunk of its late file.
		db.prepare("DELETE FROM activity WHERE event_id = ?").run(pending.eventId)
		const late = backfillRecordingLinks(db, carry, 1)
		expect(late.events).toEqual([])
		expect(late.done).toBe(false)
		const last = backfillRecordingLinks(db, carry, 1)
		expect(last.events.map(e => [e.recordingId, e.eventId])).toEqual([
			[KEY_A, next.eventId],
		])
		const refs = db
			.prepare(
				"SELECT COUNT(*) AS n FROM activity_refs WHERE ref_type = 'recordingId'",
			)
			.get()?.["n"]
		expect(Number(refs)).toBe(1)
		expect(backfillRecordingLinks(db, carry, 1).done).toBe(true)
		db.close()
	})

	it("the backfill links no DMR call (by its row or its file name) nor one of unknown protocol while DMR recordings are off", async () => {
		const stateDir = await tempDir()
		const first = await openStore({ stateDir })
		const DMR_NAME = "20261012_100200_11111_DMR_CC_1_GROUP_TGT_9_SRC_2003.wav"
		const UNNAMED = "20261012_100300_22222__GROUP_TGT_9_SRC_2004.wav"
		const dmrRow = callEnd("call-20", {
			wavFile: `/c/${DMR_NAME}`,
			protocol: "dmr",
		})
		const dmrName = callEnd("call-21", { wavFile: `/c/${DMR_NAME}` })
		const dmrRowYsfName = callEnd("call-22", {
			wavFile: `/c/${NAME_A}`,
			protocol: "dmr",
		})
		const noProtocol = callEnd("call-23", {
			wavFile: `/c/${NAME_A}`,
			protocol: null,
		})
		const unnamed = callEnd("call-24", { wavFile: `/c/${UNNAMED}` })
		// A late file of a DMR call, and a DMR call's late YSF-named file.
		const dmrPending = callEnd("call-25", { protocol: "dmr" })
		const dmrLate = callEnd("call-25", {
			wavFile: `/c/${NAME_B}`,
			late: true,
		})
		const mismatch = callEnd("call-27", { protocol: "dstar" })
		const lateYsf = callEnd("call-27", { wavFile: `/c/${NAME_A}`, late: true })
		const clear = callEnd("call-26", { wavFile: `/c/${NAME_B}` })
		const all = [
			dmrRow,
			dmrName,
			dmrRowYsfName,
			noProtocol,
			unnamed,
			dmrPending,
			dmrLate,
			mismatch,
			lateYsf,
			clear,
		]
		for (const e of all) {
			const { refs: _refs, ...legacy } = e
			first.admit(legacy)
		}
		await first.close()
		const db = await openSqliteFile(first.dbPath)
		db.prepare("UPDATE store_meta SET value = '0' WHERE key = ?").run(
			"recordingLinkBackfill",
		)
		const step = backfillRecordingLinks(db, new Map(), 500)
		const refs = db
			.prepare(
				"SELECT COUNT(*) AS n FROM activity_refs WHERE ref_type = 'recordingId'",
			)
			.get()?.["n"]
		db.close()
		expect(step.done).toBe(true)
		expect(step.events.map(e => [e.recordingId, e.eventId])).toEqual([
			[KEY_B, clear.eventId],
		])
		expect(Number(refs)).toBe(1)
	})

	it("the backfill links no P25 call whose row does not say it clear (a store written before the per-call rule)", async () => {
		const stateDir = await tempDir()
		const first = await openStore({ stateDir })
		const unknown = callEnd("call-30", {
			protocol: "p25p1",
			wavFile: `/c/${NAME_A}`,
			known: null,
		})
		const notKnown = callEnd("call-31", {
			protocol: "p25p1",
			wavFile: `/c/${NAME_A}`,
			known: false,
		})
		// A late file whose call row never said it clear.
		const pendingUnknown = callEnd("call-32", { protocol: "p25p1", known: null })
		const lateOfUnknown = callEnd("call-32", {
			wavFile: `/c/${NAME_A}`,
			late: true,
		})
		// encryptionKnown true from an older rule, without the call's own clear print.
		const unproven = callEnd("call-34", {
			protocol: "p25p1",
			wavFile: `/c/${NAME_A}`,
			evidence: null,
		})
		const pendingUnproven = callEnd("call-35", {
			protocol: "p25p1",
			evidence: null,
		})
		const lateOfUnproven = callEnd("call-35", {
			wavFile: `/c/${NAME_A}`,
			late: true,
		})
		const clear = callEnd("call-33", { wavFile: `/c/${NAME_B}` })
		for (const e of [
			unknown,
			notKnown,
			pendingUnknown,
			lateOfUnknown,
			unproven,
			pendingUnproven,
			lateOfUnproven,
			clear,
		]) {
			const { refs: _refs, ...legacy } = e
			first.admit(legacy)
		}
		await first.close()
		const db = await openSqliteFile(first.dbPath)
		db.prepare("UPDATE store_meta SET value = '0' WHERE key = ?").run(
			"recordingLinkBackfill",
		)
		const step = backfillRecordingLinks(db, new Map(), 500)
		db.close()
		expect(step.done).toBe(true)
		expect(step.events.map(e => [e.recordingId, e.eventId])).toEqual([
			[KEY_B, clear.eventId],
		])
	})

	it("the backfill stops at the newest row stored before the open", async () => {
		const stateDir = await tempDir()
		const first = await openStore({ stateDir })
		const before = callEnd("call-15", { wavFile: `/c/${NAME_A}` })
		const after = callEnd("call-16", { wavFile: `/c/${NAME_B}` })
		for (const e of [before, after]) {
			const { refs: _refs, ...legacy } = e
			first.admit(legacy)
		}
		await first.close()
		const db = await openSqliteFile(first.dbPath)
		db.prepare("UPDATE store_meta SET value = '0' WHERE key = ?").run(
			"recordingLinkBackfill",
		)
		const until = BigInt(
			String(
				db.prepare("SELECT MIN(seq) AS s FROM activity").get()?.["s"] ?? "0",
			),
		)
		const step = backfillRecordingLinks(db, new Map(), 500, until)
		db.close()
		expect(step.done).toBe(true)
		expect(step.events.map(e => e.eventId)).toEqual([before.eventId])
	})

	it("the backfill resumes chunk by chunk from its cursor, a late file matched across chunks", async () => {
		const stateDir = await tempDir()
		const first = await openStore({ stateDir })
		const pending = callEnd("call-9")
		const lateRow = callEnd("call-9", {
			wavFile: `C:\\calls\\${NAME_B}`,
			late: true,
		})
		for (const e of [pending, lateRow]) {
			const { refs: _refs, ...legacy } = e
			first.admit(legacy)
		}
		await first.close()
		const db = await openSqliteFile(first.dbPath)
		db.prepare("UPDATE store_meta SET value = '0' WHERE key = ?").run(
			"recordingLinkBackfill",
		)
		const carry = new Map()
		const one = backfillRecordingLinks(db, carry, 1)
		expect(one).toMatchObject({ done: false, examined: 1, events: [] })
		const two = backfillRecordingLinks(db, carry, 1)
		expect(two.events.map(e => [e.recordingId, e.eventId])).toEqual([
			[KEY_B, pending.eventId],
		])
		const three = backfillRecordingLinks(db, carry, 1)
		expect(three).toMatchObject({ done: true, examined: 0 })
		expect(backfillRecordingLinks(db, carry, 1)).toEqual({
			done: true,
			examined: 0,
			events: [],
		})
		db.close()
	})
})

const repository = fileURLToPath(new URL("../../../../../", import.meta.url))
const bundles: string[] = []
afterAll(async () => {
	await Promise.all(
		bundles.map(root => rm(root, { recursive: true, force: true })),
	)
})

describe("recording links through the writer thread", () => {
	it("backfills, loads the links after the backfill, and applies a late link in the worker", async () => {
		const bundleDir = await mkdtemp(join(repository, ".tmp-activity-links-"))
		bundles.push(bundleDir)
		const outfile = join(bundleDir, "activity-writer-worker.mjs")
		await build({
			absWorkingDir: repository,
			entryPoints: ["src/core/activity/storage/activity-writer-worker.ts"],
			outfile,
			bundle: true,
			platform: "node",
			format: "esm",
			packages: "external",
		})
		await writeFile(join(bundleDir, "package.json"), '{"type":"module"}\n')
		const stateDir = await tempDir()
		const legacy = await openStore({ stateDir })
		const old = callEnd("call-10", { wavFile: `/calls/${NAME_A}` })
		const { refs: _refs, ...oldRow } = old
		legacy.admit(oldRow)
		await legacy.close()
		const db = await openSqliteFile(legacy.dbPath)
		db.prepare("UPDATE store_meta SET value = '0' WHERE key = ?").run(
			"recordingLinkBackfill",
		)
		db.close()
		const store = await openActivityStore({
			stateDir,
			logger,
			execution: "thread",
			workerUrl: pathToFileURL(outfile),
			now: fixtureClock(),
			limits: { batchWindowMs: 0 },
		})
		stores.push(store)
		const seen: ActivityLinkEvent[] = []
		store.onLinks?.(e => seen.push(...e))
		await expect
			.poll(() => store.recordingEventId?.(KEY_A), { timeout: 5_000 })
			.toBe(old.eventId)
		const call = callEnd("call-11")
		store.admit(call)
		await expect
			.poll(async () => (await rows(store.dbPath)).length, { timeout: 5_000 })
			.toBe(2)
		store.link?.({
			type: "link-call",
			decoderId: "dsd-a",
			callId: "call-11",
			recording: { id: KEY_B, durationMs: 900 },
		})
		await expect
			.poll(() => store.recordingEventId?.(KEY_B), { timeout: 5_000 })
			.toBe(call.eventId)
		const stored = await rows(store.dbPath)
		expect(stored).toHaveLength(2)
		expect(
			stored.find(r => r.eventId === call.eventId)?.summary["recording"],
		).toEqual({ id: KEY_B, durationMs: 900 })
		expect(seen.some(e => e.recordingId === KEY_B && e.linked)).toBe(true)
	}, 30_000)
})
