/**
 * Default-on analog voice recorder fed from the scanner's own wideband IQ ring. It needs no
 * channelizer and no channel tier. A clean narrow track (or a peaked one a neighbouring line
 * widens within a channel, startsWide) starts a session for the call, which
 * reads the engine ring from `hold.preRollMs` before the onset, demodulates NFM
 * (`WidebandNfmChain`) and writes 8 kHz WAV files through the evidence store's analog
 * operations (`recordings/analog/<discoveryId>/`, storage cap, disk-low and retention apply).
 * `TransmissionSegmenter` decides the files: one per transmission, a gap shorter than
 * `hold.hangMs` never splits. Work runs in bounded slices off the engine's tap callback, as many
 * a turn as fit WIDEBAND_TURN_BUDGET_MS, and more for the one session closest to falling out of
 * the ring (WIDEBAND_RING_MARGIN_MS, one grant a turn): a slow event loop delays a recording
 * instead of losing it.
 *
 * A session does not wait for the classifier: a clean, non-burst track in a range a band plan
 * lists for analog FM (or no band plan covers) starts a shadow session as soon as it appears.
 * Its audio stays in memory (no store operation, nothing on disk) until the observation is
 * classed analog-fm (any snapshot, the closing one included, or its own audio: speech over a
 * stable standard CTCSS tone, `classByTone` and tone-class.ts, or strong speech on a channel whose
 * analog trials heard voice, `classBySpeech`; a class of the recorder only) and
 * the file's audio sounds like voice (`VoiceActivityGate`); then the store operation begins and
 * the buffered audio is written. A session closed without that class, or given a definite other
 * class (the caller's `nonAnalog`: decoded or channel-tier, never a spectral class alone) before
 * a snapshot classed it analog-fm, is discarded. A file whose audio never sounds like voice (a
 * spur, an idle or CTCSS-only carrier) is never written and a session not voiced after
 * WIDEBAND_QUALIFY_MS of in-track audio ends. An unclassed shadow is not ended by time (a class
 * may arrive only at close): it is bounded by the 60 s buffer and gives its slot to any candidate
 * classed analog-fm (eviction). A shadow of a track with a spectral digital class has the lowest
 * slot priority and a bounded time to be classed (WIDEBAND_DIGITAL_QUALIFY_MS,
 * WIDEBAND_DIGITAL_CLASS_MS); a session classed by its own audio only keeps a low priority and
 * a bounded hold (WIDEBAND_TONE_ONLY_HOLD_FRAMES), and each of its files is checked again over
 * the whole file when it finishes.
 *
 * Never analog voice (voice-veto.ts), judged on evidence about the session's owner only: a
 * session whose owner's discovery, or the discovery it was merged into, is decoded as a protocol
 * that is not analog voice (a pager, packet data, digital voice) during its air time (decodeVeto:
 * from its pre-roll start to now, the hang included, or from its onset for a decode that names no
 * observation; a decode of an earlier over on a mixed-mode channel proves nothing), or whose owner's snapshot has a digital class backed by more than the
 * spectrum (a verified decode, the channel tier), is discarded (`discarded:not-analog`: every
 * file not finalized yet, one being written is cancelled), and none starts for an observation
 * so decoded (`refused:not-analog`, once per observation). A spectral reading alone never
 * discards or refuses (weak or low-deviation NFM voice can read as a digital class for its whole
 * length). A joined observation with such evidence (another signal on the channel) ends the
 * session at the join, its file no later than the joined track's start: the files before it are
 * kept, only the joined observation is refused, and an owner still on the air goes on in a new
 * session from there (endAtJoin, at most WIDEBAND_MAX_JOIN_RESTARTS per channel in
 * WIDEBAND_RESTART_WINDOW_MS). An own veto never refuses a joined observation by class (ownVeto):
 * one that started after the owner's track ended and is still on the air, classed or not, starts
 * its own session from its onset (splitAtVoice), and one that overlaps the owner keeps the files
 * it overlaps only with voice evidence of its own. A decode that arrives after a file's finish
 * was asked does not discard that file.
 */
import type { TrackSnapshot, TuningTrust } from "../../spectrum/types.js"
import { safeErrorFields } from "../../../decoders/safe-error-fields.js"
import { createComponentLogger, type Logger } from "../../../utils/logger.js"
import { CtcssBank } from "../../audio-tones/ctcss.js"
import { DcsDecoder } from "../../audio-tones/dcs.js"
import {
	RECORDER_TONE_QUIET,
	toneFactOf,
	type ToneCoverage,
} from "../store/recording-facts.js"
import { ulid } from "../ids.js"
import { CPU_COST } from "../plan/cost.js"
import type { TxRefusalCode } from "../../transmissions/types.js"
import type {
	AnalogCut,
	AnalogFinishFacts,
	AnalogGap,
	AnalogHandle,
	AnalogInput,
	AnalogReceipt,
} from "../store/analog-operations.js"
import {
	ANALOG_FILE_TX_MAX,
	AnalogCutSchema,
	AnalogFailureSchema,
	ErrorSchema,
	MAX_ACTIVE_ANALOG_OPERATIONS,
	MAX_ACTIVE_ANALOG_PER_SOURCE,
	MIN_ACTIVE_ANALOG_PER_SOURCE,
	isStorageBytesRefusal,
	isStorageCountRefusal,
} from "../store/analog-operations.js"
import {
	RecordingBindingSchema,
	recordingEngineInstanceId,
	type RecordingBinding,
} from "../store/recording-operation.js"
import { ANALOG_AUDIO_RATE_HZ } from "./fm-audio.js"
import {
	TransmissionSegmenter,
	type SegmentEndCut,
	type SegmentEvent,
} from "./transmission-segmenter.js"
import { VoiceActivityGate, VoiceOnAirMeter } from "./voice-activity.js"
import { ToneClassEvidence } from "./tone-class.js"
import {
	MAX_SLICE_SAMPLES,
	createWidebandNfmChain,
	type WidebandNfmChain,
	widebandNfmSupported,
} from "./wideband-nfm.js"
import type { ProofAnalogInput } from "../scanner-redesign-contract.js"
import type {
	ScannerRecorderDecision,
	ScannerRecorderDiscovery,
	ScannerRecorderFlag,
	ScannerRecorderFlagDetail,
	ScannerRecorderFlagSource,
	ScannerRecorderSession,
	ScannerRecorderStatus,
	ScannerRecorderVoiceProofStatus,
	VoiceProofRefusal,
} from "@wavekit/api-types"
import {
	VOICE_BLOCK_FRAMES,
	VOICE_MIN_FINAL_FRAMES,
	VOICE_WINDOW_BLOCKS,
} from "./voice-activity.js"
import { PcmQueue } from "./pcm-queue.js"
import {
	fadeIn,
	ONSET_FADE_SAMPLES,
	onsetSearchSamples,
	onsetTrim,
} from "./onset-trim.js"
import { RecorderDecisions, type ReceiptDetail } from "./recorder-decisions.js"
import {
	bindingKey,
	MAX_REMEMBERED,
	remember,
	rememberWaiver,
	trustedRunEnd,
	visitKey,
} from "./recorder-memory.js"
import type { DecodedLabel } from "./voice-veto.js"
import {
	admissionVerdict,
	decodeDuring,
	decodedSince,
	DigitalClassLedger,
	fileDecodedOwn,
	fileAdmission,
	recordedAudio,
	finishPath,
	graceTimer,
	joinedVoiceOf,
	joinedOtherKnownVoice,
	keptLog,
	LATE_VERDICT_GRACE_MS,
	noiseFacts,
	noiseLog,
	noClearVoice,
	voiceLikeQuieting,
	notVoiceDecode,
	noteJoinedVoice,
	provisionalRoom,
	barredSnapshot,
	ownVetoEnds,
	trialsVoiceChannel,
	type OwnVeto,
	type VoicePrior,
	type Veto,
} from "./recording-verdict.js"
import {
	SPEECH_WINDOW_FRAMES,
	SpeechContentMeter,
	speechReadings,
	ADMISSION_PARTIAL,
	ADMISSION_PARTIAL_MIN_FRAMES,
	admissionNoise,
	strongSpeech,
	type SpeechContent,
} from "./speech-content.js"
import type { CopyDetector, CopyFingerprint } from "./copy-detector.js"
import { COPY_FRAME_SAMPLES, excludeGapFrames } from "./copy-fingerprint.js"
import {
	intermodEvidenceOf,
	intermodTiedTo,
	medianHz,
	sampleHz,
	TrackSpans,
	type HzSampler,
	type IntermodEvidence,
	type RasterFit,
} from "./copy-intermod.js"
import {
	InputPositions,
	RecordingPrivacy,
	WIDEBAND_JOIN_TOLERANCE_HZ,
	type Visit,
} from "./recording-privacy.js"
import type { RecordingActivity, VoiceOnAir } from "../scheduler.js"

export { rememberWaiver, trustedRunEnd } from "./recorder-memory.js"

/** Same bound as the channel-tier trigger: a 25 kHz NFM channel's occupied bandwidth. */
export const WIDEBAND_MAX_OBW_HZ = 16_000
/** A track this close to a recording channel joins it (under half a 12.5 kHz raster step). */
export { WIDEBAND_JOIN_TOLERANCE_HZ }
/**
 * Slack (ms) before a transmission's pre-roll start within which a decode still counts as its
 * own (decodeVeto): the live edge's wall time lags the clock by the source's buffering. A decode
 * is stamped after the audio it decoded, so it never precedes its transmission otherwise.
 */
export const WIDEBAND_DECODE_SKEW_MS = 500
/** Joined observations a session remembers (Session.joins), oldest dropped first. */
const WIDEBAND_JOINS_KEPT = 64
/** A store refusal's code is logged at most once per this window (noteStoreRefusal). */
export const STORE_REFUSAL_LOG_MS = 60_000
/** Distinct refusal codes noteStoreRefusal remembers (the store's codes are a closed set). */
const STORE_REFUSAL_CODES = 16
/**
 * How late a decision may be: the engine closes a track one 500 ms track hang after it went
 * quiet and reports opens a few 10 to 50 ms blocks late, so 1000 ms covers both with margin.
 * The voice gate and the CTCSS bank hear audio this late too (the spans are final by then).
 */
export const WIDEBAND_HOLDBACK_MS = 1_000
/** WAV and analog-operation bound: 960 000 frames = 120 s at 8 kHz (MAX_WAV_DURATION_SECONDS). */
export const WIDEBAND_MAX_FILE_MS = 120_000
/**
 * The Date range's bound (ECMAScript time value): 100 000 000 days x 86 400 000 ms = 8.64e15 ms
 * either side of the epoch; new Date(ms).toISOString() throws a RangeError past it.
 */
export const MAX_DATE_MS = 8.64e15
/**
 * A wall time (ms) as ISO for a receipt; null when it is not a finite time within MAX_DATE_MS
 * (a broken clock or engine edge), never a throw.
 */
export function wallIso(ms: number): string | null {
	if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return null
	return new Date(ms).toISOString()
}
/**
 * Audio one session holds in memory, over all its files not written yet: a shadow waiting for
 * its class, a file waiting for its slot or for the writer. 60 s (the default hold.maxHoldMs)
 * · 8000 frames/s = 480 000 frames · 4 B (PCM and tone) = 1.92 MB per session; at most
 * MAX_ACTIVE_ANALOG_PER_SOURCE (6) sessions per source, shadows included: 6 × 1.92 MB =
 * 11.52 MB per source. The bound is per source: a shadow holds no store operation, so the
 * operations' overall limit (MAX_ACTIVE_ANALOG_OPERATIONS) does not bound the sessions over all
 * sources. Past it the session is dropped
 * (no file): a transmission still unclassed after a minute is not kept, and a store that does
 * not take audio for a minute loses it.
 */
export const WIDEBAND_MAX_BUFFERED_MS = 60_000
export const WIDEBAND_MAX_BUFFERED_FRAMES =
	(WIDEBAND_MAX_BUFFERED_MS / 1000) * ANALOG_AUDIO_RATE_HZ
/**
 * In-track audio a session may hear without its voice gate passing: 8 s = 64 000 frames. Past
 * it the session ends and its observations are refused (a steady or idle carrier holds no slot
 * and no CPU for longer). A voice qualifies on one 500 ms window, usually in the first second.
 */
export const WIDEBAND_QUALIFY_MS = 8_000
export const WIDEBAND_QUALIFY_FRAMES =
	(WIDEBAND_QUALIFY_MS / 1000) * ANALOG_AUDIO_RATE_HZ
/**
 * classBySpeech's wait after the prior refused the class (a strong prior, a backed digital class,
 * or trials that did not hear voice often): 1 s = 8 000 judged frames of the file. A refusal at
 * judged frame J reads the prior again only once the file has judged J + 8 000 frames (at
 * J + 7 999 not), so a strong-speech file on a refused channel reads the store about once a
 * second instead of on every 25 ms judging step; a prior that turns favourable classes the file
 * at most 1 s (plus one step) later, inside the 60 s buffer bound (WIDEBAND_MAX_BUFFERED_MS).
 */
export const WIDEBAND_SPEECH_PRIOR_RETRY_MS = 1_000
export const WIDEBAND_SPEECH_PRIOR_RETRY_FRAMES =
	(WIDEBAND_SPEECH_PRIOR_RETRY_MS / 1000) * ANALOG_AUDIO_RATE_HZ
/**
 * A classed session not qualified after this much in-track audio (2 s = 16 000 frames, four
 * gate windows) may be evicted for a candidate classed analog-fm when every slot is held; a
 * younger one is not, so a voice that has not been heard for a full window yet is never
 * displaced. An unclassed session without a store operation may be evicted for such a
 * candidate at any age.
 */
export const WIDEBAND_EVICT_MIN_HEARD_FRAMES = 2 * ANALOG_AUDIO_RATE_HZ
/**
 * A shadow whose track has a spectral class other than analog FM (`spectralDigital`: a narrow
 * data signal, or a weak voice the spectrum misreads) must sound like voice within 3 s of
 * in-track audio (24 000 frames) and be classed (by a snapshot or classByTone) within 12 s
 * (96 000 frames), or it is discarded and frees its slot. 12 s: classByTone needs at least
 * 2.25 s of tone blocks and 2.5 s of speech frames (tone-class.ts), which the tests' synthetic
 * voices meet 3.6 s after their onset (judged 1 s late), the weak one (one pitched syllable in
 * six at 11.9 dB) at 20 % periodic frames against the 10 % needed. 12 s, 3.3× that, leaves an
 * over whose pitched frames reach the share only later (a lead-in, pauses, a weaker voice)
 * time to be classed. An expired observation starts no other shadow in the same visit (stream and
 * epoch: only a later analog-fm snapshot starts a recording for it then), so an unclassed data
 * track holds a slot once per visit, for at most 12 s of signal judged up to WIDEBAND_HOLDBACK_MS
 * late: 13 s. Two bounds keep it from holding one others wait for that long: its slot goes to
 * any waiting candidate once its current file can no longer pass the tone test
 * (ToneClassEvidence.toneCanHold: no standard tone within TONE_CLASS_MAX_GAP_BLOCKS, at the
 * earliest 2.5 s of in-track audio, 3.5 s judged late), and once WIDEBAND_EXPIRED_STALE visits
 * of the observation expired unclassed. A session classByTone classed holds a slot others wait
 * for for a bounded time too (WIDEBAND_TONE_ONLY_HOLD_FRAMES).
 */
export const WIDEBAND_DIGITAL_QUALIFY_MS = 3_000
export const WIDEBAND_DIGITAL_QUALIFY_FRAMES =
	(WIDEBAND_DIGITAL_QUALIFY_MS / 1000) * ANALOG_AUDIO_RATE_HZ
export const WIDEBAND_DIGITAL_CLASS_MS = 12_000
export const WIDEBAND_DIGITAL_CLASS_FRAMES =
	(WIDEBAND_DIGITAL_CLASS_MS / 1000) * ANALOG_AUDIO_RATE_HZ
/**
 * Visits of one observation whose digital shadow expired unclassed (discarded:unclassed, or a
 * stale yield below) after which its later shadows give their slot to any waiting candidate,
 * whatever its class: 1. Its first visit gets the whole class window; from then on it is
 * recorded only while no other track waits, so over its remembered lifetime (MAX_REMEMBERED
 * observations) it keeps others out of a slot for at most one 13 s window, not 13 s every visit.
 * A stale shadow that yields is ended as an expiry of that visit (it may shadow again in the
 * next one, still stale).
 */
export const WIDEBAND_EXPIRED_STALE = 1
/**
 * A session classed by its own audio only (classByTone, `toneOnly`) keeps the lowest priority
 * among classed sessions. A candidate classed analog-fm takes its slot at any time. Any other
 * waiting candidate takes it once the session heard this much in-track audio while its voice is
 * not on air (a carrier, a hang, a pause; voiceOnAir: a voiced window within
 * WIDEBAND_VOICE_ON_AIR_MS of the newest judged audio, in an open track): 8 s = 64 000 frames.
 * Judged audio runs up to WIDEBAND_HOLDBACK_MS behind, so without voice on air it holds a slot
 * others wait for at most 8 + 1 = 9 s (plus the candidate's next snapshot and its yielded file's
 * finish). With no candidate waiting it keeps recording.
 */
export const WIDEBAND_TONE_ONLY_HOLD_MS = 8_000
export const WIDEBAND_TONE_ONLY_HOLD_FRAMES =
	(WIDEBAND_TONE_ONLY_HOLD_MS / 1000) * ANALOG_AUDIO_RATE_HZ
/**
 * While its voice is on air, a tone-only session that is shielded keeps its slot from
 * candidates not classed analog-fm until it heard this much in-track audio: 60 s = 480 000
 * frames, the default hold.maxHoldMs (the longest a sweep holds one hop). Only cap − 1
 * tone-only sessions per source are shielded at a time, the oldest ones with voice on air
 * (WidebandAnalogRecorder.evict): keyed periodic data
 * over a tone (the disclosed limit of tone-class.ts) also reads as voice on air, so tone-only
 * sessions alone never keep every slot from a waiting candidate for longer than the 8 s hold:
 * with the default cap of 2, one is shielded and the other yields after 8 + 1 = 9 s (with a cap
 * of 1, none is shielded). A shielded session holds its slot
 * others wait for at most 60 + 1 = 61 s; a longer over, or one not shielded, may lose its slot to
 * a waiting carrier or data track (its file so far is kept).
 */
export const WIDEBAND_TONE_ONLY_ON_AIR_MS = 60_000
export const WIDEBAND_TONE_ONLY_ON_AIR_FRAMES =
	(WIDEBAND_TONE_ONLY_ON_AIR_MS / 1000) * ANALOG_AUDIO_RATE_HZ
/**
 * After a tone-only session yields (yieldToneOnly), its observations may start no new session
 * on that source until the candidate it yielded to started one, for at most this much stream
 * time: 3 s (the yielded file's finish and the candidate's next snapshot, a few 100 ms each), so
 * the freed slot goes to that candidate and not back to the session that gave it up.
 */
export const WIDEBAND_YIELD_RESERVE_MS = 3_000

/**
 * An unclassed shadow of a spectrally digital track after `inTrack` frames of in-track audio:
 * discarded unvoiced at WIDEBAND_DIGITAL_QUALIFY_FRAMES (not `qualified`), unclassed at
 * WIDEBAND_DIGITAL_CLASS_FRAMES, else null (still within its window).
 */
export function digitalExpiry(
	qualified: boolean,
	inTrack: number,
): "discarded:unvoiced" | "discarded:unclassed" | null {
	if (!qualified && inTrack >= WIDEBAND_DIGITAL_QUALIFY_FRAMES)
		return "discarded:unvoiced"
	if (inTrack >= WIDEBAND_DIGITAL_CLASS_FRAMES) return "discarded:unclassed"
	return null
}

/**
 * Whether a tone-only session that heard `inTrack` frames of in-track audio gives its slot to a
 * candidate of kind `by` (evict): one classed analog-fm always; any other once it heard
 * WIDEBAND_TONE_ONLY_HOLD_FRAMES unless it is `shielded` (its voice is on air and it is among the
 * cap − 1 oldest such tone-only sessions on its source), WIDEBAND_TONE_ONLY_ON_AIR_FRAMES if it is.
 */
export function toneOnlyYields(
	by: "analog" | "shadow" | "none",
	inTrack: number,
	shielded: boolean,
): boolean {
	return (
		by === "analog" ||
		inTrack >=
			(shielded
				? WIDEBAND_TONE_ONLY_ON_AIR_FRAMES
				: WIDEBAND_TONE_ONLY_HOLD_FRAMES)
	)
}
/**
 * A classed, voiced session whose snapshots turn unclean keeps recording when the flag is a
 * spur or an IQ image (an artefact flag that a strong neighbour or a spur line near the channel
 * can raise on some snapshots of a real voice) or a wide reading past a channel
 * (WIDEBAND_KEPT_WIDE_OBW_HZ), first seen after the session was classed and voiced, and on fewer
 * than this share of its snapshots so far: 0.5, flagged · 2 < snapshots (e.g. 49 of 100 is kept,
 * 50 of 100 is not). In-channel wide readings count in neither (always kept). Its files are
 * written but give no tone evidence. Any other flag, a flag seen before the class and the voice,
 * or one on half of the snapshots or more, discards the session as before.
 */
export const WIDEBAND_LATE_FLAG_MAX_SHARE = 0.5
/**
 * A session keeps recording over a wide reading up to this, on any share of its snapshots, before
 * its voice verdict and after it: one 25 kHz channel, the line above which the classifier calls a
 * signal `wideband` (classOf). WIDEBAND_MAX_OBW_HZ is a clean track's bound; a voice reads over it
 * when the -20 dB width of its mean spectrum runs one 1 kHz bin wider, or when a weak steady line
 * 6 to 10 kHz away (a spur, a neighbour's carrier) joins its track, which then reads 17 to 22 kHz
 * from the voice's first snapshot on. The demodulator hears the same ±8 kHz channel
 * (CHANNEL_CUTOFF_HZ) whatever the reading says. Such a reading with a peaked shape (FM voice's
 * hump, not a data signal's flat top or a line's narrow peak) may also start a session
 * (startsWide). What ends a signal kept this way that is not voice: a file is written only once
 * its audio sounds like voice (VoiceActivityGate), and a session not voiced after
 * WIDEBAND_QUALIFY_MS (8 s) of in-track audio, 3 s for a spectrally digital one, is discarded and
 * its observations refused (one slot for at most 8 + 1 s once per observation); the sweep keeps a
 * hop for its answer at most WIDEBAND_VOICE_JUDGE_MS once per visit, and for voice only while voice
 * is on air (WIDEBAND_VOICE_ON_AIR_MS), up to `hold.maxHoldMs`. A kept session gives no tone
 * evidence (publishTones). Past a channel the reading counts as a late flag (lateFlagKept), and an
 * unknown width too; any stricter flag on the same snapshot rules (uncleanFlag).
 */
export const WIDEBAND_KEPT_WIDE_OBW_HZ = 25_000

/** A wide reading within a channel (WIDEBAND_KEPT_WIDE_OBW_HZ), the track's only unclean flag. */
export function inChannelWide(track: TrackSnapshot): boolean {
	return (
		uncleanFlag(track) === "wide" &&
		Number.isFinite(track.obwHz) &&
		track.obwHz <= WIDEBAND_KEPT_WIDE_OBW_HZ
	)
}

/**
 * Whether a first snapshot that is unclean only for an in-channel wide reading starts a session
 * (WIDEBAND_KEPT_WIDE_OBW_HZ): its shape is peaked. A flat top (wideband data) or a narrow peak
 * (a line whose skirt or neighbour widens the reading) is refused at the start as before; a later
 * snapshot of the same observation may still start one.
 */
export function startsWide(track: TrackSnapshot): boolean {
	return inChannelWide(track) && track.spectralShape === "peaked"
}

/**
 * The first reason `track` is not clean (cleanTrack), or null when it is. Hardest to keep a session
 * over first (lateFlagKept), so that a lenient flag never hides a stricter one on the same snapshot.
 */
export function uncleanFlag(track: TrackSnapshot): ScannerRecorderFlag | null {
	if (!usableTrust(track.tuningTrust)) return "tuning"
	if (track.flags.truncated) return "truncated"
	if (track.flags.edge) return "edge"
	if (track.flags.iqImage) return "iq-image"
	if (track.flags.spur === true) return "spur"
	if (!Number.isFinite(track.obwHz) || track.obwHz > WIDEBAND_MAX_OBW_HZ)
		return "wide"
	return null
}

/**
 * Whether a session keeps recording over a snapshot flagged `flag` (WIDEBAND_LATE_FLAG_MAX_SHARE):
 * a spur, an IQ image or a wide reading past WIDEBAND_KEPT_WIDE_OBW_HZ (snapshotBar keeps one up
 * to it without asking), the session's first flag came after it was classed and voiced (`late`),
 * and `flagged` of its `snapshots` (this one included) is under the share.
 */
export function lateFlagKept(
	flag: ScannerRecorderFlag,
	late: boolean,
	flagged: number,
	snapshots: number,
): boolean {
	return (
		(flag === "spur" || flag === "iq-image" || flag === "wide") &&
		late &&
		flagged < WIDEBAND_LATE_FLAG_MAX_SHARE * snapshots
	)
}

/**
 * Voice is on air (recordingActive answers VoiceOnAir) while the newest in-track audio the session
 * judged is at most this far past the end of the last voiced 500 ms window heard in a track that
 * is still open (VoiceOnAirMeter): 2000 ms. A voiced window ends up to 500 ms after the last loud
 * syllable in it, so 1.5 to 2 s of silence between phrases keeps the hold. Judged audio runs
 * WIDEBAND_HOLDBACK_MS (1000 ms) behind the live edge, so a carrier or a repeater hang after the
 * last word answers true (the sweep keeps the hop within L only) at most 1000 + 2000 + 500 =
 * 3500 ms after that word, and the sweep sees it at its next 250 ms re-check: 3.75 s. A squelch
 * close answers false at once (the track's close, not the audio). In samples: 2000 × fs / 1000
 * (2 048 000 at 1.024 Msps). Each voice answer carries how long the judged audio has been quiet
 * (VoiceOnAir.quietMs, the longest since the last answer): once its hold reached L the sweep asks
 * for less (VOICE_QUIET_PAST_L_MS).
 */
export const WIDEBAND_VOICE_ON_AIR_MS = 2_000
/**
 * Earliest the recorder can answer voice for a session that started with its first block of voice:
 * its audio is judged WIDEBAND_HOLDBACK_MS behind the air, and the gate needs one window of it:
 * 1000 + 5 × 100 = 1500 ms. A sweep holds a voiced landing at least this long (capFor).
 */
export const WIDEBAND_VOICE_ANSWER_MS =
	WIDEBAND_HOLDBACK_MS +
	(VOICE_WINDOW_BLOCKS * VOICE_BLOCK_FRAMES * 1000) / ANALOG_AUDIO_RATE_HZ
/**
 * Latest a classed session still answers "judging" (RecordingActivity), counted from its first
 * in-track audio: four gate windows heard (WIDEBAND_EVICT_MIN_HEARD_FRAMES, 2 s), judged
 * WIDEBAND_HOLDBACK_MS behind the air: 2000 + 1000 = 3000 ms. A voice qualifies on one window,
 * usually in its first second; a session past this is a carrier or a pause to the sweep, whatever
 * its file gate says later.
 */
export const WIDEBAND_VOICE_JUDGE_MS =
	(WIDEBAND_EVICT_MIN_HEARD_FRAMES * 1000) / ANALOG_AUDIO_RATE_HZ +
	WIDEBAND_HOLDBACK_MS
/**
 * A file whose first readable sample is more than this (one 50 ms engine block) after its
 * planned start (onset − preRoll) lost its pre-roll or onset (the ring did not reach back):
 * it is kept as cut (`source-lost`) instead of complete.
 */
export const WIDEBAND_HEAD_CUT_TOLERANCE_MS = 50
/** One writer push: 4096 frames = 8 KB, under the WAV writer's 64 KB queue bound. */
const PUSH_FRAMES = 4_096
/**
 * IQ per drain slice: 25 ms of signal. At the measured cost below that is 25 · 59 / 1000 ≈ 1.5 ms
 * of main-thread work at 1.024 Msps and 25 · 71 / 1000 ≈ 1.8 ms at 2.4 Msps (the 2 ms rule).
 */
export const WIDEBAND_SLICE_MS = 25
/** At the last close only, catch up at most half a second of unread IQ. */
const CLOSE_TAIL_MS = 500
const CLOSE_BUDGET_MS = 15
/**
 * Main-thread time one drain turn may spend on slices (at least one slice runs): 2 ms, the
 * PERFORMANCE rule 2 budget, so one turn takes one or two slices (25 to 50 ms of IQ at the
 * measured 0.8 to 1.5 ms a slice). One slice a turn is not enough: an event-loop turn longer
 * than 25 ms (a congested core) then delivers more IQ than the session demodulates.
 */
export const WIDEBAND_TURN_BUDGET_MS = 2
/**
 * Unread IQ a session keeps out of the ring's oldest end: 1000 ms (at most half the ring). Once
 * its backlog (live edge − next sample) passes ring − margin, the turn may keep demodulating
 * past WIDEBAND_TURN_BUDGET_MS until the backlog is back under it, so a slow loop costs latency,
 * not the recording.
 *
 * This is an explicit exception to the 2 ms main-thread rule (docs/PERFORMANCE.md rule 2,
 * docs/engineering/scanner-rules.md#limits): losing the recording is worse than one long turn.
 * It is bounded per turn across all sessions: one catch-up grant a turn, to the session with
 * the least ring headroom (ring − backlog, in ms), of at most its margin of demodulated IQ
 * (the readable IQ past maxBacklog is at most the margin). Every other session stops at the
 * 2 ms budget that turn (it defers), so two sessions never stack. A catch-up turn is thus at
 * most the budget's slices plus 1 s of IQ: about 60 ms of main thread at the loaded 59 ms per
 * IQ second (1.024 Msps), 71 ms at 2.4 Msps, and only when a recording would otherwise lose
 * audio. A 3 s ring (the default ringSeconds) leaves a 2 s backlog.
 */
export const WIDEBAND_RING_MARGIN_MS = 1_000
/** The engine ring the margin is kept against when settings give none (the ringSeconds default). */
export const WIDEBAND_DEFAULT_RING_SECONDS = 3
/**
 * Measured chain cost per recording, CPU ms per second of IQ: 59 at 1.024 Msps and 71 at
 * 2.4 Msps on a shared Mac at load average 56 (33 and 49 at load average 7.5;
 * docs/engineering/scanner-rules.md#limits). The cap uses the loaded run, a linear fit:
 * fixed + slope · Msps = 50 + 9 · Msps (59.2 and 71.6).
 */
export const WIDEBAND_CPU_FIXED_MS = 50
export const WIDEBAND_CPU_MS_PER_MSPS = 9
/**
 * Share of `cpuBudgetCores` the concurrent recordings on one source may use without regard to
 * probes (per source: each source's slot cap is computed from it alone): 0.25, so at the
 * default 1-core budget 3 at 2.4 Msps (0.215 cores) and 4 at 1.024 Msps (0.237 cores). A calm
 * CPU reading may raise the limit above these slots, up to MAX_ACTIVE_ANALOG_PER_SOURCE (6),
 * but each recording above them starts only while the shared budget keeps one probe's room
 * (WIDEBAND_PROBE_ROOM_CORES) free beside it. Every recording reserves its cores in that budget
 * (reserveCores), so recordings and probes never exceed it together.
 */
export const WIDEBAND_CPU_SHARE = 0.25
/**
 * Room one probe needs in the shared CPU budget (cpuBudgetCores): its offset probe
 * (CPU_COST.offsetProbe, 0.5) plus the dearest probe decoder (0.1: rtl433, and the cost of an
 * unknown decoder), 0.6 cores. A recording above the budget's slots (widebandRecordingCap)
 * starts only while this much stays free after it, so recordings the CPU reading allows beyond
 * the slots never keep a probe or live audio out. Default 1-core budget, the engine's 0.08
 * counted: at 2.4 Msps 3 slots (0.215) + 1 above (0.0716) = 0.367 used, 0.633 free; a fifth
 * would leave 0.561 < 0.6, so 4 at once while nothing else holds cores; at 1.024 Msps 4 slots
 * (0.237) + 1 above = 0.376 used, 0.624 free, so 5. Six need a budget of 1.11 cores at
 * 2.4 Msps (0.08 + 6 · 0.0716 + 0.6) or 1.04 at 1.024 Msps.
 */
export const WIDEBAND_PROBE_ROOM_CORES = CPU_COST.offsetProbe + 0.1
/**
 * Missing input longer than this, summed over consecutive unreadable slices (a ring overrun
 * reads as many 25 ms gaps), ends the file instead of inserting silence.
 */
export const WIDEBAND_MAX_SILENCE_GAP_MS = 1_000
/**
 * The voice gate only hears audio inside a joined track, trimmed by this at both ends: the
 * engine reports a track's last sample to the 10 to 50 ms block, so the squelch-open noise
 * after a carrier drops (which is loud and not a carrier's quieted audio) stays out.
 */
export const WIDEBAND_GATE_EDGE_TRIM_MS = 100
/**
 * A track opening while none of its session is open is a squelch reopening (Session.reopenAt:
 * the transmission before it ended) only when it starts more than this after the last close's
 * last sample: one 50 ms engine block, the step the engine reports a track's samples in. The
 * tracker's max-duration rollover closes a track and opens its successor at the same sample, with
 * no RF silence between, and the service reports that close as it does a squelch close; a real
 * squelch close needs the tracker's quiet hang first, far longer than a block.
 */
export const WIDEBAND_REOPEN_GAP_MS = 50
/**
 * Activity intervals kept per session (open tracks and closed ones not yet judged). Past it the
 * oldest closed span goes; when every one is open the new span is not kept (an older open span
 * covers it up to now). Each file also holds at most 64 references for signal timing.
 */
export const WIDEBAND_MAX_ACTIVITY = 64
/** Gaps held for a file not admitted yet (the analog operation keeps 64 too). */
export const WIDEBAND_MAX_PENDING_GAPS = 64
/**
 * Files of one session waiting for a slot: a roll-over while the previous
 * file still settles, and one more behind it. Their audio counts in WIDEBAND_MAX_BUFFERED_FRAMES.
 */
export const MAX_WAITING_FILES = 2
/**
 * New store waiters (storeWaiters: sessions holding no operation whose first voiced file waits
 * for a free store operation) at once: the store's overall limit, MAX_ACTIVE_ANALOG_OPERATIONS
 * (8). A ninth is dropped (`discarded:store-backlog`) rather than wait behind them. Continuations
 * (roll-overs waiting behind the previous settled operation) are not counted here and never dropped for
 * it: each comes from a session that held an operation, and a new waiter begins only while this
 * recorder's operations plus its waiting continuations are under MAX_ACTIVE_ANALOG_OPERATIONS,
 * so at most 8 continuations wait. At most 8 + 8 = 16 sessions wait in all, each holding at most
 * MAX_WAITING_FILES files within WIDEBAND_MAX_BUFFERED_FRAMES (480 000 frames · 4 B = 1.92 MB):
 * 16 · 1.92 MB = 30.72 MB at most. Each waiting file is dropped once it waited longer than
 * WIDEBAND_MAX_BUFFERED_MS (60 s) on the recorder's monotonic clock. The store's freed
 * operations go to continuations first, then to the new waiter that waited longest; how fast
 * they free is the store's (other producers hold operations too), so no turnover bound is
 * claimed beyond that deadline.
 */
export const MAX_STORE_WAITERS = MAX_ACTIVE_ANALOG_OPERATIONS
/**
 * A shadow file a retune ended before its class arrived waits this long for the closing
 * snapshot (which may carry the first analog-fm class): 2 s of stream samples after the new
 * epoch's start (2 048 000 samples at 1.024 Msps), checked on every engine write. Past it, or
 * on a stream or engine change, it is discarded.
 */
export const WIDEBAND_PARK_MS = 2_000
/**
 * How far before a retune cut (an `epoch-changed` file end) a joined track may have been last
 * reported and still count as on the air at it (the receipt's `cutActive`): 1 050 ms. The engine
 * publishes an open track about once a second (the tracker's periodic update, every 1 000 ms of
 * blocks once it is 20 blocks old), each snapshot with the last sample of its last active block
 * (10 to 50 ms), so a track still on the air at the cut was last reported at most
 * 1 000 + 50 = 1 050 ms before it. A last report exactly 1 050 ms before the cut is still active;
 * one sample earlier is not: the transmission had ended and the cut clipped only its hang
 * (silence), and the label does not say the scanner cut it. The tracker counts only observed
 * blocks towards that update, so a weak carrier missing blocks (inside its hang) is reported
 * less often, and this bound alone would then err toward a false "completed": a joined track
 * still open at the finish (not closed yet) counts as on the air whatever its last report
 * (finishFacts), so the bound only judges tracks whose close was reported.
 */
export const WIDEBAND_CUT_ACTIVE_MS = 1_050

/**
 * Whether a file whose joined tracks were last reported at sample `lastHeard` was on the air at
 * its cut sample `cutAt` (WIDEBAND_CUT_ACTIVE_MS at sample rate `fs`).
 */
export function cutWasActive(
	lastHeard: number,
	cutAt: number,
	fs: number,
): boolean {
	return lastHeard >= cutAt - Math.round((WIDEBAND_CUT_ACTIVE_MS * fs) / 1000)
}
/**
 * Retune-ended sessions waiting for their close per manager; past it the oldest is discarded.
 * Each holds at most WIDEBAND_MAX_BUFFERED_FRAMES (1.92 MB): 4 · 1.92 MB = 7.68 MB at most.
 */
export const WIDEBAND_MAX_PARKED = 4
/**
 * How far a session not voiced yet may sit from its own track's centre before it starts again there
 * (retarget): 2000 Hz. The demodulator hears ±8 kHz (CHANNEL_CUTOFF_HZ) around `targetHz`; an NFM
 * voice deviates up to ±5 kHz and a track's centre reads in 1 kHz bins at 1.024 Msps, so a voice
 * whose centre is within 8000 − 5000 − 1000 = 2000 Hz of the session stays inside the channel (at
 * 2.4 Msps, 1.17 kHz bins, its widest peaks may reach 8.2 kHz).
 */
export const WIDEBAND_RETARGET_HZ = 2_000
/**
 * Times one observation's session may start again, at a new centre (retarget) or after a reading
 * past a channel before its voice (wideRestart): 3, enough for a centroid that walks from a line onto
 * a voice 6 to 10 kHz away in steps of about 2 kHz a snapshot, or a key-up's one wide reading.
 * Each new session has its own WIDEBAND_QUALIFY_MS, so a track whose centre keeps wandering and
 * never sounds like voice holds a slot for at most (1 + 3) × (8 + 1) = 36 s of signal (each
 * judged 1 s late), once per observation (remembered like refusals, MAX_REMEMBERED), and once per
 * channel in any WIDEBAND_RESTART_WINDOW_MS, whatever observation its track is now
 * (WIDEBAND_RESTART_CHANNEL_HZ).
 */
export const WIDEBAND_MAX_RETARGETS = 3
/**
 * Window in which one channel shares the WIDEBAND_MAX_RETARGETS budget, in stream time: 240 000 ms.
 * A track rolls over to a successor observation every 120 s (the tracker's maxTrackMs), and with
 * it the per-observation budget would renew: a wandering carrier would restart 3 times per 120 s
 * for as long as it stays on air. A session restarts only before its voice, so an observation's
 * restarts lie within 36 s of its onset (WIDEBAND_MAX_RETARGETS); its successor's, within
 * 120 + 36 = 156 s of the predecessor's onset, inside 240 s, so a chain and its successor share one
 * budget of 3. A channel then spends at most 3 restarts in any 240 s, (1 + 3) × 9 = 36 s of slot
 * time on unvoiced sessions that start again, against 3 per 120 s before. A session of the channel
 * that voices clears it (forgetRestarts): the restarts found a voice, so the next transmission
 * beside the same line (the next over of a QSO) has its own 3.
 */
export const WIDEBAND_RESTART_WINDOW_MS = 240_000
/**
 * Restarts this close to a session's centre are of its channel: 12 500 Hz, half a 25 kHz channel.
 * A centroid that walks from a line onto a voice 6 to 10 kHz away moves the session's centre by at
 * most that much over its restarts, so they all stay one channel's.
 */
export const WIDEBAND_RESTART_CHANNEL_HZ = 12_500
/**
 * Times one channel's session may end at a decoded join and go on in a new session
 * (endAtJoin) in any WIDEBAND_RESTART_WINDOW_MS (240 s): 3, so at most 4 files of one over are
 * cut by joins per 240 s (the first and 3 continuations), each a new session's start (a slot
 * request, a chain, the pre-roll read back from the ring): (1 + 3) session starts per 240 s per
 * channel against one per join, however often a decoded other signal keys up. Past it the
 * joined one is still refused, but the owner keeps recording in one session with its audio
 * (fails toward voice; the file still rolls over at WIDEBAND_MAX_FILE_MS).
 */
export const WIDEBAND_MAX_JOIN_RESTARTS = 3
/** Remembered file ends per manager (pre-roll clamp of the next file on the same channel). */
const RECENT_ENDS = 32

/**
 * Concurrent recordings per source the configured budget allows at `inputRateHz` (the slot
 * cap): floor(share · cpuBudgetCores · 1000 ms / (fixed + slope · rate in Msps)), at least
 * MIN_ACTIVE_ANALOG_PER_SOURCE (2) and at most MAX_ACTIVE_ANALOG_PER_SOURCE (6, the analog
 * operations' own ceiling). Default budget 1 core: floor(250 / 71.6) = 3 at 2.4 Msps,
 * floor(250 / 59.2) = 4 at 1.024 Msps; a 2-core budget: floor(500 / 71.6) = 6 at 2.4 Msps; a
 * 0.5-core budget: floor(125 / 71.6) = 1 → 2; a 0.1-core budget: floor(25 / 59.2) = 0 → 2. A
 * calm CPU reading may raise the limit above these slots (widebandRecordingLimit), each
 * recording above them keeping a probe's room free (WIDEBAND_PROBE_ROOM_CORES). A
 * non-positive or non-finite rate or budget, or one so large an intermediate overflows to a
 * non-finite value, gives the floor.
 */
export function widebandRecordingCap(
	inputRateHz: number,
	cpuBudgetCores: number,
): number {
	if (
		!(inputRateHz > 0) ||
		!Number.isFinite(inputRateHz) ||
		!Number.isFinite(cpuBudgetCores)
	)
		return MIN_ACTIVE_ANALOG_PER_SOURCE
	const perRecordingMs =
		WIDEBAND_CPU_FIXED_MS + (WIDEBAND_CPU_MS_PER_MSPS * inputRateHz) / 1e6
	const budgetMs = WIDEBAND_CPU_SHARE * Math.max(0, cpuBudgetCores) * 1000
	const slots = Math.floor(budgetMs / perRecordingMs)
	// A huge finite rate or budget overflows (Infinity / Infinity is NaN): the floor.
	if (
		!Number.isFinite(perRecordingMs) ||
		!Number.isFinite(budgetMs) ||
		!Number.isFinite(slots)
	)
		return MIN_ACTIVE_ANALOG_PER_SOURCE
	return Math.max(
		MIN_ACTIVE_ANALOG_PER_SOURCE,
		Math.min(MAX_ACTIVE_ANALOG_PER_SOURCE, slots),
	)
}

/**
 * The core's CPU as the decoder efficiency gate last classified it (EfficiencyCpuState:
 * own-cpu.ts classifyCpuSample), read for the recording limit only. `calm`: own CPU and host
 * CPU both at or under the guard; any other label is pressure or no evidence.
 */
export interface RecordingCpuReading {
	readonly label: string
	readonly ownCores: number | null
	readonly capacityCores: number | null
	readonly guardPercent: number
	/**
	 * Host CPU at the sample (percent of the host's capacity, own CPU included). A calm reading
	 * gives room above the floor only while the host leaves room under the guard too
	 * (widebandRecordingLimit); absent, null or malformed: no room above the floor.
	 */
	readonly hostPercent?: number | null
	/**
	 * The gate sample's time (its cpuAt, on the gate's monotonic clock, ms), which names the
	 * reading: the room a calm reading leaves is shared by every source and spent once
	 * (recordingCpuKey). The core's gate gives it (EfficiencyCpuState.sampledAt); absent or not
	 * finite, the reading is named by its values instead, so two samples with equal values count
	 * as one reading (their room is spent once over both: the safe side).
	 */
	readonly sampledAt?: number | null
}

/**
 * Cores one recording costs against the room a calm reading leaves: its chain
 * (widebandSessionCores) plus WIDEBAND_RECORDING_OVERHEAD_CORES. Higher than the chain estimate
 * the budget reserves, because the room is measured CPU and a recording measured 0.06 to 0.10
 * cores whole (its track, demodulator, voice checks and WAV write) at 1.024 Msps
 * (docs/engineering/scanner-rules.md#limits): the top of that, 0.10, at 1.024 Msps, and
 * 0.1124 at 2.4 Msps (the overhead does not scale with the rate; the chain does).
 */
export function widebandRecordingRoomCores(inputRateHz: number): number {
	return widebandSessionCores(inputRateHz) + WIDEBAND_RECORDING_OVERHEAD_CORES
}

/**
 * A whole recording's measured top (0.10 cores at 1.024 Msps) less its chain estimate there
 * (widebandSessionCores(1.024 Msps) = 0.059216): 0.040784 cores for its track, voice checks and
 * WAV write.
 */
export const WIDEBAND_RECORDING_OVERHEAD_CORES =
	0.1 - (WIDEBAND_CPU_FIXED_MS + WIDEBAND_CPU_MS_PER_MSPS * 1.024) / 1000

/** The name of a reading (RecordingCpuReading.sampledAt, else its values). */
export function recordingCpuKey(cpu: RecordingCpuReading): string {
	const at = cpu.sampledAt
	if (typeof at === "number" && Number.isFinite(at)) return `t:${at}`
	return `v:${cpu.label}|${String(cpu.ownCores)}|${String(cpu.capacityCores)}|${String(cpu.guardPercent)}|${String(cpu.hostPercent)}`
}

/** The per-source recording limit and what set it (widebandRecordingLimit). */
export interface WidebandRecordingLimit {
	/** Recordings the source may hold at once now. */
	readonly limit: number
	/**
	 * The configured budget's slots (widebandRecordingCap): a calm reading may raise the limit
	 * above them (up to MAX_ACTIVE_ANALOG_PER_SOURCE), each recording above them keeping a
	 * probe's room free in the shared budget (WIDEBAND_PROBE_ROOM_CORES).
	 */
	readonly cap: number
	/**
	 * Why the limit is under its ceiling: `pressure` (the gate reads own CPU over the guard or
	 * the host busy, or calm with too little room under the guard for more; a refusal at the
	 * limit is `refused:cpu`), `unknown` (no fresh, well-formed reading: the safe answer, the
	 * floor; a refusal is `refused:slots`), null when the limit is its ceiling (6, or the
	 * floor when the budget's slots are the floor; a refusal is `refused:slots`).
	 */
	readonly shrunk: "pressure" | "unknown" | null
}

const finiteAtLeast = (v: unknown, min: number): v is number =>
	typeof v === "number" && Number.isFinite(v) && v >= min

/**
 * Recordings one source may hold at once. A budget whose slots (widebandRecordingCap) are the
 * floor stays at the floor, whatever the reading. Otherwise the measured CPU sets it: the
 * floor of 2 unless a calm reading leaves room, then up to MAX_ACTIVE_ANALOG_PER_SOURCE (6),
 * above the budget's slots too (each recording above them must also keep a probe's room free
 * in the shared budget when it starts: WIDEBAND_PROBE_ROOM_CORES). A pressure label
 * (`own-over`, `host-busy`, `host-busy-unattributed`) is the floor at once, whatever its other
 * fields (a refusal there is `refused:cpu`). Only a
 * fresh `calm` reading with a finite ownCores ≥ 0, a finite capacityCores > 0, a guard in
 * (0, 100] and a finite hostPercent ≥ 0 allows more than MIN_ACTIVE_ANALOG_PER_SOURCE (2). The
 * room is the smaller of the core's own spare and the host's, in cores:
 *
 *   ownSpare  = capacityCores · guardPercent / 100 − ownCores
 *   hostSpare = capacityCores · (guardPercent − hostPercent) / 100
 *   spare = min(ownSpare, hostSpare) − spentCores
 *   limit = clamp(active + floor(spare / perRecordingCores), 2, 6)
 *
 * so a host busy with other work (host 84 % of an 85 % guard: hostSpare = 1 % of capacity,
 * 0.08 of 8 cores, under one recording) gives no room above the floor even while the core's own
 * CPU is low. An absent, null or malformed hostPercent gives no room above the floor (`unknown`).
 *
 * Here perRecordingCores = widebandRecordingRoomCores(rate) (0.10 at 1.024 Msps, 0.1124 at
 * 2.4 Msps), `active` the source's sessions now and `spentCores` the room cores already given,
 * under this same reading, to recordings started above the floor on any source (the recorder's
 * ledger: a reading's room is shared by every source and spent once, so the starts above the
 * floor under one reading are at most floor(spare / per) overall, never that per source or per
 * start). For example 8 cores at an 85 % guard with 1.2 cores own, host 20 % and 3 active at
 * 2.4 Msps: ownSpare = 6.8 − 1.2 = 5.6, hostSpare = 8 · 0.65 = 5.2, 3 + floor(5.2 / 0.1124) = 49
 * → the ceiling, 6. Calm at 1.75 own of 2 cores (guard 90: ownSpare 0.05) with
 * 2 active: 2 + 0 = 2. Any other label
 * (`own-over`, `host-busy`, `host-busy-unattributed`: pressure; `unknown`), no reading, a stale
 * or malformed one, or one whose arithmetic overflows: the floor, 2. Sessions already running
 * are never stopped by a lower limit; new ones wait until the source is under it. A reading
 * stays fresh up to EFFICIENCY_STALE_MS (6 s, three of the gate's 2 s samples), so sessions
 * started since it are not in ownCores: spentCores counts them, and the cap bounds the rest.
 */
export function widebandRecordingLimit(
	inputRateHz: number,
	cpuBudgetCores: number,
	cpu: RecordingCpuReading | null | undefined,
	active: number,
	spentCores = 0,
): WidebandRecordingLimit {
	const cap = widebandRecordingCap(inputRateHz, cpuBudgetCores)
	const floor = MIN_ACTIVE_ANALOG_PER_SOURCE
	if (cap <= floor) return { limit: cap, cap, shrunk: null }
	const unknown = { limit: floor, cap, shrunk: "unknown" } as const
	if (cpu === null || cpu === undefined) return unknown
	const { label, ownCores, capacityCores, guardPercent, hostPercent } = cpu
	// Pressure first: host-busy-unattributed carries no own reading (ownCores null), and it is
	// still pressure (refused:cpu), not an absent reading.
	if (typeof label === "string" && PRESSURE_LABELS.has(label))
		return { limit: floor, cap, shrunk: "pressure" }
	if (
		label !== "calm" ||
		!finiteAtLeast(ownCores, 0) ||
		!finiteAtLeast(capacityCores, 0) ||
		capacityCores === 0 ||
		!finiteAtLeast(guardPercent, 0) ||
		guardPercent === 0 ||
		guardPercent > 100 ||
		!finiteAtLeast(hostPercent, 0)
	)
		return unknown
	const spent = finiteAtLeast(spentCores, 0) ? spentCores : 0
	const ownSpare = (capacityCores * guardPercent) / 100 - ownCores
	const hostSpare = (capacityCores * (guardPercent - hostPercent)) / 100
	const spare = Math.min(ownSpare, hostSpare) - spent
	const per = widebandRecordingRoomCores(inputRateHz)
	const room = spare > 0 && per > 0 ? Math.floor(spare / per) : 0
	const running = finiteAtLeast(active, 0) ? Math.floor(active) : 0
	const sum = running + room
	// An overflowing reading (a huge capacity, a huge active count) is no evidence: the floor.
	if (
		!Number.isFinite(spare) ||
		!Number.isFinite(per) ||
		!Number.isFinite(room) ||
		!Number.isFinite(sum)
	)
		return unknown
	const ceiling = MAX_ACTIVE_ANALOG_PER_SOURCE
	const limit = Math.max(floor, Math.min(ceiling, sum))
	return { limit, cap, shrunk: limit < ceiling ? "pressure" : null }
}

/** The gate's labels that mean CPU pressure (own-cpu.ts CpuSampleLabel, other than calm/unknown). */
const PRESSURE_LABELS: ReadonlySet<string> = new Set([
	"own-over",
	"host-busy",
	"host-busy-unattributed",
])

/** A standard CTCSS tone heard over a finalized recording: analog-tone evidence (no voice claim). */
export function widebandToneEvidence(
	ctcssHz: number,
	at: number,
): ProofAnalogInput {
	return {
		outcome: "decoded",
		mode: "nfm",
		voice: false,
		tone: { ctcssHz, dcs: null },
		transport: "live",
		at,
	}
}

/**
 * Estimated cores of one recording session at `inputRateHz` (the chain cost above, CPU ms per
 * second / 1000): 0.0592 at 1.024 Msps, 0.0716 at 2.4 Msps. Reserved in the scanner's CPU
 * budget for as long as the session demodulates, shadow or not.
 */
export function widebandSessionCores(inputRateHz: number): number {
	const rate = inputRateHz > 0 ? inputRateHz : 0
	return (
		(WIDEBAND_CPU_FIXED_MS + (WIDEBAND_CPU_MS_PER_MSPS * rate) / 1e6) / 1000
	)
}

/** A retune's command position from the engine view, or null when absent or not a sample index. */
function retuneSample(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null
}

/**
 * The first sample a session may not read yet: the live edge, its epoch limit and a held retune's
 * command position, whichever comes first. It is the read and segmenter target only: ring
 * urgency is measured by ringBacklog, since the ring overwrites relative to the live edge.
 */
function readableEdge(
	s: { readonly limit: number; readonly retuneAt: number | null },
	liveEdge: number,
): number {
	return Math.min(liveEdge, s.limit, s.retuneAt ?? Number.POSITIVE_INFINITY)
}

/**
 * The session's ring backlog (samples): live edge − next while it has input left to read before
 * its epoch limit, else 0. The ring overwrites its oldest sample once this passes the ring, so a
 * held retune does not shorten it: a session 1.5 s behind at the command is 1.5 s + the hold
 * behind (its readable backlog, to the command position, stays 1.5 s). The catch-up grant, its
 * eligibility (past maxBacklog) and the reported backlog measure it. Once everything before the
 * limit is read (next ≥ min(live edge, limit)) nothing it still reads is at risk: 0.
 */
function ringBacklog(
	s: { readonly limit: number; readonly next: number },
	liveEdge: number,
): number {
	return s.next >= Math.min(liveEdge, s.limit) ? 0 : liveEdge - s.next
}

/** The engine surface the recorder reads (SpectrumEngine satisfies it). */
export interface WidebandEngineView {
	readonly format: string
	currentEpoch(): {
		stream: number
		epoch: number
		startSample: number | null
		centreHz: number
		sampleRateHz: number
		tuningTrust: TuningTrust
		/**
		 * First sample of the current trusted run (SpectrumEngine.currentEpoch); null while
		 * unverified. Absent: a view without runs (test doubles), its epoch start bounds it.
		 */
		trustedFromSample?: number | null
		/**
		 * The newest ended trusted run of this epoch: its first sample and the first sample after
		 * it. Absent or null: none ended (or a view without runs), trustedFromSample alone bounds.
		 */
		runEnd?: { from: number; end: number } | null
		/**
		 * The first sample a retune posted on this stream but not started yet may have moved (its
		 * command position: samples received or buffered before the command was sent, so every
		 * earlier sample is of the current tuning); null or absent: none pending. The pending
		 * epoch starts only after its settle, so without it the samples in between read as the
		 * current epoch's.
		 */
		pendingRetuneSample?: number | null
		/**
		 * The command position of the retune that started the current epoch (as
		 * `pendingRetuneSample` read while it was pending); null or absent: an opening, an
		 * untracked epoch, or a view without it (its `startSample` alone bounds the epoch before).
		 */
		retunedFromSample?: number | null
	}
	liveEdge(): number
	readRing(
		fromSample: number,
		toSample: number,
	): { startSample: number; bytes: Uint8Array } | null
	tap(listener: (startSample: number, bytes: Uint8Array) => void): () => void
}

export interface WidebandAnalogDeps {
	engine(sourceId: string): WidebandEngineView | undefined
	settings(): {
		preRollMs: number
		hangMs: number
		cpuBudgetCores: number
		/** The engine's IQ ring (scanner ringSeconds); default WIDEBAND_DEFAULT_RING_SECONDS. */
		ringSeconds?: number
		/**
		 * Recording admission (scanner.admission): `enabled` discards a finished file whose audio
		 * measures as noise (speech-content.ts admissionNoise, `discarded:noise`). Default enabled.
		 */
		admission?: { readonly enabled: boolean } | undefined
	}
	beginAnalog(input: AnalogInput): AnalogHandle
	/**
	 * The txId of an observation while its transmission is open (transmissions registry); null
	 * once closed or without one. Absent: files carry no txId.
	 */
	txOf?(observationId: string): string | null
	/** A recorder refusal of an observation's transmission (RecorderDecisions, txRefusalOf). */
	txRefusal?(observationId: string, code: TxRefusalCode): void
	/** A standard CTCSS tone heard over a finalized file of this observation. */
	recordTone?(observationId: string, ctcssHz: number, at: number): void
	/** A snapshot refused `refused:tuning` (counted in the source's `tuningUnproven`). */
	tuningRefused?(sourceId: string): void
	/**
	 * Reserves `cores` in the scanner's shared CPU budget (probes, live audio): a release, or
	 * null when the budget is full (the session does not start; the next snapshot retries).
	 */
	reserveCores?(cores: number): (() => void) | null
	/**
	 * The decoder efficiency gate's latest CPU classification (fresh, else null): a calm reading
	 * with spare cores under the guard, for the core and the host, lets a source record more
	 * than 2 voices at once, up to 6 (widebandRecordingLimit). Absent, null, stale or malformed: 2.
	 */
	recordingCpu?(): RecordingCpuReading | null
	/**
	 * Analog operations the store holds now over all sources (its MAX_ACTIVE_ANALOG_OPERATIONS
	 * limit counts these, other producers' included). Absent or not finite: this recorder's own
	 * unsettled operations. A candidate that would need one past that limit waits
	 * (`refused:slots`, retried next snapshot) instead of being refused by the store.
	 */
	analogActive?(): number
	/**
	 * Analog operations the store holds now on `sourceId`, every producer's (the channel tier's
	 * included): the store refuses a wideband admission at MAX_ACTIVE_ANALOG_PER_SOURCE (6) of
	 * them. Absent or not finite: this recorder's own unsettled operations on the source.
	 */
	analogActiveOn?(sourceId: string): number
	/**
	 * The decoded label of `discoveryId`, or of the live discovery it was merged into (its
	 * folder's owner), with the decode's time and observation (voice-veto.ts ownerDecoded); null
	 * while not decoded or unknown. A protocol that is not analog voice (notAnalogVoiceProtocol)
	 * decoded while a recording's transmission was on the air (decodeVeto) refuses or discards
	 * it. Absent: no check.
	 */
	decodedLabel?(discoveryId: string): DecodedLabel | null
	/**
	 * The discovery's standing prior (recording-verdict.ts VoicePrior; DiscoveryStore.voicePrior):
	 * a strong one admits a recording only as a shadow its own tone must class, either kind holds
	 * a written file provisional for LATE_VERDICT_GRACE_MS. Absent: neither (decodedLabel only).
	 */
	voicePrior?(discoveryId: string): VoicePrior | null
	/** Runs `run` after `ms` (a provisional file's grace); returns a cancel. Default setTimeout. */
	timer?(ms: number, run: () => void): () => void
	logger: Logger
	now(): number
	/** Next-turn scheduler for drain slices; default setImmediate. */
	schedule?(run: () => void): void
	/** Monotonic milliseconds for the per-turn budget; default performance.now. */
	clock?(): number
	/**
	 * Copy (ghost) detection (copy-detector.ts): each kept, fingerprinted file is handed to it with
	 * its operation's settlement. Absent: no fingerprint is captured at all.
	 */
	copies?: CopyDetector
	/**
	 * Whether the raw centre `hz` (OBW `obwHz`, null: unknown) is on the raster of a scan range
	 * covering it on `sourceId`, on discovery placement's terms: the source's learned frequency
	 * correction subtracted, the same rasters (`unknown`: no range covers it, so no off-raster
	 * evidence). Absent: unknown.
	 */
	rasterOf?(sourceId: string, hz: number, obwHz?: number | null): RasterFit
	/**
	 * Voice proof: a classed, voiced session with no discovery asks the store for one created from
	 * its owner observation (ScannerService.proveVoice, DiscoveryStore IngestOptions.voiceProof),
	 * once per finished file it would otherwise lose as `discarded:no-discovery` (completeFinish)
	 * and once at a parked session's promotion (updateParked), only after the recorder's own
	 * checks (voiceProofBlock). Synchronous; the discovery id, or the closed reason it refused.
	 * Absent: no proof (such files are discarded as before).
	 */
	proveVoice?(request: VoiceProofRequest): VoiceProofAnswer
}

/**
 * Why a voice proof was not asked (the recorder's checks) or not given (the service's and the
 * store's): the closed codes of @wavekit/api-types VOICE_PROOF_REFUSALS, the only values its log
 * lines and counts carry. The recorder's: `artefact`, `noise` and `not-speech` (the file's own
 * verdict on an unproven channel, finishPath with no prior and the admission on, would discard it,
 * or proofContentVerdict reads its 47 to 93 frames as noise), `short` (under 47 level frames with
 * no positive evidence, proofContentVerdict), `off-raster`, `intermod`, `mirror` and `error` (the
 * call threw). The service's and the store's: ScannerService.proveVoice and DiscoveryStore
 * VoiceProofStoreRefusal.
 */
export { VOICE_PROOF_REFUSALS } from "@wavekit/api-types"
export type { VoiceProofRefusal } from "@wavekit/api-types"

/** A voice proof's request (WidebandAnalogDeps.proveVoice): the session's owner and tuning. */
export interface VoiceProofRequest {
	readonly observationId: string
	readonly sourceId: string
	/** The session's stream and epoch: the owner's last snapshot must be of them. */
	readonly stream: number
	readonly epoch: number
	/** The session's capture tuning (its epoch's centre and rate): the DC check reads it. */
	readonly tunedCentreHz: number
	readonly tunedSampleRateHz: number
	/**
	 * The session's joined observations other than the owner, newest first (at most
	 * WIDEBAND_JOINS_KEPT): proved from when the owner aged out of the service's recent ones.
	 */
	readonly joinedIds?: readonly string[]
	/** The session's current discovery (a proved one asked again at a file's begin); null: none. */
	readonly discoveryId?: string | null
}

/**
 * A voice proof's answer: the owner's discovery (`created` false: it already had one), or the
 * reason it was refused.
 */
export type VoiceProofAnswer =
	| { readonly discoveryId: string; readonly created: boolean }
	| { readonly refused: VoiceProofRefusal }

/**
 * A voice proof's content check past finishPath. A proof needs a measured verdict. `c`
 * null (a file classed by its own tone): null (ask). Positive evidence asks whatever the length:
 * its own CTCSS or DCS tone (`ownTone`), a tone decoded over it (`decodedTone`), a voice-like
 * quieting reading (a quieted run, or a quieted periodic share of 0.10 or more:
 * recording-verdict.ts voiceLikeQuieting) or strong speech (strongSpeech). Otherwise a file of
 * ADMISSION_PARTIAL_MIN_FRAMES (47) level frames or more is judged on its partial or whole
 * window: `noise` when it reads noise, else null; one
 * under 47 frames (about 1.5 s) is `short`, never proved (such an over without positive evidence
 * may be lost).
 */
export function proofContentVerdict(
	c: SpeechContent | null,
	evidence: {
		readonly ownTone: boolean
		readonly decodedTone: boolean
		readonly quieting: {
			readonly quietedPeriodicShare: number | null
			readonly quietedRun: boolean
		} | null
	},
): "noise" | "short" | null {
	if (c === null) return null
	if (
		evidence.ownTone ||
		evidence.decodedTone ||
		voiceLikeQuieting(evidence.quieting) ||
		strongSpeech(c)
	)
		return null
	if (c.levelFrames < ADMISSION_PARTIAL_MIN_FRAMES) return "short"
	return admissionNoise(c, ADMISSION_PARTIAL) === true ? "noise" : null
}

/** The recorder's voice-proof counters since it started (diagnostics().voiceProof). */
export type VoiceProofCounts = ScannerRecorderVoiceProofStatus

/**
 * A concurrent discovered session at a proof's IQ mirror (2·captureCentre − target) is its
 * image's parent when at least this much stronger (dB, the sessions' strongest track SNR): an
 * image is weaker than its parent by the receiver's image rejection, while a real voice at the
 * mirror frequency of another is not systematically weaker.
 */
export const WIDEBAND_MIRROR_MARGIN_DB = 6
/** The mirror tolerance's floor (Hz): four 1 kHz bins of centroid error, as copy-intermod's. */
export const WIDEBAND_MIRROR_MIN_TOL_HZ = 4_000

/**
 * The mirror tolerance (Hz) of a file of occupied bandwidth `obwHz`: half of it (its centroid may
 * sit anywhere inside the parent's band), at least WIDEBAND_MIRROR_MIN_TOL_HZ. An 11 kHz NFM over:
 * 5 500 Hz; an unknown or narrow one: 4 000 Hz.
 */
export function mirrorToleranceHz(obwHz: number | null): number {
	const half =
		obwHz !== null && Number.isFinite(obwHz) && obwHz > 0 ? obwHz / 2 : 0
	return Math.max(WIDEBAND_MIRROR_MIN_TOL_HZ, half)
}

/** `v` when finite, else null. */
function finiteOrNull(v: number | undefined): number | null {
	return v !== undefined && Number.isFinite(v) ? v : null
}

/**
 * The numbers an `Analog voice proof refused` line carries (finite only, no decoded content):
 * the session's centre (whole Hz), its longest asked file (ms of audio), its strongest snapshot
 * SNR and its latest local SNR (dB, two decimals).
 */
export function proofRefusalNumbers(
	s: {
		readonly targetHz: number
		readonly peakSnrDb: number
		readonly localSnrDb: number | null
	},
	files: readonly { readonly frames: number }[],
): Partial<
	Record<"frequencyHz" | "durationMs" | "snrDb" | "localSnrDb", number>
> {
	const out: Partial<
		Record<"frequencyHz" | "durationMs" | "snrDb" | "localSnrDb", number>
	> = {}
	if (Number.isFinite(s.targetHz)) out.frequencyHz = Math.round(s.targetHz)
	let frames = 0
	for (const f of files)
		if (Number.isFinite(f.frames) && f.frames > frames) frames = f.frames
	if (frames > 0)
		out.durationMs = Math.round((frames * 1000) / ANALOG_AUDIO_RATE_HZ)
	if (Number.isFinite(s.peakSnrDb))
		out.snrDb = Math.round(s.peakSnrDb * 100) / 100
	if (s.localSnrDb !== null && Number.isFinite(s.localSnrDb))
		out.localSnrDb = Math.round(s.localSnrDb * 100) / 100
	return out
}

/** A discovered session that ended (the mirror and intermod checks of a later proof). */
export interface RecentVoice {
	readonly sourceId: string
	readonly stream: number
	readonly epoch: number
	readonly hz: number
	/** Its span on the source's sample clock, and that clock's rate (Hz) in its epoch. */
	readonly from: number
	readonly to: number
	readonly fs: number
	readonly peakSnrDb: number
}

/**
 * How long an ended discovered session can still be concurrent with a file a later proof checks:
 * 64 s. A proof only reads a file nothing of which was written (a file without a discovery past
 * WIDEBAND_MAX_BUFFERED_MS, pre-roll included, is discarded `buffer-full`), asked at most
 * WIDEBAND_HOLDBACK_MS after its end (its finish) or WIDEBAND_PARK_MS after it (a parked
 * promotion), so its span starts no earlier than 60 + 1 + 2 s before the proving session's
 * newest sample; WIDEBAND_RING_MARGIN_MS more covers the scheduling slack. An image or intermod
 * parent that ended before that window cannot overlap any file still to be proved.
 */
export const WIDEBAND_RECENT_VOICE_MS =
	WIDEBAND_MAX_BUFFERED_MS +
	WIDEBAND_HOLDBACK_MS +
	WIDEBAND_PARK_MS +
	WIDEBAND_RING_MARGIN_MS
/**
 * A memory guard on one source's remembered voices (oldest dropped past it): 512 =
 * MAX_ACTIVE_ANALOG_OPERATIONS (8) recordings at once, each 1 s long, ending back to back over the
 * 64 s window (WIDEBAND_RECENT_VOICE_MS). A proof scans at most this many per source.
 */
export const WIDEBAND_RECENT_VOICES = 512

/**
 * Drops `ring`'s voices that ended before `edge` (a sample of their source's clock) less
 * WIDEBAND_RECENT_VOICE_MS: kept while `to` ≥ edge − 64 s × fs (at the bound kept, one sample
 * past it dropped). The ring holds one source's voices, oldest first.
 */
export function pruneRecentVoices(ring: RecentVoice[], edge: number): void {
	let drop = 0
	while (drop < ring.length) {
		const v = ring[drop]!
		if (v.to >= edge - (WIDEBAND_RECENT_VOICE_MS * v.fs) / 1000) break
		drop++
	}
	if (drop > 0) ring.splice(0, drop)
}

/**
 * Adds `v` to its source's ring (`rings`): the ring first pruned to `v.to`'s window
 * (pruneRecentVoices), then the oldest dropped past WIDEBAND_RECENT_VOICES.
 */
export function noteRecentVoice(
	rings: Map<string, RecentVoice[]>,
	v: RecentVoice,
): void {
	let ring = rings.get(v.sourceId)
	if (ring === undefined) {
		ring = []
		rings.set(v.sourceId, ring)
	}
	pruneRecentVoices(ring, v.to)
	ring.push(v)
	if (ring.length > WIDEBAND_RECENT_VOICES)
		ring.splice(0, ring.length - WIDEBAND_RECENT_VOICES)
}

/**
 * Joined-snapshot centres a file's copy sampler keeps (copyHz): at most this many, evenly spread
 * over the file (when full, every other one is dropped and the stride doubles), so its median is
 * the file's settled frequency at O(1) memory per file.
 */
export const COPY_HZ_SAMPLES_MAX = 64

/** A file's sampled joined-snapshot centres (copy detection's settled frequency). */
export interface CopyHzSampler extends HzSampler {
	/** The latest joined OBW heard (the raster fit's grid choice); null: none. */
	obwHz: number | null
}

/** Adds one joined snapshot's centre and OBW to a file's sampler (at most COPY_HZ_SAMPLES_MAX). */
export function sampleCopyHz(
	c: CopyHzSampler,
	hz: number,
	obwHz: number,
): void {
	if (Number.isFinite(obwHz) && obwHz > 0) c.obwHz = obwHz
	sampleHz(c, hz, COPY_HZ_SAMPLES_MAX)
}

/** The sampler's median centre, or `fallback` (the session's first centre) when it heard none. */
export function settledCopyHz(c: CopyHzSampler, fallback: number): number {
	return medianHz(c) ?? fallback
}

/**
 * Source gaps a file's copy fingerprint remembers (excluded frames); past it the file gets no
 * fingerprint. 64 = the store's own per-file gap list bound (AnalogOperations.addGap).
 */
export const COPY_GAPS_MAX = 64

export interface WidebandTrackInput {
	readonly observationId: string
	readonly discoveryId: string | null
	readonly sourceId: string
	readonly track: TrackSnapshot
	/** The observation is classed analog-fm in this snapshot. */
	readonly analogFm: boolean
	/**
	 * Classed as something definitely not analog FM: a class other than analog-fm backed by more
	 * than the spectrum (a verified decode, the channel tier). A spectral class alone is not.
	 */
	readonly nonAnalog?: boolean
	/** A band plan range at the track lists analog FM, or none covers it: a shadow may start. */
	readonly shadowAllowed?: boolean
	/**
	 * The snapshot's class is another class than analog FM on the spectrum alone (not
	 * `nonAnalog`): its shadow has the lowest slot priority (WIDEBAND_DIGITAL_CLASS_MS).
	 */
	readonly spectralDigital?: boolean
	/**
	 * The snapshot's class is a digital one (voice-veto.ts DIGITAL_CLASSES), whatever its tier; it
	 * counts only with `nonAnalog` (a verified decode or the channel tier backs it).
	 */
	readonly digitalClass?: boolean
	readonly encrypted: boolean
	/** No covering job, or a covering job with record.analog. */
	readonly recordAllowed: boolean
	/** The channel-tier recorder owns this observation: stand down. */
	readonly channelOwned: boolean
}

/**
 * What the next track() or closed() call for a snapshot will say about its observation
 * (keepsOverArtefact): the recorder's vetoes besides the track's own flags.
 */
export interface WidebandArtefactInfo {
	readonly analogFm: boolean
	readonly nonAnalog?: boolean
	readonly digitalClass?: boolean
	readonly encrypted: boolean
	readonly recordAllowed: boolean
}

/** What the closing snapshot says about the observation (its class may arrive only there). */
export interface WidebandCloseInfo {
	readonly spectralDigital?: boolean
	readonly analogFm: boolean
	readonly nonAnalog?: boolean
	readonly digitalClass?: boolean
	readonly discoveryId: string | null
	/** Encrypted evidence arrived (possibly after the last update): the session is discarded. */
	readonly encrypted?: boolean
	/** False: no covering job records analog any more; the session is discarded. */
	readonly recordAllowed?: boolean
}

/**
 * Demodulated audio and its tone-band twin, frame for frame; `tone` null: not for CTCSS. `gap`:
 * a source gap's silence fill, analysed like audio but never quiet tone evidence (toneFrames).
 */
interface Frames {
	readonly pcm: Int16Array
	tone: Int16Array | null
	readonly gap?: boolean
	/** After judging, the first in-track tone frame, relative to the untrimmed opening. */
	toneAt?: number
}

/** One time span's tone detectors. Only the writer's reading can become a file fact. */
class FileTones {
	readonly bank = new CtcssBank(RECORDER_TONE_QUIET)
	readonly dcs = new DcsDecoder()

	push(
		tone: Int16Array,
		from: number,
		to: number,
		gap: boolean,
		evidence: ToneClassEvidence | null,
	): void {
		for (let i = from; i < to; i++) {
			const t = tone[i]!
			if (gap) this.bank.pushGapSample(t / 32_768)
			else this.bank.pushSample(t / 32_768)
			this.dcs.pushSample(t / 32_768)
			evidence?.tone(this.bank, t)
		}
	}

	coverage(ownTone: boolean): ToneCoverage {
		return {
			ctcssBlocks: this.bank.blockCount(),
			votedBlocks: this.bank.votedBlockCount(),
			partialBlocks: this.bank.partialBlockCount(),
			quietBlocks: this.bank.quietBlockCount(),
			gapSamples: this.bank.gapSampleCount(),
			dcsSamples: this.dcs.sampleCount(),
			dcsChain: this.dcs.longestChain(),
			dcsLoneHits: this.dcs.loneHitCount(),
			dcsAnyChain: this.dcs.anyValidChain(),
			dcs: this.dcs.result(),
			ownTone,
		}
	}
}

interface TrackActivity {
	/** Gate start may carry over from a predecessor. The onset belongs to this track. */
	readonly start: number
	readonly onset: number
	last: number
	open: boolean
	rejected?: boolean
}

interface FileState {
	/** Indexed at hold time. The observation can leave the store before release. */
	heldJoin?: ReturnType<typeof joinedVoiceOf>
	readonly generation: number
	/**
	 * The transmissions open while the file was (at most ANALOG_FILE_TX_MAX): the one open at its
	 * first sample first, then each one of an observation that opened or joined during it.
	 */
	readonly txIds: string[]
	/** Null until admitted: classed, voiced, and the session's previous operation settled. */
	handle: AnalogHandle | null
	/** Gaps found before the operation began (replayed on begin). */
	readonly gaps: AnalogGap[]
	/** Input samples missing over consecutive unreadable slices, from `gapFrom`. */
	gapRun: number
	gapFrom: number
	/** Voice/activity check over the judged audio: a file that never qualifies is not written. */
	readonly gate: VoiceActivityGate
	/** Before a writer exists, only a shadow class or a discovery proof needs detectors. */
	provisionalTones: FileTones | null
	/** Judged in-track twins awaiting the corresponding write, in opening-frame order. */
	readonly toneRuns: Frames[]
	writtenTones: FileTones | null
	/** Frozen at the last write, before any late verdict or observation update. */
	toneHz: number | null
	toneCoverage: ToneCoverage | null
	/** The stricter evidence classByTone needs (tone-class.ts); null once the file finished. */
	toneClass: ToneClassEvidence | null
	/**
	 * Its verdict at the finish (ToneClassEvidence.result(true), no share or gap rule): the tone
	 * that classed this file's audio, or null. A file with one skips finishOrHold's content check.
	 */
	classTone: number | null
	/** A tone-only session's roll-over file after one its tone classed: it carries that class. */
	toneCarried: boolean
	/** A roll-over file (the previous one hit the duration limit): of a classed session, content-checked only on a no-voice channel. */
	rollOver: boolean
	/**
	 * What it wrote, measured for speech (speech-content.ts; finishVerdict's `notSpeech`); with
	 * copy detection on, also the file's copy fingerprint envelope.
	 */
	speech: SpeechContentMeter
	/** The strongest joined-track SNR and peak while the file was open (copy ranking, intermod). */
	peakSnrDb: number
	peakDbfs: number
	/**
	 * The source gaps filled with silence, in the file's 8 kHz samples [from, to) (outputFrameIndex
	 * and the fill's length): their frames are excluded from the fingerprint. Null past COPY_GAPS_MAX.
	 */
	copyGaps: { readonly from: number; readonly to: number }[] | null
	/** The joined snapshots' centres and OBW while the file was open (its settled frequency). */
	readonly copyHz: CopyHzSampler
	/** Captured when the file ended (finishFile): its settled centre, raster fit and intermod evidence. */
	copySettledHz: number | null
	copyRaster: RasterFit
	copyIntermod: IntermodEvidence | null
	/** Input sample where the file ended (finishFile); null before. */
	copyEnd: number | null
	/**
	 * The judged audio so far, measured for speech while its session is unclassed (classBySpeech:
	 * nothing is written before a class, so `speech` has not heard it yet). Null when it can never
	 * be read: a file opened classed (a roll-over, a snapshot class) or under a strong prior
	 * (`toneRequired`: never classed by speech), and dropped at the first judging step after a
	 * class. A spectrally digital shadow is still fed: `digital` follows the owner's latest
	 * snapshot and may clear mid-file, and the class then reads the whole file so far.
	 */
	judgedSpeech: SpeechContentMeter | null
	/**
	 * The judged audio measured for a voice proof's own verdict (unprovenVerdict), fed while the
	 * session has no discovery so the verdict at the finish costs one read, not a pass over up to
	 * WIDEBAND_MAX_BUFFERED_FRAMES. Options as `speech`'s, so a proved file's write adopts it
	 * (`speechFed`). Null without a proof dep, or from the first judging step with a discovery (a
	 * session's discovery never goes back to null).
	 */
	proofSpeech: SpeechContentMeter | null
	/** unprovenVerdict's answer, once the file finished (undefined: not read yet). */
	proofVerdict: "noise" | "not-speech" | "short" | null | undefined
	/**
	 * `speech` already heard every frame of the file (a proved file adopted `proofSpeech`): the
	 * trim and the writes push nothing more to it.
	 */
	speechFed: boolean
	/**
	 * classBySpeech reads the prior again only once `judged` reaches this
	 * (WIDEBAND_SPEECH_PRIOR_RETRY_FRAMES after a refusal; 0: never refused).
	 */
	speechPriorAt: number
	/** The start the segmenter planned (onset − preRoll, clamped): the head-cut reference. */
	planned: number
	/** Sample clock at open, before any missing head or trim shifts the first write. */
	readonly openedSample: number
	readonly openedMs: number
	/** References survive gate pruning. Omit timing if the part exceeds the activity bound. */
	spans: Map<string, TrackActivity> | null
	positions: InputPositions
	startSample: number
	endSample: number | null
	cut: AnalogCut
	/** The ring did not reach the planned start: the pre-roll or onset is missing. */
	headCut: boolean
	/**
	 * Static trimmed off the file's head before its first write (onset-trim.ts, trimHead), ms;
	 * null until that first write. `startSample` moved past it, so the file's first written
	 * sample is its start.
	 */
	headTrimmedMs: number | null
	/** Input samples the head trim moved `startSample` by (0: none): its opening start is startSample − this. */
	headTrimSamples: number
	/**
	 * Samples at the head of the queue `speech` already heard unfaded (trimHead): the writes skip
	 * them, so the meter hears the untrimmed audio once and in order.
	 */
	speechSkip: number
	/** An input gap was filled with silence in it (gapTo): its head is never trimmed (gap frame indexes). */
	inputGap: boolean
	ready: boolean
	failed: boolean
	readonly queue: PcmQueue
	/** Produced frames the voice gate and the CTCSS bank have not heard yet, oldest first. */
	readonly unjudged: Frames[]
	/** Frames produced for this file (written + queued). */
	frames: number
	/** Frames heard by the gate and the bank (from the file's start). */
	judged: number
	/** In-track frames the voice gate heard in this file. */
	heard: number
	writing: boolean
	finishing: boolean
	/** The operation's finish was asked for: its own receipt is its terminal decision. */
	finishAsked: boolean
	/** A push of it was rejected: its receipt's decision is `discarded:write-failed`. */
	pushFailed: boolean
	/** This file's terminal decision was noted (each file gets exactly one; endFile). */
	decided: boolean
	/** Order it began waiting in (Session.waiting): the store's freed operations go oldest first. */
	waitSeq: number
	/**
	 * It waits behind its own session's file (an operation or a file already waiting): a
	 * continuation of the recording, served before new store waiters (drainStoreWaiters).
	 */
	continuation: boolean
	/**
	 * When (the recorder's monotonic clock, ms) it first waited for a free store operation
	 * (storeWaiters); null before. Waiting longer than WIDEBAND_MAX_BUFFERED_MS, it is dropped
	 * (expireStoreWaiters). A wall-clock step never moves it.
	 */
	storeSince: number | null
}

interface Session {
	readonly privacy: RecordingPrivacy
	readonly id: string
	readonly sourceId: string
	readonly engine: WidebandEngineView
	readonly stream: number
	readonly epoch: number
	readonly fs: number
	readonly captureCentreHz: number
	readonly targetHz: number
	readonly tuningTrust: "commanded" | "relay"
	/**
	 * The trusted run it started in (`currentEpoch().trustedFromSample`); undefined: a view without
	 * runs. The file ends where the run ends or changes (drain), like at a retune.
	 */
	readonly trustedFrom: number | null | undefined
	readonly owner: string
	/** The owner's discovery; a shadow may start before it exists. */
	discoveryId: string | null
	/** Some snapshot of a joined observation was classed analog-fm, or its own audio (classByTone). */
	classed: boolean
	/**
	 * Classed by its own audio only (classByTone), no snapshot classed it analog-fm yet: a later
	 * definite other class (`nonAnalog`) still discards it, and no tone evidence is published.
	 */
	toneOnly: boolean
	/**
	 * Of `toneOnly`: classed by strong speech on a channel whose trials heard voice
	 * (classBySpeech), not by a tone; each file is checked again for strong speech over the whole
	 * file when it finishes (`discarded:not-speech`), and carries no tone class to a roll-over.
	 */
	speechOnly: boolean
	/**
	 * Admitted under a strong prior (recording-verdict.ts `tone-required`): only its own audio
	 * classes it (classByTone), a snapshot's analog-fm class counts only after that, and it is
	 * `digital` throughout.
	 */
	readonly toneRequired: boolean
	/** A join keyed up here under a strong prior: from its pre-roll, files need their own audio's class. */
	strongFrom: number
	/**
	 * The owner's latest snapshot has a spectral class other than analog FM (`spectralDigital`):
	 * the lowest slot priority, and a bounded time to be classed (WIDEBAND_DIGITAL_*_MS).
	 */
	digital: boolean
	/**
	 * Its owner's shadows expired unclassed in WIDEBAND_EXPIRED_STALE earlier visits: while
	 * unclassed it gives its slot to any waiting candidate (evict).
	 */
	stale: boolean
	/**
	 * Tone evidence of its finalized files (CTCSS Hz → when its file settled), published once the
	 * session ended and every file settled, only if no snapshot was unclean then (publishTones).
	 * One entry per standard tone: at most CTCSS_HZ.length.
	 */
	readonly pendingTones: Map<number, number>
	/** In-track frames heard over the session's files (voiced or not). */
	inTrack: number
	/** Snapshots of joined observations so far (its start, updates and closes). */
	snapshots: number
	/** Unclean ones among them. */
	flagged: number
	/** Of those, wide readings within WIDEBAND_KEPT_WIDE_OBW_HZ: outside any flag's share. */
	flaggedInChannel: number
	/**
	 * The session's first flag other than an in-channel wide reading came after it was classed and
	 * voiced.
	 */
	flagLate: boolean
	/**
	 * The unclean detail its decisions carry, with the counts above (null while every snapshot was
	 * clean): the first flag while the session is kept over it (lateFlagKept), the vetoing one
	 * otherwise. A kept session gives no tone evidence.
	 */
	unclean: ScannerRecorderFlagDetail | null
	/** Some file of this session sounded like voice. */
	qualified: boolean
	/** The strongest snapshot SNR (dB) of its joined observations (a voice proof's mirror check). */
	peakSnrDb: number
	/** The latest finite OBW (Hz) of its joined observations; null: none (the mirror tolerance). */
	obwHz: number | null
	/** The latest finite local SNR (dB) of its joined observations; null: none (a refused proof's log). */
	localSnrDb: number | null
	/** Some joined snapshot was flagged spur or IQ image (a voice proof is never asked). */
	artefactSeen: boolean
	/** Its discovery came from a voice proof (WidebandAnalogDeps.proveVoice): each file's begin checks it again. */
	voiceProved: boolean
	/** In-track frames the gate heard over the session's files. */
	heard: number
	/**
	 * Per-transmission voice check over the session's in-track audio once voiced (never
	 * latches). Before that, nothing can answer voice (recordingActive needs `qualified`), so
	 * only the file gate filters the audio, and its qualifying window sets `voiceAt`.
	 */
	readonly meter: VoiceOnAirMeter
	/**
	 * gateFrames' in-track mask, reused (grown to the longest judged chunk: at most
	 * MAX_SLICE_SAMPLES × 8000 / fs frames, 1024 at 1.024 Msps, 437 at 2.4 Msps).
	 */
	mask: Uint8Array
	/** Input sample past the last frame fed to `meter` (a later run that does not join resets it). */
	meterTo: number
	/** Input sample at the end of the last voiced meter window; null before any. */
	voiceAt: number | null
	/**
	 * Longest stretch between two voiced meter windows (input samples) since the last voice answer,
	 * so a quiet that ended between two answers still reads in the next one (VoiceOnAir.quietMs).
	 */
	quietGap: number
	/** Input sample past the newest frame the gate judged (in-track or not). */
	judgedTo: number
	/**
	 * The voiced transmission's name (recordingActive): the first voiced open track, kept while
	 * any overlapping track stays open (a track split or handoff is the same over), cleared once
	 * no track is open (the squelch closed: the next over gets a new name).
	 */
	voiceTx: string | null
	/**
	 * Start (input sample) of the latest track that opened while no track of the session was open
	 * (the squelch had closed and reopened, a turnaround: another transmission, joined by `hangMs`);
	 * null before any. A voice heard before it (`voiceAt` earlier) belongs to a transmission that has
	 * ended (RecordedSession.voiceEnded). A track split or handoff opens while another is open, so it
	 * never moves this, and neither does an administrative close (lastClose): a track opening
	 * within WIDEBAND_REOPEN_GAP_MS of that close's last sample (the tracker's max-duration rollover
	 * closes one track and opens the next at the same sample, with no RF silence between), or
	 * after a close the service cut (a retune, a stream change).
	 */
	reopenAt: number | null
	/**
	 * The close that left no track of the session open, if the latest: its last input sample,
	 * whether the service cut it (`cut` not null) rather than ending it on the air (a squelch
	 * close or a max-duration rollover, which the service both reports with `cut` null), the
	 * closed track's start and the voiced name it ended with. A rollover's successor carries the
	 * last two on (noteActivity): it is the same transmission. Null while a track is open or before
	 * any close.
	 */
	lastClose: {
		readonly at: number
		readonly cut: boolean
		readonly start: number
		readonly voiceTx: string | null
	} | null
	/**
	 * The store admitted a file operation of this session (its `ready` resolved): only then is the
	 * session the frequency's verified voice history (recordedHz). Sticky for the session.
	 */
	admitted: boolean
	readonly observations: Set<string>
	/** Track spans per observation (open: still active), the voice gate's input window. */
	readonly activity: Map<string, TrackActivity>
	/** A span was evicted before the gate finished with it. Continuations may lack it. */
	activityOverflow?: boolean
	readonly seg: TransmissionSegmenter
	chain: WidebandNfmChain
	chainEnd: number | null
	readonly onset: number
	/**
	 * Input sample where the session's audio may start (the owner's onset less the pre-roll): a
	 * discovery decode at or after it (its wall time, decodeVeto) is of this session's air time.
	 */
	readonly vetoFrom: number
	/**
	 * Observations other than the owner that joined it (another transmission on the channel: a
	 * turnaround in the hang), with their track's start sample, kept after they close so a late
	 * decode of one still names it (decodeVeto); at most WIDEBAND_JOINS_KEPT, oldest dropped.
	 */
	readonly joins: Map<string, number>
	/**
	 * Joined observations (never the owner) with voice evidence: a snapshot classed them analog-fm,
	 * or the session's own audio did (classByTone) while they were on the air; each with the newest
	 * sample its track was reported on. Another transmission's voice in this session, which an own
	 * veto (ownVeto) never discards with the owner's part. At most WIDEBAND_JOINS_KEPT, the
	 * channel's own oldest dropped first (capJoinedVoice).
	 */
	readonly joinedVoice: Map<string, number>
	/**
	 * An own veto kept the session going (ownVeto `keep`, or a split at a voice that already
	 * closed): every later file finish asks ownVeto again (completeFinish), so only the files it
	 * keeps are written, whatever proved the veto (a snapshot's class is not asked again).
	 */
	vetoed: boolean
	/**
	 * The owner's track closed: its last sample (closed spans leave `activity` once judged);
	 * null while it is open.
	 */
	ownerClosedAt: number | null
	/**
	 * The end its channel remembers when it is disposed (recentEnds, the next session's pre-roll
	 * floor), clamped to [from, to]; null: the segmenter's previous end as is. Set by a split at a
	 * joined voice (splitAtVoice): the restarted voice's file starts past the owner's part only.
	 */
	endWithin: { readonly from: number; readonly to: number } | null
	/** Newest sample a joined track was reported on. */
	lastActive: number
	readonly groupDelay: number
	/** Next input sample to demodulate. */
	next: number
	/**
	 * Backlog (live edge − next, samples) past which a turn ignores WIDEBAND_TURN_BUDGET_MS:
	 * ring − WIDEBAND_RING_MARGIN_MS (at most half the ring).
	 */
	readonly maxBacklog: number
	/** Ring − maxBacklog (samples): the most IQ one catch-up grant demodulates. */
	readonly margin: number
	/** No sample at or past this is read (an epoch change). */
	limit: number
	/**
	 * A retune pending on its epoch's stream moves the tuner at this sample
	 * (`pendingRetuneSample`): nothing at or past it is read until the epoch starts (the file then
	 * ends here) or the retune is no longer pending; null: none.
	 */
	retuneAt: number | null
	/**
	 * Where a retune-ended file's park window (WIDEBAND_PARK_MS) counts from: the new epoch's
	 * start sample (its settled start, not the command position `limit` may end at), the stream
	 * position a held retune was capped at (the hold cap in drain), or `limit` for a trusted-run
	 * end. Infinity until the session's input ends.
	 */
	parkFrom: number
	/** Cut reason of the next non-quiet end (retune, stream change); null = completed. */
	endCut: AnalogCut | null
	file: FileState | null
	/** Files waiting, oldest first, for this session's previous operation to settle. */
	readonly waiting: FileState[]
	/** Every file of this session whose operation has not settled (or not begun) yet. */
	readonly files: Set<FileState>
	/** Operations of this session not settled yet. */
	ops: number
	/** A later onset fixed this end. Even a delayed report can no longer join. */
	sealedAt?: number
	hasSuccessor?: boolean
	/** A roll-over waiting for the current file to finish. */
	pendingStart: number | null
	pendingEnd?: SegmentEvent
	generation: number
	untap: () => void
	releaseCores: () => void
	scheduled: boolean
	done: boolean
	/** Retune-ended and waiting for its close: the stream sample past which it is discarded. */
	parkedUntil: number | null
}

/** What a snapshot says about an observation's class. */
interface ClassInfo {
	readonly analogFm: boolean
	readonly nonAnalog?: boolean | undefined
	readonly spectralDigital?: boolean | undefined
	readonly digitalClass?: boolean | undefined
	readonly discoveryId: string | null
}

type Usable = "commanded" | "relay"

/** One restart of a channel (channelRestarts, joinRestarts). */
interface RestartEntry {
	readonly sourceId: string
	readonly stream: number
	readonly fs: number
	readonly hz: number
	readonly atSample: number
}

function usableTrust(trust: TuningTrust): trust is Usable {
	return trust === "commanded" || trust === "relay"
}

/** A session that ends never classed: a tone-required one is not analog voice. */
function unclassedCode(s: Session): ScannerRecorderDecision {
	return s.toneRequired ? "discarded:known-non-voice" : "discarded:unclassed"
}

/** A track a recording may use: narrow, in the usable span, no image or spur, trusted tuning. */
function cleanTrack(track: TrackSnapshot): boolean {
	return uncleanFlag(track) === null
}

/** What counting one more snapshot does to a session (countSnapshot); snapshotBar commits it. */
interface SnapshotCount {
	readonly snapshots: number
	readonly flagged: number
	readonly flaggedInChannel: number
	readonly flagLate: boolean
	/** The snapshot's unclean flag when `barred` is refused:unclean, else null (nothing counted). */
	readonly flag: ScannerRecorderFlag | null
	/** What bars the session with this snapshot counted; null when it keeps recording. */
	readonly bar: ScannerRecorderDecision | null
}

/**
 * The session's counts with one more snapshot of it (`barred` as barredSnapshot says), and what
 * then bars it: `barred` as given, or null when the only bar is an unclean track the session keeps
 * recording over (an in-channel wide reading at any time, WIDEBAND_KEPT_WIDE_OBW_HZ, or a late
 * flag, lateFlagKept). Reads only: snapshotBar commits it, keepsOverArtefact asks it ahead.
 */
function countSnapshot(
	s: Session,
	track: TrackSnapshot,
	barred: ScannerRecorderDecision | null,
): SnapshotCount {
	const snapshots = s.snapshots + 1
	const flag = barred === "refused:unclean" ? uncleanFlag(track) : null
	if (flag === null)
		return {
			snapshots,
			flagged: s.flagged,
			flaggedInChannel: s.flaggedInChannel,
			flagLate: s.flagLate,
			flag: null,
			bar: barred,
		}
	// Before the voice verdict too: a neighbouring line can widen a voice's reading from its start.
	const inChannel = inChannelWide(track)
	const flagLate =
		!inChannel && s.flagged === s.flaggedInChannel
			? s.classed && s.qualified
			: s.flagLate
	const flagged = s.flagged + 1
	const flaggedInChannel = s.flaggedInChannel + (inChannel ? 1 : 0)
	const kept =
		inChannel ||
		lateFlagKept(flag, flagLate, flagged - flaggedInChannel, snapshots)
	return {
		snapshots,
		flagged,
		flaggedInChannel,
		flagLate,
		flag,
		bar: kept ? null : barred,
	}
}

/** A file overlaps [from, until] (an open file reaches +∞). */
function fileOverlaps(file: FileState, from: number, until: number): boolean {
	return (
		file.startSample <= until &&
		(file.endSample ?? Number.POSITIVE_INFINITY) > from
	)
}

function classVetoes(s: Session, info: ClassInfo): boolean {
	return !info.analogFm && (!s.classed || s.toneOnly) && info.nonAnalog === true
}

/** A RecordedSession answer whose voiced transmission ended (RecordedSession.voiceEnded). */
function voiceEnded(a: RecordingActivity): boolean {
	return typeof a === "object" && "recording" in a && a.voiceEnded === true
}

/**
 * Whether any joined track of `s` is open, and the voiced one (voiceOnAir): the open span the
 * last voiced meter window lies in, judged at most WIDEBAND_VOICE_ON_AIR_MS ago; of several, the
 * one that started first. Null: voice is not on air. Reads only.
 */
function voicedSpan(s: Session): { open: boolean; voiced: string | null } {
	let open = false
	let voiced: string | null = null
	let voicedStart = Infinity
	const at = s.voiceAt
	const window = (WIDEBAND_VOICE_ON_AIR_MS * s.fs) / 1000
	for (const [id, a] of s.activity) {
		if (!a.open) continue
		open = true
		if (
			at !== null &&
			at >= a.start &&
			s.judgedTo - at <= window &&
			a.start < voicedStart
		) {
			voiced = id
			voicedStart = a.start
		}
	}
	return { open, voiced }
}

/**
 * An unclassed shadow that keeps others out for nothing (evict): stale (WIDEBAND_EXPIRED_STALE),
 * or a spectrally digital one whose current file can no longer pass the tone test, so
 * classByTone cannot class it in this file (a snapshot still could; the shadow yields only to a
 * waiting candidate). Reads only.
 */
/**
 * A store waiter whose waiting file is a continuation (its session's operation settled with it
 * waiting): served before new waiters (drainStoreWaiters).
 */
function isContinuation(s: Session): boolean {
	return s.waiting[0]?.continuation === true
}

/** Within one eviction tier, break simultaneous shadow starts by voice, then peak SNR. */
function shadowVictim(first: Session | undefined, next: Session): Session {
	if (!first) return next
	if (first.classed || next.classed || first.onset !== next.onset) return first
	if (
		first.engine !== next.engine ||
		first.stream !== next.stream ||
		first.epoch !== next.epoch
	)
		return first
	if (first.qualified !== next.qualified) return first.qualified ? next : first
	return next.peakSnrDb < first.peakSnrDb ? next : first
}

function hopeless(s: Session): boolean {
	if (s.classed) return false
	if (s.stale) return true
	const evidence = s.file?.toneClass ?? null
	return s.digital && evidence !== null && !evidence.toneCanHold()
}

/** Which snapshot of `s` an update of `observationId` is (ScannerRecorderFlagSource). */
function raisedBy(
	s: Session,
	observationId: string,
): ScannerRecorderFlagSource {
	return observationId === s.owner ? "snapshot" : "joined"
}

const NO_JOINS: ReadonlySet<string> = new Set()

export class WidebandAnalogRecorder {
	private readonly log: Logger
	private readonly sessions = new Map<string, Session>()
	/** Retune-ended sessions whose voiced shadow files wait for the close (oldest first). */
	private readonly parked = new Map<string, Session>()
	/** observationId → session id. */
	private readonly byObservation = new Map<string, string>()
	/**
	 * Exact bindings (one per file: same channel id, distinct generation), each live until its
	 * own operation settles, so a finishing file keeps its binding while its continuation runs.
	 */
	private readonly bindings = new Set<string>()
	private readonly settling = new Map<Promise<unknown>, Session>()
	/** Operations not settled yet per source (a finishing file still holds an analog slot). */
	private readonly unsettled = new Map<string, number>()
	/**
	 * The calm reading's room spent so far (widebandRecordingLimit spentCores): the reading's
	 * name and the room cores given to recordings started above the floor, on any source, since
	 * it was first read. A new reading starts it again.
	 */
	private roomLedger: { key: string; spentCores: number } | null = null
	/**
	 * Sessions holding no operation whose voiced file waits (in its `waiting`) because every
	 * operation the store allows over all sources is held (storeFull): a shadow classed after it
	 * was admitted beside a full store. Its audio stays buffered (WIDEBAND_MAX_BUFFERED_FRAMES)
	 * and its operation begins once one ends (drainStoreWaiters) instead of the store refusing it
	 * (refused:store) and its opening audio being lost. A session whose own operation settled with
	 * a roll-over waiting joins them as a continuation: freed
	 * operations go to continuations first (a recording is kept whole), then to the new waiter
	 * that waited longest. The session may have ended (its file finished while waiting): it is
	 * kept here only. At most MAX_STORE_WAITERS new waiters plus at most
	 * MAX_ACTIVE_ANALOG_OPERATIONS continuations (see MAX_STORE_WAITERS for the bound), each
	 * waiting file at most WIDEBAND_MAX_BUFFERED_MS.
	 */
	private readonly storeWaiters = new Set<Session>()
	/** Orders the files that wait (FileState.waitSeq). */
	private waitSeq = 0
	private readonly privacy = new WeakMap<
		WidebandEngineView,
		RecordingPrivacy[]
	>()
	private readonly checking = new Map<
		FileState,
		{
			s: Session
			until: number
			deadline: number
			cancel: () => void
		}
	>()
	private readonly refused = new Set<string>()
	/** Decode- or channel-tier-backed digital classes seen per live discovery (bounded). */
	private readonly digitalSeen = new DigitalClassLedger()
	/** Provisional files (finishOrHold), oldest first, with their session and grace cancel. */
	private readonly held = new Map<
		FileState,
		{ s: Session; cancel: () => void }
	>()
	/**
	 * Observations a classed, voiced recording keeps over a late spur or IQ-image flag
	 * (keepsOverArtefact), until a veto or refusal of their session revokes it (revokeWaivers) or
	 * they close (bounded by MAX_REMEMBERED, the oldest evicted), each with its class provenance:
	 * true while its session is classed by its own audio only (`toneOnly`), so a definite other
	 * class (classVetoes) still ends the waiver once the session itself is gone. A snapshot that
	 * classes the session analog-fm clears it (classedBySnapshot): the session was classed for
	 * real, and a later digital verdict no longer revokes what it recorded. One structure, so a
	 * waiver and its provenance are evicted together.
	 */
	private readonly waived = new Map<string, boolean>()
	/**
	 * Observations whose spectrally digital shadow expired (WIDEBAND_DIGITAL_CLASS_MS), with the
	 * visit (stream and epoch) it expired in: no other shadow starts for them in that visit
	 * (bounded by MAX_REMEMBERED); an analog-fm snapshot still may, and so may a snapshot of a
	 * later visit (a sweep back on the channel: the next over may be heard better).
	 */
	private readonly digitalExpired = new Map<
		string,
		{ visit: string; unclassed: number }
	>()
	/**
	 * Sessions whose slot is freeing while a file of theirs is still being finished: a yielded
	 * tone-only one (yieldToneOnly; leaves when its last store operation settles) or one whose
	 * held file was released (release; leaves when that file settles).
	 */
	private readonly yielding = new Set<Session>()
	/**
	 * Observations of a yielded tone-only session → the candidate it yielded to and the stream
	 * sample its reservation ends at (WIDEBAND_YIELD_RESERVE_MS; bounded by MAX_REMEMBERED).
	 */
	private readonly yieldedTo = new Map<
		string,
		{ sourceId: string; candidate: string; until: number }
	>()
	/**
	 * Voiced transmissions whose session gave its slot up (evict) while their track is still open,
	 * by name (VoiceOnAir.voice) → the window they are on air in and their open observations
	 * (noteUnrecorded): recordingActive lists each as "unrecorded" (Transmissions) until the last
	 * of those observations closes, so an eviction is never read as the transmission's end.
	 * Bounded by MAX_REMEMBERED (the oldest dropped).
	 */
	private readonly unrecorded = new Map<
		string,
		{ sourceId: string; stream: number; epoch: number; open: Set<string> }
	>()
	/** Observations whose store admission failed once: the next failure refuses them. */
	private readonly retried = new Set<string>()
	/** Sessions each observation started again (retarget, wideRestart), oldest first. */
	private readonly retargeted = new Map<string, number>()
	/**
	 * Restarts per channel, oldest first: where (the ended session's centre) and when (the
	 * snapshot's last sample, on its source's stream at its rate), pruned past
	 * WIDEBAND_RESTART_WINDOW_MS and at MAX_REMEMBERED.
	 */
	private readonly channelRestarts: RestartEntry[] = []
	/**
	 * Restarts of an owner at a decoded join (endAtJoin) per channel, as channelRestarts; their
	 * own budget, WIDEBAND_MAX_JOIN_RESTARTS in WIDEBAND_RESTART_WINDOW_MS, never cleared by a
	 * voice (the owner is the voice).
	 */
	private readonly joinRestarts: RestartEntry[] = []
	private readonly recentEnds: {
		sourceId: string
		engineId: string
		stream: number
		epoch: number
		hz: number
		end: number
	}[] = []
	private readonly schedule: (run: () => void) => void
	private readonly clock: () => number
	/** Sessions woken for the next turn, in wake order: one scheduled turn drains them all. */
	private readonly pending = new Set<Session>()
	private turnScheduled = false
	/** One deadline for all synchronous shadow closes until the next turn. */
	private closeDeadline = Infinity
	/** The sessions the running turn drains (null between turns). */
	private turnDue: readonly Session[] | null = null
	/** The running turn's one catch-up grant (WIDEBAND_RING_MARGIN_MS); null until asked. */
	private grant: { session: Session; left: number } | null = null
	private stopped = false
	private warnedAt = Number.NEGATIVE_INFINITY
	/** noteStoreRefusal: when each refusal code and class was last logged (at most STORE_REFUSAL_CODES). */
	private readonly storeRefusedAt = new Map<string, number>()
	private readonly decisions: RecorderDecisions
	/** Ended discovered sessions per source (WIDEBAND_RECENT_VOICE_MS): a voice proof's mirror and intermod checks. */
	private readonly recentVoices = new Map<string, RecentVoice[]>()
	private readonly proofCounts: VoiceProofCounts = {
		voiceProofCreated: 0,
		voiceProofBound: 0,
		voiceProofRefused: {},
	}
	/** Recent track spans per source and epoch (copy detection's intermod parents). */
	private readonly spans = new TrackSpans()
	/**
	 * The engine each source's spans were heard from. A recreated engine restarts its epochs at
	 * 1 and its sample clock near 0, so an equal epoch number cannot tell it apart: the spans of
	 * the old engine are forgotten when the instance changes.
	 */
	private readonly spansEngine = new Map<string, object>()

	constructor(private readonly deps: WidebandAnalogDeps) {
		this.log = createComponentLogger(deps.logger, "WidebandAnalogRecorder")
		this.decisions = new RecorderDecisions(
			this.log,
			() => deps.now(),
			deps.txRefusal === undefined
				? undefined
				: (observationId, code) => deps.txRefusal?.(observationId, code),
		)
		this.schedule = deps.schedule ?? (run => void setImmediate(run))
		this.clock = deps.clock ?? (() => performance.now())
	}

	/**
	 * Slots this recorder holds on `sourceId`: its unsettled operations (a finishing file still
	 * counts against the store's per-source limit) plus every live session holding none (a shadow
	 * or a session not admitted yet still demodulates).
	 */
	activeOn(sourceId: string): number {
		let n = this.unsettled.get(sourceId) ?? 0
		for (const s of this.sessions.values())
			if (s.sourceId === sourceId && !s.done && s.ops === 0) n++
		return n
	}

	/**
	 * The recording limit on `sourceId` at `rateHz` now (widebandRecordingLimit): 2 to 6, above
	 * 2 only under a calm reading with room for more, the floor of 2 under CPU pressure or
	 * without a usable reading. A throwing reader counts as none.
	 */
	limitOn(sourceId: string, rateHz: number): WidebandRecordingLimit {
		return this.limitWith(sourceId, rateHz).bound
	}

	/**
	 * limitOn with the calm reading's name (null under any other reading): the room the reading
	 * leaves is shared by every source and spent once (roomLedger).
	 */
	private limitWith(
		sourceId: string,
		rateHz: number,
	): { bound: WidebandRecordingLimit; calmKey: string | null } {
		let cpu: RecordingCpuReading | null = null
		try {
			cpu = this.deps.recordingCpu?.() ?? null
		} catch {
			cpu = null
		}
		let calmKey: string | null = null
		if (cpu !== null && typeof cpu === "object" && cpu.label === "calm") {
			try {
				calmKey = recordingCpuKey(cpu)
			} catch {
				calmKey = null
			}
		}
		if (calmKey !== null && this.roomLedger?.key !== calmKey)
			this.roomLedger = { key: calmKey, spentCores: 0 }
		const bound = widebandRecordingLimit(
			rateHz,
			this.deps.settings().cpuBudgetCores,
			cpu,
			this.activeOn(sourceId),
			calmKey === null ? 0 : (this.roomLedger?.spentCores ?? 0),
		)
		return { bound, calmKey }
	}

	/**
	 * Analog operations held over all sources, for the store's MAX_ACTIVE_ANALOG_OPERATIONS:
	 * the store's count (analogActive) or this recorder's unsettled ones, whichever is larger,
	 * plus this recorder's classed sessions holding none yet (each takes one once its audio
	 * sounds like voice). Shadows are not counted: an unclassed signal on one source never keeps
	 * a voice out on another. A shadow classed while the store is full does not take an
	 * operation the store would refuse: its file waits for one to end (storeWaiters).
	 */
	private analogHeld(): number {
		let own = 0
		for (const n of this.unsettled.values()) own += n
		let store = 0
		try {
			const n = this.deps.analogActive?.()
			if (typeof n === "number" && Number.isFinite(n)) store = n
		} catch {
			store = 0
		}
		let pending = 0
		for (const s of this.sessions.values())
			if (!s.done && s.ops === 0 && s.classed) pending++
		// An ended session whose file still waits for the store takes one too (the live ones are
		// counted above): a new voice never starts ahead of the files already waiting.
		for (const s of this.storeWaiters)
			if (s.done && s.ops === 0 && s.waiting.length > 0) pending++
		return Math.max(own, store) + pending
	}

	/**
	 * The store holds every operation it allows over all sources (MAX_ACTIVE_ANALOG_OPERATIONS):
	 * its count (analogActive) or this recorder's unsettled ones, whichever is larger; with
	 * `sourceId`, also every one it allows this recorder on that source
	 * (MAX_ACTIVE_ANALOG_PER_SOURCE, 6): the store's count there (analogActiveOn, the channel
	 * tier's operations included) or this recorder's own, whichever is larger. Never during
	 * stop(): a waiting file then begins as before (the store judges it).
	 */
	private storeFull(sourceId?: string): boolean {
		if (this.stopped) return false
		let own = 0
		for (const n of this.unsettled.values()) own += n
		if (
			Math.max(
				own,
				this.storeCount(() => this.deps.analogActive?.()),
			) >= MAX_ACTIVE_ANALOG_OPERATIONS
		)
			return true
		if (sourceId === undefined) return false
		const mine = this.unsettled.get(sourceId) ?? 0
		const there = this.storeCount(() => this.deps.analogActiveOn?.(sourceId))
		return Math.max(mine, there) >= MAX_ACTIVE_ANALOG_PER_SOURCE
	}

	/** A store count from `read`: 0 when absent, not finite or throwing. */
	private storeCount(read: () => number | undefined): number {
		try {
			const n = read()
			return typeof n === "number" && Number.isFinite(n) ? n : 0
		} catch {
			return 0
		}
	}

	/**
	 * New store waiters (not continuations) with a file still waiting and no operation, for
	 * MAX_STORE_WAITERS (stale entries leave).
	 */
	private storeWaiting(): number {
		let n = 0
		for (const s of [...this.storeWaiters])
			if (s.ops > 0 || s.waiting.length === 0) this.storeWaiters.delete(s)
			else if (!isContinuation(s)) n++
		return n
	}

	/**
	 * A new file of a session holding no operation must wait (not begin): the store is full on
	 * its source, or this recorder's operations plus its waiting continuations already take every
	 * operation the store allows (each continuation keeps the operation its session gave up).
	 */
	private newMustWait(sourceId: string): boolean {
		if (this.storeFull(sourceId)) return true
		if (this.stopped) return false
		let n = 0
		for (const k of this.unsettled.values()) n += k
		for (const s of this.storeWaiters) if (s.ops === 0 && isContinuation(s)) n++
		return n >= MAX_ACTIVE_ANALOG_OPERATIONS
	}

	/** `s` waits for a free store operation from now (its files' storeSince, once). */
	private addStoreWaiter(s: Session): void {
		const now = this.clock()
		for (const f of s.waiting) f.storeSince ??= now
		this.storeWaiters.add(s)
	}

	/**
	 * Begins the store waiters' operations while the store has room: continuations first (a
	 * session's own next file behind its settled operation, so a kept recording goes on whole),
	 * then the new waiters, oldest waiting file first (FileState.waitSeq), each on its source only
	 * while that source has room too; one at a time per session (its own settle begins its next
	 * file). Then every file still waiting longer than WIDEBAND_MAX_BUFFERED_MS is dropped
	 * (expireStoreWaiters). Run on every snapshot (track, closed) and every operation's end.
	 */
	private drainStoreWaiters(): void {
		if (this.storeWaiters.size === 0) return
		this.storeWaiting()
		const order = [...this.storeWaiters].sort(
			(a, b) =>
				Number(isContinuation(b)) - Number(isContinuation(a)) ||
				(a.waiting[0]?.waitSeq ?? 0) - (b.waiting[0]?.waitSeq ?? 0),
		)
		for (const s of order) {
			if (this.storeFull()) break
			const room = isContinuation(s)
				? () => !this.storeFull(s.sourceId)
				: () => !this.newMustWait(s.sourceId)
			while (s.ops === 0 && s.waiting.length > 0 && room())
				this.beginOp(s, s.waiting.shift()!)
			if (s.ops > 0 || s.waiting.length === 0) this.storeWaiters.delete(s)
		}
		this.expireStoreWaiters()
	}

	/**
	 * Drops every file that waited for the store longer than WIDEBAND_MAX_BUFFERED_MS
	 * (`discarded:store-backlog`, noted once; its buffered audio goes with it); a live session
	 * whose current file it is ends too. Never during stop() (every waiter begins).
	 */
	private expireStoreWaiters(): void {
		if (this.stopped || this.storeWaiters.size === 0) return
		const now = this.clock()
		for (const s of [...this.storeWaiters]) {
			for (const f of [...s.waiting])
				if (
					f.storeSince !== null &&
					now - f.storeSince > WIDEBAND_MAX_BUFFERED_MS
				)
					this.dropWaiting(s, f)
			if (s.ops > 0 || s.waiting.length === 0) this.storeWaiters.delete(s)
		}
	}

	/** A waiting file the store will not take in time: dropped, its decision noted once. */
	private dropWaiting(s: Session, file: FileState): void {
		const at = s.waiting.indexOf(file)
		if (at >= 0) s.waiting.splice(at, 1)
		file.failed = true
		s.files.delete(file)
		file.unjudged.length = 0
		this.fileLost(s)
		this.endFile(s, file, "discarded:store-backlog")
		if (s.file === file && !s.done) this.refuse(s, "discarded:store-backlog")
	}

	owns(observationId: string): boolean {
		return this.byObservation.has(observationId)
	}

	/**
	 * Whether this recorder keeps `observationId`'s recording over `track`'s spur or IQ-image flag,
	 * asked before the snapshot reaches track() or closed() with what that call will be given
	 * (`info`), so the answer is the recorder's own for this snapshot after all its checks: a
	 * classed, voiced session holds the observation, the flag is the snapshot's only unclean one
	 * apart from a wide reading (uncleanFlag: never an edge or truncated track), no other veto
	 * applies (encrypted, record.analog lost, a verified other class on a session classed by its own
	 * audio: barredSnapshot, classVetoes), and snapshotBar keeps the session with this snapshot
	 * counted (countSnapshot: first raised after the class and the voice, on under half of its
	 * snapshots). Reads the session only; a true answer is remembered as the observation's waiver.
	 * The service then keeps the observation on its discovery (DiscoveryStore ingest
	 * `artefactWaived`), so the file still has its association when it settles.
	 *
	 * The waiver lasts while the recorder keeps the recording: any veto or refusal of the session
	 * (this answer false, a cancel, a failed file or receipt: revokeWaivers) ends it, so the next
	 * ingest retracts the observation. Once its session ended with its file finishing or finalized
	 * (no session holds the observation any more), the waiver stands for the rest of the track's
	 * spur or image snapshots that no other veto bars: the recording exists and no session counts
	 * its snapshots, so a later majority of flags no longer retracts it.
	 */
	keepsOverArtefact(
		observationId: string,
		track: TrackSnapshot,
		info: WidebandArtefactInfo,
	): boolean {
		const flag = uncleanFlag(track)
		if (flag !== "spur" && flag !== "iq-image") return false
		const barred = barredSnapshot(info.encrypted, info.recordAllowed, false)
		if (barred !== "refused:unclean") return this.revoke(observationId)
		const id = this.byObservation.get(observationId)
		const s = id === undefined ? undefined : this.sessions.get(id)
		if (!s || s.done) {
			const toneOnly = this.waived.get(observationId)
			if (toneOnly === undefined) return false
			// The session is gone, its class provenance is not: a verified other class still vetoes
			// a recording classed by its own audio only.
			if (toneOnly && !info.analogFm && info.nonAnalog === true)
				return this.revoke(observationId)
			return true
		}
		// The session's next call would refuse it (a flag before the class and the voice is never
		// late, countSnapshot): the artefact verdict.
		if (
			!s.classed ||
			!s.qualified ||
			countSnapshot(s, track, barred).bar !== null ||
			(classVetoes(s, { ...info, discoveryId: null }) &&
				(observationId !== s.owner || this.ownVetoWouldEnd(s))) ||
			((s.vetoed ||
				this.ownerVeto(
					s,
					observationId === s.owner
						? { ...info, discoveryId: null }
						: undefined,
				) === "own") &&
				this.ownVetoWouldEnd(s))
		)
			return this.revoke(observationId)
		rememberWaiver(this.waived, observationId, s.toneOnly)
		return true
	}

	/** Ends `observationId`'s waiver (keepsOverArtefact); false, the answer it then gives. */
	private revoke(observationId: string): false {
		this.waived.delete(observationId)
		return false
	}

	/**
	 * A snapshot classed `s` analog-fm after a class by its own audio only (`toneOnly` cleared): its
	 * waivers' provenance follows, so a later digital verdict cannot revoke them once `s` is gone.
	 */
	private classedBySnapshot(s: Session, observationId: string): void {
		for (const id of [observationId, ...s.observations])
			if (this.waived.get(id) === true) this.waived.set(id, false)
	}

	/** A veto, refusal or failed file of `s`: none of its observations keeps a waiver. */
	private revokeWaivers(s: Session): void {
		for (const id of s.observations) this.waived.delete(id)
	}

	/**
	 * A file of `s` will not be kept (failed, aborted, never admitted): its waivers end unless a
	 * later file of the live session still records (that one keeps the observation's association).
	 */
	private fileLost(s: Session): void {
		if (s.done || s.file === null) this.revokeWaivers(s)
	}

	/**
	 * The sweep-hold hook, per transmission: for a session on this source, stream and epoch that is
	 * classed analog-fm and has been voiced (`qualified`, sticky for its files), voice (`{ voice }`,
	 * named by that track's observation id: the same over keeps its name, the next over after a
	 * turnaround opens another track) while voice is on air in a track still open: the last voiced
	 * meter window lies inside an open track's span and the newest judged audio is at most
	 * WIDEBAND_VOICE_ON_AIR_MS past it (the scheduler may keep the hop up to `hold.maxHoldMs` while
	 * the name stays the same, RecordingActivity); a recording that is not voice while a track is
	 * open with no voice that recent (a carrier or a repeater hang after the voice, a stuck carrier:
	 * kept within L only), as true, or as a RecordedSession when it says more: `voiceEnded` when that
	 * voice lies before the squelch last closed and reopened (Session.reopenAt: the voiced
	 * transmission ended, the open track is another one; the sweep owes its coarse sweep and is not
	 * kept), with the session's `targetHz` so the scheduler ends only a hold of that frequency's
	 * track (RecordedSession.targetHz); false once no joined track is open (the over's squelch closed: the recorder's `hangMs`
	 * still joins the next over into the same file, the sweep does not wait for it). Either answer
	 * names the session's frequency as `recordedHz` (its verified voice history) only once the store
	 * admitted a file operation of the session (Session.admitted): a voiced session that was never
	 * admitted (no association, a refused store) records nothing and grants no history.
	 * "judging" while a classed session with an open track has not been voiced and has heard under
	 * WIDEBAND_EVICT_MIN_HEARD_FRAMES (WIDEBAND_VOICE_JUDGE_MS from its first audio): its answer is
	 * still to come, whichever way it goes. A shadow or one of another stream or an older epoch (the
	 * previous hop's window) answers false, so an unclassed shadow on a carrier costs a visit nothing.
	 * Every voice answer carries its session's frequency (VoiceOnAir.targetHz), so the scheduler
	 * names the held track's transmission by frequency, not by this order.
	 * Of several classed, voiced sessions in the window (two channels), the first voiced one answers
	 * (a session opened earlier first), and an object answer then also carries every voiced
	 * transmission still on air in the window, by name (VoiceOnAir.transmissions): the scheduler
	 * judges the transmission it heard by its own state, never by another channel's (a neighbour's
	 * voice is no end of it). A `true` answer then becomes `{ recording: true }` to carry them.
	 * A voiced transmission whose session gave its slot up while its track is still open (evict,
	 * noteUnrecorded) is listed too, as "unrecorded", until that track closes, whatever else the
	 * window holds: an eviction is no end of the transmission. With no answer of a session to carry
	 * the list (false, "judging"), the answer is `{ recording: true, bare, transmissions }`, `bare`
	 * being that answer, which is what it reads as for any transmission not listed.
	 */
	recordingActive(
		sourceId: string,
		at: { readonly stream: number; readonly epoch: number },
	): RecordingActivity {
		let answer: RecordingActivity = false
		let voice: VoiceOnAir | null = null
		let sessions = 0
		const transmissions: Record<string, VoiceOnAir | "quiet" | "unrecorded"> =
			{}
		for (const s of this.sessions.values()) {
			if (
				s.done ||
				s.sourceId !== sourceId ||
				s.stream !== at.stream ||
				s.epoch !== at.epoch ||
				!s.classed
			)
				continue
			if (!s.qualified) {
				if (s.heard < WIDEBAND_EVICT_MIN_HEARD_FRAMES && voicedSpan(s).open)
					answer = "judging"
				continue
			}
			// Every session is judged on every ask (its name and its quiet since the last answer),
			// not only until the first voiced one: each one's state is reported.
			sessions++
			const v = this.voiceOnAir(s)
			if (typeof v === "object" && "voice" in v) {
				transmissions[v.voice] = v
				voice ??= v
				continue
			}
			// Voiced earlier in the transmission still open (a pause, a carrier after the voice).
			if (s.voiceTx !== null && v !== false && !voiceEnded(v))
				transmissions[s.voiceTx] = "quiet"
			// A recording still running (true, or one not past its voice) outranks one whose voiced
			// transmission ended (voiceEnded): the window still records a transmission.
			if (
				answer === false ||
				(voiceEnded(answer) && v !== false && !voiceEnded(v))
			)
				answer = v
		}
		// Evicted while on air (Session evict, noteUnrecorded): listed, no session records it.
		let unrecorded = 0
		for (const [name, u] of this.unrecorded) {
			if (
				u.sourceId !== sourceId ||
				u.stream !== at.stream ||
				u.epoch !== at.epoch ||
				Object.hasOwn(transmissions, name)
			)
				continue
			transmissions[name] = "unrecorded"
			unrecorded++
		}
		const first = voice ?? answer
		// Nothing records the window: the list, and what the window answers otherwise (`bare`).
		if (unrecorded > 0 && (typeof first === "string" || first === false))
			return { recording: true, bare: first, transmissions }
		// One session: its own answer says it all.
		if (
			(sessions < 2 && unrecorded === 0) ||
			typeof first === "string" ||
			first === false
		)
			return first
		return first === true
			? { recording: true, transmissions }
			: { ...first, transmissions }
	}

	/**
	 * recordingActive for one classed, voiced session (see there). The voiced track is the open
	 * span the last voiced window lies in; of several (overlapping spans of one channel, e.g. a
	 * track split), the one that started first, so the name changes only once that span closes.
	 */
	private voiceOnAir(s: Session): RecordingActivity {
		const { open, voiced } = voicedSpan(s)
		if (!open) s.voiceTx = null
		// Classed and voiced (`qualified`) with a file the store admitted (`admitted`): the
		// frequency's verified voice history for the sweep, voice on air now or not
		// (RecordedSession, VoiceOnAir.recordedHz). Voiced but never admitted (no association, a
		// refused store): no history, the answer alone.
		const history = s.admitted ? { recordedHz: s.targetHz } : {}
		if (voiced === null) {
			if (!open) return false
			// The voice lies before the squelch last reopened: its transmission ended and the open
			// track is another one, not voiced yet (RecordedSession.voiceEnded).
			const ended =
				s.voiceAt !== null && s.reopenAt !== null && s.voiceAt < s.reopenAt
			if (!ended && !s.admitted) return true
			return {
				recording: true,
				...history,
				// The session's frequency names whose transmission ended (RecordedSession.targetHz):
				// a neighbour's turnaround is no end of a hold on another track.
				...(ended ? { voiceEnded: true as const, targetHz: s.targetHz } : {}),
			}
		}
		s.voiceTx ??= voiced
		const quiet = Math.max(s.quietGap, s.judgedTo - (s.voiceAt ?? s.judgedTo))
		s.quietGap = 0
		// The frequency the session demodulates names its transmission to the hold of a track
		// (VoiceOnAir.targetHz), whether or not a file of it was admitted.
		return {
			voice: s.voiceTx,
			quietMs: (quiet * 1000) / s.fs,
			targetHz: s.targetHz,
			...history,
		}
	}

	/** Status block (ScannerStatus.recorder): live sessions, parked ones and the decision log. */
	diagnostics(): ScannerRecorderStatus & { voiceProof: VoiceProofCounts } {
		const sessions: ScannerRecorderSession[] = []
		for (const s of this.sessions.values()) {
			if (s.done) continue
			let backlog = 0
			try {
				// The true ring backlog (from the live edge), not to a held retune's command.
				backlog = ringBacklog(s, s.engine.liveEdge())
			} catch {
				// An engine closing under us: no backlog to report.
			}
			sessions.push({
				sourceId: s.sourceId,
				observationId: s.owner,
				discoveryId: s.discoveryId,
				state: !s.classed ? "shadow" : s.qualified ? "voiced" : "classed",
				writing: s.ops > 0,
				backlogMs: Math.max(0, Math.round((backlog * 1000) / s.fs)),
			})
		}
		return {
			sessions,
			parked: this.parked.size,
			...this.decisions.status(),
			voiceProof: this.voiceProofCounts(),
			...(this.deps.copies === undefined
				? {}
				: {
						copies: {
							...this.deps.copies.status(),
							copyTrackSpansDropped: this.spans.overflow,
						},
					}),
		}
	}

	/** The voice-proof counters since the recorder started (a copy). */
	voiceProofCounts(): VoiceProofCounts {
		return {
			voiceProofCreated: this.proofCounts.voiceProofCreated,
			voiceProofBound: this.proofCounts.voiceProofBound,
			voiceProofRefused: { ...this.proofCounts.voiceProofRefused },
		}
	}

	/** Discovery reads (Discovery.recorder): the decisions about its observations, or null. */
	discoveryDecisions(discoveryId: string): ScannerRecorderDiscovery | null {
		return this.decisions.forDiscovery(discoveryId)
	}

	/** Compact discovery rows: the last decision per discovery of a page. */
	discoveryLastDecisions(
		discoveryIds: ReadonlySet<string>,
	): ReturnType<RecorderDecisions["lastByDiscovery"]> {
		return this.decisions.lastByDiscovery(discoveryIds)
	}

	/** The analog operations' liveness check for a binding this recorder issued. */
	bindingLive(binding: RecordingBinding): boolean {
		const parsed = RecordingBindingSchema.safeParse(binding)
		if (!parsed.success || parsed.data.channelId === null) return false
		return this.bindings.has(bindingKey(parsed.data))
	}

	// Only the current visit and visits with outstanding files need history.
	// Retunes and stream resets can leave old files queued behind another writer.
	private privacyFor(
		engine: WidebandEngineView,
		source: string,
		v: Visit,
	): RecordingPrivacy {
		const visits = this.privacy.get(engine) ?? []
		const found = visits.find(
			p =>
				p.sourceId === source && p.stream === v.stream && p.epoch === v.epoch,
		)
		if (found) return found
		const current = engine.currentEpoch()
		const pending = new Set(
			[
				...this.sessions.values(),
				...this.parked.values(),
				...this.storeWaiters,
			].map(s => s.privacy),
		)
		const keep = visits.filter(
			p =>
				p.writers > 0 ||
				pending.has(p) ||
				(p.stream === current.stream && p.epoch === current.epoch),
		)
		const next = new RecordingPrivacy(source, v.stream, v.epoch)
		keep.push(next)
		this.privacy.set(engine, keep)
		return next
	}

	/** Also receives gated tracks and encryption arriving between snapshots. */
	notePrivacy(
		track: TrackSnapshot,
		encrypted: boolean,
		allowed: boolean,
		closed: boolean | "synthetic" = false,
	): (() => void) | undefined {
		const engine = this.deps.engine(track.sourceId)
		if (!engine || this.stopped) return
		return this.privacyFor(engine, track.sourceId, track).note(
			track,
			encrypted,
			allowed,
			closed,
		)
	}

	/** The pipeline emits the previous trackers' closes before its next epoch start. */
	epochStarted(source: string, visit: Visit): void {
		const engine = this.deps.engine(source)
		if (!engine) return
		for (const p of this.privacy.get(engine) ?? [])
			if (
				p.sourceId === source &&
				(p.stream < visit.stream ||
					(p.stream === visit.stream && p.epoch < visit.epoch))
			) {
				if (p.drainFailed || p.drainedAt !== null) continue
				p.drainedAt = this.clock()
				// Independent evidence can still arrive after the trackers drain.
				for (const [file, w] of [...this.checking])
					if (w.s.privacy === p) this.resume(file)
			}
	}

	/** A closed track can still be in its hang, with no more IQ to wake it. */
	endStream(engine: WidebandEngineView): void {
		for (const s of [...this.sessions.values()])
			if (s.engine === engine) this.endSession(s, "stream-changed")
		for (const s of [...this.parked.values()])
			if (s.engine === engine)
				this.dropParked(s, false, "discarded:park-expired")
	}

	engineRemoved(engine: WidebandEngineView): void {
		this.endStream(engine)
		for (const [file, w] of [...this.checking])
			if (w.s.engine === engine) this.resume(file)
	}

	/** A replacement worker can never finish the old worker's outstanding reports. */
	reportsIncomplete(engine: WidebandEngineView): void {
		for (const p of this.privacy.get(engine) ?? [])
			if (p.drainedAt === null) p.drainFailed = true
		for (const [file, w] of [...this.checking])
			if (w.s.engine === engine && w.s.privacy.drainFailed) this.resume(file)
	}

	/** At shutdown only, after both independent evidence and final tracker reports. */
	reportsDrained(engine: WidebandEngineView): void {
		for (const p of this.privacy.get(engine) ?? [])
			if (!p.drainFailed) p.evidenceDrained = true
		for (const [file, w] of [...this.checking])
			if (w.s.engine === engine) this.resume(file)
	}

	/** Called after the block's reports. */
	reportsThrough(
		source: string,
		visit: Visit,
		sample: number,
		from?: number,
		blockStart?: number,
	): void {
		const engine = this.deps.engine(source)
		if (!engine || this.stopped) return
		const p = this.privacyFor(engine, source, visit)
		if (p.drainFailed) return
		p.complete(from ?? p.through, sample, blockStart)
		for (const [file, w] of this.checking)
			if (w.s.privacy === p && p.through >= w.until) this.resume(file)
	}

	/** A non-closing snapshot of a live observation. */
	track(input: WidebandTrackInput): void {
		if (this.stopped) return
		this.notePrivacy(input.track, input.encrypted, input.recordAllowed)
		this.noteCopyTrack(input.observationId, input.sourceId, input.track)
		try {
			// Another producer's operation may have ended since: a file waiting for the store begins.
			this.drainStoreWaiters()
			this.onTrack(input)
		} catch (err: unknown) {
			this.warn(err)
		}
	}

	/**
	 * The observation's track closed. `cut` null is a natural end (the hang applies). A retune
	 * (`epoch-changed`, a sweep hop) keeps the hang but never past the new epoch's start; any other
	 * cut (stream change, job end) ends the file at the track's last sample. `info` is what the
	 * closing snapshot says: its class may be the first analog-fm one; encrypted evidence or a
	 * lost record.analog vetoes overlapping files before publication. A shadow file a
	 * retune already ended waits (parked) for this call up to WIDEBAND_PARK_MS.
	 */
	closed(
		observationId: string,
		track: TrackSnapshot,
		cut: AnalogCut | null,
		info?: WidebandCloseInfo,
		final = true,
	): (() => void) | undefined {
		const encrypted = info?.encrypted === true
		const allowed = info?.recordAllowed !== false
		const close = final || "synthetic"
		const veto = this.notePrivacy(track, encrypted, allowed, close)
		const barred = barredSnapshot(encrypted, allowed, cleanTrack(track))
		if (!this.stopped) this.noteCopyTrack(observationId, track.sourceId, track)
		// Its closing ingest came first: the observation asks for no waiver any more.
		this.waived.delete(observationId)
		this.closeUnrecorded(observationId)
		// A file waiting for the store may begin, or has waited too long (drainStoreWaiters).
		if (!this.stopped) this.drainStoreWaiters()
		// An association first given at the close still names the observation's earlier decisions.
		if (info !== undefined && info.discoveryId !== null)
			this.decisions.bindDiscovery(observationId, info.discoveryId)
		const id = this.byObservation.get(observationId)
		if (id === undefined) {
			// Classed analog-fm with no recording running (its first and only snapshot is the close,
			// or every earlier one was refused): nothing can be recorded any more, but the
			// observation still gets a decision about its analog-fm class.
			if (info?.analogFm === true && !this.refused.has(observationId))
				this.decisions.note("refused:close-only", {
					sourceId: track.sourceId,
					observationId,
					discoveryId: info.discoveryId,
				})
			return veto
		}
		this.byObservation.delete(observationId)
		const parked = this.parked.get(id)
		const session = parked ?? this.sessions.get(id)
		if (session !== undefined && observationId === session.owner)
			session.ownerClosedAt = Math.max(
				track.lastSample,
				session.activity.get(observationId)?.last ?? Number.NEGATIVE_INFINITY,
			)
		if (parked) {
			// The close's last sample: whether its file was on the air at the cut (finishFacts).
			parked.lastActive = Math.max(parked.lastActive, track.lastSample)
			this.updateParked(
				parked,
				observationId,
				info,
				this.snapshotBar(parked, track, barred, "close"),
				true,
			)
			return veto
		}
		const s = this.sessions.get(id)
		if (!s || s.done) return veto
		s.lastActive = Math.max(s.lastActive, track.lastSample)
		const span = s.activity.get(observationId)
		if (span) {
			span.last = Math.max(span.last, track.lastSample)
			span.open = false
		}
		const heard = s.joinedVoice.get(observationId)
		if (heard !== undefined && track.lastSample > heard)
			s.joinedVoice.set(observationId, track.lastSample)
		if (![...s.activity.values()].some(a => a.open)) {
			// What a track opening next is measured against (noteActivity, Session.reopenAt).
			s.lastClose = {
				at: track.lastSample,
				cut: cut !== null,
				start: span?.start ?? track.startSample,
				voiceTx: s.voiceTx,
			}
			s.voiceTx = null
		}
		const bar = this.snapshotBar(s, track, barred, "close")
		if (bar !== null) {
			// Any contributing track turning edge, spur, unverified or encrypted (evidence that may
			// arrive after its last update), or losing record.analog, discards the recording; a
			// late minority spur or image flag or a wide reading on a classed, voiced one does not
			// (snapshotBar).
			this.refuse(s, bar, true)
			return veto
		}
		// Only the last close needs a fallback when no spectral reading arrived.
		if (
			info !== undefined &&
			!this.classify(s, observationId, {
				spectralDigital: s.observations.size === 1 && s.digital,
				...info,
			})
		)
			return veto
		s.observations.delete(observationId)
		if (cut !== null) s.endCut ??= cut
		s.seg.close(
			observationId,
			track.lastSample,
			cut === null || cut === "epoch-changed",
		)
		// Resolve a shadow before another track can join it or compete for its slot.
		if (!s.classed && s.observations.size === 0) {
			try {
				if (s.lastActive - s.next <= (s.fs * CLOSE_TAIL_MS) / 1000)
					this.drain(s, s.lastActive)
			} catch (err) {
				this.warn(err)
				this.discard(s, "discarded:error")
			}
			if (!s.done && !s.classed) this.discard(s, unclassedCode(s))
		}
		this.wake(s)
		return veto
	}

	/** Settle outstanding operations. Files still missing reports are refused. */
	async stop(): Promise<void> {
		this.stopped = true
		this.unrecorded.clear()
		for (const s of [...this.parked.values()])
			this.dropParked(s, false, "discarded:park-expired")
		for (const s of [...this.sessions.values()]) this.endSession(s, "shutdown")
		for (const file of this.checking.keys()) this.resume(file)
		for (const file of [...this.held.keys()]) this.release(file)
		this.drainStoreWaiters()
		await this.idle()
	}

	/** publishTones writes only to the session owner, after the last operation.
	 * A joined observation alone never has to wait on its own file. */
	tonePending(observationId: string): boolean {
		for (const group of [
			this.sessions.values(),
			this.parked.values(),
			this.storeWaiters,
			this.settling.values(),
		])
			for (const session of group)
				if (session.owner === observationId) return true
		return false
	}

	/** Resolves once every operation begun so far (and any continuation it admits) settled. */
	async idle(): Promise<void> {
		while (this.settling.size > 0) await Promise.all(this.settling.keys())
	}

	// === internals ===

	/**
	 * A snapshot's class for a joined observation: analog-fm classes the session (it stays
	 * classed); a definite other class before that discards a shadow, and so does one after a
	 * class by the session's own audio only (`toneOnly`): a verified decode or the channel tier
	 * outranks it, so every file not written yet is discarded and one being written is cancelled.
	 * False: discarded.
	 */
	private classify(
		s: Session,
		observationId: string,
		info: ClassInfo,
	): boolean {
		if (observationId === s.owner) {
			if (info.discoveryId !== null) {
				s.discoveryId ??= info.discoveryId
				this.decisions.bindDiscovery(s.owner, info.discoveryId)
			}
			s.digital =
				s.toneRequired || (info.spectralDigital === true && !info.analogFm)
		}
		if (info.analogFm) this.snapshotClass(s, observationId)
		// A definite other class of the owner before a snapshot class (a shadow, or classed by its
		// own audio only) is an own veto; of a joined observation, it discards the session.
		const owned = classVetoes(s, info)
		if (owned && observationId !== s.owner) {
			this.refuse(s, "discarded:not-analog", true)
			return false
		}
		const veto =
			owned || s.vetoed
				? "own"
				: this.ownerVeto(s, observationId === s.owner ? info : undefined)
		if (veto === "own") {
			if (!this.onOwnVeto(s)) return false
		} else if (
			veto !== null &&
			this.endAtJoin(s, veto.joined, info.discoveryId)
		)
			return false
		if (
			observationId !== s.owner &&
			!this.refused.has(observationId) &&
			this.joinedNotVoice(s, info) &&
			this.endAtJoin(s, observationId, info.discoveryId)
		)
			return false
		if (s.classed) for (const f of [...s.files]) this.admit(s, f)
		return !s.done
	}

	/**
	 * A snapshot classed `observationId` analog-fm (classify, updateParked): it classes `s`, a
	 * tone-required shadow only once its own audio classed it.
	 */
	private snapshotClass(s: Session, observationId: string): void {
		if (s.toneRequired && !s.classed) return
		if (s.toneOnly) this.classedBySnapshot(s, observationId)
		s.toneOnly = false
		s.speechOnly = false
		const last = s.activity.get(observationId)?.last
		noteJoinedVoice(
			s,
			observationId,
			last ?? Number.NEGATIVE_INFINITY,
			WIDEBAND_JOINS_KEPT,
			() => this.priorOf(s.discoveryId)[0],
		)
		if (!s.classed) {
			s.classed = true
			this.decide(s, "classed")
		}
	}

	/**
	 * What evidence about `s`'s owner says (Veto): the owner's snapshot (`info`, when given) has a
	 * digital class backed by more than the spectrum (a verified decode, the channel tier:
	 * `nonAnalog`), its own; or the owner's discovery (or the discovery it was merged into) was
	 * decoded as a protocol that is not analog voice during the session's air time (decodeVeto). A
	 * spectral reading alone never counts, and a joined observation's own evidence is
	 * joinedNotVoice's.
	 */
	private ownerVeto(s: Session, info: ClassInfo | undefined): Veto {
		if (
			info !== undefined &&
			!info.analogFm &&
			info.nonAnalog === true &&
			info.digitalClass === true
		)
			return "own"
		const veto = this.decodeVeto(s, s.discoveryId)
		if (
			veto !== null ||
			info === undefined ||
			info.discoveryId === s.discoveryId
		)
			return veto
		return this.decodeVeto(s, info.discoveryId)
	}

	/**
	 * What an own veto of `s` does (OwnVeto). Reads only. Separability is a matter of timing, not of
	 * class: a joined observation that started after the owner's closed track's last sample holds
	 * none of the owner's audio, so it is never refused with it, whether or not a snapshot classed
	 * it yet (its first snapshots may be shadows, its class may come after the veto); one that
	 * overlaps the owner keeps the files it overlaps only with voice evidence of its own
	 * (Session.joinedVoice), else it is refused with the owner, as before. The owner's end is its
	 * closed track's last sample, or, while its close is not reported yet, its newest report: a
	 * track still on the air is reported every snapshot, so a joined track starting past that
	 * report started after the owner went quiet.
	 */
	private ownVeto(s: Session): OwnVeto {
		// An owner still open ends no earlier than its newest report: a joined track that started
		// after that (its close not reported yet) holds none of its audio either.
		const ownerLast = s.ownerClosedAt ?? s.activity.get(s.owner)?.last ?? null
		let from = Number.POSITIVE_INFINITY
		let until = Number.NEGATIVE_INFINITY
		let at = Number.POSITIVE_INFINITY
		let atOpen = false
		let voiced = false
		const spare: string[] = []
		for (const [id, joined] of s.joins) {
			if (id === s.owner) continue
			const span = s.activity.get(id)
			const start = Math.min(joined, span?.start ?? Number.POSITIVE_INFINITY)
			const open = s.observations.has(id) && span?.open !== false
			const heard = s.joinedVoice.get(id)
			if (ownerLast === null || start <= ownerLast) {
				if (heard === undefined) continue
				from = Math.min(from, start)
				until = Math.max(
					until,
					open
						? Number.POSITIVE_INFINITY
						: Math.max(heard, span?.last ?? Number.NEGATIVE_INFINITY),
				)
				continue
			}
			if (!open && heard === undefined) continue
			if (open) spare.push(id)
			if (heard !== undefined) voiced = true
			if (start < at) {
				at = start
				atOpen = open
			}
		}
		if (Number.isFinite(from)) return { kind: "keep", from, until }
		if (ownerLast === null || !Number.isFinite(at)) return { kind: "refuse" }
		const restart =
			atOpen &&
			!s.done &&
			!this.parked.has(s.id) &&
			s.engine.liveEdge() - at <= s.maxBacklog
		return { kind: "split", at, ownerLast, restart, voiced, spare }
	}

	/** An own veto of `s` ends it (ownVetoEnds, onOwnVeto). Reads only. */
	private ownVetoWouldEnd(s: Session): boolean {
		const own = this.ownVeto(s)
		return (
			ownVetoEnds(own) ||
			(own.kind === "keep" && Number.isFinite(own.until) && s.next >= own.until)
		)
	}

	/**
	 * An own veto of live `s` (OwnVeto): false, the session ended. A refuse discards it; a split
	 * that ends it spares the joined observations after the owner (splitAtVoice); a kept closed
	 * voice (`split`, `voiced`, no restart) or an overlapping voice still open (`keep`) keeps it
	 * going (`vetoed`: each file finish asks again); an overlapping voice that has closed, once
	 * demodulated past its end, ends the session there (endAtVoiceEnd): the owner's audio after it
	 * is not recorded.
	 */
	private onOwnVeto(s: Session): boolean {
		const own = this.ownVeto(s)
		if (own.kind === "keep") {
			s.vetoed = true
			if (!Number.isFinite(own.until) || s.next < own.until) return true
			this.endAtVoiceEnd(s, own.until)
			return false
		}
		if (!ownVetoEnds(own)) {
			s.vetoed = true
			return true
		}
		this.splitAtVoice(s, own)
		return false
	}

	/**
	 * An own veto of `s` that ends it (ownVetoEnds): every file of the session is discarded
	 * (`discarded:not-analog`, the owner's decision) and its observations are refused, but not the
	 * joined ones that started after the owner's track closed and are still on the air (`spare`):
	 * the next snapshot of each starts its own session (a shadow, or classed, the usual rules
	 * decide whether it is voice), whose file reads the ring back from its onset (its pre-roll
	 * floored past the owner's last sample, Session.endWithin), so nothing of the owner's part is
	 * in it; past the ring's reach its head is cut and the file says so (`source-lost`).
	 */
	private splitAtVoice(s: Session, own: OwnVeto): void {
		if (own.kind === "keep") return
		if (own.kind === "split" && own.spare.length > 0)
			s.endWithin = { from: own.ownerLast, to: own.at }
		this.refuse(s, "discarded:not-analog", true)
		if (own.kind === "split")
			for (const id of own.spare) this.refused.delete(id)
	}

	/**
	 * An own veto of `s` whose overlapping joined voice closed at `until` (ownVeto `keep`), the
	 * session demodulated past it: the current file ends there and is kept (it overlaps the voice;
	 * completeFinish keeps only such files), the owner and every joined observation overlapping it
	 * are refused (`refused:not-analog` for the owner), and a joined one that started after the
	 * owner's close and is still on the air starts its own session past the kept file's end.
	 */
	private endAtVoiceEnd(s: Session, until: number): void {
		const spare = new Set<string>()
		const ownerLast = s.ownerClosedAt ?? s.activity.get(s.owner)?.last ?? null
		if (ownerLast !== null)
			for (const id of s.observations) {
				const start = s.joins.get(id)
				if (id !== s.owner && start !== undefined && start > ownerLast)
					spare.add(id)
			}
		for (const id of s.observations)
			if (!spare.has(id)) remember(this.refused, id)
		this.decisions.note("refused:not-analog", {
			sourceId: s.sourceId,
			observationId: s.owner,
			discoveryId: s.discoveryId,
		})
		const file = s.file
		const written = this.writtenTo(file)
		this.endSession(s, "cancelled", until)
		this.rememberEnd(s, Math.max(until, written))
	}

	/**
	 * Input sample past the last frame of `file` already pushed to its operation (−∞: none, or no
	 * file): a file ended earlier than that still holds those frames.
	 */
	private writtenTo(file: FileState | null): number {
		if (file === null || file.failed || file.handle === null)
			return Number.NEGATIVE_INFINITY
		const written = file.frames - file.queue.length
		if (written <= 0) return Number.NEGATIVE_INFINITY
		return file.positions.to(written)
	}

	private coverage(s: Session, file: FileState) {
		const to = Math.ceil(
			Math.max(file.endSample ?? file.startSample, this.writtenTo(file)),
		)
		const bar = s.privacy.conflict(
			s.targetHz,
			Math.floor(file.positions.from),
			to,
		)
		return {
			bar,
			to,
			covered: s.privacy.covers(file.positions.from, to),
			until: to + s.fs,
		}
	}

	/** The channel's next file starts no earlier than `end` (recentEnds, the pre-roll floor). */
	private rememberEnd(s: Session, end: number): void {
		if (!Number.isFinite(end)) return
		this.recentEnds.push({
			sourceId: s.sourceId,
			engineId: recordingEngineInstanceId(s.engine),
			stream: s.stream,
			epoch: s.epoch,
			hz: s.targetHz,
			end,
		})
		if (this.recentEnds.length > RECENT_ENDS) this.recentEnds.shift()
	}

	/**
	 * A decode of `discoveryId` (or of its merge owner) that is not analog voice, judged against
	 * `s`'s air time: only one decoded at or after the session's first possible audio (the owner's
	 * onset less the pre-roll, mapped to wall time through the live edge, less
	 * WIDEBAND_DECODE_SKEW_MS) up to now (the hang included) counts. An older one is another
	 * transmission's (a mixed-mode repeater's earlier digital over): nothing. The observation it
	 * cites names whose: the owner, the session's own (`own`); a joined other one
	 * (Session.joins), that join; any other observation (a channel proof frozen to an earlier
	 * over, or `channel:` for a decode of either over at a turnaround), another transmission's.
	 * One that cites none (null, a channel anchor's or unpaired channel proof's `decode:`) can
	 * be of the over before the owner's (a decoder's lag reaches past an onset): it is the
	 * session's own only when stamped at or after the owner's onset, with no pre-roll or skew.
	 */
	private decodeVeto(s: Session, discoveryId: string | null): Veto {
		return decodeDuring(
			notVoiceDecode(this.deps.decodedLabel, discoveryId),
			s.owner,
			this.airStart(s.engine, s.fs, s.vetoFrom),
			this.wallAt(s.engine, s.fs, s.onset),
			s.joins,
		)
	}

	/**
	 * Wall time (ms) of input sample `fromSample`, less WIDEBAND_DECODE_SKEW_MS: now less the
	 * span from it to the live edge (`engine` at `fs`).
	 */
	private airStart(
		engine: WidebandEngineView,
		fs: number,
		fromSample: number,
	): number {
		return this.wallAt(engine, fs, fromSample) - WIDEBAND_DECODE_SKEW_MS
	}

	/** Wall time (ms) of input sample `sample`: now less the span from it to the live edge. */
	private wallAt(
		engine: WidebandEngineView,
		fs: number,
		sample: number,
	): number {
		return (
			this.deps.now() - (Math.max(0, engine.liveEdge() - sample) * 1000) / fs
		)
	}

	/**
	 * Whether a joined observation (not the owner) is another signal that is no analog voice: its
	 * snapshot has a definite digital class while the session is classed by a snapshot (a shadow
	 * or a class by its own audio only is classVetoes'), or its discovery, another than the
	 * session's, was decoded as a protocol that is not analog voice during the session's air time.
	 */
	private joinedNotVoice(s: Session, info: ClassInfo): boolean {
		if (!info.analogFm && info.nonAnalog === true && info.digitalClass === true)
			return true
		return (
			info.discoveryId !== s.discoveryId &&
			this.decodeVeto(s, info.discoveryId) !== null
		)
	}

	/**
	 * A joined observation that is no analog voice (joinedNotVoice, decodeVeto) ends the session
	 * at the join: what it recorded before stays (its current file ends no later than the joined
	 * track's start, then is finished and checked as usual), and only the joined one is refused
	 * (`refused:not-analog`). The session's other observations still on the air are not: the
	 * owner's next snapshot (a voice going on past the join) starts a new session, whose file
	 * starts where the kept file ended (past the joined signal's end once it closed, and past the
	 * frames already written to the kept file, its pre-roll floored by recentEnds) and holds
	 * whatever of the joined signal overlaps the voice after that. Such a restart counts against
	 * the channel's WIDEBAND_MAX_JOIN_RESTARTS: past it the joined one is still refused, but the
	 * session goes on with its audio in the file (fails toward voice). True: the session ended.
	 * Once per joined observation: one already refused changes nothing.
	 */
	private endAtJoin(
		s: Session,
		observationId: string,
		discoveryId: string | null,
	): boolean {
		if (this.refused.has(observationId)) return false
		remember(this.refused, observationId)
		// Even when the restart limit keeps the audio, the rejected join cannot date it.
		const rejected =
			s.file?.spans?.get(observationId) ?? s.activity.get(observationId)
		if (rejected) rejected.rejected = true
		this.decisions.note("refused:not-analog", {
			sourceId: s.sourceId,
			observationId,
			discoveryId,
		})
		// Something else of the session is still on the air: its next snapshot restarts it.
		const restarts = [...s.observations].some(id => id !== observationId)
		if (restarts) {
			const atSample = s.engine.liveEdge()
			if (
				this.restartsOf(this.joinRestarts, s, atSample) >=
				WIDEBAND_MAX_JOIN_RESTARTS
			)
				return false
			this.joinRestarts.push({
				sourceId: s.sourceId,
				stream: s.stream,
				fs: s.fs,
				hz: s.targetHz,
				atSample,
			})
			if (this.joinRestarts.length > MAX_REMEMBERED) this.joinRestarts.shift()
		}
		const span = s.activity.get(observationId)
		const joinedAt = s.joins.get(observationId) ?? span?.start
		const joinedLast =
			span === undefined
				? Number.NEGATIVE_INFINITY
				: span.open
					? Number.POSITIVE_INFINITY
					: span.last
		const file = s.file
		const written = this.writtenTo(file)
		this.endSession(s, "cancelled", joinedAt, joinedLast)
		// A continuation never repeats the kept file's audio (what it ends with, or what was already
		// written past that), nor a joined signal that has ended. A dropped file (empty, or opened
		// inside the joined signal) ends where it started.
		const kept =
			file === null
				? Number.NEGATIVE_INFINITY
				: file.failed
					? file.startSample
					: Math.max(file.endSample ?? file.startSample, written)
		this.rememberEnd(
			s,
			Math.max(
				kept,
				joinedAt ?? Number.NEGATIVE_INFINITY,
				Number.isFinite(joinedLast) ? joinedLast : Number.NEGATIVE_INFINITY,
			),
		)
		return true
	}

	/**
	 * The standing prior of `discoveryId` and whether a backed digital class was seen on its live
	 * owner (DigitalClassLedger); `seen`: an observation with a backed digital class, noted first.
	 */
	private priorOf(
		discoveryId: string | null,
		seen?: string,
	): [VoicePrior | null, boolean, number] {
		const now = this.deps.now()
		if (discoveryId === null || this.deps.voicePrior === undefined)
			return [null, false, now]
		let prior: VoicePrior | null = null
		try {
			prior = this.deps.voicePrior(discoveryId)
		} catch {
			// An unreadable prior proves nothing: today's behaviour.
		}
		const key = prior?.id ?? discoveryId
		if (seen !== undefined) this.digitalSeen.note(key, seen, now)
		return [prior, this.digitalSeen.strong(key, now), now]
	}

	private onTrack(input: WidebandTrackInput): void {
		const { track, observationId } = input
		// A refused observation may be associated only after its refusal: bind it on every snapshot.
		if (input.discoveryId !== null) {
			this.decisions.bindDiscovery(observationId, input.discoveryId)
			// A digital class a decode or the channel tier backs: counts towards a (suspect) prior.
			if (input.nonAnalog === true && input.digitalClass === true)
				this.priorOf(input.discoveryId, observationId)
		}
		// Another transmission on a held file's channel: its grace ends now, while the channel's
		// shown decode is still the file's own (a decode of the newcomer would replace it).
		for (const [f, h] of [...this.held])
			if (
				h.s.sourceId === input.sourceId &&
				!h.s.activity.has(observationId) &&
				Math.abs(h.s.targetHz - track.centreHz) <= WIDEBAND_JOIN_TOLERANCE_HZ
			)
				this.release(f)
		// Encrypted, opted out or unclean: never recorded, and a file it contributes to is discarded.
		const barred = barredSnapshot(
			input.encrypted,
			input.recordAllowed,
			cleanTrack(track),
		)
		const joinedId = this.byObservation.get(observationId)
		if (joinedId !== undefined) {
			const p = this.parked.get(joinedId)
			if (p) {
				// A report on the air past the cut: its file was on the air at it (finishFacts).
				p.lastActive = Math.max(p.lastActive, track.lastSample)
				this.updateParked(
					p,
					observationId,
					input,
					this.snapshotBar(p, track, barred, raisedBy(p, observationId)),
					false,
				)
				return
			}
			const s = this.sessions.get(joinedId)
			if (!s) return
			if (!this.retarget(s, observationId, track)) {
				s.lastActive = Math.max(s.lastActive, track.lastSample)
				this.noteActivity(s, observationId, track)
				const bar = this.snapshotBar(
					s,
					track,
					barred,
					raisedBy(s, observationId),
				)
				if (bar === null) this.classify(s, observationId, input)
				else if (!this.wideRestart(s, observationId, track, bar))
					this.refuse(s, bar, true)
				return
			}
			// Retargeted: this snapshot may start the observation's session at its new centre.
		}
		if (this.refused.has(observationId)) return
		// An expired digital shadow already has its decision: only an analog-fm class restarts it.
		if (
			!input.analogFm &&
			this.digitalExpired.get(observationId)?.visit === visitKey(track)
		)
			return
		const ref = {
			sourceId: input.sourceId,
			observationId,
			discoveryId: input.discoveryId,
		}
		if (input.channelOwned) {
			this.decisions.note("refused:channel-owned", ref)
			return
		}
		const engine = this.deps.engine(input.sourceId)
		if (!engine || engine.format !== "U8_IQ") {
			this.decisions.note("refused:no-iq", ref)
			return
		}
		const epoch = engine.currentEpoch()
		if (
			epoch.stream !== track.stream ||
			epoch.epoch !== track.epoch ||
			!usableTrust(epoch.tuningTrust) ||
			epoch.trustedFromSample === null
		) {
			this.decisions.note("refused:tuning", ref)
			this.deps.tuningRefused?.(input.sourceId)
			return
		}
		let previousEnd = -Infinity
		let predecessor: Session | undefined
		let coresReturned = false
		for (const s of this.sessions.values()) {
			if (
				s.done ||
				s.sourceId !== input.sourceId ||
				s.engine !== engine ||
				s.stream !== track.stream ||
				s.epoch !== track.epoch ||
				// Another trusted run: that session is ending (drain); nothing joins across runs.
				s.trustedFrom !== epoch.trustedFromSample ||
				Math.abs(s.targetHz - track.centreHz) > WIDEBAND_JOIN_TOLERANCE_HZ
			)
				continue
			// A new call (even a barred one) seals the old hang while its audio drains.
			const end = s.seg.endTarget
			if (s.seg.fileStart === null) s.sealedAt ??= s.seg.previousEnd
			else if (end !== null && track.startSample >= end) s.sealedAt ??= end
			if (s.sealedAt !== undefined) {
				if (s.sealedAt >= previousEnd) predecessor = s
				if (s.next >= s.sealedAt) {
					s.releaseCores()
					coresReturned = true
				}
				previousEnd = Math.max(previousEnd, s.sealedAt)
				continue
			}
			if (
				(input.encrypted || !input.recordAllowed) &&
				s.file &&
				track.lastSample <= s.file.planned
			)
				continue
			const bar = this.snapshotBar(s, track, barred, "joined")
			if (bar !== null) {
				// Its audio would land in this file (or its hang): discard the recording, as when a
				// joined track turns encrypted, opted out or unclean.
				s.observations.add(observationId)
				this.refuse(s, bar, true)
				return
			}
			s.seg.open(observationId, track.startSample)
			s.observations.add(observationId)
			if (observationId !== s.owner) {
				if (admissionVerdict(...this.priorOf(s.discoveryId)) !== null)
					s.strongFrom = Math.min(s.strongFrom, track.startSample)
				s.joins.delete(observationId)
				s.joins.set(observationId, track.startSample)
				if (s.joins.size > WIDEBAND_JOINS_KEPT) {
					const oldest = s.joins.keys().next()
					if (!oldest.done) s.joins.delete(oldest.value)
				}
			}
			s.lastActive = Math.max(s.lastActive, track.lastSample)
			this.noteActivity(s, observationId, track)
			this.byObservation.set(observationId, s.id)
			if (!this.classify(s, observationId, input)) return
			// noteCopyTrack ran before this observation joined the file. A refused join is not in it.
			if (
				s.file &&
				!s.file.finishing &&
				!this.refused.has(observationId) &&
				Number.isFinite(track.snrDb)
			)
				s.file.peakSnrDb = Math.max(s.file.peakSnrDb, track.snrDb)
			this.wake(s)
			return
		}
		const wide = barred === "refused:unclean" && startsWide(track)
		if (barred !== null && !wide) {
			const flag = barred === "refused:unclean" ? uncleanFlag(track) : null
			this.decisions.note(
				barred,
				ref,
				false,
				flag === null
					? null
					: {
							flag,
							raisedBy: "snapshot",
							atMs: 0,
							flagged: 1,
							snapshots: 1,
							kept: false,
						},
			)
			return
		}
		// A shadow needs a clean, narrow (cleanTrack) or a peaked in-channel wide (startsWide),
		// non-burst track where analog FM may be.
		const shadow =
			input.shadowAllowed === true &&
			input.nonAnalog !== true &&
			!track.flags.burst
		if (!input.analogFm && !shadow) {
			this.decisions.note("refused:not-analog", ref)
			return
		}
		const settings = this.deps.settings()
		const preRoll = Math.round(
			(Math.max(0, settings.preRollMs) * epoch.sampleRateHz) / 1000,
		)
		if (
			decodeDuring(
				notVoiceDecode(this.deps.decodedLabel, input.discoveryId),
				observationId,
				this.airStart(engine, epoch.sampleRateHz, track.startSample - preRoll),
				this.wallAt(engine, epoch.sampleRateHz, track.startSample),
				NO_JOINS,
			) === "own"
		) {
			// Decoded during this transmission (its pre-roll on): final, refused once.
			remember(this.refused, observationId)
			this.decisions.note("refused:not-analog", ref)
			return
		}
		if (
			!widebandNfmSupported(epoch.sampleRateHz, track.centreHz - epoch.centreHz)
		) {
			// Structurally impossible (rate under 48 kHz, offset outside ±rate/2): nothing is
			// reserved, and this observation is not tried again (bounded by MAX_REMEMBERED).
			remember(this.refused, observationId)
			this.decisions.note("refused:unsupported", ref)
			return
		}
		// The source's limit now: up to 6 under a calm reading with room, fewer under measured
		// CPU pressure (a refusal there is refused:cpu), the floor without a usable reading
		// (refused:slots).
		const { bound, calmKey } = this.limitWith(
			input.sourceId,
			epoch.sampleRateHz,
		)
		const cap = bound.limit
		const full = bound.shrunk === "pressure" ? "refused:cpu" : "refused:slots"
		// A pager or data decode on the channel (recording-verdict.ts): a shadow only its own audio classes.
		const toneOnly =
			admissionVerdict(...this.priorOf(input.discoveryId)) !== null
		const analog = input.analogFm && !toneOnly
		// A candidate not known non-voice needs a slot a held file keeps: its grace ends (release),
		// only when that brings the source under its limit. Over it (a limit that shrank under the
		// running sessions) releasing every held file still starts nothing: they keep their grace.
		const activeNow = this.activeOn(input.sourceId)
		// Only the same channel's reply can take the draining call's place.
		// Keep counting the overlap so even a chain of replies adds at most one.
		const handoff = previousEnd > -Infinity && activeNow <= cap
		if (!handoff && !toneOnly && activeNow >= cap) {
			const heldHere = [...this.held].filter(
				([, h]) => h.s.sourceId === input.sourceId,
			)
			if (activeNow - heldHere.length < cap)
				for (const [f] of heldHere) this.release(f)
		}
		// A yielded tone-only session's observations wait for the candidate it yielded to.
		const yielded = this.yieldedTo.get(observationId)
		if (yielded !== undefined) {
			if (
				yielded.sourceId === input.sourceId &&
				!this.byObservation.has(yielded.candidate) &&
				!this.refused.has(yielded.candidate) &&
				engine.liveEdge() < yielded.until
			) {
				this.decisions.note("refused:slots", ref)
				return
			}
			this.yieldedTo.delete(observationId)
		}
		// A candidate classed analog-fm takes an unclassed or tone-only session's slot; a shadow
		// whose track has no spectral digital class takes only a digital shadow's slot (the lowest
		// priority) or a tone-only session's past its window; a digital candidate only the latter.
		// Only when one eviction makes room (the source exactly at its limit): over it, an
		// eviction would stop a recording and still start nothing.
		if (!handoff && this.activeOn(input.sourceId) === cap)
			this.evict(
				input.sourceId,
				analog
					? "analog"
					: input.spectralDigital === true || toneOnly
						? "none"
						: "shadow",
				cap,
				{
					observationId,
					until:
						engine.liveEdge() +
						Math.round((WIDEBAND_YIELD_RESERVE_MS * epoch.sampleRateHz) / 1000),
				},
				input.analogFm,
			)
		// Still full: not refused, the next snapshot tries again.
		const before = this.activeOn(input.sourceId)
		if (!handoff && before >= cap) {
			this.decisions.note(full, ref)
			return
		}
		// Every analog operation the store allows over all sources is held (one source at its
		// ceiling, another at its floor): the store would refuse a classed candidate's admission,
		// so it waits for one to end like a full source (not refused, retried next snapshot). A
		// shadow takes no operation until it is classed, so it is not held back here: classed
		// beside a full store, its voiced file waits for an operation (storeWaiters).
		if (
			!handoff &&
			input.analogFm &&
			this.analogHeld() >= MAX_ACTIVE_ANALOG_OPERATIONS
		) {
			this.decisions.note("refused:slots", ref)
			return
		}
		// A shadow beside a full store while MAX_STORE_WAITERS files already wait for it: once
		// classed and voiced it could only be dropped (admit), so it waits like a full source.
		if (
			(!input.analogFm || handoff) &&
			this.storeWaiting() >= MAX_STORE_WAITERS &&
			this.storeFull(input.sourceId)
		) {
			this.decisions.note("refused:slots", ref)
			return
		}
		const reserve = this.deps.reserveCores
		const cores = widebandSessionCores(epoch.sampleRateHz)
		let release: (() => void) | null = () => undefined
		if (reserve && before - Number(handoff && coresReturned) >= bound.cap) {
			// Above the budget's slots (a calm reading's room): only while the shared budget keeps
			// a probe's room free beside it (WIDEBAND_PROBE_ROOM_CORES), asked as one reservation
			// given back at once, then its own cores.
			const probeRoom = reserve(cores + WIDEBAND_PROBE_ROOM_CORES)
			if (probeRoom === null) release = null
			else {
				probeRoom()
				release = reserve(cores)
			}
		} else if (reserve) release = reserve(cores)
		// The shared CPU budget is full (probes, live audio), or a recording above the budget's
		// slots would leave no probe's room: not refused, retried next snapshot.
		if (release === null) {
			this.decisions.note("refused:cpu", ref)
			return
		}
		let released = false
		const releaseOnce = (): void => {
			if (released) return
			released = true
			release()
		}
		try {
			this.startSession(input, engine, epoch, settings, releaseOnce, [
				wide,
				toneOnly,
				previousEnd,
			])
			if (predecessor && this.owns(observationId))
				predecessor.hasSuccessor = true
			// Started above the floor under a calm reading: it spends that reading's room, on
			// every source (the reading does not hold its cost yet).
			if (
				calmKey !== null &&
				this.roomLedger?.key === calmKey &&
				before >= MIN_ACTIVE_ANALOG_PER_SOURCE
			)
				this.roomLedger.spentCores += widebandRecordingRoomCores(
					epoch.sampleRateHz,
				)
		} catch (err: unknown) {
			// Any failure while starting gives the reservation back and refuses the observation
			// (no retry each snapshot): a started part is cancelled, nothing was admitted.
			const id = this.byObservation.get(observationId)
			const s = id === undefined ? undefined : this.sessions.get(id)
			releaseOnce()
			remember(this.refused, observationId)
			if (s) this.refuse(s, "refused:start-failed", true)
			else this.decisions.note("refused:start-failed", ref)
			this.warn(err)
		}
	}

	/**
	 * Every slot is held. A candidate classed analog-fm (`analog`): the oldest session without a
	 * store operation that is either unclassed (voiced or not: a data signal can pass the voice
	 * gate) or heard WIDEBAND_EVICT_MIN_HEARD_FRAMES of in-track audio without sounding like voice
	 * gives its slot up (and is refused), so neither a steady carrier nor an unclassed signal
	 * keeps a voice out; an unclassed shadow of a spectrally digital track goes first, then a
	 * session classed by its own audio only (`toneOnly`, store operation or not). A shadow
	 * candidate whose track has no spectral digital class (`shadow`) takes only such a digital
	 * shadow's slot, or a tone-only session's past its window. A digital candidate (`none`) takes
	 * only a tone-only session's slot past its window, or an unclassed shadow's that can no longer
	 * be classed by its audio (its current file fails ToneClassEvidence.toneCanHold) or is stale
	 * (WIDEBAND_EXPIRED_STALE); otherwise it waits for a digital shadow's bounded window
	 * (WIDEBAND_DIGITAL_CLASS_MS). Such a hopeless or stale shadow yields to any candidate before
	 * anything else does, and ends as an expiry of this visit (expireDigital), not refused for
	 * good. A tone-only session's window is WIDEBAND_TONE_ONLY_HOLD_FRAMES of in-track audio, or
	 * WIDEBAND_TONE_ONLY_ON_AIR_FRAMES for the `cap` − 1 oldest tone-only sessions with voice on
	 * air (shielded, toneOnlyYields); it yields keeping what it recorded (yieldToneOnly).
	 */
	private evict(
		sourceId: string,
		by: "analog" | "shadow" | "none",
		cap: number,
		candidate: { observationId: string; until: number },
		classed: boolean,
	): void {
		// A classed candidate starts only below the store's overall limit (track), so a session
		// gives its slot up only when what it counts for in analogHeld then leaves room: nothing
		// for a shadow, nor for a tone-only session whose ended file would still wait.
		const held = classed ? this.analogHeld() : 0
		const makesRoom = (s: Session): boolean => {
			const waits = s.toneOnly && s.ops === 0 && s.waiting.length > 0
			const frees = !s.classed || waits ? 0 : Math.max(1, s.ops)
			return held - frees < MAX_ACTIVE_ANALOG_OPERATIONS
		}
		// A yielding session's file is still finishing: its slot frees when it settles.
		for (const y of this.yielding) if (y.sourceId === sourceId) return
		let spent: Session | undefined
		let digital: Session | undefined
		let tone: Session | undefined
		let other: Session | undefined
		let shields = Math.max(0, cap - 1)
		for (const s of this.sessions.values()) {
			if (s.done || s.sealedAt !== undefined || s.sourceId !== sourceId)
				continue
			if (s.classed && s.toneOnly) {
				// Oldest first (sessions keep their start order).
				const onAir = voicedSpan(s).voiced !== null
				const shielded = onAir && shields > 0
				if (shielded) shields--
				if (
					tone === undefined &&
					toneOnlyYields(by, s.inTrack, shielded) &&
					makesRoom(s)
				)
					tone = s
				continue
			}
			if (s.ops !== 0 || !makesRoom(s)) continue
			if (hopeless(s)) spent = shadowVictim(spent, s)
			if (s.digital && !s.classed) {
				digital = shadowVictim(digital, s)
				continue
			}
			if (
				by === "analog" &&
				(!s.classed ||
					(!s.qualified && s.heard >= WIDEBAND_EVICT_MIN_HEARD_FRAMES))
			)
				other = shadowVictim(other, s)
		}
		if (spent) this.expireDigital(spent, "evicted")
		else if (by !== "none" && digital) this.refuse(digital, "evicted", true)
		else if (tone) {
			this.noteUnrecorded(tone)
			this.yieldToneOnly(tone, candidate)
		} else if (by === "analog" && other) {
			this.noteUnrecorded(other)
			this.refuse(other, "evicted", true)
		}
	}

	/**
	 * A session giving its slot up (evict) whose voiced transmission is still on air: the one
	 * recordingActive names (Session.voiceTx, or the voiced span), voiced now or quiet with its
	 * track open and not ended (no reopen since its voice), as recordingActive would list it. It
	 * stays listed "unrecorded" until every open observation of the session closes
	 * (closeUnrecorded). A session not voiced (unclassed, or classed and not past the voice gate)
	 * leaves nothing.
	 */
	private noteUnrecorded(s: Session): void {
		if (!s.classed || !s.qualified) return
		const { open, voiced } = voicedSpan(s)
		const name = s.voiceTx ?? voiced
		if (!open || name === null) return
		const ended =
			voiced === null &&
			s.voiceAt !== null &&
			s.reopenAt !== null &&
			s.voiceAt < s.reopenAt
		if (ended) return
		const tracks = new Set<string>()
		for (const [id, a] of s.activity) if (a.open) tracks.add(id)
		this.unrecorded.delete(name)
		this.unrecorded.set(name, {
			sourceId: s.sourceId,
			stream: s.stream,
			epoch: s.epoch,
			open: tracks,
		})
		if (this.unrecorded.size > MAX_REMEMBERED) {
			const oldest = this.unrecorded.keys().next()
			if (oldest.done !== true) this.unrecorded.delete(oldest.value)
		}
	}

	/** An observation closed: an unrecorded transmission ends with the last of its open ones. */
	private closeUnrecorded(observationId: string): void {
		for (const [name, u] of this.unrecorded)
			if (u.open.delete(observationId) && u.open.size === 0)
				this.unrecorded.delete(name)
	}

	/**
	 * A tone-only session gives its slot up (`evicted`) to `candidate`: its current file ends here
	 * and is kept (finishFile still checks the whole file). Its observations are not refused: once
	 * the candidate started (or WIDEBAND_YIELD_RESERVE_MS passed) a later snapshot of theirs is a
	 * new candidate like any other. The slot is free once that file's store operation settles; the
	 * candidate's next snapshot takes it.
	 */
	private yieldToneOnly(
		s: Session,
		candidate: { observationId: string; until: number },
	): void {
		for (const id of s.observations) {
			this.yieldedTo.delete(id)
			this.yieldedTo.set(id, {
				sourceId: s.sourceId,
				candidate: candidate.observationId,
				until: candidate.until,
			})
			if (this.yieldedTo.size > MAX_REMEMBERED) {
				const oldest = this.yieldedTo.keys().next()
				if (oldest.done !== true) this.yieldedTo.delete(oldest.value)
			}
		}
		this.decide(s, "evicted")
		this.endSession(s, "cancelled")
		if (s.ops > 0) this.yielding.add(s)
	}

	private startSession(
		input: WidebandTrackInput,
		engine: WidebandEngineView,
		epoch: ReturnType<WidebandEngineView["currentEpoch"]>,
		settings: { preRollMs: number; hangMs: number; ringSeconds?: number },
		releaseCores: () => void,
		[wide, toneRequired, previousEnd]: [boolean, boolean, number],
	): void {
		const { track } = input
		const trust = epoch.tuningTrust
		if (!usableTrust(trust)) {
			releaseCores()
			return
		}
		const fs = epoch.sampleRateHz
		const perMs = fs / 1000
		const chain = createWidebandNfmChain({
			inputRateHz: fs,
			offsetHz: track.centreHz - epoch.centreHz,
		})
		const seg = new TransmissionSegmenter({
			preRollSamples: Math.round(Math.max(0, settings.preRollMs) * perMs),
			hangSamples: Math.round(Math.max(0, settings.hangMs) * perMs),
			holdbackSamples: Math.round(WIDEBAND_HOLDBACK_MS * perMs),
			maxSegmentSamples: Math.round(WIDEBAND_MAX_FILE_MS * perMs),
		})
		// Never back-dated: nothing before the trusted run's start (its pre-roll included) is in
		// a file labelled with its trust.
		const privacy = this.privacyFor(engine, input.sourceId, epoch)
		const floor = Math.max(
			privacy.afterBar(track.centreHz, track.startSample),
			epoch.startSample ?? 0,
			epoch.trustedFromSample ?? 0,
			this.recentEnd(input.sourceId, track),
			previousEnd,
		)
		const ringSeconds = settings.ringSeconds ?? WIDEBAND_DEFAULT_RING_SECONDS
		const ring = Math.max(0, ringSeconds) * fs
		const margin = Math.min(WIDEBAND_RING_MARGIN_MS * perMs, ring / 2)
		const maxBacklog = Math.max(0, Math.floor(ring - margin))
		const s: Session = {
			privacy,
			id: ulid(this.deps.now()).toLowerCase(),
			sourceId: input.sourceId,
			engine,
			stream: epoch.stream,
			epoch: epoch.epoch,
			fs,
			captureCentreHz: epoch.centreHz,
			targetHz: track.centreHz,
			tuningTrust: trust,
			trustedFrom: epoch.trustedFromSample,
			owner: input.observationId,
			discoveryId: input.discoveryId,
			classed: input.analogFm && !toneRequired,
			toneOnly: false,
			speechOnly: false,
			toneRequired,
			// Admitted before its discovery is known: no prior read, so a strong one at finish
			// treats every file as joined under it (a new capcode twin's first page).
			strongFrom: input.discoveryId === null ? -Infinity : Infinity,
			digital:
				toneRequired || (input.spectralDigital === true && !input.analogFm),
			stale:
				(this.digitalExpired.get(input.observationId)?.unclassed ?? 0) >=
				WIDEBAND_EXPIRED_STALE,
			pendingTones: new Map(),
			inTrack: 0,
			snapshots: 1,
			// Started on an in-channel wide reading (startsWide): kept over it from the start.
			flagged: wide ? 1 : 0,
			flaggedInChannel: wide ? 1 : 0,
			flagLate: false,
			unclean: wide
				? {
						flag: "wide",
						raisedBy: "snapshot",
						atMs: 0,
						flagged: 1,
						snapshots: 1,
						kept: true,
					}
				: null,
			qualified: false,
			peakSnrDb: Number.isFinite(track.snrDb)
				? track.snrDb
				: Number.NEGATIVE_INFINITY,
			obwHz:
				Number.isFinite(track.obwHz) && track.obwHz > 0 ? track.obwHz : null,
			localSnrDb: finiteOrNull(track.localSnrDb),
			artefactSeen: artefactFlag(track),
			voiceProved: false,
			heard: 0,
			meter: new VoiceOnAirMeter(),
			mask: new Uint8Array(0),
			meterTo: Number.NEGATIVE_INFINITY,
			voiceAt: null,
			quietGap: 0,
			voiceTx: null,
			reopenAt: null,
			lastClose: null,
			admitted: false,
			judgedTo: Number.NEGATIVE_INFINITY,
			observations: new Set([input.observationId]),
			activity: new Map([
				[
					input.observationId,
					{
						start: track.startSample,
						onset: track.startSample,
						last: track.lastSample,
						open: true,
					},
				],
			]),
			seg,
			chain,
			chainEnd: null,
			onset: track.startSample,
			vetoFrom:
				track.startSample - Math.round(Math.max(0, settings.preRollMs) * perMs),
			joins: new Map(),
			joinedVoice: new Map(),
			vetoed: false,
			ownerClosedAt: null,
			endWithin: null,
			lastActive: track.lastSample,
			groupDelay: chain.groupDelaySeconds(fs) * 48_000,
			next: 0,
			maxBacklog,
			margin: Math.ceil(ring - maxBacklog),
			limit: Number.POSITIVE_INFINITY,
			retuneAt: null,
			parkFrom: Number.POSITIVE_INFINITY,
			endCut: null,
			file: null,
			waiting: [],
			files: new Set(),
			ops: 0,
			pendingStart: null,
			generation: 0,
			untap: () => undefined,
			releaseCores,
			scheduled: false,
			done: false,
			parkedUntil: null,
		}
		this.sessions.set(s.id, s)
		this.byObservation.set(input.observationId, s.id)
		this.decide(s, s.classed ? "started" : "shadow")
		const events = seg.open(input.observationId, track.startSample, floor)
		this.applyEvents(s, events)
		if (!s.file) {
			this.decide(s, "discarded:empty")
			this.dispose(s)
			return
		}
		// Only the first file shares the session's opening SNR.
		s.file.peakSnrDb = s.peakSnrDb
		s.next = s.file.startSample
		s.untap = engine.tap(() => this.wake(s))
		this.wake(s)
	}

	private recentEnd(sourceId: string, track: TrackSnapshot): number {
		// A replacement engine can reuse both visit numbers with a fresh sample clock.
		const engine = this.deps.engine(sourceId)
		const engineId = engine && recordingEngineInstanceId(engine)
		let end = Number.NEGATIVE_INFINITY
		for (const r of this.recentEnds)
			if (
				r.sourceId === sourceId &&
				r.engineId === engineId &&
				r.stream === track.stream &&
				r.epoch === track.epoch &&
				Math.abs(r.hz - track.centreHz) <= WIDEBAND_JOIN_TOLERANCE_HZ
			)
				end = Math.max(end, r.end)
		return end
	}

	private applyEvents(s: Session, events: readonly SegmentEvent[]): void {
		for (const ev of events) {
			if (ev.kind === "end") {
				if (s.file && s.file.endSample === null) {
					s.file.endSample = ev.sample
					s.file.cut = this.cutOf(s, ev.cut ?? "completed")
				} else if (s.pendingStart !== null) s.pendingEnd = ev
				continue
			}
			delete s.pendingEnd
			if (s.file) s.pendingStart = ev.sample
			else this.openFile(s, ev.sample)
		}
	}

	private cutOf(s: Session, cut: SegmentEndCut): AnalogCut {
		if (cut === "completed" || cut === "duration-limit") return cut
		return s.endCut ?? "track-ended"
	}

	/**
	 * Copy detection's view of a snapshot (only with `copies`): its span on its source (intermod
	 * parents) and, for a session's open files, the strongest SNR and peak heard. Never throws.
	 */
	private noteCopyTrack(
		observationId: string,
		sourceId: string,
		track: TrackSnapshot,
	): void {
		if (this.deps.copies === undefined) return
		try {
			const engine = this.deps.engine(sourceId)
			if (engine !== undefined && this.spansEngine.get(sourceId) !== engine) {
				this.spans.forgetSource(sourceId)
				this.spansEngine.set(sourceId, engine)
			}
			const cur = engine?.currentEpoch()
			// A snapshot ending past the engine's live edge counts on another clock: a late one of the
			// engine this one replaced (same epoch number, its clock ahead) or of an earlier stream.
			// Noted, its end would become the source's newest and expire every span of this clock.
			if (
				cur !== undefined &&
				engine !== undefined &&
				track.lastSample <= engine.liveEdge()
			)
				this.spans.note(sourceId, cur.sampleRateHz, track, cur.epoch)
			const id = this.byObservation.get(observationId)
			const s = id === undefined ? undefined : this.sessions.get(id)
			if (s === undefined) return
			for (const f of s.files) {
				if (f.finishing) continue
				if (track.snrDb > f.peakSnrDb) f.peakSnrDb = track.snrDb
				if (track.peakDbfs > f.peakDbfs) f.peakDbfs = track.peakDbfs
				sampleCopyHz(f.copyHz, track.centreHz, track.obwHz)
			}
		} catch {
			// Copy detection is best effort: a snapshot never fails for it.
		}
	}

	/**
	 * Copy detection, when a file ends (finishFile, before any hold): its raster fit and the
	 * intermod evidence of the tracks concurrent with it, from the recent spans, so parents that
	 * closed before the keep still count. Never throws.
	 */
	private captureCopyEnd(s: Session, file: FileState, endedAt: number): void {
		if (this.deps.copies === undefined) return
		try {
			file.copyEnd = endedAt
			// The file's settled centre (median of its joined snapshots), not the session's first.
			const hz = settledCopyHz(file.copyHz, s.targetHz)
			const obwHz = file.copyHz.obwHz
			file.copySettledHz = hz
			const rasterOf = (at: number, obw: number | null): RasterFit =>
				this.deps.rasterOf?.(s.sourceId, at, obw) ?? "unknown"
			file.copyRaster = rasterOf(hz, obwHz)
			const spans = this.spans.spansOf(s.sourceId, s.epoch)
			file.copyIntermod = intermodEvidenceOf(
				{
					hz,
					obwHz,
					startSample: file.startSample,
					endSample: endedAt,
					peakDbfs: file.peakDbfs,
					binHz: spans.find(t => t.binHz !== null)?.binHz ?? null,
				},
				spans,
				rasterOf,
			)
		} catch {
			file.copyIntermod = null
		}
	}

	/**
	 * Copy detection, when a file is kept (its finish asked): its fingerprint to the detector
	 * with the operation's settlement (it joins the ring only once finalized). A session classed
	 * by its own audio (toneOnly, speechOnly included) is fingerprinted like any analog one (the
	 * eligibility and evidence gates still decide); not one classed digital or that may only be
	 * classed by a tone (toneRequired), nor a file without a measured level, end or gap list. The
	 * envelope is read only once the file's queue is flushed (every written frame pushed to its
	 * meter: finishOrHold runs only then), so its tail is never cut: a file still holding queued
	 * or in-flight audio gets no fingerprint rather than a short one. Never throws.
	 */
	private noteKept(s: Session, file: FileState, handle: AnalogHandle): void {
		const copies = this.deps.copies
		if (copies === undefined || s.digital || s.toneRequired) return
		try {
			const e = file.speech.envelope()
			if (
				e === null ||
				e.frames === 0 ||
				file.queue.length > 0 ||
				file.writing ||
				file.copyGaps === null ||
				file.copyEnd === null ||
				!Number.isFinite(file.peakSnrDb)
			)
				return
			excludeGapFrames(e.env, e.frames, file.copyGaps)
			const fp: CopyFingerprint = {
				operationId: handle.operationId,
				sourceId: s.sourceId,
				epoch: s.epoch,
				rateHz: s.fs,
				hz: file.copySettledHz ?? s.targetHz,
				snrDb: file.peakSnrDb,
				raster: file.copyRaster,
				intermod: file.copyIntermod,
				env: e.env,
				voiced: e.voiced,
				frames: e.frames,
				// The meter heard the file from where it opened (trimHead feeds it the cut head too).
				startSample: file.startSample - file.headTrimSamples,
				samplesPerFrame: (COPY_FRAME_SAMPLES * s.fs) / ANALOG_AUDIO_RATE_HZ,
			}
			copies.kept(fp, handle.settled)
		} catch {
			// Best effort: the file is kept and served whatever happens here.
		}
	}

	/** A new file from `startSample`, held in memory until it is admitted (`admit`). */
	private openFile(s: Session, startSample: number): void {
		s.generation++
		const file: FileState = {
			generation: s.generation,
			txIds: this.fileTxIds(s),
			handle: null,
			gaps: [],
			gapRun: 0,
			gapFrom: 0,
			gate: new VoiceActivityGate(),
			provisionalTones:
				!s.classed || s.toneOnly || s.discoveryId === null
					? new FileTones()
					: null,
			toneRuns: [],
			writtenTones: null,
			toneHz: null,
			toneCoverage: null,
			toneClass: new ToneClassEvidence(),
			speech: new SpeechContentMeter({
				envelope: this.deps.copies !== undefined,
				quieting: true,
				symbolClock: true,
			}),
			peakSnrDb: Number.NEGATIVE_INFINITY,
			peakDbfs: Number.NEGATIVE_INFINITY,
			copyGaps: [],
			copyHz: { values: [], stride: 1, seen: 0, obwHz: null },
			copySettledHz: null,
			copyRaster: "unknown",
			copyIntermod: null,
			copyEnd: null,
			judgedSpeech:
				s.classed || s.toneRequired ? null : new SpeechContentMeter(),
			proofSpeech:
				this.deps.proveVoice === undefined || s.discoveryId !== null
					? null
					: new SpeechContentMeter({
							envelope: this.deps.copies !== undefined,
							quieting: true,
							symbolClock: true,
						}),
			proofVerdict: undefined,
			speechFed: false,
			speechPriorAt: 0,
			classTone: null,
			toneCarried: false,
			rollOver: false,
			planned: startSample,
			openedSample: startSample,
			openedMs: this.wallAt(s.engine, s.fs, startSample),
			spans: s.activityOverflow ? null : new Map(s.activity),
			positions: new InputPositions(startSample),
			startSample,
			endSample: null,
			cut: "completed",
			headCut: false,
			headTrimmedMs: null,
			headTrimSamples: 0,
			speechSkip: 0,
			inputGap: false,
			ready: false,
			failed: false,
			queue: new PcmQueue(),
			unjudged: [],
			frames: 0,
			judged: 0,
			heard: 0,
			writing: false,
			finishing: false,
			finishAsked: false,
			pushFailed: false,
			decided: false,
			waitSeq: 0,
			continuation: false,
			storeSince: null,
		}
		s.file = file
		s.files.add(file)
	}

	/**
	 * Begins the file's analog operation once the session is classed analog-fm, its discovery is
	 * known and the file sounded like voice: at once, or, while this session's previous operation
	 * has not settled (it still holds an analog slot), once that one settles. A continuation (a
	 * file behind its own session's file) waits for that session's operation: it takes no second
	 * slot beside it, and once the operation settles it waits for the store's next free one
	 * ahead of new waiters (drainStoreWaiters), which the store may still have given away.
	 */
	private admit(s: Session, file: FileState): void {
		if (
			file.failed ||
			file.handle !== null ||
			!s.classed ||
			s.discoveryId === null ||
			!file.gate.voiced ||
			s.waiting.includes(file) ||
			(s.done && !file.finishing)
		)
			return
		if (s.ops === 0 && s.waiting.length === 0) {
			if (!this.newMustWait(s.sourceId)) {
				this.beginOp(s, file)
				return
			}
			// Every operation the store allows is held (or kept by a waiting continuation): wait
			// for one to end rather than be refused, unless MAX_STORE_WAITERS new waiters already
			// wait (it could only wait past them).
			if (this.storeWaiting() >= MAX_STORE_WAITERS) {
				this.backlogged(s, file)
				return
			}
			file.waitSeq = ++this.waitSeq
			s.waiting.push(file)
			this.addStoreWaiter(s)
			return
		}
		for (const [f, h] of [...this.held]) if (h.s === s) this.release(f)
		// Behind its own operation or its file already waiting for the store: at most
		// MAX_WAITING_FILES wait, in order.
		if (s.waiting.length >= MAX_WAITING_FILES) {
			this.backlogged(s, file)
			return
		}
		file.waitSeq = ++this.waitSeq
		// Behind a continuation already waiting it is one too; behind its own operation it becomes
		// one when that settles.
		file.continuation = s.waiting[0]?.continuation === true
		s.waiting.push(file)
		if (s.ops === 0) this.addStoreWaiter(s)
	}

	/** The store is not settling files: give up on `file` rather than hold more audio. */
	private backlogged(s: Session, file: FileState): void {
		file.failed = true
		s.files.delete(file)
		this.endFile(s, file, "discarded:store-backlog")
		if (s.file === file) this.refuse(s, "discarded:store-backlog")
	}

	private beginOp(s: Session, file: FileState): void {
		// A file that waited for a slot begins even during stop(): the store stays open until the
		// recorder's shutdown resolved, which waits for it (at most MAX_WAITING_FILES per session).
		if (file.failed || file.handle !== null || s.discoveryId === null) return
		// A proved discovery may have been retracted or evicted since (a file that waited): asked
		// again once per file (the owner's discovery, or one more proof), else the file is lost.
		if (s.voiceProved && !this.proofHolds(s, file)) return
		const binding: RecordingBinding = Object.freeze({
			sourceId: s.sourceId,
			engineInstanceId: recordingEngineInstanceId(s.engine),
			stream: s.stream,
			epoch: s.epoch,
			channelId: `wideband-${s.id}`,
			channelGeneration: file.generation,
			inputFormat: "cf32" as const,
			inputSampleRateHz: 48_000,
			groupDelayInputSamples: Math.max(0, s.groupDelay),
			targetHz: s.targetHz,
			captureCentreHz: s.captureCentreHz,
			tuningTrust: s.tuningTrust,
		})
		const key = bindingKey(binding)
		this.bindings.add(key)
		let handle: AnalogHandle
		try {
			handle = this.deps.beginAnalog({
				discoveryId: s.discoveryId,
				observationId: s.owner,
				binding,
				// The store's ceiling: this recorder's own limit (limitWith, 2 to 6) bounds its
				// sessions per source at their start, and a session started under it is never
				// refused its operation later because the limit shrank since.
				perSourceLimit: MAX_ACTIVE_ANALOG_PER_SOURCE,
				...(file.txIds[0] !== undefined ? { txId: file.txIds[0] } : {}),
			})
		} catch (err: unknown) {
			this.bindings.delete(key)
			this.warn(err)
			s.files.delete(file)
			this.storeFailed(s, file)
			return
		}
		file.handle = handle
		for (const gap of file.gaps.splice(0)) handle.addGap(gap)
		s.ops++
		s.privacy.writers++
		this.unsettled.set(s.sourceId, (this.unsettled.get(s.sourceId) ?? 0) + 1)
		const settled = handle.settled
			.then(receipt => this.onSettled(s, file, receipt))
			.catch(() => undefined)
			.finally(() => {
				this.bindings.delete(key)
				const left = (this.unsettled.get(s.sourceId) ?? 1) - 1
				if (left > 0) this.unsettled.set(s.sourceId, left)
				else this.unsettled.delete(s.sourceId)
				s.files.delete(file)
				s.privacy.writers--
				s.privacy.recalls.delete(file)
				this.checking.get(file)?.cancel()
				this.checking.delete(file)
				s.ops--
				// One at a time: this session's next waiting file may begin now it holds no slot. It
				// joins the store waiters as a continuation, served before new waiters
				// (drainStoreWaiters); it keeps the operation it gave up (newMustWait), so
				// continuations never outnumber MAX_ACTIVE_ANALOG_OPERATIONS.
				if (s.ops === 0 && s.waiting.length > 0) {
					for (const f of s.waiting) f.continuation = true
					this.addStoreWaiter(s)
				}
				try {
					this.drainStoreWaiters()
					if (s.ops === 0 || !s.done) this.yielding.delete(s)
					this.publishTones(s)
				} finally {
					this.settling.delete(settled)
				}
			})
		this.settling.set(settled, s)
		handle.ready.then(
			() => {
				file.ready = true
				// Admitted by the store: a file of this session is written (Session.admitted).
				s.admitted = true
				if (file.finishing) this.completeFinish(s, file)
				else this.wake(s)
			},
			(err: unknown) => {
				// Storage cap, disk-low or a lost association: this transmission is not recorded
				// (the observation is tried once more from its next snapshot). A finishing or waiting
				// file gets its own refused:store; the store settles its operation.
				this.noteStoreRefusal(err)
				this.storeFailed(s, file)
			},
		)
	}

	/**
	 * A new file's transmissions: the voiced track's if it is open, else the newest open track's,
	 * else the owner's, then every other open track's (each read while its transmission is open).
	 */
	private fileTxIds(s: Session): string[] {
		const txOf = this.deps.txOf
		if (txOf === undefined) return []
		const open: string[] = []
		for (const [id, a] of s.activity) if (a.open) open.push(id)
		const voice =
			s.voiceTx !== null && open.includes(s.voiceTx) ? s.voiceTx : null
		const ids: string[] = []
		for (const obs of [voice ?? open.at(-1) ?? s.owner, ...open]) {
			if (ids.length >= ANALOG_FILE_TX_MAX) break
			const tx = txOf(obs)
			if (tx !== null && !ids.includes(tx)) ids.push(tx)
		}
		return ids
	}

	/** A track that opened or joined during the session's open file: its transmission is the file's too. */
	private noteFileTx(s: Session, observationId: string): void {
		const file = s.file
		const txOf = this.deps.txOf
		if (
			file === null ||
			file.endSample !== null ||
			txOf === undefined ||
			file.txIds.length >= ANALOG_FILE_TX_MAX
		)
			return
		const tx = txOf(observationId)
		if (tx !== null && !file.txIds.includes(tx)) file.txIds.push(tx)
	}

	private noteActivity(
		s: Session,
		observationId: string,
		track: TrackSnapshot,
	): void {
		const heard = s.joinedVoice.get(observationId)
		if (heard !== undefined && track.lastSample > heard)
			s.joinedVoice.set(observationId, track.lastSample)
		const span = s.activity.get(observationId)
		if (span) {
			span.last = Math.max(span.last, track.lastSample)
			return
		}
		// Opened while no track was, after RF silence: the squelch closed and reopened
		// (Session.reopenAt). An administrative close is no turnaround: a close the service cut, or
		// a max-duration rollover (the next track opens at the close's sample, or within one
		// engine block of it), whose successor goes on with the same transmission: its span
		// starts where the closed track did, so the voice heard before the rollover is voice of
		// the open track, and it keeps the voiced name (voicedSpan, Session.voiceTx).
		let start = track.startSample
		const close = s.lastClose
		if (close !== null && ![...s.activity.values()].some(a => a.open)) {
			const gap = track.startSample - close.at
			if (gap > (WIDEBAND_REOPEN_GAP_MS * s.fs) / 1000) {
				if (!close.cut) s.reopenAt = track.startSample
			} else if (!close.cut) {
				start = Math.min(start, close.start)
				s.voiceTx ??= close.voiceTx
			}
		}
		s.lastClose = null
		const activity = {
			start,
			onset: track.startSample,
			last: track.lastSample,
			open: true,
		}
		s.activity.set(observationId, activity)
		const file = s.file
		if (file?.spans) {
			file.spans.set(observationId, activity)
			if (file.spans.size > WIDEBAND_MAX_ACTIVITY) file.spans = null
		}
		this.noteFileTx(s, observationId)
		if (s.activity.size <= WIDEBAND_MAX_ACTIVITY) return
		s.activityOverflow = true
		for (const [id, a] of s.activity)
			if (!a.open) {
				s.activity.delete(id)
				return
			}
		// Every span is open: an older open span already covers the new one up to now.
		s.activity.delete(observationId)
	}

	/**
	 * Per file: the tone heard over this file's own audio, once it is finalized, when a snapshot
	 * classed the session analog-fm (never for a class by its own audio only, `toneOnly`). It is
	 * held on the session (pendingTones) and published by publishTones.
	 */
	private onSettled(s: Session, file: FileState, receipt: AnalogReceipt): void {
		// A file this recorder cancelled already has its decision (refused, discarded).
		this.endFile(
			s,
			file,
			receipt.outcome === "finalized"
				? "finalized"
				: file.pushFailed
					? "discarded:write-failed"
					: "discarded:aborted",
			{
				outcome: receipt.outcome,
				errorCode: ErrorSchema.safeParse(receipt.errorCode).data ?? null,
				cutReason: AnalogCutSchema.safeParse(receipt.cutReason).data ?? null,
				failure: AnalogFailureSchema.safeParse(receipt.failure).data ?? null,
				operationId: file.handle?.operationId ?? receipt.operationId,
			},
		)
		if (receipt.outcome !== "finalized") this.fileLost(s)
		if (receipt.outcome !== "finalized" || this.deps.recordTone === undefined)
			return
		// A class of the recorder's own audio stays the recorder's: no discovery evidence from it.
		if (s.toneOnly || s.unclean !== null) return
		const hz = file.toneHz
		if (hz === null) return
		s.pendingTones.delete(hz)
		s.pendingTones.set(hz, this.deps.now())
	}

	/**
	 * Publishes the session's held tone evidence once nothing of it can change any more: the
	 * session ended (done, not parked) and every operation settled. A session that saw an unclean
	 * snapshot at any time (kept over a late flag or wide reading, snapshotBar, or vetoed) publishes
	 * none, so a 120 s roll-over finalized before a later flag gives no proof either. Called after
	 * each settle and each end.
	 */
	private publishTones(s: Session): void {
		if (!s.done || s.ops > 0 || this.parked.has(s.id)) return
		if (s.pendingTones.size === 0) return
		const tones = [...s.pendingTones]
		s.pendingTones.clear()
		if (s.unclean !== null || s.toneOnly) return
		const record = this.deps.recordTone
		if (record === undefined) return
		for (const [hz, at] of tones)
			try {
				record(s.owner, hz, at)
			} catch (err: unknown) {
				this.warn(err)
			}
	}

	/**
	 * Refused: drop the session and do not try its observations again. `everyFile` (an
	 * observation turned unclean or not analog) also cancels the session's
	 * earlier files still finishing or waiting, a roll-over's first file among them; otherwise only
	 * the current file goes and an earlier complete file is still written.
	 */
	private refuse(
		s: Session,
		code: ScannerRecorderDecision,
		everyFile = false,
	): void {
		for (const id of s.observations) remember(this.refused, id)
		if (code === "refused:encrypted" || code === "refused:record-disabled") {
			// Earlier waiters have their own gate, finishing files their own recall.
			everyFile = false
		}
		this.terminate(s, this.cancelSession(s, "cancelled", everyFile), code)
	}

	/**
	 * A store failure (admission refused or thrown, readiness rejected) of `file`. Every file gets
	 * its own refused:store whether or not it is the current one; only the current file's failure
	 * acts on the session: the first one per observation is retried on its next snapshot, the
	 * second refuses it. A finishing or waiting file's failure leaves the session alone.
	 */
	private storeFailed(s: Session, file: FileState): void {
		file.failed = true
		this.fileLost(s)
		if (s.file !== file || s.done) {
			const at = s.waiting.indexOf(file)
			if (at >= 0) s.waiting.splice(at, 1)
			this.endFile(s, file, "refused:store")
			return
		}
		const ids = [...s.observations]
		if (ids.length > 0 && ids.every(id => !this.retried.has(id))) {
			for (const id of ids) remember(this.retried, id)
			this.terminate(s, this.cancelSession(s, "cancelled"), "refused:store")
			return
		}
		this.refuse(s, "refused:store")
	}

	/**
	 * A session not voiced yet whose own track's centre moved more than WIDEBAND_RETARGET_HZ from the
	 * centre it demodulates (`targetHz`) ends without refusing its observations, so the snapshot
	 * starts a session at the new centre (true), at most WIDEBAND_MAX_RETARGETS times per
	 * observation and per channel in WIDEBAND_RESTART_WINDOW_MS. A steady line opens a track (and a session); a voice keying up 6 to 10 kHz away
	 * joins that track, whose power-weighted centre then walks from the line onto the voice over a
	 * few snapshots: demodulated where it started, the voice sits at or past the edge of the
	 * ±8 kHz channel and is not heard as voice, and the session would end unvoiced after
	 * WIDEBAND_QUALIFY_MS and refuse the voice's observation for good. Nothing was written (no store
	 * operation before the voice). The new session reads the ring back from the track's onset (the
	 * pre-roll; an onset older than the ring reads as `source-lost`).
	 */
	private retarget(
		s: Session,
		observationId: string,
		track: TrackSnapshot,
	): boolean {
		if (
			Math.abs(track.centreHz - s.targetHz) <= WIDEBAND_RETARGET_HZ ||
			!this.restartable(s, observationId, track)
		)
			return false
		this.restart(s, observationId, track, "discarded:unvoiced")
		return true
	}

	/**
	 * A wide reading past a channel (or with no width) on the owner of a session not voiced yet, as
	 * `bar` (refused:unclean): the session ends, but its observation is not refused for good while
	 * it may still start again (restartable), so a later snapshot within a channel starts one (true).
	 * The onset of a voice beside a steady line reads 26 kHz or more on one snapshot (the line, the
	 * voice and its key-up transient in one track) and within a channel from the next one on; a
	 * signal that stays wider never starts again (startsWide), and one that keeps coming back
	 * shares the WIDEBAND_MAX_RETARGETS budget, so its slot time stays within that bound.
	 */
	private wideRestart(
		s: Session,
		observationId: string,
		track: TrackSnapshot,
		bar: ScannerRecorderDecision,
	): boolean {
		if (
			bar !== "refused:unclean" ||
			uncleanFlag(track) !== "wide" ||
			!this.restartable(s, observationId, track)
		)
			return false
		this.restart(s, observationId, track, bar)
		return true
	}

	/**
	 * Whether the session of `observationId` (its owner, not voiced yet) may end and start again:
	 * under WIDEBAND_MAX_RETARGETS for the observation and for its channel over the window.
	 */
	private restartable(
		s: Session,
		observationId: string,
		track: TrackSnapshot,
	): boolean {
		return (
			observationId === s.owner &&
			!s.qualified &&
			!s.done &&
			(this.retargeted.get(observationId) ?? 0) < WIDEBAND_MAX_RETARGETS &&
			this.channelRestartsOf(s, track.lastSample) < WIDEBAND_MAX_RETARGETS
		)
	}

	/**
	 * Restarts of `s`'s channel (same source, stream and rate, within WIDEBAND_RESTART_CHANNEL_HZ) in
	 * the WIDEBAND_RESTART_WINDOW_MS up to `atSample`, the bound included (240 000 × fs / 1000
	 * samples: 245 760 000 at 1.024 Msps); older entries of that clock, any channel, are dropped
	 * (another stream's samples are not this one's).
	 */
	private channelRestartsOf(s: Session, atSample: number): number {
		return this.restartsOf(this.channelRestarts, s, atSample)
	}

	/** channelRestartsOf over `list` (channelRestarts, or joinRestarts for endAtJoin). */
	private restartsOf(
		list: RestartEntry[],
		s: Session,
		atSample: number,
	): number {
		const window = (WIDEBAND_RESTART_WINDOW_MS * s.fs) / 1000
		let kept = 0
		let n = 0
		for (const e of list) {
			const sameClock =
				e.sourceId === s.sourceId && e.stream === s.stream && e.fs === s.fs
			if (sameClock && atSample - e.atSample > window) continue
			list[kept++] = e
			if (
				sameClock &&
				Math.abs(e.hz - s.targetHz) <= WIDEBAND_RESTART_CHANNEL_HZ
			)
				n++
		}
		list.length = kept
		return n
	}

	/** A session of the channel voiced: its restarts found the voice, the channel's budget is whole. */
	private forgetRestarts(s: Session): void {
		const list = this.channelRestarts
		let kept = 0
		for (const e of list)
			if (
				e.sourceId !== s.sourceId ||
				e.stream !== s.stream ||
				e.fs !== s.fs ||
				Math.abs(e.hz - s.targetHz) > WIDEBAND_RESTART_CHANNEL_HZ
			)
				list[kept++] = e
		list.length = kept
	}

	/** Ends `s` as `code` without refusing its observations; one of its owner's restarts. */
	private restart(
		s: Session,
		observationId: string,
		track: TrackSnapshot,
		code: ScannerRecorderDecision,
	): void {
		this.channelRestarts.push({
			sourceId: s.sourceId,
			stream: s.stream,
			fs: s.fs,
			hz: s.targetHz,
			atSample: track.lastSample,
		})
		if (this.channelRestarts.length > MAX_REMEMBERED)
			this.channelRestarts.shift()
		const done = this.retargeted.get(observationId) ?? 0
		this.retargeted.delete(observationId)
		this.retargeted.set(observationId, done + 1)
		if (this.retargeted.size > MAX_REMEMBERED) {
			const oldest = this.retargeted.keys().next()
			if (oldest.done !== true) this.retargeted.delete(oldest.value)
		}
		const ids = [...s.observations]
		this.refuse(s, code, true)
		for (const id of ids) this.refused.delete(id)
	}

	/** A shadow whose class never came: nothing of it is kept, and its observations are done. */
	private discard(s: Session, code: ScannerRecorderDecision): void {
		this.refuse(s, code, true)
	}

	/** Notes a decision about the session's owner observation (RecorderDecisions). */
	private decide(
		s: Session,
		code: ScannerRecorderDecision,
		receipt?: ReceiptDetail,
	): void {
		this.decisions.note(
			code,
			{
				sourceId: s.sourceId,
				observationId: s.owner,
				discoveryId: s.discoveryId,
				...(s.voiceProved ? { discoveryVia: "voice-proof" as const } : {}),
			},
			true,
			s.unclean === null
				? null
				: { ...s.unclean, flagged: s.flagged, snapshots: s.snapshots },
			receipt,
		)
	}

	/**
	 * Counts one snapshot of a joined observation of `s` (raised by `via`) and returns what bars
	 * the session: `barred` as given, or null when the only bar is an unclean track the session
	 * keeps recording over (an in-channel wide reading at any time, WIDEBAND_KEPT_WIDE_OBW_HZ, or a
	 * late flag, lateFlagKept). An unclean snapshot updates the session's detail.
	 */
	private snapshotBar(
		s: Session,
		track: TrackSnapshot,
		barred: ScannerRecorderDecision | null,
		via: ScannerRecorderFlagSource,
	): ScannerRecorderDecision | null {
		if (Number.isFinite(track.snrDb) && track.snrDb > s.peakSnrDb)
			s.peakSnrDb = track.snrDb
		if (Number.isFinite(track.obwHz) && track.obwHz > 0) s.obwHz = track.obwHz
		const local = finiteOrNull(track.localSnrDb)
		if (local !== null) s.localSnrDb = local
		if (artefactFlag(track)) s.artefactSeen = true
		const c = countSnapshot(s, track, barred)
		s.snapshots = c.snapshots
		if (c.flag === null) return c.bar
		const flag = c.flag
		s.flagLate = c.flagLate
		s.flagged = c.flagged
		s.flaggedInChannel = c.flaggedInChannel
		const kept = c.bar === null
		const atMs = Math.max(
			0,
			Math.round(((track.lastSample - s.onset) * 1000) / s.fs),
		)
		const first = s.unclean === null
		// Counts are filled in at each decision (decide).
		if (!kept || first)
			s.unclean = {
				flag,
				raisedBy: via,
				atMs,
				flagged: s.flagged,
				snapshots: s.snapshots,
				kept,
			}
		if (!kept) return barred
		if (first)
			this.log.info(
				{
					observationId: s.owner,
					uncleanFlag: flag,
					uncleanRaisedBy: via,
					uncleanAtMs: atMs,
					uncleanFlagged: s.flagged,
					uncleanSnapshots: s.snapshots,
				},
				"Analog recorder keeps a session over an unclean reading",
			)
		return null
	}

	/** `file`'s terminal decision, noted once: a later failure or receipt of it notes nothing. */
	private endFile(
		s: Session,
		file: FileState,
		code: ScannerRecorderDecision,
		receipt?: ReceiptDetail,
	): void {
		if (file.decided) return
		file.decided = true
		this.decide(s, code, receipt)
	}

	/**
	 * One decision ending `files` (a refusal or discard of the session): noted once when it ends a
	 * file not decided yet, or when it ends no file at all (the session's own end). A file whose
	 * finish was already asked for is not ended by it: its receipt is its decision (onSettled).
	 */
	private terminate(
		s: Session,
		files: readonly FileState[],
		code: ScannerRecorderDecision,
	): void {
		let fresh = files.length === 0
		for (const f of files) {
			if (f.decided || f.finishAsked) continue
			f.decided = true
			fresh = true
		}
		if (fresh) this.decide(s, code)
	}

	private wake(s: Session): void {
		if (s.scheduled || s.done) return
		s.scheduled = true
		this.pending.add(s)
		if (this.turnScheduled) return
		this.turnScheduled = true
		this.schedule(() => this.runTurn())
	}

	/**
	 * One event-loop turn: drains every session woken before it (a session woken during it
	 * drains next turn). The turn is the unit of the catch-up grant (catchUp).
	 */
	private runTurn(): void {
		this.turnScheduled = false
		const due = [...this.pending]
		this.pending.clear()
		this.turnDue = due
		this.grant = null
		try {
			for (const s of due) {
				s.scheduled = false
				try {
					this.drain(s)
				} catch (err: unknown) {
					this.warn(err)
					this.terminate(
						s,
						this.cancelSession(s, "cancelled"),
						"discarded:error",
					)
				}
			}
		} finally {
			this.turnDue = null
			this.grant = null
		}
	}

	/**
	 * Ring headroom (ring − ringBacklog) in ms; Infinity when the session is within maxBacklog or
	 * has nothing readable left (held at a retune's command or at its limit: a grant buys nothing).
	 */
	private headroomMs(s: Session): number {
		if (s.done || !s.file) return Number.POSITIVE_INFINITY
		const live = s.engine.liveEdge()
		if (s.next >= readableEdge(s, live)) return Number.POSITIVE_INFINITY
		const backlog = ringBacklog(s, live)
		if (backlog <= s.maxBacklog) return Number.POSITIVE_INFINITY
		return ((s.maxBacklog + s.margin - backlog) * 1000) / s.fs
	}

	/**
	 * Demodulated IQ (samples) `s` may still catch up past the turn budget this turn: the turn's
	 * one grant goes, at its first request, to the due session with the least ring headroom,
	 * for at most that session's margin; every other session gets 0 (it defers).
	 */
	private catchUp(s: Session): number {
		if (this.grant === null) {
			let best = s
			let least = this.headroomMs(s)
			for (const t of this.turnDue ?? []) {
				const h = this.headroomMs(t)
				if (h < least) {
					best = t
					least = h
				}
			}
			this.grant = { session: best, left: best.margin }
		}
		return this.grant.session === s ? this.grant.left : 0
	}

	private drain(s: Session, through = Infinity): void {
		if (s.done) return
		if (through !== Infinity) {
			const now = this.clock()
			if (this.closeDeadline === Infinity) {
				this.closeDeadline = now + CLOSE_BUDGET_MS
				this.schedule(() => {
					this.closeDeadline = Infinity
				})
			}
			if (now >= this.closeDeadline) return
		}
		const engine = this.deps.engine(s.sourceId)
		if (engine !== s.engine) {
			this.endSession(s, "stream-changed")
			return
		}
		const epoch = engine.currentEpoch()
		if (epoch.stream !== s.stream) {
			this.endSession(s, "stream-changed")
			return
		}
		const retuned = epoch.epoch !== s.epoch
		// A retune commanded on this epoch but not started: the pending epoch starts only after
		// its settle (`startSample` is its settled start), and until then the samples from the
		// command on read as this epoch's, though the tuner may have moved. They are held back
		// here (never demodulated, so never written), and cut off at the start.
		if (!retuned) s.retuneAt = retuneSample(epoch.pendingRetuneSample)
		const liveEdge = engine.liveEdge()
		// Hold cap: a retune pending past maxBacklog of stream (ring − margin: held longer, the
		// ring would overwrite what is held back before the file could read it) or that never
		// starts must not freeze the session with an open file. It ends at the command position as
		// at the retune's start (cut epoch-changed: the tuner moved). At exactly maxBacklog it
		// still holds; one sample past it ends. Only a session still behind the command
		// (`next` < `retuneAt`) has unread IQ in the ring at risk; one that has read up to it
		// holds nothing back, so it is never ended by the cap (the retune's start, the trusted
		// run's end, or a stream or engine change still ends it).
		const capped =
			!retuned &&
			s.retuneAt !== null &&
			s.next < s.retuneAt &&
			s.limit === Number.POSITIVE_INFINITY &&
			liveEdge - s.retuneAt > s.maxBacklog
		// The trusted run it started in ended (a doubt: null) or another began (re-proven): its
		// samples from here on are not proven by the run the file is labelled with. Ended like at a
		// retune (cut epoch-changed), at what it demodulated so far; a later snapshot starts a new
		// session in the new run, or is refused while unverified.
		const untrusted =
			!retuned &&
			s.trustedFrom !== undefined &&
			epoch.trustedFromSample !== s.trustedFrom
		if (
			(retuned || untrusted || capped) &&
			s.limit === Number.POSITIVE_INFINITY
		) {
			// A retune: nothing at or past the new epoch's start is this channel. The file ends
			// at the earlier of its own end target and that start; no later file follows. A
			// sweep that hops after the hang has a complete file.
			if (retuned) {
				const start = epoch.startSample ?? s.next
				s.limit = Math.min(
					start,
					s.retuneAt ?? Number.POSITIVE_INFINITY,
					retuneSample(epoch.retunedFromSample) ?? Number.POSITIVE_INFINITY,
				)
				// The park window counts from the settled start, as before the command position
				// bounded the file: the settle (1-2 s) does not shorten it.
				s.parkFrom = start
			} else if (capped) {
				// A trusted-run end seen in the same drain bounds it too (the earlier wins), as
				// it would alone.
				s.limit = untrusted
					? Math.min(
							s.retuneAt ?? s.next,
							s.next,
							trustedRunEnd(epoch, s.trustedFrom),
						)
					: (s.retuneAt ?? s.next)
				s.parkFrom = untrusted ? s.limit : liveEdge
			} else {
				s.limit = Math.min(s.next, trustedRunEnd(epoch, s.trustedFrom))
				s.parkFrom = s.limit
			}
			s.retuneAt = null
			const target = s.seg.endTarget
			const end = Math.min(target ?? s.limit, s.limit)
			const cut: AnalogCut =
				target !== null && target <= s.limit
					? "completed"
					: (s.endCut ?? "epoch-changed")
			s.seg.abort()
			s.pendingStart = null
			if (s.file && s.file.endSample === null) {
				s.file.endSample = end
				s.file.cut = cut
			}
		}
		const edge = readableEdge(s, Math.min(liveEdge, through))
		this.applyEvents(s, s.seg.advance(edge))
		const file = s.file
		if (!file) {
			this.dispose(s)
			return
		}
		// The opening track can precede its own block summary. Clamp before
		// the first ring read so no filter history comes from a missing block.
		if (s.chainEnd === null && file.frames === 0) {
			const run = s.privacy.runAt(s.onset)
			if (run && run.from > s.next) {
				s.next = run.from
				file.planned = run.from
				file.startSample = run.from
				file.positions = new InputPositions(run.from)
			}
		}
		// The target moves when a long input gap ends the file (gapTo).
		const target = (): number =>
			Math.min(edge, file.endSample ?? Infinity, s.sealedAt ?? Infinity)
		// Slices until caught up, for WIDEBAND_TURN_BUDGET_MS (at least one), and past it while
		// the backlog is within WIDEBAND_RING_MARGIN_MS of the ring's oldest end, if this
		// session holds the turn's catch-up grant (catchUp; the documented exception).
		const started = this.clock()
		let catching = false
		// A close also bounds fragmented reads and never takes a catch-up grant.
		let slices = 0
		while (s.next < target()) {
			if (through !== Infinity && ++slices > CLOSE_TAIL_MS / WIDEBAND_SLICE_MS)
				return
			const demodulated = this.readSlice(s, file, engine, target())
			if (s.done || s.file !== file) return
			if (through !== Infinity && this.clock() >= this.closeDeadline) return
			// An empty read spends no normal drain budget or catch-up grant.
			if (through !== Infinity || demodulated === 0) continue
			if (catching && this.grant !== null)
				this.grant.left = Math.max(0, this.grant.left - demodulated)
			if (this.clock() - started < WIDEBAND_TURN_BUDGET_MS) continue
			// Eligibility is the ring backlog (from the live edge), not the readable edge: a
			// session held at a retune's command still falls out of the ring as the edge moves.
			if (ringBacklog(s, liveEdge) <= s.maxBacklog || this.catchUp(s) <= 0)
				break
			catching = true
		}
		const more = s.next < target()
		if (s.done || s.file !== file) return
		const until = Math.min(
			s.seg.writableUntil(edge),
			file.endSample ?? Number.POSITIVE_INFINITY,
		)
		this.judge(s, file, this.framesAt(s, file, until))
		if (s.done || s.file !== file) return
		// Writes stay WIDEBAND_HOLDBACK_MS behind the edge in the hang too (the segmenter's bound
		// is the edge there): a track opening in it is reported late, and a joined other signal's
		// audio must still be cut off the kept file (endAtJoin). The finish writes the rest.
		this.flush(
			s,
			file,
			Math.min(until, edge - Math.round((WIDEBAND_HOLDBACK_MS * s.fs) / 1000)),
		)
		if (file.endSample !== null && s.next >= file.endSample && !file.finishing)
			this.finishFile(s, file)
		if (more) this.wake(s)
	}

	/**
	 * Demodulates one slice from `s.next` (at most WIDEBAND_SLICE_MS, not past `target`);
	 * returns the samples demodulated (0 for a slice with nothing readable).
	 */
	private readSlice(
		s: Session,
		file: FileState,
		engine: WidebandEngineView,
		target: number,
	): number {
		const to = Math.min(
			target,
			s.next + Math.max(1, Math.round((WIDEBAND_SLICE_MS * s.fs) / 1000)),
		)
		const r = engine.readRing(s.next, to)
		if (r === null) {
			// Nothing readable in this slice (overwritten, or a ring gap). The next slice is
			// tried in the same turn: a probe that reads nothing costs no DSP, so the turn
			// budget and catch-up grant do not slow it. Readability is not monotonic (the ring
			// keeps several gaps), so no probe may skip past IQ it did not read: only the slice
			// itself is missing. A file stops at WIDEBAND_MAX_SILENCE_GAP_MS of it (gapTo).
			this.gapTo(s, file, to)
			return 0
		}
		if (r.startSample > s.next) this.gapTo(s, file, r.startSample)
		if (s.done || s.file !== file) return 0
		// Silence bypasses the DSP. Never carry delay lines across missing IQ,
		// even when the gap was shorter than one output frame or crossed a roll.
		if (s.chainEnd !== null && s.chainEnd !== r.startSample)
			s.chain = createWidebandNfmChain({
				inputRateHz: s.fs,
				offsetHz: s.targetHz - s.captureCentreHz,
			})
		for (let o = 0; o < r.bytes.length; o += MAX_SLICE_SAMPLES * 2) {
			const end = Math.min(r.bytes.length, o + MAX_SLICE_SAMPLES * 2)
			const pcm = s.chain.process(r.bytes.subarray(o, end))
			s.chainEnd = r.startSample + end / 2
			this.enqueue(
				s,
				file,
				{ pcm, tone: s.chain.toneAudio().slice() },
				s.chainEnd,
			)
			if (s.done || s.file !== file) return r.bytes.length / 2
		}
		s.next = r.startSample + r.bytes.length / 2
		file.gapRun = 0
		return r.bytes.length / 2
	}

	/** Input [s.next, to) is missing: a short gap becomes silence, a long one ends the file. */
	private gapTo(s: Session, file: FileState, to: number): void {
		const missing = to - s.next
		if (missing <= 0) return
		if (file.frames === 0) {
			// Nothing produced yet: the pre-roll simply starts later (the ring did not reach). Past
			// one engine block the file lost audio it should hold: it is kept as cut.
			file.startSample = to
			file.positions = new InputPositions(to)
			s.next = to
			if (to - file.planned > (WIDEBAND_HEAD_CUT_TOLERANCE_MS * s.fs) / 1000)
				file.headCut = true
			return
		}
		file.inputGap = true
		const gap: AnalogGap = {
			cause: "input-gap",
			inputSampleIndex: s.next,
			droppedInputSamples: missing,
			outputFrameIndex: file.frames,
		}
		if (file.handle) file.handle.addGap(gap)
		else if (file.gaps.length < WIDEBAND_MAX_PENDING_GAPS) file.gaps.push(gap)
		if (file.gapRun === 0) file.gapFrom = s.next
		file.gapRun += missing
		if (file.gapRun > (WIDEBAND_MAX_SILENCE_GAP_MS * s.fs) / 1000) {
			// Frames already queued past `end` (silence of this run) are trimmed at the finish.
			const end = file.gapFrom
			s.next = to
			file.endSample = Math.min(file.endSample ?? end, end)
			file.cut = "source-lost"
			s.seg.abort()
			s.pendingStart = null
			return
		}
		const silence = new Int16Array(
			Math.round((missing * ANALOG_AUDIO_RATE_HZ) / s.fs),
		)
		// The fingerprint excludes the fill's frames (outputFrameIndex = file.frames before it).
		if (file.copyGaps !== null && silence.length > 0) {
			if (file.copyGaps.length >= COPY_GAPS_MAX) file.copyGaps = null
			else
				file.copyGaps.push({
					from: file.frames,
					to: file.frames + silence.length,
				})
		}
		// The tone detectors and the class evidence hear the fill as before (every keep, class and
		// admission decision counts it), marked as gap: a block holding it is never quiet and a
		// file with any reads no "No tone heard" (gapSamples, toneFactOf).
		this.enqueue(s, file, { pcm: silence, tone: silence, gap: true }, to)
		s.next = to
	}

	private framesAt(s: Session, file: FileState, sample: number): number {
		return Math.max(
			0,
			Math.round(((sample - file.startSample) * ANALOG_AUDIO_RATE_HZ) / s.fs),
		)
	}

	/** Frames this session holds in memory, over every file not written yet. */
	private buffered(s: Session): number {
		let n = 0
		for (const f of s.files) n += f.queue.length
		return n
	}

	private enqueue(s: Session, file: FileState, f: Frames, to?: number): void {
		if (f.pcm.length === 0) return
		if (this.buffered(s) + f.pcm.length > WIDEBAND_MAX_BUFFERED_FRAMES) {
			// Unclassed for a minute, or the writer is not keeping up: this file is lost.
			this.refuse(s, "discarded:buffer-full")
			return
		}
		file.queue.push(f.pcm)
		file.unjudged.push(f)
		file.frames += f.pcm.length
		if (to !== undefined) file.positions.add(file.frames, to)
	}

	/**
	 * The gate and the CTCSS bank hear the produced frames up to `until` (a frame index of the
	 * file), as soon as no late track report can change the spans there. A file that sounds like
	 * voice is admitted; a session never voiced that heard WIDEBAND_QUALIFY_FRAMES of in-track
	 * audio in a file without it ends and is refused.
	 */
	private judge(s: Session, file: FileState, until: number): void {
		// A cut can reach the final judgment through finishFile as well as drain.
		if (
			this.closeDeadline !== Infinity &&
			!s.classed &&
			s.observations.size === 0 &&
			this.clock() >= this.closeDeadline
		) {
			this.discard(s, unclassedCode(s))
			return
		}
		while (file.judged < until && file.unjudged.length > 0) {
			const head = file.unjudged[0]!
			const n = Math.min(head.pcm.length, until - file.judged)
			if (n === head.pcm.length) file.unjudged.shift()
			else
				file.unjudged[0] = {
					pcm: head.pcm.subarray(n),
					tone: head.tone?.subarray(n) ?? null,
					gap: head.gap === true,
				}
			if (head.tone !== null) this.toneFrames(s, file, head, n)
			if (s.classed) file.judgedSpeech = null
			else file.judgedSpeech?.push(head.pcm.subarray(0, n))
			if (s.discoveryId !== null) file.proofSpeech = null
			else file.proofSpeech?.push(head.pcm.subarray(0, n))
			this.gateFrames(s, file, file.judged, head.pcm.subarray(0, n))
			file.judged += n
		}
		if (file.gate.voiced) {
			if (!s.qualified) {
				this.decide(s, "voiced")
				this.forgetRestarts(s)
			}
			s.qualified = true
			if (!s.classed) this.classByTone(s, file.toneClass?.result() ?? null)
			if (!s.classed) this.classBySpeech(s, file)
			this.admit(s, file)
		} else if (
			!s.qualified &&
			file.heard >= WIDEBAND_QUALIFY_FRAMES &&
			!file.finishing
		) {
			// Not voice after 8 s in the track: a carrier, not a transmission worth a slot. A
			// session already voiced (a pause, or a 120 s roll-over) keeps its conversation.
			this.refuse(s, "discarded:unvoiced", true)
			return
		}
		if (s.done || s.classed || !s.digital || file.finishing) return
		const expired = digitalExpiry(s.qualified, s.inTrack)
		if (expired !== null) this.expireDigital(s, expired)
	}

	/**
	 * A spectrally digital shadow not voiced or not classed in its window (or a hopeless or stale
	 * one that yielded, `evicted`): discarded, and its observations start no other shadow in this
	 * visit (`digitalExpired`, which also counts the visits that ended unclassed for
	 * WIDEBAND_EXPIRED_STALE); a later snapshot classed analog-fm, or one of a later visit, still
	 * starts a recording for them.
	 */
	private expireDigital(s: Session, code: ScannerRecorderDecision): void {
		const ids = [...s.observations]
		this.refuse(s, code, true)
		const visit = visitKey(s)
		const unclassed = code === "discarded:unvoiced" ? 0 : 1
		for (const id of ids) {
			this.refused.delete(id)
			const before = this.digitalExpired.get(id)?.unclassed ?? 0
			this.digitalExpired.delete(id)
			this.digitalExpired.set(id, { visit, unclassed: before + unclassed })
			if (this.digitalExpired.size > MAX_REMEMBERED) {
				const oldest = this.digitalExpired.keys().next()
				if (oldest.done !== true) this.digitalExpired.delete(oldest.value)
			}
		}
	}

	/**
	 * A shadow's own audio classes it analog-fm, for this recorder only (`toneOnly`): voice (the
	 * gate passed) and `toneHz`, the file's ToneClassEvidence verdict (speech over a stable
	 * standard CTCSS tone at an encoder's level, tone-class.ts). The spectrum alone may read a
	 * weak or low-deviation NFM over as a narrow digital class (gmsk-narrow, fsk4-6k25,
	 * ook-burst) for its whole length. The class publishes no tone evidence (onSettled), and a
	 * later `nonAnalog` still discards the session (classify, updateParked). Called on every
	 * judged turn of a voiced, unclassed session (a 50-entry scan), so the class lands at most one
	 * judging step after the evidence holds.
	 */
	private classByTone(s: Session, toneHz: number | null): void {
		if (toneHz === null || s.classed || s.done) return
		this.classByOwnAudio(s)
	}

	/**
	 * The second own-audio class, next to the tone (docs/engineering/scanner-rules.md#own-audio-class): a voiced
	 * shadow with no tone is classed analog-fm (`toneOnly` and `speechOnly`) when, in this order
	 * (cheapest first, the prior read last): its owner's latest snapshot has no digital spectral
	 * class (`digital` false: carrier, unknown or analog-fm), it was not admitted under a strong
	 * prior (`toneRequired` false), the file so far reads strong speech (speech-content.ts
	 * strongSpeech: 3 s or more, a 15 dB range, a 0.05 periodic share), no strong prior stands now
	 * and no backed digital class was seen on the owner (admissionVerdict null with
	 * DigitalClassLedger's reading), and the channel's analog trials heard voice
	 * (recording-verdict.ts trialsVoiceChannel: 10 or more heard and 30 % or more of the
	 * attempts). Each file is checked again over the whole file at its finish (finishOrHold).
	 * The meter is read only from its first whole window (SPEECH_WINDOW_FRAMES): earlier reads
	 * would measure partial windows strongSpeech must never see. After a refusal by the prior the
	 * prior is read again only WIDEBAND_SPEECH_PRIOR_RETRY_FRAMES judged frames later.
	 */
	private classBySpeech(s: Session, file: FileState): void {
		if (s.classed || s.done || s.digital || s.toneRequired) return
		const meter = file.judgedSpeech
		if (meter === null || meter.frames < SPEECH_WINDOW_FRAMES) return
		if (file.judged < file.speechPriorAt) return
		if (!strongSpeech(meter.result())) return
		const [prior, backedClass, now] = this.priorOf(s.discoveryId)
		if (
			backedClass ||
			admissionVerdict(prior, backedClass, now) !== null ||
			!trialsVoiceChannel(prior)
		) {
			file.speechPriorAt = file.judged + WIDEBAND_SPEECH_PRIOR_RETRY_FRAMES
			return
		}
		this.classByOwnAudio(s, true)
	}

	/** Classes `s` by its own audio (classByTone, or classBySpeech when `speech`). */
	private classByOwnAudio(s: Session, speech = false): void {
		s.classed = true
		s.toneOnly = true
		s.speechOnly = speech
		// Voice evidence of the joined observations on the air (ownVeto never refuses them with
		// an owner vetoed later).
		const prior = () => this.priorOf(s.discoveryId)[0]
		for (const [id, a] of s.activity)
			if (a.open) noteJoinedVoice(s, id, a.last, WIDEBAND_JOINS_KEPT, prior)
		this.decide(s, "classed")
		for (const f of [...s.files]) this.admit(s, f)
	}

	/**
	 * Freeze the activity bounds when judged. Reuse the consumed queue entry for its
	 * in-track twin. A later write may drop either end, even after the session closed.
	 */
	private toneFrames(
		s: Session,
		file: FileState,
		head: Frames,
		n: number,
	): void {
		const perFrame = s.fs / ANALOG_AUDIO_RATE_HZ
		const from = Math.max(
			0,
			Math.ceil((s.onset - file.startSample) / perFrame) - file.judged,
		)
		const to = Math.min(
			n,
			Math.floor((s.lastActive - file.startSample) / perFrame) +
				1 -
				file.judged,
		)
		if (from >= to) return
		const tone = head.tone!
		file.provisionalTones?.push(
			tone,
			from,
			to,
			head.gap === true,
			file.toneClass,
		)
		head.toneAt =
			file.judged + from + Math.round(file.headTrimSamples / perFrame)
		if (from !== 0 || to !== tone.length) head.tone = tone.subarray(from, to)
		file.toneRuns.push(head)
	}

	/** Consume only the in-track part of this bounded write. Never replay a file at finish. */
	private writtenToneFrames(
		s: Session,
		file: FileState,
		written: number,
		count: number,
	): void {
		const from =
			written + Math.round((file.headTrimSamples * ANALOG_AUDIO_RATE_HZ) / s.fs)
		const to = from + count
		const detectors = (file.writtenTones ??= new FileTones())
		while (file.toneRuns.length > 0) {
			const run = file.toneRuns[0]!
			const start = run.toneAt!
			if (start >= to) break
			const tone = run.tone!
			detectors.push(
				tone,
				Math.max(0, from - start),
				Math.min(tone.length, to - start),
				run.gap === true,
				null,
			)
			if (start + tone.length > to) break
			file.toneRuns.shift()
		}
	}

	/**
	 * Voice gate input: the judged frames inside a joined track's span, trimmed by
	 * WIDEBAND_GATE_EDGE_TRIM_MS at both ends (an open track runs to now). Pre-roll, hang and the
	 * noise between joined transmissions stay out: squelch-open noise is not a carrier's audio.
	 * Once the session is voiced the same frames feed its VoiceOnAirMeter (the per-transmission
	 * voice signal of recordingActive) for as long as it runs; before, only the file gate filters
	 * them, and the end of its qualifying window is the first voiced window (`voiceAt`), so each
	 * frame runs through one voice filter chain only. No allocation per chunk: the mask is the
	 * session's, and runs are passed as ranges, not views.
	 */
	private gateFrames(
		s: Session,
		file: FileState,
		first: number,
		pcm: Int16Array,
	): void {
		const perFrame = s.fs / ANALOG_AUDIO_RATE_HZ
		const from = file.startSample + first * perFrame
		for (const [id, a] of s.activity)
			if (!a.open && a.last < from) s.activity.delete(id)
		if (pcm.length === 0) return
		s.judgedTo = Math.max(s.judgedTo, from + pcm.length * perFrame)
		const trim = (WIDEBAND_GATE_EDGE_TRIM_MS * s.fs) / 1000
		if (s.mask.length < pcm.length) s.mask = new Uint8Array(pcm.length)
		const mask = s.mask
		mask.fill(0, 0, pcm.length)
		for (const a of s.activity.values()) {
			const lo = Math.max(0, Math.ceil((a.start + trim - from) / perFrame))
			const hi = a.open
				? pcm.length
				: Math.min(
						pcm.length,
						Math.floor((a.last - trim - from) / perFrame) + 1,
					)
			if (hi > lo) mask.fill(1, lo, hi)
		}
		let i = 0
		while (i < pcm.length) {
			if (mask[i] === 0) {
				i++
				continue
			}
			let j = i
			while (j < pcm.length && mask[j] === 1) j++
			s.inTrack += j - i
			const evidence = file.toneClass
			if (evidence !== null && (!s.classed || s.toneOnly)) {
				// classByTone's speech test: the same in-track runs, a break resets its meter (also
				// once classed by it: the whole file is checked again when it finishes).
				const runFrom = from + i * perFrame
				evidence.speechRun(
					pcm,
					i,
					j,
					runFrom - evidence.speechTo > perFrame / 2,
				)
				evidence.speechTo = from + j * perFrame
			}
			let k = i
			if (!file.gate.voiced) {
				k += file.gate.push(pcm, i, j)
				file.heard += k - i
				s.heard += k - i
				// The first voiced window ends here (the gate latched at frame k).
				if (file.gate.voiced) s.voiceAt = from + k * perFrame
			}
			// A session voiced in an earlier file meters every frame (its new file's gate runs too,
			// until that file is voiced); otherwise the meter starts where the gate latched.
			const m = s.qualified ? i : k
			if ((s.qualified || file.gate.voiced) && m < j) {
				const runFrom = from + m * perFrame
				// A run that does not continue the last one (another track, after a gap or a trim,
				// or the first after the gate latched): no meter window joins the two.
				if (runFrom - s.meterTo > perFrame / 2) s.meter.reset()
				const voicedTo = s.meter.push(pcm, m, j)
				if (voicedTo > 0) {
					const at = from + voicedTo * perFrame
					s.quietGap = Math.max(s.quietGap, at - (s.voiceAt ?? at))
					s.voiceAt = at
				}
				s.meterTo = from + j * perFrame
			}
			i = j
		}
	}

	/** Pushes queued, judged frames older than `until` (a sample index), one bounded push at a time. */
	private flush(s: Session, file: FileState, until: number): void {
		if (!file.ready || file.writing || file.failed) return
		const written = file.frames - file.queue.length
		// A partial push commits the whole slice's input. Keep a slice
		// crossing the analysis boundary queued so finishFile can trim it.
		const run = file.finishing
			? undefined
			: s.privacy.runAt(Math.max(file.positions.from, s.onset))
		const allowed = Math.min(
			run && (until <= run.to || run.to === s.privacy.through)
				? file.positions.framesThrough(run.to)
				: file.frames,
			file.judged,
			this.framesAt(s, file, until),
			file.endSample === null
				? Number.POSITIVE_INFINITY
				: this.framesAt(s, file, file.endSample),
		)
		if (Math.min(PUSH_FRAMES, allowed - written) <= 0) return
		const handle = file.handle
		if (handle === null) return
		if (file.headTrimmedMs === null) {
			// The trim reads its whole search window: the first write waits until the queue holds it
			// (at most onsetSearchSamples − the 1 s holdback more, once per file) or the file ends.
			if (
				file.queue.length <
					onsetSearchSamples(this.deps.settings().preRollMs) &&
				file.endSample === null &&
				!file.finishing
			)
				return
			this.trimHead(s, file)
			this.flush(s, file, until)
			return
		}
		const budget = Math.min(PUSH_FRAMES, allowed - written)
		const chunk = file.queue.take(budget)
		this.writtenToneFrames(s, file, written, chunk.length)
		// The trim's faded head was heard unfaded (trimHead): the meter skips it here.
		const skip = Math.min(file.speechSkip, chunk.length)
		file.speechSkip -= skip
		if (!file.speechFed)
			file.speech.push(skip === 0 ? chunk : chunk.subarray(skip))
		file.writing = true
		handle.push(chunk).then(
			() => {
				file.writing = false
				if (file.failed) return
				if (s.file === file && !s.done) this.wake(s)
				else if (file.finishing) this.completeFinish(s, file)
			},
			() => {
				file.writing = false
				if (file.failed) return
				file.failed = true
				// Its decision comes with the receipt (onSettled): the push fails the same way whether the
				// disk failed or the store already cancelled the operation, which only the receipt tells.
				file.pushFailed = true
				if (s.file === file && !s.done) {
					for (const id of s.observations) remember(this.refused, id)
					this.cancelSession(s, "cancelled")
				}
				// A finishing file (finishFile cleared s.file): the session goes on.
				else handle.cancel("cancelled")
			},
		)
	}

	/**
	 * Once per file, before its first write (onset-trim.ts): drops the open-squelch static before
	 * the carrier quiets from its head, keeping at most 150 ms of it before the measured onset, and
	 * fades the first 20 ms written in (also with no trim). A roll-over part (it continues a voice) is
	 * neither trimmed nor faded; a file holding a filled input gap (gap frame indexes already given)
	 * or one whose head the ring no longer held (headCut: its onset may be gone) is only faded. The
	 * dropped frames leave the queue and, when not judged yet, `unjudged` (the gate and provisional
	 * class keep what they heard; the file detectors see only the frames actually written).
	 * The speech measure (`speech`)
	 * hears them here, and the head unfaded (its write skips it, `speechSkip`): it measures the
	 * untrimmed audio, so its speech readings do not depend on the trim, and the copy fingerprint (its
	 * envelope) starts where the file opened. `startSample` moves past them, so `startedAt` and the
	 * copy span (captured again here when the file already ended) are the first written sample;
	 * the decode check, the snapshot class and the fingerprint read the opening start. One pass
	 * over at most ONSET_MAX_SEARCH_SAMPLES samples.
	 */
	private trimHead(s: Session, file: FileState): void {
		let cut = 0
		if (!file.rollOver && !file.inputGap && !file.headCut) {
			const search = onsetSearchSamples(this.deps.settings().preRollMs)
			cut = onsetTrim(file.queue.peek(search), search).cutSamples
		}
		if (cut > 0) {
			// The meter hears what is cut (the verdict never depends on the trim).
			const dropped = file.queue.take(cut)
			if (!file.speechFed) file.speech.push(dropped)
			file.frames -= cut
			file.positions = file.positions.suffix(
				cut,
				Math.ceil((s.fs * WIDEBAND_SLICE_MS) / 1000),
			)
			let unjudged = cut - file.judged
			file.judged = Math.max(0, file.judged - cut)
			while (unjudged > 0 && file.unjudged.length > 0) {
				const head = file.unjudged[0]!
				const n = Math.min(head.pcm.length, unjudged)
				if (n === head.pcm.length) file.unjudged.shift()
				else
					file.unjudged[0] = {
						pcm: head.pcm.subarray(n),
						tone: head.tone?.subarray(n) ?? null,
						gap: head.gap === true,
					}
				unjudged -= n
			}
			const moved = (cut * s.fs) / ANALOG_AUDIO_RATE_HZ
			file.startSample += moved
			file.headTrimSamples = moved
			// A file that ended before its first write had its copy span taken from where it opened:
			// taken again from its first written sample, the fingerprint's start (noteKept).
			if (file.copyEnd !== null) this.captureCopyEnd(s, file, file.copyEnd)
		}
		file.headTrimmedMs = Math.round((cut * 1000) / ANALOG_AUDIO_RATE_HZ)
		// A roll-over part continues the voice of the part before it: no fade (no click to hide).
		if (file.rollOver) return
		const head = file.queue.take(
			Math.min(ONSET_FADE_SAMPLES, file.queue.length),
		)
		// The meter hears the head unfaded, now; its write skips it (flush).
		if (!file.speechFed) {
			file.speech.push(head)
			file.speechSkip = head.length
		}
		file.queue.unshift(fadeIn(head))
	}

	/** The file reached its end sample: judge and write what belongs to it, then finish it. */
	private finishFile(s: Session, file: FileState): void {
		file.finishing = true
		// Trim only the queued tail of the current run. Never jump a hole
		// inside a call. The final check also covers anything already pushed.
		const run = s.privacy.runAt(Math.max(file.positions.from, s.onset))
		const target = file.endSample ?? s.next
		const endedAt =
			run && run.to === s.privacy.through ? Math.min(target, run.to) : target
		file.endSample = endedAt
		// Even a target inside the run can fall in a slice crossing its end.
		const endFrames = Math.min(
			this.framesAt(s, file, endedAt),
			run && endedAt <= run.to
				? file.positions.framesThrough(run.to)
				: file.frames,
		)
		this.judge(s, file, endFrames)
		if (file.failed) {
			this.revokeWaivers(s)
			if (s.file === file) s.file = null
			if (!s.done) this.dispose(s)
			return
		}
		// Only a roll-over can take frames past the end. A new call reads fresh IQ.
		const excess = Math.max(0, file.frames - endFrames)
		const carry = file.queue.takeTail(excess)
		file.frames -= carry.reduce((n, f) => n + f.length, 0)
		// Intermod overlap uses the retained PCM duration. Privacy still
		// checks the full input through endedAt and every pushed slice.
		this.captureCopyEnd(
			s,
			file,
			file.startSample + (file.frames * s.fs) / ANALOG_AUDIO_RATE_HZ,
		)
		file.unjudged.length = 0
		if (
			file.headCut &&
			(file.cut === "completed" || file.cut === "duration-limit")
		)
			file.cut = "source-lost"
		file.classTone = file.toneClass?.result(true) ?? null
		file.toneClass = null
		if (s.discoveryId !== null) file.provisionalTones = null
		if (
			s.toneOnly &&
			!s.speechOnly &&
			file.classTone === null &&
			!file.toneCarried
		) {
			// Classed by its audio only, and the whole file no longer holds the evidence (its
			// prefix did; a roll-over file carries it): discarded, one being written cancelled.
			this.endFile(s, file, "discarded:unclassed")
			file.failed = true
		}
		const next = s.pendingStart
		s.pendingStart = null
		s.file = null
		if (next !== null && !this.stopped) {
			this.openFile(s, next)
			// A backlogged advance can end the continuation before it opens.
			if (s.pendingEnd) this.applyEvents(s, [s.pendingEnd])
			const cont = s.file as FileState | null
			if (cont && file.cut === "duration-limit") cont.rollOver = true
			if (
				cont &&
				file.cut === "duration-limit" &&
				s.toneOnly &&
				!s.speechOnly &&
				!file.failed
			)
				cont.toneCarried = true
			if (cont && next >= endedAt && next <= s.next) {
				// The carried frames are samples [endedAt, s.next): keep those from `next` on (not
				// for the CTCSS bank: their tone twin is gone).
				let skip = Math.round(((next - endedAt) * ANALOG_AUDIO_RATE_HZ) / s.fs)
				cont.positions = file.positions.suffix(
					file.frames + skip,
					Math.ceil((s.fs * WIDEBAND_SLICE_MS) / 1000),
				)
				for (const part of carry) {
					if (skip >= part.length) {
						skip -= part.length
						continue
					}
					this.enqueue(s, cont, { pcm: part.subarray(skip), tone: null })
					skip = 0
				}
			} else if (cont) s.next = Math.max(s.next, next)
		}
		this.completeFinish(s, file)
		if (s.file) this.wake(s)
		else if (s.parkedUntil !== null && !s.done) this.park(s)
		else this.dispose(s)
	}

	/**
	 * A voiced shadow file a retune ended (cut epoch-changed) while some joined observation is
	 * still open: its close may bring the first analog-fm class, so it is kept, not discarded.
	 * Since a retune ends a file at its command position (Session.limit), a file whose hang would
	 * end inside the retune's settle (before the settled start, past the command) ends
	 * `epoch-changed` here too, not `completed` at the hang's end. It parks only while a joined
	 * track is still open at the command, so a quiet one is promoted by an analog-fm close only
	 * when the command lands within the track hang of the voice's end (the tracker closes a
	 * missing track 500 ms after its last active block); its receipt then counts the cut as on
	 * the air (finishFacts: the close's last sample is within WIDEBAND_CUT_ACTIVE_MS of it).
	 */
	private parkable(s: Session, file: FileState): boolean {
		return (
			!this.stopped &&
			!s.done &&
			file.cut === "epoch-changed" &&
			file.gate.voiced &&
			Number.isFinite(s.limit) &&
			s.observations.size > 0 &&
			(!s.classed || s.discoveryId === null)
		)
	}

	/**
	 * The session stops demodulating and gives its cores back; its parked files and observation
	 * mappings stay until the close, WIDEBAND_PARK_MS of stream past the epoch change, a stream
	 * or engine change, or WIDEBAND_MAX_PARKED newer parked sessions.
	 */
	private park(s: Session): void {
		const until = s.parkedUntil
		this.dispose(s, true)
		s.parkedUntil = until
		this.parked.set(s.id, s)
		if (this.parked.size > WIDEBAND_MAX_PARKED) {
			const oldest = this.parked.values().next()
			if (oldest.done !== true)
				this.dropParked(oldest.value, false, "discarded:park-expired")
		}
		if (!this.parked.has(s.id)) return
		s.untap = s.engine.tap(() => this.checkParked(s))
	}

	/** Engine write: a parked session past its time, or on a changed stream, is discarded. */
	private checkParked(s: Session): void {
		if (!this.parked.has(s.id)) return
		try {
			const engine = this.deps.engine(s.sourceId)
			if (
				engine !== s.engine ||
				engine.currentEpoch().stream !== s.stream ||
				engine.liveEdge() > (s.parkedUntil ?? Number.NEGATIVE_INFINITY)
			)
				this.dropParked(s, false, "discarded:park-expired")
		} catch (err: unknown) {
			this.warn(err)
			this.dropParked(s, false, "discarded:error")
		}
	}

	/**
	 * A snapshot (`closing`: the close) of a parked session's observation: barred (encrypted,
	 * opted out, unclean) or a definite other class discards every parked file; analog-fm with a
	 * discovery promotes them (written, cut epoch-changed); once every observation closed without
	 * that, they are discarded.
	 */
	private updateParked(
		s: Session,
		observationId: string,
		info: ClassInfo | undefined,
		barred: ScannerRecorderDecision | null,
		closing: boolean,
	): void {
		if (closing) s.observations.delete(observationId)
		if (barred !== null) {
			this.dropParked(s, true, barred)
			return
		}
		if (info !== undefined) {
			if (observationId === s.owner && info.discoveryId !== null) {
				s.discoveryId ??= info.discoveryId
				this.decisions.bindDiscovery(s.owner, info.discoveryId)
			}
			if (info.analogFm) this.snapshotClass(s, observationId)
			const owned = classVetoes(s, info)
			if (owned && observationId !== s.owner) {
				this.dropParked(s, true, "discarded:not-analog")
				return
			}
			// A parked session cannot restart a joined observation (its epoch is over): a joined
			// voice is kept whole; one without voice evidence goes with the owner's part.
			if (
				(owned ||
					s.vetoed ||
					this.ownerVeto(s, observationId === s.owner ? info : undefined) ===
						"own") &&
				ownVetoEnds(this.ownVeto(s))
			) {
				this.dropParked(s, true, "discarded:not-analog")
				return
			}
		}
		// A voiced shadow parked before its audio was judged: a finished file's own evidence.
		if (!s.classed && s.qualified)
			for (const f of s.files)
				if (f.classTone !== null) {
					s.classed = true
					s.toneOnly = true
					this.decide(s, "classed")
					break
				}
		// Promote only once every contributing observation closed: an open one's close may still
		// carry an encrypted or opted-out veto (WIDEBAND_PARK_MS bounds the wait).
		if (s.observations.size > 0) return
		// Classed and voiced with no discovery: its parked files' own audio may prove one.
		if (s.classed && s.discoveryId === null && s.qualified) {
			if (this.proveVoice(s, [...s.files]))
				for (const f of s.files) this.adoptProofSpeech(f)
			if (!this.parked.has(s.id)) return
		}
		if (s.classed && s.discoveryId !== null) {
			this.unpark(s)
			for (const id of s.observations)
				if (this.byObservation.get(id) === s.id) this.byObservation.delete(id)
			for (const f of [...s.files]) this.admit(s, f)
			// Admission failures already have their decision (refused:store, store-backlog).
			for (const f of [...s.files])
				if (f.handle === null && !s.waiting.includes(f)) {
					f.failed = true
					s.files.delete(f)
					this.endFile(s, f, this.unwrittenCode(s, f))
				}
			return
		}
		this.dropParked(
			s,
			true,
			s.classed ? "discarded:no-discovery" : "discarded:unclassed",
		)
	}

	private unpark(s: Session): void {
		this.parked.delete(s.id)
		s.untap()
		s.untap = () => undefined
		s.parkedUntil = null
		this.publishTones(s)
	}

	/** Discards a parked session's files (nothing of them was written). */
	private dropParked(
		s: Session,
		refuse: boolean,
		code: ScannerRecorderDecision,
	): void {
		if (!this.parked.has(s.id)) return
		this.unpark(s)
		const dropped: FileState[] = []
		for (const f of [...s.files])
			if (f.handle === null) {
				f.failed = true
				s.files.delete(f)
				dropped.push(f)
			}
		this.terminate(s, dropped, code)
		s.waiting.length = 0
		this.revokeWaivers(s)
		for (const id of s.observations) {
			if (this.byObservation.get(id) === s.id) this.byObservation.delete(id)
			if (refuse) remember(this.refused, id)
		}
	}

	/** Writes the rest of a finishing file's queue, then finishes its operation. */
	private completeFinish(s: Session, file: FileState): void {
		// The last chance before the file is finalized: a decode of its discovery (or of the one it
		// was merged into) during its air time may have arrived after the last snapshot. One
		// arriving after the finish was asked no longer discards (the file is being finalized),
		// and neither does one of a joined other transmission (its join ends the session).
		const veto =
			file.failed || file.finishAsked
				? null
				: s.vetoed
					? "own"
					: this.ownerVeto(s, undefined)
		if (veto !== null)
			file.spans?.delete(veto === "own" ? s.owner : veto.joined)
		if (veto === "own") {
			// A joined voice is never discarded with the owner's part (ownVeto).
			const own = this.ownVeto(s)
			if (ownVetoEnds(own) && !s.done && !this.parked.has(s.id)) {
				// Every file of the live session goes (refuse cancels this one too); the joined
				// observations after the owner start their own session (splitAtVoice).
				this.splitAtVoice(s, own)
				return
			}
			// Only files overlapping a joined voice (keep), or past the owner's part (split).
			if (
				own.kind === "refuse" ||
				(own.kind === "keep" && !fileOverlaps(file, own.from, own.until)) ||
				(own.kind === "split" &&
					file.endSample !== null &&
					file.endSample <= own.at)
			) {
				this.endFile(s, file, "discarded:not-analog")
				file.failed = true
			}
		}
		if (file.failed) {
			this.fileLost(s)
			file.handle?.cancel("cancelled")
			s.files.delete(file)
			// Every failure notes its decision; this only guards a file that would end without one.
			if (file.handle === null) this.endFile(s, file, "discarded:aborted")
			return
		}
		if (file.handle === null) {
			// Never admitted: every frame was judged, so this is the last chance. A file too short
			// for one gate window is judged on all of it.
			if (file.gate.conclude()) {
				if (!s.qualified) {
					this.decide(s, "voiced")
					this.forgetRestarts(s)
				}
				s.qualified = true
			}
			this.admit(s, file)
			// A failed admission (refused:store, store-backlog) already noted the file's decision.
			if (file.failed) return
			if (file.handle === null && !s.waiting.includes(file)) {
				if (this.parkable(s, file)) {
					// A retune ended it before its class: kept for the close (finishFile parks).
					s.parkedUntil =
						s.parkFrom + Math.round((WIDEBAND_PARK_MS * s.fs) / 1000)
					return
				}
				// Voiced and classed with no discovery: its own audio may prove one (voice proof).
				if (
					file.gate.voiced &&
					s.classed &&
					s.discoveryId === null &&
					this.proveVoice(s, [file])
				) {
					// The proof's ingest ran the store's listeners: the file or its live session may
					// have ended meanwhile (a parked session is disposed already: its files go on).
					if (s.done && !this.parked.has(s.id) && !file.failed)
						file.failed = true
					if (file.failed) {
						this.completeFinish(s, file)
						return
					}
					this.adoptProofSpeech(file)
					this.admit(s, file)
					if (file.failed) return
					if (file.handle !== null || s.waiting.includes(file)) return
				}
				// Not voiced, never classed or no discovery: nothing was written, nothing is kept.
				file.failed = true
				this.fileLost(s)
				s.files.delete(file)
				const code = this.unwrittenCode(s, file)
				this.endFile(s, file, code)
				// A 120 s file without voice: the session ends (its continuation, if any, with it).
				if (file.cut === "duration-limit" && !s.done) this.refuse(s, code)
			}
			// Admitted: the readiness handler resumes the finish (or a failure cancels).
			return
		}
		if (!file.ready || file.writing) return // the readiness handler resumes it, as above
		if (file.queue.length > 0) {
			this.flush(s, file, Number.POSITIVE_INFINITY)
			return
		}
		// The tail can have been judged and then cut at a late veto. None of its
		// unwritten runs count, even if they contained a complete DCS code.
		file.toneRuns.length = 0
		if (file.writtenTones !== null) {
			file.toneHz = file.writtenTones.bank.result()
			file.toneCoverage = file.writtenTones.coverage(
				file.classTone !== null || file.toneCarried,
			)
			file.writtenTones = null
		}
		file.provisionalTones = null
		// The session's last file so far may wait for its verdict (a later file ends the wait).
		this.finishOrHold(
			s,
			file,
			this.stopped || s.file !== null || s.waiting.length > 0,
		)
	}

	/**
	 * Finishes a written file, discards it, or holds it provisional until its discovery's verdict
	 * settles (recording-verdict.ts finishVerdict; `final`: no more holding). A held file keeps
	 * its operation, so nothing is listed or kept by anyone before its grace ends.
	 */
	private finishOrHold(
		s: Session,
		file: FileState,
		final: boolean,
		expired = false,
		deadline?: number,
	): void {
		if (
			file.handle === null ||
			file.failed ||
			this.held.has(file) ||
			this.checking.has(file)
		)
			return
		const { bar, covered, to, until } = this.coverage(s, file)
		const { through, drainedAt, evidenceDrained } = s.privacy
		const awaitingEvidence = !evidenceDrained && through < until
		if (
			awaitingEvidence &&
			(s.privacy.drainFailed || this.deps.engine(s.sourceId) !== s.engine)
		)
			expired = true
		const nowMs = this.clock()
		const ready =
			drainedAt === null
				? Infinity
				: drainedAt + Math.ceil(1000 * Math.min(1, (until - through) / s.fs))
		const waiting = awaitingEvidence && nowMs < ready
		if (!bar && !expired && waiting && !this.stopped) {
			const run = this.deps.timer ?? graceTimer
			const limit = deadline ?? nowMs + 2000
			const delay = Math.min(2000, Math.ceil(Math.min(ready, limit) - nowMs))
			const cancel = run(delay, () => this.resume(file, ready > limit))
			this.checking.set(file, { s, until, deadline: limit, cancel })
			return
		}
		if (bar || !covered || expired || waiting || !Number.isFinite(until)) {
			this.endFile(s, file, bar ?? "discarded:aborted")
			file.failed = true
			file.handle.cancel("cancelled")
			return
		}
		if (
			s.speechOnly &&
			file.classTone === null &&
			!strongSpeech(file.speech.result())
		) {
			// Classed by strong speech so far (classBySpeech), and the whole file no longer reads it.
			this.endFile(s, file, "discarded:not-speech")
			file.failed = true
			this.fileLost(s)
			file.handle.cancel("cancelled")
			return
		}
		const [prior, backedClass, now] = this.priorOf(s.discoveryId)
		const room = provisionalRoom(this.limitOn(s.sourceId, s.fs).limit)
		// Where the file opened (before its head trim): a decode of the trimmed head is its own too.
		const opened = file.startSample - file.headTrimSamples
		const label = notVoiceDecode(this.deps.decodedLabel, s.discoveryId)
		const airStart = this.airStart(s.engine, s.fs, opened)
		const decodedOwn = fileDecodedOwn(
			label,
			s.owner,
			airStart,
			this.wallAt(s.engine, s.fs, Math.max(s.onset, opened)),
		)
		// A classed session's roll-over: only a no-voice channel's speech check (finishPath).
		const speech = file.classTone === null ? file.speech.result() : null
		// Recording admission: a file classed by its own tone is never measured as noise (kept).
		const admission = fileAdmission(
			speech,
			file.speech,
			this.deps.settings().admission?.enabled ?? true,
			"recording",
		)
		// The file's tone fact, built once: the verdict reads it and the receipt freezes it.
		const toneFact = toneFactOf(file.toneHz, file.toneCoverage)
		const toned = toneFact.tone !== undefined && toneFact.tone !== null
		const joined = file.heldJoin ?? joinedVoiceOf(s, file)
		const ownTone = file.toneHz !== null || file.toneCarried
		const path = this.deps.voicePrior
			? finishPath({
					prior,
					backedClass,
					ownTone,
					// Where the file opened (before its head trim): when it opened decides, not its first write.
					snapshotClassed:
						s.classed &&
						!s.toneOnly &&
						opened < s.strongFrom + s.vetoFrom - s.onset,
					decodedOwn,
					...joined,
					indexedOnHold: file.heldJoin !== undefined,
					...speechReadings(speech),
					rollOver: file.rollOver && s.classed,
					ownObservationId: s.owner,
					admission,
					// A decoded CTCSS or DCS tone (the facts' tone object): never noise.
					decodedTone: toned,
					final: final || s.hasSuccessor === true || room === 0,
					now,
				})
			: null
		const verdict = path?.verdict ?? "finish"
		if (verdict !== "finish" && verdict !== "hold") {
			const noise =
				verdict === "discarded:noise" && path !== null && speech !== null
					? noiseFacts(path, speech, s)
					: undefined
			if (noise !== undefined && path !== null && speech !== null)
				this.log.info(
					noiseLog(path, speech, file, s),
					"Analog file discarded as noise",
				)
			this.endFile(s, file, verdict)
			file.failed = true
			this.fileLost(s)
			// A noise file's audio goes to the noise quarantine (reversible), any other is deleted.
			if (noise !== undefined) {
				// Keep the full written span: writtenTo stops counting a failed file.
				const from = Math.floor(file.positions.from)
				const veto = new AbortController()
				s.privacy.recalls.set(file, () => {
					if (s.privacy.conflict(s.targetHz, from, to)) veto.abort()
				})
				file.handle.cancel("cancelled", noise, veto.signal)
			} else file.handle.cancel("cancelled")
		} else if (verdict === "hold") {
			if (
				prior?.observationProof &&
				joinedOtherKnownVoice(prior, joined.joinedVoice, joined.joinedVoiceIds)
			)
				file.heldJoin = joined
			const run = this.deps.timer ?? graceTimer
			const cancel = run(LATE_VERDICT_GRACE_MS, () => this.release(file))
			this.held.set(file, { s, cancel })
			const mine = [...this.held].filter(([, h]) => h.s.sourceId === s.sourceId)
			if (mine.length > room) this.release(mine[0]![0])
		} else {
			// A clock only names an admitted file. It cannot bypass the
			// noise, no-voice, rollover or late verdict checks.
			const audio = recordedAudio(
				file.speech,
				speech,
				admission.quieting?.quietedPeriodicShare ?? null,
				ownTone || toned || decodedOwn,
				joined,
				prior,
				path,
			)
			if (path)
				this.log.info(
					{
						...keptLog(path, file, s),
						speechHeard: audio.speechHeard,
						headTrimmedMs: file.headTrimmedMs ?? 0,
						...(s.voiceProved ? { discoveryVia: "voice-proof" } : {}),
					},
					"Analog file kept",
				)
			// The verdict it was kept on, for its receipt (read-only: nothing decides on it),
			// computed before the finish is asked so nothing here can throw past it.
			const startedAt = wallIso(
				file.openedMs + ((file.startSample - file.openedSample) * 1000) / s.fs,
			)
			// A decode can arrive during the hold, after the last track report.
			if (decodedOwn) file.spans?.delete(s.owner)
			else if (label?.observationId && decodedSince(label, airStart))
				file.spans?.delete(label.observationId)
			const signal = this.signalOf(file, s.fs)
			const unclear = noClearVoice(
				speech,
				admission.quieting,
				decodedOwn || audio.digital,
			)
			file.finishAsked = true
			// A late bar can overlap a still-cancellable finish after disposal.
			s.privacy.recalls.set(file, () => {
				if (!file.failed && this.coverage(s, file).bar) {
					file.failed = true
					file.handle?.cancel("cancelled")
				}
			})
			void file.handle
				.finish(file.cut, {
					...this.finishFacts(s, file),
					...signal,
					possibleSpeech: audio.possibleSpeech,
					content: path?.reason === "joined-decode" ? "unknown" : audio.content,
					...(path === null ? {} : { keptBy: path.reason }),
					speechHeard: audio.speechHeard,
					...(unclear === undefined ? {} : { noClearVoice: unclear }),
					...(startedAt === null ? {} : { startedAt }),
					...(path !== null && speech !== null
						? {
								admission: noiseFacts(
									path,
									speech,
									s,
									admission.quieting?.quietedPeriodicShare,
								),
							}
						: {}),
					// The file's CTCSS answer and what its bank and DCS decoder analysed (toneFrames),
					// frozen after the last write, independent of later activity.
					...toneFact,
					...(file.txIds.length > 0 ? { txIds: [...file.txIds] } : {}),
				})
				.catch(() => undefined)
			this.noteKept(s, file, file.handle)
		}
	}

	/** Intersect each accepted track with the available input before cosmetic head trim. */
	private signalOf(
		file: FileState,
		fs: number,
	): Pick<AnalogFinishFacts, "signal" | "signalSamples"> | undefined {
		if (!file.spans || file.endSample === null) return
		const available = file.startSample - file.headTrimSamples
		let first = Infinity
		let last = -Infinity
		for (const span of file.spans.values()) {
			if (span.rejected) continue
			const from = Math.max(available, span.onset)
			const to = Math.min(file.endSample, span.last)
			if (to <= from) continue
			first = Math.min(first, from)
			last = Math.max(last, to)
		}
		if (last <= first) return
		const startedAt = wallIso(
			file.openedMs + ((first - file.openedSample) * 1000) / fs,
		)
		if (startedAt === null) return
		return {
			signal: {
				startedAt,
				durationMs: Math.round(((last - first) * 1000) / fs),
			},
			signalSamples: { start: first, end: last },
		}
	}

	/**
	 * The receipt facts of a file's end besides its cut: for a retune cut (`epoch-changed`),
	 * whether a joined track was still on the air at the cut: one still open at the finish (its
	 * close not reported, so its last report may be old: a weak carrier's reports are sparse),
	 * or cutWasActive against the newest sample a joined track was reported on, its closes
	 * included. A file that ended any other way carries none.
	 */
	private finishFacts(s: Session, file: FileState): AnalogFinishFacts {
		if (file.cut !== "epoch-changed" || file.endSample === null) return {}
		const cutAt = file.endSample
		const open = [...s.observations].some(id => {
			const span = s.activity.get(id)
			return span !== undefined && span.open && span.start <= cutAt
		})
		const lastHeard = Math.max(
			s.lastActive,
			s.ownerClosedAt ?? Number.NEGATIVE_INFINITY,
		)
		return { cutActive: open || cutWasActive(lastHeard, cutAt, s.fs) }
	}

	private resume(file: FileState, expired = false): void {
		const w = this.checking.get(file)
		if (!w) return
		this.checking.delete(file)
		w.cancel()
		const s = w.s
		this.finishOrHold(
			s,
			file,
			this.stopped || s.file !== null || s.waiting.length > 0,
			expired || this.clock() > w.deadline,
			w.deadline,
		)
	}

	/**
	 * Ends a provisional file's grace: its final verdict (finishOrHold). Its slot frees when that
	 * settles; until then nothing is evicted on its source (yielding) and a voice waits a snapshot.
	 */
	private release(file: FileState): void {
		const h = this.held.get(file)
		if (h === undefined) return
		this.held.delete(file)
		h.cancel()
		if (h.s.ops > 0) this.yielding.add(h.s)
		this.finishOrHold(h.s, file, true)
	}

	/**
	 * Voice proof (WidebandAnalogDeps.proveVoice) of a classed, voiced session with no discovery:
	 * asked only when one of `files` (voiced, not failed) passes the recorder's own checks
	 * (voiceProofBlock); true once the session has a discovery. Every refusal is logged and counted
	 * by its closed reason. The call runs the store's ingest synchronously: the caller re-reads the
	 * session and file state after it.
	 */
	private proveVoice(s: Session, files: readonly FileState[]): boolean {
		const prove = this.deps.proveVoice
		if (prove === undefined) return false
		if (s.discoveryId !== null) return true
		const voiced = files.filter(f => !f.failed && f.gate.voiced)
		// No voiced file: nothing to prove (its discard code says why).
		if (voiced.length === 0) return false
		let block: VoiceProofRefusal | null = null
		for (const f of voiced) {
			block = this.voiceProofBlock(s, f)
			if (block === null) break
		}
		if (block !== null) {
			this.proofRefused(s, block, voiced)
			return false
		}
		const answer = this.askProof(s, prove)
		if ("refused" in answer) {
			this.proofRefused(s, answer.refused, voiced)
			return false
		}
		if (s.discoveryId === null) {
			s.discoveryId = answer.discoveryId
			// Only a discovery the proof created is the proof's (each file's begin asks again); one
			// the owner already had binds as the store's own.
			s.voiceProved = answer.created
			this.decisions.bindDiscovery(s.owner, answer.discoveryId)
		}
		this.proofBound(s, answer)
		return s.discoveryId !== null
	}

	/**
	 * A proved session's file about to begin (beginOp): its discovery asked again (the owner's
	 * current one, or a new proof when it was retracted or evicted while the file waited), once
	 * per file. A refusal loses the file (`discarded:no-discovery`).
	 */
	private proofHolds(s: Session, file: FileState): boolean {
		const prove = this.deps.proveVoice
		if (prove === undefined) return true
		const answer = this.askProof(s, prove)
		if (!("refused" in answer)) {
			if (answer.discoveryId !== s.discoveryId) {
				// A re-proof (or a merge): the decisions follow the session's new discovery.
				s.discoveryId = answer.discoveryId
				this.decisions.bindDiscovery(s.owner, answer.discoveryId, true)
			}
			if (answer.created) this.proofBound(s, answer)
			return !file.failed
		}
		this.proofRefused(s, answer.refused, [file])
		if (file.failed) return false
		file.failed = true
		this.fileLost(s)
		s.files.delete(file)
		const at = s.waiting.indexOf(file)
		if (at >= 0) s.waiting.splice(at, 1)
		this.endFile(s, file, "discarded:no-discovery")
		if (s.file === file && !s.done) this.refuse(s, "discarded:no-discovery")
		return false
	}

	private askProof(
		s: Session,
		prove: NonNullable<WidebandAnalogDeps["proveVoice"]>,
	): VoiceProofAnswer {
		try {
			return prove({
				observationId: s.owner,
				sourceId: s.sourceId,
				stream: s.stream,
				epoch: s.epoch,
				tunedCentreHz: s.captureCentreHz,
				tunedSampleRateHz: s.fs,
				joinedIds: [...s.joins.keys()].reverse(),
				discoveryId: s.discoveryId,
			})
		} catch (err: unknown) {
			this.warn(err)
			return { refused: "error" }
		}
	}

	private proofRefused(
		s: Session,
		reason: VoiceProofRefusal,
		files: readonly FileState[],
	): void {
		const counts = this.proofCounts.voiceProofRefused
		counts[reason] = (counts[reason] ?? 0) + 1
		this.log.info(
			{
				observationId: s.owner,
				sourceId: s.sourceId,
				voiceProof: reason,
				...proofRefusalNumbers(s, files),
			},
			"Analog voice proof refused",
		)
	}

	private proofBound(
		s: Session,
		answer: { readonly discoveryId: string; readonly created: boolean },
	): void {
		if (answer.created) this.proofCounts.voiceProofCreated++
		else this.proofCounts.voiceProofBound++
		this.log.info(
			{
				observationId: s.owner,
				sourceId: s.sourceId,
				discoveryId: answer.discoveryId,
				...(answer.created ? { discoveryVia: "voice-proof" } : {}),
				created: answer.created,
			},
			"Analog voice proof bound a discovery",
		)
	}

	/**
	 * The recorder's checks before a voice proof of `file` (null: ask), in this order: a spur or
	 * IQ-image snapshot of the session (`artefact`); the file's own verdict on an unproven channel
	 * (finishPath with no prior and the admission on, over its whole buffered audio) would discard
	 * it (`noise`, `not-speech`; a strong-speech session's whole-file check too), or it has no
	 * measured verdict (proofContentVerdict: `noise` from 47 to 93 frames, `short` under 47 with no
	 * positive evidence); its settled centre is off
	 * every raster (`off-raster`); its intermod evidence ties it to a concurrent discovered session
	 * (`intermod`); a concurrent discovered session on its source, stream and epoch sits at its IQ
	 * mirror 2·captureCentre − hz (within mirrorToleranceHz) at least WIDEBAND_MIRROR_MARGIN_DB
	 * stronger (`mirror`). Concurrent: its span overlaps the file's, live, parked or ended
	 * (recentVoices, WIDEBAND_RECENT_VOICE_MS). Never throws (a throw reads `error`).
	 */
	private voiceProofBlock(
		s: Session,
		file: FileState,
	): VoiceProofRefusal | null {
		try {
			if (s.artefactSeen) return "artefact"
			const own = this.unprovenVerdict(s, file)
			if (own !== null) return own
			if (file.copyRaster === "off") return "off-raster"
			const from = file.startSample - file.headTrimSamples
			const to = file.endSample ?? s.next
			const others = this.concurrentVoices(s, from, to)
			const ev = file.copyIntermod
			if (ev !== null && others.some(o => intermodTiedTo(ev, o.hz)))
				return "intermod"
			const hz = settledCopyHz(file.copyHz, s.targetHz)
			const mirror = 2 * s.captureCentreHz - hz
			const tol = mirrorToleranceHz(file.copyHz.obwHz ?? s.obwHz)
			if (
				others.some(
					o =>
						Math.abs(o.hz - mirror) <= tol &&
						!(o.peakSnrDb < s.peakSnrDb + WIDEBAND_MIRROR_MARGIN_DB),
				)
			)
				return "mirror"
			return null
		} catch (err: unknown) {
			this.warn(err)
			return "error"
		}
	}

	/**
	 * The discovered sessions other than `s` on its source, stream and epoch whose span overlaps
	 * [from, to]: live and parked ones, and ended ones (recentVoices).
	 */
	private concurrentVoices(
		s: Session,
		from: number,
		to: number,
	): RecentVoice[] {
		const out: RecentVoice[] = []
		const consider = (v: RecentVoice): void => {
			if (
				v.sourceId === s.sourceId &&
				v.stream === s.stream &&
				v.epoch === s.epoch &&
				v.to >= from &&
				v.from <= to
			)
				out.push(v)
		}
		for (const o of this.sessions.values())
			if (o !== s && o.discoveryId !== null) consider(voiceOf(o))
		for (const o of this.parked.values())
			if (o !== s && o.discoveryId !== null) consider(voiceOf(o))
		const ring = this.recentVoices.get(s.sourceId)
		if (ring !== undefined) {
			pruneRecentVoices(ring, s.next)
			for (const v of ring) consider(v)
			if (ring.length === 0) this.recentVoices.delete(s.sourceId)
		}
		return out
	}

	/**
	 * The file's own verdict with no prior (finishPath on an unproven channel) over its judged
	 * audio (nothing of it was written, so its `speech` meter heard none) with the admission on
	 * (its setting only keeps files, it never creates discoveries): `noise` or `not-speech` when it
	 * would discard the file, then proofContentVerdict (`noise` or `short`) for a file it keeps
	 * unmeasured, null when a proof may be asked. It reads `proofSpeech`, fed as
	 * the file was judged (one meter read, never a pass over the buffered audio), and is kept once
	 * the file finished (`proofVerdict`: a parked session's promotion and a later begin read it
	 * again for free). A file with no such meter is `noise` (never proved on unmeasured audio).
	 */
	private unprovenVerdict(
		s: Session,
		file: FileState,
	): "noise" | "not-speech" | "short" | null {
		if (file.proofVerdict !== undefined) return file.proofVerdict
		const verdict = this.measureUnproven(s, file)
		if (file.finishing) file.proofVerdict = verdict
		return verdict
	}

	private measureUnproven(
		s: Session,
		file: FileState,
	): "noise" | "not-speech" | "short" | null {
		const meter = file.proofSpeech
		if (meter === null) return "noise"
		const measured = meter.result()
		if (s.speechOnly && file.classTone === null && !strongSpeech(measured))
			return "not-speech"
		const speech = file.classTone === null ? measured : null
		// A discovery can be proved before the first write. Its provisional reading
		// follows the original activity and never supplies the stored fact.
		const tones = file.finishing ? file.provisionalTones : null
		const hz = tones?.bank.result() ?? null
		const toneFact = toneFactOf(
			hz,
			tones?.coverage(file.classTone !== null || file.toneCarried) ?? null,
		)
		const ownTone = hz !== null || file.toneCarried
		const decodedTone = toneFact.tone !== undefined && toneFact.tone !== null
		// Always on for proof: disabling admission only keeps files, it never creates discoveries.
		const admission = fileAdmission(speech, meter, true, "proof")
		const path = finishPath({
			prior: null,
			backedClass: false,
			ownTone,
			snapshotClassed: s.classed && !s.toneOnly,
			decodedOwn: false,
			...joinedVoiceOf(s, file),
			...speechReadings(speech),
			rollOver: file.rollOver && s.classed,
			ownObservationId: s.owner,
			admission,
			decodedTone,
			final: true,
			now: this.deps.now(),
		})
		if (path.verdict !== "finish" && path.verdict !== "hold")
			return path.verdict === "discarded:not-speech" ? "not-speech" : "noise"
		// A file that survives admission still needs positive evidence or a measured verdict.
		return proofContentVerdict(speech, {
			ownTone,
			decodedTone,
			quieting: admission.quieting,
		})
	}

	/**
	 * A proved file about to be admitted: its `speech` meter becomes `proofSpeech` when that heard
	 * exactly the file's audio (finished, every frame judged, nothing trimmed or written), so the
	 * writes measure nothing again (`speechFed`). Otherwise the writes measure it as usual.
	 */
	private adoptProofSpeech(file: FileState): void {
		const meter = file.proofSpeech
		file.proofSpeech = null
		if (
			meter === null ||
			!file.finishing ||
			file.headTrimmedMs !== null ||
			file.judged !== file.frames ||
			file.queue.length !== file.frames
		)
			return
		file.speech = meter
		file.speechFed = true
	}

	/** Why a finished file that was never admitted is dropped (completeFinish). */
	private unwrittenCode(s: Session, file: FileState): ScannerRecorderDecision {
		if (!file.gate.voiced) {
			if (file.cut === "source-lost") return "discarded:source-lost"
			return file.heard < VOICE_MIN_FINAL_FRAMES
				? "discarded:too-short"
				: "discarded:unvoiced"
		}
		if (!s.classed) return unclassedCode(s)
		if (s.discoveryId === null) return "discarded:no-discovery"
		// Voiced, classed, with a discovery and still not admitted: the store did not take it.
		return "refused:store"
	}

	/**
	 * Ends every open file now (kept, cut), e.g. stream loss or shutdown; no later than `endAt`
	 * (a joined other signal's start, endAtJoin, its track last reported at `joinedLast`: +∞ while
	 * open, −∞ unknown). A join at or before the current file's start (it opened after a roll-over
	 * or a new transmission): while the joined signal was still on the air at that start, the file
	 * opened inside it and nothing of it precedes the join, so it ends at its start and is dropped
	 * as empty; when the joined signal had ended by then (or that is unknown), the file holds no
	 * audio of it and ends now, judged as usual (a voice after a short digital burst is never lost).
	 * Files before the current one are never touched. A trimmed file (trimHead) is compared from
	 * its first written sample, not where it opened: a join inside the trimmed head comes before
	 * every sample the file holds (its static was cut), so the file opened inside the joined signal
	 * as far as its audio goes; an end there would precede its first written sample.
	 */
	private endSession(
		s: Session,
		cut: AnalogCut,
		endAt = Number.POSITIVE_INFINITY,
		joinedLast = Number.NEGATIVE_INFINITY,
	): void {
		const file = s.file
		s.pendingStart = null
		if (file && !file.finishing) {
			const inside = endAt <= file.startSample && joinedLast >= file.startSample
			file.endSample = Math.min(
				file.endSample ?? s.next,
				s.sealedAt ?? Infinity,
				s.next,
				endAt > file.startSample ? endAt : Number.POSITIVE_INFINITY,
			)
			file.cut = cut
			if (file.frames === 0 || inside) {
				file.failed = true
				s.file = null
				s.files.delete(file)
				const waiting = s.waiting.indexOf(file)
				if (waiting >= 0) s.waiting.splice(waiting, 1)
				file.handle?.cancel(cut)
				this.endFile(s, file, "discarded:empty")
			} else this.finishFile(s, file)
		}
		this.dispose(s)
	}

	/** Cancels the current file (every file with `everyFile`); returns the files it ended. */
	private cancelSession(
		s: Session,
		cut: AnalogCut,
		everyFile = false,
	): FileState[] {
		const file = s.file
		s.file = null
		s.pendingStart = null
		s.seg.abort()
		const files = everyFile ? [...s.files] : file ? [file] : []
		if (everyFile) s.waiting.length = 0
		else if (file) {
			const at = s.waiting.indexOf(file)
			if (at >= 0) s.waiting.splice(at, 1)
		}
		for (const f of files) {
			if (f.failed && f.decided) continue
			f.failed = true
			f.handle?.cancel(cut)
			if (f.handle === null) s.files.delete(f)
		}
		// Files never admitted hold nothing in the store: an unadmitted finishing one goes too.
		for (const f of [...s.files])
			if (f.handle === null && !s.waiting.includes(f)) {
				f.failed = true
				s.files.delete(f)
				files.push(f)
			}
		this.revokeWaivers(s)
		this.dispose(s)
		return files
	}

	/** `keepMappings`: parked, its open observations still map to it. */
	private dispose(s: Session, keepMappings = false): void {
		if (s.done) return
		if (s.discoveryId !== null) noteRecentVoice(this.recentVoices, voiceOf(s))
		s.done = true
		s.untap()
		s.untap = () => undefined
		s.releaseCores()
		this.sessions.delete(s.id)
		if (!keepMappings)
			for (const id of s.observations)
				if (this.byObservation.get(id) === s.id) this.byObservation.delete(id)
		const w = s.endWithin
		const end =
			w === null
				? (s.sealedAt ?? s.seg.previousEnd)
				: Math.max(w.from, Math.min(s.seg.previousEnd, w.to))
		// A discarded shadow wrote nothing. Leave the prior file's floor and
		// privacy.afterBar in force, preserving parked files and explicit splits.
		if (s.classed || s.admitted || keepMappings || w !== null)
			this.rememberEnd(s, end)
		if (!keepMappings) this.publishTones(s)
	}

	/**
	 * Why the store refused a file (`handle.ready` rejected), logged at info with the error's
	 * allowlisted fields (its code: storage-cap, disk-low, ...) and, for a storage cap, which one
	 * (`cap`: bytes or count): at most once per code, error class and cap per
	 * STORE_REFUSAL_LOG_MS (60 s); all are closed sets, and past STORE_REFUSAL_CODES (16)
	 * remembered the oldest is forgotten, so the map stays bounded.
	 */
	private noteStoreRefusal(err: unknown): void {
		const fields = safeErrorFields(err)
		// Code, class and which storage cap: the byte and the count refusals share
		// SCANNER_ANALOG_STORAGE_CAP and the WaveKitError class name.
		const cap = isStorageBytesRefusal(err)
			? "bytes"
			: isStorageCountRefusal(err)
				? "count"
				: null
		const key = `${fields.code ?? ""}|${fields.type}|${cap ?? ""}`
		const now = this.deps.now()
		const last = this.storeRefusedAt.get(key)
		if (last !== undefined && now - last < STORE_REFUSAL_LOG_MS) return
		this.storeRefusedAt.delete(key)
		this.storeRefusedAt.set(key, now)
		while (this.storeRefusedAt.size > STORE_REFUSAL_CODES) {
			const oldest = this.storeRefusedAt.keys().next()
			if (oldest.done === true) break
			this.storeRefusedAt.delete(oldest.value)
		}
		this.log.info(
			{ reason: "store-refused", err: fields, ...(cap ? { cap } : {}) },
			"Wideband analog recording refused by the store",
		)
	}

	/** At most one warning a minute; never the error's untrusted text beyond safe fields. */
	private warn(err: unknown): void {
		const now = this.deps.now()
		if (now - this.warnedAt < 60_000) return
		this.warnedAt = now
		this.log.warn(safeErrorFields(err), "Wideband analog recording failed")
	}
}

/** A track flagged spur or IQ image (a voice proof is never asked for its session). */
function artefactFlag(track: TrackSnapshot): boolean {
	const flags = track.flags as TrackSnapshot["flags"] | undefined
	return flags !== undefined && (flags.iqImage || flags.spur === true)
}

/** A session as a voice proof's concurrent-voice checks read it. */
function voiceOf(s: Session): RecentVoice {
	return {
		sourceId: s.sourceId,
		stream: s.stream,
		epoch: s.epoch,
		hz: s.targetHz,
		from: s.onset,
		to: Math.max(s.lastActive, s.ownerClosedAt ?? Number.NEGATIVE_INFINITY),
		fs: s.fs,
		peakSnrDb: s.peakSnrDb,
	}
}
