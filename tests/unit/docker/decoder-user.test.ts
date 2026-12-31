import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import type * as NodeFs from "node:fs"
import { readFileSync, fstatSync, fchownSync } from "node:fs"
import {
	chmod,
	symlink,
	readdir,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parse } from "yaml"
import pino from "pino"
import { DsdFmeDecoder } from "../../../src/decoders/builtin/dsd-fme.js"
import {
	DECODER_ID,
	DecoderFiles,
	decoderOptions,
} from "../../../src/decoders/decoder-process.js"

vi.mock("node:fs", async importOriginal => {
	const fs = await importOriginal<typeof NodeFs>()
	return {
		...fs,
		fchownSync: vi.fn(fs.fchownSync),
	}
})
vi.mock(import("node:child_process"), async importOriginal => ({
	...(await importOriginal()),
	spawn: vi.fn(),
	spawnSync: vi.fn(),
}))

describe("decoder account", () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})
	it("drops both ids, keeps a writable home and filters the inherited environment", () => {
		vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(0)
		vi.stubEnv("WAVEKIT_CONTAINER_DECODERS", "1")
		vi.stubEnv("WAVEKIT_ACCESS_TEST", "reserved")
		const result = decoderOptions()
		expect(result).toMatchObject({
			uid: DECODER_ID,
			gid: DECODER_ID,
			env: { HOME: "/var/lib/wavekit-decoder" },
		})
		expect(result.env).not.toHaveProperty("WAVEKIT_ACCESS_TEST")
		const image = readFileSync("Dockerfile", "utf8")
		expect(image).toContain(
			`groupadd -g ${DECODER_ID} decoder && useradd -u ${DECODER_ID} -g decoder`,
		)
		expect(image).toContain("ENV WAVEKIT_CONTAINER_DECODERS=1")
	})
	it("leaves native and already unprivileged runs alone", () => {
		const uid = vi
			.spyOn(process as { getuid: () => number }, "getuid")
			.mockReturnValue(0)
		vi.stubEnv("WAVEKIT_CONTAINER_DECODERS", undefined)
		expect(decoderOptions({ HOME: "/local" })).toEqual({
			env: { HOME: "/local" },
		})
		uid.mockReturnValue(1000)
		vi.stubEnv("WAVEKIT_CONTAINER_DECODERS", "1")
		expect(decoderOptions({})).toEqual({ env: {} })
	})
	it("restricts every Compose core and keeps USB in its own service", () => {
		const { services } = parse(readFileSync("compose.yaml", "utf8")) as {
			services: Record<string, unknown>
		}
		for (const name of [
			"wavekit-app",
			"wavekit-api",
			"wavekit-full",
			"wavekit-core-prod",
			"wavekit-protected",
		]) {
			expect(services[name]).toMatchObject({
				cap_drop: ["NET_RAW"],
				security_opt: ["no-new-privileges:true"],
			})
			expect(services[name]).not.toHaveProperty("cap_add")
		}
		expect(readFileSync("compose.usb.yaml", "utf8")).toContain(
			"/dev/bus/usb:/dev/bus/usb:rw",
		)
	})
})

it.each([false, true])(
	"hands private -G and -C inputs to DSD-FME without changing permissions (linked %s)",
	async linked => {
		const root = await mkdtemp(join(tmpdir(), "decoder-config-"))
		const files = new DecoderFiles(process.getgid!())
		try {
			const file = join(root, "groups.csv")
			await writeFile(file, "1,group", { mode: 0o600 })
			const selected = linked ? "current.csv" : "groups.csv"
			if (linked) await symlink("groups.csv", join(root, selected))
			class TestDsd extends DsdFmeDecoder {
				pipeline(): string {
					this.childFiles = files
					return this.buildPipelineCommand()
				}
			}
			const d = new TestDsd(
				{
					id: "voice",
					type: "dsd-fme",
					enabled: true,
					options: {
						mode: "auto",
						output: "wav",
						wavDir: root,
						extraArgs: [
							"-g7",
							"-G" + selected,
							"-qC",
							join(root, selected),
							"--",
							"-Gignored.csv",
						],
					},
				},
				pino({ level: "silent" }),
			)
			expect(d.pipeline()).toContain(
				"-g7 -G/proc/self/fd/3 -qC /proc/self/fd/4 -- -Gignored.csv",
			)
			expect(files.fds).toHaveLength(2)
			for (const fd of files.fds) {
				expect(readFileSync(fd, "utf8")).toBe("1,group")
				expect(fstatSync(fd).nlink).toBe(0)
				expect(fstatSync(fd).mode & 0o777).toBe(0o640)
			}
			expect((await stat(file)).mode & 0o777).toBe(0o600)
			expect((await stat(root)).mode & 0o777).toBe(0o700)
		} finally {
			files.close()
			await rm(root, { recursive: true, force: true })
		}
	},
)

it("copies operator lists but never follows a link a decoder could plant", async () => {
	const root = await mkdtemp(join(tmpdir(), "decoder-links-"))
	const files = new DecoderFiles(process.getgid!())
	const read = (path: string): string | undefined => {
		const before = files.fds.length
		files.csv(path)
		return files.fds.length > before
			? readFileSync(files.fds[before]!, "utf8")
			: undefined
	}
	try {
		const calls = join(root, "calls")
		const shared = join(root, "shared")
		await mkdir(join(root, "config"), { mode: 0o700 })
		await mkdir(shared)
		await chmod(shared, 0o777)
		await writeFile(join(root, "private.csv"), "1,private", { mode: 0o600 })
		await writeFile(join(root, "config", "groups.csv"), "2,config", {
			mode: 0o600,
		})
		await writeFile(join(shared, "groups.csv"), "3,shared")
		files.recordingDirectory(calls)
		files.cwd = calls
		expect(files.recordingNeedsRoot).toBe(false)
		await writeFile(join(calls, "groups.csv"), "4,calls", { mode: 0o600 })
		await mkdir(join(calls, "sub"))
		await symlink("../private.csv", join(calls, "current.csv"))
		await symlink("../../private.csv", join(calls, "sub", "current.csv"))
		await symlink("..", join(calls, "up"))
		await symlink("calls/current.csv", join(root, "via.csv"))
		await symlink("calls", join(root, "alias"))
		await symlink("shared/../private.csv", join(root, "detour.csv"))

		expect(read("groups.csv")).toBe("4,calls")
		expect(read(join(calls, "groups.csv"))).toBe("4,calls")
		expect(read("../config/groups.csv")).toBe("2,config")
		expect(read(join(shared, "groups.csv"))).toBe("3,shared")
		expect(read(join(root, "alias", "groups.csv"))).toBe("4,calls")
		expect(read(join(root, "detour.csv"))).toBe("1,private")

		const planted = [
			"current.csv",
			"sub/current.csv",
			"up/private.csv",
			join(root, "via.csv"),
			join(root, "alias", "current.csv"),
		]
		for (const path of [...planted, "missing.csv", "groups.csv/x", "sub"]) {
			expect(read(path)).toBeUndefined()
			expect(files.csv(path)).toBe(path)
		}
		files.recordingNeedsRoot = true
		expect(read(join(shared, "groups.csv"))).toBe("3,shared")
		for (const path of planted)
			expect(() => files.csv(path)).toThrow("Unsafe decoder list path")
	} finally {
		files.close()
		await rm(root, { recursive: true, force: true })
	}
})

describe("native recording directory", () => {
	let root: string
	let recording: string
	let directoryInode: number | undefined
	let probeStatus: number
	const warnings: string[] = []
	const logger = pino(
		{ level: "warn" },
		{
			write: (message: string) => {
				warnings.push(message)
			},
		},
	)

	beforeEach(async () => {
		vi.clearAllMocks()
		root = await mkdtemp(join(tmpdir(), "decoder-direct-"))
		recording = join(root, "calls")
		await mkdir(recording, { mode: 0o700 })
		vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(0)
		vi.stubEnv("WAVEKIT_CONTAINER_DECODERS", "1")
		vi.stubEnv("WAVEKIT_ACCESS_TEST", "reserved")
		warnings.length = 0
		directoryInode = undefined
		probeStatus = 0
		vi.mocked(spawnSync).mockImplementation(() => ({
			status: probeStatus,
			signal: null,
			pid: 42,
			output: [],
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
		}))
		vi.mocked(spawn).mockImplementation((_command, _args, options) => {
			const directory = Array.isArray(options?.stdio)
				? options.stdio[3]
				: undefined
			if (typeof directory === "number")
				directoryInode = fstatSync(directory).ino
			const proc = Object.assign(new EventEmitter(), {
				stdin: null,
				stdout: null,
				stderr: null,
			})
			queueMicrotask(() => proc.emit("spawn"))
			return proc as ChildProcess
		})
		vi.mocked(fchownSync).mockImplementation(() => {
			throw Object.assign(new Error("fixed owner"), { code: "EPERM" })
		})
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		vi.clearAllMocks()
		vi.unstubAllEnvs()
		await rm(root, { recursive: true, force: true })
	})
	async function run(options: Record<string, unknown>) {
		const decoder = new DsdFmeDecoder(
			{
				id: "voice",
				type: "dsd-fme",
				enabled: true,
				options: {
					mode: "nxdn",
					output: "wav",
					wavDir: recording,
					perCallRecordingPrune: false,
					...options,
				},
			},
			logger,
		)
		try {
			await decoder.start()
			return vi.mocked(spawn).mock.calls.at(-1)!
		} finally {
			const child = vi.mocked(spawn).mock.results.at(-1)
			if (child?.type === "return") child.value.emit("exit", 0, null)
			await decoder.stop()
		}
	}
	it("preserves an existing 2750 mount belonging to a different group", async () => {
		await chmod(recording, 0o2750)
		const original = await stat(recording)
		expect(original.gid).not.toBe(DECODER_ID)
		probeStatus = 77
		const [, , opts] = await run({})
		expect(fchownSync).not.toHaveBeenCalled()
		expect(await stat(recording)).toMatchObject({
			uid: original.uid,
			gid: original.gid,
			mode: original.mode,
		})
		expect(opts).not.toHaveProperty("uid")
	})
	it("hands -7 the configured directory without changing permissions even with a matching group", async () => {
		const old = join(recording, "old.wav")
		await writeFile(old, "old", { mode: 0o600 })
		const original = await stat(old)
		const files = new DecoderFiles((await stat(recording)).gid)
		try {
			expect(files.recordingDirectory(recording)).toBe("/proc/self/fd/3")
			expect(fstatSync(files.fds[0]!).ino).toBe((await stat(recording)).ino)
			expect((await stat(recording)).mode & 0o777).toBe(0o700)
			expect((await stat(root)).mode & 0o777).toBe(0o700)
			expect(await readdir(recording)).toEqual(["old.wav"])
			expect(await stat(old)).toMatchObject({
				gid: original.gid,
				mode: original.mode,
				ino: original.ino,
			})
			expect(await readFile(old, "utf8")).toBe("old")
			expect(spawnSync).toHaveBeenCalledOnce()
		} finally {
			files.close()
		}
	})
	it("grants a newly created probe leaf only on its first start", async () => {
		const leaf = join(recording, "recordings", "dv", "probe-123")
		const files = new DecoderFiles((await stat(recording)).gid)
		try {
			files.recordingDirectory(leaf)
			expect(spawnSync).not.toHaveBeenCalled()
			expect((await stat(leaf)).mode & 0o030).toBe(0o030)
			expect((await stat(recording)).mode & 0o777).toBe(0o700)
			files.recordingDirectory(leaf)
			expect(spawnSync).toHaveBeenCalledOnce()
		} finally {
			files.close()
		}
	})
	it("tries creating a file as the decoder on a fixed-owner share before keeping the unprivileged spawn", async () => {
		const [, args, opts] = await run({
			output: "null",
			enablePerCallRecording: true,
			perCallRecordingDir: recording,
		})
		expect(directoryInode).toBe((await stat(recording)).ino)
		expect(args?.[1]).toContain("-7 /proc/self/fd/3 -P")
		expect(spawnSync).toHaveBeenCalledWith(
			process.execPath,
			expect.any(Array),
			expect.objectContaining({ uid: DECODER_ID, gid: DECODER_ID }),
		)
		expect(opts).toMatchObject({ uid: DECODER_ID, gid: DECODER_ID })
	})
	it("checks for a silently ignored group change on a new folder before modifying mode bits", async () => {
		const fresh = join(root, "fresh")
		vi.mocked(fchownSync).mockImplementationOnce(() => undefined)
		const [, , opts] = await run({ wavDir: fresh })
		expect(fchownSync).toHaveBeenCalledWith(expect.any(Number), -1, DECODER_ID)
		expect(spawnSync).toHaveBeenCalledOnce()
		expect((await stat(fresh)).mode & 0o020).toBe(0)
		expect(opts).toMatchObject({ uid: DECODER_ID })
	})
	it("runs only this pipeline as root on a denied create and warns once", async () => {
		probeStatus = 77

		const [, , opts] = await run({})
		expect(opts).not.toHaveProperty("uid")
		expect(opts).not.toHaveProperty("gid")
		expect(opts?.env).not.toHaveProperty("WAVEKIT_ACCESS_TEST")
		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toMatch(/root/)
		expect(decoderOptions()).toMatchObject({ uid: DECODER_ID, gid: DECODER_ID })
	})
	it("never escalates an inconclusive probe", async () => {
		probeStatus = 1
		await expect(run({})).rejects.toThrow()
		expect(spawn).not.toHaveBeenCalled()
	})
	it("does not retry a failed unprivileged spawn as root", async () => {
		vi.mocked(spawn).mockImplementationOnce(() => {
			throw Object.assign(new Error("spawn"), { code: "EPERM" })
		})
		await expect(run({})).rejects.toThrow()
		expect(spawn).toHaveBeenCalledTimes(1)
	})
	it("does not grant access to shared state or to a non-native mode", async () => {
		const [, , opts] = await run({})
		expect(opts).toMatchObject({ uid: DECODER_ID })
		expect(spawnSync).toHaveBeenCalledTimes(1)
		const [, args] = await run({ mode: "auto" })
		expect(args?.[1]).not.toContain("-7 ")
		expect(spawnSync).toHaveBeenCalledTimes(1)
		expect(fchownSync).not.toHaveBeenCalled()
		expect((await stat(recording)).mode & 0o777).toBe(0o700)
	})
})
