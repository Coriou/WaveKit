import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { DecoderOutput } from "../../../src/decoders/types.js"
import {
	DMR_TRAILER_HOLD_MS,
	type DsdFmeVoiceCallState,
} from "../../../src/decoders/builtin/dsd-fme.js"
import {
	createDecoder,
	LC,
	MS,
	T0,
	type CallData,
} from "./dsd-fme-call-first-helpers.js"

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(T0)
})
afterEach(() => {
	vi.useRealTimers()
})

const bs = (burst: string, slot = 1) =>
	`03:04:05 Sync: +DMR ${slot === 1 ? " [slot1]  slot2 " : "  slot1  [slot2]"} | Color Code=01 | ${burst} `

function harness() {
	const decoder = createDecoder()
	const parser = decoder as unknown as {
		handleOutputLine(line: string): void
		checkCallTimeoutAsync(): void
		endOpenCallsForRestart(now: Date): void
	}
	const ends: CallData[] = []
	const voice: DsdFmeVoiceCallState[] = []
	decoder.on("output", (o: DecoderOutput) => {
		if (o.type === "call_end") ends.push(o.data as CallData)
	})
	decoder.on("voice-call", (v: DsdFmeVoiceCallState) => voice.push(v))
	const at = (ms: number, text?: string) => {
		vi.setSystemTime(T0 + ms)
		if (text) parser.handleOutputLine(text)
		else parser.checkCallTimeoutAsync()
	}
	const over = (sync: (kind: string) => string = bs) => {
		at(0, sync("VLC"))
		at(1, LC(1))
		at(60, sync("VC1"))
		at(120, sync("VC2"))
		at(600, sync("TLC"))
		expect(voice.at(-1)).toMatchObject({
			active: false,
			encrypted: false,
			encryptionKnown: true,
		})
		expect(ends).toHaveLength(0)
	}
	return { at, over, decoder, ends, voice, parser }
}

it.each(["stop", "restart", "exit"])(
	"refuses a provisional clear end on %s",
	async action => {
		const h = harness()
		h.over()
		h.at(601, LC(1))
		if (action === "stop") await h.decoder.stop()
		if (action === "restart") h.parser.endOpenCallsForRestart(new Date())
		if (action === "exit") h.decoder.emit("exit", 1, null)
		h.at(1100)
		expect(h.ends).toMatchObject([{ encryptionKnown: false }])
		expect(h.voice.filter(v => !v.active)).toHaveLength(1)
	},
)

it("preserves the original end and clear proof when the window expires without a trailer", () => {
	const h = harness()
	h.over()
	h.at(600 + DMR_TRAILER_HOLD_MS)
	expect(h.ends).toHaveLength(0)
	h.at(601 + DMR_TRAILER_HOLD_MS)
	expect(h.ends).toMatchObject([
		{
			encryptionKnown: true,
			encrypted: false,
			endedAt: new Date(T0 + 600).toISOString(),
		},
	])
})

it("keeps a clear over when a new header starts a protected caller inside the window", () => {
	const h = harness()
	h.over()
	h.at(601, LC(1))
	h.at(605, bs("VLC"))
	h.at(606, LC(1, 9, 101, "Encrypted"))
	h.at(665, bs("VC1"))
	h.at(725, bs("TLC"))
	h.at(1000)
	expect(h.ends).toMatchObject([
		{ source: 100, encrypted: false, encryptionKnown: true },
		{ source: 101, encrypted: true },
	])
})

it.each([
	" ALG ID: 21;",
	" ALG ID: 00; KEY ID: 01;",
	LC(1, 9, 100, "SVC=0x40 (CRC ERR)"),
])("checks direct-mode trailer privacy after a clear trailer line %s", text => {
	const h = harness()
	h.over(MS)
	h.at(601, LC(1))
	h.at(602, text)
	h.at(660, MS("IDLE"))
	expect(h.ends).toMatchObject([{ encrypted: true }])
})

it("keeps both slots independent and checks a trailer naming the other slot", () => {
	const h = harness()
	h.over()
	h.at(601, bs("VLC", 2))
	h.at(602, LC(2, 9, 101, "Encrypted"))
	expect(h.ends).toHaveLength(0)
	h.at(603, LC(1, 9, 100, "Encrypted"))
	h.at(660, bs("IDLE"))
	expect(h.ends[0]).toMatchObject({ slot: 1, encrypted: true })
})

const p25 = (kind: string) => `03:04:05 Sync: +P25p1 NAC/CC: 2A5;  ${kind}`
const nx = (kind: string) =>
	`03:04:05 Sync: NXDN48  RDCH Voice  RAN 05 PF ${kind}`
it.each(["TDULC", "TDU", "TX_REL", "DISC"])(
	"withholds %s on a privacy line before the next sync",
	end => {
		const h = harness()
		const p = end.startsWith("TD")
		if (p) {
			h.at(0, p25("HDU"))
			h.at(180, p25("LDU1"))
			h.at(181, " LCW Group Voice Channel User - Group 56 Source 1234")
			h.at(360, p25("LDU2"))
			h.at(361, " LDU2 ALG ID: 0x80 KEY ID: 0x0000")
			h.at(540, p25("LDU1"))
			h.at(720, p25(end))
		} else {
			h.at(0, nx("1/4"))
			h.at(80, nx("2/4"))
			h.at(160, nx("3/4"))
			h.at(240, nx("4/4 VCALL"))
			h.at(
				241,
				" Group Call - Half Duplex 4800bps/EHR (00) - Src=1234 - Dst/TG=5678 ",
			)
			h.at(320, nx("1/4"))
			h.at(480, nx("3/4"))
			h.at(720, nx("4/4 " + end))
		}
		expect(h.voice.at(-1)).toMatchObject({
			active: false,
			encryptionKnown: true,
			encrypted: false,
		})
		expect(h.ends).toHaveLength(0)
		h.at(721, p ? " LCW Protected" : " Scrambler - Key ID 3 - ")
		h.at(1000)
		expect(h.ends).toMatchObject([{ flags: { encrypted: true } }])
		expect(h.ends[0]).not.toHaveProperty("clearEvidence")
	},
)

it("keeps a clear call if the window expired before stop and before the next timer tick", async () => {
	const h = harness()
	h.over()
	vi.setSystemTime(T0 + 601 + DMR_TRAILER_HOLD_MS)
	await h.decoder.stop()
	expect(h.ends).toMatchObject([{ encryptionKnown: true, encrypted: false }])
})

it("does not grant clearance to a terminator still buffered at child exit", () => {
	const h = harness()
	h.at(0, bs("VLC"))
	h.at(1, LC(1))
	h.at(60, bs("VC1"))
	h.at(120, bs("VC2"))
	h.decoder.emit("exit", 1, null)
	h.at(600, bs("TLC"))
	h.at(660, bs("IDLE"))
	expect(h.ends).toMatchObject([{ encryptionKnown: false }])
})

it("accepts a veto on the last millisecond of the window", () => {
	const h = harness()
	h.over()
	h.at(600 + DMR_TRAILER_HOLD_MS, LC(1, 9, 100, "Encrypted"))
	expect(h.ends).toMatchObject([{ encrypted: true }])
})

it.each([106, 400])(
	"honours matching privacy %i ms late while the end is held",
	delay => {
		const h = harness()
		h.over()
		h.at(600 + delay, LC(1, 9, 100, "Encrypted"))
		h.at(1200)
		expect(h.ends).toMatchObject([
			{
				source: 100,
				encrypted: true,
				encryptionKnown: true,
				endedAt: new Date(T0 + 600).toISOString(),
			},
		])
	},
)

it.each([
	[100, true],
	[101, false],
] as const)(
	"checks the caller on a late DMR Voice print from %i",
	(source, encrypted) => {
		const h = harness()
		h.over()
		h.at(1000, ` DMR Voice TGT: 00000009; SRC: 00000${source}; Encrypted`)
		expect(h.ends).toMatchObject([
			{ source: 100, encrypted, encryptionKnown: true },
		])
	},
)

it("ignores another slot or caller and never revises a published end", () => {
	for (const text of [LC(2, 9, 100, "Encrypted"), LC(1, 9, 101, "Encrypted")]) {
		const h = harness()
		h.over()
		h.at(706, text)
		h.at(1000, LC(1, 9, 100, "Encrypted"))
		expect(h.ends).toMatchObject([
			{ source: 100, encrypted: false, encryptionKnown: true },
		])
	}
})

it("starts a new protected caller after the window without changing the last call", () => {
	const h = harness()
	h.over()
	h.at(1000, bs("VLC"))
	h.at(1001, LC(1, 9, 101, "Encrypted"))
	h.at(1060, bs("VC1"))
	h.at(1120, bs("TLC"))
	h.at(1500)
	expect(h.ends).toMatchObject([
		{ source: 100, encrypted: false, encryptionKnown: true },
		{ source: 101, encrypted: true },
	])
})

it("checks the trailer of a repeated terminator when the first copy lost its link control", () => {
	const h = harness()
	h.over()
	h.at(660, bs("TLC"))
	h.at(706, LC(1, 9, 100, "Encrypted"))
	expect(h.ends).toMatchObject([
		{ encrypted: true, endedAt: new Date(T0 + 600).toISOString() },
	])
})

it("closes a checked direct trailer before a different caller's terminator", () => {
	const h = harness()
	h.over(MS)
	h.at(601, LC(1))
	h.at(660, MS("TLC"))
	h.at(661, LC(1, 9, 101, "Encrypted"))
	expect(h.ends[0]).toMatchObject({
		source: 100,
		encryptionKnown: true,
		encrypted: false,
	})
})

it("keeps an errored trailer open for a protected repeat after a missing copy", () => {
	const h = harness()
	h.over()
	h.at(601, LC(1, 9, 100, "(CRC ERR)"))
	h.at(720, bs("TLC"))
	h.at(721, LC(1, 9, 100, "Encrypted"))
	h.at(780, bs("IDLE"))
	expect(h.ends).toMatchObject([{ source: 100, encrypted: true }])
})
