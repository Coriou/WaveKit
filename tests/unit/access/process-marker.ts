import type { ChildProcess } from "node:child_process"
import type { EventEmitter } from "node:events"
import type { Readable } from "node:stream"

interface MarkerSource {
	child: EventEmitter & { stdout: Readable | null }
	stdout(): string
}

export interface RunningCore extends MarkerSource {
	readonly child: ChildProcess
	readonly exited: Promise<{
		code: number | null
		signal: NodeJS.Signals | null
	}>
	stderr(): string
}

export function marker(
	core: MarkerSource,
	value: string,
	timeoutMs?: number,
): Promise<void> {
	const { child } = core
	return new Promise<void>((resolve, reject) => {
		const finish = (error?: Error) => {
			clearTimeout(timer)
			child.stdout?.off("data", check)
			child.off("close", ended)
			if (error) reject(error)
			else resolve()
		}
		const ended = () => finish(new Error(`Core exited before ${value}`))
		const check = () => {
			if (core.stdout().includes(value)) finish()
			else if (child.stdout?.closed) ended()
		}
		const expired = () => finish(new Error(`Timed out waiting for ${value}`))
		const timer =
			timeoutMs === undefined ? undefined : setTimeout(expired, timeoutMs)
		child.stdout?.on("data", check)
		child.once("close", ended)
		check()
	})
}
