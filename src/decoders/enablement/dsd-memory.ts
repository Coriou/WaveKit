import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { atomicWrite } from "../../core/scanner/store/atomic-write.js"
import type { Logger } from "../../utils/logger.js"
import {
	DSD_DIGITAL_MEMORY_MS,
	DSD_MAX_TIERS,
	dsdTierKey,
} from "./dsd-activity.js"

const FILE_VERSION = 1
const REFRESH_MS = 5 * 60_000
const Channel = z.strictObject({
	decoderId: z.string().min(1).max(256),
	sourceId: z.string().min(1).max(256),
	hz: z.number().int().positive().safe(),
	checkedAt: z.number().int().positive().safe(),
})
export type DigitalProof = z.infer<typeof Channel>
const Memory = z.strictObject({
	version: z.literal(FILE_VERSION),
	channels: z.array(Channel).max(DSD_MAX_TIERS),
})

/** One writer, coalesced across all slots. No disk work on the link event. */
export class DsdMemory {
	private readonly file: string
	private readonly entries = new Map<
		string,
		{ proof: DigitalProof; until: number; loaded: boolean }
	>()
	private failed = false
	private readOnly = false
	private timer: NodeJS.Timeout | undefined
	private timerAt = 0
	private refreshAt = 0
	private writing = Promise.resolve()

	constructor(
		dir: string,
		private readonly log: Logger,
		private readonly monoNow: () => number,
		private readonly lostOwnership?: () => boolean,
	) {
		this.file = join(dir, "decoder-digital-memory.json")
	}

	async load(): Promise<void> {
		try {
			if ((await stat(this.file)).size > 1_048_576) {
				this.readOnly = true
				this.log.warn("Digital memory too large, starting empty")
				return
			}
			const raw: unknown = JSON.parse(await readFile(this.file, "utf8"))
			const probe = z.object({ version: z.number() }).safeParse(raw)
			if (probe.success && probe.data.version > FILE_VERSION)
				this.readOnly = true
			const { channels } = Memory.parse(raw)
			const wall = Date.now()
			const now = this.monoNow()
			for (const proof of channels.sort((a, b) => a.checkedAt - b.checkedAt)) {
				const age = wall - proof.checkedAt
				if (age < 0 || age >= DSD_DIGITAL_MEMORY_MS) continue
				const key = dsdTierKey(proof.decoderId, proof.sourceId, proof.hz)!
				const until = now + DSD_DIGITAL_MEMORY_MS - age
				this.entries.set(key, { proof, until, loaded: true })
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
				this.log.debug("No digital memory file, starting empty")
			else this.log.warn("Cannot load digital memory, starting empty")
		}
	}

	loaded(key: string, hz: number): boolean {
		const entry = this.entries.get(key)
		return entry?.loaded === true && entry.proof.hz === hz
	}

	recalled(now: number): DigitalProof[] {
		return [...this.entries.values()]
			.filter(e => e.loaded && now < e.until)
			.map(e => e.proof)
	}

	note(key: string, proof: DigitalProof): void {
		const now = this.monoNow()
		const previous = this.entries.get(key)
		// The tier key rounds Hz. A different exact tuning needs a prompt save,
		// as does the first fresh proof after a restart or near expiry.
		const renewal =
			previous !== undefined &&
			previous.proof.hz === proof.hz &&
			!previous.loaded &&
			now + REFRESH_MS < previous.until
		this.entries.delete(key)
		const until = now + DSD_DIGITAL_MEMORY_MS
		this.entries.set(key, { proof, until, loaded: false })
		if (this.entries.size > DSD_MAX_TIERS)
			this.entries.delete(this.entries.keys().next().value!)
		this.changed(now, renewal)
	}

	forget(key: string): void {
		if (this.entries.delete(key)) this.changed()
	}

	dropSource(id: string): void {
		for (const [key, e] of this.entries)
			if (e.proof.sourceId === id) this.forget(key)
	}

	private changed(now = this.monoNow(), renewal = false): void {
		if (this.readOnly) return
		// A change can bring a pending checkpoint forward, never postpone it.
		const due = Math.max(
			now + 15_000,
			renewal && !this.failed ? this.refreshAt : 0,
		)
		if (this.timer && this.timerAt <= due) return
		clearTimeout(this.timer)
		this.timerAt = due
		this.timer = setTimeout(() => this.flush(), due - now).unref()
	}

	private flush(): void {
		this.timer = undefined
		this.writing = this.writing.then(async () => {
			try {
				if (this.lostOwnership?.()) return
				const now = this.monoNow()
				this.refreshAt = now + REFRESH_MS
				const channels = [...this.entries.values()]
					.filter(e => now < e.until && Channel.safeParse(e.proof).success)
					.map(e => e.proof)
				await atomicWrite(
					this.file,
					JSON.stringify({ version: FILE_VERSION, channels }),
				)
				this.failed = false
			} catch {
				this.failed = true
				this.log.warn("Cannot save digital memory, continuing in memory")
			}
		})
	}

	async close(): Promise<void> {
		if (this.readOnly) return this.writing
		this.readOnly = true
		clearTimeout(this.timer)
		await this.writing
		if (this.timer || this.failed) this.flush()
		return this.writing
	}
}
