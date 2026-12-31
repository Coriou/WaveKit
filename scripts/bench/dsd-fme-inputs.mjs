/** Synthetic discriminator samples for dsd-fme-reads.py, mono S16LE at 48 kHz. */
import {
	dmrCallDibits,
	dmrFrequency,
	dmrPlanDibits,
} from "../fixtures/dmr-4fsk.mjs"
import { dstarFrequency } from "../fixtures/dstar-gmsk.mjs"
import { AIR_SHAPES, fmAudioS16, shapeFrequency } from "../fixtures/fsk-iq.mjs"
import { nxdnFrequency } from "../fixtures/nxdn-4fsk.mjs"
import { p25Frequency } from "../fixtures/p25-c4fm.mjs"
import { ysfFrequency } from "../fixtures/ysf-c4fm.mjs"

const ids = { talkgroup: 4321, source: 1_234_567 }
const slot1 = { startMs: 0, durationMs: 1980, slot: 1, headers: 4, ...ids }
const slot2 = {
	...slot1,
	slot: 2,
	startMs: 360,
	talkgroup: 4322,
	source: 7_654_321,
}
// Give both readers the standard generator's timing lead and three idle
// burst pairs. A cold first header can be mistaken for a damaged data burst.
const lead = dmrCallDibits({ ...ids, settle: 3 }).slice(0, 480 + 3 * 288)
function repeater(overs) {
	const { dibits, symbolRate } = dmrPlanDibits(overs, {
		mode: "repeater",
		hangMs: 240,
	})
	return shapeFrequency([...lead, ...dibits], {
		symbolRate,
		rateHz: 48_000,
		...AIR_SHAPES.dmr,
		deviationHz: d => [648, 1944, -648, -1944][d],
	})
}

const nxdn = { ran: 5, source: 1234, destination: 5678, release: true }

const signals = {
	bench: dmrFrequency({ talkgroup: 1234, source: 77777, superframes: 6 }),
	dmr: repeater([slot1, slot2]),
	private: repeater([{ ...slot1, privacy: true }]),
	p25: p25Frequency({ nac: 0x2a5, ...ids }),
	ysf: ysfFrequency({ dest: "ALL", src: "N0CALL" }),
	dstar: dstarFrequency({
		rpt2: "DIRECT",
		rpt1: "DIRECT",
		ur: "CQCQCQ",
		my: "N0CALL",
		suffix: "TEST",
	}),
	nxdn48: nxdnFrequency(nxdn),
	nxdn96: nxdnFrequency(nxdn, { variant: "nxdn96" }),
}

for (const [name, signal] of Object.entries(signals))
	process.stdout.write(
		name + " " + fmAudioS16(signal).toString("base64") + "\n",
	)
