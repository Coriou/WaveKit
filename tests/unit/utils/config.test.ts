/**
 * Configuration Loader Unit Tests
 *
 * Tests for YAML configuration loading with environment variable overrides.
 * Requirements: 12.1, 12.2, 12.3, 12.4, 12.5
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"
import * as os from "node:os"
import * as fc from "fast-check"
import {
	loadConfig,
	validateConfig,
	ConfigSchema,
	DecoderCapsSchema,
	HealthConfigSchema,
	LiveDemodConfigSchema,
} from "../../../src/config.js"
import { ConfigValidationError } from "../../../src/utils/errors.js"

describe("Configuration Loader", () => {
	let tempDir: string
	let originalEnv: NodeJS.ProcessEnv

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wavekit-config-test-"))
		originalEnv = { ...process.env }
	})

	afterEach(() => {
		// Clean up temp directory
		if (fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true })
		}
		// Restore environment
		process.env = originalEnv
	})

	describe("loadConfig", () => {
		it("defaults to no extra origins and accepts whole-list and indexed environment overrides", () => {
			const file = path.join(tempDir, "cors.yaml")
			fs.writeFileSync(file, "sources: []\n")
			expect(loadConfig(file).api.cors.origins).toEqual([])
			const origins = ["https://station.example", "http://[::1]:3456"]
			process.env["WAVEKIT_API__CORS__ORIGINS"] = JSON.stringify(origins)
			expect(loadConfig(file).api.cors.origins).toEqual(origins)
			process.env["WAVEKIT_API__CORS__ORIGINS"] = "*"
			expect(() => loadConfig(file)).toThrow(ConfigValidationError)
			delete process.env["WAVEKIT_API__CORS__ORIGINS"]
			fs.writeFileSync(file, JSON.stringify({ api: { cors: { origins } } }))
			process.env["WAVEKIT_API__CORS__ORIGINS"] =
				'{"0":"https://other.example"}'
			expect(() => loadConfig(file)).toThrow(ConfigValidationError)
			delete process.env["WAVEKIT_API__CORS__ORIGINS"]
			process.env["WAVEKIT_API__CORS__ORIGINS__1"] = "https://other.example"
			expect(loadConfig(file).api.cors.origins).toEqual([
				origins[0],
				"https://other.example",
			])
		})

		it.each([
			"*",
			"null",
			"https://*.example",
			"https://radio.example/",
			"http://user@host",
			"ftp://host",
			"http://host:99999",
			"http://0x7f000001",
		])("refuses invalid configured origin %s", origin => {
			expect(
				ConfigSchema.safeParse({ api: { cors: { origins: [origin] } } })
					.success,
			).toBe(false)
		})

		it("leaves audio.host unset by default and takes WAVEKIT_AUDIO_HOST", () => {
			const configPath = path.join(tempDir, "audio-host.yaml")
			fs.writeFileSync(configPath, "sources: []\n")
			delete process.env["WAVEKIT_AUDIO_HOST"]
			expect(loadConfig(configPath).audio.host).toBeUndefined()
			process.env["WAVEKIT_AUDIO_HOST"] = "127.0.0.1"
			expect(loadConfig(configPath).audio.host).toBe("127.0.0.1")
		})

		it("ignores an incomplete legacy array override name", () => {
			const configPath = path.join(tempDir, "empty.yaml")
			fs.writeFileSync(configPath, "sources: []\n")
			process.env["WAVEKIT_SOURCES_0_"] = "localhost"
			expect(loadConfig(configPath).sources).toEqual([])
		})
		it.each(["WAVEKIT_SOURCES__0__HOST", "WAVEKIT_SOURCES_0_HOST"])(
			"overrides an indexed source without replacing the array: %s",
			variable => {
				const configPath = path.join(tempDir, "arrays.yaml")
				const source = {
					id: "first",
					type: "rtl_tcp",
					host: "localhost",
					port: 1234,
					caps: { kind: "iq", format: "U8_IQ", sampleRate: 2048000 },
				}
				fs.writeFileSync(
					configPath,
					JSON.stringify({
						sources: [source, { ...source, id: "second" }],
						decoders: [
							{
								id: "sensor",
								type: "rtl433",
								enabled: true,
								sourceId: "first",
								options: { gain: 12 },
							},
						],
					}),
				)
				process.env[variable] = "192.0.2.10"
				process.env["WAVEKIT_SOURCES__0__CAPS__SAMPLE_RATE"] = "1024000"
				process.env["WAVEKIT_DECODERS__0__ENABLED"] = "false"
				const config = loadConfig(configPath)
				expect(config.sources).toHaveLength(2)
				expect(config.sources[0]).toMatchObject({
					...source,
					host: "192.0.2.10",
					caps: { ...source.caps, sampleRate: 1024000 },
				})
				expect(config.sources[1]).toMatchObject({ ...source, id: "second" })
				expect(config.decoders[0]).toMatchObject({
					enabled: false,
					sourceId: "first",
					options: { gain: 12 },
				})
			},
		)

		it.each(["0", "2", "receiver", "999999999"])(
			"rejects nonexistent source index %s without creating sparse arrays",
			index => {
				const configPath = path.join(tempDir, "empty.yaml")
				fs.writeFileSync(configPath, "sources: []\n")
				process.env[`WAVEKIT_SOURCES__${index}__HOST`] = "192.0.2.10"
				expect(() => loadConfig(configPath)).toThrow("existing numeric index")
			},
		)

		it("does not merge inherited prototype paths from YAML or environment", () => {
			const configPath = path.join(tempDir, "prototype.yaml")
			fs.writeFileSync(configPath, "api:\n  __proto__:\n    polluted: true\n")
			process.env["WAVEKIT_CONSTRUCTOR__PROTOTYPE__POLLUTED"] = "true"
			loadConfig(configPath)
			expect(Object.prototype).not.toHaveProperty("polluted")
		})

		it("selects WAVEKIT_CONFIG without merging another profile", () => {
			const configPath = path.join(tempDir, "local.yaml")
			fs.writeFileSync(configPath, "api:\n  port: 9000\nsources: []\n")
			process.env["WAVEKIT_CONFIG"] = configPath
			process.env["WAVEKIT_API__PORT"] = "9001"

			const config = loadConfig()
			expect(config.sources).toEqual([])
			expect(config.api.port).toBe(9001)
		})

		it("prioritizes an explicit argument over WAVEKIT_CONFIG", () => {
			const configPath = path.join(tempDir, "explicit.yaml")
			fs.writeFileSync(configPath, "api:\n  port: 4200\n")
			process.env["WAVEKIT_CONFIG"] = path.join(tempDir, "missing.yaml")
			expect(loadConfig(configPath).api.port).toBe(4200)
		})

		it("fails when WAVEKIT_CONFIG points to a missing file", () => {
			process.env["WAVEKIT_CONFIG"] = path.join(tempDir, "missing.yaml")
			expect(() => loadConfig()).toThrow("WAVEKIT_CONFIG file does not exist")
		})

		it.each(["just a scalar", "- item\n- another"])(
			"rejects non-mapping YAML instead of silently loading defaults: %s",
			content => {
				const configPath = path.join(tempDir, "invalid-root.yaml")
				fs.writeFileSync(configPath, content)
				expect(() => loadConfig(configPath)).toThrow("YAML mapping")
			},
		)

		it("should load configuration from YAML file (Requirement 12.1)", () => {
			const configPath = path.join(tempDir, "config.yaml")
			const yamlContent = `
sources:
  - id: test-source
    type: rtl_tcp
    host: localhost
    port: 1234
    caps:
      kind: audio_pcm
      sampleRate: 48000
      format: S16LE
      exclusive: false
decoders:
  - id: test-decoder
    type: dsd-fme
    enabled: true
    options:
      mode: auto
audio:
  tcpPort: 9000
  format: S16LE
  sampleRate: 48000
api:
  host: 127.0.0.1
  port: 4000
logging:
  level: debug
`
			fs.writeFileSync(configPath, yamlContent)

			const config = loadConfig(configPath)

			expect(config.sources).toHaveLength(1)
			expect(config.sources[0]?.id).toBe("test-source")
			expect(config.sources[0]?.caps.kind).toBe("audio_pcm")
			expect(config.decoders).toHaveLength(1)
			expect(config.decoders[0]?.type).toBe("dsd-fme")
			expect(config.audio.tcpPort).toBe(9000)
			expect(config.api.host).toBe("127.0.0.1")
			expect(config.api.port).toBe(4000)
			expect(config.logging.level).toBe("debug")
		})

		it("should apply default values when config file is missing", () => {
			const config = loadConfig(path.join(tempDir, "nonexistent.yaml"))

			expect(config.sources).toEqual([])
			expect(config.decoders).toEqual([])
			expect(config.audio.tcpPort).toBe(8080)
			expect(config.audio.format).toBe("S16LE")
			expect(config.audio.sampleRate).toBe(48000)
			expect(config.api.host).toBe("0.0.0.0")
			expect(config.api.port).toBe(9000)
			expect(config.logging.level).toBe("info")
		})

		it("should override config values with environment variables (Requirement 12.2)", () => {
			const configPath = path.join(tempDir, "config.yaml")
			const yamlContent = `
api:
  host: 127.0.0.1
  port: 3000
logging:
  level: info
`
			fs.writeFileSync(configPath, yamlContent)

			// Set environment variables
			process.env["WAVEKIT_API_HOST"] = "0.0.0.0"
			process.env["WAVEKIT_API_PORT"] = "5000"
			process.env["WAVEKIT_LOG_LEVEL"] = "debug"
			process.env["WAVEKIT_AUDIO_TCP_PORT"] = "9999"

			const config = loadConfig(configPath)

			// Environment variables should override YAML values
			expect(config.api.host).toBe("0.0.0.0")
			expect(config.api.port).toBe(5000)
			expect(config.logging.level).toBe("debug")
			expect(config.audio.tcpPort).toBe(9999)
		})

		it("should validate configuration against Zod schema (Requirement 12.3)", () => {
			const configPath = path.join(tempDir, "config.yaml")
			const yamlContent = `
sources:
  - id: valid-source
    type: rtl_tcp
    host: localhost
    port: 1234
    caps:
      kind: audio_pcm
      sampleRate: 48000
      format: S16LE
      exclusive: false
`
			fs.writeFileSync(configPath, yamlContent)

			const config = loadConfig(configPath)

			// Should pass schema validation
			expect(config.sources[0]?.type).toBe("rtl_tcp")
			expect(config.sources[0]?.caps.format).toBe("S16LE")
		})

		it("should return descriptive validation errors for invalid config (Requirement 12.4)", () => {
			const configPath = path.join(tempDir, "config.yaml")
			const yamlContent = `
sources:
  - id: invalid-source
    type: invalid_type
    host: localhost
    port: -1
    format: INVALID
    sampleRate: 0
`
			fs.writeFileSync(configPath, yamlContent)

			expect(() => loadConfig(configPath)).toThrow(ConfigValidationError)

			try {
				loadConfig(configPath)
			} catch (error) {
				expect(error).toBeInstanceOf(ConfigValidationError)
				const configError = error as ConfigValidationError
				expect(configError.zodError.issues.length).toBeGreaterThan(0)
				// Should have descriptive error messages
				const messages = configError.zodError.issues.map(i => i.message)
				expect(messages.some(m => m.length > 0)).toBe(true)
			}
		})

		it("should support all config sections (Requirement 12.5)", () => {
			const configPath = path.join(tempDir, "config.yaml")
			const yamlContent = `
sources:
  - id: source1
    type: sdrpp-network
    host: 192.168.1.100
    port: 5555
    caps:
      kind: audio_pcm
      sampleRate: 96000
      format: FLOAT32LE
      exclusive: false
decoders:
  - id: decoder1
    type: multimon-ng
    enabled: false
    options:
      modes:
        - POCSAG512
        - POCSAG1200
audio:
  tcpPort: 7000
  format: FLOAT32LE
  sampleRate: 96000
api:
  host: localhost
  port: 8080
logging:
  level: trace
  dir: /var/log/wavekit
liveDemod:
  enabled: true
  httpPort: 8081
  modulation: nfm
  bandwidth: 12500
  squelch: -90
  noiseReduction: voice
  lowPass: 3000
  highPass: 300
  gain: 10.0
  deEmphasis: false
  deEmphasisTau: 50
  audioFormat: s16le
  iqDcBlock: true
`
			fs.writeFileSync(configPath, yamlContent)

			const config = loadConfig(configPath)

			// Verify all sections are loaded
			expect(config.sources).toBeDefined()
			expect(config.decoders).toBeDefined()
			expect(config.audio).toBeDefined()
			expect(config.api).toBeDefined()
			expect(config.logging).toBeDefined()

			// Verify specific values
			expect(config.sources[0]?.type).toBe("sdrpp-network")
			expect(config.decoders[0]?.enabled).toBe(false)
			expect(config.audio.format).toBe("FLOAT32LE")
			expect(config.logging.dir).toBe("/var/log/wavekit")
			expect(config.liveDemod?.enabled).toBe(true)
			expect(config.liveDemod?.modulation).toBe("nfm")
		})

		it("should handle empty YAML file gracefully", () => {
			const configPath = path.join(tempDir, "empty.yaml")
			fs.writeFileSync(configPath, "")

			const config = loadConfig(configPath)

			// Should use defaults
			expect(config.sources).toEqual([])
			expect(config.api.port).toBe(9000)
		})

		it("should throw error for malformed YAML", () => {
			const configPath = path.join(tempDir, "malformed.yaml")
			fs.writeFileSync(configPath, "invalid: yaml: content: [")

			expect(() => loadConfig(configPath)).toThrow(ConfigValidationError)
		})

		it("should validate live demod config defaults", () => {
			const config = LiveDemodConfigSchema.parse({})
			expect(config.enabled).toBe(false)
			expect(config.httpPort).toBe(8081)
			expect(config.modulation).toBe("nfm")
			expect(config.bandwidth).toBe(12500)
			expect(config.audioFormat).toBe("s16le")
		})

		it("should allow raw modulation with zero bandwidth", () => {
			const config = LiveDemodConfigSchema.parse({
				modulation: "raw",
				bandwidth: 0,
			})
			expect(config.modulation).toBe("raw")
			expect(config.bandwidth).toBe(0)
		})

		it("should reject zero bandwidth for non-raw modulation", () => {
			expect(() =>
				LiveDemodConfigSchema.parse({
					modulation: "nfm",
					bandwidth: 0,
				}),
			).toThrow()
		})
	})

	describe("validateConfig", () => {
		it("should validate a complete config object", () => {
			const rawConfig = {
				sources: [],
				decoders: [],
				audio: { tcpPort: 8080, format: "S16LE", sampleRate: 48000 },
				api: { host: "0.0.0.0", port: 3000 },
				logging: { level: "info" },
			}

			const config = validateConfig(rawConfig)

			expect(config.api.port).toBe(3000)
		})

		it("should throw ConfigValidationError for invalid config", () => {
			const invalidConfig = {
				sources: [{ id: "test", type: "invalid" }],
			}

			expect(() => validateConfig(invalidConfig)).toThrow(ConfigValidationError)
		})
	})

	describe("ConfigSchema", () => {
		it("should export the Zod schema for external use", () => {
			expect(ConfigSchema).toBeDefined()
			expect(typeof ConfigSchema.parse).toBe("function")
			expect(typeof ConfigSchema.safeParse).toBe("function")
		})
	})

	describe("Environment Variable Overrides", () => {
		it("should handle WAVEKIT_LOG_DIR environment variable", () => {
			process.env["WAVEKIT_LOG_DIR"] = "/custom/log/path"

			const config = loadConfig(path.join(tempDir, "nonexistent.yaml"))

			expect(config.logging.dir).toBe("/custom/log/path")
		})

		it("should handle WAVEKIT_AUDIO_SAMPLE_RATE environment variable", () => {
			process.env["WAVEKIT_AUDIO_SAMPLE_RATE"] = "96000"

			const config = loadConfig(path.join(tempDir, "nonexistent.yaml"))

			expect(config.audio.sampleRate).toBe(96000)
		})

		it("should handle WAVEKIT_AUDIO_FORMAT environment variable", () => {
			process.env["WAVEKIT_AUDIO_FORMAT"] = "FLOAT32LE"

			const config = loadConfig(path.join(tempDir, "nonexistent.yaml"))

			expect(config.audio.format).toBe("FLOAT32LE")
		})

		it("should ignore invalid numeric environment variables", () => {
			process.env["WAVEKIT_API_PORT"] = "not-a-number"

			// Should not throw, but use default
			const config = loadConfig(path.join(tempDir, "nonexistent.yaml"))

			expect(config.api.port).toBe(9000)
		})
	})
})

describe("Property-Based Tests", () => {
	let tempDir: string
	let originalEnv: NodeJS.ProcessEnv

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wavekit-config-pbt-"))
		originalEnv = { ...process.env }
	})

	afterEach(() => {
		if (fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true })
		}
		process.env = originalEnv
	})

	/**
	 * Feature: wavekit-core, Property 21: Config Environment Override
	 * Validates: Requirements 12.2
	 *
	 * For any configuration key K with YAML value Y and environment variable value E,
	 * the loaded config should have value E (environment overrides file).
	 */
	describe("Property 21: Config Environment Override", () => {
		it("should override YAML values with environment variables for all supported env vars", () => {
			fc.assert(
				fc.property(
					// Generate random API host (valid hostname-like strings)
					fc.stringMatching(/^[a-z][a-z0-9.-]{0,20}$/),
					// Generate random API port (valid port numbers)
					fc.integer({ min: 1, max: 65535 }),
					// Generate random audio TCP port
					fc.integer({ min: 1, max: 65535 }),
					// Generate random sample rate (common audio sample rates)
					fc.constantFrom(8000, 16000, 22050, 44100, 48000, 96000),
					// Generate random log level
					fc.constantFrom("trace", "debug", "info", "warn", "error"),
					// Generate random log directory path
					fc.stringMatching(/^\/[a-z][a-z0-9/]{0,30}$/),
					(apiHost, apiPort, audioPort, sampleRate, logLevel, logDir) => {
						// Create YAML config with different values
						const configPath = path.join(tempDir, `config-${Date.now()}.yaml`)
						const yamlContent = `
api:
  host: original-host
  port: 1111
audio:
  tcpPort: 2222
  sampleRate: 11025
logging:
  level: info
  dir: /original/path
`
						fs.writeFileSync(configPath, yamlContent)

						// Set environment variables with generated values
						process.env["WAVEKIT_API_HOST"] = apiHost
						process.env["WAVEKIT_API_PORT"] = String(apiPort)
						process.env["WAVEKIT_AUDIO_TCP_PORT"] = String(audioPort)
						process.env["WAVEKIT_AUDIO_SAMPLE_RATE"] = String(sampleRate)
						process.env["WAVEKIT_LOG_LEVEL"] = logLevel
						process.env["WAVEKIT_LOG_DIR"] = logDir

						const config = loadConfig(configPath)

						// Clean up env vars for next iteration
						delete process.env["WAVEKIT_API_HOST"]
						delete process.env["WAVEKIT_API_PORT"]
						delete process.env["WAVEKIT_AUDIO_TCP_PORT"]
						delete process.env["WAVEKIT_AUDIO_SAMPLE_RATE"]
						delete process.env["WAVEKIT_LOG_LEVEL"]
						delete process.env["WAVEKIT_LOG_DIR"]

						// Property: Environment variables should override YAML values
						return (
							config.api.host === apiHost &&
							config.api.port === apiPort &&
							config.audio.tcpPort === audioPort &&
							config.audio.sampleRate === sampleRate &&
							config.logging.level === logLevel &&
							config.logging.dir === logDir
						)
					},
				),
				{ numRuns: 100 },
			)
		})

		it("should preserve YAML values when environment variables are not set", () => {
			fc.assert(
				fc.property(
					// Generate random API host
					fc.stringMatching(/^[a-z][a-z0-9.-]{0,20}$/),
					// Generate random API port
					fc.integer({ min: 1, max: 65535 }),
					// Generate random log level
					fc.constantFrom("trace", "debug", "info", "warn", "error"),
					(yamlHost, yamlPort, yamlLogLevel) => {
						const configPath = path.join(tempDir, `config-${Date.now()}.yaml`)
						const yamlContent = `
api:
  host: ${yamlHost}
  port: ${yamlPort}
logging:
  level: ${yamlLogLevel}
`
						fs.writeFileSync(configPath, yamlContent)

						// Ensure no env vars are set
						delete process.env["WAVEKIT_API_HOST"]
						delete process.env["WAVEKIT_API_PORT"]
						delete process.env["WAVEKIT_LOG_LEVEL"]

						const config = loadConfig(configPath)

						// Property: YAML values should be preserved when no env override
						return (
							config.api.host === yamlHost &&
							config.api.port === yamlPort &&
							config.logging.level === yamlLogLevel
						)
					},
				),
				{ numRuns: 100 },
			)
		})
	})

	/**
	 * Feature: wavekit-core, Property 22: Config Validation Errors
	 * Validates: Requirements 12.3, 12.4
	 *
	 * For any invalid configuration (missing required fields, wrong types),
	 * the Config_Loader should return a Zod validation error with a descriptive
	 * message indicating the invalid field.
	 */
	describe("Property 22: Config Validation Errors", () => {
		it("should return validation errors for invalid source type", () => {
			fc.assert(
				fc.property(
					// Generate invalid source types (not rtl_tcp or sdrpp-network)
					fc
						.stringMatching(/^[a-z_]{3,15}$/)
						.filter(
							s =>
								s !== "rtl_tcp" &&
								s !== "sdrpp_network" &&
								s !== "sdrpp-network",
						),
					invalidType => {
						const configPath = path.join(tempDir, `config-${Date.now()}.yaml`)
						const yamlContent = `
sources:
  - id: test-source
    type: ${invalidType}
    host: localhost
    port: 1234
    format: S16LE
    sampleRate: 48000
`
						fs.writeFileSync(configPath, yamlContent)

						try {
							loadConfig(configPath)
							return false // Should have thrown
						} catch (error) {
							if (!(error instanceof ConfigValidationError)) {
								return false
							}
							// Property: Error should have issues array with descriptive messages
							const hasIssues = error.zodError.issues.length > 0
							const hasPath = error.zodError.issues.some(
								issue => issue.path.length > 0,
							)
							const hasMessage = error.zodError.issues.some(
								issue => issue.message.length > 0,
							)
							return hasIssues && hasPath && hasMessage
						}
					},
				),
				{ numRuns: 100 },
			)
		})

		it("should return validation errors for invalid port numbers", () => {
			fc.assert(
				fc.property(
					// Generate invalid port numbers (negative, zero, or too large)
					fc.oneof(
						fc.integer({ min: -1000, max: 0 }),
						fc.integer({ min: 65536, max: 100000 }),
					),
					invalidPort => {
						const configPath = path.join(tempDir, `config-${Date.now()}.yaml`)
						const yamlContent = `
sources:
  - id: test-source
    type: rtl_tcp
    host: localhost
    port: ${invalidPort}
    format: S16LE
    sampleRate: 48000
`
						fs.writeFileSync(configPath, yamlContent)

						try {
							loadConfig(configPath)
							return false // Should have thrown
						} catch (error) {
							if (!(error instanceof ConfigValidationError)) {
								return false
							}
							// Property: Error should indicate the invalid field path
							const hasPortInPath = error.zodError.issues.some(issue =>
								issue.path.includes("port"),
							)
							return hasPortInPath
						}
					},
				),
				{ numRuns: 100 },
			)
		})

		it("should return validation errors for invalid audio format", () => {
			fc.assert(
				fc.property(
					// Generate invalid audio formats (not S16LE or FLOAT32LE)
					fc
						.stringMatching(/^[A-Z0-9]{3,12}$/)
						.filter(s => s !== "S16LE" && s !== "FLOAT32LE"),
					invalidFormat => {
						const configPath = path.join(tempDir, `config-${Date.now()}.yaml`)
						const yamlContent = `
audio:
  tcpPort: 8080
  format: ${invalidFormat}
  sampleRate: 48000
`
						fs.writeFileSync(configPath, yamlContent)

						try {
							loadConfig(configPath)
							return false // Should have thrown
						} catch (error) {
							if (!(error instanceof ConfigValidationError)) {
								return false
							}
							// Property: Error should have descriptive message about format
							const hasFormatInPath = error.zodError.issues.some(issue =>
								issue.path.includes("format"),
							)
							return hasFormatInPath
						}
					},
				),
				{ numRuns: 100 },
			)
		})

		it("should return validation errors for invalid log level", () => {
			fc.assert(
				fc.property(
					// Generate invalid log levels
					fc
						.stringMatching(/^[a-z]{3,10}$/)
						.filter(
							s => !["trace", "debug", "info", "warn", "error"].includes(s),
						),
					invalidLevel => {
						const configPath = path.join(tempDir, `config-${Date.now()}.yaml`)
						const yamlContent = `
logging:
  level: ${invalidLevel}
`
						fs.writeFileSync(configPath, yamlContent)

						try {
							loadConfig(configPath)
							return false // Should have thrown
						} catch (error) {
							if (!(error instanceof ConfigValidationError)) {
								return false
							}
							// Property: Error should indicate the invalid level field
							const hasLevelInPath = error.zodError.issues.some(issue =>
								issue.path.includes("level"),
							)
							return hasLevelInPath
						}
					},
				),
				{ numRuns: 100 },
			)
		})

		it("should return validation errors for missing required source fields", () => {
			// Required fields for source: id, type, host, port, format, sampleRate
			const requiredFields = [
				"id",
				"type",
				"host",
				"port",
				"format",
				"sampleRate",
			]

			fc.assert(
				fc.property(
					// Pick a random required field to omit
					fc.constantFrom(...requiredFields),
					fieldToOmit => {
						const configPath = path.join(tempDir, `config-${Date.now()}.yaml`)

						// Build source config with one field missing
						const sourceFields: Record<string, string | number> = {
							id: "test-source",
							type: "rtl_tcp",
							host: "localhost",
							port: 1234,
							format: "S16LE",
							sampleRate: 48000,
						}
						delete sourceFields[fieldToOmit]

						const sourceYaml = Object.entries(sourceFields)
							.map(([k, v]) => `    ${k}: ${v}`)
							.join("\n")

						const yamlContent = `
sources:
  - 
${sourceYaml}
`
						fs.writeFileSync(configPath, yamlContent)

						try {
							loadConfig(configPath)
							return false // Should have thrown
						} catch (error) {
							if (!(error instanceof ConfigValidationError)) {
								return false
							}
							// Property: Error should exist and have issues
							return error.zodError.issues.length > 0
						}
					},
				),
				{ numRuns: 100 },
			)
		})
	})
})

describe("DecoderCapsSchema", () => {
	it("should validate valid decoder capabilities", () => {
		const validCaps = {
			input: "audio_pcm",
			output: "jsonl",
			integrationPattern: "pure_consumer",
		}
		const result = DecoderCapsSchema.safeParse(validCaps)
		expect(result.success).toBe(true)
	})

	it("should validate decoder caps with all optional fields", () => {
		const fullCaps = {
			input: "external",
			wantsExclusiveSource: true,
			preferredSampleRates: [48000, 96000],
			output: "beast",
			integrationPattern: "network_producer",
		}
		const result = DecoderCapsSchema.safeParse(fullCaps)
		expect(result.success).toBe(true)
		if (result.success) {
			expect(result.data.wantsExclusiveSource).toBe(true)
			expect(result.data.preferredSampleRates).toEqual([48000, 96000])
		}
	})

	it("should reject invalid input type", () => {
		const invalidCaps = {
			input: "invalid_input",
			output: "jsonl",
			integrationPattern: "pure_consumer",
		}
		const result = DecoderCapsSchema.safeParse(invalidCaps)
		expect(result.success).toBe(false)
	})

	it("should reject invalid output format", () => {
		const invalidCaps = {
			input: "audio_pcm",
			output: "invalid_output",
			integrationPattern: "pure_consumer",
		}
		const result = DecoderCapsSchema.safeParse(invalidCaps)
		expect(result.success).toBe(false)
	})

	it("should reject invalid integration pattern", () => {
		const invalidCaps = {
			input: "audio_pcm",
			output: "jsonl",
			integrationPattern: "invalid_pattern",
		}
		const result = DecoderCapsSchema.safeParse(invalidCaps)
		expect(result.success).toBe(false)
	})
})

describe("HealthConfigSchema", () => {
	it("should validate valid health config", () => {
		const validHealth = {
			checkInterval: 5000,
			idleTimeout: 30000,
		}
		const result = HealthConfigSchema.safeParse(validHealth)
		expect(result.success).toBe(true)
	})

	it("should apply default values", () => {
		const result = HealthConfigSchema.safeParse({})
		expect(result.success).toBe(true)
		if (result.success) {
			expect(result.data.checkInterval).toBe(5000)
			expect(result.data.idleTimeout).toBe(30000)
		}
	})

	it("should reject non-positive checkInterval", () => {
		const invalidHealth = {
			checkInterval: 0,
			idleTimeout: 30000,
		}
		const result = HealthConfigSchema.safeParse(invalidHealth)
		expect(result.success).toBe(false)
	})

	it("should reject non-positive idleTimeout", () => {
		const invalidHealth = {
			checkInterval: 5000,
			idleTimeout: -1,
		}
		const result = HealthConfigSchema.safeParse(invalidHealth)
		expect(result.success).toBe(false)
	})

	it("accepts optional signal-flat threshold and hold, within bounds", () => {
		const ok = HealthConfigSchema.safeParse({
			signalFlatThresholdDbfs: -45,
			signalFlatHoldMs: 60_000,
		})
		expect(ok.success && ok.data.signalFlatThresholdDbfs).toBe(-45)
		expect(HealthConfigSchema.parse({})).not.toHaveProperty(
			"signalFlatThresholdDbfs",
		)
		expect(
			HealthConfigSchema.safeParse({ signalFlatThresholdDbfs: 3 }).success,
		).toBe(false)
		expect(
			HealthConfigSchema.safeParse({ signalFlatHoldMs: 500 }).success,
		).toBe(false)
	})
})

describe("Extended DecoderConfigSchema", () => {
	it("should validate decoder config with sourceId", () => {
		const config = {
			id: "test-decoder",
			type: "dsd-fme",
			enabled: true,
			sourceId: "rtl-pi",
			options: { mode: "auto" },
		}
		const result = validateConfig({ decoders: [config] })
		expect(result.decoders[0]?.sourceId).toBe("rtl-pi")
	})

	it("should validate decoder config for external SDR pattern", () => {
		const config = {
			id: "acars-decoder",
			type: "acarsdec",
			enabled: true,
			deviceSerial: "00000001",
			frequencies: [131550000, 131725000],
			gain: 40,
			ppm: 0,
			options: { outputFormat: "json" },
		}
		const result = validateConfig({ decoders: [config] })
		expect(result.decoders[0]?.deviceSerial).toBe("00000001")
		expect(result.decoders[0]?.frequencies).toEqual([131550000, 131725000])
		expect(result.decoders[0]?.gain).toBe(40)
	})

	it("should validate decoder config for network producer pattern", () => {
		const config = {
			id: "adsb-decoder",
			type: "readsb",
			enabled: true,
			outputHost: "127.0.0.1",
			outputPort: 30003,
			outputProtocol: "tcp" as const,
			options: { outputFormat: "sbs" },
		}
		const result = validateConfig({ decoders: [config] })
		expect(result.decoders[0]?.outputHost).toBe("127.0.0.1")
		expect(result.decoders[0]?.outputPort).toBe(30003)
		expect(result.decoders[0]?.outputProtocol).toBe("tcp")
	})

	it("should validate decoder config with version pinning", () => {
		const config = {
			id: "direwolf-decoder",
			type: "direwolf",
			enabled: true,
			minVersion: "1.7",
			maxVersion: "1.8",
			options: {},
		}
		const result = validateConfig({ decoders: [config] })
		expect(result.decoders[0]?.minVersion).toBe("1.7")
		expect(result.decoders[0]?.maxVersion).toBe("1.8")
	})

	it("should reject invalid outputProtocol", () => {
		const config = {
			id: "test-decoder",
			type: "test",
			enabled: true,
			outputProtocol: "http",
			options: {},
		}
		expect(() => validateConfig({ decoders: [config] })).toThrow(
			ConfigValidationError,
		)
	})

	it("should reject invalid outputPort", () => {
		const config = {
			id: "test-decoder",
			type: "test",
			enabled: true,
			outputPort: 70000,
			options: {},
		}
		expect(() => validateConfig({ decoders: [config] })).toThrow(
			ConfigValidationError,
		)
	})
})

describe("Config with health section", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wavekit-health-test-"))
	})

	afterEach(() => {
		if (fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true })
		}
	})

	it("should load config with health section", () => {
		const configPath = path.join(tempDir, "config.yaml")
		const yamlContent = `
health:
  checkInterval: 10000
  idleTimeout: 60000
`
		fs.writeFileSync(configPath, yamlContent)

		const config = loadConfig(configPath)

		expect(config.health).toBeDefined()
		expect(config.health?.checkInterval).toBe(10000)
		expect(config.health?.idleTimeout).toBe(60000)
	})

	it("should allow config without health section", () => {
		const configPath = path.join(tempDir, "config.yaml")
		const yamlContent = `
api:
  port: 3000
`
		fs.writeFileSync(configPath, yamlContent)

		const config = loadConfig(configPath)

		expect(config.health).toBeUndefined()
	})
})

describe("band defaults config (region, stateDir, decoders[].band)", () => {
	let tempDir: string
	let originalEnv: NodeJS.ProcessEnv

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wavekit-band-config-"))
		originalEnv = { ...process.env }
		delete process.env["WAVEKIT_REGION"]
		delete process.env["WAVEKIT_STATE_DIR"]
	})

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true })
		process.env = originalEnv
	})

	function write(yaml: string): string {
		const configPath = path.join(tempDir, "config.yaml")
		fs.writeFileSync(configPath, yaml)
		return configPath
	}

	const decoderYaml = (band: string) =>
		[
			"decoders:",
			"  - id: ism",
			"    type: rtl433",
			"    enabled: true",
			"    options: {}",
			band,
		].join("\n")

	it("defaults stateDir to data and leaves region unset", () => {
		const config = loadConfig(write("sources: []\n"))
		expect(config.stateDir).toBe("data")
		expect(config.region).toBeUndefined()
	})

	it("accepts a case-insensitive region and rejects an unknown code", () => {
		expect(loadConfig(write("region: us\n")).region).toBe("US")
		expect(() => loadConfig(write("region: XX\n"))).toThrow(
			ConfigValidationError,
		)
	})

	it("reads WAVEKIT_REGION and WAVEKIT_STATE_DIR", () => {
		process.env["WAVEKIT_REGION"] = "jp"
		process.env["WAVEKIT_STATE_DIR"] = "/app/data"
		const config = loadConfig(write("sources: []\n"))
		expect(config.region).toBe("JP")
		expect(config.stateDir).toBe("/app/data")
	})

	it("validates decoders[].band", () => {
		const config = loadConfig(
			write(
				decoderYaml(
					[
						"    band:",
						"      rangesHz:",
						"        - { minHz: 433050000, maxHz: 434790000 }",
						"      region: au",
						"      bandSuspension: false",
					].join("\n"),
				),
			),
		)
		expect(config.decoders[0]?.band).toEqual({
			rangesHz: [{ minHz: 433_050_000, maxHz: 434_790_000 }],
			region: "AU",
			bandSuspension: false,
		})
		for (const bad of [
			"    band: {}",
			"    band: { rangesHz: [{ minHz: 2, maxHz: 1 }] }",
			"    band: { targetsHz: [0] }",
			"    band: { other: 1 }",
		])
			expect(() => loadConfig(write(decoderYaml(bad))), bad).toThrow(
				ConfigValidationError,
			)
	})

	it("overrides a decoder band scalar through the nested env form", () => {
		process.env["WAVEKIT_DECODERS__0__BAND__BAND_SUSPENSION"] = "false"
		process.env["WAVEKIT_DECODERS__0__BAND__REGION"] = "US"
		const config = loadConfig(write(decoderYaml("")))
		expect(config.decoders[0]?.band).toEqual({
			bandSuspension: false,
			region: "US",
		})
	})
})

// Accepted source routing contract: implicit relay selection needs a shared source.
describe("implicit tuner relay source validation", () => {
	const dedicated = {
		id: "scanner-only",
		type: "rtl_tcp",
		host: "127.0.0.1",
		port: 1234,
		caps: { kind: "iq", format: "U8_IQ", sampleRate: 2048000 },
		scanner: { role: "dedicated" },
	}

	it.each([{ sources: [] }, { sources: [dedicated] }])(
		"rejects enabled implicit relay without a shared source: %j",
		({ sources }) => {
			const result = ConfigSchema.safeParse({
				sources,
				tunerRelay: { enabled: true },
			})
			expect(result.success).toBe(false)
			if (!result.success)
				expect(result.error.issues).toContainEqual(
					expect.objectContaining({ path: ["tunerRelay", "sourceId"] }),
				)
		},
	)

	it("preserves an empty source configuration when the relay is disabled", () => {
		expect(
			ConfigSchema.parse({ sources: [], tunerRelay: { enabled: false } })
				.tunerRelay.enabled,
		).toBe(false)
	})

	it("accepts an explicitly selected configured dedicated source", () => {
		const config = ConfigSchema.parse({
			sources: [dedicated],
			tunerRelay: { enabled: true, sourceId: dedicated.id },
		})
		expect(config.tunerRelay.sourceId).toBe(dedicated.id)
	})

	it("accepts implicit selection when a configured shared source exists", () => {
		expect(
			ConfigSchema.safeParse({
				sources: [{ ...dedicated, scanner: { role: "shared" } }],
				tunerRelay: { enabled: true },
			}).success,
		).toBe(true)
	})
})

describe("activity config", () => {
	let tempDir: string
	let originalEnv: NodeJS.ProcessEnv
	const activityEnv = [
		"WAVEKIT_ACTIVITY__ENABLED",
		"WAVEKIT_ACTIVITY__RETENTION__MAX_ROWS",
		"WAVEKIT_ACTIVITY__RETENTION__MAX_DB_BYTES",
		"WAVEKIT_ACTIVITY__RETENTION__MAX_AGE_MS",
		"WAVEKIT_ACTIVITY__ADMISSION__GLOBAL_PER_SECOND",
		"WAVEKIT_ACTIVITY__ADMISSION__GLOBAL_BURST",
		"WAVEKIT_ACTIVITY__ADMISSION__PER_DECODER_PER_SECOND",
		"WAVEKIT_ACTIVITY__ADMISSION__PER_DECODER_BURST",
	]

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wavekit-activity-config-"))
		originalEnv = { ...process.env }
		for (const key of activityEnv) delete process.env[key]
	})

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true })
		process.env = originalEnv
	})

	function write(yaml: string): string {
		const configPath = path.join(tempDir, "config.yaml")
		fs.writeFileSync(configPath, yaml)
		return configPath
	}

	it("defaults to enabled and leaves retention and admission to the store defaults", () => {
		// WG1 req 7.1, 7.2: on by default; omitted limits resolve to the bounded
		// ACTIVITY_LIMIT_DEFAULTS in the store, not here.
		const config = ConfigSchema.parse({})
		expect(config.activity).toEqual({ enabled: true })
		expect(config.activity).not.toHaveProperty("retention")
		expect(config.activity).not.toHaveProperty("admission")
		expect(config.stateDir).toBe("data")
		expect(config.health).toBeUndefined()
		expect(config.access.mode).toBe("legacy")
		expect(loadConfig(write("sources: []\n")).activity).toEqual({
			enabled: true,
		})
		expect(ConfigSchema.parse({ activity: {} }).activity).toEqual({
			enabled: true,
		})
	})

	it("keeps an explicit enabled: false", () => {
		expect(
			ConfigSchema.parse({ activity: { enabled: false } }).activity,
		).toEqual({ enabled: false })
		expect(
			loadConfig(write("activity:\n  enabled: false\n")).activity.enabled,
		).toBe(false)
	})

	it("reads WAVEKIT_ACTIVITY__ENABLED and nested retention and admission", () => {
		process.env["WAVEKIT_ACTIVITY__ENABLED"] = "1"
		process.env["WAVEKIT_ACTIVITY__RETENTION__MAX_ROWS"] = "1000000"
		process.env["WAVEKIT_ACTIVITY__RETENTION__MAX_DB_BYTES"] = "2147483648"
		process.env["WAVEKIT_ACTIVITY__RETENTION__MAX_AGE_MS"] = "604800000"
		process.env["WAVEKIT_ACTIVITY__ADMISSION__GLOBAL_PER_SECOND"] = "100"
		process.env["WAVEKIT_ACTIVITY__ADMISSION__GLOBAL_BURST"] = "1000"
		process.env["WAVEKIT_ACTIVITY__ADMISSION__PER_DECODER_PER_SECOND"] = "50"
		process.env["WAVEKIT_ACTIVITY__ADMISSION__PER_DECODER_BURST"] = "200"
		const config = loadConfig(
			write("activity:\n  enabled: false\n  retention:\n    maxRows: 1\n"),
		)
		expect(config.activity).toEqual({
			enabled: true,
			retention: {
				maxRows: 1_000_000,
				maxDbBytes: 2_147_483_648,
				maxAgeMs: 604_800_000,
			},
			admission: {
				globalPerSecond: 100,
				globalBurst: 1000,
				perDecoderPerSecond: 50,
				perDecoderBurst: 200,
			},
		})
	})

	it("lets WAVEKIT_ACTIVITY__ENABLED=false override a yaml enablement", () => {
		process.env["WAVEKIT_ACTIVITY__ENABLED"] = "false"
		expect(
			loadConfig(write("activity:\n  enabled: true\n")).activity.enabled,
		).toBe(false)
	})

	it("rejects non-positive, non-integer and unknown activity values", () => {
		const maxRows = 1_000_000_000
		const maxDbBytes = 16 * 1024 * 1024 * 1024 * 1024
		const maxAgeMs = 10 * 366 * 24 * 60 * 60 * 1000
		for (const activity of [
			{ enabled: false, extra: true },
			{ retention: { maxRows: 0 } },
			{ retention: { maxRows: 1 } },
			{ retention: { maxRows: 999 } },
			{ retention: { maxRows: 1.5 } },
			{ retention: { maxRows: maxRows + 1 } },
			{ retention: { maxDbBytes: 0 } },
			{ retention: { maxDbBytes: 16 * 1024 * 1024 - 1 } },
			{ retention: { maxDbBytes: maxDbBytes + 1 } },
			{ retention: { maxAgeMs: 0 } },
			{ retention: { maxAgeMs: maxAgeMs + 1 } },
			{ admission: { globalPerSecond: 0 } },
			{ admission: { globalPerSecond: -1 } },
			{ admission: { globalPerSecond: 0.5 } },
			{ admission: { globalPerSecond: 1.5 } },
			{ admission: { globalPerSecond: Number.POSITIVE_INFINITY } },
			{ admission: { globalBurst: 1.5 } },
			{ admission: { perDecoderPerSecond: 0.5 } },
			{ admission: { perDecoderPerSecond: 100_001 } },
			{ admission: { perDecoderBurst: 0 } },
			{ admission: { other: 1 } },
		]) {
			expect(
				ConfigSchema.safeParse({ activity }).success,
				JSON.stringify(activity),
			).toBe(false)
		}
		expect(
			ConfigSchema.parse({
				activity: {
					retention: { maxRows: 1000 },
					admission: { globalPerSecond: 1, perDecoderPerSecond: 1 },
				},
			}).activity,
		).toEqual({
			enabled: true,
			retention: { maxRows: 1000 },
			admission: { globalPerSecond: 1, perDecoderPerSecond: 1 },
		})
		expect(() =>
			loadConfig(write("activity:\n  enabled: false\n  nope: 1\n")),
		).toThrow(ConfigValidationError)
		expect(
			ConfigSchema.parse({
				activity: { retention: { maxDbBytes: 16 * 1024 * 1024 } },
			}).activity.retention,
		).toEqual({ maxDbBytes: 16 * 1024 * 1024 })
	})
})
