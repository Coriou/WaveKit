/**
 * The voice-proof refusal codes: the core's list (the recorder's re-export) is the API's
 * VOICE_PROOF_REFUSALS, every code of the type union is listed exactly once, and every reason the
 * store names is one of them.
 */
import { describe, expect, it } from "vitest"
import {
	VOICE_PROOF_REFUSALS as API_REFUSALS,
	type VoiceProofRefusal as ApiRefusal,
} from "@wavekit/api-types"
import {
	VOICE_PROOF_REFUSALS,
	type VoiceProofCounts,
	type VoiceProofRefusal,
} from "../../../../src/core/scanner/channel/wideband-analog-recorder.js"
import type { VoiceProofStoreRefusal } from "../../../../src/core/scanner/store/discovery-store.js"

/** One entry per member of the union: a missing or extra key fails the type check. */
const EVERY: Record<ApiRefusal, true> = {
	artefact: true,
	noise: true,
	"not-speech": true,
	short: true,
	"off-raster": true,
	intermod: true,
	mirror: true,
	error: true,
	restoring: true,
	deleted: true,
	"no-observation": true,
	"epoch-changed": true,
	"not-analog": true,
	digital: true,
	encrypted: true,
	"not-allowed": true,
	"tuning-unknown": true,
	"dc-centred": true,
	flagged: true,
	"sticky-flag": true,
	"anchor-hold": true,
	"anchor-reach": true,
	"no-jobs": true,
	gate: true,
	invalid: true,
	"dc-pedestal": true,
	"local-contrast": true,
	"overload-floor": true,
	edge: true,
	"store-full": true,
	"store-refused": true,
}

/** The store's named reasons (VoiceProofStoreRefusal), each a member of the union. */
const STORE: Record<VoiceProofStoreRefusal, true> = {
	restoring: true,
	"sticky-flag": true,
	"anchor-hold": true,
	"no-jobs": true,
	gate: true,
	"anchor-reach": true,
	invalid: true,
	"dc-pedestal": true,
	"local-contrast": true,
	"overload-floor": true,
	edge: true,
	"store-full": true,
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const coreIsApi: Same<VoiceProofRefusal, ApiRefusal> = true
const countsKeys: Same<
	keyof VoiceProofCounts["voiceProofRefused"],
	ApiRefusal
> = true

describe("voice-proof refusal codes", () => {
	it("the core list is the API list", () => {
		expect(VOICE_PROOF_REFUSALS).toBe(API_REFUSALS)
		expect(coreIsApi).toBe(true)
		expect(countsKeys).toBe(true)
	})

	it("the list holds every member of the union exactly once", () => {
		expect(new Set(VOICE_PROOF_REFUSALS).size).toBe(VOICE_PROOF_REFUSALS.length)
		expect([...VOICE_PROOF_REFUSALS].sort()).toEqual(Object.keys(EVERY).sort())
	})

	it("every store reason is a listed code", () => {
		const listed = new Set<string>(VOICE_PROOF_REFUSALS)
		for (const code of Object.keys(STORE)) expect(listed.has(code)).toBe(true)
	})
})
