import type { ProxyOptions } from "vite"

// The proxy pipes the body, but a truncated upstream response never emits
// "end". Drop the downstream connection so a partial file cannot look complete.
const configure: NonNullable<ProxyOptions["configure"]> = proxy => {
	proxy.on("proxyRes", (upstream, _req, downstream) => {
		upstream.once("error", () => downstream.destroy())
		upstream.once("close", () => {
			if (!upstream.complete) downstream.destroy()
		})
	})
}

// The web server proxies the core API. Default target is the mock (pnpm --filter @wavekit/web mock).
// Live audio is not proxied: the page fetches status.httpUrl directly (the core answers CORS). With a
// core on another machine, set its liveDemod.publicOrigin (WAVEKIT_LIVE_DEMOD__PUBLIC_ORIGIN) so it
// advertises a stream URL this browser can reach instead of http://localhost:<port>.
export function coreProxy(
	api = process.env["WAVEKIT_WEB_API"] ?? "http://127.0.0.1:3101",
) {
	return {
		"/api": { target: api, changeOrigin: false, configure },
		"/health": { target: api, changeOrigin: false, configure },
		"/ws": { target: api.replace(/^http/, "ws"), ws: true, configure },
	}
}
