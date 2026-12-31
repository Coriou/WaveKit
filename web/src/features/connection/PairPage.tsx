// The whole page while a protected core has no session for this browser: the core answers and serves it nothing
// else, so no island stands behind this and claims that the receiver is missing. The one-time code goes in here;
// the core then sets the session cookie and the app loads. The device takes its default name (Settings › Devices).
import { useEffect, useRef, useState } from "react"
import { ACCESS_PAIRING_CODE } from "@wavekit/api-types"

import { useServices } from "../../app/context.ts"
import { isApiError, useStore } from "../../data/index.ts"
import { Button, Input, Mark } from "../../ui/index.ts"
import { pairError, pairPrompt, pastedCode } from "./notice.ts"

/** Where codes come from depends on how the core runs (Docker, dev, bare): the page has each command. */
const CODE_HELP =
	"https://github.com/Coriou/WaveKit/blob/main/docs/WEB-APP.md#get-a-pairing-code"

export function PairPage() {
	const { data } = useServices()
	const prompt = pairPrompt(useStore(data.access))
	const title = useRef<HTMLHeadingElement>(null)
	const input = useRef<HTMLInputElement>(null)
	const [code, setCode] = useState("")
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	useEffect(() => {
		const first = input.current ?? title.current
		first?.focus({ preventScroll: true })
	}, [])

	const valid = ACCESS_PAIRING_CODE.test(code)
	const submit = async () => {
		if (!valid || busy) return
		setBusy(true)
		setError(null)
		try {
			await data.pair({ code: code.toUpperCase(), kind: "browser" })
		} catch (e) {
			setError(pairError(isApiError(e) ? e.code : null, isApiError(e)))
			setBusy(false)
			// the next code typed or pasted takes the refused one's place
			input.current?.focus()
			input.current?.select()
		}
	}

	return (
		<main className="wkf-pair-page" aria-labelledby="wkf-pair-page-title">
			<Mark size={40} className="wkf-pair-mark" />
			<h1 id="wkf-pair-page-title" ref={title} tabIndex={-1}>
				{prompt.title}
			</h1>
			{prompt.pair ? (
				<form
					onSubmit={e => {
						e.preventDefault()
						void submit()
					}}
				>
					<Input
						ref={input}
						className="wkf-pair-code"
						data-wk-pair=""
						aria-label="Pairing code"
						aria-invalid={error !== null}
						aria-describedby="wkf-pair-err"
						placeholder="ABCDE-FGHIJ"
						autoComplete="one-time-code"
						autoCapitalize="characters"
						spellCheck={false}
						value={code}
						onChange={e => {
							setCode(pastedCode(e.target.value))
							setError(null)
						}}
					/>
					<p id="wkf-pair-err" role="alert" className="wkf-pair-err">
						{error}
					</p>
					<Button
						type="submit"
						variant="primary"
						size="lg"
						disabled={!valid || busy}
					>
						{busy ? "Pairing…" : "Pair"}
					</Button>
					<a href={CODE_HELP} target="_blank" rel="noreferrer">
						How to get a code
					</a>
				</form>
			) : (
				<p>This receiver is not pairing browsers at the moment.</p>
			)}
		</main>
	)
}
