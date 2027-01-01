/**
 * The recordings' channels (GET /api/recordings?groupBy=frequency): one line per frequency the recordings were
 * made on, with how many, what kind and when it was last heard, under the same search as the list beside it.
 *
 * A page of channels is not a stretch of time as the list's is: a channel heard again moves to the top, so a
 * refresh reads again as many pages as are held and its answer replaces them. While the list is held (the pointer
 * or the keyboard is in it, or it is scrolled) the channels keep their places and only their figures move; the
 * new order waits for the release, and `heldNew` counts the channels that were not listed.
 */
import { RECORDINGS_PAGE_LIMIT_MAX, RECORDINGS_ROUTE } from "@wavekit/api-types"
import type {
	RecordingFrequencyGroup,
	RecordingGroupSort,
} from "@wavekit/api-types"
import { z } from "zod/v4"

import type { ApiClient } from "./api-client.ts"
import { ApiError } from "./api-client.ts"
import type { EventsClient } from "./events-client.ts"
import type {
	FeedPage,
	PagedFeedOptions,
	PagedFeedState,
} from "./paged-feed.ts"
import { PagedFeed } from "./paged-feed.ts"
import { followRecordings, recordingsParams } from "./recordings-store.ts"
import type { RecordingsQuery } from "./recordings-store.ts"

/** Most channels held in the browser: ten pages. Past it the list says to search. */
export const CHANNELS_WINDOW_MAX = 2000

export interface ChannelsQuery extends Omit<RecordingsQuery, "groupHz"> {
	sort: RecordingGroupSort
}

export interface ChannelsMeta {
	/** Channels the search matches, across pages. */
	channels: number
	/** Recordings the search matches, on every channel. */
	recordings: number | null
	revision: number | null
	indexing: boolean
}

export type ChannelsState = PagedFeedState<
	RecordingFrequencyGroup,
	ChannelsQuery,
	ChannelsMeta
>

const count = z.number().int().nonnegative()
const groupSchema = z.object({
	frequencyHz: z.number().nullable(),
	name: z.string().nullable().catch(null),
	count,
	analog: count.catch(0),
	digital: count.catch(0),
	data: count.catch(0),
	kept: count.catch(0),
	durationMs: z.number().nonnegative().catch(0),
	unknownDurations: count.catch(0),
	latest: z.string(),
})
const pageSchema = z
	.object({
		groups: z.array(z.unknown()),
		matchedGroups: count,
		matched: z.number().optional(),
		nextCursor: z.string().nullable(),
		revision: z.number().optional(),
		indexing: z.boolean().optional(),
	})
	.passthrough()

/** One channel's key: its `groupHz` in the recordings query. */
export function channelKey(g: Pick<RecordingFrequencyGroup, "frequencyHz">) {
	return g.frequencyHz ?? "unknown"
}

/** This core does not group recordings by frequency (it refuses the key, as one older than it does). */
export function channelsUnsupported(
	s: Pick<ChannelsState, "status" | "errorStatus" | "errorCode">,
): boolean {
	return (
		s.status === "error" &&
		s.errorStatus === 400 &&
		s.errorCode === "RECORDINGS_QUERY_INVALID"
	)
}

export class RecordingChannelsStore extends PagedFeed<
	RecordingFrequencyGroup,
	ChannelsQuery,
	ChannelsMeta
> {
	private readonly api: ApiClient
	private readonly events: EventsClient | null
	private readonly takesCopies: () => boolean
	private attached = 0
	private detachLive: (() => void) | null = null
	/** The key the last head was read for: a late one never changes another search's figures. */
	private headKey: string | null = null

	constructor(
		api: ApiClient,
		events: EventsClient | null = null,
		takesCopies: () => boolean = () => false,
		options: Partial<PagedFeedOptions> = {},
	) {
		super({
			maxItems: CHANNELS_WINDOW_MAX,
			pageSize: RECORDINGS_PAGE_LIMIT_MAX,
			...options,
		})
		this.api = api
		this.events = events
		this.takesCopies = takesCopies
	}

	/** The pane is open: show `query` and follow the catalogue. Returns the detach; the channels stay. */
	attach(query: ChannelsQuery): () => void {
		this.attached += 1
		if (this.attached === 1 && this.events !== null)
			this.detachLive = followRecordings(
				this.events,
				() => this.get().meta?.revision,
				() => void this.notify(),
			)
		void this.setQuery(query)
		return () => {
			this.attached -= 1
			if (this.attached > 0) return
			this.detachLive?.()
			this.detachLive = null
			this.stop()
		}
	}

	/** The search or the order changed. Never rejects. */
	show(query: ChannelsQuery): Promise<void> {
		return this.setQuery(query)
	}

	override dispose(): void {
		this.detachLive?.()
		this.detachLive = null
		super.dispose()
	}

	protected async fetchPage(
		query: ChannelsQuery,
		cursor: string | null,
		signal: AbortSignal,
	): Promise<FeedPage<RecordingFrequencyGroup, ChannelsMeta>> {
		if (cursor !== null) return this.readPage(query, cursor, signal)
		this.headKey = this.keyOf(query)
		// a refresh reads again every page held: the order may have moved between them
		const held = this.get().items.length
		const first = await this.readPage(query, null, signal)
		const items = [...first.items]
		const seen = new Set(items.map(channelKey))
		let nextCursor = first.nextCursor
		while (nextCursor !== null && items.length < held) {
			const page = await this.readPage(query, nextCursor, signal)
			for (const g of page.items)
				if (!seen.has(channelKey(g))) {
					seen.add(channelKey(g))
					items.push(g)
				}
			nextCursor = page.nextCursor
		}
		return { items, nextCursor, meta: first.meta }
	}

	private async readPage(
		query: ChannelsQuery,
		cursor: string | null,
		signal: AbortSignal,
	): Promise<FeedPage<RecordingFrequencyGroup, ChannelsMeta>> {
		const body = await this.api.get<unknown>(RECORDINGS_ROUTE, {
			query: {
				...recordingsParams(query, this.pageSize, cursor, this.takesCopies()),
				groupBy: "frequency",
				sort: query.sort,
			},
			signal,
			timeoutMs: this.timeoutMs,
		})
		const page = pageSchema.safeParse(body)
		if (!page.success)
			throw new ApiError({
				status: 200,
				code: "RESPONSE_INVALID",
				message: `Unexpected answer from ${RECORDINGS_ROUTE}`,
				body,
				method: "GET",
				path: RECORDINGS_ROUTE,
			})
		const items: RecordingFrequencyGroup[] = []
		for (const raw of page.data.groups) {
			const g = groupSchema.safeParse(raw)
			if (g.success) items.push(g.data)
		}
		return {
			items,
			nextCursor: page.data.nextCursor,
			meta: {
				channels: page.data.matchedGroups,
				recordings: page.data.matched ?? null,
				revision: page.data.revision ?? null,
				indexing: page.data.indexing === true,
			},
		}
	}

	/** While the list is held, a fresh head moves the figures of the channels shown, never their places. */
	protected override adjustPage(
		page: FeedPage<RecordingFrequencyGroup, ChannelsMeta>,
	): FeedPage<RecordingFrequencyGroup, ChannelsMeta> {
		const s = this.get()
		if (s.holding && s.items.length > 0 && this.headKey === s.key) {
			const fresh = new Map(page.items.map(g => [channelKey(g), g]))
			this.patchItems(items => items.map(g => fresh.get(channelKey(g)) ?? g))
		}
		return page
	}

	protected idOf(g: RecordingFrequencyGroup): string {
		return String(channelKey(g))
	}

	/** Channels have no lasting order: nothing held joins a fresh head, which replaces it. */
	protected compare(): number {
		return -1
	}

	protected override keyOf(q: ChannelsQuery): string {
		return JSON.stringify([
			q.sort,
			recordingsParams(q, 0, null, this.takesCopies()),
		])
	}

	protected override retryable(error: unknown): boolean {
		// a browser paired after the pane opened: the next try reads
		if (error instanceof ApiError && error.status === 401) return true
		return super.retryable(error)
	}
}
