/**
 * Messages between the main thread (SpectrumEngine) and the spectrum worker.
 * Bins never cross to the main thread in the OffscreenCanvas path; in the fallback path the worker
 * posts decoded rows as transferable buffers and the main thread hands them back for reuse.
 */

import type { SpectrumFrameTrack } from "@wavekit/api-types"

export interface SpectrumSubscription {
	sourceId: string
	/** Frames per second asked of the core (0.5–25). */
	hz?: number
	/** Bins asked of the core (128 up to its `limits.bins.max`: 2048 to 8192). */
	bins?: number
	/** Waterfall backfill to replay after the ack, ms (0–10000). */
	backfillMs?: number
}

/** Visible frequency span; null shows the whole capture. */
export interface SpectrumViewSpan {
	startHz: number
	endHz: number
}

export interface SpectrumLevels {
	minDb: number
	maxDb: number
}

export interface SpectrumLayout {
	/** Share of the height given to the spectrum trace (0–1); the waterfall takes the rest. */
	splitRatio: number
	/** Empty band between the trace and the waterfall, CSS px (room for DOM axes). */
	gapCss: number
	/** CSS px per waterfall row. */
	rowHeightCss: number
	/** Draw the peak-hold trace. */
	peakHold: boolean
	/** Peak-hold decay, dB per second (0 holds forever). */
	peakDecayDbPerSec: number
	/** The trace's exponential average: the newest row's weight (1 draws it raw; Settings › Averaging). */
	traceAlpha: number
}

export interface SpectrumSize {
	widthCss: number
	heightCss: number
	dpr: number
}

export type TuningTrust = "commanded" | "relay" | "unverified"

/** Axis and summary of the latest frame, for DOM overlays (posted at most ~10 times per second). */
export interface SpectrumFrameMeta {
	sourceId: string
	centerHz: number
	startHz: number
	binHz: number
	binCount: number
	sampleRateHz: number
	floorDbfs: number
	thresholdDb: number
	/** The core's tracks (WG11 cores add a stable `trackId`, `surfaced`, `flags.spur` and the scanner's identity). */
	tracks: (SpectrumFrameTrack & {
		/** Peak dBFS over the track in the newest row (web-side, rounded to 3 dB); null when unknown. */
		peakDb?: number | null
	})[]
	tuningTrust: TuningTrust
	epoch: number
	at: string
}

/** Axis a waterfall row belongs to; history never mixes rows of two axes. */
export interface RowAxis {
	sourceId: string
	epoch: number
	profile: string
	binHz: number
	startHz: number
	binCount: number
}

export interface InitMessage {
	type: "init"
	wsUrl: string
	/** Present in the OffscreenCanvas path: the worker renders. Absent: the worker posts rows. */
	canvas?: OffscreenCanvas
	size: SpectrumSize
	layout: SpectrumLayout
	levels: SpectrumLevels
	ramp: Uint8Array
	historyRows: number
	/** Waterfall texture width: the widest row this engine takes (at least MAX_BINS). */
	texWidth: number
}

export type MainToWorker =
	| InitMessage
	| { type: "subscribe"; subscription: SpectrumSubscription | null }
	/** `seq` counts the main thread's view posts; a navigation trace reads back which one was drawn. */
	| { type: "view"; view: SpectrumViewSpan | null; seq?: number }
	| { type: "levels"; levels: SpectrumLevels }
	| { type: "ramp"; ramp: Uint8Array }
	| { type: "layout"; layout: SpectrumLayout }
	| { type: "resize"; size: SpectrumSize }
	/** Fallback path: a row buffer the main thread has uploaded, back for reuse. */
	| { type: "recycle"; buffer: ArrayBuffer }
	/** The newest row's level over [startHz, endHz] (the hover readout); answered with a `probe`. */
	| { type: "probe"; id: number; startHz: number; endHz: number }
	/** Can this worker get a WebGL2 context right now? (a plot in basic mode asks before it remounts) */
	| { type: "probeWebgl"; id: number }
	/** Covered by an opaque view (Map): rows still land in the history, nothing is drawn. */
	| { type: "paused"; paused: boolean }
	/** The receiver of the subscribed source is paused: no stall resubscribes or reconnects until it resumes. */
	| { type: "sourcePaused"; paused: boolean }
	/** Frames are expected now (tab visible, feed or tuning changed): resubscribe a stream that is not live. */
	| { type: "kick" }
	/** Dev and test builds: echo every draw (`navDrawn`) while a navigation trace runs (web/src/plot/nav-trace.ts). */
	| { type: "navTrace"; on: boolean }
	| { type: "dispose" }

/** The spectrum stream's link changed (worker → main, and on to SpectrumEngine status listeners). */
/** What draws the spectrum: WebGL2, the 2D-canvas stand-in, or nothing (with the reason). */
export type RendererKind = "webgl2" | "canvas2d" | "none"

/** The renderer came up, changed or went away (a lost graphics context). */
export interface RendererMessage {
	type: "renderer"
	kind: RendererKind
	/** Why it is not WebGL2. */
	reason?: string
}

export interface ConnectionMessage {
	type: "connection"
	state: SpectrumLinkState
	/** Why the link failed. */
	message?: string
	/** Tries since the last live frame (connects and resubscribes); set while connecting or reconnecting. */
	attempts?: number
}

/**
 * One draw, echoed while a navigation trace runs (dev and test builds only): the view sequence it drew
 * with, when (ms since the Unix epoch, so both threads share the clock), the span it drew and the
 * centre of the newest row it held, with that row's tuning trust.
 */
export interface NavDrawnMessage {
	type: "navDrawn"
	seq: number
	atEpochMs: number
	startHz: number | null
	endHz: number | null
	rowCentreHz: number | null
	/** The tuning trust of the frame that gave that newest row (null before one, or none told). */
	tuningTrust?: TuningTrust | null
}

export type WorkerToMain =
	| { type: "meta"; meta: SpectrumFrameMeta }
	/** History was cleared (new profile, source or frequency axis). */
	| { type: "reset"; reason: ResetReason }
	/** Fallback path only: one decoded row (byte v ↔ v / 2 − 127.5 dBFS), `binCount` bytes used. */
	| { type: "row"; axis: RowAxis; buffer: ArrayBuffer; binCount: number }
	| ConnectionMessage
	| RendererMessage
	/** Frames taken from the stream and draws made, since the worker started (posted with the meta). */
	| { type: "stats"; frames: number; draws: number }
	| { type: "profile"; outcome: string; code?: string; message?: string }
	| { type: "error"; message: string }
	/** Answer to a probe: the peak dBFS there, null when no row covers it. */
	| { type: "probe"; id: number; db: number | null }
	/** Answer to probeWebgl. */
	| { type: "webgl"; id: number; available: boolean }
	| NavDrawnMessage

/**
 * The spectrum stream's link: "connecting" until the first live frame, "live" while live frames
 * flow (the backfill and snapshot replayed after each ack do not count), "reconnecting" after a
 * dropped socket or a silent stream until they flow again, "failed" when the core answers 401 or
 * 403 to a session check after a 1008 close or repeated failed connects (no more attempts;
 * `message` says why).
 */
export type SpectrumLinkState =
	| "connecting"
	| "live"
	| "reconnecting"
	| "failed"

/** A first connection still without a live frame after this many tries says the stream is not reachable. */
export const SPECTRUM_UNREACHABLE_AFTER_ATTEMPTS = 3

export type ResetReason = "profile" | "subscription" | "source" | "axis"

export const DEFAULT_LAYOUT: SpectrumLayout = {
	splitRatio: 0.3,
	gapCss: 0,
	rowHeightCss: 1,
	// The design always draws the faint peak trace; ~3 dB/s is its 0.12 dB per row at 24 rows/s.
	peakHold: true,
	peakDecayDbPerSec: 3,
	// the design's `avg += (row − avg) · 0.35` (Averaging: Low)
	traceAlpha: 0.35,
}

export const DEFAULT_LEVELS: SpectrumLevels = { minDb: -120, maxDb: -20 }

/** Waterfall rows kept (texture height). */
export const DEFAULT_HISTORY_ROWS = 1024

/** Widest row a core sends without a bins cap (`bins` ≤ 2048); the default waterfall texture width. */
export const MAX_BINS = 2048
