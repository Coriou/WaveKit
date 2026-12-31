import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
	DiscoverySchema,
	ObservationSchema,
	DiscoveryAliasEntrySchema,
} from "../../../../src/core/scanner/store/schemas.js"
import { PreparedRecordingOperationsSchema } from "../../../../src/core/scanner/store/recording-operation.js"
import {
	HeldRecordingsSchema,
	HeldOverflowSchema,
} from "../../../../src/core/scanner/store/held-recordings.js"
import {
	readSnapshotParts,
	readSnapshotVersion,
} from "../../../../src/core/scanner/store/snapshot-reader.js"

import {
	applySeededOps,
	mulberry32,
	seededStore,
	prepare,
} from "./snapshot-mirror-ops.js"

const empty = {
	version: 1,
	lastSeq: 7,
	savedAt: "x",
	discoveries: [],
	observations: [],
}
const valid = JSON.stringify(empty)
const special = '🌊\n\"\\\\,]:}{[é中\u0000'
function* split(bytes: Buffer, width: number) {
	for (let i = 0; i < bytes.length; i += width)
		yield bytes.subarray(i, i + width)
}

const malformed = [
	"",
	"{}",
	"[1]",
	valid.slice(1),
	valid.slice(0, -1),
	valid + "{}",
	valid + "\u00a0",
	valid.replace("7", "07"),
	valid.replace("7", ""),
	valid.replace("7", "-1"),
	valid.replace("7", "7 8"),
	valid.replace("7,", "7"),
	valid.replace("7,", "7,,"),
	valid.replace("[]", "{}"),
	valid.replace("[]", "[1]"),
	valid.replace("[]", "[,]"),
	valid.replace("[]", "[}"),
	valid.replace("[]", "["),
	valid.replace("[]", "[null]"),
	valid.replace("[]", '["oops]'),
	valid.replace("[]", "[] []"),
	valid.replace("}", ",}"),
	valid.replace("}", ',"other":[]}'),
	JSON.stringify({ ...empty, version: 2 }),
	JSON.stringify({ ...empty, observations: undefined }),
	JSON.stringify({ ...empty, heldOverflow: { folders: [], all: "false" } }),
	JSON.stringify({ ...empty, heldRecordings: [{}] }),
	JSON.stringify({ ...empty, aliases: [{}] }),
	JSON.stringify({ ...empty, recordingOperations: [{}] }),
	JSON.stringify({ ...empty, corrections: [{ sourceId: "x", hz: 1 }] }).replace(
		"}]",
		"},]",
	),
]
// The previous whole-file schema stays independent of the incremental reader.
const original = z
	.object({
		version: z.literal(1),
		lastSeq: z.number().int().nonnegative(),
		savedAt: z.string(),
		discoveries: z.array(DiscoverySchema),
		observations: z.array(ObservationSchema),
		corrections: z
			.array(z.object({ sourceId: z.string().min(1), hz: z.number() }))
			.default([]),
		recordingOperations: PreparedRecordingOperationsSchema.default([]),
		aliases: z.array(DiscoveryAliasEntrySchema).optional(),
		heldRecordings: HeldRecordingsSchema.optional(),
		heldOverflow: HeldOverflowSchema.optional(),
	})
	.strict()
function reference(bytes: Buffer) {
	try {
		const {
			version: _version,
			savedAt: _savedAt,
			...data
		} = original.parse(JSON.parse(bytes.toString()))
		return data
	} catch {
		return undefined
	}
}
describe("incremental scanner snapshot", () => {
	it("matches the original reader on generated store snapshots and rejects broken files", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer(),
				fc.integer({ min: 10, max: 500 }),
				async (seed, width) => {
					const run = seededStore()
					applySeededOps(run, mulberry32(seed), Math.abs(seed % 35))
					const snap = run.store.snapshot()
					const d = snap.discoveries[0]
					if (d) d.operator = { keep: true, notes: special }
					const fields = {
						...empty,
						...snap,
						lastSeq: run.entries.length,
						...(seed % 2
							? { corrections: undefined, recordingOperations: undefined }
							: {
									aliases: [{ id: "d_a", aliases: ["d_b"] }],
									heldRecordings: [
										{
											id: "d_b~test.wav",
											ownerId: "d_a",
											observationId: "o1",
											aged: true,
										},
									],
									heldOverflow: { folders: ["d_a"], all: false },
								}),
					}
					const bytes = Buffer.from(
						JSON.stringify(
							seed < 0
								? Object.fromEntries(Object.entries(fields).reverse())
								: fields,
							null,
							seed % 3 === 0 ? 2 : 0,
						),
					)
					const expected = reference(bytes)
					expect(expected).toBeDefined()
					expect(await readSnapshotParts(split(bytes, width))).toStrictEqual({
						data: expected,
						bytes: bytes.length,
					})
				},
			),
			{ numRuns: 120 },
		)
		for (const text of malformed) {
			const bytes = Buffer.from(text)
			expect(reference(bytes), text).toBeUndefined()
			await expect(readSnapshotParts(split(bytes, 3)), text).rejects.toThrow()
		}
	}, 30000)

	it("rejects duplicate prepared operations even across separate chunks", async () => {
		const run = seededStore()
		applySeededOps(run, mulberry32(123), 3, { ingestShare: 1 })
		prepare(run.store, run.store.snapshot().discoveries[0]!.id, mulberry32(42))
		const op = run.store.snapshot().recordingOperations![0]!
		const bytes = Buffer.from(
			JSON.stringify({ ...empty, recordingOperations: [op, op] }),
		)
		await expect(readSnapshotParts(split(bytes, 33))).rejects.toThrow(
			"duplicate recording operations",
		)
	})
	it("probes a late version without decoding future fields as current rows", async () => {
		const bytes = Buffer.from(
			JSON.stringify({
				extra: { version: 1, items: [special.repeat(500)] },
				observations: [1, 2],
				version: 5,
			}),
		)
		expect(await readSnapshotVersion(split(bytes, 7))).toBe(5)
	})
	it("splits inside every escape and UTF-8 sequence and rejects every truncated prefix", async () => {
		const bytes = Buffer.from(
			JSON.stringify({
				...empty,
				corrections: [{ sourceId: special, hz: -2 }],
			}),
		)
		expect((await readSnapshotParts(split(bytes, 1))).data.corrections).toEqual(
			[{ sourceId: special, hz: -2 }],
		)
		for (let i = 0; i < bytes.length; i++)
			await expect(readSnapshotParts([bytes.subarray(0, i)])).rejects.toThrow()
	})
	it("rejects ambiguous duplicate names, invalid UTF-8 and unfinished code points", async () => {
		for (const bytes of [
			Buffer.from(valid.replace("}", ',"\\u0076ersion":1}')),
			Buffer.concat([
				Buffer.from(valid.split("x")[0]!),
				Buffer.from([0xff]),
				Buffer.from(valid.split("x")[1]!),
			]),
			Buffer.concat([Buffer.from(valid), Buffer.from([0xf0])]),
		])
			await expect(readSnapshotParts(split(bytes, 1))).rejects.toThrow()
	})
	it("indexes errors, checks the byte limit before joining, and yields within a long item", async () => {
		const bytes = Buffer.from(
			JSON.stringify({
				...empty,
				corrections: [{ sourceId: "🌊".repeat(20000), hz: 2 }],
			}),
		)
		let yields = 0
		await readSnapshotParts([bytes], {
			clock: {
				due: () => true,
				yield: async () => {
					yields++
				},
			},
		})
		expect(yields).toBeGreaterThan(2)
		await expect(
			readSnapshotParts(split(bytes, 777), { maxItemBytes: 60000 }),
		).rejects.toThrow("too large")
		const bad = Buffer.from(
			JSON.stringify({
				...empty,
				corrections: [
					{ sourceId: "x", hz: 0 },
					{ sourceId: "", hz: 1 },
				],
			}),
		)
		await expect(readSnapshotParts([bad])).rejects.toMatchObject({
			issues: [{ path: ["corrections", 1, "sourceId"] }],
		})
	})
})
