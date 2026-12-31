import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { isAbsolute } from "node:path"

// Offline only. The older readers reject the whole store for one unknown member.
export async function stripRollbackField(field, file, backup) {
	assert(field === "centre" || field === "callClear")
	assert(isAbsolute(file) && isAbsolute(backup))
	const info = await lstat(file)
	assert(info.isFile())
	const { uid, gid, mode } = info
	const original = await readFile(file)
	const text = new TextDecoder("utf-8", { fatal: true }).decode(original)
	const data = JSON.parse(text)
	const rows = field === "centre" ? data.savedFrequencies : data.keeps
	assert((field === "centre" ? data.version : data.schemaVersion) === 1)
	assert(Array.isArray(rows))
	for (const row of rows) delete row[field]

	// Never overwrite the recovery copy, including on a second invocation.
	await writeFile(backup, original, { flag: "wx", mode: 0o600, flush: true })
	const tmp = `${file}.${randomUUID()}.tmp`
	const handle = await open(tmp, "wx", 0o600)
	try {
		try {
			await handle.writeFile(JSON.stringify(data))
			if (process.getuid() !== uid) await handle.chown(uid, gid)
			await handle.chmod(mode & 0o777)
			await handle.sync()
		} finally {
			await handle.close()
		}
		await rename(tmp, file)
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => undefined)
		throw error
	}
}

if (import.meta.main) await stripRollbackField(...process.argv.slice(2))
