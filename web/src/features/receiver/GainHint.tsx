// The Gain row's hint line (gain-hint.ts; docs/web/DESIGN.md, Gain hint). Closed, it takes the place and height of the
// quiet line under the slider, so its coming and going moves nothing. Open, the box keeps its size and its controls
// stay put whatever the advice does meanwhile: a step tried or an advice that ended changes the words only.
import { useId, useRef, useState } from "react"
import type { TunerState } from "@wavekit/api-types"

import { useServices } from "../../app/context.ts"
import { useStore } from "../../data/index.ts"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import {
	GAIN_HINT_TEXT,
	GAIN_HINT_TITLE,
	gainFigures,
	gainHintFor,
	gainTooHigh,
	isPutAside,
	lowerGain,
} from "./gain-hint.ts"
import { gainDb, type GainSteps } from "./gain.ts"

/** What the user's own click did, while the gain is still that one. */
interface Tried {
	readonly from: number
	readonly to: number
	readonly back: boolean
}

/** Mount with `key={tuner.sourceId}`: what is open or tried belongs to one receiver. */
export function GainHint({
	tuner,
	steps,
	disabled,
	pending,
	resting,
	onLeave,
}: {
	tuner: TunerState
	steps: GainSteps
	disabled: boolean
	pending: boolean
	/** The quiet line shown when there is nothing to suggest. */
	resting: string | null
	/** The hint went away by the user's click: where the focus goes. */
	onLeave: () => void
}) {
	const { data } = useServices()
	const store = gainHintFor(data)
	const asides = useStore(store)
	const [open, setOpen] = useState(false)
	const [tried, setTried] = useState<Tried | null>(null)
	const body = useId()
	const toggle = useRef<HTMLButtonElement>(null)

	const advice = isPutAside(asides, tuner) ? null : gainTooHigh(tuner)
	const lower = advice ? lowerGain(steps, tuner.gain) : null
	const result = !advice && tried?.to === tuner.gain ? tried : null
	if (!advice && !open)
		return <span className="wkf-quiet wkf-small">{resting}</span>

	const write = async (to: number, back: boolean) => {
		const from = tuner.gain
		if (await data.receiver.setManualGain(tuner.sourceId, to)) {
			setTried({ from, to, back })
			if (back) toggle.current?.focus()
		}
	}
	const leave = () => {
		if (advice) store.putAside(tuner)
		setOpen(false)
		setTried(null)
		onLeave()
	}
	const action = advice
		? lower === null
			? null
			: { label: "Try one step lower", to: lower, back: false }
		: result && !result.back
			? { label: "Go back", to: result.from, back: true }
			: null
	const title = advice
		? GAIN_HINT_TITLE
		: result
			? result.back
				? "Gain put back"
				: "One step lower"
			: "Gain"
	const text = advice
		? GAIN_HINT_TEXT
		: result
			? result.back
				? `The gain is ${gainDb(result.to)} again.`
				: `The gain is now ${gainDb(result.to)}. This hint returns if it may still be too high.`
			: "Nothing to suggest at the moment."
	return (
		<div className="wkf-gh" data-open={open || undefined} data-gain-hint="">
			<div className="wkf-gh-row wkf-small">
				<button
					ref={toggle}
					type="button"
					className="wkf-gh-toggle"
					data-live={advice ? "" : undefined}
					aria-expanded={open}
					aria-controls={body}
					onClick={() => setOpen(o => !o)}
				>
					{title}
					<Icon
						name="chevron-down"
						size={14}
						className="wkf-gh-chev"
						data-open={open || undefined}
					/>
				</button>
				<button
					type="button"
					className="wkf-gh-close"
					aria-label={advice ? "Put this hint aside" : "Close"}
					title={advice ? "Put aside for this band" : "Close"}
					onClick={leave}
				>
					<Icon name="close" size={14} />
				</button>
			</div>
			{open && (
				<div className="wkf-gh-body wkf-small" id={body}>
					<span className="wkf-gh-text" role="status">
						{text}
					</span>
					<div className="wkf-gh-act">
						{action && (
							<>
								<Button
									size="sm"
									variant="outline"
									disabled={disabled || pending}
									onClick={e => {
										// a double click is one step, never a step and its undo
										if (e.detail <= 1) void write(action.to, action.back)
									}}
								>
									{action.label}
								</Button>
								<span className="wkf-quiet wkf-num">
									{gainDb(tuner.gain)} → {gainDb(action.to)}
								</span>
							</>
						)}
					</div>
					{advice && (
						<details className="wkf-gh-figures">
							<summary>Figures</summary>
							<dl>
								{gainFigures(advice).map(f => (
									<div key={f.term}>
										<dt>{f.term}</dt>
										<dd className="wkf-num">{f.value}</dd>
									</div>
								))}
							</dl>
						</details>
					)}
				</div>
			)}
		</div>
	)
}

/** The header's summary with its gain toned while the hint is up: the one trace of it on a closed island. */
export function GainTonedSummary({
	summary,
	gain,
	tuner,
}: {
	summary: string
	gain: string
	tuner: TunerState | undefined
}) {
	const { data } = useServices()
	const asides = useStore(gainHintFor(data))
	const at = summary.lastIndexOf(gain)
	if (!tuner || at < 0 || !gainTooHigh(tuner) || isPutAside(asides, tuner))
		return summary
	return (
		<>
			{summary.slice(0, at)}
			<span className="wkf-gh-tone">
				{gain}
				<span className="wk-sr"> (may be too high)</span>
			</span>
			{summary.slice(at + gain.length)}
		</>
	)
}
