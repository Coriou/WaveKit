/**
 * Tuner leases for sweep jobs (spec § 10.3, § 10.4). The scanner sends tuner
 * commands only through here; each carries origin "scanner". Test-mode
 * markers bracket every retune and are never accepted state (§ 4.6).
 */
import { EventEmitter } from "node:events"
import type {
	TunerCommandOrigin,
	TunerControlMode,
	TunerState,
} from "@wavekit/api-types"
import type { DecoderManager } from "../../decoders/manager.js"
import type { DigitalVoiceService } from "../digital-voice.js"
import type { LiveDemodulator } from "../live-demodulator.js"
import type { SourceManager } from "../source-manager.js"
import type { TunerController, TunerWriteOptions } from "../tuner-controller.js"
import { createComponentLogger, type Logger } from "../../utils/logger.js"
import { WaveKitError } from "../../utils/errors.js"
import { gainKeyOf, type EpochClock } from "../spectrum/spectrum-engine.js"
import type { LeaseTunerFields, PersistedLease } from "./store/persistence.js"
import type { Impact, NormalisedJobSpec, ScannerSettings } from "./types.js"
import type { PendingEpoch } from "../spectrum/types.js"
import type { TuningLedger, TuningReceipt } from "../tuning-ledger.js"
import { ConstructorListenerRegistration } from "./channel/consumer-lifecycle.js"

export type TunerFieldValues = LeaseTunerFields
export type LeaseLostReason =
	| "preempted-operator"
	| "preempted-relay"
	| "preempted-job"

/**
 * Centre, rate and gain of a retune this lease has written and accepted, plus the
 * epoch that retune posted and its frequency frame's ledger receipt. Null after any trust
 * break (R 1.2). Same-centre no-op compares the three target fields and needs the ledger's live
 * proof of the centre to be this receipt.
 */
export interface VerifiedTune {
	centreHz: number
	sampleRateHz: number | null
	gainTenthsDb: number | null
	epoch: number
	/** The hop's frequency receipt seq (null: none yet, or the frame got none). */
	frequencyReceipt: number | null
}

export interface Lease {
	sourceId: string
	jobId: string
	acquiredAt: number
	snapshot: Partial<TunerFieldValues>
	changedFields: Set<keyof TunerFieldValues>
	/** Set only after a retune that finished writing. Absent on leases built outside the arbiter. */
	verified?: VerifiedTune | null
	/**
	 * A band gain (not the snapshot's) may be on the tuner: a later hop with no job gain and
	 * no band gain puts the snapshot's gain mode and gain back first.
	 */
	bandGain?: boolean
	/**
	 * Set by the holder: re-sends its latest hop itself (true) so the re-sent hop's epoch is its
	 * own (TunerArbiter.resendHop, assert rule 2); false or absent: the arbiter re-sends it.
	 */
	resend?: () => boolean
}

/**
 * API `details.reason` of every `SCANNER_SOURCE_BUSY` (S1-B final review, finding 4). The first three
 * clear by themselves (worth a retry); `relay` and `held` last until the relay or the holder lets go.
 */
export type SourceBusyReason =
	| "releasing"
	| "recovery-pending"
	| "holder-starting"
	| "relay"
	| "held"

export interface AcquireRefusal {
	ok: false
	code: "SCANNER_SOURCE_BUSY" | "SCANNER_NO_TUNER_CONTROL"
	detail: string
	/** Set on every `SCANNER_SOURCE_BUSY` (API `details.reason`). */
	reason?: SourceBusyReason
	/** The job holding the lease, when one does (API `details.holderJobId`). */
	holderJobId?: string
}

export type ArbiterTuner = Pick<
	TunerController,
	| "getState"
	| "setFrequency"
	| "setSampleRate"
	| "setGainMode"
	| "setGain"
	| "setAgcMode"
	| "setTestMode"
	| "on"
	| "off"
> &
	// WG9 req 3.1/3.2: present on the real controller; a double without it skips the check.
	// Per-band gain: a double without bandGainFor never changes gain for a band.
	Partial<
		Pick<
			TunerController,
			| "getControlMode"
			| "bandGainFor"
			| "noteBandGainApplied"
			| "gainChoiceCount"
			| "holdBandGainFor"
			| "setLeaseView"
			| "requestAssert"
		>
	>

export interface ArbiterDeps {
	tuner: ArbiterTuner
	sources: Pick<SourceManager, "on" | "off" | "isRtlTcpSource"> &
		// Optional: test doubles of the source manager predate pause / resume. Without a tuning
		// ledger nothing is proven: every hop writes the rate and no same-centre retune is skipped.
		Partial<Pick<SourceManager, "resumeKind" | "getStatus" | "tuningLedger">>
	epochs: (sourceId: string) => EpochClock | undefined
	settings: () => ScannerSettings
	/** Timer-mode settle class of the source's transport (§ 4.6). */
	link: (sourceId: string) => "local" | "network"
	persistLease: (
		sourceId: string,
		lease: PersistedLease | null,
	) => Promise<void>
	impactSources: {
		liveDemod: Pick<LiveDemodulator, "getStatus"> | null
		digitalVoice: Pick<DigitalVoiceService, "getStatus"> | null
		decoders: Pick<DecoderManager, "getAllStatus">
	}
	/** Ids of active scanner jobs on the source (other than `exceptJobId`). */
	scannerJobsOn: (sourceId: string, exceptJobId?: string) => string[]
	/**
	 * Whether the holder may lose the lease to a higher-priority job now. ScannerService answers
	 * `state !== "starting"`: `preempted-job` is invalid from `starting` (ruling R1).
	 */
	canHandOver: (jobId: string) => boolean
	logger: Logger
	now?: () => number
	/** Captures each of the six exact removers before constructor registration can throw. */
	ownConstructorListener?: (removeExact: () => void) => boolean
}

const FIELDS: readonly (keyof TunerFieldValues)[] = [
	"sampleRate",
	"frequency",
	"gainMode",
	"gain",
	"agcMode",
]
/**
 * Restore order for an AGC snapshot: rtl_tcp SET_GAIN switches the tuner to manual, so the
 * gain goes first and the AGC mode last; the tuner ends in AGC with the exact snapshot gain.
 */
const FIELDS_AGC_SNAPSHOT: readonly (keyof TunerFieldValues)[] = [
	"sampleRate",
	"frequency",
	"gain",
	"gainMode",
	"agcMode",
]

/** A hop's gain after the band table: the target to write, or an AGC snapshot to put back. */
interface HopGain {
	gainTenthsDb: number | null
	/** Set when the snapshot's AGC mode (with this gain) goes back on the tuner. */
	agcRestoreGain: number | null
	/** The lease's bandGain flag once the hop has written. */
	bandGainAfter: boolean | undefined
}

/**
 * The operator's gain mode and gain to put back after a lease that applied a band gain was
 * lost to a write that was not a gain or gain mode choice. `choices`: the controller's
 * operator gain choice count when the lease was lost (null without the counter).
 */
interface GainRecovery {
	snapshot: Pick<TunerFieldValues, "gainMode" | "gain">
	fields: ("gainMode" | "gain")[]
	choices: number | null
}

/** Operator commands that choose the gain themselves: a lost lease puts no gain back over them. */
const GAIN_CHOICE_COMMANDS: ReadonlySet<string> = new Set([
	"set-gain",
	"set-gain-mode",
	"set-tuner-gain-index",
])

function toError(err: unknown): Error {
	return err instanceof Error
		? err
		: new WaveKitError(String(err), "SCANNER_TUNER_WRITE")
}

export class TunerArbiter extends EventEmitter {
	private readonly constructorListeners: ConstructorListenerRegistration[] = []
	private readonly log: Logger
	private readonly now: () => number
	private readonly leases = new Map<string, Lease>()
	private readonly priorities = new Map<string, number>()
	private readonly lost = new WeakSet<Lease>()
	private readonly recovering = new Map<string, PersistedLease>()
	/** Sources whose recovery is running; the record stays in `recovering` until it completes. */
	private readonly recoveryRunning = new Set<string>()
	/** Sources with a payload-started since their last disconnect. */
	private readonly connected = new Set<string>()
	/** Sources that lost their link (disconnect or teardown) with no payload-started since. */
	private readonly linkLost = new Set<string>()
	/** Leases carrying a crashed sweep's record (adopted, or handed over from an adopted lease). */
	private readonly adopted = new WeakSet<Lease>()
	/** Sources whose released lease is still sending TEST_MODE 0 and the restore. */
	private readonly releasing = new Set<string>()
	private readonly operatorGenerations = new Map<string, number>()
	private readonly lastOperatorAt = new Map<string, number>()
	/**
	 * Gain restores owed after a lost band-gain lease, per source. A REST write runs it at
	 * once; after a relay takeover it waits for control to come back. Dropped once an
	 * operator or relay gain choice happens; a new lease on the source takes it over.
	 */
	private readonly gainRecovery = new Map<string, GainRecovery>()
	private readonly gainRecoveryRunning = new Set<string>()
	/** Sources with TEST_MODE 1 sent and no successful TEST_MODE 0 since. */
	private readonly markerOpen = new Set<string>()
	/** The job target of each lease's latest hop: what a re-send writes (resendHop). */
	private readonly hopTargets = new WeakMap<
		Lease,
		{
			centreHz: number
			gainTenthsDb: number | null
			sampleRateHz: number | null
		}
	>()
	/** Retunes running per lease (a re-send waits for them: their frames prove the session). */
	private readonly retuning = new WeakMap<Lease, number>()
	/** Leases asked for a re-send while a retune ran: the controller re-checks once it ends. */
	private readonly resendAsked = new WeakSet<Lease>()
	/**
	 * Tuner fields actually on the device after the lease's last successful retune.
	 * A drift from these (or from `lease.verified`) means the next retune writes.
	 */
	private readonly accepted = new WeakMap<
		Lease,
		{
			frequency: number
			sampleRate: number
			gain: number
			gainMode: TunerState["gainMode"]
		}
	>()

	constructor(private readonly deps: ArbiterDeps) {
		super()
		this.log = createComponentLogger(deps.logger, "TunerArbiter")
		this.now = deps.now ?? Date.now
		try {
			this.listen(
				deps.tuner,
				"command-sent",
				this.onCommandSent,
				() => {
					deps.tuner.on("command-sent", this.onCommandSent)
				},
				() => {
					deps.tuner.off("command-sent", this.onCommandSent)
				},
			)
			this.listen(
				deps.tuner,
				"control-mode-changed",
				this.onControlMode,
				() => {
					deps.tuner.on("control-mode-changed", this.onControlMode)
				},
				() => {
					deps.tuner.off("control-mode-changed", this.onControlMode)
				},
			)
			this.listen(
				deps.sources,
				"disconnected",
				this.onDisconnected,
				() => {
					deps.sources.on("disconnected", this.onDisconnected)
				},
				() => {
					deps.sources.off("disconnected", this.onDisconnected)
				},
			)
			this.listen(
				deps.sources,
				"removed",
				this.onRemoved,
				() => {
					deps.sources.on("removed", this.onRemoved)
				},
				() => {
					deps.sources.off("removed", this.onRemoved)
				},
			)
			this.listen(
				deps.sources,
				"source-removed",
				this.onRemoved,
				() => {
					deps.sources.on("source-removed", this.onRemoved)
				},
				() => {
					deps.sources.off("source-removed", this.onRemoved)
				},
			)
			this.listen(
				deps.sources,
				"payload-started",
				this.onPayloadStarted,
				() => {
					deps.sources.on("payload-started", this.onPayloadStarted)
				},
				() => {
					deps.sources.off("payload-started", this.onPayloadStarted)
				},
			)
			// Assert rule 2: while a lease is held (or handed back) the controller writes no centre or
			// rate on an unproven session; the holder re-sends its hop instead.
			deps.tuner.setLeaseView?.call(deps.tuner, {
				holds: sourceId =>
					this.leases.has(sourceId) ||
					this.releasing.has(sourceId) ||
					this.recoveryRunning.has(sourceId),
				resend: sourceId => this.resendHop(sourceId),
			})
		} catch (error: unknown) {
			// Parent captured every remover before effects. Cleanup failure cannot replace the
			// original exception; that parent's retained inventory can attempt the failed remover.
			try {
				this.dispose()
			} catch {
				/* retained by the external construction owner */
			}
			throw error
		}
	}

	private listen(
		emitter: object,
		event: string,
		listener: (...args: never[]) => void,
		install: () => void,
		remove: () => void,
	): void {
		const registration = new ConstructorListenerRegistration(
			install,
			remove,
			() => {
				if (!(emitter instanceof EventEmitter)) return false
				const listeners: readonly unknown[] = emitter.listeners(event)
				return !listeners.includes(listener)
			},
		)
		this.constructorListeners.push(registration)
		registration.register(this.deps.ownConstructorListener)
	}

	dispose(): void {
		this.deps.tuner.setLeaseView?.call(this.deps.tuner, null)
		let first: unknown
		let failed = false
		for (const registration of this.constructorListeners) {
			try {
				registration.remove()
			} catch (error: unknown) {
				if (!failed) first = error
				failed = true
			}
		}
		if (failed) throw first
	}

	holder(sourceId: string): Lease | undefined {
		return this.leases.get(sourceId)
	}

	/** The holder's priority: an acquire above it hands the lease over, at or below it is refused. */
	holderPriority(sourceId: string): number | undefined {
		return this.leases.has(sourceId)
			? (this.priorities.get(sourceId) ?? 0)
			: undefined
	}

	/**
	 * False from a seen disconnect or teardown until the source's next payload, so a TCP reconnect
	 * without data still reads false, and false for a source that never sent data (unreachable at boot
	 * emits no disconnect). That reads the manager's sample time, not an event, so none can be missed.
	 */
	isConnected(sourceId: string): boolean {
		if (this.linkLost.has(sourceId)) return false
		const activity = this.deps.sources.getStatus?.(sourceId)?.activity
		return activity ? activity.lastSampleAt !== null : true
	}

	acquire(
		jobId: string,
		sourceId: string,
		priority: number,
	): { ok: true; lease: Lease } | AcquireRefusal {
		const state = this.deps.tuner.getState(sourceId)
		if (!state || !this.deps.sources.isRtlTcpSource(sourceId)) {
			return {
				ok: false,
				code: "SCANNER_NO_TUNER_CONTROL",
				detail: `Source ${sourceId} has no rtl_tcp tuner control`,
			}
		}
		if (state.controlMode === "external") {
			return {
				ok: false,
				code: "SCANNER_SOURCE_BUSY",
				detail: "A tuner relay client controls the tuner",
				reason: "relay",
			}
		}
		if (this.releasing.has(sourceId)) {
			// The restore of the previous lease is still writing: a snapshot now would catch its last hop.
			return {
				ok: false,
				code: "SCANNER_SOURCE_BUSY",
				detail: "releasing",
				reason: "releasing",
			}
		}
		const current = this.leases.get(sourceId)
		if (current?.jobId === jobId) return { ok: true, lease: current }
		if (current) {
			if ((this.priorities.get(sourceId) ?? 0) >= priority) {
				return {
					ok: false,
					code: "SCANNER_SOURCE_BUSY",
					detail: `Lease held by scanner job ${current.jobId}`,
					reason: "held",
					holderJobId: current.jobId,
				}
			}
			if (!this.deps.canHandOver(current.jobId)) {
				return {
					ok: false,
					code: "SCANNER_SOURCE_BUSY",
					detail: "holder is starting",
					reason: "holder-starting",
					holderJobId: current.jobId,
				}
			}
			// Hand-over: the new job keeps the snapshot (§ 10.1 preempted-job row).
			// The verified tune does not carry over: the new holder writes its own hop.
			this.clearVerified(current)
			const lease: Lease = {
				sourceId,
				jobId,
				acquiredAt: this.now(),
				snapshot: { ...current.snapshot },
				changedFields: new Set(current.changedFields),
				verified: null,
				...(current.bandGain === true ? { bandGain: true } : {}),
			}
			if (this.adopted.has(current)) this.adopted.add(lease)
			this.lost.add(current)
			this.leases.set(sourceId, lease)
			this.priorities.set(sourceId, priority)
			void this.persist(lease)
			this.emit("lease-lost", current, "preempted-job")
			return { ok: true, lease }
		}
		const pending = this.recovering.get(sourceId)
		if (pending && !this.connected.has(sourceId)) {
			// Writes fail until the source connects; adopting now could drop the record on rollback.
			return {
				ok: false,
				code: "SCANNER_SOURCE_BUSY",
				detail: "recovery pending",
				reason: "recovery-pending",
			}
		}
		if (pending)
			return { ok: true, lease: this.adopt(pending, jobId, priority) }
		const lease: Lease = {
			sourceId,
			jobId,
			acquiredAt: this.now(),
			snapshot: this.snapshotOf(state),
			changedFields: new Set(),
		}
		this.takeGainRecovery(lease)
		this.leases.set(sourceId, lease)
		this.priorities.set(sourceId, priority)
		void this.persist(lease)
		this.log.info(
			{ sourceId, jobId, snapshot: lease.snapshot },
			"Tuner lease acquired",
		)
		return { ok: true, lease }
	}

	async retune(
		lease: Lease,
		jobTarget: {
			centreHz: number
			gainTenthsDb: number | null
			sampleRateHz: number | null
		},
		allowed?: () => boolean,
		currentVisit?: () => boolean,
	): Promise<PendingEpoch & { skipped?: true }> {
		// The latest hop's target, for a re-send on an unproven session (resendHop).
		if (this.leases.get(lease.sourceId) === lease && !this.lost.has(lease))
			this.hopTargets.set(lease, { ...jobTarget })
		this.retuning.set(lease, (this.retuning.get(lease) ?? 0) + 1)
		try {
			return await this.retuneHop(lease, jobTarget, allowed, currentVisit)
		} finally {
			const left = (this.retuning.get(lease) ?? 1) - 1
			if (left > 0) this.retuning.set(lease, left)
			else {
				this.retuning.delete(lease)
				// A retune that failed with the connection proves nothing: the check runs again.
				if (this.resendAsked.delete(lease))
					this.deps.tuner.requestAssert?.call(this.deps.tuner, lease.sourceId)
			}
		}
	}

	/**
	 * Assert rule 2 (the controller asks when the lease's source has a new session or a doubt and
	 * nothing proves its centre or rate): the holder re-sends its latest hop, the rate too while
	 * unproven. Nothing while a retune of the lease is running (its frames prove the session) or
	 * before the lease's first hop. Never throws.
	 */
	private resendHop(sourceId: string): void {
		const lease = this.leases.get(sourceId)
		if (!lease || this.lost.has(lease)) return
		const target = this.hopTargets.get(lease)
		if (!target) return
		if ((this.retuning.get(lease) ?? 0) > 0) {
			this.resendAsked.add(lease)
			return
		}
		// The acceptance is stale: the same centre must write.
		this.clearVerified(lease)
		// Through the holder when it can: a hop it did not send would start an epoch it does not
		// own, and its dwell would drop every block of it.
		let routed = false
		try {
			routed = lease.resend?.() === true
		} catch (err) {
			this.log.warn(
				{ err, sourceId, jobId: lease.jobId },
				"The lease holder's hop re-send failed; the arbiter re-sends it",
			)
		}
		if (routed) return
		void this.retune(lease, target).catch((err: unknown) => {
			this.log.warn(
				{ err, sourceId, jobId: lease.jobId },
				"Re-sending the lease's hop on an unproven connection failed",
			)
		})
	}

	private async retuneHop(
		lease: Lease,
		jobTarget: {
			centreHz: number
			gainTenthsDb: number | null
			sampleRateHz: number | null
		},
		allowed?: () => boolean,
		currentVisit?: () => boolean,
	): Promise<PendingEpoch & { skipped?: true }> {
		// A job gain wins; else the band gain of the centre; else the snapshot's gain after a band.
		const hopGain = this.hopGain(lease, jobTarget)
		const target = { ...jobTarget, gainTenthsDb: hopGain.gainTenthsDb }
		const agcRestore = hopGain.agcRestoreGain
		// Once a command starts, finish the retune; activity cannot leave a partial tuning.
		let writesStarted = false
		const guard = () => {
			if (currentVisit?.() === false)
				throw new WaveKitError("Sweep plan changed", "SCANNER_PLAN_CHANGED")
			if (!writesStarted && allowed && !allowed())
				throw new WaveKitError(
					"Automatic resume held by activity",
					"SCANNER_RESUME_HELD",
				)
		}
		guard()
		this.assertHeld(lease)
		const skipped = this.sameCentreNoOp(lease, target)
		if (skipped !== null) return { ...skipped, skipped: true }
		// A real write drops the previous acceptance. A throw leaves it clear so the retry writes.
		this.clearVerified(lease)
		const { sourceId } = lease
		const clock = this.deps.epochs(sourceId)
		if (!clock)
			throw new WaveKitError(
				`No spectrum engine for ${sourceId}`,
				"SCANNER_ENGINE_MISSING",
			)
		const s = this.deps.settings()
		const opts: TunerWriteOptions = { origin: "scanner", jobId: lease.jobId }
		let state = this.requireState(sourceId)
		let rateChanged = false
		// The hop commands the rate too whenever the ledger does not prove it on this session
		// (proven or settling; a job without its own rate re-sends the held one). An unknown rate
		// is a placeholder, so without a job rate it is never written (unverified).
		const rateUnknown = (state.unknownFields ?? []).includes("sampleRate")
		const rateUnproven = rateUnknown || this.rateUnproven(sourceId)
		const rateTarget =
			target.sampleRateHz ??
			(rateUnproven && !rateUnknown ? state.sampleRate : null)
		if (
			rateTarget !== null &&
			(rateTarget !== state.sampleRate || rateUnproven)
		) {
			const rateBefore = rateUnknown ? null : state.sampleRate
			await this.markChanged(lease, ["sampleRate"])
			this.assertHeld(lease)
			guard()
			clock.suppressExternal(true)
			try {
				writesStarted = true
				await this.deps.tuner.setSampleRate(sourceId, rateTarget, opts)
			} catch (err) {
				throw new WaveKitError(
					`Sample rate write failed: ${toError(err).message}`,
					"SCANNER_TUNER_WRITE",
					toError(err),
				)
			} finally {
				clock.suppressExternal(false)
			}
			this.assertHeld(lease)
			state = this.requireState(sourceId)
			// Re-sending the same rate starts no new stream, so the hop keeps its markers.
			rateChanged = rateBefore !== rateTarget
		}
		const fs = state.sampleRate
		// unknownFields values are placeholders (controller: gainMode "agc", gain 0), never a reason to skip a write.
		const unknown = new Set(state.unknownFields ?? [])
		const needsGainMode = unknown.has("gainMode") || state.gainMode !== "manual"
		const gainChange =
			target.gainTenthsDb !== null &&
			(needsGainMode ||
				unknown.has("gain") ||
				state.gain !== target.gainTenthsDb)
		// Persisted before the epoch and the first command: a crash mid-sequence keeps them for recovery.
		const changing: (keyof TunerFieldValues)[] = ["frequency"]
		if (gainChange)
			changing.push(
				...(needsGainMode
					? (["gainMode", "gain"] as const)
					: (["gain"] as const)),
			)
		if (agcRestore !== null) changing.push("gain", "gainMode")
		// Set before the first write: a failed hop may already have changed the gain.
		if (hopGain.bandGainAfter === true) lease.bandGain = true
		await this.markChanged(lease, changing)
		this.assertHeld(lease)
		guard()
		// The engine restarts the stream on a rate change and drops this hop's epoch, so no
		// marker would ever be expected for it: the hop runs unbracketed.
		const markers =
			s.sweep.markers && clock.markerSupported !== false && !rateChanged
		const { commandSample, bufferedSamples } = clock.sampleClock()
		const pending: PendingEpoch = {
			epoch: clock.allocateEpoch(),
			commandSample,
			bufferedSamples,
			settleSamples: Math.round(
				(s.sweep.settleMs[this.deps.link(sourceId)] * fs) / 1000,
			),
			expectMarker: markers,
			markerTimeoutSamples: Math.round((s.sweep.markerTimeoutMs * fs) / 1000),
			pllSettleSamples: Math.round((s.sweep.pllSettleMs * fs) / 1000),
			centreHz: target.centreHz,
			sampleRateHz: fs,
			gainKey:
				target.gainTenthsDb !== null
					? `m:${target.gainTenthsDb}`
					: agcRestore !== null
						? "agc"
						: gainKeyOf(state),
			// The engine labels the hop's samples from the ledger (by this hop's own receipt).
			tuningTrust: "unverified",
			centreChanged: target.centreHz !== clock.currentEpoch().centreHz,
		}
		// The hop's frequency receipt: the engine trusts the hop's samples only on a proof by it,
		// and a same-centre retune is skipped only while it is still the ledger's proof.
		const hopReceipt: { seq: number | null } = { seq: null }
		const onFrequencyReceipt = (receipt: TuningReceipt | null): void => {
			hopReceipt.seq = receipt?.seq ?? null
			try {
				clock.noteHopReceipt?.(pending.epoch, hopReceipt.seq)
			} catch {
				// A failing clock never breaks the socket callback (the hop then reads unverified).
			}
			if (lease.verified?.epoch === pending.epoch)
				lease.verified.frequencyReceipt = hopReceipt.seq
		}
		clock.suppressExternal(true)
		clock.submitEpoch(pending)
		let failure: unknown = null
		try {
			if (markers) {
				this.markerOpen.add(sourceId)
				guard()
				writesStarted = true
				await this.deps.tuner.setTestMode(sourceId, true, {
					origin: "scanner",
					accept: false,
				})
				this.assertHeld(lease)
			}
			guard()
			writesStarted = true
			await this.deps.tuner.setFrequency(sourceId, target.centreHz, {
				...opts,
				onReceipt: onFrequencyReceipt,
			})
			if (gainChange && target.gainTenthsDb !== null) {
				this.assertHeld(lease)
				if (needsGainMode) {
					guard()
					await this.deps.tuner.setGainMode(sourceId, "manual", opts)
					this.assertHeld(lease)
				}
				guard()
				await this.deps.tuner.setGain(sourceId, target.gainTenthsDb, opts)
			}
			if (agcRestore !== null) {
				// Gain first, AGC mode last (FIELDS_AGC_SNAPSHOT).
				this.assertHeld(lease)
				guard()
				await this.deps.tuner.setGain(sourceId, agcRestore, opts)
				this.assertHeld(lease)
				guard()
				await this.deps.tuner.setGainMode(sourceId, "agc", opts)
			}
		} catch (err) {
			failure = err
		} finally {
			if (markers) await this.testModeOff(sourceId)
			clock.suppressExternal(false)
		}
		if (failure !== null) {
			if (
				failure instanceof WaveKitError &&
				(failure.code === "SCANNER_LEASE_LOST" ||
					failure.code === "SCANNER_PLAN_CHANGED" ||
					failure.code === "SCANNER_RESUME_HELD")
			)
				throw failure
			throw new WaveKitError(
				`Retune failed: ${toError(failure).message}`,
				"SCANNER_TUNER_WRITE",
				toError(failure),
			)
		}
		if (hopGain.bandGainAfter === false) delete lease.bandGain
		if (hopGain.bandGainAfter === true && target.gainTenthsDb !== null)
			// The writes succeeded (or the gain was already there): report the band gain.
			this.deps.tuner.noteBandGainApplied?.(
				sourceId,
				target.gainTenthsDb,
				"scanner",
				target.centreHz,
			)
		const written = this.requireState(sourceId)
		lease.verified = {
			centreHz: target.centreHz,
			sampleRateHz: target.sampleRateHz,
			gainTenthsDb: target.gainTenthsDb,
			epoch: pending.epoch,
			frequencyReceipt: hopReceipt.seq,
		}
		this.accepted.set(lease, {
			frequency: written.frequency,
			sampleRate: written.sampleRate,
			gain: written.gain,
			gainMode: written.gainMode,
		})
		return pending
	}

	/** Job `tuner.agc` (sent once, inside the lease). */
	async setAgc(lease: Lease, enabled: boolean): Promise<void> {
		this.assertHeld(lease)
		await this.markChanged(lease, ["agcMode"])
		this.assertHeld(lease)
		await this.deps.tuner.setAgcMode(lease.sourceId, enabled, {
			origin: "scanner",
			jobId: lease.jobId,
		})
	}

	async release(
		lease: Lease,
		opts: { restore: boolean },
	): Promise<{ restored: string[]; unrestorable: string[] }> {
		const held =
			this.leases.get(lease.sourceId) === lease && !this.lost.has(lease)
		this.clearVerified(lease)
		this.lost.add(lease)
		if (!held) return { restored: [], unrestorable: [] }
		this.leases.delete(lease.sourceId)
		this.priorities.delete(lease.sourceId)
		this.releasing.add(lease.sourceId)
		try {
			return await this.releaseHeld(lease, opts)
		} finally {
			this.releasing.delete(lease.sourceId)
			// Assert trigger: an unproven centre or rate goes back to the held value (rule 3).
			this.deps.tuner.requestAssert?.call(this.deps.tuner, lease.sourceId)
		}
	}

	private async releaseHeld(
		lease: Lease,
		opts: { restore: boolean },
	): Promise<{ restored: string[]; unrestorable: string[] }> {
		const generation = this.operatorGeneration(lease.sourceId)
		const superseded = () =>
			generation !== this.operatorGeneration(lease.sourceId)
		// § 4.6: TEST_MODE 0 on every release of a held lease, before any restore.
		await this.testModeOff(lease.sourceId)
		let result: { restored: string[]; unrestorable: string[] } = {
			restored: [],
			unrestorable: [],
		}
		// Changed fields with a known snapshot value that this release leaves unrestored.
		let missed: string[] = [...lease.changedFields].filter(
			f => lease.snapshot[f] !== undefined,
		)
		if (opts.restore) {
			const r = await this.restoreFields(
				lease.sourceId,
				lease.snapshot,
				[...lease.changedFields],
				superseded,
				lease.jobId,
			)
			result = {
				restored: r.restored,
				unrestorable: [...r.unknown, ...r.failed],
			}
			missed = r.failed
		}
		if (
			!superseded() &&
			missed.length > 0 &&
			(opts.restore || this.adopted.has(lease))
		) {
			// The scan state is still on the tuner (a restore that failed, e.g. while the source is
			// disconnected, or a crashed sweep's record): recovery takes it back on the next connection,
			// after the controller's replay of the last hop (H4).
			const record = this.recordOf(lease)
			this.recovering.set(lease.sourceId, record)
			await this.deps
				.persistLease(lease.sourceId, record)
				.catch((err: unknown) => {
					this.log.warn(
						{ err, sourceId: lease.sourceId },
						"Re-persisting the crash recovery record failed",
					)
				})
			this.log.warn(
				{ sourceId: lease.sourceId, jobId: lease.jobId, missed },
				"Released a lease without a full restore; recovery re-queued for the next connection",
			)
		} else {
			await this.deps
				.persistLease(lease.sourceId, null)
				.catch((err: unknown) => {
					this.log.warn(
						{ err, sourceId: lease.sourceId },
						"Clearing the persisted lease failed",
					)
				})
		}
		this.log.info(
			{ sourceId: lease.sourceId, jobId: lease.jobId, ...result },
			"Tuner lease released",
		)
		return result
	}

	recoverPersistedLeases(persisted: PersistedLease[]): void {
		for (const lease of persisted) this.recovering.set(lease.sourceId, lease)
	}

	/** Since when nobody but the scanner touched the tuner (null while a relay holds control). */
	operatorIdleSince(sourceId: string): number | null {
		const { tuner } = this.deps
		const mode = tuner.getControlMode
			? tuner.getControlMode(sourceId)
			: tuner.getState(sourceId)?.controlMode
		if (mode === undefined || mode === "external") return null
		return this.lastOperatorAt.get(sourceId) ?? 0
	}

	/** § 10.4. `exceptJobId`: the job asking, never counted among `scannerJobs`. */
	impact(
		sourceId: string,
		spec: NormalisedJobSpec,
		exceptJobId?: string,
	): Impact {
		const { liveDemod, digitalVoice, decoders } = this.deps.impactSources
		const statuses = decoders.getAllStatus()
		const onSource = statuses.filter(
			s => s.sourceId === sourceId && s.owner !== "scanner",
		)
		const ids = new Set(onSource.map(s => s.id))
		const live = liveDemod?.getStatus()
		const dv = digitalVoice?.getStatus()
		const state = this.deps.tuner.getState(sourceId)
		const unknown = new Set(state?.unknownFields ?? [])
		const changes: (keyof TunerFieldValues)[] = ["frequency"]
		if (spec.tuner.sampleRateHz !== null) changes.push("sampleRate")
		if (spec.tuner.gainTenthsDb !== null) changes.push("gainMode", "gain")
		if (spec.tuner.agc !== null) changes.push("agcMode")
		return {
			liveAudioClients:
				live?.running && live.sourceId === sourceId ? live.clientCount : 0,
			digitalVoiceListeners: (dv?.decoders ?? [])
				.filter(d => ids.has(d.decoderId))
				.reduce((sum, d) => sum + d.clientCount, 0),
			runningDecoders: onSource
				.filter(s => s.running && !s.suspended)
				.map(s => s.id),
			pinnedDecoders: onSource
				.filter(s => s.startMode === "operator")
				.map(s => s.id),
			scannerJobs: this.deps.scannerJobsOn(sourceId, exceptJobId),
			unrestorable: changes.filter(f => unknown.has(f)),
		}
	}

	/**
	 * The source's tuning is no longer trusted (an untracked retune or a host-centre mismatch):
	 * the holder's next retune writes, even for the same centre (R 1.2).
	 */
	distrust(sourceId: string): void {
		this.clearVerified(sourceId)
	}

	// === internals ===

	/**
	 * The current epoch's pending record, with no settle and no new epoch. Used when a
	 * same-centre retune writes nothing (R 1.2).
	 */
	private pendingOfCurrent(epoch: {
		epoch: number
		startSample: number | null
		centreHz: number
		sampleRateHz: number
		gainKey: string
		tuningTrust: PendingEpoch["tuningTrust"]
	}): PendingEpoch {
		return {
			epoch: epoch.epoch,
			commandSample: epoch.startSample ?? 0,
			bufferedSamples: 0,
			settleSamples: 0,
			expectMarker: false,
			markerTimeoutSamples: 0,
			pllSettleSamples: 0,
			centreHz: epoch.centreHz,
			sampleRateHz: epoch.sampleRateHz,
			gainKey: epoch.gainKey,
			tuningTrust: epoch.tuningTrust,
			centreChanged: false,
		}
	}

	/**
	 * Gain and gain mode must be known and not declared-only, or we write (frequency and rate are
	 * the ledger's to prove; gain never gates trust but a skip must not leave a gain unwritten).
	 */
	private listsBlockSkip(state: TunerState): boolean {
		const watched = ["gain", "gainMode"] as const
		for (const list of [state.unknownFields, state.declaredOnlyFields]) {
			if (list === undefined) continue
			if (!Array.isArray(list)) return true
			for (const field of watched) if (list.includes(field)) return true
		}
		return false
	}

	/** The source manager's tuning ledger, or null (a test double without one). */
	private ledger(): Pick<TuningLedger, "fieldState"> | null {
		try {
			return this.deps.sources.tuningLedger ?? null
		} catch {
			return null
		}
	}

	/** The sample rate is not proven or settling on the live session (no ledger: unproven). */
	private rateUnproven(sourceId: string): boolean {
		const ledger = this.ledger()
		if (!ledger) return true
		try {
			const rate = ledger.fieldState(sourceId).sampleRate
			return rate.state !== "proven" && rate.state !== "settling"
		} catch {
			return true
		}
	}

	/**
	 * Same-centre no-op (R 1.2). Returns the current epoch only when every acceptance check
	 * holds. Any missing, throwing, stale or mismatched input returns null so the caller
	 * takes today's write path.
	 */
	private sameCentreNoOp(
		lease: Lease,
		target: {
			centreHz: number
			gainTenthsDb: number | null
			sampleRateHz: number | null
		},
	): PendingEpoch | null {
		try {
			const verified = lease.verified ?? null
			if (verified === null) return null
			if (
				verified.centreHz !== target.centreHz ||
				verified.sampleRateHz !== target.sampleRateHz ||
				verified.gainTenthsDb !== target.gainTenthsDb
			)
				return null
			const clock = this.deps.epochs(lease.sourceId)
			if (!clock) return null
			const epoch = clock.currentEpoch()
			if (epoch.startSample === null) return null
			if (epoch.centreHz !== verified.centreHz) return null
			// The ledger's live proof of the centre is this hop's own receipt (none since, no doubt,
			// same session), and the rate is proven: nothing to write.
			const ledger = this.ledger()
			if (!ledger || verified.frequencyReceipt === null) return null
			const fields = ledger.fieldState(lease.sourceId)
			if (fields.frequency.state !== "proven") return null
			if (fields.frequency.receipt !== verified.frequencyReceipt) return null
			if (fields.sampleRate.state !== "proven") return null
			const state = this.deps.tuner.getState(lease.sourceId)
			if (!state) return null
			if (state.controlMode !== "internal") return null
			if (this.listsBlockSkip(state)) return null
			if (state.frequency !== verified.centreHz) return null
			if (fields.sampleRate.value !== state.sampleRate) return null
			if (
				target.sampleRateHz !== null &&
				state.sampleRate !== target.sampleRateHz
			)
				return null
			if (target.gainTenthsDb !== null && state.gain !== target.gainTenthsDb)
				return null
			if (target.gainTenthsDb !== null && state.gainMode !== "manual")
				return null
			const accepted = this.accepted.get(lease)
			if (accepted === undefined) return null
			if (state.frequency !== accepted.frequency) return null
			if (state.sampleRate !== accepted.sampleRate) return null
			if (state.gain !== accepted.gain) return null
			if (state.gainMode !== accepted.gainMode) return null
			return this.pendingOfCurrent(epoch)
		} catch {
			return null
		}
	}

	/**
	 * Per-band gain of one hop. A job gain is written as today. Without one, a band gain for
	 * the centre is written; with none ("keep" or no entry) after a band gain in this lease,
	 * the snapshot's gain mode and gain go back; else gain is left alone. A failing lookup
	 * counts as "keep" (the controller already answers null on failure).
	 */
	private hopGain(
		lease: Lease,
		target: { centreHz: number; gainTenthsDb: number | null },
	): HopGain {
		const keep: HopGain = {
			gainTenthsDb: target.gainTenthsDb,
			agcRestoreGain: null,
			bandGainAfter: undefined,
		}
		if (target.gainTenthsDb !== null) return keep
		const lookup = this.deps.tuner.bandGainFor
		let band: number | null = null
		if (lookup !== undefined) {
			try {
				band = lookup.call(this.deps.tuner, lease.sourceId, target.centreHz)
			} catch {
				band = null
			}
		}
		const { gainMode, gain } = lease.snapshot
		// An unknown snapshot gain or mode (e.g. after a core restart) cannot be put back, so
		// no band gain goes on either; release reports the fields as unrestorable.
		if (gain === undefined || gainMode === undefined) return keep
		if (band !== null)
			return { gainTenthsDb: band, agcRestoreGain: null, bandGainAfter: true }
		if (lease.bandGain !== true) return keep
		return gainMode === "manual"
			? { gainTenthsDb: gain, agcRestoreGain: null, bandGainAfter: false }
			: { gainTenthsDb: null, agcRestoreGain: gain, bandGainAfter: false }
	}

	private clearVerified(leaseOrSource: Lease | string): void {
		const lease =
			typeof leaseOrSource === "string"
				? this.leases.get(leaseOrSource)
				: leaseOrSource
		if (lease === undefined) return
		lease.verified = null
		this.accepted.delete(lease)
	}

	private requireState(sourceId: string): TunerState {
		const state = this.deps.tuner.getState(sourceId)
		if (!state)
			throw new WaveKitError(
				`Tuner source ${sourceId} is gone`,
				"SCANNER_NO_TUNER_CONTROL",
			)
		return state
	}

	private assertHeld(lease: Lease): void {
		if (this.lost.has(lease) || this.leases.get(lease.sourceId) !== lease) {
			throw new WaveKitError(
				`Tuner lease for ${lease.sourceId} was lost`,
				"SCANNER_LEASE_LOST",
			)
		}
	}

	private snapshotOf(state: TunerState): Partial<TunerFieldValues> {
		const unknown = new Set(state.unknownFields ?? [])
		const snapshot: Partial<TunerFieldValues> = {}
		if (!unknown.has("frequency")) snapshot.frequency = state.frequency
		if (!unknown.has("sampleRate")) snapshot.sampleRate = state.sampleRate
		if (!unknown.has("gainMode")) snapshot.gainMode = state.gainMode
		if (!unknown.has("gain")) snapshot.gain = state.gain
		if (!unknown.has("agcMode")) snapshot.agcMode = state.agcMode
		return snapshot
	}

	/** Adds fields about to be written and persists the lease (awaited) when the set grew. */
	private async markChanged(
		lease: Lease,
		fields: (keyof TunerFieldValues)[],
	): Promise<void> {
		const before = lease.changedFields.size
		for (const field of fields) lease.changedFields.add(field)
		if (lease.changedFields.size > before) await this.persist(lease)
	}

	private recordOf(lease: Lease): PersistedLease {
		return {
			sourceId: lease.sourceId,
			jobId: lease.jobId,
			acquiredAt: lease.acquiredAt,
			snapshot: { ...lease.snapshot },
			changedFields: [...lease.changedFields],
		}
	}

	/** Never rejects: a failed persist is logged. */
	private async persist(lease: Lease): Promise<void> {
		await this.deps
			.persistLease(lease.sourceId, this.recordOf(lease))
			.catch((err: unknown) => {
				this.log.warn(
					{ err, sourceId: lease.sourceId },
					"Persisting the tuner lease failed",
				)
			})
	}

	/** Never accepted state, so idempotent; the setTestMode call itself is issued synchronously. */
	private async testModeOff(sourceId: string): Promise<void> {
		try {
			await this.deps.tuner.setTestMode(sourceId, false, {
				origin: "scanner",
				accept: false,
			})
			this.markerOpen.delete(sourceId)
		} catch (err) {
			this.log.error(
				{ err, sourceId },
				"TEST_MODE 0 failed; the engine reports stuckTestMode if counters persist",
			)
		}
	}

	private async restoreFields(
		sourceId: string,
		snapshot: Partial<TunerFieldValues>,
		changed: (keyof TunerFieldValues)[],
		abort: () => boolean = () => false,
		jobId?: string,
	): Promise<{ restored: string[]; unknown: string[]; failed: string[] }> {
		const restored: string[] = []
		const unknown: string[] = []
		const failed: string[] = []
		const opts: TunerWriteOptions = {
			origin: "scanner",
			restore: true,
			...(jobId !== undefined ? { jobId } : {}),
		}
		const tuner = this.deps.tuner
		const order = snapshot.gainMode === "agc" ? FIELDS_AGC_SNAPSHOT : FIELDS
		for (const field of order) {
			if (!changed.includes(field)) continue
			const value = snapshot[field]
			if (value === undefined) {
				unknown.push(field)
				continue
			}
			if (abort()) break
			try {
				switch (field) {
					case "sampleRate":
						await tuner.setSampleRate(sourceId, value as number, opts)
						break
					case "frequency":
						await tuner.setFrequency(sourceId, value as number, opts)
						break
					case "gainMode":
						await tuner.setGainMode(
							sourceId,
							value as TunerFieldValues["gainMode"],
							opts,
						)
						break
					case "gain":
						await tuner.setGain(sourceId, value as number, opts)
						break
					case "agcMode":
						await tuner.setAgcMode(sourceId, value as boolean, opts)
						break
				}
				restored.push(field)
			} catch (err) {
				this.log.warn(
					{ err, sourceId, field },
					"Restoring a tuner field failed",
				)
				failed.push(field)
			}
		}
		return { restored, unknown, failed }
	}

	private lose(lease: Lease, reason: LeaseLostReason, command?: string): void {
		if (this.leases.get(lease.sourceId) !== lease) return
		this.clearVerified(lease)
		this.leases.delete(lease.sourceId)
		this.priorities.delete(lease.sourceId)
		this.lost.add(lease)
		void this.deps.persistLease(lease.sourceId, null).catch((err: unknown) => {
			this.log.warn(
				{ err, sourceId: lease.sourceId },
				"Clearing the persisted lease failed",
			)
		})
		const gainRestore = this.queueGainRecovery(lease, reason, command)
		this.log.warn(
			{ sourceId: lease.sourceId, jobId: lease.jobId, reason, gainRestore },
			gainRestore
				? "Tuner lease lost; only the operator's gain goes back"
				: "Tuner lease lost; no restore",
		)
		this.emit("lease-lost", lease, reason)
		if (gainRestore && reason === "preempted-operator")
			this.runGainRecovery(lease.sourceId)
	}

	/**
	 * B1: a lease that put a band gain on the tuner and is lost to a write that is not a gain
	 * or gain mode choice owes the operator their gain mode and gain. True when queued.
	 */
	private queueGainRecovery(
		lease: Lease,
		reason: LeaseLostReason,
		command: string | undefined,
	): boolean {
		if (lease.bandGain !== true) return false
		if (command !== undefined && GAIN_CHOICE_COMMANDS.has(command)) return false
		const { gainMode, gain } = lease.snapshot
		if (gainMode === undefined || gain === undefined) return false
		const fields = (["gainMode", "gain"] as const).filter(f =>
			lease.changedFields.has(f),
		)
		if (fields.length === 0) return false
		const count = this.deps.tuner.gainChoiceCount
		// A relay's own gain choices are visible only through the counter: none, no record.
		if (count === undefined && reason === "preempted-relay") return false
		this.gainRecovery.set(lease.sourceId, {
			snapshot: { gainMode, gain },
			fields,
			choices:
				count === undefined
					? null
					: count.call(this.deps.tuner, lease.sourceId),
		})
		return true
	}

	/** An operator or relay gain choice since the record was made: theirs stands. */
	private gainChosenSince(sourceId: string, record: GainRecovery): boolean {
		const count = this.deps.tuner.gainChoiceCount
		return (
			record.choices !== null &&
			count !== undefined &&
			count.call(this.deps.tuner, sourceId) > record.choices
		)
	}

	/**
	 * A new lease on a source that still owes a gain restore snapshots the operator's gain,
	 * not the band gain left on the tuner, and puts it back on release.
	 */
	private takeGainRecovery(lease: Lease): void {
		const record = this.gainRecovery.get(lease.sourceId)
		if (record === undefined) return
		this.gainRecovery.delete(lease.sourceId)
		if (this.gainChosenSince(lease.sourceId, record)) return
		lease.snapshot.gainMode = record.snapshot.gainMode
		lease.snapshot.gain = record.snapshot.gain
		for (const field of record.fields) lease.changedFields.add(field)
		lease.bandGain = true
	}

	/**
	 * Runs the source's owed gain restore (origin "scanner", deferred out of the listener that
	 * queued it). A failed write keeps the record for the next return of control or
	 * connection; an operator gain choice or a new lease drops it.
	 */
	private runGainRecovery(sourceId: string): void {
		const record = this.gainRecovery.get(sourceId)
		if (record === undefined || this.gainRecoveryRunning.has(sourceId)) return
		if (this.leases.has(sourceId) || this.releasing.has(sourceId)) return
		if (this.gainChosenSince(sourceId, record)) {
			this.gainRecovery.delete(sourceId)
			this.log.info(
				{ sourceId },
				"An operator gain choice replaced the gain restore owed after a lost lease",
			)
			return
		}
		const superseded = () =>
			this.gainRecovery.get(sourceId) !== record ||
			this.leases.has(sourceId) ||
			this.gainChosenSince(sourceId, record)
		this.gainRecoveryRunning.add(sourceId)
		// A new lease waits ("releasing") so it never snapshots a half-restored gain.
		this.releasing.add(sourceId)
		const run = Promise.resolve().then(() =>
			this.restoreFields(sourceId, record.snapshot, record.fields, superseded),
		)
		this.deps.tuner.holdBandGainFor?.call(this.deps.tuner, sourceId, run)
		void run
			.then(
				r => {
					if (superseded()) {
						if (this.gainRecovery.get(sourceId) === record)
							this.gainRecovery.delete(sourceId)
						return
					}
					if (r.failed.length > 0) {
						this.log.warn(
							{ sourceId, failed: r.failed },
							"Putting the operator's gain back failed; retried when control or the connection returns",
						)
						return
					}
					this.gainRecovery.delete(sourceId)
					this.log.info(
						{ sourceId, restored: r.restored },
						"Put the operator's gain back after a lost lease",
					)
				},
				(err: unknown) => {
					this.log.error({ err, sourceId }, "Gain restore failed")
				},
			)
			.finally(() => {
				this.gainRecoveryRunning.delete(sourceId)
				this.releasing.delete(sourceId)
			})
	}

	/** Orders takeovers on this source even if they share a clock tick. */
	operatorGeneration(sourceId: string): number {
		return this.operatorGenerations.get(sourceId) ?? 0
	}

	private operatorTakeover(sourceId: string, relay = false): void {
		const next = this.operatorGeneration(sourceId) + 1
		this.operatorGenerations.set(sourceId, next)
		this.emit("operator-takeover", sourceId)
		// A pending restore also loses to a live takeover. A relay already
		// present before first payload still defers boot recovery.
		if (relay && !this.connected.has(sourceId) && !this.linkLost.has(sourceId))
			return
		if (!this.recovering.delete(sourceId)) return
		void this.deps
			.persistLease(sourceId, null)
			.catch((err: unknown) =>
				this.log.warn({ err, sourceId }, "Clearing superseded recovery failed"),
			)
		this.emit("recovered", sourceId, { restored: [], unrestorable: [] })
	}

	private readonly onCommandSent = (
		sourceId: string,
		command: string,
		_value: number,
		origin?: TunerCommandOrigin,
	): void => {
		if (origin === "scanner") return
		// Any write the scanner did not make (operator, config, replay) ends the acceptance (R 1.2).
		this.clearVerified(sourceId)
		// WG11: configured tuning written on connect is neither an operator nor a preemption.
		if (origin === "config") return
		if (origin === "replay") {
			this.emit("replay", sourceId)
			return
		}
		this.lastOperatorAt.set(sourceId, this.now())
		this.operatorTakeover(sourceId)
		const lease = this.leases.get(sourceId)
		if (lease) this.lose(lease, "preempted-operator", command)
	}

	private readonly onControlMode = (
		sourceId: string,
		mode: TunerControlMode,
	): void => {
		// Any control-mode change, including the return to internal, drops acceptance.
		this.clearVerified(sourceId)
		this.lastOperatorAt.set(sourceId, this.now())
		if (mode === "internal") {
			// Control is back: retry a recovery the relay blocked and close a marker it kept open.
			if (
				!this.deps.sources.isRtlTcpSource(sourceId) ||
				!this.connected.has(sourceId)
			) {
				return
			}
			if (!this.startRecovery(sourceId) && this.markerOpen.has(sourceId)) {
				void this.testModeOff(sourceId)
			}
			this.runGainRecovery(sourceId)
			return
		}
		this.operatorTakeover(sourceId, true)
		const lease = this.leases.get(sourceId)
		if (lease) this.lose(lease, "preempted-relay")
	}

	private readonly onDisconnected = (sourceId: string): void => {
		this.clearVerified(sourceId)
		this.connected.delete(sourceId)
		this.linkLost.add(sourceId)
		this.emit("source-down", sourceId)
	}

	/** "removed" (teardown, also on reconnect) and "source-removed" (gone for good): no longer connected. */
	private readonly onRemoved = (sourceId: string): void => {
		this.clearVerified(sourceId)
		this.connected.delete(sourceId)
		this.linkLost.add(sourceId)
	}

	private readonly onPayloadStarted = (sourceId: string): void => {
		// A payload restart is a new connection: the previous acceptance is stale.
		this.clearVerified(sourceId)
		this.connected.add(sourceId)
		this.linkLost.delete(sourceId)
		if (this.deps.sources.resumeKind?.(sourceId) === "plain") {
			this.settlePlainResume(sourceId)
			this.emit("source-up", sourceId, { plainResume: true })
			return
		}
		// recover() sends TEST_MODE 0 as its first step.
		if (
			this.deps.sources.isRtlTcpSource(sourceId) &&
			!this.startRecovery(sourceId) &&
			(this.markerOpen.has(sourceId) || this.leases.has(sourceId))
		) {
			// A connection dropped mid-bracket can leave the dongle in test mode; replay never clears it.
			void this.testModeOff(sourceId)
		}
		if (this.deps.tuner.getState(sourceId)?.controlMode === "internal")
			this.runGainRecovery(sourceId)
		this.emit("source-up", sourceId)
	}

	/**
	 * First payload after a plain resume of a paused feed: another client may have retuned the
	 * receiver during the pause, so no centre, rate, gain mode or gain goes back. A recovery queued
	 * for the source is settled without writing (its snapshot is the pre-pause tuning; "recovered"
	 * fires with every field unrestorable, so boot-resumed jobs continue), an owed gain restore is
	 * dropped, and a held lease forgets its snapshot (its release restores nothing it cannot know).
	 * "source-up" carries `plainResume`: the job holding the lease stays paused without hopping
	 * (paused(resumed-without-retune)) until the operator resumes it. TEST_MODE 0 still goes out
	 * where a marker may be open: it is the scanner's own marker, not the operator's tuning.
	 */
	private settlePlainResume(sourceId: string): void {
		const rtl = this.deps.sources.isRtlTcpSource(sourceId)
		const persisted = this.recovering.get(sourceId)
		const lease = this.leases.get(sourceId)
		if (
			rtl &&
			(this.markerOpen.has(sourceId) || lease !== undefined || persisted)
		)
			void this.testModeOff(sourceId)
		if (this.gainRecovery.delete(sourceId))
			this.log.info(
				{ sourceId },
				"Plain resume: dropped the gain restore owed after a lost lease",
			)
		if (lease) {
			for (const field of FIELDS) delete lease.snapshot[field]
			void this.persist(lease)
			this.log.info(
				{ sourceId, jobId: lease.jobId },
				"Plain resume: the held lease's pre-pause snapshot is no longer known",
			)
		}
		if (!persisted || this.recoveryRunning.has(sourceId)) return
		this.recovering.delete(sourceId)
		const fields = [...new Set([...persisted.changedFields, "frequency"])]
		const result = { restored: [] as string[], unrestorable: fields }
		this.log.info(
			{ sourceId, jobId: persisted.jobId, unrestorable: fields },
			"Plain resume: dropped the queued lease recovery without writing its pre-pause tuning",
		)
		void this.deps
			.persistLease(sourceId, null)
			.catch((err: unknown) => {
				this.log.warn({ err, sourceId }, "Clearing the recovered lease failed")
			})
			.then(() => {
				try {
					this.emit("recovered", sourceId, result)
				} catch (err) {
					this.log.error({ err, sourceId }, "A recovered listener failed")
				}
			})
	}

	/** Starts the pending recovery of a source; false when there is none or one is running. */
	private startRecovery(sourceId: string): boolean {
		const persisted = this.recovering.get(sourceId)
		if (!persisted || this.recoveryRunning.has(sourceId)) return false
		this.recoveryRunning.add(sourceId)
		void this.recover(persisted)
			.catch((err: unknown) => {
				this.log.error({ err, sourceId }, "Lease recovery failed")
			})
			.finally(() => {
				this.recoveryRunning.delete(sourceId)
				this.deps.tuner.requestAssert?.call(this.deps.tuner, sourceId)
			})
		return true
	}

	/**
	 * A job acquiring a source whose crash recovery has not run takes the persisted lease over:
	 * its release restores the pre-crash state, and recover() leaves the source alone.
	 */
	private adopt(
		persisted: PersistedLease,
		jobId: string,
		priority: number,
	): Lease {
		const { sourceId } = persisted
		this.recovering.delete(sourceId)
		const lease: Lease = {
			sourceId,
			jobId,
			acquiredAt: this.now(),
			snapshot: { ...persisted.snapshot },
			// Frequency always, as in recover(): the stale last hop is the H4 hazard.
			changedFields: new Set([...persisted.changedFields, "frequency"]),
			// The crashed sweep's gain may still be on the tuner: with a band table, a later
			// hop without a gain of its own puts the snapshot's gain back.
			...(this.deps.tuner.bandGainFor !== undefined &&
			persisted.changedFields.includes("gain")
				? { bandGain: true }
				: {}),
		}
		this.takeGainRecovery(lease)
		this.adopted.add(lease)
		this.leases.set(sourceId, lease)
		this.priorities.set(sourceId, priority)
		void this.persist(lease)
		this.log.info(
			{
				sourceId,
				jobId,
				crashedJobId: persisted.jobId,
				snapshot: lease.snapshot,
			},
			"Tuner lease acquired; adopted the persisted lease of a crashed sweep",
		)
		// Recovery is settled (the holder restores on release); deferred so no listener runs inside acquire.
		const result = { restored: [] as string[], unrestorable: [] as string[] }
		queueMicrotask(() => {
			try {
				this.emit("recovered", sourceId, result)
			} catch (err) {
				this.log.error({ err, sourceId }, "A recovered listener failed")
			}
			// A "recovered" listener may drop its copy of the persisted lease; the holder's must stay.
			if (this.leases.get(sourceId) === lease) void this.persist(lease)
		})
		return lease
	}

	private async recover(persisted: PersistedLease): Promise<void> {
		const { sourceId } = persisted
		// A lease that adopted the record owns its restore and its persistence from then on.
		const superseded = () =>
			this.recovering.get(sourceId) !== persisted || this.leases.has(sourceId)
		if (superseded()) return
		await this.testModeOff(sourceId)
		// Frequency always: a stale last-hop centre is the H4 hazard, whatever changedFields says.
		const fields = new Set<keyof TunerFieldValues>([
			...persisted.changedFields,
			"frequency",
		])
		const r = await this.restoreFields(
			sourceId,
			persisted.snapshot,
			[...fields],
			superseded,
			persisted.jobId,
		)
		if (superseded()) return
		if (r.failed.length > 0) {
			// A write failed (for example relay control): the record stays in `recovering`, and the
			// next connection or the return of control retries. Unknown snapshot values can never be
			// written, so they alone never cause a retry.
			return
		}
		this.recovering.delete(sourceId)
		const result = { restored: r.restored, unrestorable: r.unknown }
		await this.deps
			.persistLease(persisted.sourceId, null)
			.catch((err: unknown) => {
				this.log.warn(
					{ err, sourceId: persisted.sourceId },
					"Clearing the recovered lease failed",
				)
			})
		this.log.info(
			{ sourceId: persisted.sourceId, jobId: persisted.jobId, ...result },
			"Restored the tuner after a crash during a sweep",
		)
		this.emit("recovered", persisted.sourceId, result)
	}
}
