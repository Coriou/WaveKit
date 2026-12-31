import { rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { runShell, workDir } from "../synthetic-chain.js"
import {
	checkVoice,
	useVoiceFiles,
	voiceDecoder,
	voiceSamples,
} from "./voice.js"

const readSample = useVoiceFiles()

// On a host with csdr, sox and dsd-fme, or WAVEKIT_SYNTH_IMAGE=<core image>.
for (const sample of voiceSamples) {
	it(sample.id, { timeout: 120_000 }, context => {
		const notRun = (reason: string) => {
			process.stderr.write(`${sample.id}: not run (${reason})\n`)
			context.skip(`not run: ${reason}`)
		}
		const iq = readSample(sample.id)
		if (!iq) return notRun(`${sample.id}.cu8 missing`)
		const dir = workDir(tmpdir(), sample.id)
		try {
			const file = join(dir, "in.cu8")
			writeFileSync(file, iq)
			const command = voiceDecoder(sample).pipeline()
			const r = runShell(
				`for tool in csdr sox dsd-fme; do command -v "$tool" >/dev/null || { echo "missing $tool"; exit 127; }; done; ${command}`,
				file,
				dir,
			)
			if (r.status === 127) notRun(r.lines.join(" ").trim())
			context.onTestFailed(() => {
				process.stderr.write(`${sample.id}: failed\n`)
			})
			// dsd-fme may exit nonzero at EOF. A timeout or signal never qualifies.
			expect(r.status).not.toBeNull()
			checkVoice(sample, r.lines)
			process.stdout.write(`${sample.id}: passed\n`)
		} finally {
			vi.useRealTimers()
			rmSync(dir, { recursive: true, force: true })
		}
	})
}
