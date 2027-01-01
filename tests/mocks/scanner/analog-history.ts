import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { wavHeader } from "../../../src/core/scanner/channel/wav-writer.js"
import {
	AnalogOperations,
	MAX_ANALOG_FILE_BYTES,
	type AnalogReceipt,
} from "../../../src/core/scanner/store/analog-operations.js"
import { copyFactsBytes } from "../../../src/core/scanner/store/copy-facts.js"
import { recordingFactsBytes } from "../../../src/core/scanner/store/recording-facts.js"
import {
	recordingAlias,
	recordingArtifact,
} from "../../../src/core/scanner/store/recording-operation.js"
import { ANALOG_RECEIPT_VERSION } from "../../../src/core/state-versions.js"

const discoveryId = "d_synthetic"
export function historyId(n: number) {
	return "00000000-0000-4000-8000-" + n.toString().padStart(12, "0")
}

export function historyStore(root: string) {
	return new AnalogOperations(historyContext(root))
}

export function historyContext(
	root: string,
): ConstructorParameters<typeof AnalogOperations>[0] {
	return {
		root,
		adapter: {
			authorityHealthy: () => true,
			bindingLive: () => true,
			association: () => null,
			retainedOwner: id => id,
			prepare: async () => undefined,
			inverse: async () => undefined,
			buildCommitPlan: () => null,
			commitPlanCurrent: () => false,
			publishCommit: () => undefined,
		},
		admits: () => true,
		serialise: async (_id, job) => job(),
		legacyBytes: async () => 0,
		limits: () => ({ maxBytes: 1e9, minFreeBytes: 0 }),
		freeBytes: async () => 1e10,
	}
}

/** One real, tiny WAV per operation, a facts sidecar and one copy mark in ten. */
export async function writeHistory(root: string, count: number) {
	const base = join(root, ".analog-operations")
	await mkdir(base)
	await mkdir(join(root, "recordings", "analog", discoveryId), {
		recursive: true,
	})
	await mkdir(join(root, "copies"))
	const audio = Buffer.concat([wavHeader(8000, 1600), Buffer.alloc(1600)])
	for (let n = 0; n < count; n++) {
		const operationId = historyId(n)
		const dir = join(base, operationId)
		await mkdir(dir)
		const identity = {
			operationId,
			producerRecordingId: operationId,
			producerRunId: historyId(count),
			discoveryId,
			observationId: "o" + n,
			alias: recordingAlias(discoveryId, operationId),
			artifact: recordingArtifact(discoveryId, operationId),
			binding: {
				sourceId: "synthetic",
				engineInstanceId: null,
				stream: null,
				epoch: null,
				channelId: null,
				channelGeneration: null,
				inputFormat: null,
				inputSampleRateHz: null,
				groupDelayInputSamples: null,
				targetHz: null,
				captureCentreHz: null,
				tuningTrust: null,
			},
		}
		const receipt: AnalogReceipt = {
			...identity,
			version: ANALOG_RECEIPT_VERSION,
			producerId: "scanner-analog",
			producerStoreId: null,
			output: {
				format: "s16le-wav",
				sampleRateHz: 8000,
				channelCount: 1,
				outputFrames: 800,
				fileBytes: audio.length,
			},
			gaps: [],
			omittedGapCount: 0,
			cutReason: "completed",
			closure: "closed",
			outcome: "finalized",
			cleanup: "complete",
			residueBytes: 0,
			errorCode: null,
			durability: {
				mediaFileSync: "synced",
				metadata: "journal-append-prepared-link",
				metadataPowerLossDurable: false,
				finalMarkerFileSync: "synced",
				finalMarkerDirectorySync: "not-attempted",
			},
		}
		const facts = recordingFactsBytes({
			...identity,
			targetHz: null,
			startedAt: undefined,
			durationMs: 100,
			keptAt: 0,
			cut: "completed",
			keptBy: undefined,
			speechHeard: undefined,
			cutActive: null,
			admission: null,
		})
		await writeFile(
			join(dir, "intent.json"),
			JSON.stringify({
				...identity,
				version: 1,
				maxFileBytes: MAX_ANALOG_FILE_BYTES,
			}),
		)
		await writeFile(join(dir, "receipt.json"), JSON.stringify(receipt))
		await writeFile(join(dir, "facts.json"), facts!)
		await writeFile(join(root, identity.artifact), audio)
		if (n % 10 === 9) {
			const source = historyId(n - 1)
			const mark = copyFactsBytes(
				operationId,
				{
					of: {
						operationId: source,
						key: "scan:" + recordingAlias(discoveryId, source),
					},
					score: { r: 1, z: 2, neff: 100, lagFrames: 0 },
					evidence: ["intermod"],
				},
				0,
			)
			await writeFile(join(root, "copies", operationId + ".json"), mark!)
		}
	}
}
