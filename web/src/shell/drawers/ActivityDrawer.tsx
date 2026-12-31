import "../../features/activity/activity.css"

import { useCallback, useEffect, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"

import { useServices } from "../../app/context.ts"
import { useStore } from "../../data/index.ts"
import type { ActivitySummary } from "@wavekit/api-types"
import type {
	ActivityFeed,
	ActivityFeedState,
} from "../../data/activity-feed.ts"
import { ActivityDetail } from "../../features/activity/ActivityDetail.tsx"
import { ActivityList } from "../../features/activity/ActivityList.tsx"
import { MAX_COLUMNS } from "../../features/activity/columns.ts"
import { countText, headerCount } from "../../features/activity/count.ts"
import {
	activityFeedNeedsReload,
	lifecycleNotice,
	useActivityAvailability,
} from "../../features/activity/lifecycle.ts"
import {
	activitySearchFocus,
	takeActivitySearchFocus,
} from "../../features/activity/focus.ts"
import {
	activityExpanded,
	activityLayout,
	isActivityExpanded,
	setActivityExpanded,
	setActivityLayout,
} from "../../features/activity/layout.ts"
import { CardsBoard } from "../../features/messages/CardsBoard.tsx"
import {
	activityPane,
	setActivityPaneOpen,
} from "../../features/activity/pane.ts"
import type { CategoryChipId } from "../../features/activity/search.ts"
import { CATEGORY_CHIPS, suggest } from "../../features/activity/search.ts"
import { ScopeChips } from "../../features/activity/ScopeChips.tsx"
import { rangeEnded, rangeLabel } from "../../features/activity/scope.ts"
import {
	backFromTransmission,
	focusAfterBack,
	openActivityRow,
	transmissionNav,
} from "../../features/transmission/nav.ts"
import { TransmissionView } from "../../features/transmission/TransmissionView.tsx"
import { Button } from "../../ui/Button.tsx"
import { Chip } from "../../ui/Chip.tsx"
import { Drawer } from "../../ui/Drawer.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Seg } from "../../ui/Seg.tsx"
import { useRetryText } from "../../ui/Panel.tsx"
import { Skeleton } from "../../ui/Skeleton.tsx"
import { shellStore } from "../store.ts"
import { showAppToast } from "../toast.ts"
import type { DrawerContentProps } from "./types.ts"

const RESET_TEXT: Record<NonNullable<ActivityFeedState["reset"]>, string> = {
	"cursor-gap": "The live feed fell behind and was reloaded.",
	"cursor-expired": "The live feed expired and was reloaded.",
	"store-changed": "Activity storage changed; the list was reloaded.",
	"query-changed": "The search changed; the list was reloaded.",
	"invalid-cursor": "The live feed could not resume and was reloaded.",
	"reader-failed": "Reading Activity failed; the list was reloaded.",
}

// The Activity drawer (Activity board): search with typed chips and Pin as column, category chips with counts,
// the live list, and an event's detail pushed in with Back (a transmission's row opens the Transmission view there,
// as does a transmission opened from a place with no drawer; Activity's search is never touched by it). With room, the header's Columns opens the pinned
// searches side by side in the attached pane (ActivityColumnsPane); without, they are a switcher row here.
export default function ActivityDrawer({
	onClose,
	paneRoom = false,
}: DrawerContentProps) {
	const { activity } = useServices()
	useEffect(() => activity.attach(), [activity])
	const openId = useStore(activity, s => s.openId)
	const openItem = useStore(activity, s => s.openItem)
	const view = useStore(activity, s => s.view)
	const hasColumns = useStore(activity, s => s.columns.length > 0)
	useStore(activity, s => s.columns)
	// no room for the pane: the switcher's pick is the list the drawer shows
	const feed =
		(!paneRoom && view !== "all" ? activity.columnFeed(view) : null) ??
		activity.feed
	const paused = useStore(activity.feed, s => s.paused)
	const paneOpen = useStore(activityPane, s => s.open)
	const list = useRef<HTMLDivElement>(null)
	const expanded = isActivityExpanded(
		useStore(activityLayout, s => s.layout),
		useStore(activityExpanded, s => s.expanded),
	)

	const back = () => {
		activity.open(null)
		requestAnimationFrame(() => list.current?.focus())
	}
	const tx = useStore(transmissionNav, s =>
		s?.origin.host === "activity" ? s : null,
	)
	const txEvent = tx !== null && "event" in tx.ref ? tx.ref.event : null
	// Back onto what it was opened from: the event detail (its Back takes focus as it mounts) or the list; a view
	// that opened this drawer gives focus back to what opened it (backFromTransmission)
	const txBack = () => {
		const origin = backFromTransmission()
		const target = focusAfterBack(origin, activity.get().openId !== null)
		if (target === "list") requestAnimationFrame(() => list.current?.focus())
	}
	// a transmission's row opens the Transmission view; any other row its event detail
	const openRow = (item: ActivitySummary) => openActivityRow(item, activity)

	const listLabel =
		feed === activity.feed
			? activity.title()
			: (activity.get().columns.find(c => c.id === view)?.title ??
				activity.title())

	return (
		<Drawer
			title="Activity"
			className="wka-drawer"
			onClose={onClose}
			actions={
				<button
					type="button"
					className="wka-live"
					aria-pressed={paused}
					title={
						paused
							? "Paused: new events wait. Click to go live."
							: "Live: new events appear at the top. Click to pause."
					}
					onClick={() => activity.setPaused(!paused)}
				>
					<span className="wka-live-dot" />
					{paused ? "Paused" : "Live"}
				</button>
			}
			end={
				paneRoom && (
					<Button
						variant="ghost"
						size="sm"
						className="wka-cols-btn"
						aria-pressed={paneOpen}
						title={
							paneOpen
								? "Hide the columns"
								: "Show your pinned searches as columns beside Activity"
						}
						onClick={() => setActivityPaneOpen(!paneOpen)}
					>
						<Icon name="columns" />
						Columns
					</Button>
				)
			}
		>
			<div className="wka-browse" hidden={openId !== null || tx !== null}>
				<SearchBox room={paneRoom} />
				<Categories />
				{!paneRoom && hasColumns && <Switcher />}
				<ListHeader feed={feed} room={paneRoom} />
				<Notices feed={feed} />
				{expanded ? (
					<CardsBoard feed={feed} label={listLabel} onOpen={openRow} />
				) : (
					<ActivityList
						ref={list}
						feed={feed}
						openId={openId ?? txEvent}
						column="drawer"
						label={listLabel}
						onOpen={id => {
							const item = feed.get().items.find(i => i.eventId === id) ?? null
							if (item) openRow(item)
						}}
					/>
				)}
			</div>
			{tx !== null ? (
				<TransmissionView open={tx} onBack={txBack} />
			) : (
				openId !== null && (
					<ActivityDetail eventId={openId} item={openItem} onBack={back} />
				)
			)}
		</Drawer>
	)
}

function SearchBox({ room }: { room: boolean }) {
	const { activity } = useServices()
	const tokens = useStore(activity, s => s.tokens)
	const chip = useStore(activity, s => s.chip)
	const editing = useStore(activity, s =>
		s.editing === null
			? null
			: (s.columns.find(c => c.id === s.editing) ?? null),
	)
	const full = useStore(activity, s => s.columns.length >= MAX_COLUMNS)
	const pinned = useStore(activity, s => {
		void s.columns
		void s.tokens
		void s.chip
		return activity.currentColumn()
	})
	const searching = tokens.length > 0 || chip !== null
	const canPin = searching && (editing !== null || (!full && pinned === null))
	const [text, setText] = useState("")
	const input = useRef<HTMLInputElement>(null)
	const options = suggest(text)

	// ⌘K "Search Activity": focus the field, after the shell has moved focus into the opened drawer
	const focusWanted = useStore(activitySearchFocus, s => s.pending)
	useEffect(() => {
		if (!focusWanted) return
		const t = setTimeout(() => {
			if (takeActivitySearchFocus()) input.current?.focus()
		}, 0)
		return () => clearTimeout(t)
	}, [focusWanted])

	// "/" from anywhere outside a text field jumps to the search.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return
			const t = e.target as HTMLElement | null
			if (
				t &&
				(t.tagName === "INPUT" ||
					t.tagName === "TEXTAREA" ||
					t.isContentEditable)
			)
				return
			e.preventDefault()
			input.current?.focus()
		}
		document.addEventListener("keydown", onKey)
		return () => document.removeEventListener("keydown", onKey)
	}, [])

	const commit = (index: number) => {
		const t = options[index]
		if (!t) return
		activity.addToken(t)
		setText("")
	}

	const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Enter") {
			e.preventDefault()
			commit(0)
		} else if (e.key === "Backspace" && text === "" && tokens.length > 0) {
			activity.removeToken(tokens.length - 1)
		} else if (e.key === "Escape" && text !== "") {
			e.preventDefault()
			setText("")
		} else if (e.key === "Escape" && editing !== null) {
			e.preventDefault()
			activity.cancelEdit()
		}
	}

	const pin = () => {
		const name = editing?.title
		const id = activity.pinSearch(room)
		if (id === null) return
		if (name !== undefined) showAppToast(`Column ${name} updated.`)
		else if (!room)
			showAppToast("Pinned. Switch to it in the row above the list.")
	}

	return (
		<div className="wka-search">
			<div className="wk-field wka-field">
				<Icon name="search" size={16} />
				{tokens.map((t, i) => (
					<span key={`${t.kind}:${t.value}`} className="wk-token">
						{t.label}
						<button
							type="button"
							aria-label={`Remove ${t.label}`}
							onClick={() => activity.removeToken(i)}
						>
							<Icon name="close" />
						</button>
					</span>
				))}
				<input
					ref={input}
					aria-label="Search activity"
					placeholder={
						tokens.length
							? "Add a filter…"
							: "Talkgroup, capcode, MMSI, frequency…"
					}
					value={text}
					onChange={e => setText(e.target.value)}
					onKeyDown={onKeyDown}
				/>
				{searching && (
					<Button
						variant="ghost"
						size="sm"
						className="wka-clear"
						onClick={() => activity.clear()}
					>
						{editing ? "Cancel" : "Clear all"}
					</Button>
				)}
				{canPin && (
					<Button
						variant="tonal"
						size="sm"
						className="wka-pin"
						title={
							editing
								? `Save this search to the column ${editing.title}`
								: room
									? "Keep this search as a column beside Activity"
									: "Keep this search as a column you can switch to"
						}
						onClick={pin}
					>
						<Icon name="pin" />
						{editing ? "Update column" : "Pin as column"}
					</Button>
				)}
			</div>
			{options.length > 0 && (
				<div className="wka-suggest" role="group" aria-label="Search as">
					{options.map((t, i) => (
						<Chip
							key={`${t.kind}:${t.value}`}
							size="sm"
							pressed={i === 0}
							onClick={() => commit(i)}
						>
							{t.kind === "text" ? `Anywhere: ${t.value}` : t.label}
						</Chip>
					))}
				</div>
			)}
		</div>
	)
}

function Categories() {
	const { activity } = useServices()
	const chip = useStore(activity, s => s.chip)
	// With audio, the core's counts include events the list leaves out (their recording is withheld)
	const counts = useStore(activity, s => (s.audio ? null : s.counts))
	const pick = (id: CategoryChipId) => activity.setChip(chip === id ? null : id)
	return (
		<div className="wka-chips" role="group" aria-label="Category">
			{CATEGORY_CHIPS.map(c => {
				const n = counts?.[c.id]
				return (
					<Chip
						key={c.id}
						size="sm"
						pressed={chip === c.id}
						count={n !== undefined && n > 0 ? countText(n) : undefined}
						onClick={() => pick(c.id)}
					>
						{c.label}
					</Chip>
				)
			})}
			<ScopeChips />
		</div>
	)
}

// No room for the pane: the columns become a chip row that switches the drawer's list, with new-item counts.
function Switcher() {
	const { activity } = useServices()
	const columns = useStore(activity, s => s.columns)
	const view = useStore(activity, s => s.view)
	return (
		<div className="wka-pins" role="tablist" aria-label="Pinned columns">
			<Chip
				size="sm"
				role="tab"
				aria-selected={view === "all"}
				pressed={view === "all"}
				onClick={() => activity.pickView("all")}
			>
				All
			</Chip>
			{columns.map(c => (
				<SwitcherChip key={c.id} id={c.id} title={c.title} on={view === c.id} />
			))}
		</div>
	)
}

function SwitcherChip({
	id,
	title,
	on,
}: {
	id: string
	title: string
	on: boolean
}) {
	const { activity } = useServices()
	const feed = activity.columnFeed(id)
	// re-read the count when the column's list or what was seen moves
	useStore(activity, s => s.seen[id])
	const fresh = useStore(feed ?? activity.feed, () =>
		on ? 0 : activity.newInColumn(id),
	)
	return (
		<Chip
			size="sm"
			role="tab"
			aria-selected={on}
			pressed={on}
			count={fresh > 0 ? fresh : undefined}
			aria-label={fresh > 0 ? `${title}, ${fresh} new` : title}
			onClick={() => activity.pickView(id)}
		>
			{title}
		</Chip>
	)
}

function ListHeader({ feed, room }: { feed: ActivityFeed; room: boolean }) {
	const { activity } = useServices()
	// events, as the core counts them for the search (the chips' unit), else those loaded
	const events = useStore(feed, s => s.items.length)
	const more = useStore(feed, s => s.nextPageToken !== null)
	const searching = useStore(
		activity,
		s =>
			s.tokens.length > 0 ||
			s.chip !== null ||
			s.audio ||
			s.range.kind !== "any",
	)
	const view = useStore(activity, s =>
		room || s.view === "all"
			? null
			: (s.columns.find(c => c.id === s.view) ?? null),
	)
	useStore(activity, s => s.tokens)
	useStore(activity, s => s.chip)
	useStore(activity, s => s.range)
	const audio = useStore(activity, s => s.audio)
	const counts = useStore(activity, s => s.counts)
	const total = useStore(activity, s => s.total)
	const truncated = useStore(activity, s => s.countsTruncated)
	const chip = useStore(activity, s => s.chip)
	const count = headerCount({
		counts,
		total,
		truncated,
		chip,
		// the core also counts events whose recording is withheld, which the list leaves out
		loaded: view !== null || audio,
		events,
		more,
	})
	const title = view
		? searching
			? `${view.title} · ${activity.title()}`
			: view.title
		: searching
			? activity.title()
			: "All activity"
	return (
		<div className="wka-listhead">
			<span className="wka-listtitle">{title}</span>
			<span className="wka-listcount" title={count.title}>
				{count.text}
			</span>
			<LayoutSwitch />
		</div>
	)
}

// Rows or message cards, for the drawer and every column alike; Cards can expand the drawer to the full width.
function LayoutSwitch() {
	const layout = useStore(activityLayout, s => s.layout)
	const expanded = isActivityExpanded(
		layout,
		useStore(activityExpanded, s => s.expanded),
	)
	return (
		<>
			{layout === "cards" && (
				<Button
					variant="ghost"
					size="sm"
					className="wka-expand"
					aria-pressed={expanded}
					title={
						expanded
							? "Back to the drawer's width"
							: "Use the full width: cards in columns"
					}
					onClick={() => setActivityExpanded(!expanded)}
				>
					{expanded ? "Collapse" : "Expand"}
				</Button>
			)}
			<Seg
				label="Show events as"
				className="wka-layout"
				value={layout}
				onChange={setActivityLayout}
				options={[
					{ value: "list", label: "List" },
					{ value: "cards", label: "Cards" },
				]}
			/>
		</>
	)
}

function Notices({ feed }: { feed: ActivityFeed }) {
	const { activity } = useServices()
	const status = useStore(feed, s => s.status)
	const busy = useStore(feed, s => s.busy)
	const retryAt = useStore(feed, s => s.retryAt)
	const retry = useRetryText(retryAt)
	const reset = useStore(feed, s => s.reset)
	const error = useStore(feed, s => s.error)
	const available = useStore(feed, s => s.available)
	const empty = useStore(feed, s => s.items.length === 0)
	// an empty page with older ones left says nothing yet: the list loads on, or offers "Load older"
	const more = useStore(feed, s => s.nextPageToken !== null)
	const query = useStore(feed, s => s.query)
	const filtered = useStore(
		activity,
		s => s.tokens.length > 0 || s.chip !== null || s.audio,
	)
	const range = useStore(activity, s => s.range)
	const ended = rangeEnded(range, Date.now())
	const timed = range.kind !== "any"
	const clearFilters = () => {
		activity.clear()
		activity.setAudio(false)
	}
	if (!available) return <Unavailable feed={feed} />
	if (status === "error")
		return (
			<p className="wka-note" data-tone="warn" data-wk-load-failed="">
				Could not load Activity: {error}
				{retry ? ` · ${retry}` : ""}{" "}
				<button
					type="button"
					className="wka-link"
					onClick={() => void feed.retry()}
				>
					Try again
				</button>
			</p>
		)
	if (status === "idle" && query === null && filtered)
		return (
			<EmptyState
				icon="search"
				title="These filters cannot match together"
				text="Nothing can be both: remove a filter, or turn off With audio."
				actions={[{ label: "Clear filters", run: clearFilters }]}
			/>
		)
	return (
		<>
			{reset && status === "live" && (
				<p className="wka-note">{RESET_TEXT[reset]}</p>
			)}
			{error && status === "live" && (
				<p className="wka-note" data-tone="warn" data-wk-load-failed="">
					Live updates stopped: {error}{" "}
					<button
						type="button"
						className="wka-link"
						onClick={() => void feed.reload()}
					>
						Retry
					</button>
				</p>
			)}
			{status === "loading" && empty && (
				<div className="wka-firstload">
					<Skeleton
						label={filtered || timed ? "matching events" : "what was heard"}
						rows={6}
						busy={busy}
					/>
				</div>
			)}
			{status === "loading" && !empty && busy && (
				<p className="wka-note" data-tone="warn" role="status">
					Still loading. WaveKit is busy.
				</p>
			)}
			{status === "live" && ended && !empty && (
				<p className="wka-note">
					This range has ended, so nothing new appears.{" "}
					<button
						type="button"
						className="wka-link"
						onClick={() => activity.setRange({ kind: "any" })}
					>
						Any time
					</button>
				</p>
			)}
			{status === "live" &&
				empty &&
				!more &&
				(filtered || timed ? (
					<EmptyState
						icon="search"
						title={
							ended ? "Nothing was heard in this range" : "Nothing matches yet"
						}
						text={
							ended
								? `Nothing ${filtered ? "matching this search " : ""}was kept for ${rangeLabel(range, Date.now())}, and the range has ended.`
								: filtered
									? `Nothing kept${timed ? ` for ${rangeLabel(range, Date.now())}` : ""} matches this search. New matches appear here as they are heard.`
									: `Nothing was kept for ${rangeLabel(range, Date.now())}. New events appear here as they are heard.`
						}
						actions={[
							...(filtered
								? [{ label: "Clear filters", run: clearFilters }]
								: []),
							...(timed
								? [
										{
											label: "Any time",
											run: () => activity.setRange({ kind: "any" }),
										},
									]
								: []),
						]}
					/>
				) : (
					<EmptyState
						icon="activity"
						title="Nothing heard yet"
						text="Decoded messages, calls, aircraft and vessels appear here as this receiver hears them."
						actions={[
							{
								label: "Find signals",
								run: () => shellStore.openDrawer("scanner"),
							},
						]}
					/>
				))}
		</>
	)
}

/**
 * The core answered 404/503: off, starting, retrying or unavailable, from the store's lifecycle
 * (polled while shown). The list reloads by itself once the store opens.
 */
function Unavailable({ feed }: { feed: ActivityFeed }) {
	const { data } = useServices()
	const reload = useCallback(() => feed.reload(), [feed])
	const needsReload = useCallback(
		() => activityFeedNeedsReload(feed.get()),
		[feed],
	)
	const notice = lifecycleNotice(
		useActivityAvailability(data.api, true, reload, needsReload),
	)
	if (notice === null) return null
	return (
		<p
			className="wka-note"
			role="status"
			data-wk-load-failed={notice.failed ? "" : undefined}
			{...(notice.tone === "warn" ? { "data-tone": "warn" } : {})}
		>
			{notice.text}
		</p>
	)
}

/** An empty list: what it means, in one title and one line, and what to do about it. */
function EmptyState({
	icon,
	title,
	text,
	actions,
}: {
	icon: "activity" | "search"
	title: string
	text: string
	actions: readonly { label: string; run: () => void }[]
}) {
	return (
		<div className="wka-empty" role="status">
			<span className="wka-empty-icon" aria-hidden="true">
				<Icon name={icon} size={22} />
			</span>
			<p className="wka-empty-title">{title}</p>
			<p className="wka-empty-text">{text}</p>
			{actions.length > 0 && (
				<div className="wka-empty-actions">
					{actions.map(a => (
						<Button key={a.label} variant="outline" onClick={a.run}>
							{a.label}
						</Button>
					))}
				</div>
			)}
		</div>
	)
}
