// The one quiet line a run of recordings without a clear voice folds into (quiet-folds.ts): how many, over
// what time, one press to open them where they are. The same line in Activity and Recordings.
import "./quiet-folds.css"

import { memo } from "react"

import { Icon } from "./Icon.tsx"
import { quietText } from "./quiet-folds.ts"

export const QuietFoldLine = memo(function QuietFoldLine({
	entryKey,
	count,
	span,
	open,
	onToggle,
	measure,
	id,
	cursor = false,
	tabStop,
}: {
	entryKey: string
	count: number
	/** Its time range ("14:02 – 14:31"). */
	span: string
	open: boolean
	onToggle: (key: string) => void
	measure: (el: HTMLElement | null) => void
	/** The element the list names (aria-activedescendant) or focuses. */
	id: string
	cursor?: boolean
	/** A list with one roving tab stop says whether this is it. */
	tabStop?: boolean
}) {
	return (
		<div
			role="listitem"
			ref={measure}
			data-key={entryKey}
			data-row-id={entryKey}
			className="wk-quiet-fold"
		>
			<button
				type="button"
				id={id}
				className="wk-quiet-fold-btn"
				aria-expanded={open}
				data-kb-cursor={cursor || undefined}
				tabIndex={tabStop === false ? -1 : undefined}
				onClick={() => onToggle(entryKey)}
			>
				<Icon name={open ? "chevron-up" : "chevron-down"} size={14} />
				<span className="wk-quiet-fold-text">{quietText(count)}</span>
				<span className="wk-quiet-fold-span">{span}</span>
			</button>
		</div>
	)
})
