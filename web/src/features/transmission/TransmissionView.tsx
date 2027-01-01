import "./transmission.css"

// The Transmission view: one transmission, pushed into the drawer the user is in, in the order a listener asks
// about it: what and where, large; Listen; Keep, Download, Tune; the facts as tiles (Tone, Signal, or a digital call's
// Talkgroup and Radio); its copies (Copy of / Also heard on); the Conversation, oldest first with Play all; the
// channel's doors (everything heard here, what the scanner found); and, collapsed, the Technical details: the facts in words
// and rounded units, the important first, then, collapsed again, the Identifiers, each with a copy button. It renders only the Transmission DTO (loadTransmission); Back and Esc return to the origin in one step.
import type { ActivityRecord, JsonValue } from "@wavekit/api-types"
import { Fragment, useEffect, useMemo, useRef, useState } from "react"
import { z } from "zod"

import { useServices } from "../../app/context.ts"
import { errorMessage } from "../../data/index.ts"
import {
	evidenceOfRecord,
	knownRecordingName,
	liveTransmissionName,
	recordingName,
	useRecordingNames,
} from "../../data/recording-names.ts"
import { showAppToast } from "../../shell/toast.ts"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { IconButton } from "../../ui/IconButton.tsx"
import { Label } from "../../ui/Label.tsx"
import {
	SavingDisc,
	SavingWave,
	useRecordingSaving,
} from "../activity/ActivityPlayback.tsx"
import { useDisplay } from "../display.ts"
import { JsonView } from "../messages/JsonView.tsx"
import { channelMHz, rasterHz, savedNameAt, useSavedNames } from "../naming.ts"
import { KeepButton, PlayDisc, WaveView } from "../playback/PlaybackUi.tsx"
import type { QueueRef } from "../playback/service.ts"
import { RecIcon } from "../recordings/icons.tsx"
import { formatBytes } from "../recordings/model.ts"
import type { TransmissionDto, TransmissionMember } from "./contract.ts"
import { parseRef, refText } from "./contract.ts"
import {
	callDetails,
	loadTransmission,
	TransmissionNotFoundError,
} from "./load.ts"
import type { OpenTransmission } from "./nav.ts"
import {
	activityLists,
	escapeGoesBack,
	followsPlayer,
	openChannelHistory,
	openInScanner,
	playingTransmission,
	replaceTransmission,
} from "./nav.ts"
import {
	admissionRows,
	alsoHeardText,
	channelText,
	codeText,
	copyOfText,
	moreCopiesText,
	CLOSE_WORDS,
	ctcssText,
	dateTimeText,
	dbfsText,
	dbText,
	durationWords,
	FINISH_CUT_WORDS,
	FLAG_WORDS,
	GONE_WORDS,
	idSegments,
	ITEM_CUT_WORDS,
	KEPT_BY_WORDS,
	measuredText,
	NO_AUDIO_WORDS,
	signalText,
	SPEECH_WORDS,
	startText,
	TONE_FROM_WORDS,
	TONE_NOT_STORED,
	toneRow,
	TRANSMISSION_STARTED,
	utcText,
	wordsFor,
} from "./words.ts"

const DETAILS_KEY = "wavekit.web.transmission.detailsOpen"

function readDetailsOpen(): boolean {
	try {
		return globalThis.localStorage?.getItem(DETAILS_KEY) === "1"
	} catch {
		return false
	}
}

function writeDetailsOpen(open: boolean): void {
	try {
		globalThis.localStorage?.setItem(DETAILS_KEY, open ? "1" : "0")
	} catch {
		// private windows and full storage: remembered for this page only
	}
}

/** The part of the Clipboard API Copy uses (absent on plain HTTP and in some embedded browsers). */
export interface ClipboardLike {
	writeText(text: string): Promise<void>
}

/** Copies `value` and says so in a toast either way; resolves to whether it was copied. */
export async function copyValue(
	value: string,
	clipboard: ClipboardLike | undefined = globalThis.navigator?.clipboard,
	toast: typeof showAppToast = showAppToast,
): Promise<boolean> {
	if (!clipboard) {
		toast("Could not copy: this browser blocks the clipboard here", {
			tone: "warn",
		})
		return false
	}
	try {
		await clipboard.writeText(value)
		toast("Copied")
		return true
	} catch {
		toast("Could not copy", { tone: "warn" })
		return false
	}
}

/**
 * What a transmission is, in content words, when nobody is named: a recording's own name ("FM voice", "Digital signal"), a
 * live one's modulation ("FM transmission"), "Digital voice".
 */
export function transmissionWhat(t: TransmissionDto): string {
	if (t.identity?.talkgroup) return `TG ${t.identity.talkgroup}`
	if (t.identity?.label) return t.identity.label
	if (t.kind === "voice-analog") {
		const key = t.refs.recordingKeys[0] ?? null
		if (t.recordingKind === "scanner-analog")
			return recordingName(key, {
				...evidenceOfRecord(t.raw.activity as ActivityRecord | null),
				...(t.verdict.speech !== "unchecked"
					? { speech: t.verdict.speech }
					: {}),
			})
		return (
			(key !== null ? knownRecordingName(key) : null) ??
			liveTransmissionName(t.protocol?.replace(/^analog-?/, ""))
		)
	}
	if (t.kind === "voice-digital") return "Digital voice"
	return "Transmission"
}

/** The title: the channel's saved name, else what it is. */
export function transmissionHeading(t: TransmissionDto): string {
	return savedNameAt(t.channel.hz) ?? t.channel.name ?? transmissionWhat(t)
}

const KeptRecordTimes = z.object({
	kind: z.literal("recording-change"),
	payload: z.object({
		observationStartedAt: z.string().nullable(),
		finalizedAt: z.string(),
		signal: z.object({ startedAt: z.string() }).optional(),
	}),
})

/**
 * The times a kept file known only from its Activity record carries (no recording read, so no start of its own):
 * its transmission's start (not when the record has the signal's own, which the header shows) and its keep. Null for any other transmission.
 */
export function keptRecordTimes(
	t: TransmissionDto,
): { transmissionStartedAt: string | null; keptAt: string } | null {
	if (t.raw.recording !== null) return null
	const r = KeptRecordTimes.safeParse(t.raw.activity)
	if (!r.success) return null
	const signal = r.data.payload.signal !== undefined
	if (t.startedAt !== null && !signal) return null
	return {
		transmissionStartedAt: signal ? null : r.data.payload.observationStartedAt,
		keptAt: r.data.payload.finalizedAt,
	}
}

/** One fact tile: a short value and what it is, the same shape for an analog and a digital transmission. */
export interface FactTile {
	term: string
	value: string
	note: string
	/** Why there is no value (a tooltip). */
	hint: string | null
	/** Nothing measured or heard: drawn quietly. */
	quiet: boolean
	/** Signal only: how many of four bars. */
	bars?: number
}

const tile = (
	term: string,
	value: string,
	note: string,
	more: Partial<FactTile> = {},
): FactTile => ({ term, value, note, hint: null, quiet: false, ...more })

/** The tiles under the player: the tone always for analog FM; who and how for a digital call; the signal when it was measured. */
export function factTiles(t: TransmissionDto): FactTile[] {
	const tiles: FactTile[] = []
	if (t.kind === "voice-digital") {
		// with no channel known, the title is already the talkgroup
		if (t.identity?.talkgroup && t.channel.hz !== null)
			tiles.push(tile("Talkgroup", t.identity.talkgroup, "Who it was for"))
		else if (t.identity?.label && t.channel.hz !== null)
			tiles.push(tile("Call", t.identity.label, "Who it was for"))
		if (t.identity?.radio)
			tiles.push(tile("Radio", t.identity.radio, "Who was speaking"))
	}
	if (t.tone !== null) {
		const row = toneRow(t.tone)
		const m = /^(CTCSS|DCS) (.+)$/.exec(row.value)
		tiles.push(
			m
				? tile("Tone", m[2]!, m[1]!)
				: row.value === TONE_NOT_STORED
					? tile("Tone", "Heard", "Which one was not stored")
					: tile("Tone", row.hint === null ? "None" : "Unknown", row.value, {
							hint: row.hint,
							quiet: true,
						}),
		)
	}
	const snr = t.signal?.snrDb
	if (typeof snr === "number" && Number.isFinite(snr)) {
		// the bars follow the number shown
		const db = Math.round(snr)
		tiles.push(
			tile(
				"Signal",
				signalText(snr)!.split(",")[0]!,
				`${db} dB over the noise`,
				{ bars: db >= 30 ? 4 : db >= 20 ? 3 : db >= 10 ? 2 : 1 },
			),
		)
	}
	return tiles
}

/** "DMR voice", or "Digital voice" when its protocol is not known. */
function digitalText(t: TransmissionDto): string {
	return t.protocol ? `${protocolText(t.protocol)} voice` : "Digital voice"
}

/** "DMR", "P25", "D-STAR": a decoder protocol as people write it. */
export function protocolText(protocol: string): string {
	const p = protocol.toLowerCase()
	return p === "dstar" || p === "d-star" ? "D-STAR" : protocol.toUpperCase()
}

/** When it was: its start, or when it was kept for a file known only from its record. */
export function headerTime(t: TransmissionDto): string {
	const start = startText(t.startedAt)
	if (start !== "") return start
	const kept = startText(keptRecordTimes(t)?.keptAt)
	return kept === "" ? "" : `Kept at ${kept}`
}

function SignalBars({ level }: { level: number }) {
	return (
		<svg className="wkt-bars" viewBox="0 0 20 16" aria-hidden="true">
			{[0, 1, 2, 3].map(i => (
				<rect
					key={i}
					x={i * 5.2}
					y={12 - i * 4}
					width={3.4}
					height={4 + i * 4}
					rx={1}
					data-on={i < level || undefined}
				/>
			))}
		</svg>
	)
}

/** The Conversation's queue: every member with audio, oldest first, under its own list (no list rewrites it). */
export function conversationQueue(
	t: TransmissionDto,
	source: "recordings" | "activity",
	title: string,
): QueueRef | null {
	const members = t.group?.members ?? []
	const ids = members
		.map(m => m.audioId)
		.filter((id): id is string => id !== null)
	if (ids.length === 0) return null
	const titles: Record<string, string> = {}
	for (const m of members)
		if (m.audioId !== null)
			titles[m.audioId] = `${title} · ${startText(m.startedAt)}`
	return { source, list: "transmission", ids, titles }
}

/** Play all's queue: the Conversation's, each part playing on into the next whatever Auto-next says. */
export function playAllQueue(queue: QueueRef): QueueRef {
	return { ...queue, playAll: true }
}

/**
 * Whether a load may answer from the cache: only when the view follows the player, and not after a Retry until a
 * load succeeds (then the player's later steps use the cache again).
 */
export function retryGate(): {
	cached: (follow: boolean | undefined) => boolean
	retry: () => void
	loaded: () => void
} {
	let fresh = false
	return {
		cached: follow => follow === true && !fresh,
		retry: () => {
			fresh = true
		},
		loaded: () => {
			fresh = false
		},
	}
}

type LoadState =
	| { status: "loading" }
	| { status: "ready"; t: TransmissionDto; checking?: boolean; failed?: string }
	| { status: "missing"; reason: string }
	| { status: "error"; error: string }

export function TransmissionView({
	open,
	onBack,
}: {
	open: OpenTransmission
	onBack: () => void
}) {
	const services = useServices()
	const { data, playback } = services
	useDisplay() // times follow Settings › Display
	useSavedNames() // a saved name renames the title
	useRecordingNames() // what a recording holds names it
	const [state, setState] = useState<LoadState>({ status: "loading" })
	const [attempt, setAttempt] = useState(0)
	const gate = useRef(retryGate()).current
	const back = useRef<HTMLButtonElement>(null)
	const view = useRef<HTMLElement>(null)
	const key = refText(open.ref)
	const callKey = open.summary?.recording?.id
	const digital = callKey?.startsWith("dsd~") === true
	const settling = useRecordingSaving(digital ? callKey : null)
	const retry = () => {
		gate.retry()
		setAttempt(n => n + 1)
	}
	// the ref's text is its identity; the summary only seeds the first read
	const opened = useRef(open)
	opened.current = open
	const onBackRef = useRef(onBack)
	onBackRef.current = onBack

	// focus on Back when it opens, never when the player moves it on (focus stays where the user has it); a clicked
	// Conversation row gives it to Back itself (that row turns disabled as the current one)
	useEffect(() => back.current?.focus({ preventScroll: true }), [])
	const focusBack = () => back.current?.focus({ preventScroll: true })

	// Esc anywhere in the drawer (or on the drawer box, or the page after a lost focus) goes Back, before the
	// shell's Esc closes the drawer: a capture-phase hook, not the section's own handler
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const el = view.current
			if (
				!escapeGoesBack({
					key: e.key,
					defaultPrevented: e.defaultPrevented,
					target: e.target instanceof Node ? e.target : null,
					view: el,
					host: el?.closest(".wk-drawer") ?? null,
				})
			)
				return
			e.preventDefault()
			e.stopPropagation()
			onBackRef.current()
		}
		window.addEventListener("keydown", onKey, true)
		return () => window.removeEventListener("keydown", onKey, true)
	}, [])

	useEffect(() => {
		// The row already holds the facts. Wait for the shared settle timer or a
		// catalogue notice, then keep Saving in place through the exact lookup.
		const preview =
			digital && opened.current.summary
				? callDetails(opened.current.summary)
				: null
		setState(
			preview
				? { status: "ready", t: preview, checking: true }
				: { status: "loading" },
		)
		if (settling) return
		const abort = new AbortController()
		loadTransmission(opened.current.ref, {
			api: data.api,
			recordings: () => data.recordings.get().items,
			summary: opened.current.summary,
			signal: abort.signal,
			cached: gate.cached(opened.current.follow),
		}).then(
			t => {
				if (abort.signal.aborted) return
				gate.loaded()
				setState({ status: "ready", t })
			},
			(e: unknown) => {
				if (abort.signal.aborted) return
				if (preview) {
					setState({ status: "ready", t: preview, failed: errorMessage(e) })
					return
				}
				setState(
					e instanceof TransmissionNotFoundError
						? { status: "missing", reason: e.reason }
						: { status: "error", error: errorMessage(e) },
				)
			},
		)
		return () => abort.abort()
	}, [data, key, attempt, callKey, settling])

	const host = open.origin.host
	const audioId =
		state.status === "ready" ? (state.t.artefacts[0]?.id ?? null) : null

	// the player's Next, Prev, Auto-next or Play all moved on from the recording shown here: the view follows
	// (its content replaced, its origin kept)
	const shown = useRef(audioId)
	shown.current = audioId
	useEffect(() => {
		let before = playback.get().id
		return playback.subscribe(s => {
			const was = before
			before = s.id
			if (!followsPlayer(shown.current, was, s.id)) return
			const next = playingTransmission(s, activityLists(services.activity))
			if (next !== null) replaceTransmission(next.ref, next.summary, true)
		})
	}, [playback, services.activity])

	return (
		<section ref={view} className="wkt-view" aria-label="Transmission">
			<div className="wkt-bar">
				<Button
					ref={back}
					variant="ghost"
					size="sm"
					onClick={onBack}
					title={`Back to ${open.origin.label === "Back" ? "where you were" : open.origin.label}  Esc`}
				>
					‹ {open.origin.label}
				</Button>
			</div>
			<div className="wkt-body wk-scroll">
				{state.status === "loading" && (
					<p className="wkt-note" role="status">
						Loading this transmission…
					</p>
				)}
				{state.status === "missing" && (
					<p className="wkt-note" role="status">
						Not found: {state.reason}.
					</p>
				)}
				{state.status === "error" && (
					<p
						className="wkt-note"
						data-tone="warn"
						role="status"
						data-wk-load-failed=""
					>
						Could not load this transmission: {state.error}{" "}
						<button type="button" className="wkt-link" onClick={retry}>
							Retry
						</button>
					</p>
				)}
				{state.status === "ready" && (
					<Ready
						t={state.t}
						host={host}
						onPicked={focusBack}
						checking={state.checking === true}
						failed={state.failed ?? null}
						retry={retry}
						call={digital}
					/>
				)}
			</div>
		</section>
	)
}

function Ready({
	t,
	checking,
	failed,
	retry,
	call,
	host,
	onPicked,
}: {
	t: TransmissionDto
	checking: boolean
	failed: string | null
	retry: () => void
	call: boolean
	host: "recordings" | "activity"
	/** A Conversation row was picked: focus goes to Back (that row turns disabled). */
	onPicked: () => void
}) {
	const services = useServices()
	const title = transmissionHeading(t)
	const audio = t.artefacts.find(a => a.kind === "audio") ?? null
	const saving = useRecordingSaving(audio?.id ?? null)
	const queue = useMemo(
		() => conversationQueue(t, host, title),
		[t, host, title],
	)
	const own = useMemo<QueueRef | null>(
		() =>
			audio === null
				? null
				: {
						source: host,
						list: "transmission",
						ids: [audio.id],
						titles: { [audio.id]: title },
					},
		[audio, host, title],
	)
	const playQueue = () =>
		queue !== null && audio !== null && queue.ids.includes(audio.id)
			? queue
			: (own ?? { source: host, ids: [] })
	const when = headerTime(t)
	const name = savedNameAt(t.channel.hz) ?? t.channel.name
	const what = t.kind === "voice-digital" ? digitalText(t) : transmissionWhat(t)
	const mhz = t.channel.hz !== null ? channelMHz(t.channel.hz) : null
	const tiles = factTiles(t)
	const noAudio =
		audio === null
			? (wordsFor(NO_AUDIO_WORDS, t.noAudioReason) ?? "Not recorded")
			: null
	return (
		<>
			<header className="wkt-hero">
				<p className="wkt-eyebrow">
					<span>{what}</span>
					{when !== "" && (
						<time dateTime={t.startedAt ?? undefined}>{when}</time>
					)}
				</p>
				<h3 className="wkt-title" data-freq={name === null || undefined}>
					{name ?? mhz ?? transmissionWhat(t)}
					{name === null && mhz !== null && <small>MHz</small>}
				</h3>
				{name !== null && mhz !== null && <p className="wkt-sub">{mhz} MHz</p>}
			</header>

			<section
				className="wkt-listen"
				data-call={call || undefined}
				aria-label="Listen"
			>
				{checking || (audio !== null && saving) ? (
					<div className="wkt-listen-row">
						<SavingDisc />
						{/* the waveform's height, held: the swap to Play moves nothing */}
						<SavingWave />
					</div>
				) : audio !== null ? (
					<div className="wkt-listen-row">
						<PlayDisc
							id={audio.id}
							title={title}
							durationMs={audio.durationMs}
							queue={playQueue}
						/>
						<div className="wkt-wave">
							<WaveView
								id={audio.id}
								title={title}
								durationMs={audio.durationMs}
								queue={playQueue}
							/>
						</div>
					</div>
				) : (
					<p
						className="wkt-note"
						data-tone={failed ? "warn" : undefined}
						role="status"
					>
						{failed ? (
							<>
								Could not load this transmission: {failed}{" "}
								<button type="button" className="wkt-link" onClick={retry}>
									Retry
								</button>
							</>
						) : (
							noAudio
						)}
					</p>
				)}
			</section>

			<div className="wkt-actions" data-call={call || undefined}>
				{call && audio === null && (
					<>
						<span aria-hidden="true" />
						<span aria-hidden="true" />
					</>
				)}
				{audio !== null && !saving && (
					<>
						<KeepButton
							id={audio.inventoryId ?? audio.id}
							title={title}
							kept={audio.kept}
						/>
						<a
							className="wk-btn"
							data-variant="outline"
							href={services.data.recordings.fileUrl(
								audio.inventoryId ?? audio.id,
							)}
							download
							title={
								audio.bytes > 0
									? `Save the sound file (WAV, ${formatBytes(audio.bytes)})`
									: "Save the sound file (WAV)"
							}
						>
							<RecIcon name="download" size={15} />
							Download
						</a>
					</>
				)}
				{t.channel.hz !== null && (
					<Button
						variant="outline"
						title="Tune the receiver to this channel"
						onClick={() => void services.tuning.tune(rasterHz(t.channel.hz!))}
					>
						<RecIcon name="tune" size={15} />
						Tune
					</Button>
				)}
			</div>

			{tiles.length > 0 && (
				<dl className="wkt-tiles" aria-label="What we know">
					{tiles.map(r => (
						<div
							key={r.term}
							className="wkt-tile"
							data-quiet={r.quiet || undefined}
							title={r.hint ?? undefined}
						>
							<dt>{r.term}</dt>
							<dd>
								<strong>
									{r.value}
									{r.bars !== undefined && <SignalBars level={r.bars} />}
								</strong>
								<span>{r.note}</span>
							</dd>
						</div>
					))}
				</dl>
			)}

			{t.copy != null && <Copies copy={t.copy} onPicked={onPicked} />}

			{t.group !== null && (
				<Conversation
					t={t}
					queue={queue}
					self={audio?.id ?? null}
					onPicked={onPicked}
				/>
			)}

			<ChannelDoors t={t} />

			<Details t={t} />
		</>
	)
}

function Conversation({
	t,
	queue,
	self,
	onPicked,
}: {
	t: TransmissionDto
	queue: QueueRef | null
	self: string | null
	onPicked: () => void
}) {
	const { playback } = useServices()
	const members = t.group?.members ?? []
	const first = members[0]
	const last = members[members.length - 1]
	const span =
		first && last
			? Date.parse(last.startedAt) +
				(last.durationMs ?? 0) -
				Date.parse(first.startedAt)
			: 0
	const heading = t.group?.heuristic
		? `Around this time on this channel · ${members.length}`
		: `Conversation · ${members.length} transmissions over ${durationWords(span) ?? ""}`
	const longest = Math.max(1, ...members.map(m => m.durationMs ?? 0))
	const isSelf = (m: TransmissionMember) =>
		m.ref === refText({ recording: self ?? "" }) ||
		t.refs.recordingKeys.some(k => m.ref === refText({ recording: k }))
	return (
		<section aria-label="Conversation" className="wkt-conv">
			<div className="wkt-conv-head">
				<Label>{heading}</Label>
				<span className="wkt-gap" />
				{queue !== null && queue.ids[0] !== undefined && (
					<Button
						variant="tonal"
						size="sm"
						title="Play them in the order they were heard"
						onClick={() =>
							playback.play(
								queue.ids[0]!,
								playAllQueue(queue),
								0,
								queue.titles?.[queue.ids[0]!],
							)
						}
					>
						▶ Play all
					</Button>
				)}
			</div>
			{t.group?.heuristic && (
				<p className="wkt-hint">
					Recordings of this channel close in time; not known to be one
					exchange.
				</p>
			)}
			<ol className="wkt-conv-list">
				{members.map(m => {
					const current = isSelf(m)
					const ref = parseRef(m.ref)
					return (
						<li key={m.ref}>
							<button
								type="button"
								className="wk-row wkt-conv-row"
								data-size="dense"
								aria-current={current || undefined}
								disabled={current || ref === null}
								onClick={() => {
									if (ref === null) return
									replaceTransmission(ref)
									onPicked()
								}}
							>
								<time dateTime={m.startedAt}>{startText(m.startedAt)}</time>
								<span className="wkt-conv-bar" aria-hidden="true">
									<i
										style={{
											width: `${Math.max(4, (100 * (m.durationMs ?? 0)) / longest)}%`,
										}}
									/>
								</span>
								<span>{durationWords(m.durationMs) ?? ""}</span>
							</button>
						</li>
					)
				})}
			</ol>
		</section>
	)
}

/**
 * Copies (ghosts: the same audio heard again on another frequency, kept on disk): a copy links to its original
 * ("Copy of 156.8 MHz"), an original lists its copies ("Also heard on 156.9137 MHz (copy)"). Each opens that
 * recording's view in place; Back still goes to the origin.
 */
export function Copies({
	copy,
	onPicked,
}: {
	copy: NonNullable<TransmissionDto["copy"]>
	onPicked: () => void
}) {
	const open = (key: string) => {
		replaceTransmission({ recording: key })
		onPicked()
	}
	const more = moreCopiesText(copy.copiesTotal, copy.copies.length)
	const of = copy.of
	return (
		<section aria-label="Copies" className="wkt-copies">
			{of !== null && (
				<p className="wkt-line">
					<button
						type="button"
						className="wkt-link"
						title="The same audio, heard first on another frequency: open it"
						onClick={() => open(of.recordingKey)}
					>
						{copyOfText(of.hz)}
					</button>
				</p>
			)}
			{copy.copies.length > 0 && (
				<ul className="wkt-copy-list">
					{copy.copies.map(c => (
						<li key={c.recordingKey}>
							<button
								type="button"
								className="wkt-link"
								title="The same audio heard again there (a receiver ghost): open it"
								onClick={() => open(c.recordingKey)}
							>
								{alsoHeardText(c.hz)}
							</button>
						</li>
					))}
				</ul>
			)}
			{more !== null && <p className="wkt-hint">{more}</p>}
		</section>
	)
}

/** One way on from the channel: what is there, in words, and where it opens. */
function Door({
	icon,
	title,
	note,
	onClick,
}: {
	icon: "activity" | "scanner"
	title: string
	note: string
	onClick: () => void
}) {
	return (
		<button type="button" className="wk-row wkt-door" onClick={onClick}>
			<Icon name={icon} />
			<span>
				<b>{title}</b>
				<small>{note}</small>
			</span>
			<Icon name="chevron-down" className="wkt-door-go" />
		</button>
	)
}

function ChannelDoors({ t }: { t: TransmissionDto }) {
	const services = useServices()
	const hz = t.channel.hz
	const discovery = t.refs.ownerDiscoveryId ?? t.refs.discoveryId
	const summary = t.channelSummary
	const line = summary
		? [
				// the count behind it is the scanner's own checks, not transmissions: only its first date speaks
				summary.since
					? `First heard ${startText(summary.since).split(",")[0] ?? ""}`
					: null,
				summary.usualCtcssHz !== null
					? `usually ${ctcssText(summary.usualCtcssHz)}`
					: null,
			]
				.filter((x): x is string => x !== null)
				.join(" · ")
		: ""
	if (hz === null && discovery === null) return null
	return (
		<section aria-label="On this channel" className="wkt-doors">
			<Label>This channel</Label>
			<div className="wkt-door-list">
				{hz !== null && (
					<Door
						icon="activity"
						title="Everything heard here"
						note={
							line !== ""
								? line
								: "Every transmission on this channel, in Activity"
						}
						onClick={() => openChannelHistory(services.activity, hz)}
					/>
				)}
				{discovery !== null && (
					<Door
						icon="scanner"
						title="What the scanner found"
						note="Kind of signal, habits and measurements"
						onClick={() => void openInScanner(discovery, services.data.scanner)}
					/>
				)}
			</div>
		</section>
	)
}

/** One fact of Details: its value, and (for a time) the same instant in UTC under it and in its tooltip. */
export interface DetailFact {
	term: string
	value: string
	hint: string | null
	/** A time's ISO instant (the <time> element's dateTime). */
	iso: string | null
}

function timeFact(term: string, iso: string | null): DetailFact | null {
	const value = dateTimeText(iso)
	if (value === "" || iso === null) return null
	const utc = utcText(iso)
	// on the UTC clock (Settings › Display) the value already is UTC: no second line
	return { term, value, hint: value.endsWith("Z") ? null : utc, iso }
}

function fact(
	term: string,
	value: string | null,
	hint: string | null = null,
): DetailFact | null {
	return value === null || value === ""
		? null
		: { term, value, hint, iso: null }
}

/**
 * Details' facts, the important first (when, where, how long, speech, tone, why kept, copy of), then how it
 * ended, the signal and the file: every code as words (its readable form when no sentence is known), dB to one
 * decimal, frequencies in MHz, times local with UTC under them. Ids are not here: detailIds.
 */
export function detailFacts(
	t: TransmissionDto,
	fileBytes: number | null = null,
): DetailFact[] {
	const hz = t.channel.hz
	const ended = codeText(t.close?.reason, FINISH_CUT_WORDS, CLOSE_WORDS)
	const cut = codeText(t.verdict.itemCut, ITEM_CUT_WORDS)
	const tone = t.tone !== null ? toneRow(t.tone) : null
	const copies = t.copy?.copiesTotal ?? 0
	const times = keptRecordTimes(t)
	const facts: (DetailFact | null)[] = [
		timeFact(TRANSMISSION_STARTED, times?.transmissionStartedAt ?? null),
		timeFact("Kept at", times?.keptAt ?? null),
		timeFact("Started", t.startedAt),
		timeFact("Ended", t.endedAt),
		fact("Channel", channelText(hz)),
		fact(
			"Measured",
			t.channel.measuredHz !== null
				? measuredText(t.channel.measuredHz, hz !== null ? rasterHz(hz) : null)
				: null,
			t.channel.measuredHz !== null && hz !== null
				? "offset from the channel"
				: null,
		),
		fact(
			"Duration",
			durationWords(t.durationMs),
			t.part ? `Part ${t.part.index} of ${t.part.of}` : null,
		),
		fact("Speech", codeText(t.verdict.speech, SPEECH_WORDS)),
		tone === null
			? null
			: fact(
					"Tone",
					tone.value,
					tone.hint ?? wordsFor(TONE_FROM_WORDS, t.tone?.from),
				),
		fact("Why kept", codeText(t.verdict.keptBy, KEPT_BY_WORDS)),
		fact("Copy of", t.copy?.of ? copyOfText(t.copy.of.hz) : null),
		fact(
			"Copies",
			copies > 0
				? `${copies} on other ${copies === 1 ? "frequency" : "frequencies"}`
				: null,
		),
		fact("How it ended", ended ?? cut),
		fact("Cut", ended !== null && cut !== null && cut !== ended ? cut : null),
		fact(
			"Signal",
			dbText(t.signal?.snrDb),
			t.signal?.snrDb != null ? "over the noise" : null,
		),
		fact("Peak level", dbfsText(t.signal?.peakDbfs)),
		fact(
			"Flags",
			t.signal && t.signal.flags.length > 0
				? t.signal.flags.map(f => codeText(f, FLAG_WORDS)).join(" · ")
				: null,
		),
		fact(
			"File",
			fileBytes !== null
				? `${fileBytes > 0 ? formatBytes(fileBytes) : "size unknown"} · WAV`
				: null,
		),
		fact(
			"No longer readable",
			t.gone.length > 0
				? t.gone.map(g => codeText(g, GONE_WORDS)).join(", ")
				: null,
		),
	]
	return facts.filter((f): f is DetailFact => f !== null)
}

/** Details' identifiers, in a fixed order: every id the transmission is known by, for copying. */
export function detailIds(
	t: TransmissionDto,
): { term: string; value: string }[] {
	const ids: [string, string | null][] = [
		["Transmission", t.id],
		...t.refs.recordingKeys.map((k): [string, string] => ["Recording key", k]),
		["Observation", t.refs.observationId],
		["Discovery", t.refs.discoveryId],
		[
			"Owner discovery",
			t.refs.ownerDiscoveryId !== t.refs.discoveryId
				? t.refs.ownerDiscoveryId
				: null,
		],
		...t.refs.eventIds.map((k): [string, string] => ["Activity event", k]),
		["Operation", t.refs.operationId],
		["Receiver", t.sourceId],
	]
	return ids
		.filter((x): x is [string, string] => x[1] !== null && x[1] !== "")
		.map(([term, value]) => ({ term, value }))
}

/** An id that wraps only between its tokens (idSegments). */
function IdText({ value }: { value: string }) {
	const parts = idSegments(value)
	return (
		<code className="wkt-id">
			{parts.map((p, i) => (
				<Fragment key={i}>
					{p}
					{i < parts.length - 1 && <wbr />}
				</Fragment>
			))}
		</code>
	)
}

/** The expert Details: facts in words, then the collapsed Identifiers, the file and the stored JSON. */
export function Details({ t }: { t: TransmissionDto }) {
	const [open, setOpen] = useState(readDetailsOpen)
	const [rawOpen, setRawOpen] = useState(false)
	const audio = t.artefacts.find(a => a.kind === "audio") ?? null
	const facts = detailFacts(t, audio ? audio.bytes : null)
	const ids = detailIds(t)
	const admission = admissionRows(
		t.admission as Readonly<Record<string, unknown>> | null,
	)
	const copy = (value: string) => void copyValue(value)
	return (
		<details
			className="wkt-details"
			open={open}
			onToggle={e => {
				const next = e.currentTarget.open
				setOpen(next)
				writeDetailsOpen(next)
			}}
		>
			<summary>
				Technical details
				<Icon name="chevron-down" />
			</summary>
			<dl className="wkt-facts">
				{facts.map(f => (
					<div key={f.term} className="wkt-fact-row">
						<dt>{f.term}</dt>
						<dd>
							{f.iso !== null ? (
								<time dateTime={f.iso} title={utcText(f.iso)}>
									{f.value}
								</time>
							) : (
								<span>{f.value}</span>
							)}
							{f.hint !== null && <span className="wkt-hint">{f.hint}</span>}
						</dd>
					</div>
				))}
			</dl>
			{admission.length > 0 && (
				<section aria-label="How the recorder decided">
					<p className="wkt-sublabel">How the recorder decided</p>
					<dl className="wkt-facts">
						{admission.map(r => (
							<div key={r.term} className="wkt-fact-row">
								<dt>{r.term}</dt>
								<dd>
									<span>{r.value}</span>
								</dd>
							</div>
						))}
					</dl>
				</section>
			)}
			{ids.length > 0 && (
				<details className="wkt-idents">
					<summary>Identifiers · {ids.length}</summary>
					<dl className="wkt-ids">
						{ids.map(({ term, value }) => (
							<div key={`${term}:${value}`} className="wkt-id-row">
								<dt>{term}</dt>
								<dd>
									<IdText value={value} />
									<IconButton
										label={`Copy ${term.toLowerCase()}`}
										title="Copy"
										size="xs"
										className="wkt-copy"
										onClick={() => copy(value)}
									>
										<Icon name="copy" />
									</IconButton>
								</dd>
							</div>
						))}
					</dl>
				</details>
			)}
			{open && (
				// the stored JSON, collapsed too: drawn only once opened
				<details
					className="wkt-idents wkt-raw"
					open={rawOpen}
					onToggle={e => setRawOpen(e.currentTarget.open)}
				>
					<summary>Stored JSON</summary>
					{rawOpen && (
						<JsonView
							data={JSON.parse(JSON.stringify(t.raw)) as JsonValue}
							maxHeight={240}
							className="wkt-raw-json"
						/>
					)}
				</details>
			)}
		</details>
	)
}
