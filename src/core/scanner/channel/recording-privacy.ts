import type { TrackSnapshot } from "../../spectrum/types.js"

export const WIDEBAND_JOIN_TOLERANCE_HZ = 5_000

type Bar = "refused:encrypted" | "refused:record-disabled"
interface Span {
	from: number
	to: number
	low: number
	high: number
	bar: Bar | null
	closed: boolean
}

interface AnalysedRun {
	blockStart: number
	from: number
	to: number
}

export type Visit = Pick<TrackSnapshot, "stream" | "epoch">

/**
 * One source and engine epoch. Keep the tracker's live IDs (at most 512)
 * through synthetic closes. Only finished vetoes can be merged.
 */
export class RecordingPrivacy {
	private readonly analysed: AnalysedRun[] = []
	private frameEnd = 0
	evidenceDrained = false
	drainedAt: number | null = null
	drainFailed = false
	writers = 0
	/** One check per finishing operation, removed when it settles. */
	readonly recalls = new Map<object, () => void>()
	private readonly tracks = new Map<string, Span>()
	private readonly finished: Span[] = []
	private readonly overflow: Span[] = []

	constructor(
		readonly sourceId: string,
		readonly stream: number,
		readonly epoch: number,
	) {}

	get through(): number {
		return this.analysed.at(-1)?.to ?? 0
	}

	/** A complete block spans exactly one block of consecutive frame hops.
	 * Its overhang can meet the next frame, but tracker reports stop at to. */
	complete(from: number, to: number, blockStart = from): void {
		if (
			!(blockStart >= 0 && blockStart <= from && from < to && to > this.through)
		)
			return
		const last = this.analysed.at(-1)
		if (last && last.to >= blockStart && this.frameEnd >= from) last.to = to
		else if (this.analysed.push({ blockStart, from, to }) > 1024)
			this.analysed.shift()
		this.frameEnd = to + (from - blockStart)
	}

	/** Track onsets use the nominal block clock, even on a partial first hop. */
	runAt(onset: number): AnalysedRun | undefined {
		return this.analysed.find(r => r.blockStart <= onset && onset < r.to)
	}

	covers(from: number, to: number): boolean {
		return this.analysed.some(r => r.from <= from && r.to >= to)
	}

	note(
		t: TrackSnapshot,
		encrypted: boolean,
		allowed: boolean,
		closed: boolean | "synthetic",
	): (() => void) | undefined {
		const id = t.trackId
		let span = this.tracks.get(id)
		if (!span) {
			span = {
				from: t.startSample,
				to: t.lastSample,
				low: t.centreHz,
				high: t.centreHz,
				bar: null,
				closed: false,
			}
			this.tracks.set(id, span)
		}
		span.from = Math.min(span.from, t.startSample)
		span.to = Math.max(span.to, t.lastSample)
		span.low = Math.min(span.low, t.centreHz)
		span.high = Math.max(span.high, t.centreHz)
		if (encrypted) span.bar = "refused:encrypted"
		else if (!allowed) span.bar ??= "refused:record-disabled"
		if (closed === true) {
			this.tracks.delete(id)
			span.closed = true
			if (span.bar) this.archive(span)
		}
		if (span.bar) for (const recall of this.recalls.values()) recall()
		if (!closed) return
		// A synthetic close shares future updates. Recent observations may
		// receive their first encryption verdict even after a real close.
		return () => {
			if (span.bar) return
			span.bar = "refused:encrypted"
			if (span.closed) this.archive(span)
			for (const recall of this.recalls.values()) recall()
		}
	}

	private archive(span: Span): void {
		if (this.finished.push(span) <= 1024) return
		// Only merge bands that already touch after widening by 5 kHz.
		const old = { ...this.finished.shift()! }
		for (let i = this.overflow.length - 1; i >= 0; --i) {
			const b = this.overflow[i]!
			if (
				b.low > old.high + 2 * WIDEBAND_JOIN_TOLERANCE_HZ ||
				old.low > b.high + 2 * WIDEBAND_JOIN_TOLERANCE_HZ
			)
				continue
			extend(old, b)
			this.overflow.splice(i, 1)
		}
		this.overflow.push(old)
	}

	afterBar(hz: number, onset: number): number {
		let end = -Infinity
		for (const spans of [this.tracks.values(), this.finished, this.overflow])
			for (const s of spans)
				if (s.bar && s.to <= onset && nearby(s, hz)) end = Math.max(end, s.to)
		return end
	}

	conflict(hz: number, from: number, to: number): Bar | null {
		const overlaps = (s: Span) =>
			s.bar && s.from < to && s.to > from && nearby(s, hz)
		for (const spans of [this.tracks.values(), this.finished, this.overflow])
			for (const s of spans) if (overlaps(s)) return s.bar
		return null
	}
}

function nearby(s: Span, hz: number): boolean {
	return (
		s.low <= hz + WIDEBAND_JOIN_TOLERANCE_HZ &&
		s.high >= hz - WIDEBAND_JOIN_TOLERANCE_HZ
	)
}

function extend(span: Span, b: Span): void {
	span.low = Math.min(span.low, b.low)
	span.high = Math.max(span.high, b.high)
	span.from = Math.min(span.from, b.from)
	span.to = Math.max(span.to, b.to)
	span.bar ??= b.bar
}

/** Exclusive input endpoints for chunks of PCM, including silence. A cut
 * inside a chunk rounds outwards. Keep that guarantee even for tiny reads. */
export class InputPositions {
	private readonly ends: number[] = []
	constructor(readonly from: number) {}

	add(frames: number, to: number): void {
		const a = this.ends
		if (a.length >= 16384) {
			for (let i = 0; i < a.length; i += 4) {
				a[i / 2] = a[i + 2]!
				a[i / 2 + 1] = a[i + 3]!
			}
			a.length /= 2
		}
		a.push(frames, to)
	}

	/** Never include part of a demodulation slice that crossed the boundary. */
	framesThrough(sample: number): number {
		for (let i = this.ends.length - 1; i > 0; i -= 2)
			if (this.ends[i]! <= sample) return this.ends[i - 1]!
		return 0
	}

	to(frames: number): number {
		for (let i = 0; i < this.ends.length; i += 2)
			if (this.ends[i]! >= frames) return this.ends[i + 1]!
		return Infinity
	}

	// A trimmed head or carried tail keeps one slice of filter history.
	suffix(skip: number, history: number): InputPositions {
		let i = 0
		while (i < this.ends.length && this.ends[i]! <= skip) i += 2
		const next = new InputPositions(
			i ? Math.max(this.from, this.ends[i - 1]! - history) : this.from,
		)
		for (; i < this.ends.length; i += 2)
			next.add(this.ends[i]! - skip, this.ends[i + 1]!)
		return next
	}
}
