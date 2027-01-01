import "./channels.css"

// Recordings by frequency (docs/web/DESIGN.md, "Recordings by frequency"): the Recordings drawer's pane, one line per
// channel under the drawer's own search, in the order chosen in its header. Choosing a line filters the list beside
// it (a chip of the same search, model.ts); the first line, All frequencies, is the way back and never scrolls away.
// Recordings that tell no frequency have their own line. Without room for a pane it is a screen of the drawer, and
// choosing goes back to the list. Lines keep their places while the pointer or the keyboard is among them, or the
// list is scrolled: only their figures move (recording-channels-store.ts).
import { useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import type {
	RecordingFrequencyGroup,
	RecordingGroupSort,
} from "@wavekit/api-types"

import { useServices } from "../../app/context.ts"
import {
	CHANNELS_WINDOW_MAX,
	channelKey,
	channelsUnsupported,
	useStore,
} from "../../data/index.ts"
import { shellStore } from "../../shell/store.ts"
import { PaneHead } from "../../ui/PaneHead.tsx"
import {
	PanelFailed,
	PanelLoading,
	PanelNotice,
	PanelProgress,
} from "../../ui/Panel.tsx"
import { panelView } from "../../ui/panel-state.ts"
import { Seg } from "../../ui/Seg.tsx"
import { useVirtualRows } from "../../ui/virtual-rows.ts"
import { clockText, useDisplay } from "../display.ts"
import { bandPlanView, useSavedNames } from "../naming.ts"
import { leaveTransmission } from "../transmission/nav.ts"
import {
	UNKNOWN_LABEL,
	channelKinds,
	channelSpoken,
	channelToken,
	channelsQuery,
	chosenChannel,
	heardLabel,
	keyMHz,
	movedChannel,
} from "./channels.ts"
import { RecIcon } from "./icons.tsx"
import { countText } from "./model.ts"
import { channelsPane, setChannelsOpen, setChannelsOrder } from "./pane.ts"
import { addToken, clearSearch, dropChannel, recordingsUi } from "./ui-store.ts"

/** Typed text waits this long before it becomes a core query, as in the list. */
const TYPE_DEBOUNCE_MS = 250
/** Scrolled further than this from the top, the channels keep their places. */
const HOLD_PX = 8
const ROW_PX = { pane: 40, screen: 56 } as const

const ORDERS: readonly { value: RecordingGroupSort; label: string }[] = [
	{ value: "latest", label: "Latest" },
	{ value: "count", label: "Number" },
	{ value: "frequency", label: "Frequency" },
]

/** The first line's key among the lines: every frequency. */
const ALL = "all"

export function ChannelsPane({
	mode,
	onHide,
}: {
	mode: "pane" | "screen"
	onHide: () => void
}) {
	const channels = useServices().data.recordingChannels
	const meta = useStore(channels, s => s.meta)
	const dim = useStore(channels, s => !s.answered)
	const order = useStore(channelsPane, s => s.order)
	const unsupported = useStore(channels, channelsUnsupported)
	useChannelsQuery()

	// a screen stands in the drawer's place: it goes with the drawer, so Recordings opens on its list next time
	useEffect(() => {
		if (mode !== "screen") return
		return shellStore.subscribe(() => {
			if (shellStore.getState().drawer !== "recordings") setChannelsOpen(false)
		})
	}, [mode])

	const n = meta?.channels ?? null
	return (
		<section
			className={mode === "screen" ? "wk-drawer wkrf-pane" : "wkrf-pane"}
			data-mode={mode}
			aria-label="Recordings by frequency"
		>
			<PaneHead
				title="Frequencies"
				count={n === null || unsupported ? null : countText(n)}
				dim={dim}
				back={mode === "screen" ? "Recordings" : undefined}
				hideTitle="Hide the frequencies. Frequencies in the Recordings header brings them back."
				onHide={onHide}
			>
				{mode === "pane" && !unsupported && <Order order={order} />}
			</PaneHead>
			{unsupported ? (
				<div className="wkrf-empty">
					<span className="wkr-empty-title">
						This WaveKit cannot sort by frequency yet
					</span>
					<span className="wkr-empty-text">
						Its core is older than this page. Update WaveKit to see the
						recordings by frequency.
					</span>
				</div>
			) : (
				<>
					{mode === "screen" && (
						<div className="wkrf-order">
							<Order order={order} />
						</div>
					)}
					<Channels mode={mode} onChosen={mode === "screen" ? onHide : null} />
				</>
			)}
		</section>
	)
}

function Order({ order }: { order: RecordingGroupSort }) {
	return (
		<Seg<RecordingGroupSort>
			label="Order"
			value={order}
			onChange={setChannelsOrder}
			options={ORDERS}
		/>
	)
}

/** The drawer's search as the channels' query: read while the pane is open, again when names or the plan change. */
function useChannelsQuery() {
	const channels = useServices().data.recordingChannels
	const tokens = useStore(recordingsUi, s => s.tokens)
	const text = useStore(recordingsUi, s => s.text)
	const filter = useStore(recordingsUi, s => s.filter)
	const showCopies = useStore(recordingsUi, s => s.showCopies)
	const order = useStore(channelsPane, s => s.order)
	// choosing a channel is not another search: the chosen chip leaves the query as it was
	const query = useMemo(
		() => channelsQuery({ tokens, text, filter, showCopies }, order),
		[tokens, text, filter, showCopies, order],
	)
	const key = JSON.stringify(query)
	useEffect(
		() =>
			channels.attach(
				channelsQuery(recordingsUi.get(), channelsPane.get().order),
			),
		[channels],
	)
	const latest = useRef(query)
	latest.current = query
	const shown = useRef(key)
	useEffect(() => {
		// the attach above already asked for the opening query
		if (shown.current === key) return
		const t = setTimeout(
			() => {
				shown.current = key
				void channels.show(latest.current)
			},
			latest.current.q === undefined ? 0 : TYPE_DEBOUNCE_MS,
		)
		return () => clearTimeout(t)
	}, [channels, key])
	// the core names and centres the channels: read them again when a name or the band plan changes
	const names = useSavedNames()
	const plan = useStore(bandPlanView)
	const known = useRef({ names, plan })
	useEffect(() => {
		if (known.current.names === names && known.current.plan === plan) return
		known.current = { names, plan }
		void channels.notify()
	}, [channels, names, plan])
}

function Channels({
	mode,
	onChosen,
}: {
	mode: "pane" | "screen"
	onChosen: (() => void) | null
}) {
	const channels = useServices().data.recordingChannels
	const items = useStore(channels, s => s.items)
	const status = useStore(channels, s => s.status)
	const busy = useStore(channels, s => s.busy)
	const error = useStore(channels, s => s.error)
	const asOf = useStore(channels, s => s.asOf)
	const retryAt = useStore(channels, s => s.retryAt)
	const retrying = useStore(channels, s => s.retrying)
	const answered = useStore(channels, s => s.answered)
	const capped = useStore(channels, s => s.capped)
	const more = useStore(channels, s => s.nextCursor !== null)
	const pageError = useStore(channels, s => s.pageError)
	const meta = useStore(channels, s => s.meta)
	const heldNew = useStore(channels, s => s.heldNew)
	const searchKey = useStore(channels, s => s.key)
	const order = useStore(channelsPane, s => s.order)
	const tokens = useStore(recordingsUi, s => s.tokens)
	const text = useStore(recordingsUi, s => s.text)
	const filter = useStore(recordingsUi, s => s.filter)
	const chosen = chosenChannel(tokens)
	const searching = text.trim() !== "" || tokens.some(t => t.kind !== "channel")

	// today's times become dates at midnight: a minute is fine
	const [now, setNow] = useState(() => new Date())
	useEffect(() => {
		const t = setInterval(() => setNow(new Date()), 60_000)
		return () => clearInterval(t)
	}, [])

	const keys = useMemo(() => items.map(g => String(channelKey(g))), [items])
	const index = useMemo(() => new Map(keys.map((k, i) => [k, i])), [keys])
	// one tab stop: the line the keyboard is on, else the chosen one, else the first
	const [cursor, setCursor] = useState<string | null>(null)
	const stop =
		cursor !== null && (cursor === ALL || index.has(cursor))
			? cursor
			: chosen !== null && index.has(chosen)
				? chosen
				: ALL
	const keep = useMemo(() => {
		const i = index.get(stop)
		return i === undefined ? [] : [i]
	}, [index, stop])

	// the pointer over the lines or the keyboard among them holds their places, and so does a scrolled list
	const hold = useRef({ pointer: false, keyboard: false, scrolled: false })
	const [scrolled, setScrolled] = useState(false)
	const held = (patch: Partial<typeof hold.current>) => {
		Object.assign(hold.current, patch)
		const h = hold.current
		channels.setHolding(h.pointer || h.keyboard || h.scrolled)
	}
	useEffect(() => () => channels.setHolding(false), [channels])

	const virtual = useVirtualRows({
		keys,
		keep,
		restoreKey: `recording-channels:${searchKey ?? ""}`,
		resetKey: mode,
		revealMargin: 8,
		estimate: () => ROW_PX[mode],
		onScroll: el => {
			const on = el.scrollTop > HOLD_PX
			setScrolled(on)
			held({ scrolled: on })
		},
		onNearEnd: () => void channels.loadMore(),
	})
	const { scroller, measure, win, viewport, reveal, toTop } = virtual
	useEffect(() => {
		if (status === "ready" && more && !capped && win.total < viewport + 600)
			void channels.loadMore()
	}, [status, more, capped, win.total, viewport, channels])
	// another search or order starts at the top, its places free
	const shownKey = useRef(searchKey)
	useEffect(() => {
		if (shownKey.current === searchKey) return
		shownKey.current = searchKey
		toTop()
		// a list too short to scroll would never say it is back at the top
		setScrolled(false)
		hold.current.scrolled = false
		channels.setHolding(hold.current.pointer || hold.current.keyboard)
	}, [searchKey, toTop, channels])
	// open on the chosen channel
	const revealed = useRef(false)
	useEffect(() => {
		if (revealed.current || !answered) return
		revealed.current = true
		const i = chosen === null ? undefined : index.get(chosen)
		if (i !== undefined) reveal(i)
	}, [answered, chosen, index, reveal])
	// the chosen channel's key moved with its lowest recording: follow it
	useEffect(() => {
		if (chosen === null || !answered || index.has(chosen)) return
		const g = movedChannel(items, chosen)
		if (g !== null) addToken(channelToken(g), true)
	}, [chosen, answered, index, items])

	const box = useRef<HTMLDivElement>(null)
	// a list taken away (a search without a result) leaves nobody in it, and nothing says so
	useEffect(() => {
		const h = hold.current
		if (box.current === null && (h.pointer || h.keyboard || h.scrolled))
			held({ pointer: false, keyboard: false, scrolled: false })
	})
	const focusNext = useRef(false)
	useEffect(() => {
		if (!focusNext.current) return
		focusNext.current = false
		box.current
			?.querySelector<HTMLElement>(`[data-channel="${stop}"]`)
			?.focus({ preventScroll: true })
	})

	const choose = (key: string) => {
		setCursor(key)
		// a recording's details stand in the list's place: choosing asks for the list
		leaveTransmission()
		if (key === ALL) dropChannel()
		else {
			const g = items[index.get(key) ?? -1]
			if (g === undefined) return
			addToken(channelToken(g), true)
		}
		onChosen?.()
	}
	const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
		if (e.metaKey || e.ctrlKey || e.altKey) return
		const at = stop === ALL ? -1 : (index.get(stop) ?? -1)
		const page = Math.max(1, Math.floor(viewport / ROW_PX[mode]) - 1)
		const to =
			e.key === "ArrowDown"
				? at + 1
				: e.key === "ArrowUp"
					? at - 1
					: e.key === "PageDown"
						? at + page
						: e.key === "PageUp"
							? at - page
							: e.key === "Home"
								? -1
								: e.key === "End"
									? keys.length - 1
									: null
		if (to === null) return
		e.preventDefault()
		const i = Math.max(-1, Math.min(keys.length - 1, to))
		held({ keyboard: true })
		focusNext.current = true
		setCursor(i < 0 ? ALL : (keys[i] ?? ALL))
		if (i >= 0) reveal(i)
	}

	const view = panelView({
		status,
		busy,
		rows: items.length,
		answered,
		error,
		truncated: false,
		capped,
		indexing: meta?.indexing === true,
	})
	if (view.body === "skeleton")
		return (
			<div className="wkrf-loading">
				<PanelLoading label="frequencies" busy={view.busy} />
			</div>
		)
	if (view.body === "error")
		return (
			<PanelFailed
				icon={<RecIcon name="refresh" size={22} />}
				title="Could not read the frequencies"
				text={error ?? "WaveKit did not answer."}
				retryAt={retryAt}
				retrying={retrying}
				onRetry={() => void channels.retry()}
			/>
		)
	const notice =
		view.notice === "error" ? (
			<PanelNotice
				tone="warn"
				action={{
					label: "Try again",
					run: () => void channels.retry(),
					busy: retrying,
				}}
			>
				Could not refresh: {error ?? "no answer"}.
				{asOf !== null && ` Showing ${clockText(new Date(asOf))}.`}
			</PanelNotice>
		) : view.notice === "busy" ? (
			<PanelNotice tone="warn">Still loading. WaveKit is busy.</PanelNotice>
		) : view.notice === "capped" ? (
			<PanelNotice>
				The first {countText(CHANNELS_WINDOW_MAX)} frequencies are listed.
				Search to narrow them.
			</PanelNotice>
		) : view.notice === "indexing" ? (
			<PanelNotice>Indexing recordings. The numbers still grow.</PanelNotice>
		) : (
			<PanelNotice />
		)
	const total = meta?.channels ?? items.length
	const empty = view.body === "empty" && (
		<Nothing searching={searching} kept={filter === "kept"} />
	)
	// a chosen channel the search no longer matches keeps the way back above the reason
	if (empty !== false && chosen === null)
		return (
			<>
				{notice}
				{empty}
			</>
		)
	const line = (i: number) => {
		const g = items[i]
		const key = keys[i]
		if (g === undefined || key === undefined) return null
		return (
			<Channel
				key={key}
				id={key}
				top={virtual.topOf(i)}
				group={g}
				position={i + 2}
				setSize={total + 1}
				measure={measure}
				selected={chosen === key}
				tabStop={stop === key}
				now={now}
				onChoose={choose}
			/>
		)
	}
	const shownAt = virtual.kept.map(k => k.index)
	for (let i = win.start; i < win.end; i++) shownAt.push(i)
	shownAt.sort((a, b) => a - b)
	return (
		<>
			<PanelProgress on={view.progress === true} />
			{notice}
			<div
				ref={box}
				className="wkrf-list"
				role="listbox"
				aria-label="Frequencies"
				onKeyDown={onKeyDown}
				onPointerEnter={() => held({ pointer: true })}
				onPointerLeave={() => held({ pointer: false })}
				onPointerDown={() => held({ keyboard: false })}
				onBlur={e => {
					if (!e.currentTarget.contains(e.relatedTarget as Node | null))
						held({ keyboard: false })
				}}
			>
				<div className="wkrf-top">
					<button
						type="button"
						role="option"
						aria-selected={chosen === null}
						aria-setsize={total + 1}
						aria-posinset={1}
						data-channel={ALL}
						tabIndex={stop === ALL ? 0 : -1}
						className="wk-row wkrf-row"
						onClick={() => choose(ALL)}
					>
						<span className="wkrf-all">All frequencies</span>
						<span className="wkrf-count">
							{meta?.recordings == null ? "" : countText(meta.recordings)}
						</span>
					</button>
				</div>
				{empty}
				<div className="wkrf-wrap" hidden={empty !== false}>
					{scrolled && heldNew > 0 && (
						<button
							type="button"
							className="wkr-newpill"
							title="Show the frequencies heard since"
							onClick={() => {
								channels.release()
								if (order === "latest") toTop()
							}}
						>
							{order === "latest" ? "↑ " : ""}
							{countText(heldNew)} new
						</button>
					)}
					<div
						ref={scroller}
						className="wkrf-scroll wk-scroll"
						onScroll={virtual.onScroll}
					>
						{/* one flat list, each line at its own height: the focused line stays the same element in and out of view */}
						<div style={{ height: win.total, position: "relative" }}>
							{shownAt.map(line)}
						</div>
						{pageError !== null && more && (
							<p className="wkr-foot" data-wk-load-failed="">
								Could not load more frequencies.{" "}
								<button
									type="button"
									className="wk-btn"
									data-variant="ghost"
									data-size="sm"
									onClick={() => void channels.loadMore()}
								>
									Try again
								</button>
							</p>
						)}
					</div>
				</div>
			</div>
		</>
	)
}

/** Why no channel is listed, and the way out of a search. */
function Nothing({ searching, kept }: { searching: boolean; kept: boolean }) {
	return (
		<div className="wkrf-empty">
			<span className="wkr-empty-title">
				{searching
					? "Nothing matches"
					: kept
						? "Nothing kept yet"
						: "No recordings yet"}
			</span>
			<span className="wkr-empty-text">
				{searching
					? "No frequency holds a recording the search matches."
					: kept
						? "The frequencies of kept recordings are listed here."
						: "Each frequency WaveKit records on is listed here."}
			</span>
			{searching && (
				<button
					type="button"
					className="wk-btn"
					data-variant="outline"
					data-size="lg"
					onClick={clearSearch}
				>
					Clear search
				</button>
			)}
		</div>
	)
}

function Channel({
	id,
	top,
	group: g,
	position,
	setSize,
	measure,
	selected,
	tabStop,
	now,
	onChoose,
}: {
	id: string
	/** Where the line stands in the list, px. */
	top: number
	group: RecordingFrequencyGroup
	position: number
	setSize: number
	measure: (el: HTMLElement | null) => (() => void) | undefined
	selected: boolean
	tabStop: boolean
	now: Date
	onChoose: (key: string) => void
}) {
	useDisplay() // times follow Settings › Display
	return (
		<button
			ref={measure}
			data-key={id}
			data-channel={id}
			type="button"
			role="option"
			aria-label={channelSpoken(g, now)}
			aria-selected={selected}
			aria-setsize={setSize}
			aria-posinset={position}
			tabIndex={tabStop ? 0 : -1}
			className="wk-row wkrf-row"
			style={{ transform: `translateY(${top}px)` }}
			title={g.name ?? undefined}
			onClick={() => onChoose(id)}
		>
			{g.frequencyHz === null ? (
				<span className="wkrf-all">{UNKNOWN_LABEL}</span>
			) : (
				<>
					<span className="wkrf-mhz">{keyMHz(g.frequencyHz)}</span>
					<span className="wkrf-name">{g.name ?? ""}</span>
				</>
			)}
			<span className="wkrf-kind">{channelKinds(g)}</span>
			<span className="wkrf-heard">{heardLabel(g.latest, now)}</span>
			<span className="wkrf-count">{countText(g.count)}</span>
		</button>
	)
}
