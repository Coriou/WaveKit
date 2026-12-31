import { isIP } from "node:net"
import { normalizeAuthority, normalizeOrigin } from "./authority.js"

export const LEGACY_BROWSER_DENIAL =
	"Host or Origin refused. Add the trusted page's exact origin to api.cors.origins."

function loopback(host: string): boolean {
	return (
		host === "localhost" ||
		host === "[::1]" ||
		(isIP(host) === 4 && host.startsWith("127."))
	)
}

function localNameOrAddress(host: string): boolean {
	// normalizeAuthority has already validated each label and bracketed IPv6.
	return (
		!host.includes(".") ||
		isIP(host) === 4 ||
		host.endsWith(".local") ||
		host.endsWith(".home.arpa") ||
		host.endsWith(".internal")
	)
}

/** Legacy listeners share one policy. No DNS, forwarded headers or peer inference. */
export class LegacyBrowserPolicy {
	private readonly origins: Set<string>
	private readonly hosts: Set<string>

	constructor(origins: readonly string[] = []) {
		this.origins = new Set(origins)
		this.hosts = new Set(origins.map(origin => new URL(origin).hostname))
	}

	/** null refuses the request, undefined allows it without an Origin to echo. */
	allowedOrigin(rawHeaders: readonly string[]): string | null | undefined {
		// Node can discard duplicate Host headers. Require unambiguous wire values.
		let host: string | undefined
		let origin: string | undefined
		for (let i = 0; i < rawHeaders.length; i += 2) {
			const name = rawHeaders[i]?.toLowerCase()
			if (name === "host") {
				if (host !== undefined) return null
				host = rawHeaders[i + 1] ?? ""
			} else if (name === "origin") {
				if (origin !== undefined) return null
				origin = rawHeaders[i + 1] ?? ""
			}
		}

		const authority = normalizeAuthority(host ?? "", "http")
		if (!authority) return null
		const hostname = authority.slice(0, authority.lastIndexOf(":"))
		if (!localNameOrAddress(hostname) && !this.hosts.has(hostname)) return null
		if (origin === undefined) return undefined

		const normalized = normalizeOrigin(origin)
		if (!normalized || !URL.canParse(normalized)) return null
		const page = new URL(normalized)
		// Reject alternate numeric spellings that the URL parser would reinterpret.
		if (page.origin !== normalized) return null
		if (
			page.hostname === hostname ||
			(loopback(hostname) && loopback(page.hostname)) ||
			this.origins.has(normalized)
		)
			return origin
		return null
	}
}
