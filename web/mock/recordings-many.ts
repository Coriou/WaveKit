/**
 * A large, made-up recordings catalogue (WAVEKIT_MOCK_MANY_RECORDINGS=1): about 500 channels and 4,000
 * recordings over 30 days, the same on every run but for the clock. A few channels hold most of the files and
 * many hold one or two, as a long scan leaves them. Some calls know no frequency. Names are invented: a saved
 * name, a band's name shared by its channels, or none; a few are very long.
 */
import type { RecordingContent } from "@wavekit/api-types"

export const MANY_CHANNELS = 500
export const MANY_RECORDINGS = 4000
/** Of them, the digital calls whose file tells no frequency. */
export const MANY_UNKNOWN = 180

export interface ManyRecording {
	kind: "dsd-fme-call" | "scanner-dv" | "scanner-analog"
	agoMin: number
	durationS: number
	mhz?: number
	talkgroup?: string
	source?: string
	content?: RecordingContent
	kept?: boolean
}

export interface ManyRecordings {
	recordings: ManyRecording[]
	/** Channel name by Hz; absent: none. */
	names: Map<number, string>
}

/** Made-up bands: name (null: outside every band), first channel (Hz), step, channels, usual content. */
const BANDS: readonly {
	name: string | null
	first: number
	step: number
	channels: number
	digital: number
	data: number
}[] = [
	{
		name: "Airband",
		first: 118_000_000,
		step: 25_000,
		channels: 90,
		digital: 0,
		data: 0,
	},
	{
		name: "Amateur 2 m",
		first: 144_500_000,
		step: 12_500,
		channels: 70,
		digital: 0.25,
		data: 0.1,
	},
	{
		name: null,
		first: 151_012_500,
		step: 12_500,
		channels: 80,
		digital: 0.3,
		data: 0.1,
	},
	{
		name: "Marine VHF",
		first: 156_050_000,
		step: 25_000,
		channels: 50,
		digital: 0,
		data: 0.05,
	},
	{
		name: "Land mobile",
		first: 163_000_000,
		step: 12_500,
		channels: 130,
		digital: 0.55,
		data: 0.1,
	},
	{
		name: "Amateur 70 cm",
		first: 433_000_000,
		step: 12_500,
		channels: 48,
		digital: 0.35,
		data: 0.2,
	},
	{
		name: "PMR446",
		first: 446_006_250,
		step: 12_500,
		channels: 16,
		digital: 0.25,
		data: 0,
	},
	{
		name: "Pagers",
		first: 466_025_000,
		step: 25_000,
		channels: 16,
		digital: 0,
		data: 0.97,
	},
]

const SAVED: readonly string[] = [
	"Club net",
	"Workshop",
	"Blue team",
	"Gate and parking",
	"Evening round",
	"Crane crew",
	"Stage hands",
	"Green team",
	"Night desk",
	"Ferry deck",
	"Morning net",
	"Training channel",
	"Workshop handhelds, main hall and the yard behind it, day crew and weekend crew together",
	"Repeater output heard on both masts, the second one weaker and often cut before the end",
	"Kitchen",
	"Front desk",
	"Red team",
	"Parade marshals",
	"Glider field",
	"Model boats",
]

export function manyRecordings(): ManyRecordings {
	let x = 20_270_101
	const rnd = () => {
		// a small, seeded generator (mulberry32): the same catalogue on every run
		x = (x + 0x6d2b79f5) | 0
		let t = Math.imul(x ^ (x >>> 15), 1 | x)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
	}
	const names = new Map<number, string>()
	const channels: { hz: number; digital: number; data: number }[] = []
	for (const b of BANDS)
		for (let i = 0; i < b.channels && channels.length < MANY_CHANNELS; i++) {
			const hz = b.first + i * b.step
			if (b.name !== null) names.set(hz, b.name)
			// a channel is mostly one thing; the others mix
			const roll = rnd()
			channels.push({
				hz,
				digital:
					b.digital === 0
						? 0
						: roll < b.digital
							? 1
							: roll > 0.9
								? b.digital
								: 0,
				data: rnd() < b.data ? 1 : 0,
			})
		}
	// a fixed shuffle: the busy channels and the saved names fall anywhere in the bands
	const order = channels.map((c, i) => ({ c, i, r: rnd() }))
	order.sort((a, b) => a.r - b.r)
	SAVED.forEach((name, i) => {
		const c = order[i * 3]?.c
		if (c) names.set(c.hz, name)
	})

	const recordings: ManyRecording[] = []
	const ago = () => 46 + Math.floor(rnd() ** 1.3 * 30 * 24 * 60)
	const fill = MANY_RECORDINGS - MANY_UNKNOWN - channels.length
	let weight = 0
	for (let i = 0; i < order.length; i++) weight += 1 / (i + 4)
	order.forEach(({ c }, i) => {
		const n = 1 + Math.round((fill * (1 / (i + 4))) / weight)
		for (let k = 0; k < n; k++) {
			const data = c.data === 1
			const digital = !data && rnd() < c.digital
			recordings.push({
				kind: digital ? "scanner-dv" : "scanner-analog",
				agoMin: ago(),
				durationS: data
					? 1 + Math.floor(rnd() * 4)
					: 3 + Math.floor(rnd() * 60),
				mhz: c.hz / 1e6,
				...(digital
					? {}
					: { content: data ? "data-burst" : ("speech" as const) }),
				...(rnd() < 0.01 ? { kept: true } : {}),
			})
		}
	})
	const groups = ["9", "1201", "2081", "3100"]
	for (let i = 0; i < MANY_UNKNOWN; i++)
		recordings.push({
			kind: "dsd-fme-call",
			agoMin: ago(),
			durationS: 3 + Math.floor(rnd() * 40),
			talkgroup: groups[Math.floor(rnd() * groups.length)] ?? "9",
			source: String(2_081_000 + Math.floor(rnd() * 60)),
		})
	return { recordings, names }
}
