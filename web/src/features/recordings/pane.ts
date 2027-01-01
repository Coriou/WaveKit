// Whether the Frequencies pane is open and in what order it lists: read by the shell's pane declaration
// (src/shell/panes.ts) as well as the drawer. Kept while the page is, like the drawer's search (ui-store.ts).
import type { RecordingGroupSort } from "@wavekit/api-types"

import { Store } from "../../data/store.ts"

export const channelsPane = new Store<{
	open: boolean
	order: RecordingGroupSort
}>({ open: false, order: "latest" })

export function setChannelsOpen(open: boolean): void {
	if (channelsPane.get().open !== open)
		channelsPane.update(s => ({ ...s, open }))
}

export function setChannelsOrder(order: RecordingGroupSort): void {
	channelsPane.update(s => ({ ...s, order }))
}
