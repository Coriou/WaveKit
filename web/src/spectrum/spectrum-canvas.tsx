import { useEffect, useRef, type RefObject } from "react"
import {
	SpectrumEngine,
	type NavTraceEngine,
	type SpectrumEngineStatus,
	type SpectrumHealth,
} from "./engine.ts"
import type {
	SpectrumFrameMeta,
	SpectrumLayout,
	SpectrumLevels,
	SpectrumViewSpan,
} from "./protocol.ts"
import { DEFAULT_LAYOUT } from "./protocol.ts"
import { rampFromTheme } from "./ramp.ts"
import { historyDepth } from "./view.ts"
import { WebglRetry, tryWebglAgain } from "./webgl-retry.ts"

/** One per page: it outlives the canvas a retry remounts, so a failed attempt is remembered. */
const webglRetry = new WebglRetry()

export interface SpectrumCanvasProps {
	/** Source to show; null unsubscribes. */
	sourceId: string | null
	/** Frames per second and bins asked of the core (defaults: the core's). */
	hz?: number
	/**
	 * Also the waterfall texture width (at least MAX_BINS), fixed for the canvas's life: key the canvas
	 * on it to change it (a new engine, so the waterfall starts again from the backfill).
	 */
	bins?: number
	/**
	 * Recent waterfall rows the core replays on subscribe (WG1 backfill, ms, the core clamps to its
	 * limits), so the waterfall does not start empty.
	 */
	backfillMs?: number
	/** Visible span; null or absent shows the whole capture. */
	view?: SpectrumViewSpan | null
	levels?: SpectrumLevels
	layout?: Partial<SpectrumLayout>
	/** Colour ramp; default: the Match-accent ramp of the surrounding theme, followed live. */
	ramp?: Uint8Array
	onFrameMeta?: (meta: SpectrumFrameMeta) => void
	onStatus?: (status: SpectrumEngineStatus) => void
	/** Covered by an opaque view: stop drawing, keep the waterfall history. */
	paused?: boolean
	/** The receiver of `sourceId` is paused: no frames are due, so the stream is resubscribed only slowly until it resumes. */
	sourcePaused?: boolean
	/**
	 * Anything that should make frames flow again (feed state, centre, sample rate): each change
	 * kicks the stream, which resubscribes at once unless live frames are arriving.
	 */
	resync?: string
	/**
	 * The plot draws without WebGL2 and the browser has it again (the tab came back into view):
	 * remount the canvas (a new `key`) to draw with it.
	 */
	onWebglBack?: () => void
	/** Filled with the engine's level probe while mounted (hover readout); null otherwise. */
	probeRef?: RefObject<SpectrumProbe | null>
	/** Dev and test builds: filled with the engine while mounted, for the navigation trace (null otherwise). */
	traceEngineRef?: RefObject<NavTraceEngine | null> | undefined
	className?: string
}

/** The newest row's peak dBFS over [startHz, endHz], null when no row covers it. */
export type SpectrumProbe = (
	startHz: number,
	endHz: number,
) => Promise<number | null>

/** The page's debugging handle. */
interface WaveKitWindow {
	__wavekit?: { spectrumHealth?: () => SpectrumHealth }
}

const fill = { position: "relative", width: "100%", height: "100%" } as const
const THEME_ATTRIBUTES = [
	"data-wk-theme",
	"data-wk-accent",
	"data-wk-ground",
	"data-wk-waterfall",
	"class",
	"style",
]

/**
 * Spectrum trace + waterfall filling its parent. The canvas is created in an effect (a canvas can be
 * transferred to a worker only once, which a remount would otherwise repeat).
 */
export function SpectrumCanvas(props: SpectrumCanvasProps) {
	const hostRef = useRef<HTMLDivElement>(null)
	const engineRef = useRef<SpectrumEngine | null>(null)
	const propsRef = useRef(props)
	propsRef.current = props

	useEffect(() => {
		const host = hostRef.current
		if (!host) return
		const canvas = document.createElement("canvas")
		canvas.style.cssText =
			"position:absolute;inset:0;width:100%;height:100%;display:block"
		host.appendChild(canvas)
		const initial = propsRef.current
		// The texture depth is fixed for the engine's life: size it for the tallest this plot can get
		// (the screen), so the waterfall reaches the bottom edge after any resize.
		const dpr = window.devicePixelRatio || 1
		const tallest = Math.max(
			host.getBoundingClientRect().height,
			window.screen?.availHeight ?? 0,
			window.innerHeight,
		)
		const engine = new SpectrumEngine(canvas, {
			...(initial.bins !== undefined ? { texWidth: initial.bins } : {}),
			historyRows: historyDepth(
				tallest,
				dpr,
				initial.layout?.rowHeightCss ?? DEFAULT_LAYOUT.rowHeightCss,
			),
			...(initial.levels ? { levels: initial.levels } : {}),
			...(initial.layout ? { layout: initial.layout } : {}),
			ramp: initial.ramp ?? rampFromTheme(host),
		})
		engineRef.current = engine
		const probeRef = initial.probeRef
		if (probeRef)
			probeRef.current = (startHz, endHz) => engine.probe(startHz, endHz)
		const navRef = import.meta.env.DEV ? initial.traceEngineRef : undefined
		if (navRef) navRef.current = engine
		const offMeta = engine.onFrameMeta(meta =>
			propsRef.current.onFrameMeta?.(meta),
		)
		const offStatus = engine.onStatus(status => {
			if (status.type === "renderer") webglRetry.settled(status.kind)
			propsRef.current.onStatus?.(status)
		})

		const resize = () => {
			const rect = host.getBoundingClientRect()
			engine.resize(
				Math.max(1, rect.width),
				Math.max(1, rect.height),
				window.devicePixelRatio || 1,
			)
		}
		const observer = new ResizeObserver(resize)
		observer.observe(host)
		resize()

		// Follow theme and accent changes unless a ramp is given.
		const themeObserver = new MutationObserver(() => {
			if (!propsRef.current.ramp) engine.setRamp(rampFromTheme(host))
		})
		themeObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: THEME_ATTRIBUTES,
		})

		// A hidden tab may have had its socket closed or its timers held back: check at once on return.
		const onVisible = () => {
			if (document.visibilityState !== "visible") return
			engine.kick()
			// Graphics acceleration may be back. Only a plot in basic mode asks, where its renderer
			// lives, and not again before the wait a failed attempt left (webgl-retry.ts).
			void tryWebglAgain(
				webglRetry,
				engine,
				() => engineRef.current === engine,
				() => propsRef.current.onWebglBack?.(),
			)
		}
		document.addEventListener("visibilitychange", onVisible)
		// for a person or an agent looking at an empty plot: window.__wavekit.spectrumHealth()
		const debug = ((window as WaveKitWindow).__wavekit ??= {})
		const health = (): SpectrumHealth => engine.health()
		debug.spectrumHealth = health

		return () => {
			if (debug.spectrumHealth === health) delete debug.spectrumHealth
			document.removeEventListener("visibilitychange", onVisible)
			observer.disconnect()
			themeObserver.disconnect()
			if (probeRef) probeRef.current = null
			if (navRef?.current === engine) navRef.current = null
			offMeta()
			offStatus()
			engine.dispose()
			engineRef.current = null
			canvas.remove()
		}
	}, [])

	const { sourceId, hz, bins, backfillMs } = props
	useEffect(() => {
		const engine = engineRef.current
		if (!engine) return
		if (sourceId === null) {
			engine.setSubscription(null)
			return
		}
		engine.setSubscription({
			sourceId,
			...(hz !== undefined ? { hz } : {}),
			...(bins !== undefined ? { bins } : {}),
			...(backfillMs !== undefined ? { backfillMs } : {}),
		})
	}, [sourceId, hz, bins, backfillMs])

	const viewStart = props.view?.startHz ?? null
	const viewEnd = props.view?.endHz ?? null
	useEffect(() => {
		engineRef.current?.setView(
			viewStart === null || viewEnd === null
				? null
				: { startHz: viewStart, endHz: viewEnd },
		)
	}, [viewStart, viewEnd])

	const minDb = props.levels?.minDb
	const maxDb = props.levels?.maxDb
	useEffect(() => {
		if (minDb !== undefined && maxDb !== undefined)
			engineRef.current?.setLevels({ minDb, maxDb })
	}, [minDb, maxDb])

	const splitRatio = props.layout?.splitRatio
	const gapCss = props.layout?.gapCss
	const rowHeightCss = props.layout?.rowHeightCss
	const peakHold = props.layout?.peakHold
	const peakDecayDbPerSec = props.layout?.peakDecayDbPerSec
	const traceAlpha = props.layout?.traceAlpha
	useEffect(() => {
		const layout: Partial<SpectrumLayout> = {}
		if (splitRatio !== undefined) layout.splitRatio = splitRatio
		if (gapCss !== undefined) layout.gapCss = gapCss
		if (rowHeightCss !== undefined) layout.rowHeightCss = rowHeightCss
		if (peakHold !== undefined) layout.peakHold = peakHold
		if (peakDecayDbPerSec !== undefined)
			layout.peakDecayDbPerSec = peakDecayDbPerSec
		if (traceAlpha !== undefined) layout.traceAlpha = traceAlpha
		engineRef.current?.setLayout(layout)
	}, [
		splitRatio,
		gapCss,
		rowHeightCss,
		peakHold,
		peakDecayDbPerSec,
		traceAlpha,
	])

	const paused = props.paused ?? false
	useEffect(() => {
		engineRef.current?.setPaused(paused)
	}, [paused])

	const sourcePaused = props.sourcePaused ?? false
	useEffect(() => {
		engineRef.current?.setSourcePaused(sourcePaused)
	}, [sourcePaused])

	const { resync } = props
	const firstResync = useRef(true)
	useEffect(() => {
		// the mount subscribes anyway; only later changes kick
		if (firstResync.current) {
			firstResync.current = false
			return
		}
		engineRef.current?.kick()
	}, [resync])

	const { ramp } = props
	useEffect(() => {
		if (ramp) engineRef.current?.setRamp(ramp)
	}, [ramp])

	return <div ref={hostRef} className={props.className} style={fill} />
}
