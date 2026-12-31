import type { SourceCaps } from "../config.js"
import type { DecoderInputType } from "./source-manager.js"

/** Raw decoder branches and the channelizer both consume unsigned IQ pairs. */
export function decoderInputMismatch(
	input: DecoderInputType,
	caps: Pick<SourceCaps, "kind" | "format">,
): "unsupported-input-kind" | "unsupported-input-format" | null {
	if (input === "external") return null
	if (input !== caps.kind) return "unsupported-input-kind"
	if (input === "iq" && caps.format !== "U8_IQ")
		return "unsupported-input-format"
	return null
}
