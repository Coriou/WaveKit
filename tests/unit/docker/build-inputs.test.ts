import { spawnSync } from "node:child_process"
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const installer = "docker/scripts/install-s6.sh"
const read = (file: string) => readFileSync(file, "utf8")
const dockerfiles = ["Dockerfile", "packages/sdr-host/Dockerfile"]

describe("container build inputs", () => {
	it.each(dockerfiles)(
		"pins external stages and verifies all archives in %s",
		path => {
			const file = read(path)
			const stages = new Set<string>()
			for (const [, base, name] of file.matchAll(
				/^FROM (?:--platform=\S+ )?(\S+) AS (\S+)$/gm,
			)) {
				if (!stages.has(base!)) {
					const arg = /^\$\{(\w+)\}$/.exec(base!)?.[1]
					expect(arg).toBeDefined()
					expect(file).toMatch(
						new RegExp(`^ARG ${arg}=\\S+@sha256:[a-f0-9]{64}$`, "m"),
					)
				}
				stages.add(name!)
			}
			expect(stages.size).toBeGreaterThan(3)
			expect(file).toContain(`source=${installer},target=/tmp/install-s6.sh`)
			expect(file).toContain('sh /tmp/install-s6.sh "${TARGETARCH}"')
			expect(file).not.toMatch(
				/^(?!\s*CMD ).*(?:curl|wget) .*https?:|^ADD .*https?:/m,
			)
			for (const [, ref] of file.matchAll(/^ARG \w+_REF=(.*)$/gm))
				expect(ref).toMatch(/^[a-f0-9]{40}$/)
		},
	)

	it.each(["amd64", "arm64", "unsupported"])(
		"never extracts a bad download on %s",
		arch => {
			const dir = mkdtempSync(join(tmpdir(), "archive-check-"))
			try {
				const fake = (name: string, script: string) => {
					const path = join(dir, name)
					writeFileSync(path, "#!/bin/sh\n" + script + "\n")
					chmodSync(path, 0o755)
				}
				fake("curl", 'echo "$5"\nprintf corrupt > "$5"')
				fake("tar", "echo extracted; exit 1")
				const result = spawnSync("sh", [installer, arch], {
					encoding: "utf8",
					env: { ...process.env, PATH: dir + ":" + process.env["PATH"] },
				})
				expect(result.status).toBe(1)
				expect(result.stdout).not.toContain("extracted")
				if (arch === "unsupported") expect(result.stdout).toBe("")
				else {
					expect(result.stdout).toContain("s6-overlay-noarch.tar.xz: FAILED")
					expect(result.stdout).toContain(
						`s6-overlay-${arch === "amd64" ? "x86_64" : "aarch64"}.tar.xz: FAILED`,
					)
				}
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		},
	)

	it.each(["ci", "ci-remote"])("pins all actions in %s", name => {
		const workflow = read(`.github/workflows/${name}.yml`)
		expect(workflow).toMatch(/^permissions:\n  contents: read$/m)
		const actions = Array.from(workflow.matchAll(/uses: (\S+)/g))
		expect(actions.length).toBeGreaterThan(0)
		for (const [, action] of actions) expect(action).toMatch(/@[a-f0-9]{40}$/)
	})
})
