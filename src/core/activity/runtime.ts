/**
 * Activity lifecycle for the process entry. Disabled mode constructs nothing
 * and does not load the store. node:sqlite stays behind the storage probe's
 * dynamic import.
 */
import type { ActivityPublisher } from "../../decoders/manager.js"
import { WaveKitError } from "../../utils/errors.js"
import { createComponentLogger, type Logger } from "../../utils/logger.js"
import type {
	ActivityAircraftIdentityLookup,
	ActivityPresenter,
} from "./ingress.js"
import type { ActivityQueryService } from "./storage/contract.js"
import type {
	ActivityLinkEvent,
	ActivityLinkOp,
	ActivityRetentionPolicy,
	ActivityStoreStats,
	AnalogTransmissionPayload,
	RecordingChangePayload,
} from "./storage/contract.js"
import type { ActivityLimits } from "./storage/limits.js"
import type {
	ActivityChannelLookup,
	ActivityProvenanceLookup,
	DecodeEnvelope,
} from "./types.js"

export type ActivityFailureCode =
	| "ACTIVITY_UNAVAILABLE"
	| "ACTIVITY_STORE_LOCKED"
	| "ACTIVITY_SCHEMA_MISMATCH"
	| "ACTIVITY_OPEN_TIMEOUT"

export interface ActivityUnavailableState {
	reason: ActivityFailureCode
	message: string
	/** When false, routes replace `message` and still return `reason`. */
	discloseErrors?: boolean
	/**
	 * False when another attempt cannot help: no node:sqlite or FTS5 (the probe), or a
	 * foreign schema. Timeouts, a held lock and other open failures are retryable.
	 */
	retryable?: boolean
}

export interface ActivityRetentionOverrides {
	maxRows?: number | undefined
	maxDbBytes?: number | undefined
	maxAgeMs?: number | undefined
	/** WG3 (web-gaps-3 req 1.1); omitted keeps ACTIVITY_RETENTION_POLICY_DEFAULT. */
	policy?: ActivityRetentionPolicy | undefined
}

export interface ActivityAdmissionOverrides {
	globalPerSecond?: number | undefined
	globalBurst?: number | undefined
	perDecoderPerSecond?: number | undefined
	perDecoderBurst?: number | undefined
}

export interface ActivityRuntime {
	readonly status: "disabled" | "unavailable" | "ready"
	readonly service: ActivityQueryService
	readonly unavailable?: ActivityUnavailableState
	/** False in protected mode: HTTP 503 messages stay generic. */
	readonly discloseErrors: boolean
	stats(): ActivityStoreStats
	bindSubscriptions(hub: { close(): void }): void
	/**
	 * Admits a closed transmission when Activity is ready. Null when disabled,
	 * unavailable, or closed. The returned function never throws; it allocates
	 * receivedAt with Date.now() and sets producedAt to payload.endedAt.
	 */
	transmissionSink(): ((payload: AnalogTransmissionPayload) => void) | null
	/**
	 * Recording links (recording-links.ts); null when disabled, unavailable or closed. Optional
	 * so runtime doubles without links still type-check; absent reads as null.
	 */
	recordingLinks?(): ActivityRecordingLinks | null
	close(): Promise<void>
}

/**
 * The store's recording link surface. Every method is memory only and never throws; a store
 * that is not open answers nothing (null, empty) and drops changes.
 */
export interface ActivityRecordingLinks {
	/** A scanner recording kept for good: one `recording-change` row (receivedAt is now). */
	admitRecording(payload: RecordingChangePayload): void
	/** A link change (ActivityLinkOp). */
	link(op: ActivityLinkOp): void
	/** The newest row linked to a recording key, or null. */
	recordingEventId(recordingId: string): string | null
	recordingLinkRefused?(recordingId: string): boolean
	recordingMeasurements?(recordingId: string): ActivityLinkEvent["measurements"]
	/** The linked keys, in no order (at most ACTIVITY_LINKS_MAX). */
	linkedRecordings(): readonly string[]
	/** Link changes as they commit; returns the unsubscribe. */
	onLinks(listener: (events: readonly ActivityLinkEvent[]) => void): () => void
}

/**
 * The config-derived part of the runtime options (the `activity` block). An
 * omitted retention or admission block stays unset, so the store applies the
 * bounded ACTIVITY_LIMIT_DEFAULTS (WG1 req 7.1, 7.2).
 */
export function activityConfigOptions(activity: {
	enabled: boolean
	retention?: ActivityRetentionOverrides | undefined
	admission?: ActivityAdmissionOverrides | undefined
}): Pick<StartActivityRuntimeOptions, "enabled" | "retention" | "admission"> {
	return {
		enabled: activity.enabled,
		...(activity.retention ? { retention: activity.retention } : {}),
		...(activity.admission ? { admission: activity.admission } : {}),
	}
}

export interface StartActivityRuntimeOptions {
	enabled: boolean
	stateDir: string
	logger: Logger
	retention?: ActivityRetentionOverrides
	admission?: ActivityAdmissionOverrides
	setPublisher: (publish: ActivityPublisher | null) => void
	/**
	 * Store limit overrides merged after retention and admission. Production
	 * leaves this unset; tests use it to flush on admit.
	 */
	limits?: Partial<ActivityLimits>
	/** Store execution. Production uses the default worker thread. */
	execution?: "thread" | "inline"
	workerUrl?: URL
	/** Query execution. Production uses the default reader worker. */
	queryExecution?: "worker" | "inline"
	queryWorkerUrl?: URL
	/** Replaces the capability probe. A failure writes no state file. */
	probe?: () => Promise<{ ok: true } | { ok: false; reason: string }>
	/** When false, failure logs carry the code only. */
	discloseErrors?: boolean
	/** False: a failed open logs nothing (the retrying lifecycle logs its own warn). */
	logFailure?: boolean
	/** Writer open budget; the store's ACTIVITY_OPEN_TIMEOUT_MS when omitted. */
	openTimeoutMs?: number
	/** Test seam: the writer waits this long after taking the lock. */
	openDelayMs?: number
	/**
	 * WG3 (web-gaps-3 req 5.2): decoder binding lookup for reception provenance, passed to
	 * the ingress unchanged. Null or omitted keeps null provenance (pre-WG3 behaviour).
	 */
	resolveProvenance?: ActivityProvenanceLookup | null
	/**
	 * Detection quality R4: called with the presented envelope of each reception the
	 * store admitted (after coalescing, rate and queue admission), never for a dropped
	 * one. A throwing callback is ignored; it never reaches the decoder path.
	 */
	onEnvelope?: (envelope: DecodeEnvelope) => void
	/**
	 * Aircraft enrichment cache read for stored aircraft rows (ingress.ts
	 * `aircraftIdentity`): memory only, never a lookup or an await.
	 */
	aircraftIdentity?: ActivityAircraftIdentityLookup | null
	/**
	 * True when the recordings catalogue lists this decoder's call files (ingress.ts
	 * `callRecordings`). Omitted: no dsd-fme call links to its file.
	 */
	callRecordings?: ((decoderId: string) => boolean) | null
	/**
	 * The channel of a reception (ingress.ts `channel`): memory only, never a lookup or an
	 * await. Omitted: no reception row gets a `channel`.
	 */
	channel?: ActivityChannelLookup | null
}

/** Service that routes never call while Activity is disabled or unavailable. */
export function inertActivityService(): ActivityQueryService {
	const fail = (): never => {
		throw new WaveKitError(
			"Activity service is not available",
			"ACTIVITY_UNAVAILABLE",
		)
	}
	return {
		search: async () => fail(),
		detail: async () => fail(),
		facets: async () => fail(),
		trails: async () => fail(),
		bandMap: async () => fail(),
		timeline: async () => fail(),
		replay: () => fail(),
		close: async () => {},
	}
}

function closedStats(): never {
	throw new WaveKitError("Activity store is not open", "ACTIVITY_UNAVAILABLE")
}

function failureState(
	options: StartActivityRuntimeOptions,
	reason: ActivityFailureCode,
	message: string,
	retryable: boolean,
): ActivityUnavailableState {
	return {
		reason,
		message,
		discloseErrors: options.discloseErrors !== false,
		retryable,
	}
}

function mapLimits(
	retention: ActivityRetentionOverrides | undefined,
	admission: ActivityAdmissionOverrides | undefined,
): Partial<ActivityLimits> | undefined {
	const limits: Partial<ActivityLimits> = {}
	if (retention?.maxRows !== undefined) limits.maxRows = retention.maxRows
	if (retention?.maxDbBytes !== undefined)
		limits.maxDbBytes = retention.maxDbBytes
	if (retention?.maxAgeMs !== undefined) limits.maxAgeMs = retention.maxAgeMs
	if (retention?.policy !== undefined) limits.retentionPolicy = retention.policy
	if (admission?.globalPerSecond !== undefined)
		limits.globalRatePerSec = admission.globalPerSecond
	if (admission?.globalBurst !== undefined)
		limits.globalBurst = admission.globalBurst
	if (admission?.perDecoderPerSecond !== undefined)
		limits.decoderRatePerSec = admission.perDecoderPerSecond
	if (admission?.perDecoderBurst !== undefined)
		limits.decoderBurst = admission.perDecoderBurst
	return Object.keys(limits).length > 0 ? limits : undefined
}

interface RuntimeParts {
	status: ActivityRuntime["status"]
	service: ActivityQueryService
	unavailable?: ActivityUnavailableState
	stats: () => ActivityStoreStats
	closeSteps: Array<() => Promise<void> | void>
	admitTransmission?: (payload: AnalogTransmissionPayload) => void
	links?: ActivityRecordingLinks
}

function assemble(
	options: StartActivityRuntimeOptions,
	parts: RuntimeParts,
): ActivityRuntime {
	const log = createComponentLogger(options.logger, "Activity")
	const disclose = options.discloseErrors !== false
	let subscriptions: { close(): void } | undefined
	let closed = false

	function note(step: string, err: unknown): void {
		try {
			log.error(
				disclose ? { err, step } : { step, code: "ACTIVITY_CLOSE_FAILED" },
				"Activity shutdown step failed",
			)
		} catch {
			// Shutdown must not throw.
		}
	}

	const runtime: ActivityRuntime = {
		status: parts.status,
		service: parts.service,
		discloseErrors: options.discloseErrors !== false,
		stats: parts.stats,
		...(parts.unavailable ? { unavailable: parts.unavailable } : {}),
		bindSubscriptions(hub) {
			subscriptions = hub
			if (!closed) return
			try {
				hub.close()
			} catch (err) {
				note("subscriptions", err)
			}
		},
		transmissionSink() {
			const admit = parts.admitTransmission
			if (closed || !admit) return null
			return payload => {
				if (closed) return
				try {
					admit(payload)
				} catch {
					// The live-demod listener must not see a store failure.
				}
			}
		},
		recordingLinks() {
			const links = parts.links
			if (closed || !links) return null
			return {
				admitRecording: payload => {
					if (closed) return
					try {
						links.admitRecording(payload)
					} catch {
						// The scanner must not see a store failure.
					}
				},
				link: op => {
					if (closed) return
					try {
						links.link(op)
					} catch {
						// Never into the caller.
					}
				},
				recordingEventId: id => (closed ? null : links.recordingEventId(id)),
				recordingLinkRefused: id =>
					!closed && links.recordingLinkRefused?.(id) === true,
				recordingMeasurements: id =>
					closed ? undefined : links.recordingMeasurements?.(id),
				linkedRecordings: () => (closed ? [] : links.linkedRecordings()),
				onLinks: listener => links.onLinks(listener),
			}
		},
		async close() {
			if (closed) return
			closed = true
			const steps: Array<() => Promise<void> | void> = [
				() => {
					options.setPublisher(null)
				},
				() => {
					subscriptions?.close()
				},
				...parts.closeSteps,
			]
			for (const step of steps) {
				try {
					await step()
				} catch (err) {
					note("close", err)
				}
			}
		},
	}
	return runtime
}

function unavailableRuntime(
	options: StartActivityRuntimeOptions,
	unavailable: ActivityUnavailableState,
): ActivityRuntime {
	const log = createComponentLogger(options.logger, "Activity")
	const disclose = options.discloseErrors !== false
	if (options.logFailure !== false)
		try {
			log.error(
				disclose
					? { code: unavailable.reason, err: unavailable.message }
					: { code: unavailable.reason },
				"Activity is unavailable; WaveKit continues without it",
			)
		} catch {
			// A failing logger must not take the process down.
		}
	return assemble(options, {
		status: "unavailable",
		service: inertActivityService(),
		unavailable,
		stats: closedStats,
		closeSteps: [],
	})
}

/**
 * Opens the store, query service and ingress when Activity is enabled.
 * Probe and open failures leave the process running with Activity unavailable.
 */
export async function startActivityRuntime(
	options: StartActivityRuntimeOptions,
): Promise<ActivityRuntime> {
	if (!options.enabled) {
		return assemble(options, {
			status: "disabled",
			service: inertActivityService(),
			stats: closedStats,
			closeSteps: [],
		})
	}

	const log = createComponentLogger(options.logger, "Activity")
	try {
		const storage = await import("./storage/index.js")
		const query = await import("./query/index.js")
		const ingressMod = await import("./ingress.js")
		const probed = await (options.probe ?? storage.probeActivityRuntime)()
		if (!probed.ok) {
			return unavailableRuntime(
				options,
				failureState(options, "ACTIVITY_UNAVAILABLE", probed.reason, false),
			)
		}
		const mapped = mapLimits(options.retention, options.admission)
		const limits =
			mapped || options.limits ? { ...mapped, ...options.limits } : undefined
		const store = await storage.openActivityStore({
			stateDir: options.stateDir,
			logger: options.logger,
			...(limits ? { limits } : {}),
			...(options.execution ? { execution: options.execution } : {}),
			...(options.workerUrl ? { workerUrl: options.workerUrl } : {}),
			...(options.probe ? { probe: options.probe } : {}),
			...(options.openTimeoutMs !== undefined
				? { openTimeoutMs: options.openTimeoutMs }
				: {}),
			...(options.openDelayMs !== undefined
				? { openDelayMs: options.openDelayMs }
				: {}),
		})
		let service: ActivityQueryService
		try {
			service = query.createActivityQueryService({
				store,
				logger: options.logger,
				...(options.queryExecution
					? { execution: options.queryExecution }
					: {}),
				...(options.queryWorkerUrl
					? { workerUrl: options.queryWorkerUrl }
					: {}),
			})
		} catch (error) {
			await store.close().catch(() => undefined)
			throw error
		}
		const ingress = ingressMod.createActivityIngress({
			sink: (envelope, present, recording) => {
				const onEnvelope = options.onEnvelope
				if (onEnvelope === undefined) {
					store.admit(envelope, present, recording)
					return
				}
				// The store presents only a kept reception; the callback reuses that result.
				let presented: DecodeEnvelope | undefined
				// A held reception may be presented later, merged into its entity's row;
				// only a reception kept now reaches onEnvelope.
				const lazy: ActivityPresenter = merged =>
					merged === undefined
						? (presented ??= present())
						: (presented = present(merged))
				const result = store.admit(envelope, lazy, recording)
				if (!result.admitted) return
				try {
					onEnvelope(presented ?? lazy())
				} catch {
					// Never into the decoder path.
				}
			},
			logger: options.logger,
			resolveProvenance: options.resolveProvenance ?? null,
			aircraftIdentity: options.aircraftIdentity ?? null,
			callRecordings: options.callRecordings ?? null,
			channel: options.channel ?? null,
			link: op => store.link?.(op),
		})
		try {
			options.setPublisher((decoderId, decoderType, output) => {
				ingress.publish(decoderId, decoderType, output)
			})
		} catch (error) {
			try {
				options.setPublisher(null)
			} catch {
				// The open error is reported below.
			}
			await service.close().catch(() => undefined)
			await store.close().catch(() => undefined)
			throw error
		}
		try {
			log.info({ stateDir: options.stateDir }, "Activity store open")
		} catch {
			// Startup logging is not required for the store to run.
		}
		return assemble(options, {
			status: "ready",
			service,
			stats: () => store.stats(),
			closeSteps: [() => service.close(), () => store.close()],
			admitTransmission: payload => {
				store.admitTransmission({
					payload,
					producedAt: payload.endedAt,
					receivedAt: new Date(Date.now()).toISOString(),
				})
			},
			links: {
				admitRecording: payload => {
					store.admitRecording?.({
						payload,
						receivedAt: new Date(Date.now()).toISOString(),
					})
				},
				link: op => store.link?.(op),
				recordingEventId: id => store.recordingEventId?.(id) ?? null,
				recordingLinkRefused: id => store.recordingLinkRefused?.(id) === true,
				recordingMeasurements: id => store.recordingMeasurements?.(id),
				linkedRecordings: () => store.linkedRecordings?.() ?? [],
				onLinks: listener => store.onLinks?.(listener) ?? (() => {}),
			},
		})
	} catch (error) {
		let reason: ActivityFailureCode = "ACTIVITY_UNAVAILABLE"
		let message = error instanceof Error ? error.message : String(error)
		let retryable = true
		try {
			const storage = await import("./storage/index.js")
			if (error instanceof storage.ActivityOpenTimeoutError) {
				reason = "ACTIVITY_OPEN_TIMEOUT"
				message = error.message
			} else if (error instanceof storage.ActivityStoreLockedError) {
				reason = "ACTIVITY_STORE_LOCKED"
				message = error.message
			} else if (error instanceof storage.ActivitySchemaMismatchError) {
				reason = "ACTIVITY_SCHEMA_MISMATCH"
				message = error.message
				retryable = false
			} else if (error instanceof storage.ActivityUnavailableError) {
				reason = "ACTIVITY_UNAVAILABLE"
				message = error.message
			}
		} catch {
			// Classification is best-effort; the process still stays up.
		}
		return unavailableRuntime(
			options,
			failureState(options, reason, message, retryable),
		)
	}
}
