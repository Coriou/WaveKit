import type { TunerState } from "@wavekit/api-types"
import type { SourceManager } from "./source-manager.js"
import type { TunerController } from "./tuner-controller.js"
import { nearestGainStep } from "./band-gain-schema.js"
import { GainAdviceMonitor, NO_GAIN_ADVICE } from "./gain-advice.js"

interface Observation {
	monitor: GainAdviceMonitor
	commandCount: number
	frequency: number
	gain: number
	sampleRate: number
}

function manual(state: TunerState): boolean {
	const unknown = state.unknownFields
	return (
		state.controlMode === "internal" &&
		state.gainMode === "manual" &&
		!state.agcMode &&
		!state.testMode &&
		state.directSampling === "off" &&
		!state.lastError &&
		!unknown?.includes("gainMode") &&
		!unknown?.includes("gain") &&
		!unknown?.includes("agcMode")
	)
}

// Every write invalidates the run, including a relay write or a retune back to
// the same frequency. Also guard the snapshot itself, before listeners see it.
function matches(run: Observation, state: TunerState): boolean {
	return (
		run.commandCount === state.commandCount &&
		run.frequency === state.frequency &&
		run.gain === state.gain &&
		run.sampleRate === state.sampleRate &&
		manual(state)
	)
}

/**
 * Process-lifetime listeners on the existing source events, no stream or timer.
 * Return the reset for the shared caps-changed listener in the entry point.
 */
export function wireGainAdvice(
	sources: SourceManager,
	tuner: TunerController,
	gainSteps: (id: string) => readonly number[] | null,
): (id: string) => void {
	const runs = new Map<string, Observation>()
	tuner.setGainAdviceSource(state => {
		const run = runs.get(state.sourceId)
		return run && matches(run, state) ? run.monitor.advice : NO_GAIN_ADVICE
	})
	tuner.on("state-changed", (id, state) => {
		const run = runs.get(id)
		if (run && !matches(run, state)) runs.delete(id)
	})
	tuner.on("source-removed", id => runs.delete(id))
	// An untracked retune can leave every reported value unchanged. Discard
	// synchronously, including when the session ends before disconnect. The
	// controller already republishes on the next microtask.
	sources.tuningLedger.subscribe((id, change) => {
		if (change.kind === "doubt" || change.kind === "session-ended")
			runs.delete(id)
	})

	const reset = (id: string) => {
		const run = runs.get(id)
		if (!run) return
		runs.delete(id)
		if (run.monitor.advice.state !== "none") tuner.publishState(id)
	}
	sources.on("disconnected", reset)
	sources.on("connected", reset)
	sources.on("feed-changed", reset)
	sources.on("intake-gap", reset)
	sources.on("data", (id, chunk) => runs.get(id)?.monitor.feed(chunk))
	sources.on("metrics", id => {
		const run = runs.get(id)
		if (run) {
			if (run.monitor.observe(Date.now(), run.sampleRate))
				tuner.publishState(id)
			return
		}

		// Begin on a tick boundary, discarding the partial interval after a change.
		const state = tuner.getState(id)
		if (!state || !manual(state) || !sources.isRtlTcpSource(id)) return
		const caps = sources.getCaps(id)
		if (caps?.kind !== "iq" || caps.format !== "U8_IQ") return
		const steps = gainSteps(id)
		const gain = nearestGainStep(state.gain, steps)
		if (!steps?.some(step => step >= 0 && step < gain)) return
		// The API retains both values, without saying which was written last.
		if (
			state.tunerGainIndex !== undefined &&
			steps[state.tunerGainIndex] !== gain
		)
			return
		runs.set(id, {
			monitor: new GainAdviceMonitor(Date.now()),
			commandCount: state.commandCount,
			frequency: state.frequency,
			gain: state.gain,
			sampleRate: state.sampleRate,
		})
	})
	return reset
}
