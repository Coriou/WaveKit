// status().analogTrials through each real serializer: the REST scanner status and the WS
// scanner:status broadcast, from a real ScannerService that refused analog trials.
import { rm } from "node:fs/promises"
import Fastify from "fastify"
import { describe, expect, it, vi } from "vitest"
import type { WebSocket } from "ws"
import {
	scannerRoutes,
	type ScannerRouteService,
} from "../../../src/api/routes/scanner.js"
import { WebSocketEventBroadcaster } from "../../../src/api/websocket/events.js"
import { wireScannerBroadcasts } from "../../../src/api/websocket/scanner-broadcast.js"
import type { TrackSnapshot } from "../../../src/core/spectrum/types.js"
import { createLogger } from "../../../src/utils/logger.js"
import { trackOf } from "../../mocks/scanner/identify-fakes.js"
import { serviceHarness } from "../../mocks/scanner/service-fakes.js"

type TrackEvent =
	| { kind: "track-open"; track: TrackSnapshot }
	| { kind: "track-close"; track: TrackSnapshot; endReason: "quiet" }

interface Internal {
	onTrack(sourceId: string, ev: TrackEvent, synthetic?: boolean): void
	emitStatus(force: boolean): void
}

const EXPECTED = {
	refused: { "gate-pending": 1, "gate-below": 1 },
	gateNeverPassedTracks: 1,
}

async function refusedService() {
	const h = serviceHarness({ patch: s => void (s.passive.enabled = false) })
	await h.service.start()
	await h.service.createJob({
		sourceId: "rtl",
		mode: "in-window",
		ranges: [{ startHz: 446_000_000, endHz: 446_200_000 }],
	})
	const internal = h.service as unknown as Internal
	const lost = trackOf({ trackId: "t_lost", gate: "pending" })
	internal.onTrack("rtl", { kind: "track-open", track: lost })
	internal.onTrack("rtl", {
		kind: "track-close",
		track: { ...lost, gate: "below" },
		endReason: "quiet",
	})
	return { h, internal }
}

describe("scanner status: analogTrials", () => {
	it("the REST scanner status carries the refusal totals and gate-lost tracks", async () => {
		const { h } = await refusedService()
		const app = Fastify({ logger: false })
		try {
			await app.register(scannerRoutes, {
				scanner: h.service as unknown as ScannerRouteService,
			})
			const res = await app.inject({ url: "/api/scanner" })
			expect(res.statusCode).toBe(200)
			expect(res.json().analogTrials).toEqual(EXPECTED)
		} finally {
			await app.close()
			await h.service.stop()
			await rm(h.dir, { recursive: true, force: true })
		}
	})

	it("the WS scanner:status broadcast carries the same block", async () => {
		const { h, internal } = await refusedService()
		const b = new WebSocketEventBroadcaster(createLogger({ level: "fatal" }))
		const messages: { type: string; data: { analogTrials?: unknown } }[] = []
		;(b as unknown as { clients: Map<string, unknown> }).clients.set("c1", {
			socket: {
				readyState: 1,
				send: (d: string) => messages.push(JSON.parse(d) as never),
				close: vi.fn(),
				on: vi.fn(),
			} as unknown as WebSocket,
			subscriptions: new Set(["scanner"]),
			id: "c1",
		})
		const wiring = wireScannerBroadcasts(h.service, b)
		try {
			messages.length = 0
			internal.emitStatus(true)
			const status = messages.findLast(m => m.type === "scanner:status")
			expect(status?.data.analogTrials).toEqual(EXPECTED)
		} finally {
			wiring.dispose()
			b.closeAll()
			await h.service.stop()
			await rm(h.dir, { recursive: true, force: true })
		}
	})
})
