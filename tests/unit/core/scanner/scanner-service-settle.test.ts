import { expect, it } from "vitest"
import { serviceHarness } from "../../../mocks/scanner/service-fakes.js"

it.each([
	{ host: "localhost", timer: 300 },
	{ host: "remote.invalid", timer: 1000 },
])("uses live marker support and configured settle time on $host", async ({
	host,
	timer,
}) => {
	const { service } = serviceHarness({
		host,
		patch: s => {
			s.passive.enabled = false
			s.sweep.markers = true
			s.sweep.pllSettleMs = 5
			s.sweep.settleMs = { local: 300, network: 1000 }
		},
	})
	try {
		await service.start()
		const engine = await service.spectrum.acquire("rtl", "ws:preview")
		for (const markerSupported of [true, false, null]) {
			engine.setMarkerSupported(markerSupported)
			const preview = service.preview({
				sourceId: "rtl",
				mode: "sweep",
				ranges: [{ startHz: 450_000_000, endHz: 450_200_000 }],
			})
			expect(preview.spec.settleMs).toBe(markerSupported === false ? timer : 35)
			expect(preview.spec.provenance["settleMs"]).toBe("default")
			expect(preview.issues.some(i => i.code === "settle-timer")).toBe(
				markerSupported === false,
			)
			expect(preview.issues.some(i => i.code === "settle-unmeasured")).toBe(
				markerSupported !== true,
			)
			expect(service.status().engines[0]).toMatchObject({
				markerSupported,
				settleMeasured: false,
				settleMs: timer,
			})
		}
	} finally {
		await service.stop()
	}
})
