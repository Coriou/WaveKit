import { execFileSync } from "node:child_process"
import { existsSync, renameSync } from "node:fs"
import {
	link,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	symlink,
} from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { basename, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { build, preview, type Plugin } from "vite"
import { WebSocketServer } from "ws"
import { coreProxy } from "./core-proxy.ts"

const root = fileURLToPath(new URL("../", import.meta.url))
const host = "127.0.0.1"
const corePath = /^\/(?:api|ws|health)/

// An upgrade skips Connect (including Vite's normal Host check). The core still
// sees the original Host, Origin and cookies, just as on the dev server.
function localRequest(req: IncomingMessage): boolean {
	const port = req.socket.localPort
	const authority = req.headers.host
	return (
		(authority === `${host}:${port}` ||
			authority === `localhost:${port}` ||
			authority === `[::1]:${port}`) &&
		(req.headers.origin === undefined ||
			req.headers.origin === `http://${authority}`)
	)
}

function builtPage(outDir: string): Plugin {
	return {
		name: "wavekit-built-page",
		configurePreviewServer(server) {
			// A tab left on Vite dev reloads when its reconnect ping succeeds.
			// Accept only that handshake at /, never an HMR connection.
			const ping = new WebSocketServer({
				noServer: true,
				clientTracking: false,
			})
			server.httpServer.on("upgrade", (req, socket, head) => {
				if (req.url?.startsWith("/ws")) return // checked in the proxy's bypass below
				if (
					req.url === "/" &&
					req.headers["sec-websocket-protocol"] === "vite-ping" &&
					localRequest(req)
				) {
					ping.handleUpgrade(req, socket, head, ws => {
						ws.on("error", () => ws.terminate())
						ws.close(1000)
					})
				} else socket.destroy()
			})
			server.middlewares.use((req, res, next) => {
				if (!localRequest(req)) {
					res.writeHead(403).end()
					return
				}
				const url = req.url ?? "/"
				if (corePath.test(url)) return next()
				if (req.method !== "GET" && req.method !== "HEAD") {
					res.writeHead(405).end()
					return
				}
				// Read each changing entry through one file descriptor. A swap
				// between stat and open must never mix two builds' length and body.
				const path = url.split("?")[0] ?? "/"
				const navigation =
					!path.includes(".") && req.headers.accept?.includes("text/html")
				res.setHeader("Cache-Control", "no-store")
				if (
					path === "/" ||
					path === "/index.html" ||
					path === "/sw.js" ||
					navigation
				) {
					const worker = path === "/sw.js"
					res.setHeader(
						"Content-Type",
						worker ? "text/javascript" : "text/html; charset=utf-8",
					)
					void readFile(join(outDir, worker ? "sw.js" : "index.html"))
						.then(body => res.end(body))
						.catch(next)
					return
				}
				if (/^\/assets\/[^/]+$/.test(path) && existsSync(join(outDir, path))) {
					res.setHeader("Cache-Control", "public, max-age=31536000, immutable")
				}
				next()
			})
		},
	}
}

/** Vite loads the same canonical-host plugin and proxy targets as dev. */
export function servePage(outDir: string, port = 5173, api?: string) {
	const proxy = coreProxy(api)
	return preview({
		root,
		envFile: false,
		appType: "mpa",
		plugins: [builtPage(outDir)],
		build: { outDir },
		preview: {
			host,
			port,
			strictPort: true,
			cors: false,
			proxy: {
				...proxy,
				"/ws": {
					...proxy["/ws"],
					bypass: req => (localRequest(req) ? undefined : false),
				},
			},
		},
	})
}

type Compile = (outDir: string) => Promise<void>
type Listen = (current: string) => ReturnType<typeof servePage>

// Like the activity writer, hold a kernel lock on a dedicated SQLite file.
// Process death releases it without a stale lock file or a PID check.
export async function publishPage(
	directory: string,
	compile: Compile,
	listen?: Listen,
) {
	await mkdir(directory, { recursive: true })
	const lock = new DatabaseSync(join(directory, "publisher.db"), { timeout: 0 })
	try {
		try {
			lock.exec("BEGIN EXCLUSIVE")
		} catch (error) {
			if (
				error instanceof Error &&
				"errcode" in error &&
				(error.errcode === 5 || error.errcode === 6)
			)
				error.message =
					"Another WaveKit page build is running in this checkout. Try again when it finishes."
			throw error
		}
		return await publishLocked(directory, compile, listen)
	} finally {
		lock.close()
	}
}

/**
 * Publish only complete builds. Keep the hashed files of earlier pages for
 * late imports, even in a tab without a service worker. Hard links cost no
 * second copy and are added after the precache list has been baked.
 */
async function publishLocked(
	directory: string,
	compile: Compile,
	listen?: Listen,
) {
	const current = join(directory, "current")
	const fresh = await mkdtemp(join(directory, "page-"))
	const pending = `${fresh}.next`
	let server
	let oldDir
	try {
		await compile(fresh)
		const previous = existsSync(current) ? await readlink(current) : null
		if (previous && /^page-[a-zA-Z0-9]{6}$/.test(previous)) {
			oldDir = join(directory, previous)
			const assets = join(oldDir, "assets")
			for (const file of await readdir(assets)) {
				const target = join(fresh, "assets", file)
				if (!existsSync(target)) await link(join(assets, file), target)
			}
		}
		await symlink(basename(fresh), pending, "dir")
		// A busy port must leave the running page untouched. Swap before
		// accepting the first request, once Vite has bound the strict port.
		server = await listen?.(current)
		renameSync(pending, current)
	} catch (error) {
		await server?.close()
		await rm(pending, { force: true })
		await rm(fresh, { recursive: true, force: true })
		throw error
	}
	if (oldDir) await rm(oldDir, { recursive: true, force: true })
	return server
}

if (import.meta.main) {
	process.env["NODE_ENV"] = "production"
	const server = await publishPage(
		join(root, "node_modules/.wavekit-page"),
		async outDir => {
			execFileSync("pnpm", ["--filter", "@wavekit/api-types", "build"], {
				stdio: "inherit",
			})
			await build({ root, envFile: false, build: { outDir, sourcemap: false } })
		},
		process.argv.includes("--build-only") ? undefined : servePage,
	)
	server?.printUrls()
}
