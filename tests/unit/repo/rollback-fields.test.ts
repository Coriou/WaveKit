import type * as FsPromises from "node:fs/promises"
import {
	mkdtemp,
	open,
	readFile,
	readdir,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { z } from "zod"
import { stripRollbackField } from "../../../scripts/rollback-fields.mjs"
import { parseRecordingKeepsFile } from "../../../src/core/recordings/keep-store.js"
import { validateSnapshot } from "../../../src/operator-data/schema.js"

vi.mock("node:fs/promises", async importOriginal => {
	const fs = await importOriginal<typeof FsPromises>()
	return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename) }
})

const time = "2026-01-01T00:00:00.000Z"
const frequency = {
	id: "00000000-0000-4000-8000-000000000002",
	name: "Air",
	mode: "am",
	bandwidthHz: 12000,
	frequencyHz: 118000000,
	tone: { kind: "none" },
	createdAt: time,
	updatedAt: time,
}
const keep = {
	key: "dsd~20261016_120000_00001_1_GROUP_TGT_1_SRC_2.wav",
	keptAt: time,
	bytes: 500,
}
// Earlier readers enforced strict membership on each entry, rejecting the entire store.
function oldReader(key: string, row: Record<string, unknown>) {
	const shape = Object.fromEntries(Object.keys(row).map(k => [k, z.unknown()]))
	return z.object({ [key]: z.array(z.object(shape).strict()) })
}
const operator = {
	version: 1,
	revision: 1,
	storeId: "00000000-0000-4000-8000-000000000001",
	commandUsage: [],
	preferenceOverrides: {},
}
const keeps = { schemaVersion: 1, revision: 1 }
let dir: string
let file: string
let backup: string
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "wavekit-rollback-"))
	file = join(dir, "store.json")
	backup = join(dir, "saved.json")
})
afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

it.each([
	{
		field: "centre" as const,
		current: validateSnapshot({
			...operator,
			savedFrequencies: [{ ...frequency, centre: false }],
		}),
		expected: { ...operator, savedFrequencies: [frequency] },
		reader: oldReader("savedFrequencies", frequency),
	},
	{
		field: "callClear" as const,
		current: parseRecordingKeepsFile(
			JSON.stringify({ ...keeps, keeps: [{ ...keep, callClear: true }] }),
		),
		expected: { ...keeps, keeps: [keep] },
		reader: oldReader("keeps", keep),
	},
])("removes only $field and preserves the original and mode", async row => {
	const original = JSON.stringify(row.current, null, 2)
	expect(row.current).not.toBeNull()
	expect(row.reader.safeParse(row.current).success).toBe(false)
	await writeFile(file, original, { mode: 0o600 })
	await stripRollbackField(row.field, file, backup)
	const read: unknown = JSON.parse(await readFile(file, "utf8"))
	expect(read).toEqual(row.expected)
	expect(row.reader.safeParse(read).success).toBe(true)
	expect((await stat(file)).mode & 0o777).toBe(0o600)
	await expect(
		stripRollbackField(row.field, file, backup),
	).rejects.toMatchObject({ code: "EEXIST" })
	expect(await readFile(backup, "utf8")).toBe(original)
})

it.each(["write", "rename"])(
	"ENOSPC during %s keeps both files",
	async stage => {
		const original = JSON.stringify({
			...keeps,
			keeps: [{ ...keep, callClear: true }],
		})
		await writeFile(file, original)
		const full = Object.assign(new Error("disk full"), { code: "ENOSPC" })
		if (stage === "write") {
			const fs = await vi.importActual<typeof FsPromises>("node:fs/promises")
			vi.mocked(open).mockImplementationOnce(async (...args) => {
				const handle = await fs.open(...args)
				vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
					await handle.write('{"schema')
					throw full
				})
				return handle
			})
		} else {
			vi.mocked(rename).mockRejectedValueOnce(full)
		}
		await expect(stripRollbackField("callClear", file, backup)).rejects.toBe(
			full,
		)
		expect(await readFile(file, "utf8")).toBe(original)
		expect(await readFile(backup, "utf8")).toBe(original)
		expect((await readdir(dir)).sort()).toEqual(["saved.json", "store.json"])
	},
)
