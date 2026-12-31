import { spawnSync } from "node:child_process"
import { z } from "zod"

export const receiverPort = 1234

export function settings(roles) {
	const ports = {}
	const port = z.coerce.number().int().min(1).max(65535)
	for (const [key, [value]] of Object.entries(
		roles ?? { RTL_TCP_PORT: [receiverPort] },
	))
		ports[key] = port.default(value)
	const gain = z.coerce.number().min(0)
	const frequency = z.coerce.number().int().min(1).max(4294967295)
	const rate = z.coerce.number().int().min(225001).max(3200000)
	const schema = z.object({
		...ports,
		RTL_TCP_FREQUENCY: frequency.default(446524920),
		RTL_TCP_SAMPLE_RATE: rate
			.refine(
				hz => hz <= 300000 || hz > 900000,
				"rtl_tcp rejects 300001–900000 Hz",
			)
			.default(2048000),
		RTL_TCP_GAIN: (roles
			? gain.max(50).multipleOf(0.1)
			: gain.max(100)
		).default(0),
		RTL_TCP_PPM: z.coerce.number().int().min(-200).max(200).default(0),
	})
	const result = schema.safeParse(process.env)
	if (result.success) return result.data
	const issue = result.error.issues[0]
	console.error(`Invalid ${issue.path.join(".")} (${issue.message})`)
	process.exit(1)
}

// Never connect to the single-client receiver. With a pid, only that
// process can establish readiness. Without one, identify a port conflict.
export function listener(port, pid) {
	const mac = process.platform === "darwin"
	const tool = mac ? "lsof" : "ss"
	const args = mac
		? [
				"-nP",
				"-a",
				...(pid ? ["-p", String(pid)] : []),
				`-iTCP:${port}`,
				"-sTCP:LISTEN",
				"-Fpcn",
			]
		: ["-H", "-ltnp", "sport", "=", `:${port}`]
	const { stdout, stderr, status, error } = spawnSync(tool, args, {
		encoding: "utf8",
		timeout: 3000,
		killSignal: "SIGKILL",
	})
	if (error?.code === "ENOENT")
		throw new TypeError(
			`Cannot find ${tool} on PATH. Install ${mac ? "lsof" : "iproute2"} and restart.`,
			{ cause: error },
		)
	// lsof exits 1 with no output when there are no matching descriptors.
	if (mac && status === 1 && !stdout && !stderr) return
	if (status !== 0 || stderr)
		throw new TypeError(
			`Cannot check port ${port} with ${tool}. Check permissions.`,
		)

	const rows = mac ? stdout.split(/^p/m) : stdout.split("\n")
	for (const row of rows) {
		if (!/(?:^n|\s)(?:127\.0\.0\.1|0\.0\.0\.0|\*|\[::1?\]):\d+/m.test(row))
			continue
		const owner = mac
			? /^(?<id>\d+)\nc(?<name>.+)/.exec(row)?.groups
			: /"(?<name>[^"]+)",pid=(?<id>\d+)/.exec(row)?.groups
		if (!owner) {
			if (!pid) return "another listener (process details unavailable)"
			throw new TypeError(
				`Cannot identify the listener on port ${port} with ${tool}. Check permissions.`,
			)
		}
		if (!pid || Number(owner.id) === pid)
			return `${owner.name} (PID ${owner.id})`
	}
}
