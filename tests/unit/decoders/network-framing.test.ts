import { EventEmitter } from "node:events"
import type * as NodeNet from "node:net"
import * as fc from "fast-check"
import pino from "pino"
import { describe, expect, it, vi } from "vitest"
import { presentAprs } from "../../../src/core/activity/presentation/aprs.js"
import {
	DirewolfDecoder,
	parseAprsInfo,
} from "../../../src/decoders/builtin/direwolf.js"
import {
	ReadsbDecoder,
	type ReadsbOutputFormat,
} from "../../../src/decoders/builtin/readsb.js"
import type { DecoderOutput } from "../../../src/decoders/types.js"

const logger = pino({ level: "silent" })
const sockets: EventEmitter[] = []
vi.mock("node:net", async importOriginal => ({
	...(await importOriginal<typeof NodeNet>()),
	createConnection: (_options: unknown, connected: () => void) => {
		const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() })
		sockets.push(socket)
		queueMicrotask(connected)
		return socket
	},
}))

// Any subset of byte boundaries, including cuts inside escape pairs.
function partitions(stream: Buffer) {
	return fc
		.subarray(Array.from({ length: stream.length - 1 }, (_, i) => i + 1))
		.map(cuts =>
			[...cuts, stream.length].map((end, i) =>
				stream.subarray(cuts[i - 1] ?? 0, end),
			),
		)
}

function feed(socket: EventEmitter, chunks: Buffer[]): void {
	for (const chunk of chunks) socket.emit("data", chunk)
}

describe("Direwolf KISS stream", () => {
	const address = Buffer.from([130, 130, 130, 130, 130, 130, 96])
	const frame = Buffer.concat([
		Buffer.from([0xc0, 0]),
		address,
		address.subarray(0, 6),
		Buffer.from([97, 3, 240, 62, 0xdb, 0xdc, 0xdb, 0xdd, 0xc0]),
	])
	const stream = Buffer.concat([frame, frame.subarray(1), frame])

	async function open() {
		const decoder = new DirewolfDecoder(
			{ id: "test", type: "direwolf", enabled: true, options: {} },
			logger,
		)
		const events: DecoderOutput[] = []
		decoder.on("output", event => events.push(event))
		await decoder["connectToOutput"]()
		return { decoder, socket: sockets.pop()!, events }
	}

	it("preserves shared delimiters and both escapes across arbitrary reads", async () => {
		await fc.assert(
			fc.asyncProperty(partitions(stream), async chunks => {
				const { decoder, socket, events } = await open()
				feed(socket, chunks)
				expect(events.map(event => event.data)).toEqual(
					Array.from({ length: 3 }, () =>
						expect.objectContaining({ raw: ">\xc0\xdb" }),
					),
				)
				decoder["disconnectFromOutput"]()
				expect(decoder.getDroppedFrames()).toBe(0)
			}),
			{ numRuns: 100 },
		)
	})

	it("counts a truncated frame once and ignores the old socket after reconnect", async () => {
		const { decoder, socket, events } = await open()
		feed(socket, [frame.subarray(0, -1)])
		decoder["isStopping"] = true
		socket.emit("close")
		decoder["isStopping"] = false
		await decoder["connectToOutput"]()
		feed(socket, [frame])
		feed(sockets.pop()!, [frame])
		decoder["disconnectFromOutput"]()
		expect(events).toHaveLength(1)
		expect(decoder.getDroppedFrames()).toBe(1)
	})

	it("discards oversized input until the next delimiter", async () => {
		const { decoder, socket, events } = await open()
		feed(socket, [frame.subarray(0, -1), Buffer.alloc(65536), frame])
		expect(events).toHaveLength(1)
		expect(decoder.getDroppedFrames()).toBe(1)
	})
})

async function openReadsb(outputFormat: ReadsbOutputFormat) {
	const decoder = new ReadsbDecoder(
		{ id: "test", type: "readsb", enabled: true, options: { outputFormat } },
		logger,
	)
	const events: DecoderOutput[] = []
	decoder.on("output", event => events.push(event))
	await decoder["connectToOutput"]()
	return { decoder, socket: sockets.pop()!, events }
}

describe("readsb Beast stream", () => {
	const long = "8d40621d58c382d690c8ac2863a7"
	const short = "5d1a331a1a321a"
	function beast(type: number, hex: string) {
		// Literal escapes in timestamp, signal and Mode-S bytes.
		const body = [0x1a, 0x33, 0, 0, 0, 0, 0x1a, ...Buffer.from(hex, "hex")]
		return Buffer.from([
			0x1a,
			type,
			...body.flatMap(b => (b === 0x1a ? [b, b] : [b])),
		])
	}
	const frame = beast(0x33, long)
	const stream = Buffer.concat([beast(0x31, "1a33"), beast(0x32, short), frame])

	it("keeps the original Mode-S bytes and CRC across arbitrary reads", async () => {
		await fc.assert(
			fc.asyncProperty(partitions(stream), async chunks => {
				const { decoder, socket, events } = await openReadsb("beast")
				feed(socket, chunks)
				decoder["disconnectFromOutput"]()
				expect(events).toMatchObject([
					{ data: { modeS: { frame: short } } },
					{ data: { modeS: { frame: long, df: 17, crcOk: true } } },
				])
				expect(decoder.getStatus().stats.errors).toBe(0)
			}),
			{ numRuns: 100 },
		)
	})

	it.each(["adjacent", "split"])(
		"recovers a good Beast header after a stray escape (%s reads)",
		async reads => {
			const { decoder, socket, events } = await openReadsb("beast")
			const stray = Buffer.from([0x1a])
			feed(
				socket,
				reads === "split"
					? [stray, frame.subarray(0, 1), frame.subarray(1)]
					: [Buffer.concat([stray, frame])],
			)
			decoder["disconnectFromOutput"]()
			expect(events).toMatchObject([
				{ data: { modeS: { frame: long, df: 17, crcOk: true } } },
			])
			expect(decoder.getStatus().stats.errors).toBe(1)
		},
	)

	it("resynchronizes at a new header and drops a split escape on close", async () => {
		const { decoder, socket, events } = await openReadsb("beast")
		feed(socket, [frame.subarray(0, -3), frame, frame.subarray(0, 3)])
		expect(decoder.getStatus().stats.errors).toBe(1)
		socket.emit("close")
		await decoder["connectToOutput"]()
		feed(socket, [frame])
		feed(sockets.pop()!, [frame])
		decoder["disconnectFromOutput"]()
		expect(events).toMatchObject([
			{ data: { modeS: { frame: long } } },
			{ data: { modeS: { frame: long } } },
		])
		expect(decoder.getStatus().stats.errors).toBe(2)
	})
})

for (const format of ["sbs", "json"] as const) {
	describe(`readsb ${format} stream`, () => {
		const row = (hex: string, flight: string) =>
			Buffer.from(
				(format === "json"
					? JSON.stringify({ hex, flight })
					: [
							"MSG",
							3,
							1,
							1,
							hex,
							1,
							"",
							"",
							"",
							"",
							flight,
							...Array<string>(11).fill(""),
						].join(",")) + "\r\n",
			)
		const first = row("ABCDEF", "Tést")
		const second = row("123456", "Next")
		const stream = Buffer.concat([first, second])
		it("keeps complete UTF-8 fields across arbitrary reads", async () => {
			await fc.assert(
				fc.asyncProperty(partitions(stream), async chunks => {
					const { decoder, socket, events } = await openReadsb(format)
					feed(socket, chunks)
					decoder["disconnectFromOutput"]()
					expect(events).toMatchObject([
						{ data: { icao: "ABCDEF", callsign: "Tést" } },
						{ data: { icao: "123456", callsign: "Next" } },
					])
					expect(decoder.getStatus().stats.errors).toBe(0)
				}),
				{ numRuns: 100 },
			)
		})

		it("counts a partial line once per disconnect and starts clean", async () => {
			const { decoder, socket, events } = await openReadsb(format)
			feed(socket, [first.subarray(0, 5)])
			socket.emit("close")
			await decoder["connectToOutput"]()
			const next = sockets.pop()!
			feed(next, [first, first.subarray(0, first.indexOf(0xc3) + 1)])
			decoder["disconnectFromOutput"]()
			await decoder["connectToOutput"]()
			next.emit("close")
			feed(sockets.pop()!, [second])
			expect(events).toMatchObject([
				{ data: { icao: "ABCDEF" } },
				{ data: { icao: "123456" } },
			])
			expect(decoder.getStatus().stats.errors).toBe(2)
		})

		it("discards an overlong line through its newline, then recovers", async () => {
			const { decoder, socket, events } = await openReadsb(format)
			feed(socket, [Buffer.alloc(1024 * 1024 + 1, 32), first, second])
			expect(events).toMatchObject([{ data: { icao: "123456" } }])
			expect(decoder.getStatus().stats.errors).toBe(1)
		})
	})
}

it.each([
	"!THIS IS A TEST",
	"!EMERGENCY TEST",
	"!/5L!!<*e7\x1f7P[",
	"!/5L!!<*e7\x7f7P[",
	"!/5L!!<*e7é7P[",
])("keeps %j as text without a compressed position", text => {
	const packet = parseAprsInfo("TEST", "APRS", [], text)
	expect(packet).toMatchObject({ raw: text, comment: text })
	expect(packet.lat).toBeUndefined()
	expect(packet.lon).toBeUndefined()
	expect(packet.symbol).toBeUndefined()
	expect(presentAprs(packet)?.position).toBeUndefined()
})

it("decodes both compressed symbol tables and all letter and numeric overlays", () => {
	const tables = "/\\ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij"
	const decoded = "/\\ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	for (const [i, table] of [...tables].entries()) {
		const raw = `!${table}5L!!<*e7#7P[`
		const packet = parseAprsInfo("TEST", "APRS", [], raw)
		expect(packet.raw).toBe(raw)
		expect(packet.symbol).toBe(`${decoded[i]}#`)
		expect(packet.lat).toBeCloseTo(49.5, 5)
		expect(packet.lon).toBeCloseTo(-72.75, 5)
	}
})

it("accepts every printable non-space symbol code, including those above base-91", () => {
	for (let ascii = 33; ascii <= 126; ascii++) {
		const symbol = String.fromCharCode(ascii)
		const packet = parseAprsInfo("TEST", "APRS", [], `!/5L!!<*e7${symbol}7P[`)
		expect(packet.symbol).toBe(`/${symbol}`)
		expect(packet.lat).toBeCloseTo(49.5, 5)
		expect(packet.lon).toBeCloseTo(-72.75, 5)
	}
})

it("accepts only base-91 characters in every compressed coordinate digit", () => {
	const good = "!/!!!{!!!{>!!!"
	const parse = (info: string) => parseAprsInfo("TEST", "APRS", [], info)
	expect(parse(good)).toMatchObject({
		lat: expect.any(Number),
		lon: expect.any(Number),
	})
	for (let i = 2; i < 10; i++) {
		for (const bad of [" ", "|", "é"]) {
			const raw = good.slice(0, i) + bad + good.slice(i + 1)
			const packet = parse(raw)
			expect(packet.raw).toBe(raw)
			expect(packet.lat).toBeUndefined()
			expect(packet.lon).toBeUndefined()
		}
	}
})
