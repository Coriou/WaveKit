import { createHash } from "node:crypto"
import type { RecordingFileHandle } from "../recordings/inventory.js"
import { wavHeader, WAV_HEADER_BYTES } from "./wav-writer.js"

/**
 * A separate namespace inside the existing keep-key grammar. Neither marker
 * can be a native system label. V is complete, C is cut at the sample cap.
 * The 33 character field leaves room for two 8 digit radio ids and GROUP
 * under the 91 character basename limit. The short decoder hint is only
 * for display. It never authorizes a file.
 */
const BOUND =
	/^\d{8}_\d{6}_\d{5}_([VC])\.([\w-]{7})([\w-]{12})([\w-]{12})_GROUP_TGT_[A-Za-z0-9-]{1,8}_SRC_[A-Za-z0-9-]{1,8}\.wav$/

export function boundCall(name: string) {
	const match = BOUND.exec(name)
	return match
		? { decoder: match[2]!, call: match[3]!, audio: match[4]! }
		: null
}

function digest(text: string, length: number): string {
	return createHash("sha256").update(text).digest("base64url").slice(0, length)
}

const hints = new Map<string, string>()
export function decoderHint(id: string): string {
	const seen = hints.get(id)
	if (seen !== undefined) return seen
	const hint = digest(id, 7)
	if (hints.size >= 256) hints.clear()
	hints.set(id, hint)
	return hint
}

export interface CallIdentity {
	callId?: unknown
	slot?: unknown
	startedAt?: unknown
}

/** The same inputs at production, Activity admission, reload and detail. */
export function callTag(
	decoderId: unknown,
	protocol: unknown,
	data: CallIdentity,
): string | null {
	const { callId, slot, startedAt } = data
	if (
		typeof decoderId !== "string" ||
		!decoderId ||
		typeof protocol !== "string" ||
		typeof callId !== "string" ||
		!callId ||
		typeof startedAt !== "string" ||
		!Number.isFinite(Date.parse(startedAt)) ||
		(slot != null && slot !== 1 && slot !== 2)
	)
		return null
	return digest(
		JSON.stringify([decoderId, protocol, callId, slot ?? null, startedAt]),
		12,
	)
}

export function audioDigest() {
	const hash = createHash("sha256")
	return {
		update: (bytes: Uint8Array) => {
			hash.update(bytes)
		},
		finish: () => hash.digest("base64url").slice(0, 12),
	}
}

/** Check the very handle used for the download, including after a replacement. */
export async function verifyBoundAudio(
	file: Pick<RecordingFileHandle, "read">,
	size: number,
	expected: string,
): Promise<boolean> {
	if (
		size <= WAV_HEADER_BYTES ||
		size % 2 ||
		size > 57_600_000 + WAV_HEADER_BYTES
	)
		return false
	const header = wavHeader(size - WAV_HEADER_BYTES)
	const block = Buffer.allocUnsafe(Math.min(64 * 1024, size))
	const hash = audioDigest()
	for (let at = 0; at < size; ) {
		const { bytesRead } = await file.read(
			block,
			0,
			Math.min(block.length, size - at),
			at,
		)
		if (bytesRead <= 0) return false
		const head = Math.min(bytesRead, Math.max(0, header.length - at))
		if (head && !block.subarray(0, head).equals(header.subarray(at, at + head)))
			return false
		hash.update(block.subarray(head, bytesRead))
		at += bytesRead
	}
	return hash.finish() === expected
}
