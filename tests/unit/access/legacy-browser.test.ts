import { describe, expect, it } from "vitest"
import { LegacyBrowserPolicy } from "../../../src/access/legacy-browser.js"

const policy = new LegacyBrowserPolicy(["https://station.example:8443"])
function check(host: string, origin?: string) {
	return policy.allowedOrigin([
		"Host",
		host,
		...(origin === undefined ? [] : ["Origin", origin]),
	])
}

describe("legacy browser admission", () => {
	it.each([
		["pi.local:1234", "http://Pi.LOCAL:4567"],
		["wavekit", "https://wavekit"],
		["sdr-1.rack.home.arpa", "http://sdr-1.rack.home.arpa"],
		["app.internal", "https://app.internal"],
		["[2001:db8::1]:45", "https://[2001:0DB8:0:0:0:0:0:1]:8443"],
		["[::ffff:192.0.2.1]", "http://[::ffff:c000:201]"],
		["127.0.0.2:84", "http://[::1]:5432"],
		["[::1]", "http://localhost:3000"],
		["STATION.example:4567", "http://station.example:1234"],
		["192.0.2.10", "https://station.example:8443"],
	])("accepts host %s and page %s", (host, origin) => {
		expect(check(host)).toBeUndefined()
		expect(check(host, origin)).toBe(origin)
	})

	it.each([
		"127.0.0.1.example.com",
		"LOCALHOST.example.COM",
		"radio.notlocal",
		"fakehome.arpa",
		"user@localhost",
		"localhost.",
		"127.1",
		"127.0.0.01",
		"127.0.0.1:0",
		"127.0.0.1:65536",
		"radio:abc",
		"localhost:80:90",
		"::1",
		"[::1].example.com",
		"[::1%25lo0]",
		"[::1]:-1",
		"[127.0.0.1]",
		"station.example.",
		"notstation.example",
		"user@station.example",
	])("refuses Host %s even with no Origin or an allowed one", host => {
		expect(check(host)).toBeNull()
		expect(check(host, "https://station.example:8443")).toBeNull()
		expect(check(host, "http://" + host)).toBeNull()
	})

	it.each([
		"null",
		"",
		"http://127.0.0.1.example.com",
		"http://LOCALHOST.Example.com",
		"http://localhost.",
		"http://user@localhost",
		"http://localhost:65536",
		"http://localhost:0",
		"http://localhost/path",
		"http://localhost?x",
		"http://localhost#x",
		"http://localhost/",
		"https://station.example:8444",
		"http://station.example:8443",
		"http://[::2]",
		"http://[::1]:bad",
		"http://0x7f000001",
		"http://127.1",
		"http://[::1]@localhost",
	])("refuses untrusted or malformed Origin %s", origin => {
		expect(check("localhost", origin)).toBeNull()
	})

	it("does not grant loopback or local names across unrelated hosts", () => {
		expect(check("192.0.2.10", "http://localhost")).toBeNull()
		expect(check("localhost", "https://app.internal")).toBeNull()
		expect(check("receiver.local", "http://evil.local")).toBeNull()
	})

	it("requires exactly one Host and at most one Origin", () => {
		const headers = ["Host", "localhost", "Origin", "http://localhost"]
		expect(policy.allowedOrigin([])).toBeNull()
		expect(policy.allowedOrigin([...headers, "HOST", "localhost"])).toBeNull()
		expect(
			policy.allowedOrigin([...headers, "origin", "http://localhost"]),
		).toBeNull()
	})
})
