import { spawnSync } from "node:child_process"
import {
	closeSync,
	constants,
	fchmodSync,
	fchownSync,
	fstatSync,
	realpathSync,
	readlinkSync,
	type Stats,
	openSync,
	copyFileSync,
	mkdtempSync,
	mkdirSync,
	rmSync,
	lstatSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { WaveKitError } from "../utils/errors.js"
import { childAccessEnvironment } from "../access/runtime-hygiene.js"

// The image owns this account and its scratch home. Native runs keep the
// caller's identity. Never retry a failed setuid/setgid spawn as root.
export const DECODER_ID = 61031
export function containerDecoder(): boolean {
	return (
		process.env["WAVEKIT_CONTAINER_DECODERS"] === "1" &&
		process.getuid?.() === 0
	)
}

export function decoderOptions(env = childAccessEnvironment(process.env)) {
	return containerDecoder()
		? {
				uid: DECODER_ID,
				gid: DECODER_ID,
				env: { ...env, HOME: "/var/lib/wavekit-decoder" },
			}
		: { env }
}

// A fixed-owner mount can reject group changes yet still allow writes.
// Test the pipeline's directory descriptor with the decoder's credentials.
// Only a denied exclusive create warrants root, never a setuid failure,
// full disk or timeout.
const RECORDING_PROBE = `
	const fs = require("node:fs")
	const file = "/proc/self/fd/3/.wavekit-" + require("node:crypto").randomUUID()
	let fd
	try {
		fd = fs.openSync(file, "wx", 0o600)
	} catch (err) {
		process.exit(err.code === "EACCES" || err.code === "EPERM" ? 77 : 1)
	}
	fs.closeSync(fd)
	fs.unlinkSync(file)
`

function recordingNeedsRoot(fd: number): boolean {
	const probe = spawnSync(process.execPath, ["-e", RECORDING_PROBE], {
		uid: DECODER_ID,
		gid: DECODER_ID,
		env: {},
		stdio: ["ignore", "ignore", "ignore", fd],
		timeout: 2000,
		killSignal: "SIGKILL",
	})
	if (probe.error) throw probe.error
	if (probe.status === 77) return true
	if (probe.status !== 0)
		throw new WaveKitError(
			"Cannot verify native recording access",
			"DECODER_RECORDING_PROBE_FAILED",
		)
	return false
}

/**
 * Pass only the files a pipeline needs across the uid change. /proc/self/fd
 * reopens the inode with the child's credentials, so grant the decoder group
 * access to new files and the native recording directory. Parents stay private.
 */
export class DecoderFiles {
	constructor(private readonly gid = DECODER_ID) {}
	cwd: string | undefined
	readonly fds: number[] = []
	private pass(fd: number): string {
		this.fds.push(fd)
		return `/proc/self/fd/${2 + this.fds.length}`
	}

	config(path: string): string {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		const child = this.pass(fd)
		fchownSync(fd, -1, this.gid)
		fchmodSync(fd, 0o640)
		return child
	}

	/** Physical path of the folder where decoders can create entries. */
	private writableRecordingDir: string | undefined

	/** Follow the operator's links one at a time. A compromised decoder can
	 * only plant a link in its recording folder, or one it owns elsewhere:
	 * never follow those as root. Any other regular file is safe to copy. */
	private listSource(path: string): { source: string; entry: Stats } | null {
		let parent = isAbsolute(path) ? "/" : realpathSync(this.cwd ?? ".")
		let links = 0
		const parts = path.split("/")
		while (parts.length) {
			const name = parts.shift()!
			if (!name || name === ".") continue
			const source = join(parent, name)
			const entry = lstatSync(source, { throwIfNoEntry: false })
			if (entry?.isSymbolicLink()) {
				const calls = this.writableRecordingDir
				const planted =
					entry.uid === DECODER_ID ||
					(calls !== undefined && (parent + "/").startsWith(calls + "/"))
				if (planted && this.recordingNeedsRoot)
					throw new WaveKitError(
						"Unsafe decoder list path",
						"DECODER_LIST_UNSAFE",
					)
				if (planted || ++links > 40) return null
				const target = readlinkSync(source)
				if (isAbsolute(target)) parent = "/"
				parts.unshift(...target.split("/"))
			} else if (entry?.isDirectory()) parent = source
			else return !parts.length && entry?.isFile() ? { source, entry } : null
		}
		return null
	}

	/** Copy a pinned regular list, leaving the operator's permissions intact. */
	csv(path: string): string {
		const list = this.listSource(path)
		if (!list) return path
		const input = openSync(
			list.source,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		)
		try {
			// Still the file that was checked, even if a folder was swapped since.
			const opened = fstatSync(input)
			if (opened.dev !== list.entry.dev || opened.ino !== list.entry.ino)
				return path
			const dir = mkdtempSync(join(tmpdir(), "wavekit-csv-"))
			try {
				const copy = join(dir, "list.csv")
				copyFileSync(`/dev/fd/${input}`, copy, constants.COPYFILE_EXCL)
				return this.config(copy)
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		} finally {
			closeSync(input)
		}
	}

	debug(path: string): string {
		const fd = openSync(path, "wx", 0o600)
		const child = this.pass(fd)
		fchownSync(fd, -1, this.gid)
		fchmodSync(fd, 0o660)
		return child
	}

	recordingNeedsRoot = false

	recordingDirectory(path: string): string {
		// Make parents separately so the mkdir result identifies this exact leaf.
		mkdirSync(dirname(path), { recursive: true })
		const created = mkdirSync(path, { recursive: true }) !== undefined
		const fd = openSync(
			created ? path : realpathSync(path),
			constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
		)
		const child = this.pass(fd)
		if (!created || !this.grantRecordingAccess(fd))
			this.recordingNeedsRoot = recordingNeedsRoot(fd)
		if (!this.recordingNeedsRoot) this.writableRecordingDir = realpathSync(path)
		return child
	}

	// Change the open directory only. Some shares silently ignore chown
	// or chmod. Never add write access to the wrong group.
	private grantRecordingAccess(fd: number): boolean {
		let dir = fstatSync(fd)
		// The owner cannot use group bits in place of its own permissions.
		if (dir.uid === DECODER_ID) return (dir.mode & 0o300) === 0o300
		try {
			if (dir.gid !== this.gid) {
				fchownSync(fd, -1, this.gid)
				dir = fstatSync(fd)
				if (dir.gid !== this.gid) return false
			}
			if ((dir.mode & 0o030) !== 0o030) {
				fchmodSync(fd, (dir.mode & 0o7777) | 0o030)
				dir = fstatSync(fd)
			}
			return (dir.mode & 0o030) === 0o030
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code
			if (!["EPERM", "EACCES", "ENOTSUP", "EINVAL"].includes(code ?? ""))
				throw err
			return false
		}
	}

	close(): void {
		for (const fd of this.fds.splice(0)) closeSync(fd)
	}
}
