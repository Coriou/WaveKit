import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import type {
	EfficiencyBudgetSettings,
	EfficiencyBudgetValue,
	EfficiencyBudgetResolution,
} from "@wavekit/api-types"
import { atomicWrite } from "../../core/scanner/store/atomic-write.js"
import { WaveKitError } from "../../utils/errors.js"
import { createComponentLogger } from "../../utils/logger.js"
import type { Logger } from "../../utils/logger.js"
import { CpuBudgetSchema, hostCpuBudget } from "./cpu-budget.js"

/** The capacity the automatic budget is sized from; own CPU is judged against it. */
export { hostCpuCapacity, resolveCpuCapacity } from "./cpu-budget.js"

// 2^8 bytes accommodates the version and single budget field plus whitespace.
// Read one byte past this limit to distinguish an exact-sized file from overflow.
export const BUDGET_SETTINGS_MAX_BYTES = 256
export const BUDGET_SETTINGS_FILE = "decoder-efficiency.json"
const FILE_VERSION = 1
const FileSchema = z
	.object({
		version: z.literal(FILE_VERSION),
		cpuBudgetCores: CpuBudgetSchema,
	})
	.strict()

export interface EfficiencyBudgetService {
	cores(): number
	view(): EfficiencyBudgetSettings
	update(value: EfficiencyBudgetValue): Promise<EfficiencyBudgetSettings>
	/**
	 * Saves `value` only while the stored budget still equals `expected`. Updates run one at a
	 * time, so no other update lands between the comparison and the write.
	 */
	updateIf(
		expected: EfficiencyBudgetValue,
		value: EfficiencyBudgetValue,
	): Promise<EfficiencyBudgetUpdate>
}

/** A conditional update whose `expected` no longer matched leaves the budget as `current`. */
export type EfficiencyBudgetUpdate =
	| { ok: true; settings: EfficiencyBudgetSettings }
	| { ok: false; current: EfficiencyBudgetSettings }

export async function readBudgetSettings(file: string): Promise<unknown> {
	const handle = await open(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	)
	try {
		if (!(await handle.stat()).isFile()) return undefined
		const buffer = Buffer.alloc(BUDGET_SETTINGS_MAX_BYTES + 1)
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
		if (bytesRead > BUDGET_SETTINGS_MAX_BYTES) return undefined
		return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as unknown
	} finally {
		await handle.close()
	}
}

/** Same atomic tmp + fsync + rename writer used by runtime scanner state. */
export async function openEfficiencyBudget(options: {
	stateDir: string
	log?: Logger
	configured?: EfficiencyBudgetValue
	resolve?: (value: EfficiencyBudgetValue) => EfficiencyBudgetResolution
	read?: (file: string) => Promise<unknown>
	write?: typeof atomicWrite
	onChanged?: (settings: EfficiencyBudgetSettings) => void
}): Promise<EfficiencyBudgetService> {
	const file = join(options.stateDir, BUDGET_SETTINGS_FILE)
	const log = options.log
		? createComponentLogger(options.log, "EfficiencyBudget")
		: undefined
	let source: EfficiencyBudgetSettings["source"] =
		options.configured === undefined ? "default" : "config"
	const resolve = options.resolve ?? hostCpuBudget
	let value = CpuBudgetSchema.parse(options.configured ?? "auto")
	try {
		const stored = FileSchema.safeParse(
			await (options.read ?? readBudgetSettings)(file),
		)
		if (stored.success) {
			value = stored.data.cpuBudgetCores
			source = "saved"
		}
	} catch {
		// Missing or malformed state falls back to the validated startup policy.
	}
	let settings: EfficiencyBudgetSettings = {
		source,
		cpuBudgetCores: value,
		resolved: resolve(value),
	}
	if (source === "saved")
		log?.info(
			{ cpuBudgetCores: value },
			"Saved decoder CPU budget overrides startup configuration",
		)
	let tail: Promise<unknown> = Promise.resolve()
	const enqueue = (
		next: EfficiencyBudgetValue,
		expected: EfficiencyBudgetValue | undefined,
	): Promise<EfficiencyBudgetUpdate> => {
		const parsed = CpuBudgetSchema.safeParse(next)
		if (!parsed.success)
			return Promise.reject(
				new WaveKitError("Invalid CPU budget", "EFFICIENCY_BUDGET_INVALID"),
			)
		const work = tail.then(async (): Promise<EfficiencyBudgetUpdate> => {
			if (expected !== undefined && settings.cpuBudgetCores !== expected)
				return { ok: false, current: structuredClone(settings) }
			const resolved = resolve(parsed.data)
			try {
				await (options.write ?? atomicWrite)(
					file,
					`${JSON.stringify({ version: FILE_VERSION, cpuBudgetCores: parsed.data })}\n`,
				)
			} catch {
				throw new WaveKitError(
					"Could not persist CPU budget",
					"EFFICIENCY_BUDGET_STORE_UNAVAILABLE",
				)
			}
			settings = { source: "saved", cpuBudgetCores: parsed.data, resolved }
			// Persistence and live publication succeeded; a notification failure must
			// not misreport the committed update as a store failure.
			try {
				options.onChanged?.(structuredClone(settings))
			} catch {
				log?.warn("CPU budget change notification failed")
			}
			return { ok: true, settings: structuredClone(settings) }
		})
		tail = work.catch(() => undefined)
		return work
	}
	return {
		cores: () => settings.resolved.cores,
		view: () => structuredClone(settings),
		// without `expected` the update always applies
		update: next =>
			enqueue(next, undefined).then(r => (r.ok ? r.settings : r.current)),
		updateIf: (expected, next) => enqueue(next, expected),
	}
}
