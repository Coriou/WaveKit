// src/core/dv-tap/types.ts
/**
 * A recording consumer receives a completed, proven-clear call, in order
 * (start, owned blocks, end), independent of live listeners. The service
 * joins decoder output to the voice state before exposing any audio. A
 * missing, replaced, ambiguous or restricted call produces no callbacks.
 * Legacy sources may send incremental state and drop events. They cannot
 * supply playable files without the completed call's binding.
 */
import type { DigitalRecordingStatus } from "@wavekit/api-types"
import type { DecoderOutput } from "../../decoders/types.js"

export type RecordingLoss = keyof DigitalRecordingStatus["lost"]
export type RecordingOutcome = "seen" | "clear" | "saved" | RecordingLoss

/** Sample rate of every tap block. */
export const DV_TAP_SAMPLE_RATE_HZ = 8000
/** Shortest block, except the last of a call: 100 ms = 800 samples. */
export const DV_TAP_BLOCK_MIN_MS = 100
/** Longest block: 200 ms = 1 600 samples. */
export const DV_TAP_BLOCK_MAX_MS = 200
/** Legacy input constants. The completed-call source never takes unowned pre-roll. */
export const DV_TAP_PRE_CALL_MS = 2000
/** Maximum observed skew between the decoder end and its audio or other end event. */
export const DV_TAP_SETTLE_MS = 2000
/** Linker budget for end delivery. */
export const DV_TAP_END_MAX_MS = 10_000
/** Blocks waiting for the main thread, per process: 5 minutes = 2 400 000 samples (4.8 MB). */
export const DV_TAP_QUEUE_MAX_MS = 300_000

/** Whether a call's audio may be kept: only `clear` audio is ever delivered. */
export type DvTapCallState = "unknown" | "clear" | "encrypted"

/** Which kind of decoder channel carries the call. */
export type DvTapChannelKind = "main" | "placement" | "probe"

export interface DvTapCallRef {
	decoderId: string
	/** The call id of the decoder's voice-call events; Activity's call rows carry the same id. */
	callId: string
	/** TDMA slot, or null on a one-slot channel. */
	slot: 1 | 2 | null
}

export interface DvTapCallStart extends DvTapCallRef {
	/** Supplied only on delivery of a completed and admitted call. */
	binding?: { tag: string; cut: boolean }
	channelKind: DvTapChannelKind
	/** The scanner probe's id when `channelKind` is `probe`. */
	probeId: string | null
	/** The channel frequency the decoder listens on, in Hz, or null when it is not known. */
	channelHz: number | null
	protocol: string | null
	state: DvTapCallState
	/** Wall clock of the call's first event, ms since the epoch. */
	startedAtMs: number
}

export interface DvTapCallStateChange extends DvTapCallRef {
	state: DvTapCallState
	/**
	 * Held samples this change settles: about to be delivered (`clear`) or discarded
	 * (`encrypted`). 0 when nothing was held.
	 */
	heldSamples: number
}

export interface DvTapPcm extends DvTapCallRef {
	/** Mono, `DV_TAP_SAMPLE_RATE_HZ`, this call's slot only. Owned by the tap. */
	pcm: Int16Array
	/** Nonzero samples counted during capture, for direct writes of owned blocks. */
	voiced?: number
	/** Index of `pcm[0]` within the audio delivered for this call; contiguous from 0. */
	firstSample: number
	/** Wall clock at which the first sample of the block was received, ms since the epoch. */
	atMs: number
	/** True for audio received before the call was known clear and released afterwards. */
	held: boolean
}

export interface DvTapDrop extends DvTapCallRef {
	/** Clear samples of this call that were dropped before reaching the tap, in this run. */
	lostSamples: number
	/** `firstSample` the next delivered block will carry (the drop sits just before it). */
	beforeSample: number
}

export type DvTapEndReason =
	| "end"
	| "timeout"
	| "replaced"
	| "decoder-exit"
	| "restart"
	| "shutdown"
	| "fault"

export interface DvTapCallEnd extends DvTapCallRef {
	/** Lazy delivery in place of individual PCM callbacks for an opted-in tap. */
	blocks?: Iterable<DvTapPcm>
	/** Count transferred blocks against the same budget until the writer settles. */
	retainUntil?: (work: Promise<void>) => void
	reason: DvTapEndReason
	finalState: DvTapCallState
	/** Samples delivered to the tap for this call. */
	deliveredSamples: number
	/** Clear samples dropped before reaching the tap, over the whole call. */
	lostSamples: number
	/** Held samples discarded at the end (a call that ended while `unknown`). */
	discardedHeldSamples: number
	/** Wall clock of the end, ms since the epoch. */
	endedAtMs: number
}

export interface DvCallTap {
	acceptsBlocks?: boolean
	start(event: DvTapCallStart): void
	state(event: DvTapCallStateChange): void
	pcm(event: DvTapPcm): void
	drop(event: DvTapDrop): void
	end(event: DvTapCallEnd): void
}

/** What the digital-voice service offers: registers a tap and returns its remover. */
export interface DvCallTapSource {
	countRecording?(outcome: RecordingOutcome): void
	/** Match the original decoder output with its synchronous voice state. */
	noteCallOutput?(decoderId: string, output: DecoderOutput): void
	addCallTap(tap: DvCallTap): () => void
}
