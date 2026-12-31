/** Zod schema of the persisted per-source engine state (spec § 8 `engine/<sourceId>.json`). */
import { ENGINE_STATE_VERSION } from "../state-versions.js"
import { z } from "zod"
import type { Assert, EngineState, SchemaMatches } from "./types.js"

export const EngineStateSchema = z.object({
	version: z.literal(ENGINE_STATE_VERSION),
	absoluteFloors: z.array(z.object({ key: z.string(), dbfs: z.number() })),
	spurs: z.array(
		z.object({
			key: z.string(),
			basebandBin: z.number().int(),
			widthBins: z.number().int().positive(),
			kind: z.enum(["baseband", "rf"]),
			rfHz: z.number().optional(),
			verified: z.boolean().optional(), // absent in older files: unverified
		}),
	),
	kByRange: z.array(
		z.object({ startHz: z.number(), endHz: z.number(), k: z.number() }),
	),
	provisionalSpurs: z
		.array(
			z.object({
				key: z.string(),
				basebandBin: z.number().int().nonnegative(),
				widthBins: z.number().int().positive(),
				comb: z.boolean(),
				verified: z.boolean().optional(), // absent in older files: unverified
			}),
		)
		.optional(), // Task 7a; absent in files written before it
})
export type EngineStateCheck = Assert<
	SchemaMatches<EngineState, typeof EngineStateSchema>
>
