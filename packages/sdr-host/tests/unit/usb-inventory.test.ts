import { describe, expect, it, vi } from "vitest"
import { listUsbDevices } from "../../src/utils/usb-inventory.js"

const ioreg = `+-o Root  <class IORegistryEntry, id 0x100, retain 12>
  +-o Hub  <class AppleUSBRootHubDevice, id 0x111, registered>
  |   "idVendor" = 1452
  |   "idProduct" = 32775
  |   "USB Serial Number" = "HUB"
  | +-o Radio  <class IOUSBHostDevice, id 0x222, registered>
  | |   "idProduct" = 10296
  | |   "USB Serial Number" = "TEST.A"
  | |   "idVendor" = 3034
  | +-o Radio  <class AppleUSBDevice, id 0x333, registered>
  |     "idVendor" = 3034
  |     "idProduct" = 10290
  |     "USB Serial Number" = "not plain"
`
const lsusb = `Bus 001 Device 001: ID 1d6b:0002 Linux Foundation root hub
Bus 001 Device 004: ID 0bda:2838 Realtek RTL2838UHIDIR
Bus 002 Device 001: ID 0BDA:2838 Realtek RTL2838UHIDIR
Bus 001 Device 009: ID 0bda:2832
`

describe("native USB inventory", () => {
	it("reads only supported ioreg nodes and tracks re-enumeration", async () => {
		const list = vi.fn(async () => ({ stdout: ioreg }))
		expect(await listUsbDevices("darwin", list)).toEqual(["0x222", "0x333"])
		expect(list).toHaveBeenCalledWith(
			"ioreg",
			["-p", "IOUSB", "-l", "-w", "0"],
			{
				timeout: 3000,
				killSignal: "SIGKILL",
				maxBuffer: 1048576,
			},
		)
		list.mockResolvedValue({ stdout: ioreg.replace("0x222", "0x444") })
		expect((await listUsbDevices("darwin", list))[0]).toBe("0x444")
	})

	it("recognizes the USB controller above devices without requiring peripheral IDs on the controller", async () => {
		const controller = `  +-o Controller <class AppleT8112USBXHCI, id 0x200, registered>
  | {
  |   "IOClass" = "AppleT8112USBXHCI"
  | }
`
		const stdout = ioreg.replace("  +-o Hub", controller + "  | +-o Hub")
		expect(
			await listUsbDevices("darwin", async () => ({ stdout })),
		).toHaveLength(2)
	})

	it("uses bus and device numbers as attachment IDs on Linux", async () => {
		const list = vi.fn(async () => ({ stdout: lsusb }))
		expect(await listUsbDevices("linux", list)).toEqual(["1:4", "2:1", "1:9"])
		expect(list).toHaveBeenCalledWith(
			"lsusb",
			[],
			expect.objectContaining({ timeout: 3000 }),
		)
	})

	it.each(["darwin", "linux"] as const)(
		"rejects failed, timed out and malformed %s probes",
		async platform => {
			const list = vi.fn(async () => ({ stdout: "not a listing" }))
			list.mockRejectedValueOnce("ENOENT").mockRejectedValueOnce("timeout")
			await expect(listUsbDevices(platform, list)).rejects.toBe("ENOENT")
			await expect(listUsbDevices(platform, list)).rejects.toBe("timeout")
			await expect(listUsbDevices(platform, list)).rejects.toThrow()
			list.mockResolvedValue({
				stdout: (platform === "darwin" ? ioreg : lsusb)
					.split("\n")
					.slice(0, 1)
					.join(""),
			})
			expect(await listUsbDevices(platform, list)).toEqual([])
		},
	)
})

it.each([
	["darwin", ioreg, "ioreg: warning"],
	[
		"darwin",
		ioreg.replace(
			'  | |   "idProduct" = 10296',
			'  | | {\n  | |   "idProduct" = 10296',
		),
		"",
	],
	[
		"darwin",
		ioreg +
			"  +-o Other <class IOUSBHostDevice, id 0x777, registered>\n    {}\n",
		"",
	],
	["darwin", ioreg.replace('"idProduct" = 10296', ""), ""],
	["linux", lsusb, "partial output"],
	["linux", lsusb + "Bus 001 Device 006: ID 0bd", ""],
	["linux", lsusb + "unexpected row\n", ""],
] as const)(
	"rejects an incomplete %s listing (%#)",
	async (platform, stdout, stderr) => {
		await expect(
			listUsbDevices(platform, async () => ({ stdout, stderr })),
		).rejects.toThrow()
	},
)
