/**
 * API Server - Fastify-based REST and WebSocket server
 *
 * Requirements:
 * - 9.1: GET /health returns system health status
 *
 * This module sets up the Fastify server with:
 * - CORS support for cross-origin requests
 * - WebSocket support for real-time events
 * - Swagger/OpenAPI documentation
 * - Centralized error handling
 */

import { resolve } from "node:path"
import type { StationIdentity } from "@wavekit/api-types"
import { OPENAPI_UI_PATH } from "@wavekit/api-types"
import {
	DISCOVERY_STORE_EPOCH_HEADER,
	DISCOVERY_STORE_REVISION_HEADER,
} from "@wavekit/api-types"
import {
	CONFIG_EXPORT_REQUIRES_ACCESS,
	DECODER_SETTINGS_REQUIRES_ACCESS,
	IQ_CAPTURES_REQUIRES_ACCESS,
	RECORDING_KEEPS_REQUIRES_ACCESS,
	RECORDINGS_REQUIRES_ACCESS,
} from "@wavekit/api-types"
import type { RecordingInventory } from "../core/recordings/inventory.js"
import type { RecordingKeepService } from "../core/recordings/contract.js"
import { recordingRoutes } from "./routes/recordings.js"
import { transmissionRoutes } from "./routes/transmissions.js"
import type { TxReadPort } from "../core/transmissions/types.js"
import type { DecoderSettingsService } from "../decoders/settings/contract.js"
import { stationRoutes } from "./routes/station.js"
import { stationEstimateRoutes } from "./routes/station-estimate.js"
import { storageRoutes } from "./routes/storage.js"
import type { FanoutTelemetryProvider } from "../core/source-fanout-router.js"
import Fastify, { type FastifyInstance, type FastifyError } from "fastify"
import fastifyCors from "@fastify/cors"
import fastifyWebsocket from "@fastify/websocket"
import fastifySwagger from "@fastify/swagger"
import type { SwaggerTransformObject } from "@fastify/swagger"
import fastifySwaggerUi from "@fastify/swagger-ui"
import {
	createComponentLogger,
	generateCorrelationId,
	createScopedLogger,
	type Logger,
} from "../utils/logger.js"
import type { SourceManager } from "../core/source-manager.js"
import type { FanoutManager } from "../core/fanout-manager.js"
import { IQ_CAPTURES_DIR } from "../core/storage-report/areas-from-config.js"
import type { DecoderManager } from "../decoders/manager.js"
import type { DecoderRegistry } from "../decoders/registry.js"
import type { AudioOutput } from "../core/audio-output.js"
import type { TunerRelay } from "../core/tuner-relay.js"
import type { TunerController } from "../core/tuner-controller.js"
import type { LiveDemodulator } from "../core/live-demodulator.js"
import type { DigitalVoiceService } from "../core/digital-voice.js"
import { WaveKitError } from "../utils/errors.js"
import {
	ActivityQueryError,
	applyRetryAfter,
} from "../core/activity/query/errors.js"
import {
	inertActivityService,
	type ActivityRuntime,
	type ActivityUnavailableState,
} from "../core/activity/runtime.js"
import { activityClientKey, activityRoutes } from "./routes/activity.js"
import { createActivitySubscriptions } from "./activity-subscriptions.js"
import type { ActivitySubscriptionHub } from "./activity-subscriptions.js"
import {
	APP_VERSION,
	healthRoutes,
	liveScannerJobSources,
} from "./routes/health.js"
import { configExportRoutes } from "./routes/config-export.js"
import { decoderOptionDescriptors } from "../decoders/options/index.js"
import type { Config } from "../config.js"
import { accessBootstrapRoutes } from "./routes/access-bootstrap.js"
import { sourceRoutes } from "./routes/sources.js"
import { installRouteIndex, toOpenApi31Forms } from "./routes/route-index.js"
import { enumRoutes } from "./routes/enums.js"
import { decoderSummaryRoutes } from "./routes/decoder-summary.js"
import { agentStatusRoutes } from "./routes/agent-status.js"
import {
	createDiagnosticsSampler,
	diagnosticsRoutes,
	type DiagnosticsRoutesOptions,
} from "./routes/diagnostics.js"
import {
	RecorderStreakTracker,
	recorderDecisionsRoutes,
} from "./routes/recorder-decisions.js"
import { identifyAtRoutes } from "./routes/identify-at.js"
import {
	iqSnapshotRoutes,
	type IqSnapshotOptions,
} from "./routes/iq-snapshot.js"
import { iqCaptureRoutes } from "./routes/iq-captures.js"
import { decoderRoutes } from "./routes/decoders.js"
import { decoderBandRoutes } from "./routes/decoder-band.js"
import { telemetryRoutes } from "./routes/telemetry.js"
import { tunerRelayRoutes } from "./routes/tuner-relay.js"
import { tunerRoutes } from "./routes/tuner.js"
import { liveAudioRoutes } from "./routes/live-audio.js"
import { digitalVoiceRoutes } from "./routes/digital-voice.js"
import { resourceRoutes } from "./routes/resources.js"
import { aircraftRoutes } from "./routes/aircraft.js"
import type { AircraftRoutesOptions } from "./routes/aircraft.js"
import { vesselRoutes } from "./routes/vessels.js"
import { aircraftIdentityRoutes } from "./routes/aircraft-identity.js"
import type { AircraftIdentityManager } from "../core/aircraft-identity/manager.js"
import { meshRoutes } from "./routes/mesh.js"
import { coverageRoutes } from "./routes/coverage.js"
import { fastifyValidationBody, isBodyParseError } from "./validation-errors.js"
import type { CoverageManager } from "../core/coverage/coverage-manager.js"
import type { StationEstimateProvider } from "../core/station-estimate/contract.js"
import type { StationService } from "../core/station/contract.js"
import type { StorageReportProvider } from "../core/storage-report/contract.js"
import { aprsRoutes } from "./routes/aprs.js"
import { STATE_ISSUES, type StateIssue } from "../core/state-backup.js"
import { scannerRoutes } from "./routes/scanner.js"
import type { ScannerService } from "../core/scanner/scanner-service.js"
import { spectrumRoutes } from "./routes/spectrum.js"
import type { SpectrumService } from "../core/spectrum/spectrum-service.js"
import {
	WebSocketEventBroadcaster,
	type ServerMessage,
} from "./websocket/events.js"
import { wireScannerBroadcasts } from "./websocket/scanner-broadcast.js"
import { wireSpectrumBroadcasts } from "./websocket/spectrum-broadcast.js"
import type { WsLimiter } from "../core/scanner/ws-limiter.js"
import { SourceStatusPublisher } from "./websocket/source-status-publisher.js"
import { toApiDecoderInfo } from "./serializers/decoder-status.js"
import type { ResourceAggregator } from "../core/resource-aggregator.js"
import type { AircraftTracker } from "../core/aircraft-tracker.js"
import type { VesselTracker } from "../core/vessel-tracker.js"
import type {
	AircraftState,
	AircraftTrackerStats,
	AprsStation,
	AprsTrackerStats,
	MeshNode,
	MeshTrackerStats,
	VesselState,
	VesselTrackerStats,
} from "@wavekit/api-types"
import type { MeshTracker } from "../core/mesh-tracker.js"
import type { AprsTracker } from "../core/aprs-tracker.js"
import { EntityUpdateThrottle } from "../core/entity-update-throttle.js"
import { AircraftUpdatePublisher } from "./websocket/aircraft-updates.js"
import {
	LegacyBrowserPolicy,
	LEGACY_BROWSER_DENIAL,
} from "../access/legacy-browser.js"
import { installAccessHooks } from "../access/fastify-adapter.js"
import type { FastifyAccessController } from "../access/fastify-adapter.js"
import { registerAccessRoutes } from "../access/access-routes.js"
import type { AccessRouteController } from "../access/access-routes.js"
import { accessCapabilities } from "../access/bootstrap-policy.js"
import type { ProtectedAccessBootstrap } from "../access/bootstrap-policy.js"
import type { ProtectedRuntimeAccessConfig } from "../access/runtime-config.js"
import type { NamedAccessRuntimeContext } from "../access/runtime-context.js"
import type { OperatorDataService } from "../operator-data/service.js"
import { operatorDataRoutes } from "../operator-data/routes.js"
import { sendOperatorDataSnapshot } from "../operator-data/broadcast-adapter.js"
import type { OperatorDataBroadcastPort } from "../operator-data/broadcast-adapter.js"
import {
	createBandPlansBroadcastPort,
	sendBandPlansSnapshot,
} from "./websocket/bandplans-broadcast-adapter.js"
import { regionalRoutes } from "./routes/regional.js"
import { bandPlanRoutes } from "./routes/bandplans.js"
import type {
	BandPlanService,
	BandPlansBroadcastPort,
} from "../core/bandplans/contract.js"
import { receiverCapabilitiesRoutes } from "./routes/receiver-capabilities.js"
import type { RegionalRegistry } from "../core/regional/registry.js"
import type { ReceiverCapabilitiesProvider } from "../core/tuner-capabilities/types.js"

/**
 * HTTP header name for correlation ID.
 * Clients can provide their own correlation ID via this header.
 */
const CORRELATION_ID_HEADER = "x-correlation-id"
/** WG2 req 9: vessel, APRS and mesh `*:update` messages, at most one per entity per 2 s. */
const ENTITY_UPDATE_WINDOW_MS = 2000

/** Response headers a browser on another origin may read (CORS `Access-Control-Expose-Headers`). */
const EXPOSED_HEADERS = [
	"Retry-After",
	DISCOVERY_STORE_EPOCH_HEADER,
	DISCOVERY_STORE_REVISION_HEADER,
] as const

/**
 * WG2 req 9.2 identities: a change is sent at once. JSON tuples, so field text containing a
 * separator cannot collide and null stays distinct from "".
 */
export const vesselIdentity = (v: VesselState): string =>
	JSON.stringify([v.name, v.callsign, v.navStatus, v.shipType, v.destination])
export const aprsIdentity = (a: AprsStation): string =>
	JSON.stringify([a.kind, a.symbol, a.comment, a.status, a.killed])
export const meshIdentity = (n: MeshNode): string =>
	JSON.stringify([n.longName, n.shortName, n.role, n.hwModel])

export interface ApiServerConfig {
	legacyPolicy?: LegacyBrowserPolicy
	publicOrigins?: ProtectedRuntimeAccessConfig["publicOrigins"]
	accessBootstrap?: ProtectedAccessBootstrap
	host: string
	port: number
}

export interface AudioConfig {
	format: string
	sampleRate: number
}

export interface ApiServerDependencies {
	stateIssue?: StateIssue | undefined
	station?: StationIdentity
	access?: NamedAccessRuntimeContext
	regionalRegistry?: RegionalRegistry | null
	/** Owned: stop() closes it after HTTP drain. Writes mount only with access. */
	bandPlans?: BandPlanService
	receiverCapabilitiesProvider?: ReceiverCapabilitiesProvider | null | undefined

	sourceManager: SourceManager
	fanoutManager: FanoutManager
	fanoutTelemetry?: FanoutTelemetryProvider
	iqSnapshotFanoutFor?: IqSnapshotOptions["fanoutFor"]
	decoderManager: DecoderManager
	decoderRegistry?: DecoderRegistry | undefined
	audioOutput: AudioOutput
	tunerRelay?: TunerRelay | undefined
	tunerController?: TunerController | undefined
	liveDemod?: LiveDemodulator | undefined
	digitalVoice?: DigitalVoiceService | undefined
	resourceAggregator?: ResourceAggregator | undefined
	/** What GET /api/diagnostics reads from the runtime; absent parts read null there. */
	diagnostics?:
		| Pick<DiagnosticsRoutesOptions, "loopDelay" | "channels">
		| undefined
	aircraftTracker?: AircraftTracker | undefined
	/** Aircraft enrichment settings (GET/PUT /api/aircraft/info). */
	aircraftInfo?: AircraftRoutesOptions["info"] | undefined
	/** AIS vessel current state (WG1 req 6). */
	vesselTracker?: VesselTracker | undefined
	/** Aircraft identity links from ADS-B, VDL2 and ACARS (GET /api/aircraft-identity). */
	aircraftIdentity?: Pick<AircraftIdentityManager, "resolve"> | undefined
	/** Meshtastic node current state (WG2 req 6). */
	meshTracker?: MeshTracker | undefined
	/** ADS-B and AIS coverage per bearing (WG3 req 7). */
	coverage?: Pick<CoverageManager, "query"> | undefined
	/**
	 * WG4 slots (docs/specs/web-gaps-4): accepted but not mounted until each lane merges.
	 * GET /api/storage (req 3).
	 */
	storageReport?: StorageReportProvider | undefined
	/** WG4: GET /api/station/estimate (req 2). */
	stationEstimate?: StationEstimateProvider | undefined
	/**
	 * WG4: live station identity and PATCH /api/station (req 6). PATCH mounts with the access
	 * controller only while STATION_WRITE_REQUIRES_ACCESS is true.
	 */
	stationService?: StationService | undefined
	/**
	 * WG6 req 7: the effective configuration GET /api/config/export redacts. The route mounts
	 * only with the access controller while CONFIG_EXPORT_REQUIRES_ACCESS is true; without this
	 * provider it answers 503 CONFIG_EXPORT_UNAVAILABLE.
	 */
	getConfig?: (() => Config) | undefined
	/**
	 * WG8 req 2: live decoder settings. GET /api/decoders/:id/settings and the working PATCH
	 * mount only with the access controller while DECODER_SETTINGS_REQUIRES_ACCESS is true;
	 * otherwise the legacy decoder routes (PATCH 501) are unchanged.
	 */
	decoderSettings?: DecoderSettingsService | undefined
	/**
	 * WG8 req 4: the read-only recordings inventory. GET /api/recordings and the download mount
	 * only with the access controller while RECORDINGS_REQUIRES_ACCESS is true (legacy: 404).
	 */
	recordingInventory?: RecordingInventory | undefined
	/**
	 * WG9 req 2.1: the recording keep service. Keep, unkeep and delete mount only with the
	 * inventory and the access controller while RECORDING_KEEPS_REQUIRES_ACCESS is true.
	 */
	recordingKeeps?: RecordingKeepService | undefined
	/** APRS station, object and item current state (WG2 req 4). */
	aprsTracker?: AprsTracker | undefined
	scanner?: ScannerService | undefined
	spectrum?: SpectrumService | undefined
	logger: Logger
	audioConfig?: AudioConfig | undefined
	/** Omitted means Activity is disabled: routes 404 and the socket says so. */
	activity?: ActivityRuntime
	/**
	 * The transmission registry's read side: GET /api/transmissions/:ref mounts only with it.
	 * Its audio artefacts are listed only where the recordings routes mount.
	 */
	transmissions?: TxReadPort | undefined
}

/**
 * ApiServer - Fastify-based REST and WebSocket server for WaveKit.
 *
 * Provides:
 * - REST API for system control (sources, decoders)
 * - WebSocket endpoint for real-time events
 * - OpenAPI documentation via Swagger
 * - CORS support for browser clients
 */
export class ApiServer {
	private readonly station: StationIdentity | undefined
	private readonly stationEstimate: StationEstimateProvider | undefined
	private readonly stationService: StationService | undefined
	private readonly decoderSettings: DecoderSettingsService | undefined
	private readonly recordingInventory: RecordingInventory | undefined
	private readonly recordingKeeps: RecordingKeepService | undefined
	private readonly transmissions: TxReadPort | undefined
	private readonly getConfig: (() => Config) | undefined
	private readonly storageReport: StorageReportProvider | undefined
	private readonly regionalRegistry: RegionalRegistry | null | undefined
	private readonly bandPlans: BandPlanService | undefined
	private readonly receiverCapabilitiesProvider:
		| ReceiverCapabilitiesProvider
		| null
		| undefined
	private readonly access: NamedAccessRuntimeContext | undefined
	private readonly accessController: FastifyAccessController | undefined
	private readonly publicBootstrapConfigured: boolean
	private accessRoutes: AccessRouteController | undefined
	private readonly app: FastifyInstance
	private readonly log: Logger
	private readonly config: ApiServerConfig
	private readonly sourceManager: SourceManager
	private readonly iqSnapshotFanoutFor:
		| IqSnapshotOptions["fanoutFor"]
		| undefined
	private readonly fanoutTelemetry: FanoutTelemetryProvider
	private readonly decoderManager: DecoderManager
	private readonly decoderRegistry?: DecoderRegistry | undefined
	private readonly audioOutput: AudioOutput
	private readonly tunerRelay?: TunerRelay | undefined
	private readonly tunerController?: TunerController | undefined
	private readonly liveDemod?: LiveDemodulator | undefined
	private readonly digitalVoice?: DigitalVoiceService | undefined
	private readonly resourceAggregator?: ResourceAggregator | undefined
	private readonly diagnostics?: ApiServerDependencies["diagnostics"]
	private readonly aircraftTracker?: AircraftTracker | undefined
	private readonly aircraftInfo?: AircraftRoutesOptions["info"] | undefined
	private readonly vesselTracker?: VesselTracker | undefined
	private readonly aircraftIdentity?:
		| Pick<AircraftIdentityManager, "resolve">
		| undefined
	/** Detaches the aircraft tracker listeners and stops its update publisher. */
	private aircraftWiring: (() => void) | null = null
	/** Detaches the vessel tracker listeners; the tracker outlives the server. */
	private vesselWiring: (() => void) | null = null
	private readonly meshTracker?: MeshTracker | undefined
	private readonly coverage?: Pick<CoverageManager, "query"> | undefined
	/** Detaches the mesh tracker listeners; the tracker outlives the server. */
	private meshWiring: (() => void) | null = null
	private readonly aprsTracker?: AprsTracker | undefined
	/** Detaches the APRS tracker listeners and stops its update throttle. */
	private aprsWiring: (() => void) | null = null
	private readonly scanner?: ScannerService | undefined
	private readonly spectrum?: SpectrumService | undefined
	private readonly audioConfig?: AudioConfig | undefined
	private readonly wsBroadcaster: WebSocketEventBroadcaster
	private readonly sourceStatusPublisher: SourceStatusPublisher
	private mounted = false
	private starting = false
	private startResult: Promise<void> | undefined
	private stopping = false
	private stopResult: Promise<void> | undefined
	private readonly stateReadOnly: boolean
	private operatorMountIntent = false
	private operatorRestRegistered = false
	private operatorData: OperatorDataService | undefined
	private operatorObserver: (() => void) | undefined
	private bandPlansObserver: (() => void) | undefined
	private operatorCloseResult: Promise<void> | undefined
	private telemetryInterval: ReturnType<typeof setInterval> | null = null
	private scannerLimiter: WsLimiter<ServerMessage> | null = null
	private scannerWiring: { dispose(): void } | null = null
	private spectrumWiring: { dispose(): void } | null = null
	private readonly activityRuntime: ActivityRuntime | undefined
	private readonly activityService: ActivityRuntime["service"]
	private readonly activityReady: boolean
	private readonly activityUnavailable: ActivityUnavailableState | undefined
	private readonly activityHub: ActivitySubscriptionHub

	constructor(dependencies: ApiServerDependencies, config: ApiServerConfig) {
		this.station = dependencies.station
		this.stationEstimate = dependencies.stationEstimate
		this.stationService = dependencies.stationService
		this.decoderSettings = dependencies.decoderSettings
		this.recordingInventory = dependencies.recordingInventory
		this.recordingKeeps = dependencies.recordingKeeps
		this.transmissions = dependencies.transmissions
		this.getConfig = dependencies.getConfig
		this.storageReport = dependencies.storageReport
		this.regionalRegistry = dependencies.regionalRegistry
		this.bandPlans = dependencies.bandPlans
		this.receiverCapabilitiesProvider =
			dependencies.receiverCapabilitiesProvider
		this.access = dependencies.access
		this.sourceManager = dependencies.sourceManager
		this.iqSnapshotFanoutFor = dependencies.iqSnapshotFanoutFor
		this.fanoutTelemetry =
			dependencies.fanoutTelemetry ?? dependencies.fanoutManager
		this.decoderManager = dependencies.decoderManager
		this.decoderRegistry = dependencies.decoderRegistry
		this.audioOutput = dependencies.audioOutput
		this.tunerRelay = dependencies.tunerRelay
		this.tunerController = dependencies.tunerController
		this.liveDemod = dependencies.liveDemod
		this.digitalVoice = dependencies.digitalVoice
		this.resourceAggregator = dependencies.resourceAggregator
		this.diagnostics = dependencies.diagnostics
		this.aircraftTracker = dependencies.aircraftTracker
		this.aircraftInfo = dependencies.aircraftInfo
		this.vesselTracker = dependencies.vesselTracker
		this.aircraftIdentity = dependencies.aircraftIdentity
		this.meshTracker = dependencies.meshTracker
		this.coverage = dependencies.coverage
		this.aprsTracker = dependencies.aprsTracker
		this.scanner = dependencies.scanner
		this.spectrum = dependencies.spectrum
		this.audioConfig = dependencies.audioConfig
		this.log = createComponentLogger(dependencies.logger, "ApiServer")
		this.config = config
		this.publicBootstrapConfigured = Boolean(
			this.access &&
			config.publicOrigins &&
			config.accessBootstrap?.mode === "protected",
		)

		// Create WebSocket broadcaster
		this.wsBroadcaster = new WebSocketEventBroadcaster(dependencies.logger)
		this.bandPlansObserver = this.wsBroadcaster.observeChannel("bandplans", {
			subscribed: clientId => {
				try {
					const outcome = sendBandPlansSnapshot(
						this.bandPlans,
						this.getBandPlansBroadcastPort(),
						clientId,
					)
					if (outcome === "rejected")
						this.wsBroadcaster.invalidateClient(clientId)
				} catch {
					this.log.warn("Band-plan snapshot unavailable")
					this.wsBroadcaster.invalidateClient(clientId)
				}
			},
			unsubscribed: () => {},
		})
		const activity = dependencies.activity
		const activityUnavailable =
			activity?.status === "unavailable" ? activity.unavailable : undefined
		this.activityRuntime = activity
		this.activityService = activity?.service ?? inertActivityService()
		this.activityReady = activity?.status === "ready"
		this.activityUnavailable = activityUnavailable
		this.activityHub = createActivitySubscriptions({
			links: activity?.recordingLinks?.() ?? null,
			service: this.activityService,
			enabled: this.activityReady,
			...(activityUnavailable ? { unavailable: true } : {}),
		})
		this.wsBroadcaster.attachActivity(this.activityHub)
		activity?.bindSubscriptions(this.activityHub)
		this.sourceStatusPublisher = new SourceStatusPublisher({
			sdrHostStatuses: () =>
				this.resourceAggregator?.getSdrHostStatuses() ?? [],
			sourceManager: this.sourceManager,
			fanoutTelemetry: this.fanoutTelemetry,
			broadcaster: this.wsBroadcaster,
			logger: dependencies.logger,
		})

		// Create Fastify instance with custom logger
		this.app = Fastify({
			logger: false, // We use our own Pino logger
			disableRequestLogging: true, // We'll handle request logging ourselves
		})

		// Root policy precedes every plugin and route, including documentation.
		this.accessController = this.access
			? installAccessHooks(this.app, {
					...this.access.api,
					publicBootstrap: this.publicBootstrapConfigured,
				})
			: undefined
		if (this.access)
			this.app.addHook("onSend", async (_request, reply, payload) => {
				if (reply.hasHeader("Access-Control-Allow-Origin")) {
					const exposed = EXPOSED_HEADERS.filter(h => reply.hasHeader(h))
					if (exposed.length > 0)
						reply.header("Access-Control-Expose-Headers", exposed.join(", "))
				}
				return payload
			})
		else {
			// Fastify also runs this hook on /ws before the WebSocket handshake.
			const policy = config.legacyPolicy ?? new LegacyBrowserPolicy()
			this.app.addHook("onRequest", async (request, reply) => {
				reply.header("Vary", "Origin")
				const origin = policy.allowedOrigin(request.raw.rawHeaders)
				if (origin === null) {
					// Early denials precede the WebSocket plugin's cleanup hook.
					// Flush the 403 and release the detached upgrade socket.
					if (request.raw.headers.upgrade) {
						const socket = request.raw.socket
						reply.header("Connection", "close")
						reply.raw.once("finish", () => socket.destroySoon())
					}
					return reply
						.serializer(value => JSON.stringify(value))
						.code(403)
						.send({ error: "Forbidden", message: LEGACY_BROWSER_DENIAL })
				}
				if (origin !== undefined)
					reply.header("Access-Control-Allow-Origin", origin)
			})
		}

		const { stateIssue } = dependencies
		this.stateReadOnly = stateIssue !== undefined
		if (stateIssue) {
			// After root access checks. Use the matched route, never a raw URL or query.
			this.app.addHook("onRequest", async (request, reply) => {
				const route = request.routeOptions.url ?? ""
				const read = ["GET", "HEAD", "OPTIONS"].includes(request.method)
				const live =
					(stateIssue === "state-unreadable" &&
						route === "/api/activity/facets") ||
					/^\/api\/(access|live-audio|digital-voice|tuner)\//.test(route) ||
					route === "/api/scanner/discoveries/:id/listen"
				const unavailable = this.scanner?.unavailable
				const section = route.split("/")[3] ?? ""
				if (
					(!read && !live) ||
					route.startsWith("/api/iq/captures") ||
					(stateIssue !== "state-unreadable" &&
						route.startsWith("/api/activity")) ||
					route.startsWith("/api/operator-data") ||
					(route.startsWith("/api/scanner/") && unavailable?.has(section)) ||
					(route === "/api/identify" && unavailable?.has("discoveries"))
				) {
					return reply.code(503).send({
						error: "Service Unavailable",
						code: stateIssue,
						message:
							stateIssue === "state-marker-unavailable" &&
							this.scanner?.status().stateBackup?.outcome === "pending"
								? "Preparing scanner history. You can listen while the backup finishes. Restart afterwards to enable saving."
								: STATE_ISSUES[stateIssue],
					})
				}
			})
		}

		// Register error handler immediately so it's available for any routes
		this.registerErrorHandler()

		// Wire up event handlers for broadcasting
		this.setupEventBroadcasting()
	}

	/**
	 * Starts the API server.
	 * Registers all plugins and routes, then begins listening.
	 */
	start(): Promise<void> {
		if (this.stopping || this.starting)
			return Promise.reject(
				new WaveKitError("API startup unavailable", "ACCESS_UNAVAILABLE"),
			)
		this.starting = true
		this.startResult = this.finishStart()
		return this.startResult
	}

	private async finishStart(): Promise<void> {
		this.log.info(
			{ host: this.config.host, port: this.config.port },
			"Starting API server",
		)

		// Register plugins
		await this.registerPlugins()
		if (this.stopping)
			throw new WaveKitError("API startup stopped", "ACCESS_UNAVAILABLE")

		// Register request logging hook
		this.registerRequestLogging()

		// Register routes (placeholder - routes will be implemented in later tasks)
		await this.registerRoutes()
		if (this.stopping)
			throw new WaveKitError("API startup stopped", "ACCESS_UNAVAILABLE")

		// Start listening
		try {
			await this.app.listen({
				host: this.config.host,
				port: this.config.port,
			})

			if (this.stopping)
				throw new WaveKitError("API startup stopped", "ACCESS_UNAVAILABLE")
			this.mounted = true
			this.operatorRestRegistered = this.operatorMountIntent
			this.log.info(
				{ host: this.config.host, port: this.config.port },
				"API server started",
			)
		} catch (err) {
			this.log.error("Failed to start API server")
			throw err
		}
	}

	/**
	 * Stops the API server gracefully.
	 */
	/** Current configured projection; the public route publishes an explicit allowlist. */
	getAccessBootstrap() {
		if (
			!this.access ||
			!this.config.publicOrigins ||
			!this.config.accessBootstrap
		)
			return null
		const origins = this.config.publicOrigins
		const mounted = this.mounted && !this.accessController?.admissionStopped
		return {
			version: 1 as const,
			apiOrigin: origins.api,
			webSocketUrl: `${origins.api.replace(/^http/, "ws")}/ws`,
			analogAudioOrigin: origins.analogAudio,
			digitalAudioOrigin: origins.digitalAudio,
			access: accessCapabilities(this.config.accessBootstrap, {
				sessions:
					mounted &&
					this.accessRoutes !== undefined &&
					!this.access.api.sessions.unavailable,
				pairing: mounted && this.accessRoutes !== undefined,
			}),
			capabilities: {
				analogAudioAvailable:
					mounted && Boolean(this.liveDemod?.getStatus().running),
				digitalAudioAvailable:
					mounted && Boolean(this.digitalVoice?.getStatus().running),
				operatorDataAvailable: mounted && this.operatorDataAvailable(),
			},
		}
	}

	/** One initial port; synchronous bounded publication uses the existing transport. */
	getOperatorDataBroadcastPort(): OperatorDataBroadcastPort {
		return {
			publishUpdated: data => {
				try {
					this.wsBroadcaster.broadcast("operator-data", {
						type: "operator-data:updated",
						channel: "operator-data",
						data,
					})
				} catch {
					this.invalidateOperatorDataPublication()
				}
			},
			sendSnapshot: (clientId, data) =>
				this.wsBroadcaster.sendToClients("operator-data", [clientId], {
					type: "operator-data:snapshot",
					channel: "operator-data",
					data,
				}) === 1,
		}
	}

	/** Change notices on `bandplans` in both access modes. */
	getBandPlansBroadcastPort(): BandPlansBroadcastPort {
		return createBandPlansBroadcastPort(this.wsBroadcaster, () => {
			this.log.warn("Band-plan publication unavailable")
			this.wsBroadcaster.invalidateChannelClients("bandplans")
		})
	}

	/** Mapping can fail before the port is called; the initial sink owns this fallback. */
	invalidateOperatorDataPublication(): void {
		this.log.warn("Operator data publication unavailable")
		this.wsBroadcaster.invalidateChannelClients("operator-data")
	}

	/** Protected-only registration intent. Availability follows successful listen, not this call. */
	mountOperatorData(service: OperatorDataService | undefined): void {
		if (
			!this.access ||
			this.starting ||
			this.stopping ||
			this.operatorMountIntent
		)
			throw new WaveKitError("Operator mount unavailable", "ACCESS_UNAVAILABLE")
		this.operatorMountIntent = true
		this.operatorData = service
		this.wsBroadcaster.enableOperatorDataChannel()
		const port = this.getOperatorDataBroadcastPort()
		this.operatorObserver = this.wsBroadcaster.observeChannel("operator-data", {
			subscribed: clientId => {
				try {
					if (!sendOperatorDataSnapshot(this.operatorData, port, clientId))
						this.wsBroadcaster.invalidateClient(clientId)
				} catch {
					this.log.warn("Operator data snapshot unavailable")
					this.wsBroadcaster.invalidateClient(clientId)
				}
			},
			unsubscribed: () => {},
		})
	}

	private operatorDataAvailable(): boolean {
		if (!this.operatorRestRegistered || !this.operatorObserver || this.stopping)
			return false
		try {
			return this.operatorData?.snapshot() !== undefined
		} catch {
			return false
		}
	}

	stopAdmission(): void {
		this.stopping = true
		this.mounted = false
		this.operatorRestRegistered = false
		let failed = false
		for (const seal of [
			() => this.accessController?.stopAdmission(),
			() => this.accessRoutes?.stopAdmission(),
			() => this.wsBroadcaster.stopSubscriptionAdmission(),
		]) {
			try {
				seal()
			} catch {
				failed = true
			}
		}
		if (failed)
			throw new WaveKitError(
				"API admission seal incomplete",
				"ACCESS_UNAVAILABLE",
			)
	}

	stop(): Promise<void> {
		if (this.stopResult) return this.stopResult
		let failed = false
		try {
			this.stopAdmission()
		} catch {
			failed = true
		}
		this.stopResult = this.finishStop(failed)
		return this.stopResult
	}

	private async finishStop(sealFailed: boolean): Promise<void> {
		this.log.info("Stopping API server")
		let failed = sealFailed
		const attempt = async (operation: () => void | Promise<void>) => {
			try {
				await operation()
			} catch {
				failed = true
			}
		}
		// Startup cannot resume into registration/listen after teardown.
		await this.startResult?.catch(() => undefined)
		// Each actual drain is attempted. Output policy/sink/observer survive both.
		await attempt(() => {
			this.operatorCloseResult ??=
				this.operatorData?.close() ?? Promise.resolve()
			return this.operatorCloseResult
		})
		await attempt(async () => {
			await this.accessRoutes?.drain()
		})
		await attempt(() => {
			this.operatorObserver?.()
			this.operatorObserver = undefined
		})
		await attempt(() => {
			this.bandPlansObserver?.()
			this.bandPlansObserver = undefined
		})
		// The shutdown close (1001) goes out before the access controller disposes its leases, which
		// would otherwise close every leased socket with 1008 "Access expired".
		await attempt(() => {
			this.wsBroadcaster.closeAll()
		})
		await attempt(() => {
			this.accessController?.dispose()
		})
		await attempt(() => {
			if (this.telemetryInterval) {
				clearInterval(this.telemetryInterval)
				this.telemetryInterval = null
			}
		})
		await attempt(() => {
			this.sourceStatusPublisher.stop()
		})
		await attempt(() => {
			this.scannerWiring?.dispose()
			this.scannerWiring = null
			this.scannerLimiter = null
		})
		await attempt(() => {
			this.spectrumWiring?.dispose()
			this.spectrumWiring = null
		})
		await attempt(() => {
			this.aircraftWiring?.()
			this.aircraftWiring = null
		})
		await attempt(() => {
			this.vesselWiring?.()
			this.vesselWiring = null
		})
		await attempt(() => {
			this.meshWiring?.()
			this.meshWiring = null
		})
		await attempt(() => {
			this.aprsWiring?.()
			this.aprsWiring = null
		})
		await attempt(async () => {
			await this.app.close()
		})
		// After HTTP drain: reads never see a closed store while requests finish.
		await attempt(() => this.bandPlans?.close())
		if (failed) {
			this.log.error("Error stopping API server")
			throw new WaveKitError("API shutdown incomplete", "ACCESS_UNAVAILABLE")
		}
		this.log.info("API server stopped")
	}

	/**
	 * Returns the underlying Fastify instance.
	 * Useful for testing or advanced configuration.
	 */
	getApp(): FastifyInstance {
		return this.app
	}

	/**
	 * Returns the source manager instance.
	 * Used by route handlers.
	 */
	getSourceManager(): SourceManager {
		return this.sourceManager
	}

	/**
	 * Returns the decoder manager instance.
	 * Used by route handlers.
	 */
	getDecoderManager(): DecoderManager {
		return this.decoderManager
	}

	/**
	 * Returns the audio output instance.
	 * Used by route handlers.
	 */
	getAudioOutput(): AudioOutput {
		return this.audioOutput
	}

	/**
	 * Returns the WebSocket broadcaster instance.
	 * Used for external event broadcasting.
	 */
	getWebSocketBroadcaster(): WebSocketEventBroadcaster {
		return this.wsBroadcaster
	}

	/**
	 * Sets up event broadcasting from source manager and decoder manager to WebSocket clients.
	 * Wires up event handlers to broadcast events to subscribed clients.
	 *
	 * Requirements:
	 * - 10.3: Broadcast decoder output to subscribed clients
	 * - 10.4: Broadcast source events to subscribed clients
	 * - 20.4: Broadcast decoder health state changes
	 * - Telemetry: Broadcast fanout backpressure/drain events
	 */
	private setupEventBroadcasting(): void {
		// Decoder events (Requirement 10.3)
		this.decoderManager.on("decoder:output", (decoderId, output) => {
			this.wsBroadcaster.broadcastDecoderOutput(decoderId, output)
		})

		this.decoderManager.on("decoder:started", decoderId => {
			this.wsBroadcaster.broadcastDecoderStarted(decoderId)
		})

		this.decoderManager.on("decoder:stopped", decoderId => {
			this.wsBroadcaster.broadcastDecoderStopped(decoderId)
		})

		this.decoderManager.on("decoder:error", (decoderId, error) => {
			this.wsBroadcaster.broadcastDecoderError(decoderId, error.message)
		})

		// Decoder health events (Requirement 20.4)
		this.decoderManager.on("decoder:health", (decoderId, health) => {
			this.wsBroadcaster.broadcastDecoderHealth(decoderId, health)
		})

		// Full decoder status (same body as GET /api/decoders/:id) on every
		// lifecycle transition, so WS clients see lastError/restartCount without REST.
		const publishDecoderStatus = (decoderId: string): void => {
			const status = this.decoderManager.getStatus(decoderId)
			if (status)
				this.wsBroadcaster.broadcastDecoderStatus(
					toApiDecoderInfo(status, this.decoderRegistry),
				)
		}
		for (const event of [
			"decoder:started",
			"decoder:stopped",
			"decoder:error",
			"decoder:health",
			"decoder:restarting",
			"decoder:max-restarts",
			// after stop/exit cleanup (unwire), so the final status is not stale
			"decoder:status-changed",
		] as const)
			this.decoderManager.on(event, publishDecoderStatus)

		// Runtime decoders (scanner probes, spec § 6.5 / § 12.2)
		this.decoderManager.on("decoder:created", (decoderId: string) => {
			const status = this.decoderManager.getStatus(decoderId)
			if (!status) return
			this.wsBroadcaster.broadcastDecoderCreated({
				decoderId,
				decoder: toApiDecoderInfo(status, this.decoderRegistry),
			})
		})
		this.decoderManager.on("decoder:removed", (decoderId: string) => {
			this.wsBroadcaster.broadcastDecoderRemoved({
				decoderId,
				removedAt: new Date().toISOString(),
			})
		})

		if (this.scanner) this.setupScannerBroadcasting(this.scanner)
		// Spectrum frames, acks and snapshots bypass the scanner WsLimiter (Spectrum-profile amendment).
		if (this.spectrum)
			this.spectrumWiring = wireSpectrumBroadcasts(
				this.spectrum,
				this.wsBroadcaster,
			)

		// Source status with activity (same body as a GET /api/sources item)
		this.sourceStatusPublisher.start()

		// Source events (Requirement 10.4)
		this.sourceManager.on("connected", sourceId => {
			this.wsBroadcaster.broadcastSourceConnected(sourceId)
		})

		this.sourceManager.on("disconnected", (sourceId, error) => {
			this.wsBroadcaster.broadcastSourceDisconnected(sourceId, error?.message)
		})

		// Every permanent removal goes through SourceManager.disconnect(), which
		// emits "source-removed" once. reconnect() and shutdown do not.
		this.sourceManager.on("source-removed", (sourceId, removedAt) => {
			this.wsBroadcaster.broadcastSourceRemoved(sourceId, removedAt)
		})

		this.sourceManager.on("error", (sourceId, error) => {
			this.wsBroadcaster.broadcastSourceError(sourceId, error.message)
		})

		// Metrics events (Requirement 10.5)
		this.sourceManager.on("metrics", (sourceId, metrics) => {
			this.wsBroadcaster.broadcastMetrics(sourceId, metrics)
		})

		// Fanout telemetry events (edge-triggered)
		this.fanoutTelemetry.on("backpressure", (branchId, bufferedBytes) => {
			this.wsBroadcaster.broadcastFanoutBackpressure(branchId, bufferedBytes)
		})

		this.fanoutTelemetry.on("drain", (branchId, durationMs) => {
			this.wsBroadcaster.broadcastFanoutDrain(branchId, durationMs)
		})

		// Periodic fanout telemetry snapshot (every 1 second)
		this.telemetryInterval = setInterval(() => {
			const snapshot = this.fanoutTelemetry.getTelemetrySnapshot()
			this.wsBroadcaster.broadcastFanoutSnapshot(snapshot)
		}, 1000)

		// Resource monitoring events
		if (this.resourceAggregator) {
			this.resourceAggregator.on("snapshot", snapshot => {
				this.wsBroadcaster.broadcastResourceSnapshot(snapshot)
			})

			this.resourceAggregator.on("link-quality", reports => {
				this.wsBroadcaster.broadcastLinkQuality(reports)
			})

			this.resourceAggregator.on("alert", alert => {
				this.wsBroadcaster.broadcastResourceAlert(alert)
			})
		}

		// Tuner controller events
		if (this.tunerController) {
			wireTunerRatePolicyBroadcast(this.tunerController, this.wsBroadcaster)
			this.tunerController.on("state-changed", (sourceId, state) => {
				this.wsBroadcaster.broadcastTunerStateChanged(sourceId, state)
			})

			this.tunerController.on(
				"command-sent",
				(sourceId, command, value, origin) => {
					this.wsBroadcaster.broadcastTunerCommandSent(
						sourceId,
						command,
						value,
						origin,
					)
				},
			)

			this.tunerController.on("control-mode-changed", (sourceId, mode) => {
				this.wsBroadcaster.broadcastTunerControlModeChanged(sourceId, mode)
			})

			this.tunerController.on("error", (sourceId, error) => {
				this.wsBroadcaster.broadcastTunerError(sourceId, error.message)
			})
		}

		// Aircraft tracker events (ADS-B specific); updates ≤ 1 Hz per aircraft with trail deltas
		if (this.aircraftTracker) {
			const tracker = this.aircraftTracker
			const publisher = new AircraftUpdatePublisher({
				publishNew: aircraft =>
					this.wsBroadcaster.broadcastAircraftNew(aircraft),
				publishUpdate: data => this.wsBroadcaster.broadcastAircraftUpdate(data),
				publishLost: (icao, aircraft) =>
					this.wsBroadcaster.broadcastAircraftLost(icao, aircraft),
			})
			const onNew = (aircraft: AircraftState) => publisher.onNew(aircraft)
			const onUpdate = (aircraft: AircraftState) => publisher.onUpdate(aircraft)
			const onLost = (icao: string, aircraft: AircraftState) =>
				publisher.onLost(icao, aircraft)
			const onStats = (stats: AircraftTrackerStats) =>
				this.wsBroadcaster.broadcastAircraftStats(stats)
			tracker.on("aircraft:new", onNew)
			tracker.on("aircraft:update", onUpdate)
			tracker.on("aircraft:lost", onLost)
			tracker.on("stats:update", onStats)
			this.aircraftWiring = () => {
				publisher.stop()
				tracker.off("aircraft:new", onNew)
				tracker.off("aircraft:update", onUpdate)
				tracker.off("aircraft:lost", onLost)
				tracker.off("stats:update", onStats)
			}
		}

		// AIS vessel tracker events (WG1 req 6.4); updates through the 2 s throttle (WG2 req 9.4)
		if (this.vesselTracker) {
			const tracker = this.vesselTracker
			const throttle = new EntityUpdateThrottle<VesselState>({
				windowMs: ENTITY_UPDATE_WINDOW_MS,
				identity: vesselIdentity,
				emit: (_key, vessel) => {
					this.wsBroadcaster.broadcastVesselUpdate(vessel)
				},
			})
			const onNew = (vessel: VesselState) => {
				this.wsBroadcaster.broadcastVesselNew(vessel)
			}
			const onUpdate = (vessel: VesselState) => {
				throttle.offer(vessel.mmsi, vessel)
			}
			// A pending update must not follow the lost message.
			const onLost = (mmsi: string, vessel: VesselState) => {
				throttle.clear(mmsi)
				this.wsBroadcaster.broadcastVesselLost(mmsi, vessel)
			}
			const onStats = (stats: VesselTrackerStats) => {
				this.wsBroadcaster.broadcastVesselStats(stats)
			}
			tracker.on("vessel:new", onNew)
			tracker.on("vessel:update", onUpdate)
			tracker.on("vessel:lost", onLost)
			tracker.on("stats:update", onStats)
			this.vesselWiring = () => {
				throttle.stop()
				tracker.off("vessel:new", onNew)
				tracker.off("vessel:update", onUpdate)
				tracker.off("vessel:lost", onLost)
				tracker.off("stats:update", onStats)
			}
		}

		// APRS tracker events (WG2 req 4.2, 4.3); updates through the 2 s throttle (req 9.4)
		if (this.aprsTracker) {
			const tracker = this.aprsTracker
			const throttle = new EntityUpdateThrottle<AprsStation>({
				windowMs: ENTITY_UPDATE_WINDOW_MS,
				identity: aprsIdentity,
				emit: (_key, station) => {
					this.wsBroadcaster.broadcastAprsUpdate(station)
				},
			})
			const onNew = (station: AprsStation) => {
				this.wsBroadcaster.broadcastAprsNew(station)
			}
			const onUpdate = (station: AprsStation) => {
				throttle.offer(station.key, station)
			}
			const onLost = (key: string, station: AprsStation) => {
				throttle.clear(key)
				this.wsBroadcaster.broadcastAprsLost(key, station)
			}
			const onStats = (stats: AprsTrackerStats) => {
				this.wsBroadcaster.broadcastAprsStats(stats)
			}
			tracker.on("aprs:new", onNew)
			tracker.on("aprs:update", onUpdate)
			tracker.on("aprs:lost", onLost)
			tracker.on("stats:update", onStats)
			this.aprsWiring = () => {
				throttle.stop()
				tracker.off("aprs:new", onNew)
				tracker.off("aprs:update", onUpdate)
				tracker.off("aprs:lost", onLost)
				tracker.off("stats:update", onStats)
			}
		}

		// Meshtastic node tracker events (WG2 req 6.2, 6.3); updates through the 2 s throttle (req 9.4)
		if (this.meshTracker) {
			const tracker = this.meshTracker
			const throttle = new EntityUpdateThrottle<MeshNode>({
				windowMs: ENTITY_UPDATE_WINDOW_MS,
				identity: meshIdentity,
				emit: (_key, node) => {
					this.wsBroadcaster.broadcastMeshUpdate(node)
				},
			})
			const onNew = (node: MeshNode) => {
				this.wsBroadcaster.broadcastMeshNew(node)
			}
			const onUpdate = (node: MeshNode) => {
				throttle.offer(node.key, node)
			}
			const onLost = (nodeId: string, node: MeshNode) => {
				throttle.clear(node.key)
				this.wsBroadcaster.broadcastMeshLost(nodeId, node)
			}
			const onStats = (stats: MeshTrackerStats) => {
				this.wsBroadcaster.broadcastMeshStats(stats)
			}
			tracker.on("mesh:new", onNew)
			tracker.on("mesh:update", onUpdate)
			tracker.on("mesh:lost", onLost)
			tracker.on("stats:update", onStats)
			this.meshWiring = () => {
				throttle.stop()
				tracker.off("mesh:new", onNew)
				tracker.off("mesh:update", onUpdate)
				tracker.off("mesh:lost", onLost)
				tracker.off("stats:update", onStats)
			}
		}

		this.log.debug("Event broadcasting handlers registered")
	}

	/** Scanner channel (spec § 12.2): rate-limited `scanner`. */
	private setupScannerBroadcasting(scanner: ScannerService): void {
		const wiring = wireScannerBroadcasts(scanner, this.wsBroadcaster)
		this.scannerLimiter = wiring.limiter
		this.scannerWiring = wiring
	}

	/**
	 * Registers all Fastify plugins.
	 */
	private async registerPlugins(): Promise<void> {
		const mountRouteIndex = installRouteIndex(this.app)
		// CORS support for browser clients
		if (!this.access)
			await this.app.register(fastifyCors, {
				// Only the root policy sets Allow-Origin. Keep preflight and exposure here.
				origin: [],
				methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
				allowedHeaders: ["Content-Type", "Authorization"],
				// Browsers on another origin read a 429's retry hint and a discovery DELETE's
				// store revision (band inspection UX req 3.3) only when exposed.
				exposedHeaders: [...EXPOSED_HEADERS],
				credentials: true,
			})

		this.log.debug("CORS plugin registered")

		// WebSocket support for real-time events
		await this.app.register(fastifyWebsocket, {
			options: {
				maxPayload: 1048576, // 1MB max message size
			},
		})

		this.log.debug("WebSocket plugin registered")

		// Swagger/OpenAPI documentation
		await this.app.register(fastifySwagger, {
			transformObject: ((document: Parameters<SwaggerTransformObject>[0]) =>
				toOpenApi31Forms(
					"openapiObject" in document
						? document.openapiObject
						: document.swaggerObject,
				)) satisfies SwaggerTransformObject,
			openapi: {
				// The route schemas use JSON Schema 2020-12 forms (numeric exclusiveMinimum,
				// type "null"), which only 3.1 accepts; transformObject converts the rest.
				openapi: "3.1.0",
				info: {
					title: "WaveKit API",
					description: "SDR stream processing framework REST API",
					version: "1.0.0",
				},
				// No `servers`: paths are relative to the origin that served this document. The
				// bind address is not one a client can reach (0.0.0.0, or a port behind a proxy).
				...(this.access
					? {
							components: {
								securitySchemes: {
									machineToken: { type: "http", scheme: "bearer" },
								},
							},
							security: [{ machineToken: [] }],
						}
					: {}),
				tags: [
					{ name: "system", description: "API discovery" },
					{ name: "health", description: "Health check endpoints" },
					{
						name: "access",
						description: "Browser pairing, sessions and devices",
					},
					{ name: "recordings", description: "Recording inventory" },
					{
						name: "transmissions",
						description: "One transmission by id or artefact alias",
					},
					{ name: "sources", description: "SDR source management" },
					{ name: "decoders", description: "Decoder management" },
					{ name: "aircraft", description: "Aircraft tracking endpoints" },
					{ name: "vessels", description: "AIS vessel tracking endpoints" },
					{ name: "mesh", description: "Meshtastic node tracking endpoints" },
					{
						name: "aprs",
						description: "APRS station, object and item tracking",
					},
					{ name: "live-audio", description: "Live demodulation endpoints" },
					{ name: "tuner", description: "RTL-TCP tuner control endpoints" },
					{ name: "tuner-relay", description: "RTL-TCP tuner relay endpoints" },
					{ name: "resources", description: "Resource monitoring endpoints" },
					{
						name: "scanner",
						description: "Signal discovery scanner endpoints",
					},
				],
			},
		})

		// After swagger: its onRoute hook documents only the routes added once it loaded.
		mountRouteIndex()

		this.log.debug("Swagger plugin registered")

		// Swagger UI for interactive documentation
		await this.app.register(fastifySwaggerUi, {
			routePrefix: OPENAPI_UI_PATH,
			uiConfig: {
				docExpansion: "list",
				deepLinking: true,
			},
		})

		this.log.debug("Swagger UI plugin registered")
	}

	/**
	 * Registers the centralized error handler.
	 * Converts errors to consistent JSON responses with correlation IDs.
	 *
	 * Requirements:
	 * - 6.3: Include correlation IDs in logs for request tracing
	 */
	private registerErrorHandler(): void {
		// Handle 404 Not Found
		this.app.setNotFoundHandler((request, reply) => {
			const correlationId = (request as unknown as { correlationId?: string })
				.correlationId

			this.log.debug(
				{
					method: request.method,
					route: request.routeOptions.url ?? "unmatched",
					correlationId,
				},
				"Route not found",
			)

			return reply.status(404).send({
				error: "NotFound",
				code: "NOT_FOUND",
				message: this.access
					? "Route not found"
					: `Route ${request.method} ${request.url} not found`,
				correlationId,
			})
		})

		this.app.setErrorHandler((error: FastifyError, request, reply) => {
			const correlationId = (request as unknown as { correlationId?: string })
				.correlationId

			// Log the error with correlation ID
			this.log.error(
				{
					code: error instanceof WaveKitError ? error.code : "REQUEST_ERROR",
					method: request.method,
					route: request.routeOptions.url ?? "unmatched",
					statusCode: error.statusCode ?? 500,
					correlationId,
				},
				"Request error",
			)

			// Handle WaveKit-specific errors. Activity query errors carry their
			// own status (409/410/429/500/503); other WaveKit errors stay 400.
			if (error instanceof WaveKitError) {
				const status =
					error instanceof ActivityQueryError ? error.statusCode : 400
				const reason =
					error instanceof ActivityQueryError ? error.reason : undefined
				applyRetryAfter(reply, error)
				return reply.status(status).send({
					error: error.name,
					code: error.code,
					message: this.access ? "Request failed" : error.message,
					...(reason !== undefined ? { reason } : {}),
					correlationId,
				})
			}

			// Schema validation and body parse failures name the expected fields from the
			// route schema (static text, safe with access configured). Ajv's raw errors and the
			// parser's message are not sent: they can carry a client key or quote the body.
			if (error.validation || isBodyParseError(error)) {
				return reply.status(400).send({
					...fastifyValidationBody(error, request),
					correlationId,
				})
			}

			// Handle not found errors
			if (error.statusCode === 404) {
				return reply.status(404).send({
					error: "NotFound",
					code: "NOT_FOUND",
					message: "Resource not found",
					correlationId,
				})
			}

			// Handle other HTTP errors
			if (
				error.statusCode &&
				error.statusCode >= 400 &&
				error.statusCode < 500
			) {
				return reply.status(error.statusCode).send({
					error: error.name || "ClientError",
					code: error.code || "CLIENT_ERROR",
					message: this.access ? "Request failed" : error.message,
					correlationId,
				})
			}

			// Default to 500 for unknown errors
			return reply.status(500).send({
				error: "InternalServerError",
				code: "INTERNAL_ERROR",
				message:
					this.access || process.env["NODE_ENV"] === "production"
						? "An internal error occurred"
						: error.message,
				correlationId,
			})
		})

		this.log.debug("Error handler registered")
	}

	/**
	 * Registers request logging hook.
	 * Logs incoming requests and response times with correlation IDs.
	 *
	 * Requirements:
	 * - 6.1: Output structured JSON logs
	 * - 6.3: Include correlation IDs in logs for request tracing
	 */
	private registerRequestLogging(): void {
		// Generate or extract correlation ID for each request
		this.app.addHook("onRequest", async (request, reply) => {
			// Use client-provided correlation ID or generate a new one
			const clientCorrelationId = request.headers[CORRELATION_ID_HEADER]
			const correlationId =
				typeof clientCorrelationId === "string" &&
				/^[A-Za-z0-9_-]{1,64}$/.test(clientCorrelationId)
					? clientCorrelationId
					: generateCorrelationId()

			// Store correlation ID on request for later use
			;(request as unknown as { correlationId: string }).correlationId =
				correlationId

			// Add correlation ID to response headers for client tracking
			void reply.header(CORRELATION_ID_HEADER, correlationId)

			// Create a request-scoped logger with correlation ID
			const requestLogger = createScopedLogger(
				this.log,
				"Request",
				correlationId,
			)
			;(request as unknown as { log: Logger }).log = requestLogger

			// Skip logging for health checks and docs to reduce noise
			if (request.url === "/health" || request.url.startsWith("/docs")) {
				return
			}

			requestLogger.debug(
				{
					method: request.method,
					route: request.routeOptions.url ?? "unmatched",
					remoteAddress: request.ip,
				},
				"Incoming request",
			)
		})

		this.app.addHook("onResponse", async (request, reply) => {
			// Skip logging for health checks and docs
			if (request.url === "/health" || request.url.startsWith("/docs")) {
				return
			}

			// Get the correlation ID from the request
			const correlationId = (request as unknown as { correlationId?: string })
				.correlationId

			this.log.info(
				{
					method: request.method,
					route: request.routeOptions.url ?? "unmatched",
					statusCode: reply.statusCode,
					responseTime: reply.elapsedTime,
					correlationId,
				},
				"Request completed",
			)
		})

		this.log.debug("Request logging hooks registered")
	}

	/**
	 * Registers all API routes.
	 * Routes are implemented in separate files and registered here.
	 */
	private async registerRoutes(): Promise<void> {
		// One diagnostics sample shared by GET /api/diagnostics and the load on GET /api/status.
		const diagnosticsSampler = createDiagnosticsSampler({
			...this.diagnostics,
			containerCpuCores: () => {
				const percent =
					this.resourceAggregator?.getContainerResources().cpuUsagePercent
				return typeof percent === "number" ? percent / 100 : null
			},
		})
		// One refusal streak shared by GET /api/status and the recorder decisions route.
		// Optional read: source-manager test doubles predate the tuning tracker.
		const unproven = (
			this.sourceManager as Partial<Pick<SourceManager, "tuningUnproven">>
		).tuningUnproven
		const recorderStreak = new RecorderStreakTracker({
			tuningUnproven: unproven
				? sourceId => unproven.view(sourceId) !== null
				: undefined,
		})
		const scanner = this.scanner
		const recorderSource = scanner
			? {
					recorder: () => scanner.recorderStatus(),
					frequencyOf: (id: string) =>
						scanner.getDiscovery(id)?.frequencyHz ?? null,
				}
			: undefined

		// Static value lists under root admission, like GET /api
		await this.app.register(enumRoutes)
		// PATCH mounts with the service and, while STATION_WRITE_REQUIRES_ACCESS, only with
		// the access controller (protected mode), like the band-plan mutations.
		if (this.station)
			await this.app.register(stationRoutes, {
				station: this.station,
				...(this.stationService ? { service: this.stationService } : {}),
				...(this.accessController
					? {
							authorizeMutation: request =>
								this.accessController!.authorizeMetadataMutation(request),
						}
					: {}),
			})
		// Absolute path plugin, mounted without a prefix like the station route
		if (this.stationEstimate !== undefined)
			await this.app.register(stationEstimateRoutes, {
				estimate: this.stationEstimate,
			})
		// GET /api/storage under root admission, like the other read routes
		if (this.storageReport !== undefined)
			await this.app.register(storageRoutes, { report: this.storageReport })
		// These child plugins inherit normal root admission in both access modes.
		// Providers are borrowed; the composing runtime owns receiver disposal.
		if (this.regionalRegistry !== undefined)
			await this.app.register(regionalRoutes, {
				registry: this.regionalRegistry,
			})
		// Reads in both access modes; mutation routes only with the access controller.
		if (this.bandPlans)
			await this.app.register(bandPlanRoutes, {
				service: this.bandPlans,
				...(this.accessController
					? {
							authorizeMutation: request =>
								this.accessController!.authorizeMetadataMutation(request),
						}
					: {}),
			})
		// WG6 req 7: the redacted config export reveals the whole topology; it mounts only in
		// protected mode (operator-grade re-check per request) while CONFIG_EXPORT_REQUIRES_ACCESS.
		if (this.accessController || !CONFIG_EXPORT_REQUIRES_ACCESS)
			await this.app.register(configExportRoutes, {
				...(this.getConfig ? { getConfig: this.getConfig } : {}),
				...(this.accessController
					? {
							authorize: request =>
								this.accessController!.authorizeMetadataMutation(request),
						}
					: {}),
				version: APP_VERSION,
				secretOptionKeys: type =>
					(decoderOptionDescriptors(type) ?? [])
						.filter(d => d.secret)
						.map(d => d.key),
			})
		await this.app.register(receiverCapabilitiesRoutes, {
			provider: this.receiverCapabilitiesProvider,
		})
		if (this.access)
			this.accessRoutes = registerAccessRoutes(this.app, this.access.services)

		if (this.publicBootstrapConfigured && this.access && this.accessController)
			await this.app.register(accessBootstrapRoutes, {
				policy: this.access.api.policy,
				controller: this.accessController,
				provideBootstrap: () =>
					this.mounted &&
					!this.stopping &&
					!this.accessController?.admissionStopped
						? this.getAccessBootstrap()
						: null,
			})

		// Register health and status routes (Requirement 9.1, 9.2)
		await this.app.register(healthRoutes, {
			sourceManager: this.sourceManager,
			decoderManager: this.decoderManager,
			audioOutput: this.audioOutput,
			audioConfig: this.audioConfig,
			tunerRelay: this.tunerRelay,
			accessAuthorityLost: this.access
				? () => this.access?.api.policy.credentialAuthorityLost === true
				: undefined,
			recorderStreak: recorderSource
				? () => recorderStreak.read(recorderSource.recorder(), Date.now())
				: undefined,
			diagnostics: () => diagnosticsSampler.read(),
			scannerJobSources: scanner
				? () => liveScannerJobSources(scanner.jobRows())
				: undefined,
		})

		// Register source routes (Requirement 9.3, 9.4, 9.5)
		await this.app.register(sourceRoutes, {
			sourceManager: this.sourceManager,
			fanoutManager: this.fanoutTelemetry,
			sdrHostStatuses: () =>
				this.resourceAggregator?.getSdrHostStatuses() ?? [],
		})

		if (this.accessController && this.iqSnapshotFanoutFor)
			await this.app.register(iqSnapshotRoutes, {
				sourceManager: this.sourceManager,
				fanoutFor: this.iqSnapshotFanoutFor,
				access: this.accessController,
			})
		// Named captures in <stateDir>/iq-captures, behind the snapshot's access
		if (
			this.accessController &&
			this.iqSnapshotFanoutFor &&
			this.getConfig &&
			IQ_CAPTURES_REQUIRES_ACCESS
		)
			await this.app.register(iqCaptureRoutes, {
				dir: resolve(this.getConfig().stateDir, IQ_CAPTURES_DIR),
				sourceManager: this.sourceManager,
				fanoutFor: this.iqSnapshotFanoutFor,
				tunerState: id => this.tunerController?.getState(id),
				access: this.accessController,
			})

		// Register decoder routes (Requirement 9.6, 9.7, 9.8, 9.9)
		await this.app.register(decoderSummaryRoutes, {
			decoderManager: this.decoderManager,
			sourceManager: this.sourceManager,
		})
		await this.app.register(decoderRoutes, {
			efficiencyBudget: this.decoderManager.efficiencyBudget?.(),
			decoderManager: this.decoderManager,
			decoderRegistry: this.decoderRegistry,
			...(this.decoderSettings &&
			this.accessController &&
			DECODER_SETTINGS_REQUIRES_ACCESS
				? {
						settings: this.decoderSettings,
						authorizeSettings: request =>
							this.accessController!.authorizeMetadataMutation(request),
					}
				: {}),
		})
		// WG8 req 4: protected only; the download takes a lease like the scanner download
		if (
			this.recordingInventory &&
			this.accessController &&
			RECORDINGS_REQUIRES_ACCESS
		)
			await this.app.register(recordingRoutes, {
				inventory: this.recordingInventory,
				bandPlan: () => this.bandPlans?.resolved(),
				savedFrequencies: () => {
					try {
						return this.operatorData?.snapshot().savedFrequencies ?? []
					} catch {
						// Operator data can be unavailable independently of recordings.
						return []
					}
				},
				authorize: request =>
					this.accessController!.authorizeMetadataMutation(request),
				access: this.accessController,
				// WG9 req 2.1: Keep, unkeep and delete behind the same mutation admission
				...(this.recordingKeeps && RECORDING_KEEPS_REQUIRES_ACCESS
					? {
							keeps: this.recordingKeeps,
							authorizeMutation: request =>
								this.accessController!.authorizeMetadataMutation(request),
						}
					: {}),
			})
		// Band overrides (band defaults spec §5.2)
		await this.app.register(decoderBandRoutes, {
			decoderManager: this.decoderManager,
		})

		// Register telemetry routes (Fanout backpressure monitoring)
		await this.app.register(telemetryRoutes, {
			fanoutManager: this.fanoutTelemetry,
		})

		if (this.tunerRelay) {
			await this.app.register(tunerRelayRoutes, {
				tunerRelay: this.tunerRelay,
			})
		}

		if (this.tunerController) {
			await this.app.register(tunerRoutes, {
				tunerController: this.tunerController,
				sourceManager: this.sourceManager,
				bandGain: this.tunerController.bandGainSettings(),
				...(this.scanner
					? {
							scannerLeaseHolder: (sourceId: string) =>
								this.scanner?.tunerLeaseJob(sourceId) ?? null,
						}
					: {}),
				receiverStatus: (sourceId: string) =>
					this.resourceAggregator
						?.getSdrHostStatuses()
						.find(host => host.sourceId === sourceId),
				...(this.accessController
					? {
							principalKind: request =>
								this.accessController?.principalOf(request)?.kind,
						}
					: {}),
			})
		}

		// WG9 5.3 / 5.5: with access configured the live-audio PATCH 400 redacts like the
		// global error handler; in legacy mode only, the localhost fallback stream URLs
		// follow the request's Host per response.
		if (this.liveDemod) {
			await this.app.register(liveAudioRoutes, {
				liveDemod: this.liveDemod,
				...(this.access === undefined
					? { legacyAudioHost: true }
					: { redactErrors: true }),
			})
		}

		if (this.digitalVoice) {
			await this.app.register(digitalVoiceRoutes, {
				digitalVoice: this.digitalVoice,
				...(this.access === undefined ? { legacyAudioHost: true } : {}),
			})
		}

		// Register resource monitoring routes
		if (this.resourceAggregator) {
			await this.app.register(resourceRoutes, {
				resourceAggregator: this.resourceAggregator,
			})
		}

		// Register aircraft tracking routes (ADS-B specific)
		if (this.aircraftTracker) {
			await this.app.register(aircraftRoutes, {
				tracker: this.aircraftTracker,
				...(this.aircraftInfo ? { info: this.aircraftInfo } : {}),
				...(this.accessController
					? {
							authorizeMutation: request =>
								this.accessController!.authorizeMetadataMutation(request),
						}
					: {}),
			})
		}

		if (this.aircraftIdentity) {
			await this.app.register(aircraftIdentityRoutes, {
				identity: this.aircraftIdentity,
			})
		}

		// AIS vessel current-state routes (WG1 req 6.1-6.3)
		if (this.vesselTracker) {
			await this.app.register(vesselRoutes, {
				tracker: this.vesselTracker,
			})
		}

		// APRS current-state routes (WG2 req 4.1)
		if (this.aprsTracker) {
			await this.app.register(aprsRoutes, {
				tracker: this.aprsTracker,
			})
		}

		// Meshtastic node current-state routes (WG2 req 6.1)
		if (this.meshTracker) {
			await this.app.register(meshRoutes, {
				tracker: this.meshTracker,
			})
		}

		// ADS-B and AIS coverage per bearing (WG3 req 7)
		if (this.coverage) {
			await this.app.register(coverageRoutes, { coverage: this.coverage })
		}

		// Signal discovery scanner (spec § 12.1)
		if (this.scanner) {
			await this.app.register(scannerRoutes, {
				scanner: this.scanner,
				...(this.accessController ? { access: this.accessController } : {}),
				...(this.access === undefined ? { legacyAudioHost: true } : {}),
			})
		}
		if (scanner && recorderSource) {
			// Why nothing is recorded, and what is at a frequency: compositions of scanner data.
			await this.app.register(recorderDecisionsRoutes, {
				source: recorderSource,
				tracker: recorderStreak,
			})
			await this.app.register(identifyAtRoutes, {
				source: {
					listDiscoveries: filter => scanner.listDiscoveriesPaced(filter),
				},
			})
		}
		if (this.spectrum) {
			await this.app.register(spectrumRoutes, { spectrum: this.spectrum })
		}

		if (
			(this.operatorMountIntent || this.stateReadOnly) &&
			this.accessController
		)
			await this.app.register(operatorDataRoutes, {
				operatorData: this.operatorData,
				authorizeMetadataMutation: request =>
					this.accessController!.authorizeMetadataMutation(request),
			})

		const activityRuntime = this.activityRuntime
		await this.app.register(activityRoutes, {
			service: this.activityService,
			enabled: this.activityReady,
			...(activityRuntime
				? { discloseErrors: activityRuntime.discloseErrors }
				: {}),
			...(this.accessController
				? {
						access: {
							principalId: request =>
								this.accessController?.principalOf(request)?.id,
						},
					}
				: {}),
			...(this.activityUnavailable
				? { unavailable: this.activityUnavailable }
				: {}),
			...(this.activityReady && activityRuntime
				? { stats: () => activityRuntime.stats() }
				: {}),
		})

		// One transmission by id or alias: read only; behind the recordings admission when access
		// is on; audio only where the recordings routes mount, Activity only while it is ready.
		if (this.transmissions) {
			const recordingsMounted =
				this.recordingInventory !== undefined &&
				this.accessController !== undefined &&
				RECORDINGS_REQUIRES_ACCESS
			await this.app.register(transmissionRoutes, {
				transmissions: this.transmissions,
				...(this.activityReady ? { activity: this.activityService } : {}),
				activityClientKey: request =>
					activityClientKey(
						request,
						this.accessController
							? {
									principalId: r => this.accessController?.principalOf(r)?.id,
								}
							: undefined,
					),
				...(recordingsMounted && this.recordingInventory
					? { inventory: this.recordingInventory }
					: {}),
				...(this.accessController
					? {
							authorize: request =>
								this.accessController!.authorizeMetadataMutation(request),
						}
					: {}),
			})
		}

		// One compact read for agents, under root admission like the routes it summarizes
		await this.app.register(agentStatusRoutes, {
			decoderManager: this.decoderManager,
			sourceManager: this.sourceManager,
			sdrHostStatuses: () =>
				this.resourceAggregator?.getSdrHostStatuses() ?? [],
			tunerController: this.tunerController,
			liveDemod: this.liveDemod,
			scanner: this.scanner,
			activity: {
				enabled: this.activityReady,
				unavailable: this.activityUnavailable !== undefined,
				...(this.activityReady && activityRuntime
					? { stats: () => activityRuntime.stats() }
					: {}),
			},
		})

		await this.app.register(diagnosticsRoutes, { sampler: diagnosticsSampler })

		// Register WebSocket route (Requirement 10.1, 10.2, 10.3, 10.4, 10.5)
		this.wsBroadcaster.registerRoute(this.app, this.accessController)

		this.log.debug("Routes registered")
	}
}

export function wireTunerRatePolicyBroadcast(
	tuner: Pick<TunerController, "on">,
	broadcaster: Pick<WebSocketEventBroadcaster, "broadcast">,
): void {
	tuner.on("rate-policy", data => {
		broadcaster.broadcast("tuner", { type: "tuner:rate-policy", data })
	})
}
