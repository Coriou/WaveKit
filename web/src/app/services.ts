// Everything the islands share, built once per app: the data layer and the slice's controllers.
import type { DataLayer, DataLayerOptions } from "../data/index.ts"
import { createDataLayer } from "../data/index.ts"
import type { PreferencesState } from "../data/preferences-store.ts"
import type { ReadableStore } from "../data/store.ts"
import { ActivityController } from "../features/activity/controller.ts"
import { ListenController } from "../features/listen/controller.ts"
import { PlaybackService } from "../features/playback/service.ts"
import { feedControllerFor, shownSourceFor } from "../features/receiver/feed.ts"
import { displayStore, type DisplayStore } from "../features/display.ts"
import { DecodersFeed } from "../features/tuned/decoders.ts"
import { TunedActivity } from "../features/tuned/feed.ts"
import { TuningPrefs } from "../features/tuner/prefs.ts"
import { TuningController } from "../features/tuning.ts"

export interface AppServices {
	data: DataLayer
	tuning: TuningController
	prefs: TuningPrefs
	listen: ListenController
	/** Recording playback: one player for every list, outliving the panels. */
	playback: PlaybackService
	decoders: DecodersFeed
	/** The Activity drawer's search, open event, pinned searches and feed. */
	activity: ActivityController
	/** The tuned card's channel Activity (now and earlier). */
	tuned: TunedActivity
	start(): Promise<void>
	dispose(): void
}

/** Core's units and time format decide while it has operator data; else the device's choice applies. */
export function followDisplay(
	prefs: ReadableStore<PreferencesState>,
	store: DisplayStore = displayStore,
): () => void {
	const apply = (s: PreferencesState) =>
		store.setCore(s.available === true ? s.values : null)
	apply(prefs.get())
	return prefs.subscribe(apply)
}

export function createServices(options: DataLayerOptions = {}): AppServices {
	const data = createDataLayer({
		...options,
		onSessionEnd(): boolean {
			try {
				return listen.endRecording()
			} catch {
				// Even a blocked download must let the protected page close.
				return false
			} finally {
				listen.dispose()
				playback.dispose()
			}
		},
	})
	// before the first source rows, so every feed they carry is remembered whatever renders first
	feedControllerFor(data)
	// the plotted source (also the island's, palette's and P key's receiver) follows the rows from the start
	shownSourceFor(data)
	const decoders = new DecodersFeed(data)
	// Listen pauses playback when it starts; playback holds live audio while it plays
	const listen = new ListenController(data.liveAudio, {
		// only called from a gesture, after both exist
		pausePlayback: () => playback.pause(),
	})
	const playback = new PlaybackService({
		fetchFile: (id, signal) => data.recordings.file(id, signal),
		holdLive: held => listen.hold(held),
	})
	const activity = new ActivityController(data)
	const tuned = new TunedActivity(data)
	const offDisplay = followDisplay(data.preferences)
	return {
		data,
		tuning: new TuningController(data),
		prefs: new TuningPrefs(),
		listen,
		playback,
		decoders,
		activity,
		tuned,
		start: () => data.start(() => decoders.load()),
		dispose() {
			offDisplay()
			playback.dispose()
			listen.dispose()
			activity.dispose()
			tuned.dispose()
			decoders.dispose()
			data.dispose()
		},
	}
}

/** Bound automatic navigation even if session answers alternate across documents.
 * Preserve the tab's history state, which survives a reload without site storage. */
export function reloadForSession(paired: boolean): boolean {
	try {
		const state = history.state as { sessionReloads?: boolean[] } | null
		const seen = navigator.userActivation?.hasBeenActive
			? []
			: (state?.sessionReloads ?? [])
		if (seen.includes(paired)) return false
		history.replaceState({ ...state, sessionReloads: [...seen, paired] }, "")
		return true
	} catch {
		return false
	}
}
