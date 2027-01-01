/** Freeze the names that existed before incomplete replay. Neither wall time nor
 * the current owner of an alias is evidence that a file belongs to this run. */
import { createHash, randomUUID } from "node:crypto"
import { constants, createReadStream } from "node:fs"
import {
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	statfs,
} from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { WaveKitError } from "../../../utils/errors.js"
import { atomicWrite } from "./atomic-write.js"
import { syncSnapshotDirectory as sync } from "./snapshot-output.js"

const MAX_FILES = 200_000
const MAX_BYTES = 12 * 1024 ** 3
const MAX_MANIFEST = 64 * 1024 ** 2
const seq = z.number().int().nonnegative().safe()
const manifest = z.object({
	generation: z.string().uuid(),
	through: seq,
	parts: z
		.array(z.string().regex(/^observations-\d{8}(?:-\d+)?\.jsonl$/))
		.max(MAX_FILES),
	files: z.array(z.string().max(512)).max(MAX_FILES),
	operations: z.array(z.string().max(256)).max(16384),
})
const recovery = ".history-recovery"
const building = recovery + ".building"
const retired = ".history-accepted"
const sha = (text: string) => createHash("sha256").update(text).digest("hex")
function refuse(): never {
	throw new WaveKitError(
		"Cannot secure scanner recovery history",
		"SCANNER_PERSIST_FAILED",
	)
}
async function inspect(path: string) {
	return lstat(path).catch((err: unknown) => {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
		throw err
	})
}
async function discardStage(parent: string, owns: () => boolean) {
	const path = join(parent, building)
	if ((await inspect(path))?.isDirectory() && owns())
		await rm(path, { recursive: true, force: true }).catch(() => undefined)
}
async function names(path: string) {
	const info = await inspect(path)
	if (!info) return []
	if (!info.isDirectory()) refuse()
	return readdir(path)
}
export async function hasDiscoveryFiles(root: string) {
	if (
		(await names(root)).some(name =>
			name.startsWith("discoveries.json.invalid-"),
		)
	)
		return true
	if ((await names(join(root, "evidence"))).some(name => name.startsWith("d_")))
		return true
	const recordings = join(root, "recordings")
	if ((await names(recordings)).length)
		for (const kind of ["dv", "analog"])
			if (
				(await names(join(recordings, kind))).some(name =>
					name.startsWith("d_"),
				)
			)
				return true
	return false
}
async function digest(file: string) {
	const hash = createHash("sha256")
	for await (const chunk of createReadStream(file)) hash.update(chunk)
	return hash.digest("hex")
}

export class HistoryRecovery {
	readonly files: Set<string>
	readonly operations: Set<string>
	private constructor(
		private readonly root: string,
		readonly data: z.infer<typeof manifest>,
		readonly second = false,
		public through = data.through,
	) {
		this.files = new Set(data.files)
		this.operations = new Set(data.operations)
	}
	static async read(root: string, owns: () => boolean) {
		// A crash after retirement can leave both full copies behind. Make
		// the rename durable before resuming the interrupted removal.
		const old = join(root, retired)
		if ((await inspect(old))?.isDirectory()) {
			await sync(root)
			if (!owns()) refuse()
			await rm(old, { recursive: true, force: true }).catch(() => undefined)
		}
		// A repair may have removed the reason to retry an interrupted copy.
		await discardStage(root, owns)
		const dir = join(root, recovery)
		const info = await inspect(dir)
		if (!info) return null
		if (!info.isDirectory()) refuse()
		await discardStage(dir, owns)
		const extra = await inspect(join(dir, "second"))
		if (extra && !extra.isDirectory()) refuse()
		const path = join(dir, extra ? "second" : "", "hold.json")
		const size = await lstat(path)
		if (!size.isFile() || size.size > MAX_MANIFEST) refuse()
		const text = await readFile(path, "utf8")
		const body = text.slice(65)
		if (sha(body) !== text.slice(0, 64)) refuse()
		const hold = new HistoryRecovery(
			root,
			manifest.parse(JSON.parse(body)),
			!!extra,
		)
		const watermark = join(dir, "through")
		if (await inspect(watermark))
			hold.through = Math.max(
				hold.data.through,
				seq.parse(JSON.parse(await readFile(watermark, "utf8"))),
			)
		if (extra) await sync(dir)
		await sync(root)
		return hold
	}
	static async create(
		root: string,
		through: number,
		parts: string[],
		owns: () => boolean,
		prior: HistoryRecovery | null,
	) {
		// A second incident must not let yesterday's protected list authorize today's deletions.
		// Two slots bound rescue storage even across repeated corruption and crashes.
		if (prior?.second) refuse()
		const parent = prior ? join(root, recovery) : root
		const dir = join(parent, building)
		if (!owns() || parts.length > MAX_FILES) refuse()
		await rm(dir, { recursive: true, force: true })
		const recordings = join(root, "recordings")
		const files: string[] = []
		if ((await names(recordings)).length)
			for (const kind of ["dv", "analog"]) {
				const folder = join(recordings, kind)
				for (const id of await names(folder)) {
					if (!owns()) refuse()
					if (!id.startsWith("d_")) continue
					for (const file of await names(join(folder, id))) {
						if (files.length >= MAX_FILES) refuse()
						files.push(id + "~" + file)
					}
				}
			}
		const operations = (await names(join(root, ".analog-operations"))).map(
			name => name.replace(/^\.staging-|\.cleanup$/g, ""),
		)
		const data = manifest.parse({
			generation: randomUUID(),
			through,
			parts,
			files,
			operations,
		})
		const body = JSON.stringify(data)
		if (Buffer.byteLength(body) + 65 > MAX_MANIFEST) refuse()
		const disk = await statfs(root)
		let budget =
			Math.min(MAX_BYTES, disk.bavail * disk.bsize - 2 * 1024 ** 3) -
			Buffer.byteLength(body) -
			65
		if (!owns() || budget < 0) refuse()
		const originals = parts.map(name => join("journal", name))
		if (await inspect(join(root, "discoveries.json")))
			originals.push("discoveries.json")
		try {
			await mkdir(join(dir, "journal"), { recursive: true, mode: 0o700 })
			for (const name of originals) {
				const path = join(root, name)
				const info = await lstat(path)
				budget -= info.size
				if (!owns() || !info.isFile() || budget < 0) refuse()
				const dst = join(dir, name)
				await copyFile(
					path,
					dst,
					constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
				)
				await sync(dst)
			}
			await atomicWrite(join(dir, "hold.json"), sha(body) + "\n" + body)
			await sync(join(dir, "journal"))
			await sync(dir)
			if (!owns()) refuse()
			await rename(dir, join(parent, prior ? "second" : recovery))
		} catch (err) {
			await discardStage(parent, owns).catch(() => undefined)
			throw err
		}
		await sync(parent)
		return new HistoryRecovery(root, data, !!prior)
	}

	/** Record the newest changes a replacement must include before publishing
	 * a snapshot that can cover them. The journal sequence otherwise suffices. */
	async cover(lastSeq: number) {
		if (lastSeq <= this.through) return
		const dir = join(this.root, recovery)
		await atomicWrite(join(dir, "through"), String(lastSeq))
		await sync(dir)
		this.through = lastSeq
	}
	async repaired(top: number) {
		const original = join(this.root, recovery, "discoveries.json")
		// Without the original, a sequence number cannot identify a replacement.
		return (
			top >= this.through &&
			!!(await inspect(original)) &&
			(await digest(join(this.root, "discoveries.json"))) ===
				(await digest(original))
		)
	}
	async release(owns: () => boolean) {
		const old = join(this.root, retired)
		if (!owns()) refuse()
		await rm(old, { recursive: true, force: true })
		if (!owns()) refuse()
		await rename(join(this.root, recovery), old)
		await sync(this.root)
		// A failed cleanup is outside the active inventory. Reuse this one slot.
		await rm(old, { recursive: true, force: true }).catch(() => undefined)
	}
}
