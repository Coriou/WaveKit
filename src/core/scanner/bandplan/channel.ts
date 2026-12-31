import type { Raster } from "../../spectrum/types.js"

/** The nearest channel of the finest positive raster, or null. Exact midpoints round up. */
export function channelOf(
	hz: number,
	rasters: readonly Raster[],
): number | null {
	let r: Raster | undefined
	for (const x of rasters)
		if (x.spacingHz > 0 && (r === undefined || x.spacingHz < r.spacingHz)) r = x
	if (r === undefined || !Number.isFinite(hz)) return null
	return Math.round(
		r.firstChannelHz +
			Math.round((hz - r.firstChannelHz) / r.spacingHz) * r.spacingHz,
	)
}
