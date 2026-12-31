/**
 * The scanner hears an analog admission's eviction (B3) as it hears retention's deletions: the
 * recordings catalogue gets `recordings-removed` with the folder ids, and ownership of recordings
 * listed elsewhere is pruned. Admission eviction reads the operator's keep live through the
 * evidence store (M-2), not only the last retention pass's keep set. Synthetic ids only.
 */
import { once } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DiscoveryStore } from "../../../../src/core/scanner/store/discovery-store.js"
import { makeObs } from "../../../mocks/scanner/observations.js"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

interface AnalogContext {
	evicted?: (artifacts: readonly string[]) => void
	discoveryKept?: (discoveryId: string) => boolean
}
interface Internals {
	evidence: { analog: { context: AnalogContext } | null }
	store: DiscoveryStore
}

function discover(store: DiscoveryStore, centreHz: number) {
	return store.ingest(
		makeObs({
			id: `obs-${centreHz}`,
			sourceId: "rtl",
			centreHz,
			startedAt: 1000,
			gate: "passed",
		}),
	).discoveryId!
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("an analog admission's eviction reaches the scanner like retention's deletions", () => {
	it("emits recordings-removed with the evicted files' folder ids and prunes held recordings", async () => {
		const h = serviceHarness({
			patch: st => void (st.passive.enabled = false),
		})
		const svc = h.service as unknown as Internals
		const context = svc.evidence.analog?.context
		expect(context?.evicted).toBeTypeOf("function")
		const prune = vi.spyOn(svc.store, "pruneHeldRecordings")
		const removed: string[][] = []
		h.service.on("recordings-removed", (ids: string[]) => removed.push(ids))
		const announced = once(h.service, "recordings-removed")
		context!.evicted!([
			"recordings/analog/d_evict1/analog-11111111-1111-4111-8111-111111111111.wav",
			"recordings/analog/d_evict2/analog-22222222-2222-4222-8222-222222222222.wav",
		])
		await announced
		expect(removed).toEqual([["d_evict1", "d_evict2"]])
		expect(prune).toHaveBeenCalledTimes(1)
	})

	it("admission eviction's live keep is the discovery's operator keep now", async () => {
		const h = serviceHarness({
			patch: st => void (st.passive.enabled = false),
		})
		const svc = h.service as unknown as Internals
		const kept = svc.evidence.analog?.context.discoveryKept
		expect(kept).toBeTypeOf("function")
		const id = discover(svc.store, 446_000_000)
		expect(kept!(id)).toBe(false)
		svc.store.setOperator(id, { keep: true })
		expect(kept!(id)).toBe(true)
		svc.store.setOperator(id, { keep: false })
		expect(kept!(id)).toBe(false)
		expect(kept!("d_missing")).toBe(false)
	})

	it("an alias folder of a kept survivor is kept (the live keep resolves the alias owner)", async () => {
		const h = serviceHarness({
			patch: st => void (st.passive.enabled = false),
		})
		const svc = h.service as unknown as Internals
		const kept = svc.evidence.analog?.context.discoveryKept
		expect(kept).toBeTypeOf("function")
		const survivor = discover(svc.store, 446_000_000)
		const other = discover(svc.store, 446_100_000)
		svc.store.setOperator(survivor, { keep: true })
		svc.store.setOperator(other, { keep: false })
		const owners = new Map([
			["d_merged", survivor],
			["d_mergedPlain", other],
		])
		vi.spyOn(svc.store, "aliasOwner").mockImplementation(id => owners.get(id))
		expect(kept!("d_merged")).toBe(true)
		expect(kept!(survivor)).toBe(true)
		expect(kept!("d_mergedPlain")).toBe(false)
		expect(kept!("d_unknownAlias")).toBe(false)
		svc.store.setOperator(survivor, { keep: false })
		expect(kept!("d_merged")).toBe(false)
	})
})
