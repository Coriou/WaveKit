/**
 * Scan job lifecycle (spec § 10.1) as a pure transition function. Actions are those of a sweep;
 * in-window jobs run the same table without the lease rows (`actionsForMode`).
 */
import type {
	CancelReason,
	FailReason,
	JobState,
	PauseReason,
	ScanMode,
} from "./types.js"

export type JobEvent =
	| { type: "start" }
	| { type: "create-rejected" }
	| { type: "engine-ready" }
	| { type: "tuner-error" }
	| { type: "engine-failed" }
	| { type: "hold" }
	| { type: "hold-done" }
	| { type: "pause" }
	| { type: "rest-write" }
	| { type: "relay-external" }
	| { type: "preempted-job" }
	| { type: "preemptor-lost" }
	/** `feedPaused`: the operator paused the receiver feed (SourceManager.pause), no dropout. */
	| { type: "source-down"; feedPaused?: boolean }
	/**
	 * `plain`: a plain resume of a paused feed (SourceManager.resumeKind "plain"): another client may
	 * have retuned the receiver, so a sweep parks in paused(resumed-without-retune) instead of hopping,
	 * as does a sweep that would otherwise reacquire the tuner on its own (preempted-*, core-restart).
	 */
	| { type: "source-up"; plain?: boolean }
	| { type: "preemptor-idle"; impactGrew: boolean; current?: () => boolean }
	| { type: "resume"; takeover: boolean; current?: () => boolean }
	/** `reason`: the core cancelled it (an identify on a paused feed); absent for the operator. */
	| { type: "cancel"; reason?: CancelReason }
	| { type: "stop-condition" }
	| { type: "source-removed" }
	| { type: "boot" }

export type JobAction =
	| "acquire-lease"
	| "release-lease"
	| "restore"
	| "hold-decoders"
	| "release-decoders"
	| "stop-probes"
	| "open-engine"
	| "resend-hop"
	| "report-impact"

type JobReason = PauseReason | FailReason | CancelReason
type From = { state: JobState; reason?: JobReason }
type Result =
	| { state: JobState; reason?: JobReason; actions: JobAction[] }
	| { invalid: true }

const INVALID: Result = { invalid: true }
const TERMINAL: ReadonlySet<JobState> = new Set([
	"completed",
	"cancelled",
	"failed",
])
const LEASE_ACTIONS: ReadonlySet<JobAction> = new Set([
	"acquire-lease",
	"release-lease",
	"restore",
	"hold-decoders",
	"release-decoders",
	"resend-hop",
])

export function isTerminal(state: JobState): boolean {
	return TERMINAL.has(state)
}

/** In-window jobs never touch the tuner or the decoder hold (§ 10.1, § 10.3). */
export function actionsForMode(
	mode: ScanMode,
	actions: JobAction[],
): JobAction[] {
	return mode === "sweep"
		? [...actions]
		: actions.filter(a => !LEASE_ACTIONS.has(a))
}

function to(state: JobState, actions: JobAction[], reason?: JobReason): Result {
	return reason === undefined ? { state, actions } : { state, reason, actions }
}

function holdsLease(s: From): boolean {
	if (s.state === "starting" || s.state === "running" || s.state === "holding")
		return true
	return (
		s.state === "paused" &&
		(s.reason === "operator" ||
			s.reason === "source-down" ||
			s.reason === "resumed-without-retune")
	)
}

/**
 * Ending a job. Only a lease holder restores and releases the lease and its decoder hold. A paused
 * job without the lease (preempted-*, resume-blocked, core-restart) gets stop-probes only: a
 * preempted-job job may still hold its own decoder hold (DecoderManager keys holds by holder,
 * Task 29), which Task 35's terminal teardown drops; the running preemptor's hold is its own key
 * and stays (§ 10.4).
 */
function endActions(s: From): JobAction[] {
	if (s.state === "pending") return []
	return holdsLease(s)
		? ["stop-probes", "restore", "release-lease", "release-decoders"]
		: ["stop-probes"]
}

/**
 * A lease lost while paused: the operator's pause never auto-resumes (it stays
 * `paused(operator)` without the lease), nor does a sweep held after a plain resume (it stays
 * `paused(resumed-without-retune)`, its decoder hold already released); a source-down pause becomes
 * the preemption. Probes are already stopped in all three.
 */
function pausedLeaseLost(
	s: From,
	lost: "preempted-operator" | "preempted-relay",
): Result {
	if (s.state !== "paused") return INVALID
	if (s.reason === "operator")
		return to("paused", ["release-lease", "release-decoders"], "operator")
	if (s.reason === "resumed-without-retune")
		return to("paused", ["release-lease"], "resumed-without-retune")
	if (s.reason === "source-down")
		return to("paused", ["release-lease", "release-decoders"], lost)
	return INVALID
}

/**
 * Runner context the table cannot see. `leaseHeld: false` marks a sweep whose
 * lease was revoked while it stayed `paused(operator)`: its resume re-acquires the lease.
 */
export interface TransitionContext {
	leaseHeld?: boolean
	engineOpened?: boolean
}

export function transition(
	s: From,
	e: JobEvent,
	ctx: TransitionContext = {},
): Result {
	if (TERMINAL.has(s.state)) return INVALID
	const active = s.state === "running" || s.state === "holding"
	const pausedFor = (reason: PauseReason): boolean =>
		s.state === "paused" && s.reason === reason
	const preempted =
		pausedFor("preempted-operator") ||
		pausedFor("preempted-relay") ||
		pausedFor("preempted-job")
	switch (e.type) {
		case "start":
			return s.state === "pending"
				? to("starting", ["acquire-lease", "hold-decoders", "open-engine"])
				: INVALID
		case "create-rejected":
			return s.state === "pending" ? to("failed", [], "invalid") : INVALID
		case "engine-ready":
			return s.state === "starting" ? to("running", []) : INVALID
		case "tuner-error":
			// A first retune can fail mid-sequence (rate written, frequency refused): restore what was
			// written; a failed restore is re-queued for the next connection (H4). No-op without a lease.
			return s.state === "starting"
				? to(
						"failed",
						["restore", "release-lease", "release-decoders"],
						"tuner-unavailable",
					)
				: INVALID
		case "engine-failed":
			return to("failed", endActions(s), "tuner-unavailable")
		case "hold":
			return s.state === "running" ? to("holding", []) : INVALID
		case "hold-done":
			return s.state === "holding" ? to("running", []) : INVALID
		case "pause":
			return preempted
				? to("paused", ["stop-probes", "release-decoders"], "operator")
				: active
					? to("paused", ["stop-probes"], "operator")
					: INVALID
		case "rest-write":
			return active
				? to(
						"paused",
						["stop-probes", "release-lease", "release-decoders"],
						"preempted-operator",
					)
				: pausedLeaseLost(s, "preempted-operator")
		case "relay-external":
			return active
				? to(
						"paused",
						["stop-probes", "release-lease", "release-decoders"],
						"preempted-relay",
					)
				: pausedLeaseLost(s, "preempted-relay")
		case "preempted-job":
			if (active)
				return to("paused", ["stop-probes", "release-lease"], "preempted-job")
			// the arbiter hands the lease over from a paused holder too; probes are already stopped.
			// A sweep held after a plain resume stays held: it is no waiter, so the preemptor's end
			// never hops it again (only the operator's Resume scan does).
			if (pausedFor("resumed-without-retune"))
				return to("paused", ["release-lease"], "resumed-without-retune")
			if (pausedFor("operator"))
				return to("paused", ["release-lease"], "operator")
			return pausedFor("source-down")
				? to("paused", ["release-lease"], "preempted-job")
				: INVALID
		case "preemptor-lost":
			// The successor has its own decoder key or the transfer ended.
			if (pausedFor("operator"))
				return to("paused", ["release-decoders"], "operator")
			return pausedFor("preempted-job")
				? to("paused", ["release-decoders"], "preempted-job")
				: INVALID
		case "source-down":
			// A dropout during startup fails the job; a paused feed parks it with its lease until
			// resume (source-up), as a running job waits through a dropout.
			if (s.state === "starting")
				return e.feedPaused === true
					? to("paused", ["stop-probes"], "source-down")
					: to("failed", endActions(s), "tuner-unavailable")
			return active ? to("paused", ["stop-probes"], "source-down") : INVALID
		case "source-up":
			// After a plain resume a sweep writes nothing and frees the configured decoders until an
			// explicit resume: one paused through the pause keeps its lease (no waiter takes the tuner
			// and hops), and a waiter that would reacquire it on its own (operator idle, a freed lease,
			// a boot resume) waits too. ScannerService sends `plain` to sweeps only.
			if (e.plain === true)
				return pausedFor("source-down") ||
					preempted ||
					pausedFor("core-restart")
					? to("paused", ["release-decoders"], "resumed-without-retune")
					: INVALID
			return pausedFor("source-down") ? to("running", ["resend-hop"]) : INVALID
		case "preemptor-idle":
			if (!preempted) return INVALID
			return e.impactGrew
				? to("paused", ["report-impact", "release-decoders"], "resume-blocked")
				: to("running", ["acquire-lease", "hold-decoders", "resend-hop"])
		case "resume":
			if (pausedFor("operator"))
				return ctx.leaseHeld === false
					? to("running", [
							"acquire-lease",
							"hold-decoders",
							...(ctx.engineOpened === false ? ["open-engine" as const] : []),
							"resend-hop",
						])
					: to("running", ["resend-hop"])
			// The operator's explicit choice to hop again after a plain resume (Resume scan).
			if (pausedFor("resumed-without-retune"))
				return to("running", [
					...(ctx.leaseHeld === false ? ["acquire-lease" as const] : []),
					"hold-decoders",
					...(ctx.engineOpened === false ? ["open-engine" as const] : []),
					"resend-hop",
				])
			// The runner's consent gate runs first: a plain resume with a grown impact answers
			// SCANNER_TAKEOVER_REQUIRED and changes nothing. No open-engine unless a job that never opened
			// one was blocked (core-restart, then a plain feed resume, then a refused acquire).
			if (pausedFor("resume-blocked"))
				return to("running", [
					"acquire-lease",
					"hold-decoders",
					...(ctx.engineOpened === false ? ["open-engine" as const] : []),
					"resend-hop",
				])
			if (pausedFor("core-restart"))
				return to("running", [
					"acquire-lease",
					"hold-decoders",
					"open-engine",
					"resend-hop",
				])
			// Explicit resume of a preempted job: ScannerService lets it through
			// only when the lease is free and the job is the best waiter; a refused acquire changes nothing.
			if (preempted)
				return to("running", ["acquire-lease", "hold-decoders", "resend-hop"])
			// paused(source-down) stays here on purpose: only source-up continues it. The runner answers a
			// resume before this table: SCANNER_SOURCE_DOWN with no data, source-up once data is back.
			return INVALID
		case "cancel":
			return to("cancelled", endActions(s), e.reason)
		case "stop-condition":
			return active ? to("completed", endActions(s)) : INVALID
		case "source-removed": {
			if (s.state === "pending") return to("failed", [], "source-removed")
			return to(
				"failed",
				holdsLease(s)
					? ["stop-probes", "release-lease", "release-decoders"]
					: ["stop-probes"],
				"source-removed",
			)
		}
		case "boot":
			// a job persisted in starting already held a lease (§ 10.3)
			return s.state === "starting" || active || s.state === "paused"
				? to("paused", ["restore"], "core-restart")
				: INVALID
	}
}
