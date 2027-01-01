/**
 * The web app's data layer: one ApiClient, one EventsClient and the domain stores wired to
 * them. createDataLayer() is the only place that builds them; nothing here is global.
 */
import type { AccessDeviceKind, AccessSessionDto } from "@wavekit/api-types"

import type { AccessState, ApiClientOptions, FetchLike } from "./api-client.ts"
import { ApiClient, errorMessage, isApiError } from "./api-client.ts"
import type { ConnectionState, SocketFactory } from "./events-client.ts"
import { EventsClient, backoffDelay } from "./events-client.ts"
import type { WorkerLike } from "./events-relay.ts"
import { workerSocketFactory } from "./events-relay.ts"
import type { Fleets } from "./fleets.ts"
import { createFleets } from "./fleets.ts"
import { BandplanStore } from "./bandplan-store.ts"
import { BandplanStackStore } from "./bandplan-stack-store.ts"
import { CoverageStore } from "./coverage-store.ts"
import { TrailHistoryStore } from "./trail-history-store.ts"
import { DecoderSettingsStore } from "./decoder-settings-store.ts"
import { AccessDevicesStore } from "./access-devices-store.ts"
import { IdentifyStore } from "./identify-store.ts"
import { NearDiscoveryStore } from "./near-discovery-store.ts"
import { LiveAudioStore } from "./live-audio-store.ts"
import { DigitalVoiceStore } from "./digital-voice-store.ts"
import { recordingReadiness } from "./recording-readiness.ts"
import { PreferencesStore } from "./preferences-store.ts"
import { ReceiverStore } from "./receiver-store.ts"
import { RecordingChannelsStore } from "./recording-channels-store.ts"
import { RecordingsStore } from "./recordings-store.ts"
import { SavedFrequenciesStore } from "./saved-frequencies-store.ts"
import { ScanPresetsStore } from "./scan-presets-store.ts"
import { ScannerStore } from "./scanner-store.ts"
import { SourcesStore } from "./sources-store.ts"
import { StationStore } from "./station-store.ts"
import { Store } from "./store.ts"
import { SpectrumLimitsStore } from "./spectrum-limits-store.ts"
import { SystemStore } from "./system-store.ts"
import { TunerStore } from "./tuner-store.ts"

export interface AccessStoreState {
	access: AccessState | null
	error: string | null
	/**
	 * The core's own code when it answered the bootstrap with a refusal (HOST_FORBIDDEN: it does
	 * not accept the page's address); null or absent for anything else, a network error included.
	 */
	code?: string | null
	/** This browser's session on a protected core (null: not paired, or a legacy core). */
	session: AccessSessionDto | null
	/**
	 * This browser was paired and its session ended without a sign-out here: it expired, or was
	 * signed out from another device. The pairing page then says "Pair this browser again".
	 */
	sessionExpired?: boolean
}

/** Half the time left, at least a minute, within what setTimeout can hold. */
export function refreshDelayMs(expiresAt: number, now: number): number {
	return Math.min(Math.max((expiresAt - now) / 2, 60_000), 2 ** 31 - 1)
}

/** A browser session's lifetime: the core's default and largest `ttlMs` (src/access/schema.ts, 30 days). */
export const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000
/**
 * Launch and focus refresh the session once less than this is left: the lifetime less one day, so 29 days.
 * The timer also asks halfway through the remaining lifetime while the page stays open.
 */
export const SESSION_REFRESH_BELOW_MS =
	SESSION_LIFETIME_MS - 24 * 60 * 60 * 1000
/**
 * At most one launch or focus refresh per hour: with a core configured for a shorter lifetime (every
 * session then has less than 29 days left) or a refresh that fails, focus would otherwise ask on every
 * window switch. 24 asks a day at worst, one a day in the usual case.
 */
export const SESSION_REFRESH_MIN_GAP_MS = 60 * 60 * 1000

/**
 * Whether launch or focus should refresh a session expiring at `expiresAt`: less than 29 days left, not yet
 * expired (the core refuses an expired one), and no such refresh asked in the last hour (`lastAt`).
 */
export function shouldRefreshSession(
	expiresAt: number,
	now: number,
	lastAt: number | null,
): boolean {
	const left = expiresAt - now
	if (left <= 0 || left >= SESSION_REFRESH_BELOW_MS) return false
	return lastAt === null || now - lastAt >= SESSION_REFRESH_MIN_GAP_MS
}

/** Where this browser remembers it was paired (the session's expiry only; never the CSRF token). */
export const PAIRED_KEY = "wavekit.access.paired"

/** The first wait before start() asks an unanswering core again (ms); it doubles up to START_RETRY_MAX_MS. */
export const START_RETRY_BASE_MS = 1000
/** The longest wait between two such asks (ms): the event socket's own reconnect cap. */
export const START_RETRY_MAX_MS = 10_000

export interface DataLayer {
	api: ApiClient
	events: EventsClient
	/** Legacy or protected core (from the bootstrap), null before start(). */
	access: Store<AccessStoreState>
	connection: Store<ConnectionState>
	sources: SourcesStore
	tuner: TunerStore
	/** Receiver settings: capabilities, relay status and per-control writes. */
	receiver: ReceiverStore
	liveAudio: LiveAudioStore
	/** Decoded digital voice streams (dsd-fme) and their calls. */
	digitalVoice: DigitalVoiceStore
	bandplan: BandplanStore
	/** Settings › Band plans: the stack, packs and writes. */
	bandplanStack: BandplanStackStore
	scanPresets: ScanPresetsStore
	identify: IdentifyStore
	/** The nearest proven discovery at the tuned frequency (WG12 nearHz); follows what the tuned card shows. */
	nearDiscovery: NearDiscoveryStore
	/** Saved frequencies (core operator data; protected mode only). */
	savedFrequencies: SavedFrequenciesStore
	/** Scanner status, jobs (sweep, passive, progress) and band plans; discoveries load on first refreshDiscoveries(). */
	scanner: ScannerStore
	/** Station identity with provenance; writes when `writable` (protected core). */
	station: StationStore
	/** Decoder types and option descriptors (loaded at start); settings views load per decoder. */
	decoderSettings: DecoderSettingsStore
	/** Version, uptime and storage report; loads on first load() (the Settings drawer). */
	system: SystemStore
	/** The core's spectrum limits (most bins a client may ask for); loaded at start. */
	spectrumLimits: SpectrumLimitsStore
	/** Recording inventory, Keep and delete (protected core); loads on first refresh() (the Recordings drawer). */
	recordings: RecordingsStore
	/** The recordings by frequency, one line per channel; read while the Frequencies pane is open. */
	recordingChannels: RecordingChannelsStore
	/** Operator preferences, derived from the saved-frequencies operator-data read. */
	preferences: PreferencesStore
	/** Aircraft, vessels, APRS and mesh current state; each attaches on demand (the Map view). */
	fleets: Fleets
	/** ADS-B and AIS coverage per bearing; attaches on demand. */
	coverage: CoverageStore
	/** Stored position history for the Map's trails; attaches on demand. */
	trailHistory: TrailHistoryStore
	/**
	 * Detects the access mode, reads this browser's session, opens /ws and loads every store. Never
	 * rejects. When the core does not answer the access question (down, restarting, or refusing the
	 * page's address) it asks again with a growing wait (up to START_RETRY_MAX_MS) and loads the
	 * stores once it answers, so a page opened during a core restart does not stay empty.
	 */
	start(load?: () => Promise<void>): Promise<void>
	/** Redeems a one-time code and reloads the page. Rejects with an ApiError. */
	pair(input: {
		code: string
		name?: string
		kind?: AccessDeviceKind
	}): Promise<void>
	/** Ends this browser's session. */
	logout(): Promise<void>
	/** Settings › Devices: the remembered devices (a browser session only); loads on first load(). */
	devices: AccessDevicesStore
	/** Signs out every remembered device, this browser too. */
	revokeAllDevices(): Promise<void>
	dispose(): void
}

export interface DataLayerOptions {
	/** Close local audio before clearing access. True if the browser was handed a download. */
	onSessionEnd?: () => boolean
	/** Leave this document once, after a confirmed change of session. */
	reload?: (paired: boolean) => void
	baseUrl?: string
	wsUrl?: string
	fetch?: FetchLike
	createSocket?: SocketFactory
	/** The clock for session refresh decisions (tests); Date.now by default. */
	now?: () => number
	/** Where "this browser was paired" is remembered; localStorage by default, null for none. */
	storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null
	/** Fires `focus` when the app comes back to the front; the window by default. */
	focusTarget?: Pick<
		EventTarget,
		"addEventListener" | "removeEventListener"
	> | null
	/** Fires `visibilitychange` when the tab is shown or hidden; the document by default. */
	visibilityTarget?: VisibilityTarget | null
}

/** What `visibilitychange` comes from: the document, or a fake in tests. */
type VisibilityTarget = Pick<
	EventTarget,
	"addEventListener" | "removeEventListener"
> & { readonly visibilityState: string }

/** The browser's localStorage, or null (no window, or storage blocked). */
function localStorageOrNull(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.localStorage
	} catch {
		return null
	}
}

export function createDataLayer(options: DataLayerOptions = {}): DataLayer {
	const apiOptions: ApiClientOptions = {}
	if (options.baseUrl !== undefined) apiOptions.baseUrl = options.baseUrl
	if (options.fetch !== undefined) apiOptions.fetch = options.fetch
	const api = new ApiClient(apiOptions)
	// the /ws socket lives in a worker that coalesces fleet updates (events-relay.ts)
	const createSocket =
		options.createSocket ??
		workerSocketFactory(
			() =>
				new Worker(new URL("./events.worker.ts", import.meta.url), {
					type: "module",
					name: "wavekit-events",
				}) as unknown as WorkerLike,
		)
	const events = new EventsClient({
		...(options.wsUrl !== undefined ? { url: options.wsUrl } : {}),
		...(createSocket !== null ? { createSocket } : {}),
	})
	const access = new Store<AccessStoreState>({
		access: null,
		error: null,
		session: null,
	})
	const devices = new AccessDevicesStore(api)
	const now = options.now ?? Date.now
	const storage =
		options.storage === undefined ? localStorageOrNull() : options.storage
	const focusTarget =
		options.focusTarget === undefined
			? typeof window === "undefined"
				? null
				: window
			: options.focusTarget
	const visibilityTarget =
		options.visibilityTarget === undefined
			? typeof document === "undefined"
				? null
				: document
			: options.visibilityTarget
	let refreshTimer: ReturnType<typeof setTimeout> | null = null
	let pairTimer: ReturnType<typeof setInterval> | undefined
	// bumped on every session change: a refresh answer for an older session (signed out, replaced) is dropped
	let generation = 0
	let startTimer: ReturnType<typeof setTimeout> | null = null
	let lastRefreshAt: number | null = null
	let refreshing = false
	let disposed = false
	const remember = (session: AccessSessionDto | null) => {
		try {
			if (session) storage?.setItem(PAIRED_KEY, String(session.expiresAt))
			else storage?.removeItem(PAIRED_KEY)
		} catch {
			// blocked site data: an expired session then reads as not paired
		}
	}
	const wasPaired = (): boolean => {
		try {
			return (storage?.getItem(PAIRED_KEY) ?? null) !== null
		} catch {
			return false
		}
	}
	let leaving = false
	const reload = (paired: boolean) => {
		if (disposed || leaving) return
		leaving = true
		if (!paired) {
			const saving = options.onSessionEnd?.()
			if (refreshTimer) clearTimeout(refreshTimer)
			events.disconnect()
			devices.clear()
			recordingReadiness.reset()
			access.set({ access: null, session: null, error: "Retrying" })
			// A download link has no completion event. Give the browser time to take the blob.
			if (saving) {
				startTimer = setTimeout(() => options.reload?.(false), 2_000)
				return
			}
		}
		options.reload?.(paired)
	}
	const setSession = (session: AccessSessionDto) => {
		if (disposed || leaving) return
		if (refreshTimer) clearTimeout(refreshTimer)
		if (access.get().session !== session)
			access.update(s => ({ ...s, session }))
		remember(session)
		const armed = ++generation
		refreshTimer = setTimeout(
			() => {
				api.refreshSession().then(
					next => {
						if (generation === armed) setSession(next)
					},
					() => {
						if (generation === armed) setSession(session)
					},
				)
			},
			refreshDelayMs(session.expiresAt, now()),
		)
	}
	/** Launch, focus and the tab shown again: refresh a session with less than 29 days left, at most once an hour. */
	const refreshIfDue = () => {
		const session = access.get().session
		if (disposed || leaving || refreshing || session === null) return
		if (!shouldRefreshSession(session.expiresAt, now(), lastRefreshAt)) return
		lastRefreshAt = now()
		refreshing = true
		const asked = generation
		api.refreshSession().then(
			next => {
				refreshing = false
				if (generation === asked) setSession(next)
			},
			() => {
				// A 401 triggers a session check. Otherwise try again in an hour.
				refreshing = false
			},
		)
	}
	// A refused read or a closed socket alone cannot tell us whether the cookie still works.
	// Only a change from the session state established at startup calls for a new document.
	let checking = false
	const checkSession = async () => {
		const { access: state, session } = access.get()
		if (disposed || leaving || checking || state?.mode !== "protected") return
		if (startTimer) clearTimeout(startTimer)
		checking = true
		try {
			const current = await api.getSession()
			if ((current === null) !== (session === null)) reload(current !== null)
		} catch (error) {
			if (isApiError(error) && error.status === 404) {
				const next = await api.bootstrap().catch(() => null)
				if (next?.mode === "legacy") {
					// Leave Pair directly, but close a paired tab's audio and socket first.
					api.setCsrfToken(null)
					reload(session === null)
					return
				}
			}
			// A refused request may have cleared the token. Check again even if the socket stays open.
			if (session && !disposed && !leaving)
				startTimer = setTimeout(() => void checkSession(), START_RETRY_MAX_MS)
		} finally {
			checking = false
		}
	}
	const onFocus = () => {
		void checkSession()
		refreshIfDue()
	}
	const onVisibility = () => {
		if (visibilityTarget?.visibilityState === "visible") onFocus()
	}
	focusTarget?.addEventListener("focus", onFocus)
	visibilityTarget?.addEventListener("visibilitychange", onVisibility)
	const offSessionLost = api.onSessionLost(() => void checkSession())
	const connection = new Store<ConnectionState>(events.state)
	const offState = events.onState(state => {
		connection.set(state)
		if (state === "closed") void checkSession()
	})
	const tuner = new TunerStore(api, events)
	const receiver = new ReceiverStore(api, events, {
		tunerState: id => tuner.get().bySource[id],
		onState: state => tuner.receive(state),
	})
	const savedFrequencies = new SavedFrequenciesStore(api, events)
	const recordings = new RecordingsStore(api, events)
	const layer: DataLayer = {
		api,
		events,
		access,
		connection,
		sources: new SourcesStore(api, events),
		tuner,
		receiver,
		liveAudio: new LiveAudioStore(api, events),
		digitalVoice: new DigitalVoiceStore(api, events),
		bandplan: new BandplanStore(api, events),
		bandplanStack: new BandplanStackStore(api, events, () => {
			void layer.bandplan.load()
			void layer.scanner.loadBandplans()
			void layer.scanPresets.load()
		}),
		scanPresets: new ScanPresetsStore(api, events, () => {
			if (layer.bandplanStack.get().loaded) void layer.bandplanStack.load()
		}),
		identify: new IdentifyStore(api, events, localStorageOrNull()),
		nearDiscovery: new NearDiscoveryStore(api, events),
		savedFrequencies,
		scanner: new ScannerStore(api, events),
		station: new StationStore(api),
		decoderSettings: new DecoderSettingsStore(api),
		system: new SystemStore(api),
		spectrumLimits: new SpectrumLimitsStore(api),
		recordings,
		recordingChannels: new RecordingChannelsStore(api, events, () =>
			recordings.takesCopies(),
		),
		preferences: new PreferencesStore(api, savedFrequencies),
		fleets: createFleets(api, events),
		coverage: new CoverageStore(api),
		trailHistory: new TrailHistoryStore(api, events),
		start,
		async pair(input) {
			await api.pair(input)
			reload(true)
		},
		async logout() {
			await api.logout()
			signedOut()
		},
		devices,
		async revokeAllDevices() {
			await api.revokeAllDevices()
			signedOut()
		},
		dispose() {
			disposed = true
			offState()
			offSessionLost()
			focusTarget?.removeEventListener("focus", onFocus)
			visibilityTarget?.removeEventListener("visibilitychange", onVisibility)
			if (refreshTimer) clearTimeout(refreshTimer)
			clearInterval(pairTimer)
			if (startTimer) clearTimeout(startTimer)
			layer.sources.dispose()
			layer.tuner.dispose()
			layer.receiver.dispose()
			layer.liveAudio.dispose()
			layer.digitalVoice.dispose()
			layer.bandplan.dispose()
			layer.bandplanStack.dispose()
			layer.scanPresets.dispose()
			layer.identify.dispose()
			layer.nearDiscovery.dispose()
			layer.savedFrequencies.dispose()
			layer.scanner.dispose()
			layer.decoderSettings.dispose()
			layer.preferences.dispose()
			layer.recordings.dispose()
			layer.recordingChannels.dispose()
			events.disconnect()
		},
	}
	function signedOut() {
		remember(null)
		reload(false)
	}

	async function start(load?: () => Promise<void>, attempt = 0): Promise<void> {
		try {
			const state = await api.bootstrap()
			const session = state.mode === "protected" ? await api.getSession() : null
			if (disposed) return
			access.set({
				access: state,
				error: null,
				code: null,
				session,
				sessionExpired: state.mode === "protected" && !session && wasPaired(),
			})
			if (state.mode === "protected" && !session) {
				pairTimer = setInterval(() => void checkSession(), 30_000)
				return
			}
			if (session) {
				setSession(session)
				refreshIfDue()
			}
		} catch (error) {
			if (disposed) return
			access.set({
				access: null,
				error: errorMessage(error),
				code: isApiError(error) && error.status !== 0 ? error.code : null,
				session: null,
			})
			startTimer = setTimeout(
				() => void start(load, attempt + 1),
				backoffDelay(
					attempt,
					START_RETRY_BASE_MS,
					START_RETRY_MAX_MS,
					Math.random,
				),
			)
			return
		}
		events.connect()
		await Promise.all([
			layer.sources.load(),
			layer.tuner.load(),
			layer.liveAudio.load(),
			layer.digitalVoice.load(),
			layer.bandplan.load(),
			layer.receiver.loadRelay(),
			layer.savedFrequencies.load(),
			layer.scanner.load(),
			layer.station.load(),
			layer.decoderSettings.loadTypes(),
			layer.spectrumLimits.load(),
			load?.(),
		])
	}
	return layer
}

export {
	ApiClient,
	ApiError,
	CSRF_HEADER,
	errorMessage,
	isApiError,
	validated,
} from "./api-client.ts"
export type {
	AccessState,
	ApiClientOptions,
	FetchLike,
	RequestOptions,
} from "./api-client.ts"
export { EventsClient, backoffDelay } from "./events-client.ts"
export type {
	ConnectionState,
	EventChannel,
	EventHandler,
	EventMap,
	EventType,
	ServerEnvelope,
	SocketFactory,
	SocketLike,
	SubscribeOptions,
} from "./events-client.ts"
export { Store, useStore } from "./store.ts"
export { FleetStore } from "./fleet-store.ts"
export type {
	FleetEntry,
	FleetSpec,
	FleetState,
	FleetStatus,
	FleetStoreOptions,
	TrailPoint,
} from "./fleet-store.ts"
export {
	AIRCRAFT_SPEC,
	APRS_SPEC,
	MESH_SPEC,
	VESSEL_SPEC,
	createFleets,
} from "./fleets.ts"
export type { Aircraft, Aprs, Fleets, Mesh, Vessel } from "./fleets.ts"
export { CoverageStore } from "./coverage-store.ts"
export { TrailHistoryStore, withHistory } from "./trail-history-store.ts"
export type { TrailHistoryState } from "./trail-history-store.ts"
export type { Coverage, CoverageState } from "./coverage-store.ts"
export type { ReadableStore } from "./store.ts"
export { SourcesStore } from "./sources-store.ts"
export type { SourcesState } from "./sources-store.ts"
export { TunerStore } from "./tuner-store.ts"
export { ReceiverStore, toControlError } from "./receiver-store.ts"
export type {
	CapsEntry,
	ControlError,
	ControlStatus,
	ReceiverStoreState,
} from "./receiver-store.ts"
export { createReceiverApi, settingRequest } from "./receiver-api.ts"
export type {
	ReceiverApi,
	ReceiverCaps,
	ReceiverControlCaps,
	ReceiverGainTableCaps,
	ReceiverSetting,
	ReceiverSettingKey,
	TunerRelayView,
} from "./receiver-api.ts"
export type { TunerStoreState } from "./tuner-store.ts"
export { LiveAudioStore, tunedHz } from "./live-audio-store.ts"
export type {
	LiveAudioConfigPatch,
	LiveAudioState,
} from "./live-audio-store.ts"
export { BandplanStore, bandAt, bandsAt, channelAt } from "./bandplan-store.ts"
export type { BandplanState } from "./bandplan-store.ts"
export {
	BandplanStackStore,
	bandplanWriteError,
} from "./bandplan-stack-store.ts"
export type {
	BandplanStackState,
	ImportCommit,
	ImportFile,
} from "./bandplan-stack-store.ts"
export {
	endedWithNothingHeard,
	IdentifyStore,
	isIdentifyFinal,
	knownAt,
} from "./identify-store.ts"
export {
	isProven,
	NearDiscoveryStore,
	proofKind,
} from "./near-discovery-store.ts"
export type { NearDiscoveryState } from "./near-discovery-store.ts"
export {
	SavedFrequenciesStore,
	applyOps,
	checkInput,
	compareSaved,
	inputOf,
	isPendingId,
} from "./saved-frequencies-store.ts"
export type {
	OperatorDataDto,
	SavedFrequenciesState,
	SavedFrequenciesStatus,
	SavedFrequencyRow,
} from "./saved-frequencies-store.ts"
export type {
	IdentifyOptions,
	IdentifyState,
	KnownSignal,
} from "./identify-store.ts"
export type {
	SettingWriteError,
	SettingWriteOk,
	SettingWriteResult,
} from "./setting-write.ts"
export { STATION_FIELD_RULES, StationStore } from "./station-store.ts"
export type { StationState } from "./station-store.ts"
export {
	DECODER_LOG_LINES,
	DecoderSettingsStore,
	decoderFieldErrors,
} from "./decoder-settings-store.ts"
export type {
	DecoderAction,
	DecoderSettingsState,
} from "./decoder-settings-store.ts"
export { SpectrumLimitsStore } from "./spectrum-limits-store.ts"
export { SystemStore } from "./system-store.ts"
export {
	CHANNELS_WINDOW_MAX,
	RecordingChannelsStore,
	channelKey,
	channelsUnsupported,
} from "./recording-channels-store.ts"
export type {
	ChannelsMeta,
	ChannelsQuery,
	ChannelsState,
} from "./recording-channels-store.ts"
export {
	RECORDING_DELETE_GRACE_MS,
	RECORDINGS_WINDOW_MAX,
	RecordingsStore,
	recordingsUnavailable,
} from "./recordings-store.ts"
export type {
	RecordingMarks,
	RecordingsMeta,
	RecordingsQuery,
	RecordingsState,
} from "./recordings-store.ts"
export {
	FEED_BUSY_MS,
	FEED_RETRY_MS,
	FEED_STALL_MS,
	PagedFeed,
} from "./paged-feed.ts"
export type { FeedPage, FeedStatus, PagedFeedState } from "./paged-feed.ts"
export type { SpectrumLimitsState } from "./spectrum-limits-store.ts"
export type { SystemState } from "./system-store.ts"
export {
	PREFERENCE_DEFAULTS,
	PREFERENCE_KEYS,
	PreferencesStore,
} from "./preferences-store.ts"
export type { PreferenceSource, PreferencesState } from "./preferences-store.ts"
export {
	ScannerStore,
	absorbedBy,
	deriveJobs,
	discoveryComparator,
	matchesDiscoveryQuery,
	planIssues,
	progressOfJob,
	takeoverImpact,
} from "./scanner-store.ts"
export type {
	DiscoveryOperatorPatch,
	DiscoveryPage,
	DiscoveryQuery,
	DiscoverySort,
	PatchJobResult,
	ScannerDiscoveriesState,
	ScannerListenResult,
	ScannerState,
	ScannerStoreOptions,
} from "./scanner-store.ts"
export {
	CLASS_WORDS,
	confidenceCapText,
	confidenceRank,
	confidenceText,
	discoveryTitle,
	formatWait,
	heldFrequencyHz,
	hintText,
	identityQuery,
	identityText,
	isJobActive,
	isVerified,
	jobStateLine,
	jobTone,
	likelyText,
	nextStepText,
	protocolName,
	protocolSlotText,
	sweepProgress,
	trialOutcomeText,
	undecodedReasonText,
	whatIsThis,
} from "./scanner-format.ts"
export type {
	JobStateLineOptions,
	WhatIsThis,
	JobTone,
	SweepProgress,
} from "./scanner-format.ts"
