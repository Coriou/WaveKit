import { mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { z } from "zod"
import { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import type { JournalEntry } from "../../../../src/core/scanner/store/discovery-store.js"
import {
	journalPartName,
	ScannerPersistence,
} from "../../../../src/core/scanner/store/persistence.js"
import {
	RECORDING_FACTS_FILE,
	RECORDING_FACTS_TEMP,
} from "../../../../src/core/scanner/store/recording-facts.js"
import { DiscoverySchema } from "../../../../src/core/scanner/store/schemas.js"
import { createLogger } from "../../../../src/utils/logger.js"
import { counterIds, makeObs } from "../../../mocks/scanner/observations.js"

const logger = createLogger({ level: "fatal" })
const start = Date.UTC(2026, 9, 10)
let dir: string
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "wavekit-rollback-"))
})
afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

it("a pre-parts reader misses an owner edit even when the latest day's journal is covered", async () => {
	let clock = start
	const now = () => clock
	const p = new ScannerPersistence({ dir, logger, now })
	await p.load()
	const store = new DiscoveryStore({
		maxDiscoveries: 10,
		newId: counterIds(),
		now,
	})
	const writes: Promise<number>[] = []
	store.on("mutation", (e: Omit<JournalEntry, "seq">) =>
		writes.push(p.append(e)),
	)
	const { discoveryId } = store.ingest(
		makeObs({ id: "o1", startedAt: start, centreHz: 446_000_000 }),
	)
	await Promise.all(writes)
	await p.writeSnapshot(store.snapshot())
	clock -= 86_400_000
	store.setOperator(discoveryId!, { label: "Local", keep: true })
	await Promise.all(writes)
	// Model an earlier day's part 0 already pruned. Only its later part survives.
	const journal = join(dir, "journal")
	await rename(
		join(journal, journalPartName("20261009", 0)),
		join(journal, journalPartName("20261009", 1)),
	)
	const visible = (await readdir(journal)).filter(n =>
		/^observations-\d{8}\.jsonl$/.test(n),
	)
	expect(visible).toEqual([journalPartName("20261010", 0)])
	const current = new ScannerPersistence({ dir, logger, now })
	const loaded = await current.load()
	expect(loaded.lastSeq).toBe(1)
	expect(loaded.discoveries[0]?.operator?.label).toBeUndefined()
	expect(loaded.entries.map(e => e.seq)).toEqual([2])
	store.restore(loaded)
	for (const entry of loaded.entries) store.replay(entry)
	await current.writeSnapshot(store.snapshot())
	const covered = await new ScannerPersistence({ dir, logger, now }).load()
	expect(covered.lastSeq).toBe(2)
	expect(covered.discoveries[0]?.operator).toMatchObject({
		label: "Local",
		keep: true,
	})
})

it("one AM record makes a pre-AM reader reject even the other labelled discovery", async () => {
	const now = () => start
	const p = new ScannerPersistence({ dir, logger, now })
	await p.load()
	const store = new DiscoveryStore({
		maxDiscoveries: 10,
		newId: counterIds(),
		now,
	})
	for (const [i, cls] of (["analog-fm", "analog-am"] as const).entries()) {
		const { discoveryId } = store.ingest(
			makeObs({
				id: "o" + i,
				cls,
				startedAt: start,
				centreHz: 118_000_000 + i * 100_000,
			}),
		)
		store.setOperator(discoveryId!, { label: cls })
	}
	await p.writeSnapshot(store.snapshot())
	const text = await readFile(join(dir, "discoveries.json"), "utf8")
	const data = JSON.parse(text) as { discoveries: unknown[] }
	// The class enum in the reader before analog-am was added.
	const older = DiscoverySchema.extend({
		class: z.enum([
			"fsk4-12k5",
			"fsk4-6k25",
			"tdma-ms",
			"fsk2-wide",
			"gmsk-narrow",
			"afsk-fm",
			"analog-fm",
			"ook-burst",
			"carrier",
			"wideband",
			"unknown",
		]),
	})
	expect(DiscoverySchema.array().parse(data.discoveries)).toHaveLength(2)
	const valid = data.discoveries.filter(d => older.safeParse(d).success)
	expect(valid).toHaveLength(1)
	expect(older.array().safeParse(data.discoveries).success).toBe(false)
})

it("the pre-facts inventory rejects both a completed and an interrupted sidecar", () => {
	// Its operation directory allowlist was applied to every name before admission.
	const known = new Set([
		"intent.json",
		"intent.tmp",
		"receipt.json",
		"receipt.tmp",
		"payload.wav.part",
	])
	const accepts = (names: string[]) => names.every(n => known.has(n))
	const files = ["intent.json", "receipt.json"]
	expect(accepts(files)).toBe(true)
	for (const extra of [RECORDING_FACTS_FILE, RECORDING_FACTS_TEMP])
		expect(accepts([...files, extra])).toBe(false)
})
