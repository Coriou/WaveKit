import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
	HistoryNoticeView,
	type HistoryStep,
} from "../../src/features/scanner/drawer/HistoryNotice.tsx"
import { buildMockServer } from "../../mock/server.ts"

const render = (step: HistoryStep, readOnly = false) =>
	renderToStaticMarkup(
		createElement(HistoryNoticeView, {
			step,
			readOnly,
			onStep: () => undefined,
			onAccept: () => undefined,
		}),
	)
/** The one text on screen (the others keep its room, hidden). */
const shown = (html: string) =>
	/<p data-shown="true"[^>]*>([^<]*)</.exec(html)?.[1] ?? ""
const buttons = (html: string) =>
	[...html.matchAll(/<button[^>]*>([^<]*)</g)].map(m => m[1])

describe("the missing scanner history notice", () => {
	it("says what is missing and protected, and asks before resuming", () => {
		const html = render("notice")
		expect(html).toContain("history is missing")
		expect(shown(html)).toContain("Your earlier recordings are protected")
		expect(buttons(html)).toEqual(["Resume cleanup…"])
	})

	it("confirms with what may be deleted, Cancel first where the click was", () => {
		const html = render("confirm")
		expect(shown(html)).toContain(
			"Older recordings that are not marked Keep may then be deleted",
		)
		expect(buttons(html)).toEqual(["Cancel", "Resume cleanup"])
	})

	it("holds both buttons while saving, and returns to one click away after a failure", () => {
		expect(render("saving").match(/disabled=""/g)).toHaveLength(2)
		const failed = render("failed")
		expect(failed).toMatch(/role="alert"[^>]*>Cleanup could not be resumed/)
		expect(buttons(failed)).toEqual(["Resume cleanup…"])
	})

	it("offers nothing to press with read-only access", () => {
		const html = render("notice", true)
		expect(buttons(html)).toEqual([])
		expect(html).toContain("sign in to this core")
	})
})

describe("the mock's missing history", () => {
	it("ends when its own id is accepted, and refuses another", async () => {
		const server = await buildMockServer({ port: 0, historyRecovery: true })
		await server.app.ready()
		const id = async () =>
			(await server.app.inject({ url: "/api/scanner" })).json<{
				historyRecovery?: string
			}>().historyRecovery
		const accept = (generation: string) =>
			server.app.inject({
				method: "PATCH",
				url: "/api/scanner/settings",
				payload: { acceptRecoveredHistory: generation },
			})
		const generation = await id()
		expect(generation).toBeTruthy()
		expect(
			(await accept("00000000-0000-4000-8000-000000000000")).statusCode,
		).toBe(409)
		expect(await id()).toBe(generation)
		expect((await accept(generation ?? "")).statusCode).toBe(200)
		expect(await id()).toBeUndefined()
		await server.close()
	})
})
