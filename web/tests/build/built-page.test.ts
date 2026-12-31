import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, get, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build } from "vite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { WebSocket, WebSocketServer } from "ws"
import { publishPage, servePage } from "../../build/built-page.ts"
import { pwa } from "../../build/pwa-plugin.ts"

const host = "127.0.0.1"
const core = createServer((req, res) => {
	switch (req.url) {
		case "/api/access/bootstrap":
			if (req.headers.host?.startsWith("localhost:")) {
				res.writeHead(403).end('{"code":"HOST_FORBIDDEN"}')
			} else res.end('{"version":1,"access":{}}')
			break
		case "/api/test":
			res.setHeader("Set-Cookie", "sample=paired; HttpOnly; SameSite=Strict")
			res.end(JSON.stringify({ method: req.method, headers: req.headers }))
			break
		case "/api/file?download=1":
			res
				.writeHead(req.headers.range === "bytes=1-3" ? 206 : 400, {
					"Content-Type": "audio/wav",
					"Content-Range": "bytes 1-3/5",
					"Content-Disposition": "attachment; filename=sample.wav",
					"Cache-Control": "private, no-store",
				})
				.end(Buffer.from([0, 1, 255]))
			break
		case "/api/partial":
			res.writeHead(200, { "Content-Length": 20 })
			res.write("abc")
			break
		case "/health":
			res.end("ready")
			break
		default:
			res.writeHead(404, { "Content-Type": "application/json" }).end("{}")
	}
})
const sockets = new WebSocketServer({ server: core })
sockets.on("connection", (ws, req) => {
	ws.send(JSON.stringify({ url: req.url, headers: req.headers }))
	ws.close()
})

const compile = (version: string) => async (out: string) => {
	await mkdir(join(out, "assets"))
	await writeFile(join(out, "index.html"), `page ${version}`)
	await writeFile(join(out, "sw.js"), `worker ${version}`)
	await writeFile(join(out, "assets", `drawer-${version}.js`), version)
}

let directory: string
let server: Awaited<ReturnType<typeof publishPage>>
let api: string
let origin: string
let port: number

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "built-page-"))
	core.listen(0, host)
	await once(core, "listening")
	api = `http://${host}:${(core.address() as AddressInfo).port}`
	server = await publishPage(directory, compile("one"), dir =>
		servePage(dir, 0, api),
	)
	port = (server?.httpServer.address() as AddressInfo).port
	origin = `http://${host}:${port}`
})

afterAll(async () => {
	await server?.close()
	sockets.close()
	core.closeAllConnections()
	await new Promise<void>(resolve => core.close(() => resolve()))
	await rm(directory, { recursive: true, force: true })
})

function request(path: string, headers: Record<string, string> = {}) {
	return new Promise<{
		status: number | undefined
		headers: IncomingHttpHeaders
		body: string
	}>((resolve, reject) => {
		get(origin + path, { headers }, res => {
			let body = ""
			res.setEncoding("utf8")
			res.on("data", (chunk: string) => {
				body += chunk
			})
			res.on("error", reject)
			res.on("end", () =>
				resolve({ status: res.statusCode, headers: res.headers, body }),
			)
		}).on("error", reject)
	})
}

describe("the local built page", () => {
	it("retains the page authority, origin, cookies and anti-CSRF header in both directions", async () => {
		const headers = {
			origin,
			cookie: "sample=paired",
			"x-csrf-token": "sample",
		}
		const res = await fetch(origin + "/api/test", { method: "POST", headers })
		expect(res.headers.getSetCookie()).toEqual([
			"sample=paired; HttpOnly; SameSite=Strict",
		])
		expect(await res.json()).toMatchObject({
			method: "POST",
			headers: { ...headers, host: `${host}:${port}` },
		})
		expect((await request("/health")).body).toBe("ready")
	})

	it("passes media seeks, binary bytes and download headers unchanged", async () => {
		const res = await fetch(origin + "/api/file?download=1", {
			headers: { range: "bytes=1-3" },
		})
		expect(res.status).toBe(206)
		expect(Object.fromEntries(res.headers)).toMatchObject({
			"content-type": "audio/wav",
			"content-range": "bytes 1-3/5",
			"content-disposition": "attachment; filename=sample.wav",
			"cache-control": "private, no-store",
		})
		expect(await res.bytes()).toEqual(new Uint8Array([0, 1, 255]))
	})

	it("closes a partial response as soon as the core drops its connection", async () => {
		const outcome = await new Promise<string>((resolve, reject) => {
			const req = get(origin + "/api/partial", res => {
				res.on("error", rejectUnlessReset)
				res.once("data", () => {
					const timer = setTimeout(() => {
						resolve("still waiting")
						req.destroy()
					}, 1200)
					res.once("close", () => {
						clearTimeout(timer)
						resolve(res.complete ? "complete" : "truncated")
					})
					core.closeAllConnections()
				})
			})
			req.on("error", reject)
			function rejectUnlessReset(error: NodeJS.ErrnoException) {
				if (error.code !== "ECONNRESET") reject(error)
			}
		})
		expect(outcome).toBe("truncated")
		expect((await request("/health")).body).toBe("ready")
	})

	it("redirects only the refused navigation and keeps its query", async () => {
		const headers = { host: `localhost:${port}`, accept: "text/html" }
		expect(await request("/tuner?x=1", headers)).toMatchObject({
			status: 307,
			headers: { location: origin + "/tuner?x=1", "cache-control": "no-store" },
		})
		expect((await request("/api/access/bootstrap", headers)).status).toBe(403)
	})

	it("serves the shell for navigations, never for a missing asset, map or core route", async () => {
		for (const path of ["/", "/index.html", "/tuner?x=1", "/sw.js"]) {
			const res = await request(path, { accept: "text/html" })
			expect(res.status).toBe(200)
			expect(res.headers["cache-control"]).toBe("no-store")
			expect(res.body).toBe(path === "/sw.js" ? "worker one" : "page one")
		}
		expect(
			(await request("/assets/drawer-one.js")).headers["cache-control"],
		).toContain("immutable")
		for (const path of [
			"/assets/no.js",
			"/assets/drawer-one.js.map",
			"/src/main.tsx",
		]) {
			expect((await request(path, { accept: "text/html" })).status).toBe(404)
		}
		for (const path of [
			"/api",
			"/api/missing",
			"/ws",
			"/ws/missing",
			"/health/missing",
		]) {
			expect(await request(path, { accept: "text/html" })).toMatchObject({
				status: 404,
				body: "{}",
			})
		}
	})

	it("passes the socket upgrade with the page's session and handles Vite's reconnect ping locally", async () => {
		const headers = { origin, cookie: "sample=paired" }
		const ws = new WebSocket(origin + "/ws?test=1", { headers })
		const [message] = (await once(ws, "message")) as [Buffer]
		expect(JSON.parse(message.toString())).toMatchObject({
			url: "/ws?test=1",
			headers: { ...headers, host: `${host}:${port}` },
		})
		const ping = new WebSocket(origin, "vite-ping", { origin })
		await once(ping, "open")
		expect((await once(ping, "close"))[0]).toBe(1000)
	})

	it("blocks foreign hosts and origins for HTTP and WebSocket traffic", async () => {
		for (const headers of [
			{ host: `foreign.invalid:${port}` },
			{ origin: "https://foreign.invalid" },
		] as Record<string, string>[]) {
			for (const path of ["/", "/api/test"]) {
				const res = await request(path, headers)
				expect(res.status).toBe(403)
				expect(res.headers["access-control-allow-origin"]).toBeUndefined()
			}
			const ws = new WebSocket(origin + "/ws", { headers })
			await expect(once(ws, "open")).rejects.toThrow(
				"Unexpected server response: 404",
			)
		}
	})

	it("keeps the previous release on build or bind failure, and late imports across two swaps", async () => {
		await expect(
			publishPage(directory, async dir => {
				await compile("broken")(dir)
				throw new TypeError("incomplete")
			}),
		).rejects.toThrow("incomplete")
		await expect(
			publishPage(directory, compile("busy"), dir => servePage(dir, port, api)),
		).rejects.toThrow("already in use")
		expect((await request("/")).body).toBe("page one")
		await publishPage(directory, async dir => {
			await compile("two")(dir)
			expect((await request("/")).body).toBe("page one")
			expect((await request("/assets/drawer-two.js")).status).toBe(404)
		})
		expect((await request("/")).body).toBe("page two")
		await publishPage(directory, compile("three"))
		expect((await request("/sw.js")).body).toBe("worker three")
		for (const version of ["one", "two", "three"]) {
			expect((await request(`/assets/drawer-${version}.js`)).body).toBe(version)
		}
	})
})

// Run the actual generated worker against in-memory Cache Storage, with a
// publication between the browser reading sw.js and firing its install event.
it("a late worker install can boot its own entry script offline", async () => {
	const source = join(directory, "source")
	await mkdir(source)
	await writeFile(
		join(source, "index.html"),
		'<script type="module" src="/boot.js"></script>',
	)
	// Both releases need the manifest and icons the generated worker requests.
	const release = (version: string) => async (outDir: string) => {
		await writeFile(join(source, "boot.js"), `window.release = "${version}"`)
		await build({
			root: source,
			configFile: false,
			envFile: false,
			logLevel: "silent",
			plugins: [pwa()],
			build: {
				outDir,
				emptyOutDir: true,
				rollupOptions: {
					output: { entryFileNames: `assets/drawer-${version}.js` },
				},
			},
		})
	}
	await publishPage(directory, release("original"))
	const original = (await request("/")).body
	expect(original).toContain("drawer-original.js")
	const script = (await request("/sw.js")).body
	await publishPage(directory, release("new"))
	expect((await request("/")).body).toContain("drawer-new.js")

	const scope = origin + "/"
	const listeners = new Map<string, (event: unknown) => void>()
	const worker = {
		registration: { scope },
		addEventListener: (type: string, handler: (event: unknown) => void) =>
			listeners.set(type, handler),
	}
	const entries = new Map<string, Response>()
	const caches = {
		open: async () => ({
			addAll: async (urls: string[]) => {
				for (const url of urls) {
					const response = await fetch(url)
					expect(response.status, url).toBe(200)
					entries.set(url, response)
				}
			},
			put: async (url: string, response: Response) => {
				entries.set(url, response)
			},
		}),
		match: async (url: string) => entries.get(url),
	}
	const offline = () => Promise.reject(new TypeError("offline"))
	new Function("self", "caches", "fetch", script)(worker, caches, offline)
	const install = Promise.withResolvers<void>()
	listeners.get("install")?.({ waitUntil: install.resolve })
	await install.promise

	async function offlineText(url: string, mode: string) {
		let reply: Promise<Response> | undefined
		listeners.get("fetch")?.({
			request: { url, mode, headers: new Headers(), method: "GET" },
			respondWith: (response: Promise<Response>) => {
				reply = response
			},
		})
		expect(reply, url).toBeDefined()
		return (await reply)?.text()
	}
	const html = await offlineText(scope, "navigate")
	expect(html).toBe(original)
	const src = /src="([^"]+)"/.exec(original)?.[1]
	expect(src).toBeTruthy()
	expect(await offlineText(new URL(src ?? "", scope).href, "cors")).toContain(
		"original",
	)
})

it.each(["compile", "listen"])(
	"refuses other publishers during %s and releases the lock afterwards",
	async phase => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const pause = () => {
			entered.resolve()
			return release.promise
		}
		const winner = publishPage(
			directory,
			async dir => {
				if (phase === "compile") await pause()
				await compile("winner")(dir)
			},
			phase === "listen"
				? async dir => {
						await pause()
						return servePage(dir, 0, api)
					}
				: undefined,
		)
		await entered.promise
		try {
			let started = false
			const losingBuild = async (dir: string) => {
				started = true
				await compile("loser")(dir)
			}
			for (const listen of [
				undefined,
				(dir: string) => servePage(dir, 0, api),
			]) {
				await expect(
					publishPage(directory, losingBuild, listen),
				).rejects.toThrow("Another WaveKit page build")
			}
			expect(started).toBe(false)
		} finally {
			release.resolve()
			await (await winner)?.close()
		}
		await publishPage(directory, compile("after"))
		expect((await request("/")).body).toBe("page after")
		expect((await request("/assets/drawer-winner.js")).body).toBe("winner")
	},
)
