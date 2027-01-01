import "./scanner-drawer.css"

// The Scanner drawer (Scanner board; DESIGN.md "Scanner second pass"): header "Scanner · count · Scan a
// band · ×", Watch here as one row (or Show plan / Hide plan while a sweep runs, with its live hit log),
// the discoveries list with typed-chip search and sort, and a footer honest about coverage (results land in the app toast).
// The 2 Hz sweep progress is read only by the header count and the footer.
import { useEffect, useRef, useState } from "react"

import { useDisplay } from "../../display.ts"
import { useReadOnly, useServices } from "../../../app/context.ts"
import { useStore } from "../../../data/index.ts"
import { Drawer } from "../../../ui/Drawer.tsx"
import { Seg } from "../../../ui/Seg.tsx"
import { Skeleton } from "../../../ui/Skeleton.tsx"
import { Switch } from "../../../ui/Switch.tsx"
import { useNow, useTunerState } from "../../hooks.ts"
import { ResumeScan } from "../ResumeScan.tsx"
import { closePlan, openDiscovery, openPlan, scannerUi } from "../ui-store.ts"
import { DiscoveryList } from "./DiscoveryList.tsx"
import { HitLog } from "./HitLog.tsx"
import { ScanIcon } from "./icons.tsx"
import { closeMoreMenu, MoreMenu } from "./MoreMenu.tsx"
import {
	footerText,
	headerCount,
	iqCaptureText,
	isOneHop,
	spanText,
} from "./rows.ts"
import { buildDiscoveryQuery, sameQuery } from "./search.ts"
import { SearchBar } from "./SearchBar.tsx"
import type { DrawerTab } from "./state.ts"
import {
	clearSearch,
	drawerView,
	setTab,
	watchController,
	watchView,
} from "./state.ts"

export function ScannerDrawer({ onClose }: { onClose: () => void }) {
	useDisplay() // times follow Settings › Display
	const { data } = useServices()
	const scanner = data.scanner
	const root = useRef<HTMLElement>(null)
	const statusCode = useStore(scanner, s => s.statusErrorCode)
	const statusError = useStore(scanner, s =>
		s.status === null ? s.statusError : null,
	)
	const enabled = useStore(scanner, s => s.status?.enabled ?? null)
	const sweepId = useStore(scanner, s => s.sweep?.id ?? null)
	const tab = useStore(drawerView, s => s.tab)
	const readOnly = useReadOnly()

	useEffect(() => () => closeMoreMenu(), [])

	const close = () => {
		closePlan()
		onClose()
	}

	const issue = useStore(scanner, s => s.status?.stateIssue)
	const backup = useStore(scanner, s => s.status?.stateBackup?.outcome)
	const ready = backup === "taken" || backup === "none"
	const recovery = useStore(scanner, s => s.status?.historyRecovery)
	const paused = useStore(scanner, s => s.status?.retentionPaused)
	const missing = statusCode === "NOT_FOUND"
	const disabled = statusCode === "SCANNER_DISABLED" || enabled === false
	const usable = !issue && !missing && !disabled

	return (
		<Drawer
			ref={root}
			title="Scanner"
			className="wks-drawer"
			onClose={close}
			closeLabel="Close scanner"
			actions={<HeaderActions usable={usable && !readOnly} />}
		>
			{!issue && recovery && (
				<HistoryRecovery
					key={recovery}
					generation={recovery}
					readOnly={readOnly}
				/>
			)}
			{issue === "state-unreadable" ? (
				<Unavailable
					title="WaveKit could not read scanner history"
					text="Check access to the snapshot and journal, then restart. You can still listen and use Activity."
				/>
			) : issue === "state-marker-unavailable" && backup === "pending" ? (
				<Unavailable
					title="Preparing scanner history"
					text="You can listen now. If the backup stalled, restart after it finishes to enable saving."
				/>
			) : issue === "state-marker-unavailable" && ready ? (
				<Unavailable
					title="Scanner history is ready"
					text="Restart WaveKit to resume scanning and saving. You can still listen."
				/>
			) : issue === "state-marker-unavailable" ? (
				<Unavailable
					title="WaveKit could not save the state format"
					text="Check storage and restart to resume scanning and saving. You can still listen."
				/>
			) : issue ? (
				<Unavailable
					title="A newer WaveKit saved this state"
					text="Nothing was deleted. Install the newer version again to resume scanning and saving. You can still listen."
				/>
			) : missing ? (
				<Unavailable
					title="No scanner on this WaveKit"
					text="This core has no scanner routes. Update WaveKit to find signals."
				/>
			) : disabled ? (
				<Unavailable
					title="Scanner is off"
					text="Turn it on with scanner.enabled in the WaveKit config."
				/>
			) : statusError !== null ? (
				<Unavailable
					title="Could not reach the scanner"
					text={statusError}
					retry={() => void scanner.load()}
				/>
			) : (
				<>
					<div className="wks-top">
						{paused && (
							<p className="wks-banner" role="status">
								Automatic cleanup paused. Check access to settings.json and
								restart.
							</p>
						)}
						{readOnly && (
							<p className="wks-banner" role="status">
								<ScanIcon name="lock" size={15} />
								View only · your access can follow scans but not change them
							</p>
						)}
						{sweepId !== null ? <PlanRow /> : <WatchRow readOnly={readOnly} />}
					</div>
					{sweepId !== null && (
						<div className="wks-tabs">
							<Seg<DrawerTab>
								label="Show"
								wide
								value={tab}
								onChange={setTab}
								options={[
									{ value: "scan", label: "This scan" },
									{ value: "all", label: "All discoveries" },
								]}
							/>
						</div>
					)}
					{sweepId !== null && tab === "scan" ? (
						<SweepHits jobId={sweepId} />
					) : (
						<Discoveries />
					)}
				</>
			)}
			<Footer />
			<MoreMenu root={root} />
		</Drawer>
	)
}

function HeaderActions({ usable }: { usable: boolean }) {
	const planOpen = useStore(scannerUi, s => s.planOpen)
	const running = useStore(useServices().data.scanner, s => s.sweep !== null)
	return (
		<>
			<HeaderCount />
			<span className="wks-head-gap" />
			{usable && !running && (
				<button
					type="button"
					className="wk-chip wks-plan-btn"
					aria-pressed={planOpen}
					title={
						planOpen ? "Hide the plan" : "Plan a scan of one or more bands"
					}
					onClick={() => (planOpen ? closePlan() : openPlan())}
				>
					<ScanIcon name="scanner" size={15} />
					Scan a band
				</button>
			)}
		</>
	)
}

function HeaderCount() {
	const scanner = useServices().data.scanner
	const sweep = useStore(scanner, s => s.sweep)
	const found = useStore(scanner, s =>
		s.sweep ? (s.jobHits.get(s.sweep.id)?.size ?? 0) : 0,
	)
	const freshLocal = useStore(scanner, s => {
		const hits = s.sweep ? s.jobHits.get(s.sweep.id) : undefined
		let n = 0
		if (hits) for (const h of hits.values()) if (h.firstSeenInJob) n++
		return n
	})
	const freshCore = useStore(scanner.progress, p => p?.newDiscoveries ?? null)
	const listed = useStore(
		scanner,
		s => s.discoveries.items.filter(d => d.operator?.lockout !== true).length,
	)
	const more = useStore(scanner, s => s.discoveries.nextCursor !== null)
	const loaded = useStore(scanner, s => s.discoveries.loaded)
	const text = headerCount({
		sweep,
		found,
		fresh: Math.max(freshLocal, freshCore ?? 0),
		listed,
		more,
		loaded,
	})
	if (!text) return null
	return (
		<span
			className="wks-count"
			title={
				sweep
					? isOneHop(sweep)
						? "Fits in one hop: the receiver stays put and watches the whole range at once"
						: `Steps through ${sweep.plan.hops.length} hops`
					: undefined
			}
		>
			{text}
		</span>
	)
}

function WatchRow({ readOnly }: { readOnly: boolean }) {
	const { data } = useServices()
	const tuner = useTunerState()
	const sourceId = tuner?.sourceId ?? null
	const watch = watchController(data.api, data.scanner)
	const state = useStore(watch)
	const engine = useStore(data.scanner, s =>
		s.status?.engines.find(e => e.sourceId === sourceId),
	)
	useEffect(() => {
		void watch.load()
	}, [watch])
	const v = watchView(sourceId, state, engine, readOnly)
	const span = tuner ? spanText(tuner.frequency, tuner.sampleRate) : null
	const tip = "Finds signals where you are tuned. Never moves the receiver."
	return (
		<>
			<section
				className="wks-watch"
				data-on={v.on || undefined}
				aria-label="Watch here"
			>
				<ScanIcon
					name={v.on ? "eye" : "eye-off"}
					size={16}
					className="wks-watch-eye"
				/>
				<span id="wks-watch-head" className="wks-watch-head" title={tip}>
					<b>Watch here</b>
					<span className="wks-quiet"> · {v.on && span ? span : "Off"}</span>
				</span>
				<span className="wks-gap" />
				{v.on && (
					<span
						className="wks-watch-looks"
						title="Watch here tries every protocol. Choosing them needs core support (passive protocols)."
					>
						Any signal
					</span>
				)}
				{v.canToggle || state.pending !== null ? (
					<Switch
						size="row"
						checked={v.on}
						disabled={!v.canToggle}
						aria-labelledby="wks-watch-head"
						title={tip}
						onChange={on => {
							if (sourceId) void watch.setWatching(sourceId, on)
						}}
					/>
				) : (
					<span className="wks-watch-ro" title={v.why ?? undefined}>
						{v.on ? "On" : "Off"}
					</span>
				)}
			</section>
			{state.error && (
				<p className="wks-watch-error" role="alert">
					Could not change Watch here: {state.error}
				</p>
			)}
		</>
	)
}

function PlanRow() {
	const planOpen = useStore(scannerUi, s => s.planOpen)
	return (
		<button
			type="button"
			className="wk-btn wks-planrow"
			data-variant="outline"
			data-size="lg"
			aria-expanded={planOpen}
			onClick={() => (planOpen ? closePlan() : openPlan())}
		>
			<ScanIcon name={planOpen ? "chevron-right" : "chevron-left"} size={15} />
			{planOpen ? "Hide plan" : "Show plan"}
		</button>
	)
}

function SweepHits({ jobId }: { jobId: string }) {
	const oneHop = useStore(useServices().data.scanner, s =>
		s.sweep ? isOneHop(s.sweep) : false,
	)
	return <HitLog jobId={jobId} oneHop={oneHop} />
}

function Discoveries() {
	const scanner = useServices().data.scanner
	const tokens = useStore(drawerView, s => s.tokens)
	const sort = useStore(drawerView, s => s.sort)
	const showWeak = useStore(drawerView, s => s.showWeak)
	const evidence = useStore(scanner, s => s.discoveries.evidenceSupported)
	const loaded = useStore(scanner, s => s.discoveries.loaded)
	const loading = useStore(scanner, s => s.discoveries.loading)
	const error = useStore(scanner, s => s.discoveries.error)
	const count = useStore(scanner, s => s.discoveries.items.length)
	const more = useStore(scanner, s => s.discoveries.nextCursor !== null)

	// a new search closes the open row (the first run keeps one opened from elsewhere)
	const first = useRef(true)
	useEffect(() => {
		if (first.current) first.current = false
		else openDiscovery(null)
		const q = buildDiscoveryQuery(tokens, sort, evidence ? showWeak : null)
		const d = scanner.get().discoveries
		if (!d.loaded || !sameQuery(d.query, q)) void scanner.refreshDiscoveries(q)
	}, [tokens, sort, showWeak, evidence, scanner])

	const searching = tokens.length > 0
	return (
		<>
			<SearchBar
				count={searching && loaded ? `${count}${more ? "+" : ""}` : null}
			/>
			{error && (
				<p className="wks-note" data-tone="warn" data-wk-load-failed="">
					Could not load discoveries: {error}{" "}
					<button
						type="button"
						className="wks-link"
						onClick={() => void scanner.refreshDiscoveries()}
					>
						Try again
					</button>
				</p>
			)}
			{!loaded && loading && <Skeleton rows={6} label="discoveries" />}
			{loaded &&
				count === 0 &&
				!loading &&
				!error &&
				(searching ? (
					<div className="wks-empty">
						<span className="wks-empty-title">Nothing matches</span>
						<span className="wks-empty-text">
							Ignored signals are searched too.
						</span>
						<button
							type="button"
							className="wk-btn"
							data-variant="outline"
							data-size="lg"
							onClick={clearSearch}
						>
							Clear search
						</button>
					</div>
				) : (
					<div className="wks-empty">
						<span className="wks-empty-icon">
							<ScanIcon name="scanner" size={22} />
						</span>
						<span className="wks-empty-title">Nothing found yet</span>
						<span className="wks-empty-text">
							Signals the scanner finds land here.
						</span>
					</div>
				))}
			{(count > 0 || !loaded) && <DiscoveryList />}
		</>
	)
}

function Footer() {
	const { data } = useServices()
	const scanner = data.scanner
	const readOnly = useReadOnly()
	const sweep = useStore(scanner, s => s.sweep)
	const lastSweep = useStore(scanner, s =>
		s.sweep === null && s.lastSweepId !== null
			? (s.jobs.get(s.lastSweepId) ?? null)
			: null,
	)
	const found = useStore(scanner, s => {
		const id = s.sweep?.id ?? s.lastSweepId
		return id
			? (s.jobHits.get(id)?.size ?? s.jobHitStats.get(id)?.discoveries ?? 0)
			: 0
	})
	const passive = useStore(scanner, s => s.passive)
	const iq = useStore(scanner, s => s.status?.iqCapture)
	const progress = useStore(scanner.progress)
	const tuner = useTunerState()
	const watch = useStore(watchController(data.api, scanner))
	const engine = useStore(scanner, s =>
		s.status?.engines.find(e => e.sourceId === tuner?.sourceId),
	)
	const watching = watchView(
		tuner?.sourceId ?? null,
		watch,
		engine,
		readOnly,
	).on
	// ticks while idle; while a sweep runs, progress re-renders this anyway
	useNow(true, 15_000)
	const now = Date.now()
	const text = footerText({
		sweep,
		lastSweep,
		progress,
		passive,
		watching,
		found,
		readOnly,
		now,
	})
	const capture = iqCaptureText(iq)
	const amber = sweep?.state === "paused"
	return (
		<footer className="wks-footer" data-tone={amber ? "amber" : undefined}>
			<span className="wks-ellipsis" title={text}>
				{text}
			</span>
			{sweep && <ResumeScan job={sweep} />}
			{capture && (
				<span
					className="wks-footer-iq wks-ellipsis"
					title={capture.title}
					data-tone={capture.amber ? "amber" : undefined}
				>
					{capture.text}
				</span>
			)}
		</footer>
	)
}

function Unavailable({
	title,
	text,
	retry,
}: {
	title: string
	text: string
	retry?: () => void
}) {
	return (
		// a scanner that is off or missing is a normal state; one that can be retried failed to load
		<div className="wks-empty" data-wk-load-failed={retry ? "" : undefined}>
			<span className="wks-empty-icon">
				<ScanIcon name="scanner" size={22} />
			</span>
			<span className="wks-empty-title">{title}</span>
			<span className="wks-empty-text">{text}</span>
			{retry && (
				<button
					type="button"
					className="wk-btn"
					data-variant="outline"
					data-size="lg"
					onClick={retry}
				>
					Try again
				</button>
			)}
		</div>
	)
}

function HistoryRecovery({
	generation,
	readOnly,
}: {
	generation: string
	readOnly: boolean
}) {
	const { data } = useServices()
	const [state, setState] = useState<"idle" | "saving" | "failed">("idle")
	const accept = async () => {
		setState("saving")
		try {
			await data.api.patch("/api/scanner/settings", {
				acceptRecoveredHistory: generation,
			})
			await data.scanner.loadStatus()
			setState("idle")
		} catch {
			setState("failed")
			void data.scanner.loadStatus()
		}
	}
	return (
		<div className="wks-top">
			<p role="status" className="wks-banner">
				Some scanner history is missing. Earlier recordings are protected. Check
				your Keeps before allowing cleanup to delete older files.
			</p>
			{!readOnly && (
				<button
					type="button"
					className="wk-btn"
					disabled={state === "saving"}
					onClick={() => void accept()}
				>
					Accept recovered history and resume cleanup
				</button>
			)}
			{state === "failed" && (
				<span role="alert">
					Could not resume cleanup. Check scanner status and try again.
				</span>
			)}
		</div>
	)
}
