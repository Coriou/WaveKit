/**
 * The analog trial refusal codes and their status counters: the core's reasons are the API's
 * ANALOG_TRIAL_REFUSALS, every code of the union is listed once, and status().analogTrials
 * carries the lifetime totals per closed reason and each gate-lost track once at its close.
 */
import { readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import {
	ANALOG_TRIAL_REFUSALS,
	type AnalogTrialRefusal,
} from "@wavekit/api-types"
import type { IqCaptureRefusal } from "../../../../src/core/scanner/iq-capture-contract.js"
import type { TrackSnapshot } from "../../../../src/core/spectrum/types.js"
import { trackOf } from "../../../mocks/scanner/identify-fakes.js"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

/** One entry per member of the union: a missing or extra key fails the type check. */
const EVERY: Record<AnalogTrialRefusal, true> = {
	edge: true,
	"deferred-full": true,
	"capture-disabled": true,
	"capture-unavailable": true,
	"capture-not-protected": true,
	"capture-rate-limited": true,
	"capture-busy": true,
	"capture-full": true,
	"capture-epoch-changed": true,
	"capture-invalid": true,
	"capture-preroll-expired": true,
	"capture-gone": true,
	"deferred-ttl": true,
	"observation-ended": true,
	lockout: true,
	"gate-pending": true,
	"gate-below": true,
	"not-allowed": true,
	"no-discovery": true,
	"spur-image": true,
	"out-of-window": true,
	"runner-unavailable": true,
	attempted: true,
	"discovery-owned": true,
	capacity: true,
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
/** The capture store's refusals, prefixed as the core reports them, are all listed codes. */
const captureListed: Same<
	Extract<AnalogTrialRefusal, `capture-${IqCaptureRefusal}`>,
	`capture-${IqCaptureRefusal}`
> = true

const SERVICE = new URL(
	"../../../../src/core/scanner/scanner-service.ts",
	import.meta.url,
)

/** Capture codes the core also names as literals (not only from the store's refusal). */
const LITERAL = new Set<string>([
	"capture-unavailable",
	"capture-preroll-expired",
	"capture-gone",
])

type TrackEvent =
	| { kind: "track-open" | "track-update"; track: TrackSnapshot }
	| { kind: "track-close"; track: TrackSnapshot; endReason: "quiet" }

interface Internal {
	onTrack(sourceId: string, ev: TrackEvent, synthetic?: boolean): void
}

describe("analog trial refusal codes", () => {
	it("the list holds every member of the union exactly once", () => {
		expect(captureListed).toBe(true)
		expect(new Set(ANALOG_TRIAL_REFUSALS).size).toBe(
			ANALOG_TRIAL_REFUSALS.length,
		)
		expect([...ANALOG_TRIAL_REFUSALS].sort()).toEqual(Object.keys(EVERY).sort())
	})

	it("every listed code is one the core can give", () => {
		const source = readFileSync(SERVICE, "utf8")
		for (const code of ANALOG_TRIAL_REFUSALS) {
			// gate-<gate> and capture-<store refusal> are built from their closed unions.
			const built =
				code.startsWith("gate-") ||
				(code.startsWith("capture-") && !LITERAL.has(code))
			if (!built) expect(source, code).toContain(`"${code}"`)
		}
	})
})

describe("status().analogTrials", () => {
	it("totals refusals per closed reason and counts a gate-lost track once at its close", async () => {
		const h = serviceHarness({ patch: s => void (s.passive.enabled = false) })
		try {
			await h.service.start()
			await h.service.createJob({
				sourceId: "rtl",
				mode: "in-window",
				ranges: [{ startHz: 446_000_000, endHz: 446_200_000 }],
			})
			const internal = h.service as unknown as Internal
			expect(h.service.status().analogTrials).toEqual({
				refused: {},
				gateNeverPassedTracks: 0,
			})
			const lost = trackOf({ trackId: "t_lost", gate: "pending" })
			internal.onTrack("rtl", { kind: "track-open", track: lost })
			internal.onTrack("rtl", { kind: "track-update", track: lost })
			internal.onTrack("rtl", {
				kind: "track-close",
				track: { ...lost, gate: "below" },
				endReason: "quiet",
			})
			const after = h.service.status().analogTrials
			expect(after?.gateNeverPassedTracks).toBe(1)
			expect(after?.refused["gate-pending"]).toBe(2)
			expect(after?.refused["gate-below"]).toBe(1)
			for (const key of Object.keys(after?.refused ?? {}))
				expect(ANALOG_TRIAL_REFUSALS as readonly string[]).toContain(key)

			// A track that passed the gate never counts as gate-lost at its close.
			const passed = trackOf({ trackId: "t_passed", gate: "passed" })
			internal.onTrack("rtl", { kind: "track-open", track: passed })
			internal.onTrack("rtl", {
				kind: "track-close",
				track: passed,
				endReason: "quiet",
			})
			// A repeated close of a closed track is ignored.
			internal.onTrack("rtl", {
				kind: "track-close",
				track: passed,
				endReason: "quiet",
			})
			expect(h.service.status().analogTrials?.gateNeverPassedTracks).toBe(1)
		} finally {
			await h.service.stop()
			await rm(h.dir, { recursive: true, force: true })
		}
	})
})
