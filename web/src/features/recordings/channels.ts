// What the Frequencies pane says of a channel, and how a chosen one becomes the list's filter: a chip of the
// drawer's search (model.ts), so it combines with the others and its × is the way back where the pane is hidden.
import type {
	RecordingFrequencyGroup,
	RecordingGroupSort,
} from "@wavekit/api-types"

import type { ChannelsQuery } from "../../data/recording-channels-store.ts"
import { dateText, sameDay, yearOf } from "../display.ts"
import type { RecToken } from "./model.ts"
import {
	UNKNOWN_CHANNEL,
	countText,
	recordingsQuery,
	timeLabel,
} from "./model.ts"

export const UNKNOWN_LABEL = "Unknown frequency"

/** The chosen channel's key (`groupHz`), or null: every frequency. */
export function chosenChannel(tokens: readonly RecToken[]): string | null {
	return tokens.find(t => t.kind === "channel")?.value ?? null
}

/** "145.5625": a channel's frequency. Its key is the channel's own centre already, so nothing is rounded here. */
export function keyMHz(hz: number): string {
	return (hz / 1e6).toFixed(4)
}

/** The chip of a channel: its frequency (a name can be long; the pane shows it). */
export function channelToken(
	g: Pick<RecordingFrequencyGroup, "frequencyHz">,
): RecToken {
	if (g.frequencyHz === null)
		return {
			kind: "channel",
			value: UNKNOWN_CHANNEL,
			kindLabel: "Frequency",
			label: "unknown",
		}
	return {
		kind: "channel",
		value: String(g.frequencyHz),
		kindLabel: "Channel",
		label: keyMHz(g.frequencyHz),
	}
}

/** The pane's query: the list's own search without the chosen channel, in the pane's order. */
export function channelsQuery(
	ui: Parameters<typeof recordingsQuery>[0],
	sort: RecordingGroupSort,
): ChannelsQuery {
	return {
		...recordingsQuery({
			...ui,
			tokens: ui.tokens.filter(t => t.kind !== "channel"),
		}),
		sort,
	}
}

/** What a channel's recordings are, most first: "analog", "digital", "analog, data". */
export function channelKinds(
	g: Pick<RecordingFrequencyGroup, "analog" | "digital" | "data">,
): string {
	return (["analog", "digital", "data"] as const)
		.filter(k => g[k] > 0)
		.sort((a, b) => g[b] - g[a])
		.join(", ")
}

/** A line as it is spoken: "156.8000 MHz, Marine ch 16, 142 recordings, analog, last heard 14:05". */
export function channelSpoken(g: RecordingFrequencyGroup, now: Date): string {
	return [
		g.frequencyHz === null ? UNKNOWN_LABEL : `${keyMHz(g.frequencyHz)} MHz`,
		g.name ?? "",
		`${countText(g.count)} ${g.count === 1 ? "recording" : "recordings"}`,
		channelKinds(g),
		`last heard ${heardLabel(g.latest, now)}`,
	]
		.filter(s => s !== "")
		.join(", ")
}

/** When a channel was last heard: "14:05" today, then "3 Dec", "3 Dec 2026" in another year. */
export function heardLabel(latest: string, now: Date): string {
	const d = new Date(latest)
	if (Number.isNaN(d.getTime())) return ""
	if (sameDay(d, now)) return timeLabel(d)
	return dateText(d, {
		day: "numeric",
		month: "short",
		...(yearOf(d) !== yearOf(now) ? { year: "numeric" } : {}),
	})
}

/**
 * Where a chosen channel went. Off the band plan a channel's key is its lowest frequency, which a new recording a
 * little lower moves: the channel listed just under the chosen one (the core's span, 1,562 Hz) is the same one.
 */
export const CHANNEL_SPAN_HZ = 1562

export function movedChannel(
	groups: readonly RecordingFrequencyGroup[],
	chosen: string,
): RecordingFrequencyGroup | null {
	const hz = Number(chosen)
	if (!Number.isFinite(hz)) return null
	let under: RecordingFrequencyGroup | null = null
	for (const g of groups) {
		if (g.frequencyHz === null) continue
		if (g.frequencyHz === hz) return null
		if (g.frequencyHz < hz && hz - g.frequencyHz <= CHANNEL_SPAN_HZ) under = g
	}
	return under
}
