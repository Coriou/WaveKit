/**
 * One paged list read from a cursor route, newest first: the shared core of the list panels.
 *
 * - A keyed query: the same key keeps the rows on screen while they reload (the cache across a panel's
 *   close and reopen); another key starts over. Every change bumps a generation and aborts what is in
 *   flight, so a late answer never lands on the wrong list.
 * - The first page is the head. A refresh re-reads it and merges it over the rows held: the head is the
 *   truth from the newest row down to its oldest; older rows already paged in stay, the cursor that
 *   pages on from them too (the routes' cursors are positions, not snapshots).
 * - Pages after the head load on demand (`loadMore`) up to `maxItems` rows (`capped` past it).
 * - One status machine, the same words in every panel: `loading` (with `busy` once a read has run past
 *   FEED_BUSY_MS), `ready`, `error` (a read failed or ran past its timeout, FEED_STALL_MS), with an
 *   automatic retry on a backoff (FEED_RETRY_MS) and `retry()` for the Try again button. Rows already
 *   read stay through an error, with `asOf`, the time of the last good answer.
 * - While the list is held (ui/list-hold.ts says why), a refresh changes no row shown: each one is merged
 *   out of sight exactly as it would have been shown, with a count of what is new (`heldNew`), and
 *   `release()` shows the result.
 */
import type { ApiError } from "./api-client.ts"
import { errorMessage } from "./api-client.ts"
import { Store } from "./store.ts"

/** A first read still running after this long shows "Still loading. WaveKit is busy." (3 s, the panel budget). */
export const FEED_BUSY_MS = 3000
/** A read still unanswered after this long is abandoned and shown as failed, with Try again (10 s). */
export const FEED_STALL_MS = 10_000
/**
 * Automatic retries after a failed head read: 2, 4, 8, 16 then every 30 s while the panel is open.
 * The first lands about 12 s after the click on a read that timed out, and a core that stays down costs
 * one read every 30 s.
 */
export const FEED_RETRY_MS: readonly number[] = Object.freeze([
	2000, 4000, 8000, 16_000, 30_000,
])

/**
 * Whether a list whose end is near may ask for the next page by itself. Never after a page failed: that
 * waits for Try again.
 */
export function asksForMore(
	s: Pick<
		PagedFeedState<unknown, unknown, unknown>,
		"status" | "nextCursor" | "loadingMore" | "capped" | "pageError"
	>,
): boolean {
	return (
		s.status === "ready" &&
		s.nextCursor !== null &&
		!s.loadingMore &&
		!s.capped &&
		s.pageError === null
	)
}

export type FeedStatus = "idle" | "loading" | "ready" | "error"

export interface FeedPage<T, M> {
	items: readonly T[]
	nextCursor: string | null
	meta: M
}

export interface PagedFeedState<T, Q, M> {
	query: Q | null
	key: string | null
	status: FeedStatus
	/** Newest first, unique by id, at most `maxItems`. */
	items: readonly T[]
	nextCursor: string | null
	loadingMore: boolean
	pageError: string | null
	/** The head read has run past FEED_BUSY_MS. */
	busy: boolean
	error: string | null
	errorCode: string | null
	/** HTTP status of the failed read (0: no answer). */
	errorStatus: number | null
	/** Date.now() of the last good head answer; null before the first. */
	asOf: number | null
	/** Date.now() of the next automatic retry; null when none is planned. */
	retryAt: number | null
	/** The last head page's metadata (counts, flags). */
	meta: M | null
	/** The list holds `maxItems` rows: older rows are not loaded. */
	capped: boolean
	/** Arrivals are held (scrolled away, or playing). */
	holding: boolean
	/** Rows a held refresh found above the newest row shown. */
	heldNew: number
	/** The current key has had an answer (its rows, meta and counts are its own). */
	answered: boolean
	/** A failed read is being tried again: the error stays shown (Try again turns into a spinner). */
	retrying: boolean
}

export interface PagedFeedOptions {
	/** Most rows held; past it `capped`. */
	maxItems: number
	/** Rows per page. */
	pageSize: number
	busyMs?: number
	/** Per-read timeout (FEED_STALL_MS). */
	timeoutMs?: number
	retryMs?: readonly number[]
	now?: () => number
}

/**
 * Whether held rows can stay beside a fresh head (both newest first by `compare`): only when the head
 * reaches back to (or past) the newest held row, so nothing can be missing between them. After more
 * arrivals than a page while the panel was closed or held, the head lies wholly above the held rows: the
 * rows in between were never read, so the held rows go and paging starts again from the head.
 */
export function headJoins<T>(
	list: readonly T[],
	head: readonly T[],
	complete: boolean,
	compare: (a: T, b: T) => number,
): boolean {
	const last = head.at(-1)
	const top = list[0]
	if (complete || last === undefined || top === undefined) return false
	return compare(last, top) >= 0
}

/**
 * The list after a fresh head (both newest first by `compare`): the head, then the held rows older than
 * the head's oldest row when the head joins them (headJoins), else the head alone. A complete head (no
 * next page) is everything there is.
 */
export function mergeHead<T>(
	list: readonly T[],
	head: readonly T[],
	complete: boolean,
	idOf: (item: T) => string,
	compare: (a: T, b: T) => number,
): T[] {
	const last = head.at(-1)
	if (last === undefined || !headJoins(list, head, complete, compare))
		return [...head]
	const ids = new Set(head.map(idOf))
	const out = [...head]
	for (const item of list)
		if (compare(item, last) > 0 && !ids.has(idOf(item))) out.push(item)
	return out
}

/** Rows of `head` that sort before (are newer than) the newest row of `list`, and are not in it. */
export function countNew<T>(
	list: readonly T[],
	head: readonly T[],
	idOf: (item: T) => string,
	compare: (a: T, b: T) => number,
): number {
	const top = list[0]
	if (top === undefined) return head.length
	// A revision can change a flag or an unrelated search result without adding a row.
	// Only index the held pages if a candidate sorts ahead of their first row.
	let ids: Set<string> | undefined
	let n = 0
	for (const item of head) {
		if (compare(item, top) >= 0) break
		ids ??= new Set(list.map(idOf))
		if (!ids.has(idOf(item))) n += 1
	}
	return n
}

/** The rows read so far and where paging goes on: what is shown, or what a held list will show. */
interface FeedWindow<T> {
	items: readonly T[]
	nextCursor: string | null
	capped: boolean
	pageError: string | null
}

const isAbort = (error: unknown) =>
	error instanceof DOMException && error.name === "AbortError"

export abstract class PagedFeed<T, Q, M> extends Store<
	PagedFeedState<T, Q, M>
> {
	protected readonly maxItems: number
	protected readonly pageSize: number
	private readonly busyMs: number
	protected readonly timeoutMs: number
	private readonly retryMs: readonly number[]
	protected readonly now: () => number
	private generation = 0
	private headAbort: AbortController | null = null
	private moreAbort: AbortController | null = null
	private busyTimer: ReturnType<typeof setTimeout> | null = null
	private retryTimer: ReturnType<typeof setTimeout> | null = null
	private failures = 0
	private inflight: Promise<void> | null = null
	private again = false
	/** What the list would be without the hold: every read since it began, merged. Shown on release. */
	private held: FeedWindow<T> | null = null
	/** Head reads started so far: a page knows whether it was asked for after a local write landed. */
	protected headReads = 0

	constructor(options: PagedFeedOptions) {
		super({
			query: null,
			key: null,
			status: "idle",
			items: [],
			nextCursor: null,
			loadingMore: false,
			pageError: null,
			busy: false,
			error: null,
			errorCode: null,
			errorStatus: null,
			asOf: null,
			retryAt: null,
			meta: null,
			capped: false,
			holding: false,
			heldNew: 0,
			answered: false,
			retrying: false,
		})
		this.maxItems = options.maxItems
		this.pageSize = options.pageSize
		this.busyMs = options.busyMs ?? FEED_BUSY_MS
		this.timeoutMs = options.timeoutMs ?? FEED_STALL_MS
		this.retryMs = options.retryMs ?? FEED_RETRY_MS
		this.now = options.now ?? (() => Date.now())
	}

	/** One page of `query` after `cursor` (null: the head). Rejects with the ApiError. */
	protected abstract fetchPage(
		query: Q,
		cursor: string | null,
		signal: AbortSignal,
	): Promise<FeedPage<T, M>>
	protected abstract idOf(item: T): string
	/** The list's order: negative when `a` is listed before `b`. */
	protected abstract compare(a: T, b: T): number
	protected keyOf(query: Q): string {
		return JSON.stringify(query)
	}

	/**
	 * Shows `query`. The key shown already (the same search) keeps its rows and refreshes them; another
	 * starts from an empty list. Never rejects.
	 */
	setQuery(query: Q, key: string = this.keyOf(query)): Promise<void> {
		const s = this.get()
		if (s.key === key && s.query !== null) {
			if (s.query !== query) this.set({ ...s, query })
			return this.refresh()
		}
		this.cancel()
		this.held = null
		this.failures = 0
		this.set({
			...s,
			query,
			key,
			status: "idle",
			items: [],
			nextCursor: null,
			loadingMore: false,
			pageError: null,
			busy: false,
			error: null,
			errorCode: null,
			errorStatus: null,
			retryAt: null,
			capped: false,
			heldNew: 0,
			// another search: nothing it shows yet is its own (no empty state, no "as of" before its answer)
			answered: false,
			asOf: null,
		})
		return this.refresh()
	}

	/**
	 * Re-reads the head. A refresh asked while one runs runs once more after it (never two at once, never
	 * a lost change). Never rejects.
	 */
	refresh(): Promise<void> {
		if (this.get().query === null) return Promise.resolve()
		if (this.inflight !== null) {
			this.again = true
			return this.inflight
		}
		const run = async () => {
			do {
				this.again = false
				await this.readHead()
			} while (this.again && this.get().query !== null)
		}
		this.inflight = run().finally(() => {
			this.inflight = null
		})
		return this.inflight
	}

	/**
	 * A change notice from the source: read the head, unless a failed read waits for its retry. Then the
	 * notice changes nothing (the retry reads the head anyway), so a busy core is never read back to back
	 * at the notices' rate.
	 */
	notify(): Promise<void> {
		if (this.retryTimer !== null) return Promise.resolve()
		return this.refresh()
	}

	/** Try again now (the button): the backoff starts over. */
	retry(): Promise<void> {
		this.failures = 0
		this.clearRetry()
		return this.refresh()
	}

	/** The next (older) page, up to `maxItems` rows. Never rejects. */
	async loadMore(): Promise<void> {
		const s = this.get()
		const cursor = s.nextCursor
		if (
			s.query === null ||
			cursor === null ||
			s.loadingMore ||
			s.capped ||
			!s.answered ||
			(s.status !== "ready" && s.status !== "loading")
		)
			return
		const generation = this.generation
		const abort = new AbortController()
		this.moreAbort = abort
		this.update(v => ({ ...v, loadingMore: true }))
		try {
			const page = await this.fetchPage(s.query, cursor, abort.signal)
			if (generation !== this.generation) return
			if (this.held !== null)
				this.held = this.withOlder(this.held, page, cursor)
			this.update(v => ({
				...v,
				...this.withOlder(v, page, cursor),
				loadingMore: false,
			}))
		} catch (error) {
			if (generation !== this.generation || isAbort(error)) return
			const pageError = errorMessage(error)
			// A head read may have filled the window or moved the cursor meanwhile.
			const owed = (w: FeedWindow<T>) => ({
				pageError: !w.capped && w.nextCursor === cursor ? pageError : null,
			})
			if (this.held !== null) this.held = { ...this.held, ...owed(this.held) }
			this.update(v => ({ ...v, loadingMore: false, ...owed(v) }))
		} finally {
			if (this.moreAbort === abort) this.moreAbort = null
		}
	}

	/** Holds arrivals (true) or shows them (false). */
	setHolding(holding: boolean): void {
		if (this.get().holding === holding) return
		this.update(s => ({ ...s, holding }))
		if (!holding) this.release()
	}

	/** Shows what the held refreshes read ("N new" clicked, or back at the top). */
	release(): void {
		const held = this.held
		if (held !== null) this.showWindow(held)
		else if (this.get().heldNew !== 0) this.update(s => ({ ...s, heldNew: 0 }))
	}

	/** The panel closed: nothing in flight, no timers; the rows stay for the next open. */
	stop(): void {
		this.cancel()
		const s = this.get()
		if (
			s.status === "loading" ||
			s.busy ||
			s.retryAt !== null ||
			s.loadingMore ||
			s.retrying
		)
			this.update(v => ({
				...v,
				status:
					v.status === "loading" ? (v.answered ? "ready" : "idle") : v.status,
				busy: false,
				loadingMore: false,
				retryAt: null,
				retrying: false,
			}))
	}

	dispose(): void {
		this.cancel()
	}

	/** Edits held rows in place (Keep), without a read. */
	protected patchItems(fn: (items: readonly T[]) => readonly T[]): void {
		this.update(s => ({ ...s, items: fn(s.items) }))
		if (this.held !== null)
			this.held = { ...this.held, items: fn(this.held.items) }
	}

	private cancel(): void {
		this.generation += 1
		this.headAbort?.abort()
		this.headAbort = null
		this.moreAbort?.abort()
		this.moreAbort = null
		this.again = false
		this.clearBusy()
		this.clearRetry()
	}

	private async readHead(): Promise<void> {
		const query = this.get().query
		if (query === null) return
		const generation = this.generation
		this.clearRetry()
		const abort = new AbortController()
		this.headAbort = abort
		// an older page in flight goes on: the merge keeps rows paged past the head, and their cursor.
		// A retry after an error keeps the error shown until it is answered.
		const read = ++this.headReads
		this.update(s =>
			s.status === "error"
				? { ...s, retrying: true, retryAt: null, busy: false }
				: { ...s, status: "loading", retryAt: null, busy: false },
		)
		this.clearBusy()
		this.busyTimer = setTimeout(() => {
			this.busyTimer = null
			if (generation === this.generation && this.get().status === "loading")
				this.update(s => ({ ...s, busy: true }))
		}, this.busyMs)
		try {
			const page = this.adjustPage(
				await this.fetchPage(query, null, abort.signal),
				read,
			)
			if (generation !== this.generation) return
			this.failures = 0
			this.clearBusy()
			const s = this.get()
			const next = this.withHead(this.held ?? s, page)
			const answer = {
				status: "ready" as const,
				busy: false,
				retrying: false,
				error: null,
				errorCode: null,
				errorStatus: null,
				asOf: this.now(),
				meta: page.meta,
				answered: true,
			}
			if (!s.holding || s.items.length === 0) {
				this.showWindow(next, answer)
				return
			}
			this.held = next
			this.update(v => ({
				...v,
				...answer,
				heldNew: countNew(
					v.items,
					next.items,
					i => this.idOf(i),
					(a, b) => this.compare(a, b),
				),
			}))
		} catch (error) {
			if (generation !== this.generation || isAbort(error)) return
			this.clearBusy()
			const delay =
				this.retryMs[Math.min(this.failures, this.retryMs.length - 1)] ?? 30_000
			this.failures += 1
			const retryable = this.retryable(error)
			this.update(s => ({
				...s,
				status: "error",
				busy: false,
				retrying: false,
				error: errorMessage(error),
				errorCode: (error as Partial<ApiError>).code ?? null,
				errorStatus: (error as Partial<ApiError>).status ?? null,
				retryAt: retryable ? this.now() + delay : null,
			}))
			if (retryable)
				this.retryTimer = setTimeout(() => {
					this.retryTimer = null
					if (generation === this.generation) void this.refresh()
				}, delay)
		} finally {
			if (this.headAbort === abort) this.headAbort = null
		}
	}

	/**
	 * A head page before it is shown: `read` is its number among the head reads started (headReads). The
	 * default keeps it as it is; a store with local writes re-applies the ones a page asked for before
	 * they landed cannot know.
	 */
	protected adjustPage(page: FeedPage<T, M>, read: number): FeedPage<T, M> {
		void read
		return page
	}

	/** Whether a failed read is tried again by itself (not for an answer that will not change). */
	protected retryable(error: unknown): boolean {
		const status = (error as Partial<ApiError>).status
		return (
			status === undefined || status === 0 || status === 429 || status >= 500
		)
	}

	/** `w` after a fresh head. */
	private withHead(w: FeedWindow<T>, page: FeedPage<T, M>): FeedWindow<T> {
		const merged = mergeHead(
			w.items,
			page.items,
			page.nextCursor === null,
			i => this.idOf(i),
			(a, b) => this.compare(a, b),
		)
		// older pages already read (the head joined them) page on from where they ended; a cut at the
		// window drops the cursor, which pointed past the rows cut
		const pagedPast = merged.length > page.items.length
		// rows were cut below the last one and no cursor leads to them: with room again, page from the head
		const lost = pagedPast && w.capped && w.nextCursor === null
		if (lost && merged.length < this.maxItems)
			return this.cutWindow(page.items, page.nextCursor)
		const next = this.cutWindow(
			merged,
			pagedPast ? w.nextCursor : page.nextCursor,
			lost,
		)
		// a failed older page is still owed while paging goes on from the same place
		if (!next.capped && next.nextCursor === w.nextCursor)
			next.pageError = w.pageError
		return next
	}

	/** `w` with the page read after `cursor`; `w` itself when it no longer ends there (a head replaced it). */
	private withOlder<W extends FeedWindow<T>>(
		w: W,
		page: FeedPage<T, M>,
		cursor: string,
	): W | FeedWindow<T> {
		if (w.capped || w.nextCursor !== cursor) return w
		const ids = new Set(w.items.map(i => this.idOf(i)))
		const added = page.items.filter(i => !ids.has(this.idOf(i)))
		return this.cutWindow([...w.items, ...added], page.nextCursor)
	}

	/** At most `maxItems` rows; a cut (`lost`: an earlier one) drops the cursor: it pointed past the last row read. */
	private cutWindow(
		items: readonly T[],
		cursor: string | null,
		lost = false,
	): FeedWindow<T> {
		const cut = lost || items.length > this.maxItems
		const nextCursor = cut ? null : cursor
		return {
			items: cut ? items.slice(0, this.maxItems) : items,
			nextCursor,
			capped: items.length >= this.maxItems && (cut || nextCursor !== null),
			pageError: null,
		}
	}

	private showWindow(
		w: FeedWindow<T>,
		answer: Partial<PagedFeedState<T, Q, M>> = {},
	): void {
		this.held = null
		this.update(s => ({
			...s,
			...answer,
			...w,
			heldNew: 0,
		}))
	}

	private clearBusy(): void {
		if (this.busyTimer !== null) clearTimeout(this.busyTimer)
		this.busyTimer = null
	}

	private clearRetry(): void {
		if (this.retryTimer !== null) clearTimeout(this.retryTimer)
		this.retryTimer = null
	}
}
