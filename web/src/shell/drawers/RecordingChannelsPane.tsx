// The Recordings drawer's attached pane: its recordings by frequency (a screen of the drawer where there is no room).
import { ChannelsPane } from "../../features/recordings/ChannelsPane.tsx"
import type { PaneContentProps } from "./types.ts"

export default function RecordingChannelsPane({
	mode,
	onHide,
}: PaneContentProps) {
	return <ChannelsPane mode={mode} onHide={onHide} />
}
