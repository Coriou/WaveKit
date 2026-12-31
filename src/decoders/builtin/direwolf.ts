/**
 * Direwolf APRS Decoder - Amateur radio APRS packet decoder
 *
 * Requirements:
 * - 26.1: WHEN started, THE Direwolf_Decoder SHALL spawn direwolf with the configured audio input and KISS output
 * - 26.2: WHEN direwolf decodes a packet, THE Direwolf_Decoder SHALL parse it into structured APRSData events
 * - 26.3: THE Direwolf_Decoder SHALL support KISS TCP output for packet access
 * - 26.4: THE Direwolf_Decoder SHALL support audio input from PCM streams
 */

import { AudioDemodDecoder } from "../audio-demod-decoder.js"
import { createHash } from "node:crypto"
import { createConnection, type Socket } from "node:net"
import { createSocket, type Socket as UdpSocket } from "node:dgram"
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type {
	DecoderCaps,
	DecoderConfig,
	DecoderOutput,
	DemodulationConfig,
} from "../types.js"
import type { Logger } from "../../utils/logger.js"
import {
	readExtraArgsOption,
	createOptionWarner,
	readNumericOption,
	type NumericOptionWarn,
} from "../option-values.js"
import { DIREWOLF_BOUNDS } from "../options/direwolf.js"
import {
	DecoderSpawnError,
	NetworkConnectionError,
	WaveKitError,
} from "../../utils/errors.js"
import { safeErrorFields } from "../safe-error-fields.js"
import { isAx25CallsignChar } from "../ax25-callsign.js"

/** Default KISS TCP port for direwolf */
const DEFAULT_KISS_PORT = 8001

/** Default AGW port for direwolf */
const DEFAULT_AGW_PORT = 8000

/** Default sample rate for audio input */
const DEFAULT_SAMPLE_RATE = 48000

/** The image's shared direwolf config (MYCALL, ADEVICE, CHANNEL); see docker/config/direwolf.conf. */
export const DIREWOLF_BASE_CONFIG_PATH = "/etc/direwolf.conf"

/** Used when the base config is absent (a dev host without the image's /etc/direwolf.conf). */
const FALLBACK_BASE_CONFIG = "MYCALL N0CALL\nADEVICE stdin null\nCHANNEL 0\n"

/** Port directives the instance config owns; any in the base config are dropped. */
const PORT_DIRECTIVE_RE = /^\s*(KISSPORT|AGWPORT)(\s|$)/i

/**
 * The per-instance direwolf config: the base config without its port lines, then this
 * instance's KISSPORT and AGWPORT. direwolf has no CLI flag for either port (`-p` enables a
 * KISS pseudo terminal and takes no value; `-a N` is the audio statistics interval), so the
 * ports must come from the config file. Direwolf 1.8.x opens one more KISS port per KISSPORT
 * line and still opens the default 8001 beside a configured one unless `KISSPORT 0` comes
 * first, hence the base lines are removed and `KISSPORT 0` precedes this instance's port.
 */
export function renderDirewolfConfig(
	base: string,
	ports: { kissPort: number; agwPort: number },
): string {
	const kept = base
		.split(/\r?\n/)
		.filter(line => !PORT_DIRECTIVE_RE.test(line))
		.join("\n")
		.replace(/\n*$/, "\n")
	return `${kept}# WaveKit per-instance ports\nKISSPORT 0\nKISSPORT ${ports.kissPort}\nAGWPORT ${ports.agwPort}\n`
}

/**
 * Where an instance's config lives: an owner-only directory per WaveKit process under the
 * OS temp dir, one file per decoder id. The id is hashed, so it never reaches the path.
 */
export function direwolfConfigPath(decoderId: string, root = tmpdir()): string {
	const name = createHash("sha256").update(decoderId).digest("hex").slice(0, 16)
	return join(root, `wavekit-direwolf-${process.pid}`, `${name}.conf`)
}

// Allow ample room for an escaped AX.25 packet, even if the peer loses framing.
const MAX_KISS_FRAME_BYTES = 8192

/** KISS frame special bytes */
const KISS_FEND = 0xc0 // Frame End
const KISS_FESC = 0xdb // Frame Escape
const KISS_TFEND = 0xdc // Transposed Frame End
const KISS_TFESC = 0xdd // Transposed Frame Escape

const BASE_RECONNECT_DELAY = 2000
const MAX_RECONNECT_DELAY = 30000
const FIRST_CONNECT_DELAY = 2000
const PROBE_RETRY_MS = 50

/**
 * Configuration options for the Direwolf decoder.
 */
export interface DirewolfOptions {
	/** ALSA audio device or 'stdin' for piped audio (Requirement 26.4) */
	audioDevice?: string | undefined
	/** Sample rate for audio input (default: 48000) */
	sampleRate?: number | undefined
	/** KISS TCP port for packet output (default: 8001) (Requirement 26.3) */
	kissPort?: number | undefined
	/** AGW port for AGW protocol access (default: 8000) */
	agwPort?: number | undefined
	/** IQ sample rate from source (default: 2400000) */
	inputSampleRate?: number | undefined
	/** Station callsign */
	callsign?: string | undefined
	/** Additional command line arguments */
	extraArgs?: string[] | undefined
}

/**
 * Weather data from APRS weather reports.
 */
export interface APRSWeather {
	/** Temperature in Fahrenheit */
	temperature?: number | undefined
	/** Relative humidity percentage */
	humidity?: number | undefined
	/** Barometric pressure in millibars */
	pressure?: number | undefined
	/** Wind speed in mph */
	windSpeed?: number | undefined
	/** Wind direction in degrees */
	windDirection?: number | undefined
	/** Rainfall in inches (last hour) */
	rainfall?: number | undefined
}

/**
 * Message data from APRS messages.
 */
export interface APRSMessage {
	/** Addressee callsign */
	addressee: string
	/** Message text */
	text: string
	/** Message number for acknowledgment */
	messageNo?: string | undefined
}

/**
 * Structured APRS data from packet decoding (Requirement 26.2).
 */
export interface APRSData {
	/** Timestamp of packet reception */
	timestamp: Date
	/** Source callsign with SSID (e.g., "N0CALL-9") */
	source: string
	/** Destination callsign */
	destination: string
	/** Digipeater path */
	path: string[]
	/** APRS data type identifier */
	dataType: string
	/** Latitude in decimal degrees */
	lat?: number | undefined
	/** Longitude in decimal degrees */
	lon?: number | undefined
	/** Altitude in feet */
	altitude?: number | undefined
	/** Course in degrees */
	course?: number | undefined
	/** Speed in knots (APRS course/speed extension and Mic-E). */
	speed?: number | undefined
	/** APRS symbol table and code */
	symbol?: string | undefined
	/** Comment or status text */
	comment?: string | undefined
	/** Weather data if present */
	weather?: APRSWeather | undefined
	/** Message data if present */
	message?: APRSMessage | undefined
	/** Raw packet data */
	raw?: string | undefined
	/** WG2: object (`;`) or item (`)`) name, trailing spaces trimmed. */
	objectName?: string | undefined
	/** WG2: which report named the object. */
	objectKind?: "object" | "item" | undefined
	/** WG2: true for a kill report (`_`), false for a live one. */
	objectKilled?: boolean | undefined
}

/**
 * Direwolf APRS Decoder - Decodes amateur radio APRS packets.
 *
 * HYBRID IMPLEMENTATION:
 * Extends AudioDemodDecoder to consume IQ data and perform internal FM demodulation.
 * ALSO implements Network Consumer logic (like NetworkProducerDecoder) to connect
 * to direwolf's KISS TCP output port.
 *
 * Pipeline:
 * IQ -> csdr demod -> S16LE audio -> direwolf (stdin) -> KISS TCP -> WaveKit
 */
export class DirewolfDecoder extends AudioDemodDecoder {
	private options: DirewolfOptions
	private readonly warnOption: NumericOptionWarn
	// null until FEND. An empty buffer still means the next byte starts a frame.
	private kissBuffer: Buffer | null = null
	/** Malformed, oversized or interrupted KISS frames. */
	private droppedFrames = 0

	// Network Consumer State (from NetworkProducerDecoder)
	protected tcpClient: Socket | null = null
	protected udpClient: UdpSocket | null = null
	protected reconnectAttempts: number = 0
	protected reconnectTimer: ReturnType<typeof setTimeout> | null = null
	/** True while a reconnect is scheduled (its timer pending). */
	protected isReconnecting: boolean = false
	protected isStopping: boolean = false
	/** The first connect after start, once direwolf had time to bind its KISS port. */
	private connectTimer: ReturnType<typeof setTimeout> | null = null
	private onProbeReady: (() => void) | null = null
	/** Backoff of the KISS reconnects: base × 2^(attempt − 1), at most `reconnectMaxMs`. */
	protected reconnectBaseMs = BASE_RECONNECT_DELAY
	protected reconnectMaxMs = MAX_RECONNECT_DELAY
	/** Delay before the first connect after start. */
	protected firstConnectDelayMs = FIRST_CONNECT_DELAY
	protected outputHost: string
	protected outputPort: number
	/** The base config the instance config extends; tests point it elsewhere. */
	protected baseConfigPath = DIREWOLF_BASE_CONFIG_PATH
	/** Parent of the per-instance config directory; tests point it elsewhere. */
	protected configRoot = tmpdir()
	/** The instance config this instance created, set only after a validated write. */
	private writtenConfigPath: string | null = null

	constructor(config: DecoderConfig, logger: Logger) {
		super(config, logger)
		this.warnOption = createOptionWarner((fields, message) =>
			this.logger.warn(fields, message),
		)
		this.options = parseDirewolfOptions(config.options, this.warnOption)

		// Set up network connection params
		this.outputHost = "127.0.0.1" // Always local for spawned process
		this.outputPort = this.options.kissPort ?? DEFAULT_KISS_PORT
	}

	/**
	 * Re-parses options when updated dynamically (e.g., sample rate change).
	 * Called by BaseDecoder.updateOptions().
	 */
	protected override onOptionsUpdated(): void {
		this.options = parseDirewolfOptions(this.config.options, this.warnOption)
		this.logger.debug(
			{ inputSampleRate: this.options.inputSampleRate },
			"Direwolf options re-parsed after update",
		)
	}

	/**
	 * Returns the demodulation configuration for Direwolf.
	 * 12.5kHz bandwidth for APRS (NFM).
	 */
	protected getDemodConfig(): DemodulationConfig {
		return {
			bandwidth: 12500, // 12.5 kHz NFM (standard for APRS on 2m)
			sampleRate: 48000, // Direwolf native rate
			inputSampleRate: this.options.inputSampleRate ?? 2_400_000,
			deEmphasis: false,
			fmGain: 3.0, // Match working POCSAG value
			filterTransition: 0.012, // Narrow transition from working demod-test.sh
			skipDcBlock: true, // Skip DC block for digital signals
		}
	}

	/**
	 * Migrated to the opt-in core channelizer (addendum §7 step 4): channel
	 * IQ arrives at exactly 48 kHz, so the sox resample disappears.
	 */
	protected override channelizerSupported(): boolean {
		return true
	}

	/**
	 * Returns the decoder command.
	 */
	protected getDecoderCommand(): string {
		return "direwolf"
	}

	/**
	 * Returns command line arguments for direwolf.
	 * Base class handles piping audio to stdin.
	 */
	protected getDecoderArgs(): string[] {
		const args: string[] = []

		// Per-instance config: the base config plus this instance's KISSPORT/AGWPORT,
		// written by start() before the pipeline spawns
		const config = this.instanceConfigPath()
		args.push("-c", this.childFiles?.config(config) ?? config)

		// Input from stdin (csdr pipeline pipes here)
		// We explicitly tell direwolf to read from stdin with "-"
		args.push("-")

		// Sample rate override
		const sampleRate = 48000 // Fixed by demod config
		args.push("-r", sampleRate.toString())

		// Note: Callsign is configured in /etc/direwolf.conf (MYCALL directive)
		// The -c flag is ONLY for config file path, not callsign

		// Additional arguments
		if (this.options.extraArgs) {
			args.push(...this.options.extraArgs)
		}

		return args
	}

	/** The KISS and AGW ports this instance's direwolf listens on. */
	protected direwolfPorts(): { kissPort: number; agwPort: number } {
		return {
			kissPort: this.options.kissPort ?? DEFAULT_KISS_PORT,
			agwPort: this.options.agwPort ?? DEFAULT_AGW_PORT,
		}
	}

	protected instanceConfigPath(): string {
		return direwolfConfigPath(this.id, this.configRoot)
	}

	/**
	 * Throws unless `dir` is a real directory (not a symlink) owned by this user with
	 * mode 0700, so nothing is ever written or removed through a planted path.
	 */
	private async assertPrivateConfigDir(dir: string): Promise<void> {
		const stat = await lstat(dir)
		if (
			!stat.isDirectory() ||
			(stat.mode & 0o777) !== 0o700 ||
			(process.getuid !== undefined && stat.uid !== process.getuid())
		)
			throw new WaveKitError(
				"direwolf config directory is not private",
				"DIREWOLF_CONFIG_DIR_UNSAFE",
			)
	}

	/**
	 * Writes the instance config. The directory must be a real directory owned by this
	 * user with mode 0700, and the file is created fresh (`wx`, 0600), so a pre-planted
	 * file or symlink in a shared temp dir is never followed. The directory is shared by
	 * every instance of this process and is kept for the process lifetime.
	 */
	protected async writeInstanceConfig(): Promise<void> {
		const path = this.instanceConfigPath()
		const dir = dirname(path)
		this.writtenConfigPath = null
		try {
			await mkdir(dir, { recursive: true, mode: 0o700 })
			await this.assertPrivateConfigDir(dir)
			let base = FALLBACK_BASE_CONFIG
			try {
				base = await readFile(this.baseConfigPath, "utf8")
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
			}
			await rm(path, { force: true })
			await writeFile(path, renderDirewolfConfig(base, this.direwolfPorts()), {
				mode: 0o600,
				flag: "wx",
			})
			this.writtenConfigPath = path
		} catch (err) {
			const error =
				err instanceof Error
					? err
					: new WaveKitError(String(err), "DIREWOLF_CONFIG_WRITE")
			throw new DecoderSpawnError(this.id, this.getDecoderCommand(), error)
		}
	}

	/**
	 * Removes only the file this instance wrote, after re-checking that its directory is
	 * still private. The shared directory itself stays: another instance may be between
	 * validating it and writing its own file.
	 */
	private async removeInstanceConfig(): Promise<void> {
		const path = this.writtenConfigPath
		if (path === null) return
		this.writtenConfigPath = null
		try {
			await this.assertPrivateConfigDir(dirname(path))
			await rm(path, { force: true })
		} catch (err) {
			this.logger.debug(
				{ err: safeErrorFields(err) },
				"Could not remove the direwolf instance config",
			)
		}
	}

	/**
	 * Starts the decoder process and connects to output.
	 */
	override async start(): Promise<void> {
		this.isStopping = false

		// direwolf reads its ports from the instance config, so it must exist first
		await this.writeInstanceConfig()

		// Start the process (AudioDemodDecoder logic)
		await super.start()

		// Connect to output port (Network Consumer logic)
		// Direwolf needs time to initialize and bind the KISS port; until it does, the
		// client retries with bounded backoff for as long as the decoder runs.
		this.clearConnectTimers()
		this.reconnectAttempts = 0
		this.connectTimer = setTimeout(() => {
			this.connectTimer = null
			void this.connectToOutput()
		}, this.firstConnectDelayMs)
	}

	/**
	 * A scanner trial can finish before the normal first attempt. Its input
	 * stays with the pool until this socket connects, within the mode hold.
	 * Fence late callbacks synchronously when the pool cancels the trial.
	 */
	connectProbeOutput(ready: () => void): () => void {
		this.clearConnectTimers()
		this.onProbeReady = ready
		// Drain only the established connection. A new listener may reuse the port.
		this.once("exit", () => this.stopOutput(true))
		void this.connectToOutput()
		return () => this.stopOutput()
	}

	private clearConnectTimers(): void {
		if (this.connectTimer) {
			clearTimeout(this.connectTimer)
			this.connectTimer = null
		}
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer)
			this.reconnectTimer = null
		}
		this.isReconnecting = false
	}

	private stopOutput(drainConnected = false): void {
		this.isStopping = true
		this.clearConnectTimers()
		if (!drainConnected || this.onProbeReady || this.tcpClient?.connecting)
			this.disconnectFromOutput()
		this.onProbeReady = null
	}

	/**
	 * Stops the decoder process.
	 */
	override async stop(): Promise<void> {
		this.stopOutput()
		await super.stop()
		await this.removeInstanceConfig()
	}

	/**
	 * Capabilities (Requirement 17.1).
	 * Now consumes IQ.
	 */
	protected override getCaps(): DecoderCaps {
		return {
			input: "iq",
			wantsExclusiveSource: false,
			preferredSampleRates: [48000],
			output: "text",
			integrationPattern: "pure_consumer", // Effectively pure consumer now
		}
	}

	/**
	 * Parses output from stdout/stderr.
	 * Direwolf logs accessible here.
	 */
	protected override parseOutput(line: string): DecoderOutput | null {
		// Log interesting direwolf output if needed
		return null
	}

	/**
	 * Sets health and emits event (Helper from NetworkProducerDecoder)
	 * Using basic typing to avoid complexity with conditional types
	 */
	protected override setHealth(health: any): void {
		if (this._health !== health) {
			const previousHealth = this._health
			this._health = health
			this.logger.info(
				{ previousHealth, newHealth: health },
				"Decoder health changed",
			)
			this.emit("health", health)
		}
	}

	// =========================================================================
	// Network Consumer Logic (Adapted from NetworkProducerDecoder)
	// =========================================================================

	/**
	 * One connect attempt to direwolf's KISS port. Resolves once the attempt connected or ended
	 * (never rejects). Every failed or closed connection schedules the next attempt with bounded
	 * backoff until the decoder stops, so a KISS port that binds late is still reached.
	 */
	protected async connectToOutput(): Promise<void> {
		if (this.isStopping) return
		const host = this.outputHost
		const port = this.outputPort

		this.logger.debug({ port }, "Connecting to Direwolf KISS output")

		return new Promise<void>(resolve => {
			const socket = createConnection({ host, port }, () => {
				resolve()
				if (this.tcpClient !== socket || this.isStopping) return
				this.logger.info({ port }, "Connected to Direwolf KISS")
				this.reconnectAttempts = 0
				const ready = this.onProbeReady
				this.onProbeReady = null
				ready?.()
			})
			this.tcpClient = socket

			socket.on("data", (data: Buffer) => {
				if (this.tcpClient === socket) this.handleNetworkData(data)
			})

			socket.on("error", (err: Error) => {
				// Refused while direwolf is still binding its port is expected: debug only.
				const refused = (err as { code?: unknown }).code === "ECONNREFUSED"
				const fields = {
					err: safeErrorFields(err),
					attempt: this.reconnectAttempts,
				}
				if (refused) this.logger.debug(fields, "KISS port not ready")
				else this.logger.warn(fields, "KISS connection error")
			})

			// A failed connect and a dropped connection both end in `close`.
			socket.on("close", () => {
				resolve()
				if (this.tcpClient !== socket) return
				this.tcpClient = null
				this.resetKissFrame()
				if (!this.isStopping) this.scheduleReconnect()
			})
		})
	}

	private resetKissFrame(): void {
		if (this.kissBuffer?.length) this.droppedFrames++
		this.kissBuffer = null
	}

	protected disconnectFromOutput(): void {
		this.resetKissFrame()
		if (this.tcpClient) {
			const socket = this.tcpClient
			this.tcpClient = null
			socket.destroy()
		}
	}

	protected scheduleReconnect(): void {
		if (this.isStopping || this.reconnectTimer !== null) return

		this.isReconnecting = true
		this.reconnectAttempts++
		const exponent = Math.min(this.reconnectAttempts - 1, 30)
		const delay = this.onProbeReady
			? PROBE_RETRY_MS
			: Math.min(
					this.reconnectBaseMs * Math.pow(2, exponent),
					this.reconnectMaxMs,
				)

		this.logger.debug(
			{ attempt: this.reconnectAttempts, delay },
			"Scheduling KISS reconnect",
		)
		this.reconnectTimer = setTimeout(() => {
			void this.attemptReconnect()
		}, delay)
	}

	private async attemptReconnect(): Promise<void> {
		this.reconnectTimer = null
		this.isReconnecting = false
		if (this.isStopping) return
		await this.connectToOutput()
	}

	/** KISS frames dropped across all connections. */
	getDroppedFrames(): number {
		return this.droppedFrames
	}

	private handleNetworkData(data: Buffer): void {
		this.stats.bytesIn += data.length

		// A closing FEND can also open the next frame, even across reads.
		const pending = this.kissBuffer
		if (!pending && !data.includes(KISS_FEND)) return
		const { frames, remaining } = extractKissFrames(
			pending?.length ? Buffer.concat([pending, data]) : data,
			pending !== null,
		)
		if (remaining.length > MAX_KISS_FRAME_BYTES) {
			this.droppedFrames++
			this.kissBuffer = null
		} else {
			this.kissBuffer = Buffer.from(remaining)
		}

		for (const frame of frames) {
			const aprs =
				frame.length <= MAX_KISS_FRAME_BYTES ? parseKissFrame(frame) : null
			// Malformed or non-callsign frames are counted, never logged (untrusted bytes).
			if (!aprs) this.droppedFrames++
			if (aprs) {
				const output: DecoderOutput = {
					timestamp: new Date(),
					decoder: this.id,
					type: "aprs",
					data: aprs,
				}
				this.stats.eventsOut++
				this.lastOutputAt = new Date()
				this.emit("output", output)

				// Update health
				if (this._health === "idle") {
					this.setHealth("running")
				}
			}
		}
	}
}

/**
 * Parses and validates decoder options from config.
 */
function parseDirewolfOptions(
	options: Record<string, unknown>,
	warn: NumericOptionWarn,
): DirewolfOptions {
	const port = (key: string) =>
		readNumericOption(
			options[key],
			{ key, integer: true, ...DIREWOLF_BOUNDS.port },
			warn,
		)
	return {
		audioDevice: options["audioDevice"] as string | undefined,
		sampleRate: readNumericOption(
			options["sampleRate"],
			{
				key: "sampleRate",
				integer: false,
				...DIREWOLF_BOUNDS.audioSampleRateHz,
			},
			warn,
		),
		kissPort: port("kissPort"),
		agwPort: port("agwPort"),
		callsign: options["callsign"] as string | undefined,
		extraArgs: readExtraArgsOption(options["extraArgs"], warn),
		inputSampleRate: readNumericOption(
			options["inputSampleRate"],
			{
				key: "inputSampleRate",
				integer: false,
				...DIREWOLF_BOUNDS.inputSampleRateHz,
			},
			warn,
		),
	}
}

/**
 * Result of extracting KISS frames from a buffer.
 */
interface KissFrameResult {
	/** Complete frames extracted */
	frames: Buffer[]
	/** Remaining data (incomplete frame) */
	remaining: Buffer
}

/**
 * Extracts complete KISS frames from a buffer.
 * KISS frames are delimited by FEND (0xC0) bytes.
 *
 * @param buffer - Buffer containing KISS data
 * @param inFrame - A previous read supplied the opening FEND
 * @returns Object with extracted frames and remaining data
 */
export function extractKissFrames(
	buffer: Buffer,
	inFrame = false,
): KissFrameResult {
	const frames: Buffer[] = []
	let start = inFrame ? 0 : -1

	for (let i = 0; i < buffer.length; i++) {
		if (buffer[i] === KISS_FEND) {
			if (start >= 0 && i > start) {
				// We have a complete frame
				const frame = buffer.subarray(start, i)
				if (frame.length > 0) {
					frames.push(Buffer.from(frame))
				}
			}
			start = i + 1
		}
	}

	// Return remaining data (incomplete frame)
	const remaining = start >= 0 ? buffer.subarray(start) : buffer

	return { frames, remaining }
}

/**
 * Unescapes a KISS frame by replacing escape sequences.
 * FESC TFEND -> FEND
 * FESC TFESC -> FESC
 *
 * @param frame - Raw KISS frame with escape sequences
 * @returns Unescaped frame data
 */
export function unescapeKissFrame(frame: Buffer): Buffer {
	const result: number[] = []

	for (let i = 0; i < frame.length; i++) {
		if (frame[i] === KISS_FESC && i + 1 < frame.length) {
			const next = frame[i + 1]
			if (next === KISS_TFEND) {
				result.push(KISS_FEND)
				i++
			} else if (next === KISS_TFESC) {
				result.push(KISS_FESC)
				i++
			} else {
				result.push(frame[i]!)
			}
		} else {
			result.push(frame[i]!)
		}
	}

	return Buffer.from(result)
}

/**
 * Parses a KISS frame into APRSData.
 * KISS frame format: [command byte] [AX.25 frame]
 *
 * @param frame - KISS frame (after FEND delimiters removed)
 * @returns APRSData or null if parsing fails
 */
export function parseKissFrame(frame: Buffer): APRSData | null {
	if (frame.length < 2) {
		return null
	}

	// Unescape the frame
	const unescaped = unescapeKissFrame(frame)

	// First byte is the KISS command (0x00 for data frame)
	const command = unescaped[0]
	if ((command! & 0x0f) !== 0x00) {
		// Not a data frame, skip
		return null
	}

	// Rest is the AX.25 frame
	const ax25Frame = unescaped.subarray(1)

	return parseAx25Frame(ax25Frame)
}

/**
 * Parses an AX.25 frame into APRSData.
 *
 * AX.25 frame format:
 * - Destination address (7 bytes)
 * - Source address (7 bytes)
 * - Digipeater addresses (0-8 x 7 bytes each)
 * - Control field (1 byte)
 * - PID field (1 byte, 0xF0 for no layer 3)
 * - Information field (variable)
 *
 * @param frame - AX.25 frame data
 * @returns APRSData or null if parsing fails
 */
export function parseAx25Frame(frame: Buffer): APRSData | null {
	// Minimum AX.25 frame: dest(7) + src(7) + ctrl(1) + pid(1) = 16 bytes
	if (frame.length < 16) {
		return null
	}

	// Parse destination address (bytes 0-6)
	const destination = parseAx25Address(frame.subarray(0, 7))
	if (!destination) return null

	// Parse source address (bytes 7-13)
	const source = parseAx25Address(frame.subarray(7, 14))
	if (!source) return null

	// Parse digipeater path
	const path: string[] = []
	let offset = 14
	// Index in `path` of the last digipeater whose has-been-repeated (H) bit is set
	let lastRepeated = -1

	// Check if there are digipeaters (bit 0 of last byte of address is 0)
	while (offset < frame.length - 2 && (frame[offset - 1]! & 0x01) === 0) {
		const address = frame.subarray(offset, offset + 7)
		const digi = parseAx25Address(address)
		// An address that is not a callsign is noise that passed the FCS.
		if (!digi) return null
		if ((address[6]! & AX25_H_BIT) !== 0) lastRepeated = path.length
		path.push(digi)
		offset += 7
	}
	// TNC2 text marks the last repeated digipeater with `*`, as direwolf prints
	// it (`K1ABC>APRS,W1AW*,WIDE2-1:`); source and destination never carry it.
	if (lastRepeated >= 0) path[lastRepeated] = `${path[lastRepeated]!}*`

	// Skip control and PID fields
	offset += 2

	// Information field
	if (offset >= frame.length) {
		return null
	}

	// Preserve all eight bits, including literal FEND and FESC after unescaping.
	const info = frame.subarray(offset).toString("latin1")

	// Parse APRS data from information field
	return parseAprsInfo(source, destination, path, info)
}

/** AX.25 SSID byte bit 7 on a digipeater address: the has-been-repeated (H) bit. */
const AX25_H_BIT = 0x80

/**
 * Parses an AX.25 address field.
 * Address format: 6 bytes callsign (space padded) + 1 byte SSID
 *
 * @param data - 7 bytes of address data
 * @returns Callsign-SSID string or null if invalid
 */
export function parseAx25Address(data: Buffer): string | null {
	if (data.length < 7) {
		return null
	}

	// Extract callsign (6 bytes, each shifted right by 1): 1-6 characters
	// A-Z/0-9, left-aligned and space padded; bit 0 (address extension) is
	// only ever set on the SSID byte. Anything else is not an AX.25 address.
	let callsign = ""
	let padded = false
	for (let i = 0; i < 6; i++) {
		const byte = data[i]!
		if ((byte & 0x01) !== 0) return null
		const char = byte >> 1
		if (char === 0x20) {
			padded = true
			continue
		}
		if (padded || !isAx25CallsignChar(char)) return null
		callsign += String.fromCharCode(char)
	}

	if (callsign.length === 0) {
		return null
	}

	// Extract SSID (bits 1-4 of byte 7)
	const ssid = (data[6]! >> 1) & 0x0f

	// Format as CALLSIGN-SSID (omit -0)
	return ssid > 0 ? `${callsign}-${ssid}` : callsign
}

/**
 * APRS data type identifiers.
 */
const APRS_DATA_TYPES: Record<string, string> = {
	"!": "Position",
	"=": "Position with messaging",
	"/": "Position with timestamp",
	"@": "Position with timestamp and messaging",
	";": "Object",
	")": "Item",
	"`": "Mic-E",
	"'": "Mic-E (old)",
	":": "Message",
	">": "Status",
	"<": "Capabilities",
	"?": "Query",
	T: "Telemetry",
	"#": "Peet Bros weather",
	"*": "Peet Bros weather",
	_: "Positionless weather",
	$: "Raw GPS/NMEA",
	"{": "User-defined",
	"}": "Third-party",
}

/**
 * Parses APRS information field into APRSData.
 *
 * @param source - Source callsign
 * @param destination - Destination callsign
 * @param path - Digipeater path
 * @param info - Information field content
 * @returns APRSData object
 */
export function parseAprsInfo(
	source: string,
	destination: string,
	path: string[],
	info: string,
): APRSData {
	const dataTypeChar = info.charAt(0)
	const dataType = APRS_DATA_TYPES[dataTypeChar] ?? "Unknown"

	const result: APRSData = {
		timestamp: new Date(),
		source,
		destination,
		path,
		dataType,
		raw: info,
	}

	// Parse based on data type
	switch (dataTypeChar) {
		case "!":
		case "=":
			parsePositionReport(info.substring(1), result)
			break
		case "/":
		case "@":
			parsePositionWithTimestamp(info.substring(1), result)
			break
		case ":":
			parseMessage(info.substring(1), result)
			break
		case ">":
			result.comment = info.substring(1).trim()
			break
		case "_":
			parseWeatherReport(info.substring(1), result)
			break
		case "`":
		case "'":
			parseMicE(info, destination, result)
			break
		case ";":
			parseObjectReport(info, result)
			break
		case ")":
			parseItemReport(info, result)
			break
	}

	return result
}

/**
 * Object report: `;` + 9-character name + `*` live / `_` killed + 7-character
 * timestamp (`DDHHMMz` or `HHMMSSh`) + a position report. A bad timestamp, a
 * missing position, or any other malformed header leaves dataType set and
 * adds no object fields.
 */
function parseObjectReport(info: string, result: APRSData): void {
	try {
		if (info.length < 18) return
		const flag = info.charAt(10)
		if (flag !== "*" && flag !== "_") return
		const name = info.substring(1, 10).replace(/ +$/, "")
		if (name.length === 0) return
		// DHMz or HMSz / HMSh. Anything else is not an object header.
		// DDHHMMz, HHMMSSh, or DDHHMM/ (local time, APRS 1.0.1 ch. 6).
		if (!/^\d{6}[zh/]$/.test(info.substring(11, 18))) return
		const position = info.substring(18)
		if (!applyObjectPosition(position, result)) return
		result.objectName = name
		result.objectKind = "object"
		result.objectKilled = flag === "_"
	} catch {
		clearParsedPosition(result)
		clearObjectFields(result)
	}
}

/**
 * Item report: `)` + 3–9 character name + `!` live / `_` killed + a position
 * report. The first `!` or `_` ends the name. A missing position or any other
 * malformed header leaves dataType set and adds no object fields.
 */
function parseItemReport(info: string, result: APRSData): void {
	try {
		const body = info.substring(1)
		const delim = body.search(/[!_]/)
		if (delim < 3 || delim > 9) return
		const name = body.substring(0, delim).replace(/ +$/, "")
		if (name.length === 0) return
		const position = body.substring(delim + 1)
		if (!applyObjectPosition(position, result)) return
		result.objectName = name
		result.objectKind = "item"
		result.objectKilled = body.charAt(delim) === "_"
	} catch {
		clearParsedPosition(result)
		clearObjectFields(result)
	}
}

/** Parses the position that follows an object or item header. Rolls back a failed parse. */
function applyObjectPosition(position: string, result: APRSData): boolean {
	if (position.length === 0) return false
	parsePositionReport(position, result)
	if (
		typeof result.lat === "number" &&
		typeof result.lon === "number" &&
		Number.isFinite(result.lat) &&
		Number.isFinite(result.lon)
	) {
		return true
	}
	clearParsedPosition(result)
	return false
}

function clearParsedPosition(result: APRSData): void {
	delete result.lat
	delete result.lon
	delete result.altitude
	delete result.course
	delete result.speed
	delete result.symbol
	delete result.comment
	delete result.weather
}

function clearObjectFields(result: APRSData): void {
	delete result.objectName
	delete result.objectKind
	delete result.objectKilled
}

/**
 * Parses a position report (! or = data type).
 * Format: !DDMM.hhN/DDDMM.hhW$... or compressed format
 */
function parsePositionReport(data: string, result: APRSData): void {
	// Compressed positions start with a table ID, a letter overlay or a
	// numeric overlay encoded as a–j to distinguish it from latitude digits.
	if (data.length >= 13 && /^[\/\\A-Za-j]/.test(data)) {
		parseCompressedPosition(data, result)
		return
	}

	// Uncompressed format: DDMM.hhN/DDDMM.hhW$comment
	const match = data.match(
		/^(\d{4}\.\d{2})([NS])(.)(\d{5}\.\d{2})([EW])(.)(.*)$/,
	)
	if (match) {
		const [, latStr, latDir, symTable, lonStr, lonDir, symCode, comment] = match
		result.lat = parseLatitude(latStr!, latDir!)
		result.lon = parseLongitude(lonStr!, lonDir!)
		result.symbol = `${symTable}${symCode}`
		if (comment) {
			parseCommentExtensions(comment, result)
		}
	}
}

/**
 * Parses a position report with timestamp (/ or @ data type).
 * Format: /HHMMSSh... or /DDHHMMz...
 */
function parsePositionWithTimestamp(data: string, result: APRSData): void {
	// Skip timestamp (7 characters: HHMMSSh or DDHHMMz)
	if (data.length >= 7) {
		parsePositionReport(data.substring(7), result)
	}
}

/**
 * Parses compressed position format.
 */
function parseCompressedPosition(data: string, result: APRSData): void {
	if (data.length < 13) return

	// Eight base-91 digits (ASCII 33–123) must be followed by a printable
	// non-space symbol (33–126). Plain text can otherwise look like a fix.
	if (!/^[!-{]{8}[!-~]$/.test(data.slice(1, 10))) {
		result.comment = result.raw
		return
	}

	const table = data.charAt(0)
	const numericOverlay = "abcdefghij".indexOf(table)
	const symTable = numericOverlay < 0 ? table : String(numericOverlay)
	const latChars = data.substring(1, 5)
	const lonChars = data.substring(5, 9)
	const symCode = data.charAt(9)
	const csT = data.charCodeAt(10) - 33
	const sT = data.charCodeAt(11) - 33
	const cT = data.charCodeAt(12) - 33

	// Decode latitude: 90 - (y1*91^3 + y2*91^2 + y3*91 + y4) / 380926
	const latVal =
		(latChars.charCodeAt(0) - 33) * Math.pow(91, 3) +
		(latChars.charCodeAt(1) - 33) * Math.pow(91, 2) +
		(latChars.charCodeAt(2) - 33) * 91 +
		(latChars.charCodeAt(3) - 33)
	result.lat = 90 - latVal / 380926

	// Decode longitude: -180 + (x1*91^3 + x2*91^2 + x3*91 + x4) / 190463
	const lonVal =
		(lonChars.charCodeAt(0) - 33) * Math.pow(91, 3) +
		(lonChars.charCodeAt(1) - 33) * Math.pow(91, 2) +
		(lonChars.charCodeAt(2) - 33) * 91 +
		(lonChars.charCodeAt(3) - 33)
	result.lon = -180 + lonVal / 190463

	result.symbol = `${symTable}${symCode}`

	// Decode course/speed if present
	if (cT >= 0 && cT <= 89) {
		result.course = csT * 4
		result.speed = Math.pow(1.08, sT) - 1
	}

	// Parse remaining comment
	if (data.length > 13) {
		parseCommentExtensions(data.substring(13), result)
	}
}

/**
 * Parses a message (: data type).
 * Format: :ADDRESSEE:message{msgno
 */
function parseMessage(data: string, result: APRSData): void {
	// Addressee is 9 characters, padded with spaces
	if (data.length < 10) return

	const addressee = data.substring(0, 9).trim()
	const rest = data.substring(10) // Skip the colon after addressee

	// Check for message number
	const msgMatch = rest.match(/^(.*)\{(\w+)$/)
	if (msgMatch) {
		result.message = {
			addressee,
			text: msgMatch[1]!,
			messageNo: msgMatch[2],
		}
	} else {
		result.message = {
			addressee,
			text: rest,
		}
	}
}

/**
 * Parses a positionless weather report (_ data type).
 * Format: _MMDDhhmm... weather data
 */
function parseWeatherReport(data: string, result: APRSData): void {
	// Skip timestamp (8 characters: MMDDhhmm)
	const weatherData = data.length >= 8 ? data.substring(8) : data
	result.weather = parseWeatherData(weatherData)
}

/**
 * Parses weather data from various formats.
 */
function parseWeatherData(data: string): APRSWeather {
	const weather: APRSWeather = {}

	// Wind direction: cDDD (3 digits)
	const windDirMatch = data.match(/c(\d{3})/)
	if (windDirMatch) {
		weather.windDirection = parseInt(windDirMatch[1]!, 10)
	}

	// Wind speed: sSS (2-3 digits, mph)
	const windSpeedMatch = data.match(/s(\d{2,3})/)
	if (windSpeedMatch) {
		weather.windSpeed = parseInt(windSpeedMatch[1]!, 10)
	}

	// Temperature: tTTT (3 digits, Fahrenheit, can be negative)
	const tempMatch = data.match(/t(-?\d{2,3})/)
	if (tempMatch) {
		weather.temperature = parseInt(tempMatch[1]!, 10)
	}

	// Humidity: hHH (2 digits, 00 = 100%)
	const humidityMatch = data.match(/h(\d{2})/)
	if (humidityMatch) {
		const h = parseInt(humidityMatch[1]!, 10)
		weather.humidity = h === 0 ? 100 : h
	}

	// Barometric pressure: bBBBBB (5 digits, tenths of millibars)
	const pressureMatch = data.match(/b(\d{5})/)
	if (pressureMatch) {
		weather.pressure = parseInt(pressureMatch[1]!, 10) / 10
	}

	// Rain last hour: rRRR (3 digits, hundredths of inch)
	const rainMatch = data.match(/r(\d{3})/)
	if (rainMatch) {
		weather.rainfall = parseInt(rainMatch[1]!, 10) / 100
	}

	return weather
}

/**
 * Parses Mic-E encoded position (` or ' data type).
 * Mic-E encodes position in the destination field and info field.
 */
function parseMicE(info: string, destination: string, result: APRSData): void {
	if (info.length < 9 || destination.length < 6) return

	// Decode latitude from destination field. `high` marks the P-Z group: in characters 4, 5
	// and 6 it means North, longitude offset +100 and West (APRS 1.0.1 ch. 10); 0-9 and L mean
	// South, +0 and East.
	const latDigits: number[] = []
	const high: boolean[] = []

	for (let i = 0; i < 6; i++) {
		const c = destination.charCodeAt(i)
		if (c >= 0x30 && c <= 0x39) {
			// 0-9
			latDigits.push(c - 0x30)
			high.push(false)
		} else if (c >= 0x41 && c <= 0x4a) {
			// A-J (custom message bit, positions 1-3 only)
			if (i >= 3) return
			latDigits.push(c - 0x41)
			high.push(false)
		} else if (c >= 0x50 && c <= 0x59) {
			// P-Y
			latDigits.push(c - 0x50)
			high.push(true)
		} else if (c === 0x4b) {
			// K (space, custom message bit, positions 1-3 only)
			if (i >= 3) return
			latDigits.push(0)
			high.push(false)
		} else if (c === 0x4c) {
			// L (space)
			latDigits.push(0)
			high.push(false)
		} else if (c === 0x5a) {
			// Z (space)
			latDigits.push(0)
			high.push(true)
		} else {
			return // Invalid character
		}
	}

	// Calculate latitude
	const latDeg = latDigits[0]! * 10 + latDigits[1]!
	const latMin =
		latDigits[2]! * 10 +
		latDigits[3]! +
		(latDigits[4]! * 10 + latDigits[5]!) / 100
	result.lat = latDeg + latMin / 60
	if (!high[3]) {
		result.lat = -result.lat // South
	}

	// Decode longitude from info field
	const d = info.charCodeAt(1) - 28
	const m = info.charCodeAt(2) - 28
	const h = info.charCodeAt(3) - 28

	let lonDeg = d
	if (high[4]) lonDeg += 100
	if (lonDeg >= 180 && lonDeg <= 189) lonDeg -= 80
	if (lonDeg >= 190 && lonDeg <= 199) lonDeg -= 190

	let lonMin = m
	if (lonMin >= 60) lonMin -= 60

	const lonHun = h

	result.lon = lonDeg + (lonMin + lonHun / 100) / 60
	if (high[5]) {
		result.lon = -result.lon // West
	}

	// Decode speed and course
	const sp = info.charCodeAt(4) - 28
	const dc = info.charCodeAt(5) - 28
	const se = info.charCodeAt(6) - 28

	// APRS 1.0.1 ch. 10: the alternate SP and DC ranges add 800 knots and 400 degrees.
	let speed = sp * 10 + Math.floor(dc / 10)
	if (speed >= 800) speed -= 800
	let course = (dc % 10) * 100 + se
	if (course >= 400) course -= 400
	result.speed = speed
	result.course = course

	// Symbol
	if (info.length >= 9) {
		result.symbol = `${info.charAt(8)}${info.charAt(7)}`
	}

	// Comment
	if (info.length > 9) {
		result.comment = info.substring(9).trim()
	}
}

/**
 * Parses comment extensions (altitude, course/speed, etc.).
 */
function parseCommentExtensions(comment: string, result: APRSData): void {
	// Course/Speed: CCC/SSS
	const csMatch = comment.match(/(\d{3})\/(\d{3})/)
	if (csMatch) {
		result.course = parseInt(csMatch[1]!, 10)
		result.speed = parseInt(csMatch[2]!, 10)
	}

	// Altitude: /A=NNNNNN (feet)
	const altMatch = comment.match(/\/A=(-?\d{6})/)
	if (altMatch) {
		result.altitude = parseInt(altMatch[1]!, 10)
	}

	// Weather data in comment
	if (comment.includes("g") || comment.includes("t") || comment.includes("h")) {
		const weather = parseWeatherData(comment)
		if (Object.keys(weather).length > 0) {
			result.weather = weather
		}
	}

	// Store remaining comment
	const cleanComment = comment
		.replace(/\d{3}\/\d{3}/, "")
		.replace(/\/A=-?\d{6}/, "")
		.trim()
	if (cleanComment) {
		result.comment = cleanComment
	}
}

/**
 * Parses latitude from DDMM.hh format.
 */
function parseLatitude(str: string, dir: string): number {
	const deg = parseInt(str.substring(0, 2), 10)
	const min = parseFloat(str.substring(2))
	let lat = deg + min / 60
	if (dir === "S") lat = -lat
	return lat
}

/**
 * Parses longitude from DDDMM.hh format.
 */
function parseLongitude(str: string, dir: string): number {
	const deg = parseInt(str.substring(0, 3), 10)
	const min = parseFloat(str.substring(3))
	let lon = deg + min / 60
	if (dir === "W") lon = -lon
	return lon
}

/**
 * Factory function for creating Direwolf decoder instances.
 * Used by the DecoderRegistry.
 */
export function createDirewolfDecoder(
	config: DecoderConfig,
	logger: Logger,
): DirewolfDecoder {
	return new DirewolfDecoder(config, logger)
}

/**
 * Capabilities for the Direwolf decoder.
 * Used when registering with the DecoderRegistry.
 */
export const DIREWOLF_CAPS: DecoderCaps = {
	input: "iq",
	wantsExclusiveSource: false,
	preferredSampleRates: [48000],
	output: "text",
	integrationPattern: "pure_consumer",
}
