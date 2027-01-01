// What holds a live list still: the pointer or the focus in it, a scroll away from its top, something in it
// playing. One hold made of all its reasons: arrivals wait behind the list's "new" pill until none is left.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { FocusEvent, PointerEvent } from "react"

export type HoldReason = "pointer" | "focus" | "scrolled" | "playing"

/** The last press was a finger or a mouse, not a key: what it focuses keeps the focus with nobody there. */
let pressed = false
/** Follows presses anywhere on the page: a tap elsewhere (Back) can put the focus in a list too. */
export function watchPresses(doc: Pick<Document, "addEventListener">): void {
	doc.addEventListener("pointerdown", () => (pressed = true), true)
	doc.addEventListener("keydown", () => (pressed = false), true)
}
if (typeof document !== "undefined") watchPresses(document)

export interface ListHold {
	set: (reason: HoldReason, on: boolean) => void
	/** The pointer or the keyboard focus is in the list. */
	inside: () => boolean
	/** Changes when both have left. */
	left: number
	/** For the element around the list and its pill: reaching for the pill is not leaving. */
	bind: {
		onPointerEnter: (e: PointerEvent<HTMLElement>) => void
		onPointerMove: (e: PointerEvent<HTMLElement>) => void
		onPointerLeave: () => void
		onKeyDown: (e: { currentTarget: HTMLElement }) => void
		onClick: (e: { detail: number }) => void
		onFocus: (e: FocusEvent<HTMLElement>) => void
		onBlur: (e: FocusEvent<HTMLElement>) => void
	}
}

/**
 * `setHolding` is the feed's own. Another list under the same element (`listKey`: a new search) and an empty one
 * free it; only what plays (`playing`) still holds then. Leaving the page lets go of the pointer and the focus;
 * a list left scrolled (`away`: it is now) or playing goes on waiting, and is found as it was on the way back.
 */
export function useListHold(
	setHolding: (holding: boolean) => void,
	listKey: string | null,
	empty: boolean,
	away: () => boolean,
	playing = false,
): ListHold {
	const on = useRef(new Set<HoldReason>())
	const root = useRef<HTMLElement | null>(null)
	const [left, setLeft] = useState(0)
	const inside = useCallback(
		() => on.current.has("pointer") || on.current.has("focus"),
		[],
	)
	const put = useCallback(
		(reasons: readonly HoldReason[], want: boolean) => {
			const was = inside()
			for (const r of reasons)
				if (want) on.current.add(r)
				else on.current.delete(r)
			setHolding(on.current.size > 0)
			if (was && !inside()) setLeft(n => n + 1)
		},
		[inside, setHolding],
	)
	const set = useCallback(
		(reason: HoldReason, want: boolean) => {
			if (on.current.has(reason) !== want) put([reason], want)
		},
		[put],
	)
	const isAway = useRef(away)
	isAway.current = away
	// on the way in (the scroll is back where it was) and when playing starts or ends
	useEffect(() => {
		if (isAway.current()) on.current.add("scrolled")
		else on.current.delete("scrolled")
		put(["playing"], playing)
	}, [put, playing])
	const shownKey = useRef(listKey)
	useEffect(() => {
		if (shownKey.current === listKey) return
		shownKey.current = listKey
		put(["pointer", "focus", "scrolled"], false)
	}, [put, listKey])
	useEffect(() => {
		if (empty) put(["pointer", "focus", "scrolled"], false)
	}, [put, empty])
	useEffect(() => () => put(["pointer", "focus"], false), [put])
	// a page hidden under the pointer may never hear it leave; a pointer still there says so when it moves
	useEffect(() => {
		const away = () => {
			if (document.visibilityState === "hidden") set("pointer", false)
		}
		document.addEventListener("visibilitychange", away)
		return () => document.removeEventListener("visibilitychange", away)
	}, [set])
	// a focused row taken away loses the focus without saying so
	useEffect(() => {
		if (
			on.current.has("focus") &&
			root.current?.contains(document.activeElement) !== true
		)
			set("focus", false)
	})
	const bind = useMemo(() => {
		const pointer = (e: PointerEvent<HTMLElement>) => {
			if (e.pointerType !== "touch") set("pointer", true)
		}
		const focus = (e: { currentTarget: HTMLElement }) => {
			root.current = e.currentTarget
			set("focus", !pressed)
		}
		return {
			onPointerEnter: pointer,
			onPointerMove: pointer,
			onPointerLeave: () => set("pointer", false),
			onKeyDown: focus,
			// a click where the focus already was moves no focus; a key's own click (detail 0) is the keyboard
			onClick: (e: { detail: number }) => {
				if (e.detail > 0) set("focus", false)
			},
			onFocus: focus,
			onBlur: (e: FocusEvent<HTMLElement>) => {
				if (!e.currentTarget.contains(e.relatedTarget)) set("focus", false)
			},
		}
	}, [set])
	return { set, inside, left, bind }
}
