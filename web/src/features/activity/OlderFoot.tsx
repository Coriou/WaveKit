import type { ActivityFeed } from "../../data/activity-feed.ts"
import { useStore } from "../../data/index.ts"
import { Button } from "../../ui/index.ts"

export function OlderFoot({ feed }: { feed: ActivityFeed }) {
	const loading = useStore(feed, s => s.loadingMore)
	const error = useStore(feed, s => s.pageError)
	const offered = useStore(feed, () => feed.paging === "manual")
	if (loading)
		return (
			<p className="wka-foot" data-wk-load-failed={error ? "" : undefined}>
				Loading older activity…
			</p>
		)
	if (!offered) return null
	return (
		<div className="wka-foot">
			{error && (
				<p data-wk-load-failed="" role="status">
					Could not load older activity: {error}
				</p>
			)}
			<Button variant="outline" size="sm" onClick={() => void feed.loadMore()}>
				Load older
			</Button>
		</div>
	)
}
