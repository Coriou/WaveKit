import { describe, expect, it } from "vitest"
import { ResumeActivity } from "../../../../src/core/scanner/auto-resume.js"

const quiet = { audio: false, recording: false, identify: false }
describe("auto resume activity", () => {
	it("clamps an elapsed deadline to now instead of exposing an epoch date", () => {
		const now = Date.parse("2026-10-12T12:00:00Z")
		expect(new ResumeActivity().status(quiet, 0, 1000, now).resumeAt).toBe(
			new Date(now).toISOString(),
		)
	})
	it("keeps an elapsed deadline stable across ticks", () => {
		const gate = new ResumeActivity()
		const first = gate.status(quiet, 0, 1000, 5000).resumeAt
		expect(first).toBe(new Date(5000).toISOString())
		expect(gate.status(quiet, 0, 1000, 5100).resumeAt).toBe(first)
		expect(gate.status(quiet, 0, 1000, 9000).resumeAt).toBe(first)
	})
	it("changes the displayed time across a deadline and different jobs on one source", () => {
		const gate = new ResumeActivity()
		const at = (delay: number, now: number) =>
			gate.status(quiet, 100, delay, now).resumeAt
		expect(at(1000, 1000)).toBe(new Date(1100).toISOString())
		expect(at(1000, 1120)).toBe(new Date(1120).toISOString())
		expect(at(1000, 1150)).toBe(new Date(1120).toISOString())
		expect(at(2000, 1200)).toBe(new Date(2100).toISOString())
		expect(at(1000, 1300)).toBe(new Date(1300).toISOString())
	})

	it("uses the existing idle clock when no activity occurs", () => {
		const gate = new ResumeActivity()
		expect(gate.status(quiet, 100, 1000, 500).resumeAt).toBe(
			new Date(1100).toISOString(),
		)
	})
	it("never resumes during audio, then waits hang plus the full idle interval", () => {
		const gate = new ResumeActivity()
		expect(gate.status({ ...quiet, audio: true }, 0, 1000, 5000)).toEqual({
			resumeAt: null,
			resumeHeldBy: "audio",
		})
		expect(gate.status(quiet, 0, 1000, 6000)).toEqual({
			resumeAt: null,
			resumeHeldBy: "audio",
		})
		expect(gate.status(quiet, 0, 1000, 9000)).toEqual({
			resumeAt: new Date(10000).toISOString(),
			resumeHeldBy: null,
		})
	})
	it.each(["recording", "identify"] as const)(
		"restarts a full interval after %s ends",
		kind => {
			const gate = new ResumeActivity()
			expect(
				gate.status({ ...quiet, [kind]: true }, 0, 1000, 5000).resumeHeldBy,
			).toBe(kind)
			expect(gate.status(quiet, 0, 1000, 7000).resumeAt).toBe(
				new Date(8000).toISOString(),
			)
		},
	)
	it("activity that restarts during the hang resets the deadline", () => {
		const gate = new ResumeActivity()
		gate.status({ ...quiet, audio: true }, 0, 1000, 1)
		gate.status(quiet, 0, 1000, 2)
		gate.status({ ...quiet, audio: true }, 0, 1000, 3000)
		gate.status(quiet, 0, 1000, 4000)
		expect(gate.status(quiet, 0, 1000, 7000).resumeAt).toBe(
			new Date(8000).toISOString(),
		)
	})
})
