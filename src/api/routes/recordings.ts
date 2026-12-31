/**
 * WG8 recordings inventory routes (protected mode only; Main mounts them). The list is
 * authorized per request; the file download leases first, exactly as the scanner download.
 * Bodies and logs carry fixed text: never an id, a path or a file name.
 */
import type { Readable } from "node:stream"
import type {
	FastifyInstance,
	FastifyReply,
	FastifyRequest,
	FastifySchema,
} from "fastify"
import {
	RECORDING_DSD_KEY,
	RECORDING_INVENTORY_ID,
	RECORDINGS_FILE_ROUTE,
	RECORDING_DELETE_ROUTE,
	RECORDING_ERROR_STATUS,
	RECORDING_INVENTORY_KINDS,
	RECORDING_KEEP_ROUTE,
	RECORDINGS_CURSOR_MAX_LENGTH,
	RECORDINGS_PAGE_LIMIT_DEFAULT,
	RECORDINGS_PAGE_LIMIT_MAX,
	RECORDINGS_NEAR_MAX_TOLERANCE_HZ,
	RECORDINGS_QUERY_TEXT_MAX,
	RECORDINGS_ROUTE,
} from "@wavekit/api-types"
import type {
	ResolvedBandPlanView,
	SavedFrequency,
	RecordingInventoryErrorBody,
	RecordingInventoryErrorCode,
	RecordingKeepErrorBody,
	RecordingKeepErrorCode,
} from "@wavekit/api-types"
import { RecordingKeepError } from "../../core/recordings/contract.js"
import type { RecordingKeepService } from "../../core/recordings/contract.js"
import type { FastifyAccessController } from "../../access/fastify-adapter.js"
import type { DeniedAdmission } from "../../access/types.js"
import {
	RECORDINGS_ID_MAX_LENGTH,
	RecordingInventoryError,
} from "../../core/recordings/inventory.js"
import type {
	RecordingFileHandle,
	RecordingInventory,
} from "../../core/recordings/inventory.js"
import { safeErrorFields } from "../../decoders/safe-error-fields.js"
import { frequencyName } from "../../core/recordings/frequency-groups.js"
import { parseInventoryQuery } from "../../core/recordings/cursor.js"
import {
	validationFieldsSchema,
	type ValidationField,
} from "../validation-errors.js"

export interface RecordingRoutesOptions {
	inventory: RecordingInventory
	savedFrequencies?: () => readonly Pick<
		SavedFrequency,
		"name" | "frequencyHz"
	>[]
	bandPlan?: () => ResolvedBandPlanView | undefined
	authorize: (request: FastifyRequest) => DeniedAdmission | undefined
	access: Pick<FastifyAccessController, "leaseDownload">
	/** WG9: Keep and delete routes are registered only when both of these are present. */
	keeps?: RecordingKeepService
	authorizeMutation?: (request: FastifyRequest) => DeniedAdmission | undefined
}

type FailedCode = "RECORDING_KEEP_FAILED" | "RECORDING_DELETE_FAILED"
type MutationErrorCode =
	| Exclude<RecordingKeepErrorCode, FailedCode>
	| "RECORDING_NOT_FOUND"
const MUTATION_MESSAGES: Record<MutationErrorCode, string> = {
	RECORDING_NOT_FOUND: "Recording not found",
	RECORDING_KEPT: "Recording is kept; unkeep it first",
	RECORDING_BUSY: "Recording is busy; try again",
	RECORDING_KEEP_LIMIT: "Keep limit reached",
	RECORDING_DELETE_UNSUPPORTED: "This recording cannot be deleted",
	RECORDING_KEEPS_UNAVAILABLE: "Keeping recordings is unavailable",
}
const MUTATION_ERRORS: Record<number, string> = {
	404: "Not Found",
	409: "Conflict",
	503: "Service Unavailable",
}
type MutationOp = "keep" | "unkeep" | "remove"
/**
 * 500 bodies, fixed text per operation: `RECORDING_KEEP_FAILED` (Keep and unkeep) and
 * `RECORDING_DELETE_FAILED` (delete), both in the WG9 contract (amendment).
 */
const FAILED_BODIES: Record<
	MutationOp,
	RecordingKeepErrorBody & { code: FailedCode }
> = {
	keep: {
		error: "Internal Server Error",
		code: "RECORDING_KEEP_FAILED",
		message: "Recording could not be kept",
	},
	unkeep: {
		error: "Internal Server Error",
		code: "RECORDING_KEEP_FAILED",
		message: "Recording could not be unkept",
	},
	remove: {
		error: "Internal Server Error",
		code: "RECORDING_DELETE_FAILED",
		message: "Recording could not be deleted",
	},
}
const FAILED_LOGS: Record<MutationOp, string> = {
	keep: "Recording keep failed",
	unkeep: "Recording unkeep failed",
	remove: "Recording delete failed",
}
const TOO_LARGE_BODY = {
	error: "Payload Too Large",
	code: "FST_ERR_CTP_BODY_TOO_LARGE",
	message: "Request body is too large",
}
const MUTATION_BODY_LIMIT = 1024

const SAFE_BASENAME = /^[A-Za-z0-9_.-]+$/

const MESSAGES: Record<RecordingInventoryErrorCode, string> = {
	RECORDINGS_QUERY_INVALID: "The recordings query is invalid",
	RECORDING_NOT_FOUND: "Recording not found",
	RECORDINGS_UNAVAILABLE: "Recordings are unavailable",
}
const ERRORS: Record<RecordingInventoryErrorCode, string> = {
	RECORDINGS_QUERY_INVALID: "Bad Request",
	RECORDING_NOT_FOUND: "Not Found",
	RECORDINGS_UNAVAILABLE: "Service Unavailable",
}

/** What each recordings list parameter accepts (static text for the 400). */
const QUERY_EXPECTED: Readonly<Record<string, string>> = Object.freeze({
	groupBy: '"frequency", one value, not with groupHz',
	groupHz: 'integer Hz (0 to 1e12) or "unknown", one value, not with groupBy',
	sort: "date, frequency or duration for recordings, latest, count or frequency for groups",
	limit: `integer (1 to ${RECORDINGS_PAGE_LIMIT_MAX}), one value`,
	cursor: "the nextCursor string of the previous page, one value",
	kind: `one of ${RECORDING_INVENTORY_KINDS.map(k => JSON.stringify(k)).join(" | ")}, one value`,
	decoderId: "string, 1 to 128 characters, one value",
	kept: '"true" or "false", one value',
	copies: '"true" or "false", one value',
	discoveryId: "a discovery id (d_ and up to 62 letters or digits), one value",
	talkgroup: "decimal digits (1 to 12), one value",
	source: "decimal digits (1 to 12), one value",
	minHz: "integer Hz (0 to 1e12), one value",
	maxHz: "integer Hz (0 to 1e12), one value",
	channelHz: "integer Hz (0 to 1e12), one value, not with nearHz",
	nearHz: "integer Hz (0 to 1e12), one value, not with channelHz",
	toleranceHz: `integer Hz (0 to ${RECORDINGS_NEAR_MAX_TOLERANCE_HZ}), one value, with nearHz`,
	since: "ISO-8601 date and time with a zone, one value",
	until: "ISO-8601 date and time with a zone, one value",
	q: `text, 1 to ${RECORDINGS_QUERY_TEXT_MAX} characters, one value`,
})

/**
 * Which list parameters failed: each known one is re-checked alone, so the 400 names only
 * schema names. An unknown parameter is named as "query" (its key is the client's).
 */
function queryFields(query: unknown): ValidationField[] {
	const raw =
		typeof query === "object" && query !== null && !Array.isArray(query)
			? (query as Record<string, unknown>)
			: {}
	const fields: ValidationField[] = []
	if (Object.keys(raw).some(key => !Object.hasOwn(QUERY_EXPECTED, key)))
		fields.push({
			field: "query",
			expected: `only the parameters ${Object.keys(QUERY_EXPECTED).join(", ")}`,
		})
	for (const [key, expected] of Object.entries(QUERY_EXPECTED))
		if (
			Object.hasOwn(raw, key) &&
			parseInventoryQuery({
				...((key === "sort" || key === "cursor") &&
				raw["groupBy"] === "frequency"
					? { groupBy: "frequency" }
					: {}),
				...(key === "cursor" ? { sort: raw["sort"] } : {}),
				[key]: raw[key],
			}) === null
		)
			fields.push({ field: key, expected })
	return fields.length > 0
		? fields
		: [{ field: "query", expected: "valid recordings list parameters" }]
}

const LIST_SCHEMA: FastifySchema = {
	summary: "List recordings",
	tags: ["recordings"],
	querystring: {
		type: "object",
		properties: {
			groupBy: { type: "string", enum: ["frequency"] },
			groupHz: { type: "string", pattern: "^(unknown|[0-9]{1,13})$" },
			sort: {
				type: "string",
				enum: ["date", "frequency", "duration", "latest", "count"],
			},
			limit: {
				type: "integer",
				minimum: 1,
				maximum: RECORDINGS_PAGE_LIMIT_MAX,
				default: RECORDINGS_PAGE_LIMIT_DEFAULT,
			},
			cursor: { type: "string", maxLength: RECORDINGS_CURSOR_MAX_LENGTH },
			kind: { type: "string", enum: [...RECORDING_INVENTORY_KINDS] },
			decoderId: { type: "string", minLength: 1, maxLength: 128 },
			kept: { type: "string", enum: ["true", "false"] },
			copies: { type: "string", enum: ["true", "false"] },
			discoveryId: { type: "string", pattern: "^d_[0-9A-Za-z]{1,62}$" },
			talkgroup: { type: "string", pattern: "^[0-9]{1,12}$" },
			source: { type: "string", pattern: "^[0-9]{1,12}$" },
			minHz: { type: "integer", minimum: 0 },
			maxHz: { type: "integer", minimum: 0 },
			channelHz: { type: "integer", minimum: 0 },
			nearHz: { type: "integer", minimum: 0 },
			toleranceHz: {
				type: "integer",
				minimum: 0,
				maximum: RECORDINGS_NEAR_MAX_TOLERANCE_HZ,
			},
			since: { type: "string", format: "date-time" },
			until: { type: "string", format: "date-time" },
			q: {
				type: "string",
				minLength: 1,
				maxLength: RECORDINGS_QUERY_TEXT_MAX,
			},
		},
		additionalProperties: false,
	},
	response: {
		400: {
			type: "object",
			properties: {
				error: { type: "string" },
				code: { type: "string" },
				message: { type: "string" },
				fields: validationFieldsSchema,
			},
			required: ["error", "code", "message"],
		},
	},
}

function sendError(
	reply: FastifyReply,
	status: number,
	code: RecordingInventoryErrorCode,
	fields?: ValidationField[],
): FastifyReply {
	const body: RecordingInventoryErrorBody & { fields?: ValidationField[] } = {
		error: ERRORS[code],
		code,
		message: MESSAGES[code],
		...(fields !== undefined ? { fields } : {}),
	}
	return reply.code(status).header("Cache-Control", "no-store").send(body)
}

function sendDenial(reply: FastifyReply, denied: DeniedAdmission) {
	for (const [name, value] of Object.entries(denied.headers))
		reply.header(name, value)
	return reply
		.status(denied.status)
		.type("application/json")
		.send(JSON.stringify({ code: denied.code }))
}

export async function recordingRoutes(
	fastify: FastifyInstance,
	options: RecordingRoutesOptions,
): Promise<void> {
	const { inventory, authorize, access, keeps, authorizeMutation } = options

	if (keeps && authorizeMutation) {
		const svc = keeps
		const authorizeM = authorizeMutation
		// An encapsulated child: its hooks and its body parser apply to these three routes only.
		await fastify.register(async child => {
			// Authorize, then the id check, then the size check: all before any body is read, so a
			// denial wins over a malformed or oversized body.
			child.addHook(
				"onRequest",
				async (request: FastifyRequest, reply: FastifyReply) => {
					const denied = authorizeM(request)
					if (denied) return sendDenial(reply, denied)
					const id = (request.params as { id?: unknown } | undefined)?.id
					if (
						typeof id !== "string" ||
						id.length > RECORDINGS_ID_MAX_LENGTH ||
						!RECORDING_INVENTORY_ID.test(id)
					)
						return sendError(reply, 404, "RECORDING_NOT_FOUND")
					const length = Number(request.headers["content-length"] ?? 0)
					if (!Number.isFinite(length) || length > MUTATION_BODY_LIMIT)
						return reply
							.code(413)
							.header("Cache-Control", "no-store")
							.send(TOO_LARGE_BODY)
					return undefined
				},
			)
			// The body is never parsed: any content type is read up to the limit (413 past it,
			// chunked included) and discarded.
			child.removeAllContentTypeParsers()
			child.addContentTypeParser(
				"*",
				{ parseAs: "buffer", bodyLimit: MUTATION_BODY_LIMIT },
				(_request, _body, done) => {
					done(null, undefined)
				},
			)
			const mutate =
				(op: MutationOp) =>
				async (
					request: FastifyRequest<{ Params: { id: string } }>,
					reply: FastifyReply,
				) => {
					const id = request.params.id
					try {
						const result = await svc[op](id)
						return await reply.header("Cache-Control", "no-store").send(result)
					} catch (err) {
						reply.header("Cache-Control", "no-store")
						if (err instanceof RecordingKeepError) {
							const code = err.code
							if (
								code !== "RECORDING_KEEP_FAILED" &&
								code !== "RECORDING_DELETE_FAILED"
							) {
								const status = RECORDING_ERROR_STATUS[code] ?? err.status
								const body: RecordingKeepErrorBody = {
									error: MUTATION_ERRORS[status] ?? "Error",
									code: code as RecordingKeepErrorCode,
									message: MUTATION_MESSAGES[code],
								}
								return reply.code(status).send(body)
							}
						}
						request.log.warn({ err: safeErrorFields(err) }, FAILED_LOGS[op])
						return reply.code(500).send(FAILED_BODIES[op])
					}
				}
			const opts = { bodyLimit: MUTATION_BODY_LIMIT }
			child.put<{ Params: { id: string } }>(
				RECORDING_KEEP_ROUTE,
				opts,
				mutate("keep"),
			)
			child.delete<{ Params: { id: string } }>(
				RECORDING_KEEP_ROUTE,
				opts,
				mutate("unkeep"),
			)
			child.delete<{ Params: { id: string } }>(
				RECORDING_DELETE_ROUTE,
				opts,
				mutate("remove"),
			)
		})
	}

	fastify.get(
		RECORDINGS_ROUTE,
		{
			schema: LIST_SCHEMA,
			// The schema documents the query in OpenAPI. The handler authorizes first and the
			// inventory parses strictly, so a denial still wins over a bad query.
			validatorCompiler: () => data => ({ value: data }),
		},
		async (request, reply) => {
			const denied = authorize(request)
			if (denied) return sendDenial(reply, denied)
			try {
				const started = performance.now()
				const query = request.query as Record<string, unknown>
				const grouped =
					query["groupBy"] !== undefined || query["groupHz"] !== undefined
				const plan = grouped ? options.bandPlan?.() : undefined
				const page = grouped
					? await inventory.list(request.query, plan)
					: await inventory.list(request.query)
				if (page.groups?.length) {
					const saved = options.savedFrequencies?.() ?? []
					for (const group of page.groups)
						if (group.frequencyHz !== null)
							group.name = frequencyName(group.frequencyHz, saved, plan)
				}
				// Core time of the listing (catalogue wait + page), for smokes that separate core,
				// network and render.
				const dur = (performance.now() - started).toFixed(1)
				return await reply
					.header("Cache-Control", "no-store")
					.header("Server-Timing", `catalogue;dur=${dur}`)
					.send(page)
			} catch (err) {
				if (err instanceof RecordingInventoryError)
					return sendError(
						reply,
						400,
						"RECORDINGS_QUERY_INVALID",
						queryFields(request.query),
					)
				request.log.warn(
					{ err: safeErrorFields(err) },
					"Recordings list failed",
				)
				return sendError(reply, 503, "RECORDINGS_UNAVAILABLE")
			}
		},
	)

	fastify.get<{ Params: { id: string } }>(
		RECORDINGS_FILE_ROUTE,
		async (request, reply) => {
			let stream: Readable | undefined
			let handle: RecordingFileHandle | undefined
			const lease = access.leaseDownload(request, reply.raw, () => {
				if (stream) stream.destroy()
				else void handle?.close().catch(() => {})
			})
			if (lease.kind === "rejected") {
				const status =
					lease.reason === "capacity"
						? 429
						: lease.reason === "invalidated"
							? 401
							: 503
				return reply.code(status).send({
					code:
						status === 429
							? "ACCESS_CAPACITY"
							: status === 401
								? "AUTH_REQUIRED"
								: "ACCESS_UNAVAILABLE",
				})
			}
			try {
				const id = request.params.id
				if (
					id.length > RECORDINGS_ID_MAX_LENGTH ||
					!(RECORDING_INVENTORY_ID.test(id) || RECORDING_DSD_KEY.test(id))
				)
					return sendError(reply, 404, "RECORDING_NOT_FOUND")
				// The inventory opens and verifies the handle (fstat, realpath, inode, directories).
				const opened = await inventory.open(id)
				if (opened) handle = opened.handle
				if (!lease.active()) {
					await handle?.close().catch(() => {})
					return reply
				}
				if (!opened) return sendError(reply, 404, "RECORDING_NOT_FOUND")
				const name = opened.name
				if (!SAFE_BASENAME.test(name)) {
					await opened.handle.close().catch(() => {})
					handle = undefined
					return sendError(reply, 404, "RECORDING_NOT_FOUND")
				}
				stream = opened.handle.createReadStream({ autoClose: true })
				// As the scanner download: the reply already carries audio/wav, so a JSON error body
				// cannot be sent here. Releasing the lease destroys the transport; the errored
				// stream (autoClose) closes the handle.
				const s = stream
				s.on("error", () => {
					request.log.warn("Recording download stream error")
					lease.release()
					s.destroy()
				})
				return await reply
					.type("audio/wav")
					.header("Content-Disposition", `attachment; filename="${name}"`)
					.header("Accept-Ranges", "none")
					.header("Cache-Control", "no-store")
					.send(stream)
			} catch (err) {
				if (stream) stream.destroy()
				else await handle?.close().catch(() => {})
				if (!lease.active()) return reply
				request.log.warn(
					{ err: safeErrorFields(err) },
					"Recording download unavailable",
				)
				return sendError(reply, 503, "RECORDINGS_UNAVAILABLE")
			}
		},
	)
}
