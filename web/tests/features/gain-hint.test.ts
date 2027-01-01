import { describe, expect, it } from "vitest"
import type { TunerState } from "@wavekit/api-types"

import { Store } from "../../src/data/index.ts"
import type { DataLayer } from "../../src/data/index.ts"
import { tunerStateSchema } from "../../src/data/receiver-api.ts"
import {
	adviceEnded,
	gainFigures,
	GainHintStore,
	gainTooHigh,
	isPutAside,
	lowerGain,
} from "../../src/features/receiver/gain-hint.ts"
import { mockGainTooHigh } from "../../mock/receiver.ts"
import { buildMockServer } from "../../mock/server.ts"

const SINCE = "2027-01-01T01:00:00.000Z"
const high = (since = SINCE) => ({ ...mockGainTooHigh(), since })
const none = { state: "none" } as const

async function mockTuner(gainAdvice = false): Promise<TunerState> {
	const server = await buildMockServer({ port: 0, gainAdvice })
	await server.app.ready()
	const res = await server.app.inject({ url: "/api/tuner/rtl-0" })
	await server.close()
	return tunerStateSchema.parse(res.json()) as TunerState
}

const base = await mockTuner()
const raised: TunerState = { ...base, gainAdvice: high() }

class Memory {
	readonly values = new Map<string, string>()
	getItem = (k: string) => this.values.get(k) ?? null
	setItem = (k: string, v: string) => void this.values.set(k, v)
}

function setup(first: TunerState, storage = new Memory()) {
	const tuner = new Store({ bySource: { [first.sourceId]: first } })
	const data = {
		tuner,
		bandplan: new Store({ view: null }),
	} as unknown as Pick<DataLayer, "tuner" | "bandplan">
	const store = new GainHintStore(data, storage)
	return {
		store,
		storage,
		put: (t: TunerState) => tuner.set({ bySource: { [t.sourceId]: t } }),
	}
}

describe("the gain advice on the page", () => {
	it("is nothing on a core that reports none, and survives the answer to a write", async () => {
		expect(base.gainAdvice).toBeUndefined()
		expect(gainTooHigh(base)).toBeNull()
		expect(gainTooHigh({ ...base, gainAdvice: none })).toBeNull()
		expect(gainTooHigh(await mockTuner(true))).toMatchObject({
			state: "too-high",
			lowRailPercent: 2.4,
		})
	})

	it("drops malformed advice without losing the tuner state", () => {
		const parsed = tunerStateSchema.parse({
			...base,
			gainAdvice: { state: "too-high" },
		})
		expect(parsed.gainAdvice).toBeUndefined()
		expect(parsed.gain).toBe(base.gain)
	})

	it("says nothing about a gain the tuner sets itself", () => {
		expect(gainTooHigh({ ...raised, gainMode: "agc" })).toBeNull()
	})

	it("offers the next lower step, and none under the lowest", () => {
		const steps = {
			valuesTenthsDb: [0, 9, 14, 27],
			source: "table",
			tuner: "R820T",
			reason: null,
		} as const
		expect(lowerGain(steps, 27)).toBe(14)
		expect(lowerGain(steps, 20)).toBe(14)
		expect(lowerGain(steps, 0)).toBeNull()
	})

	it("keeps the evidence to four lines in words", () => {
		expect(gainFigures(high()).map(f => f.value)).toEqual([
			"2.4 %",
			"2.1 %",
			"18.6 %",
			"4 min",
		])
	})
})

describe("when the advice ended", () => {
	const cleared = { ...raised, gainAdvice: none }
	it("on relief or a new gain", () => {
		expect(adviceEnded(raised, cleared)).toBe(true)
		expect(
			adviceEnded(raised, {
				...cleared,
				gain: 280,
				commandCount: raised.commandCount + 1,
			}),
		).toBe(true)
	})
	it("not on a retune, a new rate or another write, which only start the core over", () => {
		const wrote = { ...cleared, commandCount: raised.commandCount + 1 }
		expect(adviceEnded(raised, wrote)).toBe(false)
		expect(adviceEnded(raised, { ...wrote, frequency: 145_000_000 })).toBe(
			false,
		)
		expect(adviceEnded(raised, { ...wrote, sampleRate: 1_024_000 })).toBe(false)
	})
})

describe("put aside", () => {
	it("stays away for that band only, across retunes and reloads", () => {
		const { store, storage, put } = setup(raised)
		store.putAside(raised)
		expect(isPutAside(store.get(), raised)).toBe(true)
		const away: TunerState = {
			...raised,
			frequency: raised.frequency + 50_000_000,
			commandCount: raised.commandCount + 1,
			gainAdvice: none,
		}
		put(away)
		put({ ...away, gainAdvice: high("2027-01-01T01:10:00.000Z") })
		expect(isPutAside(store.get(), away)).toBe(false)
		// back in the band: the core observed from scratch, the same overload was never gone
		const back: TunerState = {
			...raised,
			commandCount: raised.commandCount + 2,
			gainAdvice: none,
		}
		put(back)
		expect(isPutAside(store.get(), back)).toBe(true)
		const reloaded = setup(raised, storage)
		expect(isPutAside(reloaded.store.get(), raised)).toBe(true)
	})

	it("returns once the advice has ended and come back", () => {
		const { store, storage, put } = setup(raised)
		store.putAside(raised)
		put({ ...raised, gainAdvice: none })
		const again = {
			...raised,
			gainAdvice: high("2027-01-01T02:00:00.000Z"),
		}
		put(again)
		expect(isPutAside(store.get(), again)).toBe(false)
		expect(storage.getItem("wavekit.web.gainHintAside")).toBe("[]")
	})

	it("returns when it ended and came back while the page was closed", () => {
		const { store, storage } = setup(raised)
		store.putAside(raised)
		const later = {
			...raised,
			gainAdvice: high("2027-01-01T05:00:00.000Z"),
		}
		expect(isPutAside(setup(later, storage).store.get(), later)).toBe(false)
	})

	it("ignores stored text it cannot read, and a full storage", () => {
		const storage = new Memory()
		storage.setItem("wavekit.web.gainHintAside", "{nope")
		storage.setItem = () => {
			throw new Error("full")
		}
		const { store } = setup(raised, storage)
		expect(store.get()).toEqual([])
		store.putAside(raised)
		expect(isPutAside(store.get(), raised)).toBe(true)
	})
})
