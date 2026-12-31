import "../features/features.css"

import { useEffect, useState, useSyncExternalStore } from "react"

import {
	AudioOutput,
	ConnectionChip,
	createTunerSlot,
	listenSlot,
	PairPage,
	receiverSlot,
	TunedCard,
} from "../features/index.ts"
import { useStore } from "../data/index.ts"
import { PaletteKeys } from "../features/palette/PaletteKeys.tsx"
import { Plot } from "../plot/index.ts"
import { Shell } from "../shell/Shell.tsx"
import { followDeepLinks } from "../shell/deep-link-sync.ts"
import { shellStore } from "../shell/store.ts"
import { watchReceiverNotices } from "../features/receiver/notices.ts"
import { isReadOnly, ServicesContext } from "./context.ts"
import {
	createServices,
	type AppServices,
	reloadForSession,
} from "./services.ts"

const coveredNow = () => shellStore.getState().view !== "spectrum"

/**
 * The plot with the app's one tuning step: the Tuner's chosen step, else the band plan's (Plot's default). The Map view
 * covers it with an opaque surface, so it stops drawing under them.
 */
function AppPlot({ services }: { services: AppServices }) {
	const stepHz = useStore(services.prefs, s => s.stepHz)
	const covered = useSyncExternalStore(shellStore.subscribe, coveredNow)
	return <Plot data={services.data} stepHz={stepHz} paused={covered} />
}

// One Tuner slot for the page: it holds the typed-entry state.
const tunerSlot = createTunerSlot()

/**
 * The data layer is built in the effect (not during render) so StrictMode's remount gets a fresh one.
 * It starts a microtask later: StrictMode's throwaway mount is disposed synchronously before that, so
 * it never fetches (one bootstrap, one /ws, one load of each store per page).
 */
export function App() {
	const [services, setServices] = useState<AppServices | null>(null)
	const [retry, setRetry] = useState(0)
	useEffect(() => {
		let stalled: ReturnType<typeof setTimeout> | undefined
		const retryHere = () => setRetry(n => n + 1)
		const s = createServices({
			reload: paired => {
				if (!reloadForSession(paired)) return retryHere()
				// A slow or cancelled reload must leave neither a blank page nor a busy Pair button.
				stalled = setTimeout(retryHere, 5_000)
				window.location.reload()
			},
		})
		let disposed = false
		setServices(s)
		let offLinks: (() => void) | undefined
		const offAccess = s.data.access.subscribe(state => {
			if (state.access && !isReadOnly(state)) offLinks ??= followDeepLinks(s)
		})
		const offNotices = watchReceiverNotices(s.data.events, {
			api: s.data.api,
			tunerOf: id => s.data.tuner.get().bySource[id],
		})
		const start = () => {
			if (!disposed) void s.start()
		}
		// Contradictory answers across reloads: discard the old services and retry calmly.
		if (retry) s.data.access.update(a => ({ ...a, error: "Retrying" }))
		const timer = retry ? setTimeout(start, 5_000) : undefined
		if (!retry) queueMicrotask(start)
		return () => {
			disposed = true
			clearTimeout(timer)
			clearTimeout(stalled)
			offAccess()
			offLinks?.()
			offNotices()
			s.dispose()
			setServices(null)
		}
	}, [retry])
	if (!services) return null
	return (
		<ServicesContext value={services}>
			<Screen services={services} />
		</ServicesContext>
	)
}

function Screen({ services }: { services: AppServices }) {
	const state = useStore(services.data.access)
	if (!state.access) return state.error ? <ConnectionChip /> : null
	if (isReadOnly(state)) return <PairPage />
	return (
		<>
			<Shell
				plot={<AppPlot services={services} />}
				tuner={tunerSlot}
				receiver={receiverSlot}
				listen={listenSlot}
				card={<TunedCard />}
			/>
			<PaletteKeys />
			<ConnectionChip />
			<AudioOutput />
		</>
	)
}
