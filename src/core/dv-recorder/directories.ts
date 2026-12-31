import { realpathSync } from "node:fs"
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path"

/** Default per-call WAV directory of the dsd-fme adapter. */
export const DSD_FME_DEFAULT_RECORDING_DIR = "/app/decoded_calls"

function optionString(
	options: Record<string, unknown> | undefined,
	key: string,
): string | undefined {
	const value = options?.[key]
	return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * The absolute per-call WAV directory a dsd-fme decoder writes, or null when it does not
 * record. Mirrors the adapter: `output: wav` uses `wavDir`, else `perCallRecordingDir`;
 * `enablePerCallRecording` uses `perCallRecordingDir`; both default to /app/decoded_calls.
 */
export function dsdFmeRecordingDir(
	options: Record<string, unknown> | undefined,
): string | null {
	const perCall =
		optionString(options, "perCallRecordingDir") ??
		DSD_FME_DEFAULT_RECORDING_DIR
	if (options?.["output"] === "wav")
		return resolve(optionString(options, "wavDir") ?? perCall)
	if (options?.["enablePerCallRecording"] === true) return resolve(perCall)
	return null
}

/** `digitalVoice.recordCalls.dir`, or `<stateDir>/recordings/dv-calls`, absolute. */
export function dvCallRecordingDir(
	config: { dir?: string | undefined },
	stateDir: string,
): string {
	return resolve(config.dir ?? join(stateDir, "recordings", "dv-calls"))
}

// Startup only. Resolve symlinked parents even if the leaf has yet to be created.
function canonical(path: string): string {
	let current = resolve(path)
	const missing: string[] = []
	while (true) {
		try {
			return join(realpathSync(current), ...missing.reverse())
		} catch {
			const parent = dirname(current)
			if (parent === current) return resolve(path)
			missing.push(basename(current))
			current = parent
		}
	}
}

function contains(root: string, child: string): boolean {
	const rel = relative(root, child)
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
}

export function recordingDirsOverlap(
	dir: string,
	options: Record<string, unknown>,
): boolean {
	const native = dsdFmeRecordingDir(options)
	const wav = optionString(options, "wavDir")
	if (!native && !wav) return false
	const app = canonical(dir)
	return [native, wav].some(path => {
		if (!path) return false
		const root = canonical(path)
		return contains(app, root) || contains(root, app)
	})
}
