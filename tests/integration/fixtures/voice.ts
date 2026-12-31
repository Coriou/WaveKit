import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pino from "pino"
import { beforeAll, expect } from "vitest"
import { DsdFmeDecoder } from "../../../src/decoders/builtin/dsd-fme.js"
import {
	DSTAR_LINE_MS,
	checkDpmr,
	checkDstar,
	checkNxdn,
	checkP25,
	dsdInterpreter,
	replay,
	type Replay,
} from "../../helpers/synthetic-decodes.js"

interface VoiceSample {
	id: string
	mode: string
	identity: string
	check: (r: Replay) => void
}

export const voiceSamples: VoiceSample[] = [
	{ id: "dstar", mode: "auto", identity: "N0CALL", check: checkDstar },
	{ id: "p25", mode: "auto", identity: "1234567", check: checkP25 },
	{
		id: "nxdn48",
		mode: "nxdn48",
		identity: "1234",
		check: checkNxdn("nxdn48"),
	},
	{ id: "nxdn96", mode: "nxdn", identity: "1234", check: checkNxdn("nxdn96") },
	// dPMR IDs and colour are checked on one printed line. The adapter
	// correctly withholds those unverified IDs from Activity.
	{ id: "dpmr", mode: "dpmr", identity: "0005678", check: checkDpmr },
]

/** Generate once per suite and keep only the verified buffers for replay. */
export function useVoiceFiles() {
	const files = new Map<string, Buffer>()
	beforeAll(() => {
		const dir = mkdtempSync(join(tmpdir(), "wk-voice-"))
		try {
			execFileSync(process.execPath, [
				"scripts/fixtures/gen-digital-voice.mjs",
				dir,
			])
			const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8").split("\n")
			for (const { id } of voiceSamples) {
				const name = `${id}.cu8`
				const path = join(dir, name)
				if (!existsSync(path)) continue // The caller reports the missing replay.
				const iq = readFileSync(path)
				const hash = createHash("sha256").update(iq).digest("hex")
				expect(sums).toContain(`${hash}  ${name}`)
				files.set(id, iq)
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
	return (id: string) => files.get(id)
}

class Probe extends DsdFmeDecoder {
	pipeline() {
		return this.buildPipelineCommand()
	}
}

export function voiceDecoder({ mode }: VoiceSample) {
	return new Probe(
		{
			id: "dsd-fme",
			type: "dsd-fme",
			enabled: true,
			options: { mode, inputSampleRate: 48_000 },
		},
		pino({ level: "silent" }),
		{ mono: () => Date.now(), wall: () => Date.now() },
	)
}

export function checkVoice(sample: VoiceSample, lines: string[]) {
	const spacing = sample.id === "dstar" ? DSTAR_LINE_MS : undefined
	sample.check(replay(lines, voiceDecoder(sample), dsdInterpreter(), spacing))
}
