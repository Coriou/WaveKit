import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, it } from "vitest"
import {
	CURRENT_SCANNER_STATE_FORMAT,
	SCANNER_STATE_REVISION,
} from "../../../src/core/state-backup.js"

// Append a revision. Keep released rows unchanged. Paths are relative to src/.
// This includes the second snapshot writer and the two learned-state namespaces,
// whose files reuse the engine and occupancy writers.
const formats: Record<number, Record<string, [number, ...string[]]>> = {
	1: {
		// Also catch newly joined state paths that forgot to declare a version at all.
		rootEntries: [
			1,
			"BAND_GAIN_FILE_NAME",
			"BAND_GAIN_SAVED_FILE_NAME",
			"BAND_GAIN_SAVED_RECEIVERS_FILE_NAME",
			"BAND_OVERRIDE_FILE_NAME",
			"BUDGET_SETTINGS_FILE",
			"CORRUPT_PREFIX",
			"DECODER_SETTINGS_FILE_NAME",
			"IQ_CAPTURES_DIR",
			"RECEIVER_NAMESPACES_FILE_NAME",
			"RECORDING_KEEPS_FILE_NAME",
			"SOURCE_FEED_FILE_NAME",
			"STATION_STORE_FILE",
			"activity",
			"aircraft-db.csv.gz",
			"aircraft-db.csv.gz.part",
			"aircraft-db.sqlite",
			"aircraft-info.sqlite",
			"bandplans",
			"operator-data",
			"recordings",
			"scanner",
		],
		SCANNER_STATE_FILE_VERSION: [1, "core/scanner/store/persistence"],
		HELD_JOURNAL_FORMAT: [3, "core/scanner/store/discovery-store"],
		"core/scanner/store/snapshot-mirror:FILE_VERSION": [
			1,
			"core/scanner/store/snapshot-mirror",
		],
		"core/band-gain:FILE_VERSION": [1, "core/band-gain"],
		"core/source-feed-store:FILE_VERSION": [1, "core/source-feed-store"],
		"decoders/band-override-store:FILE_VERSION": [
			1,
			"decoders/band-override-store",
		],
		ENGINE_STATE_VERSION: [
			1,
			"core/spectrum/engine-state",
			"core/spectrum/pipeline",
		],
		OCCUPANCY_VERSION: [1, "core/spectrum/occupancy"],
		"core/receiver-identity-state:FILE_VERSION": [
			1,
			"core/receiver-identity-state",
		],
		TRIAL_MEMORY_VERSION: [1, "core/scanner/trial-memory"],
		ANALOG_RECEIPT_VERSION: [
			1,
			"core/recordings/recording-cut",
			"core/scanner/store/analog-operations",
		],
		ANALOG_INTENT_VERSION: [1, "core/scanner/store/analog-operations"],
		RECORDING_OPERATION_VERSION: [
			1,
			"core/scanner/store/analog-operations",
			"core/scanner/store/recording-operation",
		],
		RECORDING_FACTS_VERSION: [1, "core/scanner/store/recording-facts"],
		COPY_FACTS_VERSION: [1, "core/scanner/store/copy-facts"],
		NOISE_QUARANTINE_VERSION: [1, "core/scanner/store/noise-quarantine"],
		PSD_EVIDENCE_VERSION: [1, "core/scanner/store/evidence-store"],
		IQ_EVIDENCE_VERSION: [1, "core/scanner/store/evidence-store"],
		ACTIVITY_ENVELOPE_VERSION: [1, "core/activity/envelope"],
		ACTIVITY_RECORD_VERSION: [
			1,
			"core/activity/presentation/budget",
			"core/activity/storage/ingress",
			"core/activity/storage/row",
		],
		ACTIVITY_SCHEMA_VERSION: [1, "core/activity/storage/database"],
		"decoders/enablement/dsd-memory:FILE_VERSION": [
			1,
			"decoders/enablement/dsd-memory",
		],
		"decoders/enablement/budget-settings:FILE_VERSION": [
			1,
			"decoders/enablement/budget-settings",
		],
		DECODER_SETTINGS_SCHEMA_VERSION: [
			1,
			"decoders/settings/service",
			"decoders/settings/store",
		],
		OPERATOR_DATA_VERSION: [1, "operator-data/domain"],
		BAND_PLAN_STATE_VERSION: [
			1,
			"core/bandplans/service",
			"core/bandplans/storage",
		],
		STATION_STORE_SCHEMA_VERSION: [1, "core/station/store"],
		RECORDING_KEEPS_SCHEMA_VERSION: [1, "core/recordings/keep-store"],
	},
}
// The compact file stays v1. The revision reserves a rollback copy before an older
// whole-string reader could be faced with a file too large for it to open.
const {
	["core/scanner/store/snapshot-mirror:FILE_VERSION"]: _oldWriter,
	rootEntries,
	...previous
} = formats[1]!
formats[2] = {
	...previous,
	rootEntries: [2, ...(rootEntries!.slice(1) as string[])],
	SCANNER_STATE_FILE_VERSION: [
		1,
		"core/scanner/store/persistence",
		"core/scanner/store/snapshot-output",
		"core/scanner/store/snapshot-reader",
	],
}

formats[3] = {
	...formats[2]!,
	rootEntries: [3, ...(rootEntries!.slice(1) as string[])],
}

formats[4] = {
	...formats[3]!,
	rootEntries: [4, ...(rootEntries!.slice(1) as string[])],
}

const instruction =
	"Stored format changed. Raise SCANNER_STATE_REVISION, append a row in state-formats.test.ts and register the writer. Publish the marker before writing the new format."

// Private access lives separately. The remaining exclusions are transport, telemetry,
// packaged data and fixtures. List files individually so a new store gets checked.
const outsideState = new Set([
	"access/private-storage",
	"access/schema",
	"access/sessions",
	"api/routes/health",
	"api/routes/regional",
	"api/server",
	"core/channelizer/settlement-observer",
	"core/fixtures/manifest-schema",
	"core/regional/data",
	"core/regional/registry",
	"core/regional/types",
	"core/tuner-capabilities/provider",
	"core/tuner-capabilities/types",
	"decoders/audio-demod-decoder",
	"decoders/rate-resolver",
	"decoders/builtin/ais-catcher",
	"decoders/builtin/dumpvdl2",
	"decoders/builtin/lora-meshtastic",
	"decoders/builtin/readsb",
	"decoders/builtin/rtl433",
])
const src = resolve(import.meta.dirname, "../../../src")
const sources = new Map(
	readdirSync(src, { recursive: true, encoding: "utf8" })
		.filter(file => file.endsWith(".ts"))
		.map(
			file =>
				[file.slice(0, -3), readFileSync(resolve(src, file), "utf8")] as const,
		),
)

function inventory(files: Map<string, string>) {
	const declarations = new Map<string, number>()
	declarations.set("rootEntries", SCANNER_STATE_REVISION)
	const writers = new Map<string, Set<string>>()
	const register = (key: string, path: string) => {
		const sites = writers.get(key) ?? new Set<string>()
		sites.add(path)
		writers.set(key, sites)
	}
	const namespaced = (path: string, key: string) =>
		key === "FILE_VERSION" ? path + ":" + key : key
	for (const [path, source] of files) {
		if (outsideState.has(path)) continue
		const code = source.replace(/^\s*(?:\*|\/\/).*$/gm, "")
		for (const [, key] of code.matchAll(
			/(?:join|resolve)\(\s*(?:\w+\.)*stateDir\s*,\s*("[^"]+"|[A-Z_]{3,})/g,
		))
			register("rootEntries", key!.replaceAll('"', ""))
		for (const [, key, value] of code.matchAll(/\bconst (\w+) = (\d+)\s*$/gm)) {
			const name = namespaced(path, key!)
			declarations.set(name, Number(value))
			if (path === "core/state-versions" && !writers.has(name))
				writers.set(name, new Set())
		}
		if (code.includes("String(ACTIVITY_SCHEMA_VERSION)"))
			register("ACTIVITY_SCHEMA_VERSION", path)
		// Literal JSON tags, Zod literal schemas and the streaming snapshot header.
		for (const [, tag, value] of code.matchAll(
			/\b(version|schemaVersion|heldFormat)["']?\s*:\s*(?:z\.literal\(|\$\{)?([A-Z_][A-Z_0-9]+|\d+)\b(?=\s*[,})]| as const)/g,
		)) {
			// This is an API response, separate from the persisted band plan version.
			if (path === "core/bandplans/service" && tag === "schemaVersion") continue
			if (
				path === "core/scanner/store/persistence" &&
				value === "FILE_VERSION"
			) {
				expect(code, instruction).toContain(
					"const FILE_VERSION = SCANNER_STATE_FILE_VERSION",
				)
				register("SCANNER_STATE_FILE_VERSION", path)
			} else {
				register(namespaced(path, value!), path)
			}
		}
	}
	return Object.fromEntries(
		[...writers].map(([name, sites]) => [
			name,
			[declarations.get(name) ?? "unlisted or literal", ...[...sites].sort()],
		]),
	)
}

it("binds every stored version to the published revision", () => {
	expect(SCANNER_STATE_REVISION, instruction).toBe(
		Math.max(...Object.keys(formats).map(Number)),
	)
	const actual = inventory(sources)
	expect(actual, instruction).toStrictEqual(formats[SCANNER_STATE_REVISION])
	expect(CURRENT_SCANNER_STATE_FORMAT, instruction).toEqual({
		fileVersion: actual["SCANNER_STATE_FILE_VERSION"]?.[0],
		heldJournalFormat: actual["HELD_JOURNAL_FORMAT"]?.[0],
		revision: SCANNER_STATE_REVISION,
	})
})

it("detects unlisted stores and changed version declarations", () => {
	const changed = new Map(sources)
	changed.set(
		"example/unversioned",
		'writeFile(join(stateDir, "extra.json"), data)',
	)
	changed.set(
		"example/store",
		"const NEW_FORMAT = 1\nwrite({ schemaVersion: NEW_FORMAT })",
	)
	changed.set("example/other", "save({ version: 1 })")
	changed.set(
		"core/state-versions",
		sources
			.get("core/state-versions")!
			.replace(/ENGINE_STATE_VERSION = \d+/, "ENGINE_STATE_VERSION = 9999"),
	)
	expect(inventory(changed)).toMatchObject({
		rootEntries: expect.arrayContaining(["extra.json"]),
		NEW_FORMAT: [1, "example/store"],
		"1": ["unlisted or literal", "example/other"],
		ENGINE_STATE_VERSION: [
			9999,
			"core/spectrum/engine-state",
			"core/spectrum/pipeline",
		],
	})
})
