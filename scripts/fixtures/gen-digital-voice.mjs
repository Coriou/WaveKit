// One short transmission per file, matching the synthetic decoder transcripts.
// All identifiers are fictional. The generators fill voice frames with seeded bits.
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { dpmrFrequency } from "./dpmr-4fsk.mjs"
import { dstarFrequency } from "./dstar-gmsk.mjs"
import { AIR_SHAPES, fmCu8 } from "./fsk-iq.mjs"
import { nxdnFrequency } from "./nxdn-4fsk.mjs"
import { p25Frequency } from "./p25-c4fm.mjs"

const out = process.argv[2] ?? "fixtures/digital-voice"
mkdirSync(out, { recursive: true })
const nxdn = { ran: 5, source: 1234, destination: 5678 }
const signals = {
	dstar: dstarFrequency({
		my: "N0CALL",
		ur: "CQCQCQ",
		rpt1: "DIRECT",
		rpt2: "DIRECT",
		suffix: "TEST",
	}),
	p25: p25Frequency(
		{ nac: 0x2a5, talkgroup: 4321, source: 1_234_567 },
		{ shape: AIR_SHAPES.p25 },
	),
	nxdn48: nxdnFrequency(nxdn, { variant: "nxdn48", shape: AIR_SHAPES.nxdn }),
	// The same wider roll-off as synthetic-frames.test.ts for NXDN96 acquisition.
	nxdn96: nxdnFrequency(nxdn, { variant: "nxdn96" }),
	dpmr: dpmrFrequency(
		{ calledId: "0001234", callingId: "0005678", colourCode: 5 },
		{ shape: AIR_SHAPES.dpmr },
	),
}
const sums = []
for (const [id, freq] of Object.entries(signals)) {
	const iq = fmCu8(freq, { sampleRateHz: 48_000, seed: 67, noise: 0.003 })
	writeFileSync(join(out, `${id}.cu8`), iq)
	sums.push(`${createHash("sha256").update(iq).digest("hex")}  ${id}.cu8`)
}
writeFileSync(join(out, "SHA256SUMS"), sums.join("\n") + "\n")
