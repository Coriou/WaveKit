import "./panel.css"

// The header of a list pane attached to a drawer (Activity's columns, Recordings' frequencies): one shape, so the
// panes read as one family. Pushed into the drawer as a screen it starts with the way back instead of ending in Hide.
import type { ReactNode } from "react"

import { Button } from "./Button.tsx"
import { Icon } from "./Icon.tsx"

export function PaneHead({
	title,
	count,
	dim,
	back,
	hideTitle,
	onHide,
	children,
}: {
	title: string
	/** What the pane holds, in figures; nothing when null. */
	count?: string | null
	/** The count is being read again. */
	dim?: boolean
	/** Pushed in as a screen: the drawer it goes back to. */
	back?: string | undefined
	hideTitle: string
	onHide: () => void
	/** The pane's own controls, before Hide. */
	children?: ReactNode
}) {
	return (
		<header
			className="wk-pane-head"
			data-mode={back === undefined ? "pane" : "screen"}
		>
			{back !== undefined && (
				<Button
					variant="ghost"
					size="lg"
					className="wk-pane-back"
					aria-label={`Back to ${back}`}
					title={`Back to ${back} · Esc`}
					onClick={onHide}
				>
					<Icon name="chevron-left" size={18} />
					{back}
				</Button>
			)}
			<h2 className="wk-h2">{title}</h2>
			{count !== null && count !== undefined && (
				<span className="wk-pane-count" data-dim={dim || undefined}>
					{count}
				</span>
			)}
			<span className="wk-pane-gap" />
			{children}
			{back === undefined && (
				<Button
					variant="ghost"
					className="wk-pane-hide"
					title={hideTitle}
					onClick={onHide}
				>
					Hide
				</Button>
			)}
		</header>
	)
}
