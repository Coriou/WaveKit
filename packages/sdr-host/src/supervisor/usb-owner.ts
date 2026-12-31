export interface UsbFailure {
	readonly reason: string
	readonly unexpected?: boolean
	readonly busy?: boolean
}

export interface UsbChild {
	/** Fulfilled only when the child owns the listening socket. */
	readonly listening: Promise<void>
	signal(name: "SIGTERM" | "SIGKILL"): void
	readonly exited: Promise<UsbFailure>
}

type Inventory = "unknown" | "absent" | "ambiguous" | "present"

type StatusWithoutReason =
	| "idle"
	| "stopped"
	| "starting"
	| "running"
	| "stopping"
	| "stuck"

export type UsbOwnerState = Readonly<
	{ inventory: Inventory } & (
		| { status: StatusWithoutReason }
		| { status: "blocked" | "restarting"; reason: string }
	)
>

interface Options {
	explicitDevice?: boolean
	/** Return attachment IDs, or reject if the listing is incomplete. */
	inventory(): Promise<readonly string[]>
	launch(): UsbChild | (UsbFailure & { retry?: boolean })
	onChange(state: UsbOwnerState): void
	pollMs?: number
	graceMs?: number
}

/** One foreground receiver. Only a confirmed exit permits a replacement. */
export function startUsbOwner(options: Options) {
	const { pollMs = 5000, graceMs = 2000 } = options
	let state: UsbOwnerState = { status: "idle", inventory: "unknown" }
	let attachments: readonly string[] = []
	let child: UsbChild | undefined
	let timer: ReturnType<typeof setTimeout>
	let closing: PromiseWithResolvers<boolean> | undefined
	let startedAt = 0
	let restarts = 0
	let retryAt = 0
	let announced = false

	function publish(next: UsbOwnerState) {
		announced = true
		state = next
		options.onChange(next)
	}

	function observe(inventory: Inventory) {
		if (!announced || state.inventory !== inventory)
			publish({ ...state, inventory })
	}

	function stopped() {
		publish({ status: "stopped", inventory: state.inventory })
		closing?.resolve(true)
	}

	function onExit({ reason, unexpected, busy }: UsbFailure) {
		child = undefined
		const { inventory, status } = state
		if (status === "starting" || status === "running") {
			const now = performance.now()
			if (status === "running" && now - startedAt >= 60_000) restarts = 0
			if (busy || (unexpected && restarts < 2)) {
				if (!busy) restarts++
				retryAt = now + (busy ? 10_000 : pollMs)
				publish({ status: "restarting", inventory, reason })
			} else
				publish({
					status: "blocked",
					inventory,
					reason: unexpected
						? `${reason} Check the receiver and restart.`
						: reason,
				})
			return
		}
		clearTimeout(timer)
		if (closing) stopped()
		else {
			publish({ status: "idle", inventory })
			void poll()
		}
	}

	function stopChild(inventory: Inventory) {
		if (!child || (state.status !== "running" && state.status !== "starting"))
			return
		const target = child
		clearTimeout(timer)
		publish({ status: "stopping", inventory })
		target.signal("SIGTERM")
		timer = setTimeout(() => {
			target.signal("SIGKILL")
			timer = setTimeout(() => {
				publish({ status: "stuck", inventory })
				closing?.resolve(false)
			}, graceMs)
		}, graceMs)
	}

	function reconcile(devices: readonly string[]) {
		const inventory =
			devices.length === 0
				? "absent"
				: devices.length > 1 && !options.explicitDevice
					? "ambiguous"
					: "present"
		// Adding a radio leaves an open handle alone. With an explicit -d
		// only rtl_tcp knows which radio was opened, so recheck on any loss:
		// it can keep listening on a dead handle. A blocked -d selection may
		// have been missing while another radio stayed attached, so only a
		// blocked owner retries on an addition.
		const intact =
			attachments.length > 0 &&
			(state.status !== "blocked" || devices.length === attachments.length) &&
			attachments.every(id => devices.includes(id))
		if (!intact) {
			attachments = []
			restarts = retryAt = 0
		}
		if (child) {
			if (intact) observe("present")
			else stopChild(inventory)
			return
		}
		if (inventory !== "present") {
			if (state.status === "idle") observe(inventory)
			else publish({ status: "idle", inventory })
			return
		}
		if ((intact && state.status === "blocked") || performance.now() < retryAt) {
			observe("present")
			return
		}
		attachments = devices
		const result = options.launch()
		if ("reason" in result) {
			publish({
				status: result.retry ? "restarting" : "blocked",
				inventory,
				reason: result.reason,
			})
			return
		}
		child = result
		publish({ status: "starting", inventory })
		void child.listening.then(() => {
			if (child !== result || state.status !== "starting") return
			startedAt = performance.now()
			publish({ ...state, status: "running" })
		})
		void child.exited.then(onExit)
	}

	// A stop replaces the next check with an exit deadline.
	async function poll() {
		let devices: readonly string[] | undefined
		try {
			devices = await options.inventory()
		} catch {
			// A failed check is no evidence of removal or arrival.
		}
		if (closing) return
		timer = setTimeout(() => void poll(), pollMs)
		if (devices) reconcile(devices)
		else observe("unknown")
	}

	timer = setTimeout(() => void poll(), 0)
	return {
		get state(): UsbOwnerState {
			return state
		},
		shutdown(): Promise<boolean> {
			if (!closing) {
				closing = Promise.withResolvers<boolean>()
				if (!child) {
					clearTimeout(timer)
					stopped()
				} else if (state.status === "stuck") closing.resolve(false)
				else stopChild(state.inventory)
			}
			return closing.promise
		},
	}
}
