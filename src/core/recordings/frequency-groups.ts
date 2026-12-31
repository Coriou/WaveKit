import { recordingCategory } from "@wavekit/api-types"
import type {
	Raster,
	ResolvedBand,
	ResolvedBandPlanView,
	SavedFrequency,
	RecordingContent,
	RecordingFrequencyGroup,
	RecordingInventoryItem,
} from "@wavekit/api-types"
import { channelOf } from "../scanner/bandplan/channel.js"
import { rasterToleranceHz, snapToRaster } from "../scanner/bandplan/index.js"
import type { GroupCursor } from "./cursor.js"

/** Narrowest visible band first, with the signal menu's tie breaks. */
function narrower(a: ResolvedBand, b: ResolvedBand): boolean {
	const width = a.band.endHz - a.band.startHz - (b.band.endHz - b.band.startHz)
	return (
		width < 0 ||
		(width === 0 &&
			(a.layer < b.layer || (a.layer === b.layer && a.key < b.key)))
	)
}

/** Only a centre in a visible segment can win. At a range boundary the nearest
 * channel can be across the boundary, even when a wider band covers both sides. */
export function recordingRaster(plan?: ResolvedBandPlanView) {
	const grids: { start: number; end: number; width: number; raster: Raster }[] =
		[]
	for (const { band, segments } of plan?.bands ?? []) {
		// Paging and land mobile grids interleave across their full overlap.
		// Dedicated bands such as amateur 2 m still supply their own channel plan.
		const width =
			band.group === "pagers" || band.group === "land-mobile"
				? Infinity
				: band.endHz - band.startHz
		const step = band.stepHz
			? [{ spacingHz: band.stepHz, firstChannelHz: 0 }]
			: []
		for (const range of band.scan?.ranges ?? [band]) {
			const rasters =
				"rasters" in range && range.rasters?.length ? range.rasters : step
			for (const segment of segments) {
				const start = Math.max(range.startHz, segment.startHz)
				const end = Math.min(range.endHz, segment.endHz)
				if (start <= end)
					for (const raster of rasters)
						grids.push({ start, end, width, raster })
			}
		}
	}
	return (hz: number): number | null => {
		let width = Infinity
		let nearest: number | null = null
		let edge = false
		const rasters: Raster[] = []
		for (const g of grids) {
			const half = g.raster.spacingHz / 2
			if (hz < g.start - half || hz > g.end + half) continue
			const centre = channelOf(hz, [g.raster])
			if (centre === null || centre < g.start || centre > g.end) continue
			if (hz <= g.start + half || hz >= g.end - half) edge = true
			if (nearest === null || Math.abs(hz - centre) < Math.abs(hz - nearest))
				nearest = centre
			if (g.width > width) continue
			if (g.width < width) rasters.length = 0
			width = g.width
			rasters.push(g.raster)
		}
		if (edge || width === Infinity) return nearest
		const snap = snapToRaster(hz, rasters, 0)
		return snap.snapped ? snap.hz : channelOf(hz, rasters)
	}
}

/** Without a plan raster, use the scanner's 6.25 kHz tolerance from a fixed
 * anchor. A chain cannot extend a group, and search cannot move it. */
const MAX_SPAN_HZ = rasterToleranceHz(6250)

export function channelAnchors(
	frequencies: Iterable<number>,
	anchors = new Map<number, number | null>(),
) {
	let first = -Infinity
	for (const hz of Float64Array.from(frequencies).sort()) {
		if (hz - first > MAX_SPAN_HZ) first = hz
		anchors.set(hz, first)
	}
	return anchors
}

export function addToGroup(
	groups: Map<number | null, RecordingFrequencyGroup>,
	hz: number | null,
	item: RecordingInventoryItem,
	kept: boolean | undefined,
	content: RecordingContent | undefined,
): void {
	let group = groups.get(hz)
	if (!group) {
		group = {
			frequencyHz: hz,
			name: null,
			count: 0,
			analog: 0,
			digital: 0,
			data: 0,
			kept: 0,
			durationMs: 0,
			unknownDurations: 0,
			latest: item.modifiedAt,
		}
		groups.set(hz, group)
	}
	group.count++
	if (kept) group.kept++
	if (item.kind !== "scanner-analog") group.digital++
	else if (recordingCategory(content) === "voice") group.analog++
	else group.data++
	if (item.durationMs === null) group.unknownDurations++
	else group.durationMs += item.durationMs
	if (item.modifiedAt > group.latest) group.latest = item.modifiedAt
}

export function compareGroups(a: GroupCursor, b: GroupCursor): number {
	return (
		b.v - a.v ||
		(a.h ?? Number.MAX_SAFE_INTEGER) - (b.h ?? Number.MAX_SAFE_INTEGER)
	)
}

/** Same precedence and distances as the web signal menu (savedNameAt, channelAt, bandAt).
 * Resolve only the page returned to the operator. Names never affect membership. */
export function frequencyName(
	hz: number,
	saved: readonly Pick<SavedFrequency, "frequencyHz" | "name">[],
	plan?: ResolvedBandPlanView,
): string | null {
	let best: ResolvedBand | undefined
	let stepWidth = Infinity
	let step = 12_500
	for (const b of plan?.bands ?? []) {
		if (!b.segments.some(s => s.startHz <= hz && hz <= s.endHz)) continue
		const w = b.band.endHz - b.band.startHz
		if (!best || narrower(b, best)) best = b
		if (b.band.stepHz && w < stepWidth) {
			stepWidth = w
			step = b.band.stepHz
		}
	}
	let name = null
	let distance = step / 2
	for (const f of saved) {
		const d = Math.abs(hz - f.frequencyHz)
		if (d < distance && f.name.trim()) {
			name = f.name.trim()
			distance = d
		}
	}
	if (name || !best) return name
	const band = best.band
	const tolerance = (band.bandwidthHz ?? 6000) / 2
	distance = Infinity
	for (const c of band.channels) {
		const d = Math.abs(hz - c.frequencyHz)
		if (d <= tolerance && d < distance) {
			name = c.name
			distance = d
		}
	}
	return name ?? band.name
}
