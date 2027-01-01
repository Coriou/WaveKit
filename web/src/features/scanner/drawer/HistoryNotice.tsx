// Part of the scanner's history could not be read back (ScannerStatus.historyRecovery, docs/SCANNER.md "Recovering
// history"): what is missing, what is protected meanwhile, and the way out. Resuming the cleanup lets older recordings
// that are not kept be deleted later, so it is asked twice, in the same box: the first button becomes Cancel where it
// stands, so a double click never resumes.
import { useState } from "react"

import { useServices } from "../../../app/context.ts"
import { showAppToast } from "../../../shell/toast.ts"
import { Button } from "../../../ui/Button.tsx"

export type HistoryStep = "notice" | "confirm" | "saving" | "failed"

const TEXT: Readonly<Record<"notice" | "confirm" | "failed", string>> = {
	notice:
		"Your earlier recordings are protected, so automatic cleanup leaves them alone. Before it resumes, check that the ones you want are marked Keep.",
	confirm:
		"Resume cleanup? Older recordings that are not marked Keep may then be deleted. This cannot be undone.",
	failed: "Cleanup could not be resumed. Try again in a moment.",
}

export function HistoryNoticeView({
	step,
	readOnly,
	onStep,
	onAccept,
}: {
	step: HistoryStep
	readOnly: boolean
	onStep: (step: HistoryStep) => void
	onAccept: () => void
}) {
	const asking = step === "confirm" || step === "saving"
	const said = asking ? "confirm" : step
	return (
		<section className="wks-history" aria-label="Scanner history">
			<h3 className="wks-history-title">
				Part of the scanner&rsquo;s history is missing
			</h3>
			{/* every text keeps its room, so the buttons stay where they are */}
			<div className="wks-history-texts">
				{(["notice", "confirm", "failed"] as const).map(k => (
					<p
						key={k}
						data-shown={k === said || undefined}
						role={k !== said ? undefined : k === "failed" ? "alert" : "status"}
					>
						{TEXT[k]}
					</p>
				))}
			</div>
			{readOnly ? (
				<p className="wks-history-quiet">
					Read-only: sign in to this core to resume cleanup.
				</p>
			) : (
				<div
					className="wks-history-act"
					role={asking ? "group" : undefined}
					aria-label={asking ? "Confirm resuming cleanup" : undefined}
				>
					<Button
						size="sm"
						variant="outline"
						disabled={step === "saving"}
						onClick={() => onStep(asking ? "notice" : "confirm")}
					>
						{asking ? "Cancel" : "Resume cleanup…"}
					</Button>
					{asking && (
						<Button
							size="sm"
							variant="primary"
							disabled={step === "saving"}
							onClick={onAccept}
						>
							{step === "saving" ? "Resuming…" : "Resume cleanup"}
						</Button>
					)}
				</div>
			)}
		</section>
	)
}

/** Mount with `key={generation}`: another recovery starts over at the notice. */
export function HistoryNotice({
	generation,
	readOnly,
}: {
	generation: string
	readOnly: boolean
}) {
	const { data } = useServices()
	const [step, setStep] = useState<HistoryStep>("notice")
	const accept = async () => {
		setStep("saving")
		try {
			await data.api.patch("/api/scanner/settings", {
				acceptRecoveredHistory: generation,
			})
			showAppToast("Cleanup resumed")
			await data.scanner.loadStatus()
			setStep("notice")
		} catch {
			setStep("failed")
			void data.scanner.loadStatus()
		}
	}
	return (
		<HistoryNoticeView
			step={step}
			readOnly={readOnly}
			onStep={setStep}
			onAccept={() => void accept()}
		/>
	)
}
