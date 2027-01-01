// An event opened by its id alone (a link, a discovery's last call): the Activity row of the transmission it is, so
// it opens the same Transmission view as a click on that row, or null for any other event.
import type { ActivityRecord, ActivitySummary } from "@wavekit/api-types"

import { queryParams } from "../../data/activity-feed.ts"
import type { ApiClient } from "../../data/index.ts"
import { summaryOfRecord } from "../messages/card.ts"
import { isTransmissionRow } from "../transmission/nav.ts"

/** The rows of the event's own second: more calls than can end in one. */
const SAME_SECOND = 50

export async function transmissionRowOf(
	api: Pick<ApiClient, "request">,
	record: ActivityRecord,
	signal?: AbortSignal,
): Promise<ActivitySummary | null> {
	const own = summaryOfRecord(record)
	if (isTransmissionRow(own)) return own
	// a digital call's audio is linked to its row, not to its stored record: read the row
	if (
		record.kind !== "decoder-reception" ||
		record.payload.category !== "voice"
	)
		return null
	try {
		const at = Date.parse(record.producedAt)
		const page = await api.request<{ items?: readonly ActivitySummary[] }>(
			"GET",
			"/api/activity",
			undefined,
			{
				query: {
					...queryParams({
						hasRecording: true,
						producedAt: {
							from: record.producedAt,
							to: new Date(at + 1000).toISOString(),
						},
					}),
					limit: SAME_SECOND,
				},
				...(signal ? { signal } : {}),
			},
		)
		const row = page.items?.find(i => i.eventId === record.eventId)
		return row && isTransmissionRow(row) ? row : null
	} catch {
		return null // its event detail still says what was decoded
	}
}
