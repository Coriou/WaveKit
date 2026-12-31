/**
 * The wideband analog recorder's decision log (docs/engineering/scanner-rules.md#recorder-decisions): every
 * decision gets a closed reason code (SCANNER_RECORDER_DECISIONS) and is kept for the API (a
 * bounded per-observation memory for discovery reads). A session decision is logged at info
 * within a rate limit and kept in the status ring of session decisions; a snapshot refusal (an
 * observation refused before any session started for it) is logged at debug and kept in its own
 * ring, so the refusals of busy tracks never crowd session decisions out of either. Only trusted
 * values are logged: the code, the source id from the config and the core's own observation and
 * discovery ids.
 */
import {
	RECORDER_MAX_OBSERVATIONS,
	RECORDER_RECENT_DECISIONS,
	RECORDER_RECENT_REFUSALS,
	type ScannerRecorderDecision,
	type ScannerRecorderDecisionEntry,
	type ScannerRecorderReceiptDetail,
	type ScannerRecorderDiscovery,
	type ScannerRecorderFlagDetail,
} from "@wavekit/api-types"
import type { Logger } from "../../../utils/logger.js"
import type { TxRefusalCode } from "../../transmissions/types.js"

/**
 * The transmission refusal a decision stands for (noAudioReason): the slot and CPU refusals,
 * an encrypted or unclean refusal, a noise discard, and a voiced session evicted on air (it lost
 * its slot); null for every other decision.
 */
export function txRefusalOf(
	code: ScannerRecorderDecision,
): TxRefusalCode | null {
	switch (code) {
		case "refused:slots":
		case "evicted":
			return "refused:slots"
		case "refused:cpu":
			return "refused:cpu"
		case "refused:encrypted":
			return "encrypted"
		case "refused:unclean":
			return "unclean"
		case "discarded:noise":
			return "noise"
		default:
			return null
	}
}

/**
 * Info lines per RECORDER_LOG_WINDOW_MS, session decisions only (snapshot refusals go to debug). A
 * recorded transmission costs 3 to 4 lines (started or shadow, classed, voiced, finalized), so 20
 * a minute log about five recordings a minute in full and at most 20 × 1440 = 28 800 lines a day;
 * past it the lines are counted (logsSuppressed) and the next logged line carries how many were
 * left out.
 */
export const RECORDER_LOG_LIMIT = 20
export const RECORDER_LOG_WINDOW_MS = 60_000

export interface RecorderDecisionRef {
	readonly sourceId: string
	readonly observationId: string
	readonly discoveryId: string | null
	/**
	 * How the session got its discovery when not from the store's own admission: `voice-proof`
	 * (WidebandAnalogDeps.proveVoice). Logged only (`discoveryVia`), not kept in the status DTO.
	 */
	readonly discoveryVia?: "voice-proof"
}

/**
 * What a store receipt says about a file's end, kept with its decision. `discarded:aborted` covers
 * every non-finalized receipt, so these tell why: `outcome` (aborted: a cancellation whose cleanup
 * completed; failed: anything else), `errorCode`, and the closed codes `cutReason` (the end the
 * operation was given: `cancelled` by this recorder, `discovery-deleted` by the store, `shutdown`)
 * and `failure` (which check refused it, when the code is `admission-denied` or `invalid-binding`).
 */
export interface ReceiptDetail extends ScannerRecorderReceiptDetail {
	operationId: string
}

interface ObservationMemory {
	receipt: ReceiptDetail | undefined
	sourceId: string
	discoveryId: string | null
	last: ScannerRecorderDecision
	at: number
	lastUnclean: ScannerRecorderFlagDetail | null
	counts: Map<ScannerRecorderDecision, number>
	/**
	 * The snapshot refusal codes this observation was already counted under: each counts once per
	 * observation. At most one per closed code (SCANNER_RECORDER_DECISIONS), and it lives in this
	 * memory, so it goes when the observation leaves `byObservation` (RECORDER_MAX_OBSERVATIONS).
	 */
	refusedOnce: Set<ScannerRecorderDecision>
}

interface Entry {
	receipt: ReceiptDetail | undefined
	discoveryVia?: "voice-proof"
	code: ScannerRecorderDecision
	at: number
	sourceId: string
	observationId: string
	discoveryId: string | null
	unclean: ScannerRecorderFlagDetail | null
}

export class RecorderDecisions {
	/** Session decisions, newest last (RECORDER_RECENT_DECISIONS). */
	private readonly recent: Entry[] = []
	/** Snapshot refusals, newest last (RECORDER_RECENT_REFUSALS). */
	private readonly refusals: Entry[] = []
	private readonly counts = new Map<ScannerRecorderDecision, number>()
	/** Every snapshot refusal noted, retried snapshots included, per code (the raw count). */
	private readonly attempts = new Map<ScannerRecorderDecision, number>()
	/** Insertion order is recency: an update moves the observation to the end. */
	private readonly byObservation = new Map<string, ObservationMemory>()
	private windowStart = Number.NEGATIVE_INFINITY
	private logged = 0
	private suppressedInWindow = 0
	private suppressedTotal = 0

	constructor(
		private readonly log: Logger,
		private readonly now: () => number,
		/** The observation's transmission refusal (txRefusalOf), noted before any repeat rule. */
		private readonly onTxRefusal?: (
			observationId: string,
			code: TxRefusalCode,
		) => void,
	) {}

	/**
	 * One decision. A snapshot refusal (`session` false) counts once per observation and code: an
	 * observation refused for slots on 10 snapshots counts 1 under `refused:slots`, and 1 more under
	 * `refused:cpu` if a later snapshot is refused for CPU, however often the two alternate
	 * (`refusalAttempts` counts every one). The observation is its core observation id; what it was
	 * counted under is kept with its memory, so it is forgotten with it (the least recent past
	 * RECORDER_MAX_OBSERVATIONS; a repeated refusal keeps it recent) and counted again after that.
	 * A refusal repeating the observation's last decision (a snapshot retried while slots or CPU
	 * stay full, a class that stays non-analog) is no new decision: it is not kept or logged, but
	 * the discovery it now carries is still bound (an observation may be associated only after its
	 * first refusal). A refusal changing the last decision is kept and logged, counted or not.
	 * Session decisions always count: each is about a file or the session (two files of one session
	 * finalize twice, two files refused by the store are refused twice). A snapshot refusal is
	 * logged at debug and kept in the refusal ring; a session decision at info (rate limited) and in
	 * the session ring. `unclean`: the session's unclean-snapshot detail (copied), when it has one.
	 */
	note(
		code: ScannerRecorderDecision,
		ref: RecorderDecisionRef,
		session = false,
		unclean: ScannerRecorderFlagDetail | null = null,
		receipt?: ReceiptDetail,
	): void {
		const at = this.now()
		const refusal = this.onTxRefusal ? txRefusalOf(code) : null
		if (refusal !== null) this.onTxRefusal?.(ref.observationId, refusal)
		const known = this.byObservation.get(ref.observationId)
		if (!session) this.attempts.set(code, (this.attempts.get(code) ?? 0) + 1)
		if (!session && known?.last === code && code.startsWith("refused:")) {
			known.discoveryId = ref.discoveryId ?? known.discoveryId
			// Still refused: the observation stays recent, so its counted codes are not forgotten
			// while it is retried.
			this.byObservation.delete(ref.observationId)
			this.byObservation.set(ref.observationId, known)
			return
		}
		const memory: ObservationMemory = known ?? {
			sourceId: ref.sourceId,
			discoveryId: null,
			last: code,
			at,
			lastUnclean: null,
			receipt: undefined,
			counts: new Map(),
			refusedOnce: new Set(),
		}
		const detail = unclean === null ? null : { ...unclean }
		memory.receipt = receipt
		memory.last = code
		memory.at = at
		memory.lastUnclean = detail
		memory.discoveryId = ref.discoveryId ?? memory.discoveryId
		const counted = session || !memory.refusedOnce.has(code)
		if (!session) memory.refusedOnce.add(code)
		if (counted) memory.counts.set(code, (memory.counts.get(code) ?? 0) + 1)
		this.byObservation.delete(ref.observationId)
		this.byObservation.set(ref.observationId, memory)
		if (this.byObservation.size > RECORDER_MAX_OBSERVATIONS) {
			const oldest = this.byObservation.keys().next()
			if (oldest.done !== true) this.byObservation.delete(oldest.value)
		}
		if (counted) this.counts.set(code, (this.counts.get(code) ?? 0) + 1)
		const entry: Entry = {
			receipt,
			...(ref.discoveryVia === undefined
				? {}
				: { discoveryVia: ref.discoveryVia }),
			code,
			at,
			sourceId: ref.sourceId,
			observationId: ref.observationId,
			discoveryId: memory.discoveryId,
			unclean: detail,
		}
		if (!session) {
			this.refusals.push(entry)
			if (this.refusals.length > RECORDER_RECENT_REFUSALS) this.refusals.shift()
			this.log.debug(fields(entry), "Analog recorder snapshot refusal")
			return
		}
		this.recent.push(entry)
		if (this.recent.length > RECORDER_RECENT_DECISIONS) this.recent.shift()
		this.logLine(entry)
	}

	/**
	 * The observation's discovery became known (a shadow classed after its decisions, a refused
	 * observation associated later, or an association first given at its close). `replace`: the
	 * observation's discovery changed (a voice proof made again), not only became known.
	 */
	bindDiscovery(
		observationId: string,
		discoveryId: string,
		replace = false,
	): void {
		const memory = this.byObservation.get(observationId)
		if (!memory) return
		if (replace) memory.discoveryId = discoveryId
		else memory.discoveryId ??= discoveryId
	}

	/** The decisions about `discoveryId`'s remembered observations, or null when there are none. */
	forDiscovery(discoveryId: string): ScannerRecorderDiscovery | null {
		let last: { id: string; m: ObservationMemory } | null = null
		const counts: Partial<Record<ScannerRecorderDecision, number>> = {}
		for (const [id, m] of this.byObservation) {
			if (m.discoveryId !== discoveryId) continue
			for (const [code, n] of m.counts) counts[code] = (counts[code] ?? 0) + n
			if (last === null || m.at >= last.m.at) last = { id, m }
		}
		if (last === null) return null
		return {
			last: dto({
				code: last.m.last,
				receipt: last.m.receipt,
				at: last.m.at,
				sourceId: last.m.sourceId,
				observationId: last.id,
				discoveryId,
				unclean: last.m.lastUnclean,
			}),
			counts,
		}
	}

	/**
	 * The last decision per discovery of `discoveryIds`, for a page of rows: one pass over the
	 * remembered observations (at most RECORDER_MAX_OBSERVATIONS), instead of one per row.
	 */
	lastByDiscovery(
		discoveryIds: ReadonlySet<string>,
	): Map<string, { code: ScannerRecorderDecision; at: string }> {
		const newest = new Map<string, ObservationMemory>()
		for (const m of this.byObservation.values()) {
			if (m.discoveryId === null || !discoveryIds.has(m.discoveryId)) continue
			const best = newest.get(m.discoveryId)
			if (best === undefined || m.at >= best.at) newest.set(m.discoveryId, m)
		}
		const out = new Map<string, { code: ScannerRecorderDecision; at: string }>()
		for (const [id, m] of newest)
			out.set(id, { code: m.last, at: new Date(m.at).toISOString() })
		return out
	}

	status(): {
		recent: ScannerRecorderDecisionEntry[]
		recentRefusals: ScannerRecorderDecisionEntry[]
		counts: Partial<Record<ScannerRecorderDecision, number>>
		refusalAttempts: Partial<Record<ScannerRecorderDecision, number>>
		logsSuppressed: number
	} {
		return {
			recent: this.recent.map(dto),
			recentRefusals: this.refusals.map(dto),
			counts: Object.fromEntries(this.counts),
			refusalAttempts: Object.fromEntries(this.attempts),
			logsSuppressed: this.suppressedTotal,
		}
	}

	private logLine(entry: Entry): void {
		if (entry.at - this.windowStart >= RECORDER_LOG_WINDOW_MS) {
			this.windowStart = entry.at
			this.logged = 0
		}
		if (this.logged >= RECORDER_LOG_LIMIT) {
			this.suppressedInWindow++
			this.suppressedTotal++
			return
		}
		this.logged++
		const suppressed = this.suppressedInWindow
		this.suppressedInWindow = 0
		this.log.info(
			{ ...fields(entry), ...(suppressed > 0 ? { suppressed } : {}) },
			"Analog recorder decision",
		)
	}
}

/** Log fields: the trusted ids, and the unclean detail's closed codes and counts. */
function fields(
	entry: Entry,
): Record<string, string | number | boolean | null> {
	const u = entry.unclean
	return {
		decision: entry.code,
		...(entry.receipt
			? {
					receiptOutcome: entry.receipt.outcome,
					receiptErrorCode: entry.receipt.errorCode,
					receiptCut: entry.receipt.cutReason ?? null,
					receiptFailure: entry.receipt.failure ?? null,
					operationId: entry.receipt.operationId,
				}
			: {}),
		sourceId: entry.sourceId,
		observationId: entry.observationId,
		discoveryId: entry.discoveryId,
		...(entry.discoveryVia === undefined
			? {}
			: { discoveryVia: entry.discoveryVia }),
		...(u === null
			? {}
			: {
					uncleanFlag: u.flag,
					uncleanRaisedBy: u.raisedBy,
					uncleanAtMs: u.atMs,
					uncleanFlagged: u.flagged,
					uncleanSnapshots: u.snapshots,
					uncleanKept: u.kept,
				}),
	}
}

function dto(e: Entry): ScannerRecorderDecisionEntry {
	return {
		code: e.code,
		...(e.receipt
			? {
					receipt: {
						outcome: e.receipt.outcome,
						errorCode: e.receipt.errorCode,
						...(e.receipt.cutReason === undefined
							? {}
							: { cutReason: e.receipt.cutReason }),
						...(e.receipt.failure === undefined
							? {}
							: { failure: e.receipt.failure }),
					},
				}
			: {}),
		at: new Date(e.at).toISOString(),
		sourceId: e.sourceId,
		observationId: e.observationId,
		discoveryId: e.discoveryId,
		...(e.unclean === null ? {} : { unclean: { ...e.unclean } }),
	}
}
