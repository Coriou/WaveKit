import { execFile } from "node:child_process"
import { promisify } from "node:util"

function supported(vendor: number, product: number) {
	return vendor === 0x0bda && (product === 0x2838 || product === 0x2832)
}

function parseLsusb(stdout: string, other?: string[]) {
	const entries = []
	const seen = new Set<string>()
	for (const line of stdout.trimEnd().split("\n")) {
		const match =
			/^Bus +(\d+) +Device +(\d+): +ID +([\da-f]{4}):([\da-f]{4})(?: +.*)?$/i.exec(
				line,
			)
		if (!match) throw new TypeError("Invalid lsusb row")
		const bus = Number(match[1])
		const device = Number(match[2])
		const attachment = `${bus}:${device}`
		if (!bus || !device || seen.has(attachment))
			throw new TypeError("Invalid USB address")
		seen.add(attachment)
		if (supported(parseInt(match[3]!, 16), parseInt(match[4]!, 16)))
			entries.push(attachment)
		else other?.push(attachment)
	}
	return entries
}

/** IORegistry entry IDs live for one attachment, even on the same USB port. */
function parseIoreg(stdout: string, other?: string[]): string[] {
	const entries = stdout.split(/^[ |]*\+-o /m)
	if (entries.shift()?.trim() || !entries.length)
		throw new TypeError("Invalid IOUSB listing")
	const devices: string[] = []
	const seen = new Set<string>()
	for (const [index, entry] of entries.entries()) {
		const [header, ...properties] = entry.split("\n")
		const match = header?.match(/^.*<class ([^,]+), id (0x[\da-f]+),.*>\s*$/i)
		const attachment = match?.[2]
		if (!attachment || seen.has(attachment))
			throw new TypeError("Invalid IORegistry ID")
		seen.add(attachment)
		const rows = properties
			.map(row => row.replace(/^[ |]+/, "").trimEnd())
			.filter(Boolean)
		if (rows[0] === "{") {
			if (rows.pop() !== "}") throw new TypeError("Truncated USB properties")
			rows.shift()
		}
		if (rows.some(row => !/^".+" = .+/.test(row)))
			throw new TypeError("Invalid USB properties")
		// The registry root and USB host controllers are not peripherals.
		if (index === 0 && /^Root\s+<class IORegistryEntry,/.test(entry)) continue
		if (/^Apple\w*USB[XEOU]HCI\w*$/.test(match?.[1] ?? "")) continue
		const property = (key: string) => {
			const prefix = `"${key}" = `
			const values = rows.filter(row => row.startsWith(prefix))
			if (values.length > 1) throw new TypeError("Repeated USB property")
			return values[0]?.slice(prefix.length)
		}
		const id = (key: string) => {
			const value = property(key)
			if (!value || !/^\d+$/.test(value) || Number(value) > 65535)
				throw new TypeError("Invalid USB identifier")
			return Number(value)
		}
		if (supported(id("idVendor"), id("idProduct"))) devices.push(attachment)
		else other?.push(attachment)
	}
	return devices
}

const run = promisify(execFile)
const limits = {
	timeout: 3000,
	killSignal: "SIGKILL",
	maxBuffer: 1024 * 1024,
} as const

/** A rejected listing is unknown. Never turn a probe error into a removal. */
export async function listUsbDevices(
	platform = process.platform,
	list: (
		file: string,
		args: string[],
		options: typeof limits,
	) => Promise<{ stdout: string; stderr?: string }> = run,
	/** Optional attachment IDs for retry detection only, never automatic selection. */
	other?: string[],
): Promise<string[]> {
	if (platform !== "darwin" && platform !== "linux")
		throw new TypeError("Unsupported USB platform")
	const { stdout, stderr } =
		platform === "darwin"
			? await list("ioreg", ["-p", "IOUSB", "-l", "-w", "0"], limits)
			: await list("lsusb", [], limits)
	if (stderr?.trim()) throw new TypeError("Incomplete USB listing")
	return platform === "darwin"
		? parseIoreg(stdout, other)
		: parseLsusb(stdout, other)
}
