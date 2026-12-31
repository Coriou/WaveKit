/**
 * dsd-fme calls in the Activity ingress: a `call_end` row carries its `callId` ref and, where the
 * recordings catalogue lists the decoder's files, its recording link; `wavFile` is stored as a
 * call file name, never a path; a file found late updates the call's row instead of adding one.
 */
import pino from "pino"
import { describe, expect, it } from "vitest"
import { createActivityIngress } from "../../../../src/core/activity/ingress.js"
import type {
	ActivityLinkOp,
	ActivityRecordingLink,
} from "../../../../src/core/activity/storage/contract.js"
import type { DecodeEnvelope } from "../../../../src/core/activity/types.js"
import type { DecoderOutput } from "../../../../src/decoders/types.js"

const NAME = "20261012_100000_12345_YSF_1A3_GROUP_TGT_9_SRC_2001.wav"
const DMR_NAME = "20261012_100000_12346_DMR_CC_1_GROUP_TGT_9_SRC_2001.wav"

function callEnd(
	data: Record<string, unknown>,
	decoder = "dsd-a",
): DecoderOutput {
	return {
		timestamp: new Date("2026-10-12T10:00:05.000Z"),
		decoder,
		type: "call_end",
		data: {
			callId: "call-1",
			protocol: "ysf",
			talkgroup: 9,
			source: 2001,
			duration: 4200,
			encryptionKnown: true,
			clearEvidence: true,
			flags: { encrypted: false },
			...data,
		},
	}
}

function setup(
	listed: (id: string) => boolean = (id: string) => id === "dsd-a",
) {
	const rows: {
		envelope: DecodeEnvelope
		recording?: ActivityRecordingLink
	}[] = []
	const ops: ActivityLinkOp[] = []
	const ingress = createActivityIngress({
		sink: (_envelope, present, recording) => {
			rows.push({
				envelope: present(),
				...(recording ? { recording } : {}),
			})
		},
		logger: pino({ level: "silent" }),
		callRecordings: listed,
		link: op => ops.push(op),
	})
	return { ingress, rows, ops }
}

const data = (e: DecodeEnvelope) => e.decodedData as Record<string, unknown>

describe("dsd-fme call recordings in the Activity ingress", () => {
	it("retains a secondary receiver binding when cleaning the recording name", () => {
		const rows: DecodeEnvelope[] = []
		const ingress = createActivityIngress({
			logger: pino({ level: "silent" }),
			sink: row => rows.push(row),
			resolveProvenance: (_id, context) => ({
				sourceId: context?.sourceId ?? "primary",
				targetFrequenciesHz: [context?.channelHz ?? 150_000_000],
				tuningTrust: "unverified",
			}),
		})
		for (const wavFile of [undefined, NAME, "invalid.wav"]) {
			const output = callEnd({ wavFile })
			Object.defineProperty(output, "provenanceBinding", {
				value: { sourceId: "secondary", channelHz: 150_100_000 },
			})
			ingress.publish("dsd-a", "dsd-fme", output)
		}
		expect(rows).toHaveLength(3)
		for (const row of rows) {
			expect(row.provenance).toMatchObject({
				sourceId: "secondary",
				frequency: { hz: 150_100_000 },
			})
			expect(JSON.stringify(row)).not.toContain("provenanceBinding")
		}
	})

	it("links a call_end row to its file and stores the file name, never the path", () => {
		const { ingress, rows } = setup()
		const output = callEnd({ wavFile: `/var/lib/wavekit/calls/${NAME}` })
		ingress.publish("dsd-a", "dsd-fme", output)
		expect(rows).toHaveLength(1)
		const row = rows[0]!
		expect(row.recording).toEqual({ id: `dsd~${NAME}`, durationMs: 4200 })
		expect(row.envelope.refs).toEqual({ callId: "call-1" })
		expect(data(row.envelope)["wavFile"]).toBe(NAME)
		expect(JSON.stringify(row.envelope)).not.toContain("/var/lib")
		// The decoder's own output is not changed (other listeners see it as emitted).
		expect((output.data as Record<string, unknown>)["wavFile"]).toBe(
			`/var/lib/wavekit/calls/${NAME}`,
		)
	})

	it("never links a dsd-fme call file whose name says DMR or no known protocol, on time or late", () => {
		const { ingress, rows, ops } = setup()
		const unnamed = "20261012_100000_12347__GROUP_TGT_9_SRC_2001.wav"
		for (const name of [DMR_NAME, unnamed]) {
			ingress.publish(
				"dsd-a",
				"dsd-fme",
				callEnd({ wavFile: `/calls/${name}` }),
			)
			ingress.publish(
				"dsd-a",
				"dsd-fme",
				callEnd({
					wavFile: `/calls/${name}`,
					flags: { encrypted: false, wavFileUpdate: true },
				}),
			)
		}
		expect(rows).toHaveLength(2)
		for (const row of rows) expect(row.recording).toBeUndefined()
		expect(ops).toEqual([])
	})

	it("never links a call whose call_end does not say it clear: P25 without encryptionKnown true and its clearEvidence marker, or encrypted; D-STAR without the field is linked", () => {
		const { ingress, rows, ops } = setup()
		const shapes: Record<string, unknown>[] = [
			{ protocol: "p25p1", encryptionKnown: undefined },
			{ protocol: "p25p1", clearEvidence: undefined },
			{ protocol: "nxdn48", clearEvidence: undefined },
			{ protocol: "p25p2" },
			{ protocol: "dmr" },
			{ protocol: "dstar" },
			{ protocol: "p25p1" },
			{ protocol: "edacs" },
			{ protocol: "m17" },
			{ encryptionKnown: false },
			{ encryptionKnown: true, flags: { encrypted: true } },
			{ encryptionKnown: true, encrypted: true },
			{ protocol: "nxdn48", encryptionKnown: undefined },
			{ protocol: "dpmr", encryptionKnown: false },
		]
		for (const shape of shapes) {
			ingress.publish(
				"dsd-a",
				"dsd-fme",
				callEnd({ wavFile: `/calls/${NAME}`, ...shape }),
			)
			ingress.publish(
				"dsd-a",
				"dsd-fme",
				callEnd({
					wavFile: `/calls/${NAME}`,
					...shape,
					flags: {
						encrypted:
							shape["encrypted"] === true ||
							(shape["flags"] as { encrypted?: boolean } | undefined)
								?.encrypted === true,
						wavFileUpdate: true,
					},
				}),
			)
		}
		expect(rows).toHaveLength(shapes.length)
		for (const row of rows) expect(row.recording).toBeUndefined()
		expect(ops).toEqual([])
		const dstar = "20261012_100000_12348_DSTAR_GROUP_TGT_0_SRC_0.wav"
		ingress.publish(
			"dsd-a",
			"dsd-fme",
			callEnd({
				wavFile: `/calls/${dstar}`,
				protocol: "dstar",
				encryptionKnown: undefined,
			}),
		)
		expect(rows.at(-1)?.recording).toEqual({
			id: `dsd~${dstar}`,
			durationMs: 4200,
		})
	})

	it("a decoder the catalogue does not list (a scanner probe) keeps the name and gets no link", () => {
		const { ingress, rows } = setup(() => false)
		ingress.publish(
			"probe-1",
			"dsd-fme",
			callEnd({ wavFile: `/scanner/probes/p1/${NAME}` }, "probe-1"),
		)
		expect(rows[0]?.recording).toBeUndefined()
		expect(data(rows[0]!.envelope)["wavFile"]).toBe(NAME)
	})

	it("stores no file name for a call not proven clear, nor for a DMR call file", () => {
		const { ingress, rows } = setup()
		const shapes: Record<string, unknown>[] = [
			{ encryptionKnown: false },
			{ protocol: "p25p1", clearEvidence: undefined },
			{ encrypted: true, flags: { encrypted: true } },
			{ protocol: "p25p2" },
			{ protocol: "dmr" },
			{ protocol: "dstar" },
			{ protocol: "p25p1" },
			{ wavFile: `/calls/${DMR_NAME}`, protocol: "dmr" },
		]
		for (const shape of shapes)
			ingress.publish(
				"dsd-a",
				"dsd-fme",
				callEnd({ wavFile: `/calls/${NAME}`, ...shape }),
			)
		expect(rows).toHaveLength(shapes.length)
		for (const row of rows) {
			expect(row.recording).toBeUndefined()
			expect("wavFile" in data(row.envelope)).toBe(false)
			expect(JSON.stringify(row.envelope)).not.toContain(NAME)
			expect(JSON.stringify(row.envelope)).not.toContain(DMR_NAME)
		}
	})

	it("drops a wavFile that is not a call file name and never links it", () => {
		const { ingress, rows } = setup()
		for (const wavFile of ["/etc/passwd", "../../x.wav", `/a/${NAME}.part`])
			ingress.publish("dsd-a", "dsd-fme", callEnd({ wavFile }))
		expect(rows).toHaveLength(3)
		for (const row of rows) {
			expect(row.recording).toBeUndefined()
			expect("wavFile" in data(row.envelope)).toBe(false)
		}
	})

	it("a call without a file yet has its callId ref and no link; call_start rows carry no ref", () => {
		const { ingress, rows } = setup()
		ingress.publish("dsd-a", "dsd-fme", {
			...callEnd({}),
			type: "call_start",
		})
		ingress.publish("dsd-a", "dsd-fme", callEnd({}))
		expect(rows[0]?.envelope.refs).toBeUndefined()
		expect(rows[1]?.envelope.refs).toEqual({ callId: "call-1" })
		expect(rows[1]?.recording).toBeUndefined()
	})

	it("a file found late is a link change of the call's row, never a row", () => {
		const { ingress, rows, ops } = setup()
		ingress.publish("dsd-a", "dsd-fme", callEnd({}))
		ingress.publish(
			"dsd-a",
			"dsd-fme",
			callEnd({
				wavFile: `/calls/${NAME}`,
				flags: { encrypted: false, wavFileUpdate: true },
			}),
		)
		expect(rows).toHaveLength(1)
		expect(ops).toEqual([
			{
				type: "link-call",
				decoderId: "dsd-a",
				callId: "call-1",
				recording: { id: `dsd~${NAME}`, durationMs: 4200 },
			},
		])
		expect(ingress.counters().published).toBe(1)
	})

	it("a late file of a probe, or one that is no call file, changes nothing and adds no row", () => {
		const { ingress, rows, ops } = setup(id => id === "dsd-a")
		const late = { encrypted: false, wavFileUpdate: true }
		ingress.publish(
			"probe-1",
			"dsd-fme",
			callEnd({ wavFile: `/p/${NAME}`, flags: late }, "probe-1"),
		)
		ingress.publish(
			"dsd-a",
			"dsd-fme",
			callEnd({ wavFile: "/p/other.wav", flags: late }),
		)
		expect(rows).toHaveLength(0)
		expect(ops).toHaveLength(0)
	})

	it("a throwing catalogue lookup means no link, never a lost row", () => {
		const { ingress, rows } = setup(() => {
			throw new Error("lookup failed")
		})
		ingress.publish("dsd-a", "dsd-fme", callEnd({ wavFile: `/c/${NAME}` }))
		expect(rows).toHaveLength(1)
		expect(rows[0]?.recording).toBeUndefined()
	})
})
