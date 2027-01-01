/**
 * Automatic, bounded pre-migration backup of the scanner state directory.
 *
 * Back up the scanner directory before a format change. A newer state is gated by the
 * caller before startup. A missing marker on a populated store means unmarked state.
 * Keep the old marker with the backup and any external recording Keeps under outside/.
 *
 * Only .building is mutable. Flush all files, links, directories and the receipt before
 * renaming it to a private partial. Until the marker moves, restart from the originals.
 * After the marker moves, publication needs just a rename, even if an original disappeared.
 * Earlier builds' partials cannot prove this ordering. Leave those unverified in place.
 * Only noteCleanLoad retires backups. A retirement is durable before recursive removal.
 *
 * Published scanner evidence and files under `recordings/`, `captures/` and `iq-captures/`
 * are hard links (finished files are
 * renamed into place, removed by unlink, never rewritten; staging `.tmp` paths excepted), everything
 * else is copied with a copy-on-write clone where the file system supports
 * one (APFS, btrfs, XFS reflink), else a plain copy: the journal is appended to and truncated in
 * place, so it must never share an inode with the backup. Symlinks are not followed or copied.
 * A link that fails (EPERM, EXDEV) falls back to a copy, whose size is checked against the margin
 * before it is made. Copied files, the receipt and every backup directory are flushed to disk
 * (fsync) before the rename into place, and the backups directory after it.
 */
import { SCANNER_STATE_FILE_VERSION } from "./state-versions.js"
import { createHash } from "node:crypto"
import { constants, createReadStream, type BigIntStatsFs } from "node:fs"
import {
	copyFile,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	statfs,
	writeFile,
} from "node:fs/promises"
import { dirname, join, resolve, sep } from "node:path"
import { z } from "zod"
import { RECORDING_KEEPS_FILE_NAME } from "@wavekit/api-types"
import type { ScannerStateBackupStatus } from "@wavekit/api-types"
import { WaveKitError } from "../utils/errors.js"
import { createComponentLogger } from "../utils/logger.js"
import type { Logger } from "../utils/logger.js"
import { processUid } from "./iq-capture/fs-guard.js"
import { isSweepable } from "./iq-capture/sweep.js"
import { IQ_CAPTURE_DIR } from "./scanner/iq-capture-contract.js"
import { SNAPSHOT_TEMP_NAME } from "./scanner/store/snapshot-output.js"
import { writeChunksSynced } from "./scanner/store/atomic-write.js"
import { HELD_JOURNAL_FORMAT } from "./scanner/store/held-recordings.js"
import { QUARANTINE_ROOT_DIR } from "./scanner/store/noise-quarantine.js"

export const STATE_ISSUES = {
	"state-unreadable":
		"WaveKit could not read scanner history. Check access to discoveries.json and journal/, then restart to resume scanning and saving.",
	"state-too-new":
		"A newer WaveKit saved this state. Nothing was deleted. Install the newer version again to resume scanning and saving.",
	"state-marker-unavailable":
		"WaveKit could not save the state format. Check scanner.storage.dir. If empty or holding only the marker, make sure WaveKit can open and sync each parent folder. Restart to resume scanning and saving.",
}
export type StateIssue = keyof typeof STATE_ISSUES

/** The marker file, at the top of the scanner state directory. */
export const STATE_FORMAT_FILE = "state-format.json"
/** The backups directory inside the state directory; never itself backed up. */
export const BACKUPS_DIR = ".backups"
/** The receipt written inside a backup. */
export const BACKUP_RECEIPT_FILE = "backup.json"
/**
 * Scanner state file version (`version` in discoveries.json, jobs.json, settings.json; the
 * persistence's FILE_VERSION). The reader and both writers share this value.
 */
export { SCANNER_STATE_FILE_VERSION } from "./state-versions.js"
/**
 * Bump before changing ANY stored format under the state root, including non-scanner
 * stores. See tests/unit/repo/state-formats.test.ts and docs/engineering/scanner-rules.md.
 */
export const SCANNER_STATE_REVISION = 4

/**
 * Free space the backup must leave on the volume: 2 GiB = 2048 MiB x 1,048,576 B, the scanner's
 * own `storage.minFreeDiskMb` default, so the backup never pushes the scanner into its low-disk
 * refusal. A backup that would leave less (free - bytes to copy < margin) is skipped.
 */
export const BACKUP_MIN_FREE_BYTES = 2048 * 1024 * 1024
/**
 * Files a backup may hold: 200,000 = the scanner's 10,000 `maxDiscoveries` default x up to
 * 10 files per discovery folder (recordings, sidecars, evidence) x 2 headroom. A larger tree is
 * not walked further and the backup is skipped (`too-many-files`), bounding the startup walk.
 */
export const BACKUP_MAX_FILES = 200_000
/** Limit proven generations after a healthy load, preserving creation sequence ties. */
export const BACKUP_MAX_KEPT = 2
/**
 * A backup expires once it is 14 days old: 14 x 86,400,000 ms = 1,209,600,000 ms, two weeks of
 * running on the new format, long enough to notice a regression that calls for a rollback...
 */
export const BACKUP_EXPIRY_MS = 14 * 86_400_000
/**
 * ...and once the state has loaded cleanly 3 times on the format it migrated to (counted in the
 * receipt, one per process start): an age alone could expire a backup on a core that never ran.
 */
export const BACKUP_EXPIRY_CLEAN_LOADS = 3
/**
 * Highest value of a receipt counter (`cleanLoads`, `ownFormatCleanLoads`, `seq`): the schema's
 * bound, so a counter stops there and the receipt stays valid (1,000,000 loads is centuries of
 * restarts; the expiry thresholds are far below it).
 */
export const BACKUP_RECEIPT_COUNT_MAX = 1_000_000
/** Exact recording list bound to the private stage by its receipt. */
export const BACKUP_LINKS_FILE = "links.json"
/** Folder inside a backup for files from outside the state directory (the keep store). */
export const BACKUP_OUTSIDE_DIR = "outside"
// Fixed private names bound scratch space across repeated interruptions.
const STAGE = ".building"
const RETIRED = ".retired"

async function syncDirectory(
	opts: Pick<PreMigrationBackupOptions, "fsync">,
	path: string,
): Promise<void> {
	try {
		await (opts.fsync ?? defaultFsync)(path, "dir")
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code
		if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EOPNOTSUPP")
			throw err
	}
}
/**
 * File operations in flight at once during the walk and the copy: 16 = 4x libuv's default
 * thread pool of 4, enough to keep every pool thread busy while results come back, small enough
 * that a 200,000-file tree never queues more than 16 requests (no burst of open descriptors).
 */
export const BACKUP_IO_CONCURRENCY = 16

/** Runs `fn` over `items` with at most `limit` in flight; rejects with the first failure. */
async function forEachLimited<T>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0
	let failed = false
	const worker = async (): Promise<void> => {
		while (!failed && next < items.length) {
			const item = items[next++] as T
			try {
				await fn(item)
			} catch (err) {
				failed = true
				throw err
			}
		}
	}
	const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
		worker(),
	)
	const results = await Promise.allSettled(workers)
	for (const r of results) if (r.status === "rejected") throw r.reason
}

export interface StateFormat {
	fileVersion: number
	heldJournalFormat: number
	revision: number
	prunedThrough?: number | undefined
}

export const CURRENT_SCANNER_STATE_FORMAT: StateFormat = {
	fileVersion: SCANNER_STATE_FILE_VERSION,
	heldJournalFormat: HELD_JOURNAL_FORMAT,
	revision: SCANNER_STATE_REVISION,
}

const CompatibilitySchema = z.object({
	fileVersion: z.number().int().min(0).max(1_000_000),
	heldJournalFormat: z.number().int().min(0).max(1_000_000),
	revision: z.number().int().min(0).max(1_000_000),
})
const FormatSchema = CompatibilitySchema.extend({
	prunedThrough: z.number().int().nonnegative().safe().optional(),
})

/** `f<fileVersion>-h<heldJournalFormat>-r<revision>`; validated integers only, never raw input. */
export function formatLabel(f: StateFormat): string {
	return `f${f.fileVersion}-h${f.heldJournalFormat}-r${f.revision}`
}

/** On-disk marker: a validated format, `unmarked` (state from a build before markers), `unknown` (malformed). */
type DiskFormat =
	| { kind: "format"; format: StateFormat }
	| { kind: "unmarked" }
	| { kind: "unknown" }
	| { kind: "unreadable" }

export type BackupSkipReason =
	| "unreadable"
	| "low-disk"
	| "disk-unknown"
	| "too-many-files"
	| "copy-failed"

export type BackupNoneReason = "same-format" | "fresh"

export interface StateBackupTaken {
	unverified?: true
	kind: "taken"
	fromFormat: string
	toFormat: string
	/** Path relative to the state directory (`.backups/pre-<from>.<ms>`). */
	path: string
	files: number
	copiedBytes: number
	linkedFiles: number
	/** Whether the keep store (keepsFile) was copied into `outside/`. */
	keepsCopied: boolean
}

export interface StateBackupSkipped {
	unverified?: true
	kind: "skipped"
	reason: BackupSkipReason
	fromFormat: string
	toFormat: string
	/** Bytes to copy and free bytes measured (low-disk only). */
	neededBytes?: number
	freeBytes?: number
}

export interface StateBackupNone {
	unverified?: true
	kind: "none"
	reason: BackupNoneReason
	toFormat: string
}

/** Only settled publication permits a writable start. */
export interface StateBackupPending {
	kind: "pending"
	completion?: Promise<StateBackupOutcome>
	fromFormat: string
	toFormat: string
}

export type StateBackupOutcome =
	| StateBackupTaken
	| StateBackupPending
	| StateBackupSkipped
	| StateBackupNone

/**
 * The outcome as scanner status shows it (`ScannerStatus.stateBackup`), `pending` included; null
 * before the check.
 */
export function backupStatusOf(
	outcome: StateBackupOutcome | null,
): ScannerStateBackupStatus | null {
	if (outcome === null) return null
	return {
		outcome: outcome.kind,
		toFormat: outcome.toFormat,
		...("fromFormat" in outcome && { fromFormat: outcome.fromFormat }),
		...("reason" in outcome && { reason: outcome.reason }),
		...("unverified" in outcome && { unverified: outcome.unverified }),
		...(outcome.kind === "taken" && { path: outcome.path }),
	}
}

export interface StatFsLike {
	bavail: bigint | number
	bsize: bigint | number
}

export interface PreMigrationBackupOptions {
	/** Process startup must not admit writers unless the marker is durable. */
	requireMarker?: boolean
	/** Stop between operations and drain outstanding I/O before releasing ownership. */
	signal?: AbortSignal
	progress?: () => void
	protectedMode?: boolean
	/** The scanner state directory. */
	dir: string
	logger: Logger
	now: () => number
	/** Injectable for tests; `fs.statfs(path, { bigint: true })` by default. */
	statfs?: (path: string) => Promise<StatFsLike>
	/** Injectable for tests; `fs.link` by default. */
	link?: (existing: string, target: string) => Promise<void>
	/** The format this build writes; CURRENT_SCANNER_STATE_FORMAT by default. */
	format?: StateFormat
	/** BACKUP_MAX_FILES by default; injectable so the bound is testable. */
	maxFiles?: number
	/**
	 * The recording keep store (`<stateDir>/recording-keeps.json`), outside the scanner directory;
	 * copied into the backup's `outside/` folder when given and present.
	 */
	keepsFile?: string
	/**
	 * Injectable for tests; by default opens the path and flushes it to disk (`FileHandle.sync`).
	 * Only unsupported directory sync may be ignored for a backup.
	 */
	fsync?: (path: string, kind: "file" | "dir") => Promise<void>
}

/** Thrown inside the copy when a link fallback's copy would cross BACKUP_MIN_FREE_BYTES. */
class FallbackLowDisk extends WaveKitError {
	/** `size`: the bytes of the copy that tripped the check, counted in the skip's neededBytes. */
	constructor(readonly size: number) {
		super(
			"A hard-link fallback copy would leave less than the free-space margin",
			"STATE_BACKUP_LOW_DISK",
		)
	}
}

async function defaultFsync(
	path: string,
	_kind: "file" | "dir",
): Promise<void> {
	// Read-only for both: fsync needs no write access, and a copy is never written through it.
	const handle = await open(path, "r")
	try {
		await handle.sync()
	} finally {
		await handle.close()
	}
}

async function readDiskFormat(dir: string): Promise<DiskFormat> {
	let text: string
	try {
		text = await readFile(join(dir, STATE_FORMAT_FILE), "utf8")
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT")
			return { kind: "unmarked" }
		return { kind: "unreadable" }
	}
	try {
		const raw: unknown = JSON.parse(text)
		const parsed = FormatSchema.safeParse(raw)
		if (parsed.success) return { kind: "format", format: parsed.data }
		// An invalid watermark must not hide a newer format or be overwritten.
		const version = CompatibilitySchema.safeParse(raw)
		if (!version.success) return { kind: "unknown" }
		const disk = { kind: "format" as const, format: version.data }
		return isNewer(disk) ? disk : { kind: "unreadable" }
	} catch {
		return { kind: "unknown" }
	}
}

/** Compare independently. A higher revision still wins if a different field went down. */
function isNewer(disk: DiskFormat, current = CURRENT_SCANNER_STATE_FORMAT) {
	return (
		disk.kind === "format" &&
		(disk.format.fileVersion > current.fileVersion ||
			disk.format.heldJournalFormat > current.heldJournalFormat ||
			disk.format.revision > current.revision)
	)
}

/** An I/O error holds writes for the whole start, even if access returns later. */
export async function readMarkerIssue(
	dir: string,
	current = CURRENT_SCANNER_STATE_FORMAT,
): Promise<StateIssue | undefined> {
	const disk = await readDiskFormat(dir)
	if (disk.kind === "unreadable") return "state-marker-unavailable"
	return isNewer(disk, current) ? "state-too-new" : undefined
}

/** Whether the directory holds anything besides the marker and backups; missing is `empty`. */
async function stateKind(
	dir: string,
): Promise<"state" | "empty" | "unreadable"> {
	try {
		const names = await readdir(dir)
		return names.some(
			n =>
				n !== STATE_FORMAT_FILE &&
				n !== BACKUPS_DIR &&
				!/^state-format\.json\.\d+\.tmp$/.test(n),
		)
			? "state"
			: "empty"
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT"
			? "empty"
			: "unreadable"
	}
}

interface PlannedFile {
	rel: string
	size: number
	hardLink: boolean
}

interface Plan {
	files: PlannedFile[]
	dirs: string[]
	copyBytes: number
	overflow: boolean
}

/** Trees whose finished files are renamed into place and never rewritten (see the module comment). */
const WRITE_ONCE_TREES = ["recordings", "captures", IQ_CAPTURE_DIR]

function writtenOnce(rel: string): boolean {
	const parts = rel.split(sep)
	// EvidenceStore syncs each new IQ file, sidecar or replacement PSD before
	// renaming it into place. A later write never modifies the linked inode.
	if (parts[0] === "evidence")
		return (
			parts.length === 3 &&
			!!parts[1]?.startsWith("d_") &&
			/^(?:psd\.json|iq-\d+\.(?:cu8|json))$/.test(parts[2]!)
		)
	if (!WRITE_ONCE_TREES.includes(parts[0] ?? "")) return false
	// Staging (`.tmp/` folders, `*.tmp` files) may still be written in place.
	return !parts.some(p => p === ".tmp" || p.endsWith(".tmp"))
}

/**
 * Top-level entries a backup never holds: the backups themselves, and the bounded noise
 * quarantine (noise-quarantine.ts: up to 500 MiB of discarded audio pruned after 7 days, so a
 * copy in a backup would cost that space again and outlive its age bound; not scanner state).
 */
const NOT_BACKED_UP = new Set([BACKUPS_DIR, QUARANTINE_ROOT_DIR])

/**
 * Recursive walk (symlinks, `.backups` and `quarantine` skipped), stopping past `maxFiles`; then the sizes of
 * the copied files (hard-linked ones cost no space and need no lstat), BACKUP_IO_CONCURRENCY at once.
 */
async function planTree(opts: PreMigrationBackupOptions): Promise<Plan> {
	const root = resolve(opts.dir)
	const maxFiles = opts.maxFiles ?? BACKUP_MAX_FILES
	const plan: Plan = { files: [], dirs: [], copyBytes: 0, overflow: false }
	const stack: string[] = [""]
	while (stack.length > 0) {
		opts.progress?.()
		const rel = stack.pop() ?? ""
		const entries = await readdir(join(root, rel), { withFileTypes: true })
		const iq =
			opts.protectedMode && rel === IQ_CAPTURE_DIR
				? await lstat(join(root, rel))
				: null
		for (const e of entries) {
			if (
				rel === "" &&
				(NOT_BACKED_UP.has(e.name) ||
					(e.isFile() && SNAPSHOT_TEMP_NAME.test(e.name)) ||
					/^state-format\.json\.\d+\.tmp$/.test(e.name))
			)
				continue
			if (
				rel === "" &&
				[BACKUP_RECEIPT_FILE, BACKUP_LINKS_FILE, BACKUP_OUTSIDE_DIR].includes(
					e.name,
				)
			)
				throw new WaveKitError("Reserved backup path", "STATE_BACKUP_PATH")
			const childRel = rel === "" ? e.name : join(rel, e.name)
			if (e.isDirectory()) {
				plan.dirs.push(childRel)
				stack.push(childRel)
				continue
			}
			if (!e.isFile()) continue
			// The guarded IQ sweep now runs after backup. Omit only its disposable files.
			if (
				iq?.isDirectory() &&
				iq.uid === processUid() &&
				!(iq.mode & 0o077) &&
				isSweepable(e.name)
			) {
				const file = await lstat(join(root, childRel))
				if (file.isFile() && file.uid === iq.uid && file.dev === iq.dev)
					continue
			}
			if (plan.files.length >= maxFiles) {
				plan.overflow = true
				return plan
			}
			plan.files.push({
				rel: childRel,
				size: 0,
				hardLink: writtenOnce(childRel),
			})
		}
	}
	const copied = plan.files.filter(f => !f.hardLink)
	await forEachLimited(copied, BACKUP_IO_CONCURRENCY, async f => {
		opts.progress?.()
		f.size = (await lstat(join(root, f.rel))).size
	})
	for (const f of copied) plan.copyBytes += f.size
	return plan
}

function toNumber(v: bigint | number): number {
	return typeof v === "bigint" ? Number(v) : v
}

const ReceiptSchema = z
	.object({
		fromFormat: z
			.string()
			.max(64)
			.regex(/^(?:unmarked|unknown|f\d+-h\d+-r\d+)$/),
		toFormat: z.string().max(64),
		takenAt: z.string().max(64),
		takenAtMs: z.number().int().min(0).optional(),
		cleanLoads: z
			.number()
			.int()
			.min(0)
			.max(BACKUP_RECEIPT_COUNT_MAX)
			.optional(),
		ownFormatCleanLoads: z
			.number()
			.int()
			.min(0)
			.max(BACKUP_RECEIPT_COUNT_MAX)
			.optional(),
		seq: z.number().int().min(0).max(BACKUP_RECEIPT_COUNT_MAX).optional(),
		files: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
		copiedBytes: z
			.number()
			.int()
			.min(0)
			.max(Number.MAX_SAFE_INTEGER)
			.optional(),
		linkedFiles: z
			.number()
			.int()
			.min(0)
			.max(Number.MAX_SAFE_INTEGER)
			.optional(),
		keepsCopied: z.boolean().optional(),
		// Older builds may have renamed a directory while still waiting for recordings.
		linksPending: z.literal(true).optional(),
		freeBytes: z.number().optional(),
		unverified: z.literal(true).optional(),
		linksSha256: z.string().optional(),
	})
	.passthrough()
type Receipt = z.infer<typeof ReceiptSchema>

interface Backup {
	name: string
	receipt: Receipt
}

function ifMissing(err: unknown): null {
	if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
	throw err
}

async function digest(path: string) {
	const hash = createHash("sha256")
	for await (const chunk of createReadStream(path)) hash.update(chunk)
	return hash.digest("hex")
}

/** A missing legacy receipt is distinct from an I/O failure reading a receipt. */
async function listBackups(root: string) {
	const complete: Backup[] = []
	const ready: Backup[] = []
	const unverified: Backup[] = []
	const names = new Set<string>()
	const inventory = {
		complete,
		ready,
		unverified,
		names,
		lastSeq: 0,
		receiptless: false,
	}
	const st = await lstat(root).catch(ifMissing)
	if (!st) return inventory
	if (!st.isDirectory())
		throw new WaveKitError("Invalid backup root", "STATE_BACKUP_ROOT")
	for (const name of await readdir(root)) {
		names.add(name)
		const partial = name.startsWith(".pre-") && name.includes(".partial-")
		if (!partial && !name.startsWith("pre-")) continue
		const path = join(root, name)
		if (!(await lstat(path)).isDirectory())
			throw new WaveKitError("Invalid backup directory", "STATE_BACKUP_ROOT")
		const file = join(path, BACKUP_RECEIPT_FILE)
		const stat = await lstat(file).catch(ifMissing)
		// Older expiry could unlink the receipt before failing to remove the tree.
		if (!stat) {
			inventory.receiptless = true
			continue
		}
		if (!stat.isFile() || stat.size > 64 * 1024)
			throw new WaveKitError("Invalid backup receipt", "STATE_BACKUP_RECEIPT")
		const text = await readFile(file, "utf8")
		let receipt: Receipt
		try {
			receipt = ReceiptSchema.parse(JSON.parse(text))
		} catch (err) {
			// Older versions wrote the first receipt directly into a visible partial.
			if (!partial) throw err
			inventory.receiptless = true
			continue
		}
		const item = { name, receipt }

		const list = join(path, BACKUP_LINKS_FILE)
		if (
			receipt.unverified ||
			receipt.linksPending ||
			receipt.freeBytes !== undefined
		)
			unverified.push(item)
		else if (partial) {
			if (
				receipt.linksSha256 &&
				receipt.linksSha256 === (await digest(list).catch(ifMissing))
			)
				ready.push(item)
			else unverified.push(item)
		} else if (!receipt.linksSha256 && (await lstat(list).catch(ifMissing)))
			unverified.push(item)
		else complete.push(item)
	}
	for (const b of complete)
		inventory.lastSeq = Math.max(inventory.lastSeq, b.receipt.seq ?? 0)
	return inventory
}

function freeName(names: Set<string>, base: string) {
	let name = base
	for (let i = 1; names.has(name); i++) name = base + "-" + i
	names.add(name)
	return name
}

function taken({ name, receipt: r }: Backup): StateBackupTaken {
	return {
		kind: "taken",
		fromFormat: r.fromFormat,
		toFormat: r.toFormat,
		path: join(BACKUPS_DIR, name),
		files: r.files ?? 0,
		copiedBytes: r.copiedBytes ?? 0,
		linkedFiles: r.linkedFiles ?? 0,
		keepsCopied: r.keepsCopied ?? false,
	}
}

/** The deadline bounds inactivity, not the size of the store. A stalled disk still permits listening. */
export async function prepareStateForStartup(
	opts: PreMigrationBackupOptions,
	waitMs = 10_000,
): Promise<StateBackupOutcome> {
	const pending: StateBackupPending = {
		kind: "pending",
		fromFormat: "unknown",
		toFormat: formatLabel(opts.format ?? CURRENT_SCANNER_STATE_FORMAT),
	}
	const idle = Promise.withResolvers<StateBackupPending>()
	const deadline = Number.isFinite(waitMs)
		? setTimeout(() => idle.resolve(pending), waitMs).unref()
		: null
	const progress = () => {
		opts.signal?.throwIfAborted()
		deadline?.refresh()
	}
	const notice = setTimeout(
		() =>
			opts.logger.info(
				"Preparing scanner history. Listening and saving will start after the backup.",
			),
		5000,
	).unref()
	const completion = prepare({ ...opts, progress }, pending).catch(
		(): StateBackupSkipped => ({
			kind: "skipped",
			reason: "copy-failed",
			fromFormat: pending.fromFormat,
			toFormat: pending.toFormat,
		}),
	)
	pending.completion = completion
	try {
		return await Promise.race([completion, idle.promise])
	} finally {
		if (deadline) clearTimeout(deadline)
		clearTimeout(notice)
	}
}

// One startup writer. Reuse a single temporary name even when every process is
// killed after the file sync. Remove stale scratch before opening it for writing.
async function stageJson(file: string, data: unknown) {
	const tmp = file + ".0.tmp"
	await rm(tmp, { force: true })
	await writeChunksSynced(tmp, [JSON.stringify(data) + "\n"])
	return tmp
}

export async function prunedThrough(dir: string) {
	const disk = await readDiskFormat(dir)
	if (disk.kind === "unreadable")
		throw new WaveKitError(
			"Cannot read scanner marker",
			"STATE_MARKER_UNAVAILABLE",
		)
	return disk.kind === "format" ? (disk.format.prunedThrough ?? 0) : 0
}

/** One writer, on the journal queue. A visible rename is not proof of an earlier sync. */
export async function requireSnapshot(
	dir: string,
	through: number,
	owns: () => boolean,
) {
	if (!through) return
	const disk = await readDiskFormat(dir)
	if (
		disk.kind !== "format" ||
		formatLabel(disk.format) !== formatLabel(CURRENT_SCANNER_STATE_FORMAT) ||
		!owns()
	)
		throw new WaveKitError(
			"Cannot advance scanner marker",
			"STATE_MARKER_UNAVAILABLE",
		)
	const file = join(dir, STATE_FORMAT_FILE)
	if ((disk.format.prunedThrough ?? 0) < through) {
		const tmp = await stageJson(file, {
			...disk.format,
			prunedThrough: through,
		})
		if (!owns())
			throw new WaveKitError(
				"Scanner ownership lost",
				"STATE_MARKER_UNAVAILABLE",
			)
		await rename(tmp, file)
	}
	await defaultFsync(dir, "dir")
}
async function publishMarker(
	opts: PreMigrationBackupOptions,
	disk: DiskFormat,
	fresh = false,
) {
	const dir = resolve(opts.dir)
	const current = opts.format ?? CURRENT_SCANNER_STATE_FORMAT
	if (opts.protectedMode) await mkdir(dir, { recursive: true, mode: 0o700 })
	const file = join(dir, STATE_FORMAT_FILE)
	opts.progress?.()
	const watermark =
		disk.kind === "format" ? disk.format.prunedThrough : undefined
	const tmp = await stageJson(
		file,
		watermark ? { ...current, prunedThrough: watermark } : current,
	)
	// Check after syncing the temporary marker, immediately before replacement.
	if (await readMarkerIssue(dir, current))
		throw new WaveKitError(
			"Cannot safely replace the state format marker",
			"STATE_MARKER_UNAVAILABLE",
		)
	opts.progress?.()
	await rename(tmp, file)
	if (opts.requireMarker) {
		// No store can populate a newly created path until every parent sync succeeds.
		for (let path = await realpath(dir); ; path = dirname(path)) {
			await (opts.fsync ?? defaultFsync)(path, "dir")
			if (!fresh || dirname(path) === path) break
		}
	} else if (!fresh) await syncDirectory(opts, dir)
}

async function prepare(
	opts: PreMigrationBackupOptions,
	pending: StateBackupPending,
): Promise<StateBackupOutcome> {
	const dir = resolve(opts.dir)
	const root = join(dir, BACKUPS_DIR)
	const { toFormat } = pending
	const log = createComponentLogger(opts.logger, "StateBackup")
	const disk = await readDiskFormat(dir)
	const blocked: StateBackupSkipped = {
		kind: "skipped",
		reason: "unreadable",
		fromFormat: "unknown",
		toFormat,
	}
	if (disk.kind === "unreadable" || isNewer(disk, opts.format)) return blocked
	const inventory = await listBackups(root).catch(() => null)
	const kind = await stateKind(dir)
	if (!inventory || kind === "unreadable") return blocked
	const fromFormat =
		disk.kind === "format" ? formatLabel(disk.format) : disk.kind
	pending.fromFormat = fromFormat
	const warning: { unverified?: true } =
		inventory.receiptless || inventory.unverified.length
			? { unverified: true as const }
			: {}
	const scratch = join(root, STAGE)
	const publish = async (b: Backup): Promise<StateBackupTaken> => {
		opts.progress?.()
		const name = freeName(
			inventory.names,
			`pre-${b.receipt.fromFormat}.${b.receipt.takenAtMs}`,
		)
		const final = join(root, name)
		await rename(join(root, b.name), final)
		await syncDirectory(opts, root)
		// Publication is complete. A leftover list never makes this a pending copy again.
		await rm(join(final, BACKUP_LINKS_FILE), { force: true }).catch(err =>
			log.warn({ err }, "Could not remove the backup recording list"),
		)
		const result = { ...taken({ name, receipt: b.receipt }), ...warning }
		log.info(result, "Scanner state backup retained")
		return result
	}
	let resumed: StateBackupTaken | undefined
	for (const b of inventory.ready) {
		if (b.receipt.toFormat === fromFormat) {
			// Even if the previous process only saw the marker rename, make it durable first.
			await syncDirectory(opts, dir)
			resumed = await publish(b)
			inventory.lastSeq = Math.max(inventory.lastSeq, b.receipt.seq ?? 0)
		} else if (
			b.receipt.fromFormat === fromFormat &&
			fromFormat !== toFormat &&
			kind === "state"
		) {
			// Move back to scratch before deleting. A cut during rm cannot damage the inventory.
			await rm(scratch, { recursive: true, force: true })
			await rename(join(root, b.name), scratch)
		} else warning.unverified = true
	}
	if (kind === "empty" || fromFormat === toFormat) {
		await publishMarker(opts, disk, kind === "empty")
		return (
			resumed ?? {
				kind: "none",
				reason: kind === "empty" ? "fresh" : "same-format",
				toFormat,
				...warning,
			}
		)
	}
	try {
		// Exactly one scratch tree even when every retry runs out of space.
		if (inventory.names.has(STAGE) || inventory.ready.length) {
			await syncDirectory(opts, root)
			await rm(scratch, { recursive: true, force: true })
		}
		const staged = await stageBackup(opts, inventory, fromFormat, toFormat)
		if ("kind" in staged) return { ...staged, ...warning }
		await publishMarker(opts, disk)
		return await publish(staged)
	} catch (err) {
		log.warn({ err }, "Scanner state backup paused until restart")
		return {
			kind: "skipped",
			reason: "copy-failed",
			fromFormat,
			toFormat,
			...warning,
		}
	}
}

/** Build only in empty scratch. A torn fallback is discarded with the entire stage. */
async function stageBackup(
	opts: PreMigrationBackupOptions,
	inventory: Awaited<ReturnType<typeof listBackups>>,
	fromFormat: string,
	toFormat: string,
): Promise<Backup | StateBackupSkipped> {
	const dir = resolve(opts.dir)
	const root = join(dir, BACKUPS_DIR)
	const scratch = join(root, STAGE)
	const skipped = (
		reason: BackupSkipReason,
		extra: { neededBytes?: number; freeBytes?: number } = {},
	): StateBackupSkipped => ({
		kind: "skipped",
		reason,
		fromFormat,
		toFormat,
		...extra,
	})
	const plan = await planTree(opts)
	if (plan.overflow) return skipped("too-many-files")
	const keeps = opts.keepsFile
		? await lstat(opts.keepsFile).catch(ifMissing)
		: null
	const keepsSize = keeps?.isFile() ? keeps.size : null
	const keepsCopied = keepsSize !== null
	let copiedBytes = plan.copyBytes + (keepsSize ?? 0)
	const fsStat = await (opts.statfs ?? defaultStatfs)(dir).catch(() => null)
	if (!fsStat) return skipped("disk-unknown")
	const freeBytes = toNumber(fsStat.bavail) * toNumber(fsStat.bsize)
	if (!Number.isFinite(freeBytes) || freeBytes < 0)
		return skipped("disk-unknown")
	if (freeBytes - copiedBytes < BACKUP_MIN_FREE_BYTES)
		return skipped("low-disk", { neededBytes: copiedBytes, freeBytes })
	const seq = inventory.lastSeq + 1
	if (seq > BACKUP_RECEIPT_COUNT_MAX) return skipped("copy-failed")
	const takenAtMs = opts.now()
	const sync = opts.fsync ?? defaultFsync
	const copy = async (src: string, dst: string) => {
		await copyFile(
			src,
			dst,
			constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
		)
		await sync(dst, "file")
	}
	const write = async (name: string, text: string) => {
		const path = join(scratch, name)
		await writeFile(path, text, { flag: "wx" })
		await sync(path, "file")
	}
	await mkdir(root, { recursive: true })
	await mkdir(scratch, { mode: 0o700 })
	if (keepsCopied) plan.dirs.push(BACKUP_OUTSIDE_DIR)
	await forEachLimited(plan.dirs, BACKUP_IO_CONCURRENCY, async d => {
		opts.progress?.()
		await mkdir(join(scratch, d), { recursive: true })
	})
	if (keepsCopied && opts.keepsFile)
		await copy(
			opts.keepsFile,
			join(scratch, BACKUP_OUTSIDE_DIR, RECORDING_KEEPS_FILE_NAME),
		)
	let linkedFiles = 0
	try {
		await forEachLimited(plan.files, BACKUP_IO_CONCURRENCY, async f => {
			opts.progress?.()
			const src = join(dir, f.rel)
			const dst = join(scratch, f.rel)
			if (f.hardLink) {
				try {
					await (opts.link ?? link)(src, dst)
					linkedFiles++
					return
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") throw err
				}
				const size = (await lstat(src)).size
				if (freeBytes - copiedBytes - size < BACKUP_MIN_FREE_BYTES)
					throw new FallbackLowDisk(size)
				copiedBytes += size
			}
			await copy(src, dst)
		})
	} catch (err) {
		if (err instanceof FallbackLowDisk)
			return skipped("low-disk", {
				neededBytes: copiedBytes + err.size,
				freeBytes,
			})
		throw err
	}
	opts.progress?.()
	const list = JSON.stringify(
		plan.files.filter(f => f.hardLink).map(f => f.rel),
	)
	await write(BACKUP_LINKS_FILE, list)
	const receipt = {
		fromFormat,
		toFormat,
		takenAt: new Date(takenAtMs).toISOString(),
		takenAtMs,
		seq,
		cleanLoads: 0,
		ownFormatCleanLoads: 0,
		files: plan.files.length,
		copiedBytes,
		linkedFiles,
		keepsCopied,
		linksSha256: createHash("sha256").update(list).digest("hex"),
	}
	await write(BACKUP_RECEIPT_FILE, JSON.stringify(receipt) + "\n")
	await forEachLimited(plan.dirs, BACKUP_IO_CONCURRENCY, d => {
		opts.progress?.()
		return syncDirectory(opts, join(scratch, d))
	})
	await syncDirectory(opts, scratch)
	const name = freeName(
		inventory.names,
		`.pre-${fromFormat}.partial-${takenAtMs}`,
	)
	await rename(scratch, join(root, name))
	await syncDirectory(opts, root)
	await syncDirectory(opts, dir)
	return { name, receipt }
}

export interface CleanLoadOptions {
	afterExpiry?: (remaining: StateBackupTaken | StateBackupNone) => void
	dir: string
	logger: Logger
	now: () => number
	format?: StateFormat
}

/** The sole deletion point for published backups. No age or count decision during migration. */
export async function noteCleanLoad(opts: CleanLoadOptions): Promise<string[]> {
	const log = createComponentLogger(opts.logger, "StateBackup")
	const root = join(resolve(opts.dir), BACKUPS_DIR)
	const own = formatLabel(opts.format ?? CURRENT_SCANNER_STATE_FORMAT)
	const inventory = await listBackups(root).catch(() => null)
	if (!inventory || inventory.ready.length) return []
	const { complete, unverified, names } = inventory
	const retired = join(root, RETIRED)
	const cleanup = async () => {
		// A cut during recursive removal must never resurrect a receiptless pre-* directory.
		await syncDirectory({}, root)
		await rm(retired, { recursive: true, force: true })
	}
	if (names.has(RETIRED))
		await cleanup().catch(err =>
			log.warn({ err }, "Could not clear expired scanner state"),
		)
	const expired: string[] = []
	const sequence = (b: Backup) => b.receipt.seq ?? 0
	const proven = complete
		.filter(b => b.receipt.linksSha256)
		.sort((a, b) => sequence(b) - sequence(a))
	// Only strictly newer proven generations count toward the cap. A clock cannot break a tie.
	const cutoff = proven[BACKUP_MAX_KEPT - 1]?.receipt.seq ?? 0
	for (const b of [...complete, ...unverified].sort(
		(a, b) => sequence(a) - sequence(b),
	)) {
		const r = b.receipt
		const field =
			r.toFormat === own
				? "cleanLoads"
				: r.fromFormat === own
					? "ownFormatCleanLoads"
					: null
		const count = field
			? Math.min((r[field] ?? 0) + 1, BACKUP_RECEIPT_COUNT_MAX)
			: 0
		const ageMs = opts.now() - (r.takenAtMs ?? Date.parse(r.takenAt))
		const excess = proven.includes(b) && sequence(b) < cutoff
		const path = join(root, b.name)
		try {
			if (
				excess ||
				(ageMs >= BACKUP_EXPIRY_MS && count >= BACKUP_EXPIRY_CLEAN_LOADS)
			) {
				await rename(path, retired)
				expired.push(b.name)
				if (opts.afterExpiry) {
					const survivor = complete
						.filter(c => !expired.includes(c.name))
						.sort((a, b) => sequence(b) - sequence(a))[0]
					const remaining: StateBackupTaken | StateBackupNone = survivor
						? taken(survivor)
						: { kind: "none", reason: "same-format", toFormat: own }
					if (
						inventory.receiptless ||
						unverified.some(c => !expired.includes(c.name))
					)
						remaining.unverified = true
					opts.afterExpiry(remaining)
				}
				await cleanup()
				log.info(
					{ backup: b.name, ageMs },
					"Removed an expired scanner state backup",
				)
			} else if (field) {
				const file = join(path, BACKUP_RECEIPT_FILE)
				const tmp = await stageJson(file, {
					...r,
					[field]: count,
				})
				await rename(tmp, file)
			}
		} catch (err) {
			log.warn(
				{ err, backup: b.name },
				"Could not finish scanner state backup maintenance",
			)
		}
	}
	return expired
}

async function defaultStatfs(path: string): Promise<BigIntStatsFs> {
	return await statfs(path, { bigint: true })
}
