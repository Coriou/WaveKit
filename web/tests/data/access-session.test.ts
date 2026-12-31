import { describe, expect, it, vi } from "vitest"
import type { FetchLike } from "../../src/data/api-client.ts"
import { createDataLayer, refreshDelayMs } from "../../src/data/index.ts"
import { reloadForSession } from "../../src/app/services.ts"
import { isReadOnly } from "../../src/app/context.ts"
import { json } from "./fake-fetch.ts"
import { fakeSockets } from "./fake-socket.ts"

const BOOTSTRAP = {
	version: 1,
	apiOrigin: "http://rx:3000",
	analogAudioOrigin: "http://rx:8081",
	digitalAudioOrigin: "http://rx:8082",
	webSocketUrl: "ws://rx:3000/ws",
	access: { mode: "protected", sessionAvailable: true, pairingAvailable: true },
	capabilities: {
		analogAudioAvailable: true,
		digitalAudioAvailable: true,
		operatorDataAvailable: true,
	},
}
const session = (token: string) => ({
	deviceId: `device_${"d".repeat(43)}`,
	expiresAt: Date.now() + 86_400_000,
	csrfToken: token.repeat(43),
})

interface Seen {
	method: string
	path: string
	csrf: string | undefined
}

function core(answer: (method: string, path: string) => Response | null): {
	fetch: FetchLike
	seen: Seen[]
} {
	const seen: Seen[] = []
	const fetch: FetchLike = async (url, init) => {
		const method = init?.method ?? "GET"
		const path = url.replace(/\?.*$/, "")
		const headers = (init?.headers ?? {}) as Record<string, string>
		seen.push({ method, path, csrf: headers["X-WaveKit-CSRF"] })
		if (path === "/api/access/bootstrap") return json(200, BOOTSTRAP)
		return answer(method, path) ?? json(404, { code: "NOT_FOUND" })
	}
	return { fetch, seen }
}

// Feature: web app protected mode (docs/CLI-COORDINATION.md, urgent web note 2026-10-17)
describe("browser session on a protected core", () => {
	it("reads the session at start and sends its CSRF token on unsafe requests", async () => {
		const { fetch, seen } = core((method, path) =>
			path === "/api/access/session"
				? json(200, session("a"))
				: path === "/api/scanner/jobs/j1/cancel"
					? json(200, {})
					: null,
		)
		const data = createDataLayer({ fetch, createSocket: fakeSockets().factory })
		await data.start()
		expect(data.access.get().session?.csrfToken).toBe("a".repeat(43))
		expect(isReadOnly(data.access.get())).toBe(false)
		await data.api.post("/api/scanner/jobs/j1/cancel")
		expect(seen.at(-1)).toMatchObject({
			method: "POST",
			csrf: "a".repeat(43),
		})
		data.dispose()
	})

	it("loads only in the new document after pairing", async () => {
		let paired = false
		const { fetch, seen } = core((method, path) => {
			if (path === "/api/access/session")
				return paired
					? json(200, session("b"))
					: json(401, { code: "AUTH_REQUIRED" })
			if (path === "/api/access/pair" && method === "POST") {
				paired = true
				return json(201, session("b"))
			}
			return null
		})
		const sockets = fakeSockets()
		const reload = vi.fn()
		const options = { fetch, createSocket: sockets.factory, reload }
		const page = createDataLayer(options)
		await page.start()
		expect(isReadOnly(page.access.get())).toBe(true)
		await page.pair({ code: "ABCDE-FGHIJ", name: "Tablet", kind: "browser" })
		expect(reload).toHaveBeenCalledWith(true)
		expect(sockets.sockets).toHaveLength(0)
		expect(seen.every(s => s.path.startsWith("/api/access/"))).toBe(true)
		page.dispose()
		const data = createDataLayer(options)
		await data.start()
		expect(isReadOnly(data.access.get())).toBe(false)
		expect(sockets.sockets).toHaveLength(1)
		expect(seen.filter(s => s.path === "/api/sources")).toHaveLength(1)
		expect(reload).toHaveBeenCalledTimes(1)
		await data.api.patch("/api/live-audio/config", {}).catch(() => undefined)
		expect(seen.at(-1)?.csrf).toBe("b".repeat(43))
		data.dispose()
	})

	it("does not reload on a 401 while the session still works", async () => {
		const { fetch, seen } = core((_method, path) =>
			path === "/api/access/session" ? json(200, session("c")) : json(401, {}),
		)
		const reload = vi.fn()
		const data = createDataLayer({
			fetch,
			reload,
			createSocket: fakeSockets().factory,
		})
		await data.start()
		await expect(data.api.blob("/recording")).rejects.toMatchObject({
			status: 401,
		})
		const reads = seen.filter(s => s.path === "/api/access/session")
		expect(reads.length).toBeGreaterThan(1)
		expect(reload).not.toHaveBeenCalled()
		data.dispose()
	})

	it("never navigates in a loop even if answers alternate across reloads", () => {
		const entry = {
			state: {},
			replaceState(value: object) {
				this.state = value
			},
		}
		vi.stubGlobal("history", entry)
		vi.stubGlobal("navigator", { userActivation: { hasBeenActive: false } })
		try {
			expect([true, false, true, false].map(reloadForSession)).toEqual([
				true, true, false, false,
			])
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("keeps the session and token when either sign-out fails offline", async () => {
		const { fetch, seen } = core((_method, path) => {
			if (path === "/api/access/session") return json(200, session("d"))
			if (path.endsWith("/logout") || path.endsWith("/revoke-all"))
				throw new TypeError("offline")
			return null
		})
		const reload = vi.fn()
		const data = createDataLayer({
			fetch,
			reload,
			createSocket: fakeSockets().factory,
		})
		await data.start()
		await expect(data.logout()).rejects.toMatchObject({ status: 0 })
		await expect(data.revokeAllDevices()).rejects.toMatchObject({ status: 0 })
		expect(data.access.get().session).not.toBeNull()
		await data.api.post("/test").catch(() => undefined)
		expect(seen.at(-1)?.csrf).toBe("d".repeat(43))
		expect(reload).not.toHaveBeenCalled()
		data.dispose()
	})

	it("renews at half the time left, at least a minute later", () => {
		expect(refreshDelayMs(1_000_000 + 7_200_000, 1_000_000)).toBe(3_600_000)
		expect(refreshDelayMs(1_000, 1_000)).toBe(60_000)
		expect(refreshDelayMs(Number.MAX_SAFE_INTEGER, 0)).toBe(2 ** 31 - 1)
	})
})
