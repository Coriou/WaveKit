import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

import { canonicalHost } from "./build/canonical-host.ts"
import { coreProxy } from "./build/core-proxy.ts"
import { pwa } from "./build/pwa-plugin.ts"

export default defineConfig({
	// canonicalHost first: a page opened under a loopback name the core refuses goes to the one it accepts.
	plugins: [canonicalHost(), react(), pwa()],
	// packages/brand pulls its own React 18 peer; one copy only.
	resolve: { dedupe: ["react", "react-dom"] },
	server: {
		port: 5173,
		proxy: coreProxy(),
	},
	worker: { format: "es" },
	build: { target: "es2022", sourcemap: true },
})
