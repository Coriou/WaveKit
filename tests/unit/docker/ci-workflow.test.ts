import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

interface Step {
	if?: string
	env?: Record<string, string>
	name?: string
	uses?: string
	run?: string
	with?: Record<string, unknown>
}
const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
	jobs: Record<string, { steps: Step[]; needs?: string[]; if?: string }>
}

describe("CI workflow", () => {
	it("gates versioned images and promotion on every check, including the native kernels", () => {
		const build = ci.jobs["docker-build"]!
		expect(build.needs?.slice().sort()).toEqual(
			Object.keys(ci.jobs).filter(name => name !== "docker-build").sort(),
		)
		expect(build.needs).toContain("channelizer")
		expect(build.if).toMatch(/^success\(\) && \(/)
		const publish = build.steps.findIndex(s => s.run?.includes("--push"))
		const promote = build.steps.findIndex(s => s.run?.includes("imagetools create"))
		expect(publish).toBeGreaterThan(-1)
		expect(promote).toBeGreaterThan(publish)
		for (const i of [publish, promote])
			expect(build.steps[i]?.if).toBe("startsWith(github.ref, 'refs/tags/v')")
		expect(build.steps[publish]?.env?.["TAG"]).toBe("${{ github.ref_name }}")
		expect(build.steps[promote]?.run).toContain("containerimage.digest")
	})

	it("refuses a release tag that names another release's image variant", () => {
		const run = ci.jobs["docker-build"]!.steps.find(s =>
			s.run?.includes("--push"),
		)!.run!
		const guard = run.slice(0, run.indexOf("docker buildx"))
		const status = (tag: string) =>
			spawnSync("bash", ["-c", guard], { env: { ...process.env, TAG: tag } })
				.status
		expect(status("v1.2.3-core")).toBe(1)
		expect(status("v1.2.3-sdrpp")).toBe(1)
		expect(status("v1.2.3")).toBe(0)
		expect(status("v1.2.3-rc.1")).toBe(0)
	})

	it("gives each production target only its versioned tag during a release bake", () => {
		const bake = readFileSync("docker/bake.hcl", "utf8")
		for (const suffix of ["", "-core", "-sdrpp"]) {
			const target = bake.split(`target "final${suffix}" {`)[1]?.split("\n}")[0]
			expect(target?.match(/tags\s*=\s*(.*)/)?.[1]).toBe(
				`["\${REGISTRY}:\${TAG}${suffix}"]`,
			)
		}
	})

	it("provides pinned Python and numpy before the tests (fixture composer tests; final review infra I3)", () => {
		const steps = ci.jobs["lint-typecheck-test"]!.steps
		const python = steps.findIndex(s =>
			s.uses?.startsWith("actions/setup-python@"),
		)
		const numpy = steps.findIndex(s =>
			/pip install numpy==2\.\d+\.\d+/.test(s.run ?? ""),
		)
		const test = steps.findIndex(s => s.run === "pnpm test")
		expect(python).toBeGreaterThanOrEqual(0)
		expect(String(steps[python]!.with?.["python-version"])).toMatch(/^3\.\d+$/)
		expect(numpy).toBeGreaterThan(python)
		expect(test).toBeGreaterThan(numpy)
	})
})
