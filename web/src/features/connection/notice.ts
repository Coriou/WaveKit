// What the connection chip and the pairing page say. Pure.
import type { AccessStoreState, ConnectionState } from "../../data/index.ts"

export interface ConnectionNotice {
	title: string
	detail: string | null
	busy: boolean
	tone: "quiet" | "amber"
	/** The chip is a link: the same page on the address the receiver is likely to accept. */
	href?: string
}

export interface PairPrompt {
	title: string
	/** The core pairs browsers: the page takes a code. */
	pair: boolean
}

/** The pairing page's words, for a protected core without a session for this browser. */
export function pairPrompt(state: AccessStoreState): PairPrompt {
	return {
		title:
			state.sessionExpired === true
				? "Pair this browser again"
				: "Pair this browser",
		pair:
			state.access?.mode === "protected" &&
			state.access.bootstrap.access.pairingAvailable,
	}
}

/** The code as typed or pasted: the spaces and line ends a copy picks up are dropped. */
export function pastedCode(text: string): string {
	return text.replace(/\s/g, "").slice(0, 11)
}

/** The names a browser uses for this machine; a core that accepts one refuses the others. */
const LOOPBACK_SWAP: Readonly<Record<string, string>> = {
	localhost: "127.0.0.1",
	"127.0.0.1": "localhost",
	"[::1]": "127.0.0.1",
}

/**
 * The same page under the other loopback name (localhost and 127.0.0.1 swap, [::1] goes to
 * 127.0.0.1), or null when `href` is not on this machine. To a browser they are different sites:
 * the core accepts the one in its access settings, and a session cookie belongs to one name.
 */
export function otherLoopbackUrl(href: string): string | null {
	let url: URL
	try {
		url = new URL(href)
	} catch {
		return null
	}
	const other = LOOPBACK_SWAP[url.hostname]
	if (other === undefined) return null
	url.hostname = other
	return url.toString()
}

/** The core answered, and refused the address in the address bar (its Host or Origin check). */
function isAddressRefusal(code: string | null | undefined): boolean {
	return code === "HOST_FORBIDDEN" || code === "ORIGIN_FORBIDDEN"
}

/** Whether the page was reached from `other` (same origin as the referrer): its link was already followed. */
function cameFrom(other: string, referrer: string | undefined): boolean {
	if (!referrer) return false
	try {
		return new URL(referrer).origin === new URL(other).origin
	} catch {
		return false
	}
}

/**
 * Null while everything is fine (open socket). A core that has no session for this browser is not a
 * connection fault: the pairing page stands in for the whole app then (PairPage.tsx).
 * `pageHref` is the address bar: with it, a refused loopback address links to the other name,
 * unless the page was just sent here from that name (`referrer`): the core accepts neither, and
 * the chip names its access settings instead of sending the reader back and forth.
 */
export function connectionNotice(
	connection: ConnectionState,
	access: AccessStoreState,
	pageHref?: string,
	referrer?: string,
): ConnectionNotice | null {
	if (
		access.access === null &&
		isAddressRefusal(access.code) &&
		connection !== "open"
	) {
		// Retrying cannot help: the core answers, and refuses this address every time.
		const swapped = pageHref === undefined ? null : otherLoopbackUrl(pageHref)
		const other =
			swapped !== null && cameFrom(swapped, referrer) ? null : swapped
		return {
			title: "This address is not accepted",
			detail:
				other === null
					? "Allow it in the core’s access settings"
					: `Open ${new URL(other).host} instead`,
			busy: false,
			tone: "amber",
			...(other === null ? {} : { href: other }),
		}
	}
	if (access.access === null && access.error !== null && connection !== "open")
		return {
			title: "Can’t reach the receiver",
			detail: "Retrying…",
			busy: true,
			tone: "amber",
		}
	if (connection === "connecting")
		return {
			title: "Connecting…",
			detail: null,
			busy: true,
			tone: "quiet",
		}
	if (connection === "closed")
		return {
			title: "Reconnecting…",
			detail: "Live updates paused",
			busy: true,
			tone: "quiet",
		}
	return null
}

/** What the pairing page says when POST /api/access/pair fails (`code` from the core, null otherwise). */
export function pairError(code: string | null, answered: boolean): string {
	switch (code) {
		case "PAIRING_INVALID":
		// a letter no code holds (I, L, O, U): a wrong code too
		case "MALFORMED_REQUEST":
			return "That code is wrong, used or expired. Get a new one."
		case "PAIRING_RATE_LIMITED":
			return "Too many tries. Wait a minute, then try again."
		case "SESSION_CAPACITY":
			return "The receiver has as many paired browsers as it allows. Remove one in Settings › Devices on a paired browser."
		case "ORIGIN_FORBIDDEN":
		case "HOST_FORBIDDEN":
			return "The receiver does not accept this address. Add it to access.allowedOrigins."
		case "ACCESS_UNAVAILABLE":
			return "The receiver is restarting. Try again in a moment."
		default:
			return answered
				? "Pairing failed. Try again."
				: "Can’t reach the receiver. Try again."
	}
}
