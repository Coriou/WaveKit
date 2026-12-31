/**
 * Decoder Routes - Decoder management endpoints
 *
 * Requirements:
 * - 9.6: GET /api/decoders returns all decoder statuses
 * - 9.7: POST /api/decoders/:id/start starts the specified decoder
 * - 9.8: POST /api/decoders/:id/stop stops the specified decoder
 * - 9.9: PATCH /api/decoders/:id updates the decoder configuration
 * - 17.1: Decoder capabilities declaration (input type, exclusive requirement, preferred sample rates, output format)
 * - 20.1: Report health as "running" when producing output
 * - 20.2: Report health as "idle" when no output for configured timeout
 * - 20.3: Report health as "faulted" when crashed and exceeded restart limits
 */

import type { EfficiencyBudgetService } from "../../decoders/enablement/budget-settings.js"
import { CpuBudgetSchema } from "../../decoders/enablement/cpu-budget.js"
import type {
	FastifyInstance,
	FastifyPluginAsync,
	FastifyReply,
	FastifyRequest,
	FastifySchemaValidationError,
} from "fastify"
import { z } from "zod"
import type { DecoderManager } from "../../decoders/manager.js"
import type { DecoderRegistry } from "../../decoders/registry.js"
import type {
	DecoderEfficiencyDetail,
	DecoderEfficiencyView,
	EfficiencyBudgetConflict,
	DecoderInfo as ApiDecoderInfo,
	DecoderRatePreviewItem,
	DecoderTypeInfo,
	DecoderStatus as ApiDecoderStatus,
	DecoderSettingsUpdateResult,
} from "@wavekit/api-types"
import type { DecoderStatus as InternalDecoderStatus } from "../../decoders/types.js"
import {
	decoderRateAssessmentSchema,
	decoderRateRequirementsSchema,
} from "./decoder-rate-schemas.js"
import {
	efficiencyBudgetResolutionSchema,
	efficiencyBudgetSettingsSchema,
	decoderHealthValues,
	decoderStatusSchema,
} from "./decoder-status-schemas.js"
import {
	toApiDecoderCaps,
	toApiDecoderInfo,
	toApiDecoderStatus,
} from "../serializers/decoder-status.js"
import { decoderOptionDescriptors } from "../../decoders/options/index.js"
import { isPatchableOption } from "../../decoders/settings/patch-policy.js"
import { WaveKitError } from "../../utils/errors.js"
import type { DeniedAdmission } from "../../access/types.js"
import {
	DecoderSettingsError,
	type DecoderSettingsService,
} from "../../decoders/settings/contract.js"
import { safeErrorFields } from "../../decoders/safe-error-fields.js"
import { DECODER_SETTINGS_BODY_MAX_BYTES } from "@wavekit/api-types"
import {
	validationErrorBody,
	validationFieldsSchema,
	zodValidationBody,
	type ValidationField,
} from "../validation-errors.js"

/** Why the gate refuses an admission (no loss shed), by efficiency detail. */
const ADMISSION_REFUSAL: Readonly<Record<DecoderEfficiencyDetail, string>> = {
	budget: "the CPU budget is full",
	cpu: "the host CPU is over its guard",
	drops: "the source is dropping samples",
	"late-drops": "samples were dropped while it ran",
	unknown: "waiting for the source to settle",
}

/** Why a recorded start stays suspended, from its closed reason and efficiency codes. */
export function suspendedStartReason(status: InternalDecoderStatus): string {
	const reason = status.suspension?.reasonCode
	const efficiency = status.efficiency
	const retry = efficiency?.retryAt ? `; retries at ${efficiency.retryAt}` : ""
	// The start cleared a loss shed: say what the gate answered then.
	const cleared = status.efficiencyCleared
	if (cleared !== undefined)
		return cleared.blocked === null
			? "shed cleared: re-admitted on probation"
			: `shed cleared but blocked: ${ADMISSION_REFUSAL[cleared.blocked]}${retry}`
	if (reason === "efficiency-budget" || efficiency !== undefined) {
		const host = efficiency?.cause === "host"
		switch (efficiency?.detail) {
			case "budget":
				return `suspended: the CPU budget is full${retry}`
			case "cpu":
				return `suspended: the host CPU is over its guard${retry}`
			case "drops":
			case "late-drops":
				return host
					? `suspended: host busy: samples were dropped on several streams${retry}`
					: efficiency.detail === "drops" && efficiency.cause === undefined
						? `suspended: ${ADMISSION_REFUSAL.drops}${retry}`
						: `suspended: it dropped samples while it ran${retry}`
			default:
				return "suspended: waiting for the source to settle"
		}
	}
	switch (reason) {
		case "frequency-out-of-band":
		case "no-channel-selected":
			return "suspended until the tuned frequency is in its band"
		case "capture-too-narrow":
			return "suspended: the capture is too narrow for its band"
		case "tuner-scanning":
			return "suspended while the scanner holds the tuner"
		case "source-paused":
			return "suspended while the source is paused"
		case "decoder-unavailable":
			return "suspended: its program is not installed"
		case "channelizer-unavailable":
			return "suspended: it needs the channelizer"
		case "insufficient-sample-rate":
		case "unsupported-sample-rate":
		case "unsupported-frontend-rate":
		case "unsupported-decoder-input-rate":
			return "suspended until the source rate is usable"
		case "source-rate-unknown":
			return "suspended until the source rate and centre frequency are known"
		case undefined:
			return "suspended"
		default:
			return `suspended (${reason})`
	}
}

/**
 * Decoder capabilities schema for response (Requirement 17.1)
 */
const decoderCapsSchema = {
	type: "object",
	properties: {
		input: { type: "string", enum: ["audio_pcm", "iq", "external"] },
		wantsExclusiveSource: { type: "boolean" },
		preferredSampleRates: { type: "array", items: { type: "number" } },
		rateRequirements: decoderRateRequirementsSchema,
		output: { type: "string", enum: ["jsonl", "nmea", "beast", "text"] },
		integrationPattern: {
			type: "string",
			enum: ["pure_consumer", "network_producer", "external_sdr"],
		},
	},
	required: ["input", "output", "integrationPattern"],
} as const

/** WG6: documented option keys of a decoder type (GET /api/decoders/types). */
const decoderOptionDescriptorsSchema = {
	type: "array",
	items: {
		type: "object",
		properties: {
			key: { type: "string" },
			type: {
				type: "string",
				enum: [
					"string",
					"integer",
					"number",
					"boolean",
					"enum",
					"string-list",
					"number-list",
					"object",
				],
			},
			enumValues: { type: "array", items: { type: "string" } },
			min: { type: "number" },
			max: { type: "number" },
			unit: { type: "string" },
			default: { type: ["string", "number", "boolean", "null"] },
			secret: { type: "boolean" },
			patchable: { type: "boolean" },
			effect: { type: "string", enum: ["restart"] },
			description: { type: "string" },
		},
		required: ["key", "type", "default", "secret", "effect", "description"],
	},
} as const

/**
 * Extended decoder info schema including capabilities
 */
const decoderInfoSchema = {
	type: "object",
	properties: {
		...decoderStatusSchema.properties,
		caps: decoderCapsSchema,
	},
	required: [...decoderStatusSchema.required],
} as const

/**
 * Error response schema
 */
const errorResponseSchema = {
	type: "object",
	properties: {
		error: { type: "string" },
		code: { type: "string" },
		message: { type: "string" },
		fields: validationFieldsSchema,
	},
	required: ["error", "code", "message"],
} as const

/**
 * Success response schema for start/stop/restart
 */
const decoderActionResponseSchema = {
	type: "object",
	properties: {
		message: { type: "string" },
		decoder: decoderStatusSchema,
	},
	required: ["message", "decoder"],
} as const

/**
 * Optional POST /start body (band defaults spec §1.1). `pin` defaults to
 * true: an operator start is never band-suspended.
 */
/** PUT /api/decoders/efficiency/budget body. */
const BudgetBodySchema = z
	.object({
		cpuBudgetCores: CpuBudgetSchema.describe(
			'"auto" or a number of CPU cores (> 0, <= 64)',
		),
		expected: CpuBudgetSchema.describe(
			'"auto" or a number of CPU cores (> 0, <= 64): the budget the client last read',
		).optional(),
	})
	.strict()

/** What the settings PATCH body accepts (static text for its 400s). */
const SETTINGS_BODY_EXPECTED =
	"a JSON object with only enabled (boolean or null), options (object) and mode (string or null)"

/**
 * The settings PATCH keys whose value has the wrong type (schema names only). Empty when
 * the body is not an object or has an unknown key: the whole body is named then.
 */
function settingsShapeFields(body: unknown): ValidationField[] {
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return []
	if (Object.keys(body).some(key => !PATCH_BODY_KEYS.has(key))) return []
	const fields: ValidationField[] = []
	const enabled: unknown = Reflect.get(body, "enabled")
	if (
		Object.hasOwn(body, "enabled") &&
		enabled !== null &&
		typeof enabled !== "boolean"
	)
		fields.push({ field: "enabled", expected: "boolean or null" })
	const opts: unknown = Reflect.get(body, "options")
	if (
		Object.hasOwn(body, "options") &&
		(typeof opts !== "object" || opts === null || Array.isArray(opts))
	)
		fields.push({ field: "options", expected: "object of option values" })
	const mode: unknown = Reflect.get(body, "mode")
	if (Object.hasOwn(body, "mode") && mode !== null && typeof mode !== "string")
		fields.push({
			field: "mode",
			expected: 'one of "auto" | "always" | "off" or null',
		})
	return fields
}

/** Option keys that place a VFO-channel decoder; only `channelsHz` (absolute Hz) is runtime-patchable. */
const PLACEMENT_KEYS: ReadonlySet<string> = new Set(["channelHz", "offsetHz"])

/** The keys a decoder of `type` can change at runtime (the patch policy's own rule). */
function patchableKeys(type: string | undefined): string[] {
	if (type === undefined) return []
	return (decoderOptionDescriptors(type) ?? [])
		.map(d => d.key)
		.filter(key => isPatchableOption(type, key))
}

/**
 * What a refused key's field says: not changeable at runtime, and what is. A refused rate-plan
 * key that places the channel (channelHz, offsetHz) points at `channelsHz` where the type has it.
 */
function notPatchableExpected(type: string | undefined, key: string): string {
	const keys = patchableKeys(type)
	const alternative =
		PLACEMENT_KEYS.has(key) && keys.includes("channelsHz")
			? "; to move the channel of a decoder with useChannelizer: true in the config (or a catalogue decoder) set channelsHz (absolute channel centres in Hz) instead; otherwise change it in the config file"
			: ""
	return keys.length > 0
		? `not changeable at runtime (set it in the config file)${alternative}; runtime-changeable options of this decoder: ${keys.join(", ")}`
		: "not changeable at runtime (set it in the config file); GET /api/decoders/:id/settings marks the options that are"
}

/** `fields` for a settings 400: option issues by documented path, else the body. */
function settingsFields(
	error: DecoderSettingsError,
	type?: string,
): ValidationField[] {
	const fields = new Map<string, string>()
	for (const issue of error.issues ?? []) {
		// An unknown key's path is the client's key: name the options object instead.
		if (issue.code === "unknown-key")
			fields.set(
				"options",
				"only this decoder's documented option keys (GET /api/decoders/:id/settings lists them)",
			)
		// Body shape issues (path "" or the top-level "mode") come from the patch policy's
		// fixed texts; option issues sit below `options`.
		else if (issue.path === "") fields.set("body", SETTINGS_BODY_EXPECTED)
		else if (issue.path === "mode")
			fields.set("mode", 'one of "auto" | "always" | "off" or null')
		else
			fields.set(
				`options.${issue.path}`,
				"a value of the documented option type and bounds (GET /api/decoders/:id/settings)",
			)
	}
	// Refused keys are documented option names (the policy never lists an unknown key).
	if (error.code === "DECODER_OPTION_NOT_PATCHABLE")
		for (const key of error.keys ?? [])
			fields.set(`options.${key}`, notPatchableExpected(type, key))
	if (
		error.code === "DECODER_OPTION_NOT_PATCHABLE" &&
		(fields.size === 0 || (error.unknownKeys ?? 0) > 0)
	) {
		const keys = patchableKeys(type)
		fields.set(
			"options",
			keys.length > 0
				? `only options this decoder can change at runtime: ${keys.join(", ")}`
				: "only options this decoder can change at runtime (GET /api/decoders/:id/settings marks them)",
		)
	}
	if (fields.size === 0) fields.set("body", SETTINGS_BODY_EXPECTED)
	return [...fields].map(([field, expected]) => ({ field, expected }))
}

/** A settings error body; a 400 also names its fields. */
function settingsErrorBody(error: DecoderSettingsError, type?: string): object {
	const body = error.toBody()
	return error.statusCode === 400
		? { ...body, fields: settingsFields(error, type) }
		: body
}

/**
 * The patch names channels: a non-empty `channelsHz` array of positive Hz values, for a type
 * that documents the option. A revert (null), an empty list and a malformed value fall through
 * to the settings service, which validates them; a type without the option gets the normal
 * patch-policy answer.
 */
function setsChannelList(body: unknown, type: string | undefined): boolean {
	if (type === undefined) return false
	if (!(decoderOptionDescriptors(type) ?? []).some(d => d.key === "channelsHz"))
		return false
	if (typeof body !== "object" || body === null) return false
	const options: unknown = Reflect.get(body, "options")
	if (typeof options !== "object" || options === null) return false
	if (!Object.hasOwn(options, "channelsHz")) return false
	const channels: unknown = Reflect.get(options, "channelsHz")
	return (
		Array.isArray(channels) &&
		channels.length > 0 &&
		channels.every(
			(hz: unknown) => typeof hz === "number" && Number.isFinite(hz) && hz > 0,
		)
	)
}

const StartBodySchema = z
	.object({ pin: z.boolean().optional() })
	.strict()
	.nullish()

/**
 * Decoder config update schema for PATCH request
 */
const decoderConfigUpdateSchema = {
	type: "object",
	properties: {
		enabled: { type: "boolean" },
		options: { type: "object", additionalProperties: true },
	},
	additionalProperties: false,
} as const

/**
 * Options for the decoder routes plugin
 */
export interface DecoderRoutesOptions {
	efficiencyBudget?: EfficiencyBudgetService | undefined
	decoderManager: DecoderManager
	decoderRegistry?: DecoderRegistry | undefined
	/**
	 * WG8: live decoder settings. The settings GET and the working PATCH mount only when BOTH
	 * `settings` and `authorizeSettings` are given (protected mode); either alone is legacy.
	 */
	settings?: DecoderSettingsService | undefined
	/** WG8: mutation admission for the PATCH, run before any lookup or body parse. */
	authorizeSettings?:
		| ((request: FastifyRequest) => DeniedAdmission | undefined)
		| undefined
}

/** WG8 req 2.2: `W/"n"`, `"n"` or bare `n` (station rules plus the weak form). */
const IF_MATCH = /^(?:(?:W\/)?"(\d{1,19})"|(\d{1,19}))$/
const PATCH_BODY_KEYS = new Set(["enabled", "options", "mode"])

/** What the PATCH answer reads of a decoder's status; every field may be absent. */
type RestartAnswerStatus = Pick<
	InternalDecoderStatus,
	| "running"
	| "health"
	| "restartInFlight"
	| "nextRestartAt"
	| "suspended"
	| "efficiency"
	| "mode"
>

/**
 * How a decoder that is not running picks up saved options. `supervised`: an automatic
 * restart is scheduled or under way. `startable`: stopped, and a start call runs it now.
 * `later`: something else holds it back (disabled, mode off, suspended, efficiency-gated, or
 * its status unknown), so no call is named.
 */
function stoppedApplies(
	status: Partial<RestartAnswerStatus> | undefined,
	enabled: boolean,
): "supervised" | "startable" | "later" {
	if (status === undefined) return "later"
	if (
		status.health === "restarting" ||
		status.restartInFlight === true ||
		status.nextRestartAt !== undefined
	)
		return "supervised"
	if (
		!enabled ||
		status.mode === "off" ||
		status.suspended === true ||
		status.efficiency !== undefined
	)
		return "later"
	return "startable"
}

/**
 * A settings PATCH says what it needs: options wait for the decoder's next start, so a running
 * decoder needs `restartCall`; a stopped one applies them when it starts. `enabled` is autostart
 * at boot and `mode` applies at once: neither needs a restart. `id` is a configured decoder id
 * (the route found it), never request data.
 */
function withRestartAnswer(
	id: string,
	result: DecoderSettingsUpdateResult,
	status: Partial<RestartAnswerStatus> | undefined,
): DecoderSettingsUpdateResult {
	const running = status?.running === true
	const restartOptions = result.changed.filter(
		key => key !== "enabled" && key !== "mode",
	)
	const restartRequired = result.pendingRestart && running
	const restartCall = restartRequired
		? `POST /api/decoders/${id}/restart`
		: null
	const keys = restartOptions.length > 0 ? restartOptions.join(", ") : null
	const stopped = stoppedApplies(status, result.settings.enabled.value)
	const message = restartRequired
		? `Saved; the running decoder still uses its old options${keys !== null ? ` (${keys} changed)` : ""}. ${restartCall} applies them`
		: !result.pendingRestart
			? "Saved; nothing waits for a restart"
			: stopped === "supervised"
				? "Saved; the decoder is restarting under supervision and applies them at its next restart"
				: stopped === "startable"
					? `Saved; the decoder is stopped and applies them when it next starts (POST /api/decoders/${id}/start)`
					: "Saved; the decoder is not running and applies them at its next start"
	return {
		...result,
		restartRequired,
		restartOptions,
		restartCall,
		message,
	}
}

function sendJson(reply: FastifyReply, status: number, body: unknown) {
	return reply
		.status(status)
		.header("Cache-Control", "no-store")
		.type("application/json")
		.send(JSON.stringify(body))
}

function sendSettingsDenial(reply: FastifyReply, denied: DeniedAdmission) {
	for (const [name, value] of Object.entries(denied.headers))
		reply.header(name, value)
	return reply
		.status(denied.status)
		.type("application/json")
		.send(JSON.stringify({ code: denied.code }))
}

const settingsError = (
	code: "DECODER_OPTIONS_INVALID" | "DECODER_SETTINGS_LIMIT",
	message: string,
) => new DecoderSettingsError(code, message)

const SETTINGS_UPDATE_FAILED = {
	error: "Internal Server Error",
	code: "DECODER_SETTINGS_UPDATE_FAILED",
	message: "Decoder settings update failed",
} as const

/** Body shape of the protected PATCH: enabled boolean|null, options object, nothing else. */
/** Protected PATCH body: the handler validates strictly, nothing here may coerce. */
const acceptUnvalidated = (): boolean => true

/**
 * Protected PATCH params, matching the default Ajv answer for the documented
 * schema (`id` a string of length >= 1) without a per-route Ajv instance.
 */
const validateIdParam: ((data: unknown) => boolean) & {
	errors?: FastifySchemaValidationError[] | null
} = (data: unknown) => {
	const id = (data as { id?: unknown } | null)?.id
	if (typeof id === "string" && id.length >= 1) {
		validateIdParam.errors = null
		return true
	}
	validateIdParam.errors = [
		typeof id === "string"
			? {
					keyword: "minLength",
					instancePath: "/id",
					schemaPath: "#/properties/id/minLength",
					params: { limit: 1 },
					message: "must NOT have fewer than 1 characters",
				}
			: {
					keyword: "required",
					instancePath: "",
					schemaPath: "#/required",
					params: { missingProperty: "id" },
					message: "must have required property 'id'",
				},
	]
	return false
}

function isSettingsPatchShape(body: unknown): boolean {
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return false
	for (const key of Object.keys(body))
		if (!PATCH_BODY_KEYS.has(key)) return false
	const enabled: unknown = Reflect.get(body, "enabled")
	if (
		Object.hasOwn(body, "enabled") &&
		enabled !== null &&
		typeof enabled !== "boolean"
	)
		return false
	const mode: unknown = Reflect.get(body, "mode")
	if (Object.hasOwn(body, "mode") && mode !== null && typeof mode !== "string")
		return false
	const opts: unknown = Reflect.get(body, "options")
	if (
		Object.hasOwn(body, "options") &&
		(typeof opts !== "object" || opts === null || Array.isArray(opts))
	)
		return false
	return true
}

/** Parsed If-Match: undefined when absent, null when malformed or not a safe integer. */
function parseIfMatch(
	header: string | string[] | undefined,
): number | null | undefined {
	if (header === undefined) return undefined
	if (typeof header !== "string") return null
	const m = IF_MATCH.exec(header.trim())
	const digits = m?.[1] ?? m?.[2]
	if (digits === undefined) return null
	const value = Number(digits)
	return Number.isSafeInteger(value) ? value : null
}

/**
 * Response types
 */
export interface DecoderActionResponse {
	message: string
	decoder: ApiDecoderStatus
}

export interface ErrorResponse {
	error: string
	code: string
	message: string
	/** Validation 400s: the failing fields and what each accepts. */
	fields?: ValidationField[]
}

/** 409 body for mutating routes on a scanner probe (spec § 6.5); null otherwise. */
export function scannerOwnedConflict(
	manager: Pick<DecoderManager, "getStatus">,
	id: string,
): ErrorResponse | null {
	if (manager.getStatus(id)?.owner !== "scanner") return null
	return {
		error: "Conflict",
		code: "DECODER_OWNED_BY_SCANNER",
		message: `Decoder '${id}' is a scanner probe; the scanner owns its lifecycle`,
	}
}

/** 409 body when a start is refused because a scanner sweep holds the source. */
function sourceHeldConflict(err: unknown): ErrorResponse | null {
	if (!(err instanceof WaveKitError) || err.code !== "SOURCE_HELD_BY_SCANNER")
		return null
	return { error: "Conflict", code: err.code, message: err.message }
}

export interface DecoderConfigUpdate {
	enabled?: boolean
	options?: Record<string, unknown>
}

/**
 * Extended decoder info including capabilities (shared with `decoder:status`).
 */
export type DecoderInfo = ApiDecoderInfo

/**
 * Decoder routes plugin for Fastify.
 * Registers /api/decoders endpoints for decoder management.
 */
export const decoderRoutes: FastifyPluginAsync<DecoderRoutesOptions> = async (
	fastify: FastifyInstance,
	options: DecoderRoutesOptions,
) => {
	const { decoderManager, decoderRegistry, authorizeSettings } = options
	const budget = options.efficiencyBudget
	if (budget) {
		fastify.get(
			"/api/decoders/efficiency/budget",
			{ schema: { response: { 200: efficiencyBudgetSettingsSchema } } },
			async (_request, reply) => {
				return reply.header("Cache-Control", "no-store").send(budget.view())
			},
		)
		if (authorizeSettings)
			fastify.route({
				method: "PUT",
				url: "/api/decoders/efficiency/budget",
				schema: { response: { 200: efficiencyBudgetSettingsSchema } },
				onRequest: (request, reply, done) => {
					const denied = authorizeSettings(request)
					if (denied) {
						void sendSettingsDenial(reply, denied)
						return
					}
					done()
				},
				handler: async (request, reply) => {
					const parsed = BudgetBodySchema.safeParse(request.body)
					if (!parsed.success)
						return sendJson(
							reply,
							400,
							zodValidationBody(parsed.error, BudgetBodySchema, {
								error: "BadRequest",
								code: "EFFICIENCY_BUDGET_INVALID",
							}),
						)
					const { cpuBudgetCores, expected } = parsed.data
					try {
						if (expected === undefined)
							return sendJson(reply, 200, await budget.update(cpuBudgetCores))
						const result = await budget.updateIf(expected, cpuBudgetCores)
						if (result.ok) return sendJson(reply, 200, result.settings)
						const conflict: EfficiencyBudgetConflict = {
							code: "EFFICIENCY_BUDGET_CONFLICT",
							current: result.current,
						}
						return sendJson(reply, 409, conflict)
					} catch {
						return sendJson(reply, 503, {
							code: "EFFICIENCY_BUDGET_STORE_UNAVAILABLE",
						})
					}
				},
			})
	}

	fastify.get<{
		Params: { id: string }
		Querystring: { lines?: number }
	}>(
		"/api/decoders/:id/log",
		{
			schema: {
				tags: ["decoders"],
				description:
					"Raw decoder stdout/stderr output; lines are capped at 4096 characters and may contain sensitive decoder output.",
				querystring: {
					type: "object",
					properties: {
						lines: { type: "integer", minimum: 1, maximum: 500, default: 200 },
					},
					additionalProperties: false,
				},
			},
		},
		async (request, reply) => {
			const decoder = decoderManager.getDecoder(request.params.id)
			if (!decoder)
				return reply.status(404).send({
					error: "NotFound",
					code: "DECODER_NOT_FOUND",
					message: `Decoder with id '${request.params.id}' not found`,
				})
			return {
				decoderId: decoder.id,
				lines: decoder.getLog?.(request.query.lines ?? 200) ?? [],
			}
		},
	)

	const enrichWithCaps = (status: InternalDecoderStatus): DecoderInfo =>
		toApiDecoderInfo(status, decoderRegistry)

	/**
	 * GET /api/decoders - List all decoders
	 * Requirement 9.6: Returns all decoder statuses
	 * Requirements 20.1, 20.2, 20.3: Includes health status
	 */
	fastify.get<{ Reply: DecoderInfo[] }>(
		"/api/decoders",
		{
			schema: {
				tags: ["decoders"],
				summary: "List all decoders",
				description:
					"Returns all configured decoders with their status, health, and capabilities",
				response: {
					200: {
						type: "array",
						items: decoderInfoSchema,
					},
				},
			},
		},
		async () => {
			const statuses = decoderManager.getAllStatus()
			return statuses.map(enrichWithCaps)
		},
	)

	const efficiencyPlacementSchema = {
		type: "object",
		required: [
			"decoderId",
			"sourceId",
			"channelHz",
			"reach",
			"costCores",
			"probation",
		],
		properties: {
			decoderId: { type: "string" },
			sourceId: { type: "string" },
			channelHz: { type: ["number", "null"] },
			reach: { type: "string", enum: ["channel", "raw", "centre"] },
			costCores: { type: "number" },
			probation: { type: "boolean" },
			detail: {
				type: "string",
				enum: ["budget", "cpu", "drops", "unknown", "late-drops", "configured"],
			},
			retryAt: { type: ["string", "null"] },
			// L1 is excusing this untuned placement's own loss while the host is busy (no late stop).
			hostExcusedLoss: {
				type: "object",
				required: ["cause", "since", "windows"],
				additionalProperties: false,
				properties: {
					cause: { type: "string", enum: ["host-busy"] },
					since: { type: "string" },
					windows: { type: "integer", minimum: 1, maximum: 3 },
				},
			},
		},
	} as const
	fastify.get<{ Reply: DecoderEfficiencyView }>(
		"/api/decoders/efficiency",
		{
			schema: {
				tags: ["decoders"],
				response: {
					200: {
						type: "object",
						required: ["budgetCores", "cpuGuardPercent", "sources"],
						properties: {
							budgetCores: { type: "number" },
							budget: efficiencyBudgetResolutionSchema,
							cpuGuardPercent: { type: "number" },
							sources: {
								type: "array",
								items: {
									type: "object",
									required: [
										"sourceId",
										"coresInUse",
										"cpu",
										"drops",
										"dropBytesPerSecond",
										"admitted",
										"blocked",
									],
									properties: {
										sourceId: { type: "string" },
										coresInUse: { type: "number" },
										cpu: {
											type: "object",
											required: ["percent", "limit"],
											properties: {
												percent: { type: ["number", "null"] },
												limit: { type: "number" },
											},
										},
										drops: {
											type: "string",
											enum: ["ok", "dropping", "clearing", "unknown"],
										},
										dropBytesPerSecond: { type: ["number", "null"] },
										attribution: {
											type: "string",
											enum: ["none", "link", "host", "consumer", "unknown"],
										},
										lateDrops: {
											type: "object",
											required: [
												"condemningWindows",
												"windows",
												"cooldownUntil",
												"sheddable",
												"held",
											],
											properties: {
												condemningWindows: { type: "integer", minimum: 0 },
												windows: { type: "integer", minimum: 0 },
												cooldownUntil: { type: ["string", "null"] },
												sheddable: { type: "integer", minimum: 0 },
												held: {
													type: ["string", "null"],
													enum: ["nothing-sheddable", "link-or-unknown", null],
												},
											},
										},
										admitted: {
											type: "array",
											items: efficiencyPlacementSchema,
										},
										blocked: {
											type: "array",
											items: efficiencyPlacementSchema,
										},
									},
								},
							},
						},
					},
				},
			},
		},
		async () => decoderManager.efficiencyView(),
	)

	/**
	 * GET /api/decoders/rate-preview - Rate plans if a source ran at a rate.
	 * Pure: no tuner write, no caps change (rate model B3).
	 */
	fastify.get<{
		Querystring: { sourceId: string; sampleRateHz: number }
		Reply: DecoderRatePreviewItem[] | ErrorResponse
	}>(
		"/api/decoders/rate-preview",
		{
			schema: {
				tags: ["decoders"],
				summary: "Preview decoder rate plans",
				description:
					"Returns each decoder's rate assessment for the source as if it ran at sampleRateHz, without changing anything",
				querystring: {
					type: "object",
					properties: {
						sourceId: { type: "string", minLength: 1 },
						sampleRateHz: { type: "integer", exclusiveMinimum: 0 },
					},
					required: ["sourceId", "sampleRateHz"],
					additionalProperties: false,
				},
				response: {
					200: {
						type: "array",
						items: {
							type: "object",
							properties: {
								decoderId: { type: "string" },
								assessment: decoderRateAssessmentSchema,
							},
							required: ["decoderId", "assessment"],
						},
					},
					400: errorResponseSchema,
					404: errorResponseSchema,
				},
			},
		},
		async (request, reply) => {
			const { sourceId, sampleRateHz } = request.query
			const preview = decoderManager.previewRates(sourceId, sampleRateHz)
			if (preview.ok) return preview.items
			if (preview.reason === "source-not-found")
				return reply.status(404).send({
					error: "NotFound",
					code: "SOURCE_NOT_FOUND",
					message: `Source with id '${sourceId}' not found`,
				})
			return reply.status(400).send(
				validationErrorBody("query", [
					{
						field: "sampleRateHz",
						expected:
							"integer, sample rate in Hz an RTL-SDR supports (225001-300000 or 900001-3200000)",
					},
				]),
			)
		},
	)

	/**
	 * GET /api/decoders/:id - Get decoder status
	 * Requirement 9.6: Returns decoder status by ID
	 * Requirements 20.1, 20.2, 20.3: Includes health status
	 */
	fastify.get<{
		Params: { id: string }
		Reply: DecoderInfo | ErrorResponse
	}>(
		"/api/decoders/:id",
		{
			schema: {
				tags: ["decoders"],
				summary: "Get decoder status",
				description:
					"Returns the status, health, and capabilities of a specific decoder",
				params: {
					type: "object",
					properties: {
						id: { type: "string", minLength: 1 },
					},
					required: ["id"],
				},
				response: {
					200: decoderInfoSchema,
					404: errorResponseSchema,
				},
			},
		},
		async (request, reply) => {
			const { id } = request.params

			const status = decoderManager.getStatus(id)
			if (!status) {
				return reply.status(404).send({
					error: "NotFound",
					code: "DECODER_NOT_FOUND",
					message: `Decoder with id '${id}' not found`,
				})
			}

			return enrichWithCaps(status)
		},
	)

	/**
	 * POST /api/decoders/:id/start - Start decoder
	 * Requirement 9.7: Starts the specified decoder
	 */
	fastify.post<{
		Params: { id: string }
		Body: unknown
		Reply: DecoderActionResponse | ErrorResponse
	}>(
		"/api/decoders/:id/start",
		{
			schema: {
				tags: ["decoders"],
				summary: "Start decoder",
				description:
					"Starts the specified decoder. Optional body { pin?: boolean } (default true): a pinned (operator) decoder is never band-suspended; on a running decoder a body changes the start mode.",
				params: {
					type: "object",
					properties: {
						id: { type: "string", minLength: 1 },
					},
					required: ["id"],
				},
				response: {
					200: decoderActionResponseSchema,
					400: errorResponseSchema,
					404: errorResponseSchema,
					409: errorResponseSchema,
					500: errorResponseSchema,
				},
			},
		},
		async (request, reply) => {
			const { id } = request.params

			// Check if decoder exists
			const decoder = decoderManager.getDecoder(id)
			if (!decoder) {
				return reply.status(404).send({
					error: "NotFound",
					code: "DECODER_NOT_FOUND",
					message: `Decoder with id '${id}' not found`,
				})
			}
			const owned = scannerOwnedConflict(decoderManager, id)
			if (owned) return reply.status(409).send(owned)

			const body = StartBodySchema.safeParse(request.body)
			if (!body.success) {
				return reply.status(400).send(
					zodValidationBody(body.error, StartBodySchema, {
						error: "BadRequest",
						code: "INVALID_START_REQUEST",
					}),
				)
			}
			const startMode = (body.data?.pin ?? true) ? "operator" : "auto"

			// A bare start on a running decoder is a conflict; a body is an
			// explicit start-mode change (pin / return to auto).
			const currentStatus = decoder.getStatus()
			if (currentStatus.running) {
				if (body.data === undefined || body.data === null) {
					return reply.status(409).send({
						error: "Conflict",
						code: "DECODER_ALREADY_RUNNING",
						message: `Decoder '${id}' is already running`,
					})
				}
				decoderManager.setStartMode(id, startMode)
				const status = decoderManager.getStatus(id)
				if (!status) {
					return reply.status(500).send({
						error: "InternalServerError",
						code: "DECODER_STATUS_ERROR",
						message:
							"Decoder start mode was set but status could not be retrieved",
					})
				}
				return {
					message: `Decoder '${id}' is running; start mode set to '${startMode}'`,
					decoder: toApiDecoderStatus(status),
				}
			}

			try {
				await decoderManager.startDecoder(id, {
					startMode,
					refuseIfHeld: true,
					clearEfficiencyShed: true,
				})

				const status = decoderManager.getStatus(id)
				if (!status) {
					return reply.status(500).send({
						error: "InternalServerError",
						code: "DECODER_STATUS_ERROR",
						message: "Decoder was started but status could not be retrieved",
					})
				}

				return {
					message: status.suspended
						? `Decoder '${id}' start recorded; ${suspendedStartReason(status)}`
						: `Decoder '${id}' started successfully`,
					decoder: toApiDecoderStatus(status),
				}
			} catch (err) {
				const held = sourceHeldConflict(err)
				if (held) return reply.status(409).send(held)
				const error = err as Error
				return reply.status(500).send({
					error: "InternalServerError",
					code: "DECODER_START_ERROR",
					message: error.message,
				})
			}
		},
	)

	/**
	 * POST /api/decoders/:id/stop - Stop decoder
	 * Requirement 9.8: Stops the specified decoder
	 */
	fastify.post<{
		Params: { id: string }
		Reply: DecoderActionResponse | ErrorResponse
	}>(
		"/api/decoders/:id/stop",
		{
			schema: {
				tags: ["decoders"],
				summary: "Stop decoder",
				description: "Stops the specified decoder",
				params: {
					type: "object",
					properties: {
						id: { type: "string", minLength: 1 },
					},
					required: ["id"],
				},
				response: {
					200: decoderActionResponseSchema,
					404: errorResponseSchema,
					409: errorResponseSchema,
					500: errorResponseSchema,
				},
			},
		},
		async (request, reply) => {
			const { id } = request.params

			// Check if decoder exists
			const decoder = decoderManager.getDecoder(id)
			if (!decoder) {
				return reply.status(404).send({
					error: "NotFound",
					code: "DECODER_NOT_FOUND",
					message: `Decoder with id '${id}' not found`,
				})
			}
			const owned = scannerOwnedConflict(decoderManager, id)
			if (owned) return reply.status(409).send(owned)

			// Check if already stopped; a suspended decoder (or one waiting in
			// restart backoff) is not running but can still be stopped.
			const currentStatus = decoder.getStatus()
			if (
				!currentStatus.running &&
				!decoderManager.getStatus(id)?.desiredRunning
			) {
				return reply.status(409).send({
					error: "Conflict",
					code: "DECODER_NOT_RUNNING",
					message: `Decoder '${id}' is not running`,
				})
			}

			try {
				await decoderManager.stopDecoder(id)

				const status = decoderManager.getStatus(id)
				if (!status) {
					return reply.status(500).send({
						error: "InternalServerError",
						code: "DECODER_STATUS_ERROR",
						message: "Decoder was stopped but status could not be retrieved",
					})
				}

				return {
					message: `Decoder '${id}' stopped successfully`,
					decoder: toApiDecoderStatus(status),
				}
			} catch (err) {
				const error = err as Error
				return reply.status(500).send({
					error: "InternalServerError",
					code: "DECODER_STOP_ERROR",
					message: error.message,
				})
			}
		},
	)

	/**
	 * POST /api/decoders/:id/restart - Restart decoder
	 * Requirement 9.8: Restarts the specified decoder
	 */
	fastify.post<{
		Params: { id: string }
		Reply: DecoderActionResponse | ErrorResponse
	}>(
		"/api/decoders/:id/restart",
		{
			schema: {
				tags: ["decoders"],
				summary: "Restart decoder",
				description: "Restarts the specified decoder",
				params: {
					type: "object",
					properties: {
						id: { type: "string", minLength: 1 },
					},
					required: ["id"],
				},
				response: {
					200: decoderActionResponseSchema,
					404: errorResponseSchema,
					409: errorResponseSchema,
					500: errorResponseSchema,
				},
			},
		},
		async (request, reply) => {
			const { id } = request.params

			// Check if decoder exists
			const decoder = decoderManager.getDecoder(id)
			if (!decoder) {
				return reply.status(404).send({
					error: "NotFound",
					code: "DECODER_NOT_FOUND",
					message: `Decoder with id '${id}' not found`,
				})
			}
			const owned = scannerOwnedConflict(decoderManager, id)
			if (owned) return reply.status(409).send(owned)

			try {
				await decoderManager.restartDecoder(id, { refuseIfHeld: true })

				const status = decoderManager.getStatus(id)
				if (!status) {
					return reply.status(500).send({
						error: "InternalServerError",
						code: "DECODER_STATUS_ERROR",
						message: "Decoder was restarted but status could not be retrieved",
					})
				}

				return {
					message: status.suspended
						? `Decoder '${id}' restart recorded; ${suspendedStartReason(status)}`
						: `Decoder '${id}' restarted successfully`,
					decoder: toApiDecoderStatus(status),
				}
			} catch (err) {
				const held = sourceHeldConflict(err)
				if (held) return reply.status(409).send(held)
				const error = err as Error
				return reply.status(500).send({
					error: "InternalServerError",
					code: "DECODER_RESTART_ERROR",
					message: error.message,
				})
			}
		},
	)

	const { settings } = options
	if (settings && authorizeSettings) {
		/** WG8 req 2.7: GET /api/decoders/:id/settings (root admission only). */
		fastify.get<{ Params: { id: string } }>(
			"/api/decoders/:id/settings",
			{
				schema: {
					tags: ["decoders"],
					summary: "Get decoder settings",
					description:
						"Effective settings of a configured decoder with their sources and the store revision",
					params: {
						type: "object",
						properties: { id: { type: "string", minLength: 1 } },
						required: ["id"],
					},
				},
			},
			async (request, reply) => {
				const { id } = request.params
				const notFound = {
					error: "NotFound",
					code: "DECODER_NOT_FOUND",
					message: `Decoder with id '${id}' not found`,
				}
				if (!decoderManager.getDecoder(id))
					return sendJson(reply, 404, notFound)
				const owned = scannerOwnedConflict(decoderManager, id)
				if (owned) return sendJson(reply, 409, owned)
				const view = settings.view(id)
				if (!view) return sendJson(reply, 404, notFound)
				return sendJson(reply, 200, view)
			},
		)

		/** WG8 req 2.2-2.6: PATCH /api/decoders/:id (protected), applied at the next start. */
		fastify.route<{ Params: { id: string }; Body: unknown }>({
			method: "PATCH",
			url: "/api/decoders/:id",
			bodyLimit: DECODER_SETTINGS_BODY_MAX_BYTES,
			schema: {
				tags: ["decoders"],
				summary: "Update decoder settings",
				description:
					"JSON merge patch of the decoder override ({ enabled?: boolean | null, options?: object, mode?: string | null }); enabled and options apply when the decoder next starts; mode applies immediately",
				params: {
					type: "object",
					properties: { id: { type: "string", minLength: 1 } },
					required: ["id"],
				},
				// Documentation only: see validatorCompiler below.
				body: {
					type: "object",
					properties: {
						enabled: { type: ["boolean", "null"] },
						options: { type: "object", additionalProperties: true },
						mode: {
							type: ["string", "null"],
							enum: ["auto", "always", "off", null],
						},
					},
					additionalProperties: false,
				},
			},
			// The default validator would coerce ("true" -> true) and drop unknown
			// keys; the handler's strict shape check is the only body gate. An
			// empty id param fails validation and maps to a fixed 400.
			validatorCompiler: ({ httpPart }) =>
				httpPart === "params" ? validateIdParam : acceptUnvalidated,
			// onRequest runs before body parsing: a denial precedes any lookup or parser error.
			onRequest: (request, reply, done) => {
				const denied = authorizeSettings(request)
				if (denied) {
					void sendSettingsDenial(reply, denied)
					return
				}
				done()
			},
			errorHandler: (error, request, reply) => {
				const code = (error as { code?: unknown }).code
				if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
					const err = settingsError(
						"DECODER_SETTINGS_LIMIT",
						"Body is too large",
					)
					void sendJson(reply, err.statusCode, settingsErrorBody(err))
					return
				}
				// Params validation (empty id): a fixed 400, no echo.
				if (code === "FST_ERR_VALIDATION") {
					const err = settingsError(
						"DECODER_OPTIONS_INVALID",
						"Decoder id is required",
					)
					void sendJson(reply, err.statusCode, {
						...err.toBody(),
						fields: [
							{ field: "id", expected: "a decoder id, at least 1 character" },
						],
					})
					return
				}
				// Fastify's own parser answers (415, invalid JSON) are kept as on other routes.
				if (typeof code === "string" && code.startsWith("FST_ERR_CTP_")) {
					void reply.send(error)
					return
				}
				request.log.error(
					{ err: safeErrorFields(error) },
					"decoder settings update failed",
				)
				void sendJson(reply, 500, SETTINGS_UPDATE_FAILED)
			},
			handler: async (request, reply) => {
				const { id } = request.params
				if (!decoderManager.getDecoder(id))
					return sendJson(reply, 404, {
						error: "NotFound",
						code: "DECODER_NOT_FOUND",
						message: `Decoder with id '${id}' not found`,
					})
				const owned = scannerOwnedConflict(decoderManager, id)
				if (owned) return sendJson(reply, 409, owned)
				const ifMatch = parseIfMatch(request.headers["if-match"])
				if (ifMatch === null) {
					const err = settingsError(
						"DECODER_OPTIONS_INVALID",
						"If-Match must be a revision",
					)
					return sendJson(reply, err.statusCode, {
						...err.toBody(),
						fields: [
							{
								field: "If-Match",
								expected:
									'a settings revision, a non-negative integer (quoted "7" or bare 7)',
							},
						],
					})
				}
				const body: unknown = request.body
				if (!isSettingsPatchShape(body)) {
					const err = settingsError(
						"DECODER_OPTIONS_INVALID",
						`Body must be ${SETTINGS_BODY_EXPECTED}`,
					)
					const fields = settingsShapeFields(body)
					return sendJson(
						reply,
						err.statusCode,
						fields.length > 0
							? { ...err.toBody(), fields }
							: settingsErrorBody(err),
					)
				}
				const type = settings.view(id)?.type
				// A channel list on a decoder without channel placements would be stored and the
				// decoder would keep decoding the capture centre: refuse it and name the supported
				// ways. A stale If-Match is answered first (412, as the settings service would), so
				// the client re-reads before fixing anything else; the service checks the revision
				// again under its write lock.
				const refusal = setsChannelList(body, type)
					? decoderManager.channelListRefusal(id)
					: null
				if (
					refusal &&
					ifMatch !== undefined &&
					ifMatch !== settings.revision()
				) {
					const err = new DecoderSettingsError(
						"DECODER_SETTINGS_REVISION_MISMATCH",
						"Decoder settings revision does not match",
					)
					return sendJson(reply, err.statusCode, settingsErrorBody(err, type))
				}
				if (refusal) {
					const err = new DecoderSettingsError(
						"DECODER_OPTION_NOT_PATCHABLE",
						`channelsHz cannot be set at runtime here: ${refusal}`,
						{ keys: ["channelsHz"], unknownKeys: 0 },
					)
					return sendJson(reply, err.statusCode, {
						...err.toBody(),
						fields: [
							{
								field: "options.channelsHz",
								expected: `${refusal}; to decode a channel list set useChannelizer: true with channelsHz on this decoder in the YAML config, or use the activity slots`,
							},
						],
					})
				}
				try {
					const result = await settings.update(
						id,
						body,
						ifMatch === undefined ? undefined : { ifMatch },
					)
					return sendJson(
						reply,
						200,
						withRestartAnswer(id, result, decoderManager.getStatus(id)),
					)
				} catch (error) {
					if (error instanceof DecoderSettingsError)
						return sendJson(
							reply,
							error.statusCode,
							settingsErrorBody(error, type),
						)
					request.log.error(
						{ err: safeErrorFields(error) },
						"decoder settings update failed",
					)
					return sendJson(reply, 500, SETTINGS_UPDATE_FAILED)
				}
			},
		})
	} else {
		/**
		 * PATCH /api/decoders/:id - Update decoder configuration
		 * Requirement 9.9: Updates the decoder configuration
		 */
		fastify.patch<{
			Params: { id: string }
			Body: DecoderConfigUpdate
			Reply: DecoderActionResponse | ErrorResponse
		}>(
			"/api/decoders/:id",
			{
				schema: {
					tags: ["decoders"],
					summary: "Update decoder configuration",
					description: "Updates the configuration of a specific decoder",
					params: {
						type: "object",
						properties: {
							id: { type: "string", minLength: 1 },
						},
						required: ["id"],
					},
					body: decoderConfigUpdateSchema,
					response: {
						501: errorResponseSchema,
						404: errorResponseSchema,
						400: errorResponseSchema,
					},
				},
			},
			async (request, reply) => {
				const { id } = request.params
				const updates = request.body

				// Check if decoder exists
				const decoder = decoderManager.getDecoder(id)
				if (!decoder) {
					return reply.status(404).send({
						error: "NotFound",
						code: "DECODER_NOT_FOUND",
						message: `Decoder with id '${id}' not found`,
					})
				}

				// Validate that at least one field is being updated
				if (updates.enabled === undefined && updates.options === undefined) {
					return reply.status(400).send({
						error: "BadRequest",
						code: "NO_UPDATE_FIELDS",
						message: "At least one field (enabled or options) must be provided",
						fields: [
							{
								field: "enabled",
								expected: "boolean (send enabled or options)",
							},
							{
								field: "options",
								expected: "object (send enabled or options)",
							},
						],
					})
				}

				return reply.status(501).send({
					error: "NotImplemented",
					code: "DECODER_CONFIG_UPDATE_UNSUPPORTED",
					message:
						"Runtime decoder configuration updates are not implemented. Edit the YAML configuration and restart WaveKit; use the start/stop endpoints for lifecycle control.",
				})
			},
		)
	}

	/**
	 * GET /api/decoders/types - List available decoder types
	 * Requirement 17.1: Returns all registered decoder types with their capabilities
	 */
	fastify.get<{
		Reply: Array<DecoderTypeInfo> | ErrorResponse
	}>(
		"/api/decoders/types",
		{
			schema: {
				tags: ["decoders"],
				summary: "List available decoder types",
				description:
					"Returns all registered decoder types with their capabilities and integration patterns",
				response: {
					200: {
						type: "array",
						items: {
							type: "object",
							properties: {
								type: { type: "string" },
								caps: decoderCapsSchema,
								options: decoderOptionDescriptorsSchema,
							},
							required: ["type", "caps"],
						},
					},
					501: errorResponseSchema,
				},
			},
		},
		async (_request, reply) => {
			if (!decoderRegistry) {
				return reply.status(501).send({
					error: "NotImplemented",
					code: "REGISTRY_NOT_AVAILABLE",
					message: "Decoder registry is not available",
				})
			}

			const types = decoderRegistry.getRegisteredTypes()
			return types.map(type => {
				const options = decoderOptionDescriptors(type)
				return {
					type,
					caps: toApiDecoderCaps(decoderRegistry.getCaps(type)!),
					...(options ? { options } : {}),
				}
			})
		},
	)

	/**
	 * GET /api/decoders/health - Get health status of all decoders
	 * Requirements 20.1, 20.2, 20.3: Returns health status for all decoders
	 */
	fastify.get<{
		Reply: Array<{ id: string; health: string }>
	}>(
		"/api/decoders/health",
		{
			schema: {
				tags: ["decoders"],
				summary: "Get health status of all decoders",
				description:
					"Returns the health status (running, idle, faulted) for all configured decoders",
				response: {
					200: {
						type: "array",
						items: {
							type: "object",
							properties: {
								id: { type: "string" },
								health: {
									type: "string",
									enum: decoderHealthValues,
								},
							},
							required: ["id", "health"],
						},
					},
				},
			},
		},
		async () => {
			const healthMap = decoderManager.getAllHealth()
			return Array.from(healthMap.entries()).map(([id, health]) => ({
				id,
				health,
			}))
		},
	)
}

export default decoderRoutes
