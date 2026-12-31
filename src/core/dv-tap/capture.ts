import { z } from "zod"
import {
	DMR_SUPERFRAME_MS,
	dsdFmeTrailerWaitMs,
} from "../../decoders/builtin/dsd-fme.js"
import { callTrustAdmits } from "../../decoders/builtin/dmr-recording-gate.js"
import type { DecoderOutput } from "../../decoders/types.js"
import type { DigitalVoiceCall } from "../digital-voice.js"
import { validHz } from "../activity/provenance/resolve.js"
import { callTag } from "../dv-recorder/binding.js"
import {
	DSD_FME_DATAGRAM_FRAMES as FRAME,
	dsdFmeDatagramBytes,
	type VoiceChannels,
} from "../dsd-fme-voice-format.js"
import {
	DV_TAP_BLOCK_MAX_MS,
	DV_TAP_SETTLE_MS,
	type DvCallTap,
	type DvTapPcm,
	type DvTapCallRef,
	type RecordingOutcome,
	type RecordingLoss,
} from "./types.js"

const BLOCK = DV_TAP_BLOCK_MAX_MS * 8
// Across decoders, including ends still waiting for the other event.
const MAX_BLOCKS = Math.floor((64 * 1024 * 1024) / (BLOCK * 2))
const Output = z.object({
	callId: z.string().min(1).max(128),
	protocol: z.string(),
	slot: z.union([z.literal(1), z.literal(2)]).nullish(),
	startedAt: z.string(),
	endedAt: z.string().optional(),
	encrypted: z.boolean().optional(),
	encryptionKnown: z.boolean().optional(),
	clearEvidence: z.boolean().optional(),
	flags: z
		.object({
			encrypted: z.boolean().optional(),
			restart: z.boolean().optional(),
			timeout: z.boolean().optional(),
			retuned: z.boolean().optional(),
			wavFileUpdate: z.boolean().optional(),
		})
		.optional(),
})
type OutputData = z.infer<typeof Output>

interface Pending {
	channelHz?: number | null
	start?: OutputData
	end?: OutputData
	voice?: DigitalVoiceCall
	blocks: { pcm: Int16Array; voiced: number; arrivals: Float64Array }[]
	length: number
	cut: boolean
	lastAt: number
	/** A lone nonzero stereo side before the parser learned the slot. */
	side?: 1 | 2
	endingAt?: number
	clear?: boolean
}

/** Drop whole late datagrams and recount only the one partial block. */
function trimTail(p: Pending, cutoff: number): void {
	while (p.blocks.length) {
		const block = p.blocks.at(-1)!
		const base = (p.blocks.length - 1) * BLOCK
		let n = p.length - base
		while (n && block.arrivals[Math.floor((n - 1) / FRAME)]! > cutoff)
			n -= n % FRAME || FRAME
		if (base + n === p.length) return
		p.length = base + n
		if (!n) {
			p.blocks.pop()
			continue
		}
		block.voiced = 0
		for (let i = 0; i < n; i++) if (block.pcm[i] !== 0) block.voiced++
		return
	}
}

function* audioBlocks(p: Pending, ref: DvTapCallRef): Generator<DvTapPcm> {
	let firstSample = 0
	for (const block of p.blocks) {
		const n = Math.min(BLOCK, p.length - firstSample)
		yield {
			...ref,
			firstSample,
			pcm: n === BLOCK ? block.pcm : block.pcm.subarray(0, n),
			voiced: block.voiced,
			held: true,
			atMs: block.arrivals[0]!,
		}
		firstSample += n
	}
}

interface Channel {
	decoderId: string
	parentId?: string
	owner: "config" | "scanner" | "placement"
	channels: VoiceChannels
	calls: ReadonlyMap<number, DigitalVoiceCall>
}

/**
 * The socket identifies the decoder. A stereo side identifies a TDMA slot
 * only when the two sides differ. Never use the listener mix, or assume
 * unowned audio before an announcement is the next call. The two event
 * streams may overtake each other (the decoder holds outputs for WAV
 * lookup). Wait for both starts and both ends, with no disk spill.
 */
export class CallCapture {
	private readonly calls = new Map<string, Map<string, Pending>>()
	private blocks = 0
	private readonly maxSamples: number
	constructor(
		private readonly tap: DvCallTap,
		maxCallMs: number,
		private readonly count: (outcome: RecordingOutcome) => void,
	) {
		this.maxSamples = maxCallMs * 8
	}

	close(): void {
		for (const id of this.calls.keys()) this.reset(id)
	}

	private discard(
		id: string,
		key: string,
		reason: RecordingLoss | null = "noEnd",
	): void {
		const calls = this.calls.get(id)
		const pending = calls?.get(key)
		if (!pending || !calls) return
		if (reason && pending.start) this.count(reason)
		this.blocks -= pending.blocks.length
		calls.delete(key)
		if (!calls.size) this.calls.delete(id)
	}

	reset(id: string): void {
		const calls = this.calls.get(id)
		if (calls) for (const key of calls.keys()) this.discard(id, key)
	}

	private get(id: string, key: string): Pending {
		let calls = this.calls.get(id)
		if (!calls) {
			calls = new Map()
			this.calls.set(id, calls)
		}
		let pending = calls.get(key)
		if (!pending) {
			pending = { blocks: [], length: 0, cut: false, lastAt: 0 }
			calls.set(key, pending)
			// Two active slots and outstanding half-events. A missing end
			// never needs a timer and cannot hold a growing history.
			if (calls.size > 8) this.discard(id, calls.keys().next().value!)
		}
		return pending
	}

	output(channel: Channel, output: DecoderOutput): void {
		if (output.type !== "call_start" && output.type !== "call_end") return
		const id = channel.decoderId
		const parsed = Output.safeParse(output.data)
		if (!parsed.success) return this.reset(id)
		const data = parsed.data
		if (data.flags?.wavFileUpdate) return
		const p = this.get(id, data.callId)
		if (output.type === "call_start") {
			if (p.start || p.end) return this.discard(id, data.callId)
			this.count("seen")
			const held = channel.calls.get(data.slot ?? 0)
			if (held && held.callId !== data.callId) this.discard(id, held.callId)
			p.start = data
			p.channelHz = validHz(output.callBinding?.targetFrequenciesHz[0]) ?? null
			if (data.encrypted || data.flags?.encrypted)
				return this.discard(id, data.callId, "noClearance")
			if (
				callTrustAdmits(data.protocol, data) ||
				(p.voice && !p.voice.encrypted && p.voice.encryptionKnown === true)
			) {
				p.clear = true
				this.count("clear")
			}
		} else {
			if (data.flags?.restart || data.flags?.retuned)
				return this.discard(id, data.callId)
			if (
				!p.start ||
				p.end ||
				data.flags?.encrypted !== false ||
				!callTrustAdmits(data.protocol, data)
			)
				return this.discard(id, data.callId, "noClearance")
			// An adapter-held end can follow its live event by a whole
			// terminator train. All delivery skew outside that wait still counts.
			if (p.endingAt !== undefined)
				p.endingAt += dsdFmeTrailerWaitMs(output.data)
			p.end = data
			this.finish(channel, data.callId, p)
		}
	}

	voice(channel: Channel, call: DigitalVoiceCall, restart: boolean): void {
		const { decoderId: id, callId: key } = call
		const p = this.get(id, key)
		if (restart || (call.slot !== null && call.slot !== 1 && call.slot !== 2))
			return this.discard(id, key)
		if (call.encrypted) return this.discard(id, key, "noClearance")
		if (p.start && !p.clear && call.encryptionKnown === true) {
			p.clear = true
			this.count("clear")
		}
		const previous = p.voice
		if (
			previous &&
			(!previous.active ||
				previous.startedAt !== call.startedAt ||
				previous.protocol !== call.protocol ||
				(previous.slot !== null && previous.slot !== call.slot))
		)
			return this.discard(id, key)
		if (p.side && call.slot !== null && p.side !== call.slot)
			return this.discard(id, key)
		if (call.active) {
			// Replacement without an end: the displaced call has no proof.
			const displaced = channel.calls.get(call.slot ?? 0)
			if (displaced && displaced.callId !== key)
				this.discard(id, displaced.callId)
			p.voice = call
			return
		}
		if (!previous) return this.discard(id, key)
		if (call.encryptionKnown === false)
			return this.discard(id, key, "noClearance")
		p.voice = call
		this.finish(channel, key, p)
	}

	private finish(channel: Channel, key: string, p: Pending): void {
		const now = performance.now()
		p.endingAt ??= now
		const { start, voice, end } = p
		if (!end || !voice || voice.active) return
		const id = channel.decoderId
		this.discard(id, key, null)
		if (!start) return
		if (!p.length) return this.count(p.cut ? "memory" : "noSamples")
		const slot = end.slot ?? null
		const endedAtMs = Date.parse(end.endedAt ?? "")
		const startedAtMs = Date.parse(end.startedAt)
		if (
			now - p.endingAt > DV_TAP_SETTLE_MS ||
			!Number.isFinite(endedAtMs) ||
			endedAtMs < startedAtMs ||
			p.blocks[0]!.arrivals[0]! < startedAtMs - DV_TAP_SETTLE_MS ||
			p.lastAt > endedAtMs + DV_TAP_SETTLE_MS
		)
			return this.count("skew")
		if (
			start.startedAt !== end.startedAt ||
			voice.startedAt !== end.startedAt ||
			voice.endedAt !== end.endedAt ||
			start.protocol !== end.protocol ||
			voice.protocol !== end.protocol ||
			(start.slot != null && start.slot !== slot) ||
			voice.slot !== slot ||
			(end.encryptionKnown === true && voice.encryptionKnown !== true)
		)
			return this.count("noClearance")
		// Timeout ends are already backdated to the last observed line. A
		// DMR terminator can arrive one complete superframe after the RF
		// boundary. Never guess which call owns that interval.
		const cutoff =
			end.protocol === "dmr" && end.flags?.timeout === false
				? endedAtMs - DMR_SUPERFRAME_MS
				: endedAtMs
		if (p.lastAt > cutoff) {
			trimTail(p, cutoff)
			if (!p.length) return this.count("noSamples")
		}
		const decoderId = channel.parentId ?? id
		const tag = callTag(decoderId, end.protocol, end)
		if (!tag) return this.count("noClearance")
		const ref = { decoderId, callId: key, slot }
		this.tap.start({
			...ref,
			startedAtMs,
			state: "clear",
			protocol: end.protocol,
			channelKind:
				channel.owner === "scanner"
					? "probe"
					: channel.owner === "placement"
						? "placement"
						: "main",
			probeId: channel.owner === "scanner" ? id : null,
			channelHz: p.channelHz ?? null,
			binding: { tag, cut: p.cut },
		})
		const blocks = audioBlocks(p, ref)
		if (!this.tap.acceptsBlocks) for (const block of blocks) this.tap.pcm(block)
		const transferred = p.blocks.length
		this.tap.end({
			...ref,
			...(this.tap.acceptsBlocks ? { blocks } : {}),
			retainUntil: work => {
				this.blocks += transferred
				const release = () => {
					this.blocks -= transferred
				}
				void work.then(release, release)
			},
			endedAtMs,
			finalState: "clear",
			reason: "end",
			deliveredSamples: p.length,
			discardedHeldSamples: 0,
			lostSamples: 0,
		})
	}

	frame(channel: Channel, packet: Buffer): void {
		const { calls, channels, decoderId } = channel
		if (!calls.size) return
		if (packet.length !== dsdFmeDatagramBytes(channels))
			return this.reset(decoderId)
		const both = calls.get(0)
		let left = calls.get(1)
		let right = calls.get(2)
		if (channels === 1) {
			if (calls.size === 1) this.append(both ?? left ?? right, packet, 0, 2)
			return
		}
		let same = true
		for (let i = 0; i < packet.length; i += 4) {
			if (packet.readInt16LE(i) !== packet.readInt16LE(i + 2)) {
				same = false
				break
			}
		}
		if (same) {
			if (calls.size === 1) this.append(both ?? left ?? right, packet, 0, 4)
			return
		}
		if (both) {
			if (calls.size !== 1) return
			// An unplaced call can own a lone channel, never a mix.
			let l = false,
				r = false
			for (let i = 0; i < packet.length; i += 4) {
				l ||= packet.readInt16LE(i) !== 0
				r ||= packet.readInt16LE(i + 2) !== 0
			}
			if (l === r) return
			const pending = this.calls.get(decoderId)?.get(both.callId)
			if (!pending) return
			const side = l ? 1 : 2
			if (pending.side && pending.side !== side)
				return this.discard(decoderId, both.callId)
			pending.side = side
			if (l) left = both
			if (r) right = both
		}
		this.append(left, packet, 0, 4)
		this.append(right, packet, 2, 4)
	}

	private append(
		call: DigitalVoiceCall | undefined,
		packet: Buffer,
		offset: number,
		stride: number,
	): void {
		if (!call || call.encrypted) return
		const p = this.calls.get(call.decoderId)?.get(call.callId)
		if (!p?.voice?.active || p.end) return
		p.lastAt = Date.now()
		if (p.cut) return
		let block = p.blocks.at(-1)
		for (let i = offset; i < packet.length; i += stride) {
			if (p.length === this.maxSamples) {
				p.cut = true
				return
			}
			const at = p.length % BLOCK
			if (at === 0 || !block) {
				if (this.blocks >= MAX_BLOCKS) {
					p.cut = true
					return
				}
				block = {
					pcm: new Int16Array(BLOCK),
					voiced: 0,
					arrivals: new Float64Array(BLOCK / FRAME),
				}
				p.blocks.push(block)
				this.blocks++
			}
			if (i === offset) block.arrivals[at / FRAME] = p.lastAt
			const sample = packet.readInt16LE(i)
			block.pcm[at] = sample
			if (sample !== 0) block.voiced++
			p.length++
		}
	}
}
