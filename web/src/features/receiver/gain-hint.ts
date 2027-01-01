// "Gain may be too high": the core's passive gain advice (TunerState.gainAdvice) as the Gain row's hint. What it
// says, the step it offers, and where it was put aside. The core never changes the gain and neither does this: the
// one action is the user's click. A core that reports no advice gets no hint.
import type { TunerGainAdvice, TunerState } from "@wavekit/api-types"

import { Store, bandAt } from "../../data/index.ts"
import type { DataLayer } from "../../data/index.ts"
import { browserStorage, type KeyValueStorage } from "../../shell/theme.ts"
import type { GainSteps } from "./gain.ts"

export type GainTooHigh = Extract<TunerGainAdvice, { state: "too-high" }>

/** A band the hint was put aside for, and the advice it was put aside from. */
export interface GainAside {
	readonly sourceId: string
	readonly minHz: number
	readonly maxHz: number
	readonly since: string
}

const STORAGE_KEY = "wavekit.web.gainHintAside"
/** The oldest go first: a put-aside hint that comes back costs one more click. */
const MAX_ASIDES = 32
/** Around the centre when the band plan names no band there. */
const UNNAMED_BAND_HZ = 1_000_000

/** The advice, when there is one to show. */
export function gainTooHigh(tuner: TunerState | undefined): GainTooHigh | null {
	return tuner?.gainMode === "manual" && tuner.gainAdvice?.state === "too-high"
		? tuner.gainAdvice
		: null
}

/** The next gain under `tenthsDb`, or null at the lowest. */
export function lowerGain(steps: GainSteps, tenthsDb: number): number | null {
	return steps.valuesTenthsDb.filter(v => v < tenthsDb).at(-1) ?? null
}

function covers(a: GainAside, tuner: TunerState): boolean {
	return (
		a.sourceId === tuner.sourceId &&
		tuner.frequency >= a.minHz &&
		tuner.frequency <= a.maxHz
	)
}

export function isPutAside(
	asides: readonly GainAside[],
	tuner: TunerState,
): boolean {
	return asides.some(a => covers(a, tuner))
}

/**
 * Whether the advice itself ended between two states. The core also drops it on every tuning write, so a retune
 * or a new sample rate only starts the observation over: that is not the end of it. A new gain is.
 */
export function adviceEnded(
	before: TunerState | undefined,
	now: TunerState,
): boolean {
	if (!before || !gainTooHigh(before) || gainTooHigh(now)) return false
	if (
		before.frequency !== now.frequency ||
		before.sampleRate !== now.sampleRate
	)
		return false
	return (
		before.gain !== now.gain ||
		before.gainMode !== now.gainMode ||
		before.commandCount === now.commandCount
	)
}

function readAsides(storage: KeyValueStorage | null): readonly GainAside[] {
	try {
		const raw: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? "[]")
		if (!Array.isArray(raw)) return []
		return raw
			.filter((a: unknown): a is GainAside => {
				if (typeof a !== "object" || a === null) return false
				const x = a as Record<string, unknown>
				return (
					typeof x["sourceId"] === "string" &&
					typeof x["minHz"] === "number" &&
					typeof x["maxHz"] === "number" &&
					typeof x["since"] === "string"
				)
			})
			.slice(-MAX_ASIDES)
	} catch {
		return []
	}
}

type HintData = Pick<DataLayer, "tuner" | "bandplan">

/** The bands the hint was put aside for, kept by this browser and dropped once the advice ended there. */
export class GainHintStore extends Store<readonly GainAside[]> {
	private readonly data: HintData
	private readonly storage: KeyValueStorage | null
	private readonly seen = new Set<string>()

	constructor(data: HintData, storage: KeyValueStorage | null) {
		super(readAsides(storage))
		this.data = data
		this.storage = storage
		this.observe(data.tuner.get().bySource, {})
		data.tuner.subscribe((s, previous) =>
			this.observe(s.bySource, previous.bySource),
		)
	}

	/** Not here again until the advice has ended and come back. */
	putAside(tuner: TunerState): void {
		const advice = gainTooHigh(tuner)
		if (!advice) return
		const band = bandAt(this.data.bandplan.get().view, tuner.frequency)?.band
		this.save([
			...this.get().filter(a => !covers(a, tuner)),
			{
				sourceId: tuner.sourceId,
				minHz: band?.startHz ?? tuner.frequency - UNNAMED_BAND_HZ,
				maxHz: band?.endHz ?? tuner.frequency + UNNAMED_BAND_HZ,
				since: advice.since,
			},
		])
	}

	private observe(
		now: Readonly<Record<string, TunerState>>,
		before: Readonly<Record<string, TunerState>>,
	): void {
		for (const tuner of Object.values(now)) {
			const was = before[tuner.sourceId]
			if (was === tuner) continue
			const first = !this.seen.has(tuner.sourceId)
			this.seen.add(tuner.sourceId)
			const advice = gainTooHigh(tuner)
			// a page just loaded did not see the advice end: another start time says it did
			const ended = first
				? (a: GainAside) => advice !== null && a.since !== advice.since
				: () => adviceEnded(was, tuner)
			const kept = this.get().filter(a => !(covers(a, tuner) && ended(a)))
			if (kept.length !== this.get().length) this.save(kept)
		}
	}

	private save(asides: readonly GainAside[]): void {
		const next = asides.slice(-MAX_ASIDES)
		this.set(next)
		try {
			this.storage?.setItem(STORAGE_KEY, JSON.stringify(next))
		} catch {
			// private windows and full storage: remembered for this page only
		}
	}
}

const stores = new WeakMap<object, GainHintStore>()

/** The app's one put-aside store (per data layer, as feedControllerFor). */
export function gainHintFor(data: HintData): GainHintStore {
	let s = stores.get(data)
	if (!s) {
		s = new GainHintStore(data, browserStorage())
		stores.set(data, s)
	}
	return s
}

// ---- words

export const GAIN_HINT_TITLE = "Gain may be too high"
export const GAIN_HINT_TEXT =
	"Strong signals may be overloading the receiver, which can hide weaker ones."

const percent = (n: number) => `${n.toFixed(1)} %`

/** The folded figures: the core's evidence, each in words. */
export function gainFigures(
	a: GainTooHigh,
): readonly { term: string; value: string }[] {
	const minutes = Math.max(1, Math.round(a.durationMs / 60_000))
	return [
		{ term: "Samples at the lowest value", value: percent(a.lowRailPercent) },
		{ term: "Samples at the highest value", value: percent(a.highRailPercent) },
		{ term: "Samples near the middle", value: percent(a.centerPercent) },
		{ term: "Watched for", value: `${minutes} min` },
	]
}
